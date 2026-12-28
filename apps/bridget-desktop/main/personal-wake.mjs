import {wakeConfirmation} from './wake-confirmation.mjs'
// Le réveil du maître transporte une référence, jamais un droit d'exécution.
// Le Bureau conserve uniquement l'empreinte de la décision locale et son reçu.
import { createHash } from 'node:crypto'
import { destination,verifiedMailbox } from './personal-inbox.mjs'
import { requireThat, uuid } from './validation.mjs'
import { guardText } from '../renderer/secret-text.mjs'

const refused='Le rappel ne correspond plus à votre autorisation. Aucun départ automatique.'
const seconds=()=>Math.floor(Date.now()/1000)

export function installPersonalWakes(db){
  db.exec(`CREATE TABLE IF NOT EXISTS profile_wake_grants(
    schedule TEXT PRIMARY KEY, profile TEXT NOT NULL REFERENCES agents ON DELETE CASCADE,
    thread TEXT NOT NULL REFERENCES threads ON DELETE CASCADE, stamp TEXT NOT NULL,
    due INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0, revoked INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS profile_wakes_owner ON profile_wake_grants(profile,revoked,used);
  CREATE INDEX IF NOT EXISTS profile_wakes_expiry ON profile_wake_grants(due);`)
  if(!db.prepare('PRAGMA table_info(profile_wake_grants)').all().some(c=>c.name==='confirmed'))
    db.exec('ALTER TABLE profile_wake_grants ADD COLUMN confirmed INTEGER NOT NULL DEFAULT 0')
  if(!db.prepare('PRAGMA table_info(profile_wake_grants)').all().some(c=>c.name==='scheduled'))
    db.exec('ALTER TABLE profile_wake_grants ADD COLUMN scheduled INTEGER NOT NULL DEFAULT 0')
  if(!db.prepare('PRAGMA table_info(profile_wake_grants)').all().some(c=>c.name==='withdrawal'))
    db.exec('ALTER TABLE profile_wake_grants ADD COLUMN withdrawal INTEGER NOT NULL DEFAULT 0')
  // Un retour à la valeur antérieure n'annule pas une révocation.
  for(const [name,event,condition,where] of [
    ['mandate','UPDATE OF mandate,options,lifetime,kind,project ON agents',
      'old.mandate IS NOT new.mandate OR old.options<>new.options OR old.lifetime<>new.lifetime OR old.kind<>new.kind OR old.project<>new.project','profile=old.id'],
    ['thread','UPDATE OF target,agent,archived,options,project ON threads',
      'old.target<>new.target OR old.agent<>new.agent OR old.archived<>new.archived OR old.options<>new.options OR old.project<>new.project','thread=old.id'],
    ['project','UPDATE OF root,identity,business_project,settings ON projects',
      'old.root<>new.root OR old.identity<>new.identity OR old.business_project IS NOT new.business_project OR old.settings<>new.settings',
      'profile IN (SELECT id FROM agents WHERE project=old.id)'],
    ['custody','UPDATE OF generation,state ON custody','old.generation<>new.generation OR old.state<>new.state','profile=old.agent'],
    ['freeze','INSERT ON custody',"new.state<>'active' OR new.generation<>0",'profile=new.agent'],
  ])db.exec(`CREATE TRIGGER IF NOT EXISTS profile_wake_${name} AFTER ${event} WHEN ${condition}
    BEGIN UPDATE profile_wake_grants SET revoked=1 WHERE revoked=0 AND ${where}; END;`)
}

function scope(bridge,p,request){
  const s=bridge.store,{thread,profile,schedule,label,due,address,revision,generation}=request
  requireThat(!bridge.stopping&&[thread,profile,schedule,address].every(uuid)&&Number.isSafeInteger(due)&&
    due>0&&Number.isSafeInteger(due+600)&&typeof label==='string'&&label.trim()&&label===label.trim()&&
    Buffer.byteLength(label)<=2048&&destination(bridge,p,request)===thread,refused)
  guardText(label)
  const project=s.must('projects',p.id),agent=s.must('agents',profile),f=s.getThread(thread)
  const options={...s.pref('prefs').runtime,...project.settings.runtime,...agent.options,...f.options}
  if(project.settings.readOnly)options.access='read'
  requireThat((options.access||'read')==='read','Choisissez la lecture seule pour ce fil avant de programmer un rappel.')
  requireThat(!bridge.trackingPending?.(agent),refused)
  const recipient=s.waiting.recipient(thread,profile)
  const stamp=createHash('sha256').update(JSON.stringify(['personal-wake-v1',schedule,thread,profile,address,
    revision,generation,s.pref('owner:'+p.identity,null),recipient,options,due,label])).digest('hex')
  return {stamp,recipient,options}
}

// L'appelant doit avoir recueilli l'accord local sur ce rappel précis.
export async function approvePersonalWake(bridge,p,request,now=seconds,approved){
  const {store:s}=bridge,{schedule,profile,thread,due}=request
  const {stamp,options}=scope(bridge,p,request)
  requireThat(due>now(),refused)
  await bridge.authorize(p,options)
  return s.transaction(()=>{
    const at=now()
    requireThat(at<due&&scope(bridge,p,request).stamp===stamp,refused)
    s.run('DELETE FROM profile_wake_grants WHERE due<=? AND NOT EXISTS(SELECT 1 FROM waiting WHERE id=schedule)',at-600)
    if(approved){
      requireThat(approved===stamp&&s.must('agents',profile).name===request.name,refused)
      const same=s.all('SELECT schedule,stamp FROM profile_wake_grants WHERE profile=? AND thread=? AND due=? AND revoked=0',profile,thread,due)
      for(const row of same){
        requireThat(scope(bridge,p,{...request,schedule:row.schedule}).stamp!==row.stamp,
          'Ce même rappel existe déjà à la même heure. Vérifiez son état dans la fiche. Aucun nouvel envoi.')
      }
    }
    const previous=s.one('SELECT * FROM profile_wake_grants WHERE schedule=?',schedule)
    if(previous)requireThat(!previous.revoked&&!previous.used&&previous.stamp===stamp,refused)
    else s.run('INSERT INTO profile_wake_grants(schedule,profile,thread,stamp,due) VALUES(?,?,?,?,?)',schedule,profile,thread,stamp,due)
    return {schedule,stamp}
  })
}

function check(bridge,p,packet,at){
  const {stamp,recipient,options}=scope(bridge,p,packet)
  const grant=bridge.store.one('SELECT * FROM profile_wake_grants WHERE schedule=?',packet.schedule)
  requireThat(grant&&!grant.revoked&&grant.stamp===stamp&&packet.stamp===stamp&&at>=grant.due&&at<grant.due+600,refused)
  return {used:!!grant.used,confirmed:!!grant.confirmed,recipient,options}
}

export async function admitPersonalWake(bridge,p,packet,now=seconds){
  const s=bridge.store,{schedule:id,thread,profile:target,label:text}=packet
  const initial=check(bridge,p,packet,now())
  if(initial.used)return {id,inserted:false}
  await bridge.authorize(p,initial.options)
  return s.transaction(()=>{
    const current=check(bridge,p,packet,now())
    if(current.used)return {id,inserted:false}
    requireThat(!s.job(id),refused)
    const wake={schedule:id,profile:target,thread,due:packet.due,address:packet.address,
      revision:packet.revision,generation:packet.generation,stamp:packet.stamp}
    s.waiting.add({id,thread,target,text,recipient:current.recipient,businessProject:s.must('projects',p.id).business_project,
      nextChoice:{wake,route:'personal-wake-v1'}})
    s.run('UPDATE profile_wake_grants SET used=1 WHERE schedule=?',id)
    return {id,inserted:true}
  })
}

export function assertWakeDeparture(bridge,p,row,now=seconds){
  const wake=row.next_choice?.wake
  requireThat(wake&&wake.schedule===row.id&&wake.thread===row.thread&&wake.profile===row.target&&
    !row.files.length&&!row.refs.length,refused)
  const proof=check(bridge,p,{...wake,label:row.text},now())
  requireThat(proof.used&&proof.confirmed,refused)
}

function linked(s,id){
  return s.one('SELECT * FROM profile_wake_grants WHERE schedule=? AND revoked=0',id)
}

async function exchange(bridge,p,grant,action,now,label){
  const s=bridge.store,{profile,thread,schedule,due,stamp}=grant
  const {address,generation,revision}=s.pref('personalAddress:'+profile,null)?.receipt||{}
  const identity={profile,address,generation,revision,schedule,due}
  const preparing=action==='schedule_wake'
  function current(){
    const at=now(),row=linked(s,schedule)
    requireThat(row&&row.stamp===stamp&&row.thread===thread&&row.profile===profile&&row.due===due&&
      destination(bridge,p,identity)===thread&&at<due+600,refused)
    if(preparing)requireThat(at<due&&!row.used&&scope(bridge,p,{...identity,thread,label}).stamp===stamp,refused)
    else requireThat(at>=due,refused)
    if(action==='confirm_wake'){
      const held=s.waiting.one(schedule)
      requireThat(row.used&&held.state==='held'&&held.next_choice?.wake?.stamp===stamp&&
        scope(bridge,p,{...identity,thread,label:held.text}).stamp===stamp,refused)
    }
  }
  current()
  const operation={action,address,revision,schedule,...(preparing?{due,label}:{})}
  const reply=await bridge.call(p,'desktop_address',{profile,generation,operation},current)
  current()
  requireThat(Object.entries(identity).every(([k,v])=>v===reply?.[k]),refused)
  return reply
}

// Aucun texte ni droit ne sort du relevé. La programmation et le reçu
// de la mise en file sont deux preuves distinctes.
export function profileReminders(s,profile,at=seconds()){
  return s.all(`SELECT due,CASE WHEN withdrawal=1 THEN 'withdrawing' WHEN withdrawal=2 THEN 'cancelled'
    WHEN revoked THEN 'revoked'
    WHEN due<=? AND NOT EXISTS(SELECT 1 FROM jobs WHERE key=g.schedule AND thread=g.thread) THEN 'expired'
    WHEN confirmed THEN 'queued' WHEN scheduled THEN 'scheduled' ELSE 'unknown' END AS state
    FROM profile_wake_grants g WHERE profile=? AND due>? ORDER BY due,schedule LIMIT 16`,at-600,profile,at-1200)
}

// Seule la fiche locale vérifiée peut demander un retrait. Ne pas exposer
// le texte ni permettre de viser un autre fil à partir d'une simple référence.
export function reminderControls(s,profile,thread,at=seconds()){
  const available=s.all(`SELECT schedule,due FROM profile_wake_grants WHERE profile=? AND thread=? AND due>?
    AND used=0 AND (revoked=0 OR withdrawal=1) ORDER BY due,schedule`,profile,thread,at)
  return profileReminders(s,profile,at).map(row=>{
    if(!['unknown','scheduled','withdrawing'].includes(row.state))return row
    const matches=available.filter(item=>item.due===row.due)
    if(matches.length>1)return {...row,ambiguous:true}
    return matches.length===1?{...row,schedule:matches[0].schedule}:row
  })
}

export async function withdrawProfileWake(bridge,p,request,confirm,now=seconds){
  const {profile,thread,name,schedule,due,address,revision,generation}=request
  const s=bridge.store,mail=await verifiedMailbox(bridge,p,request)
  requireThat(uuid(schedule)&&mail.address===address&&mail.thread===thread&&Number.isSafeInteger(due),refused)
  const current=()=>{
    requireThat(destination(bridge,p,request)===thread&&s.must('agents',profile).name===name&&
      reminderControls(s,profile,thread,now()).some(r=>r.schedule===schedule&&r.due===due)&&!s.job(schedule),refused)
  }
  current()
  if(!await confirm(...wakeConfirmation({...request,action:'withdraw'})))return null
  current()
  // Retirer d'abord le droit local. Même une coupure après le départ de
  // l'annulation ne doit jamais autoriser le lancement de la mission.
  requireThat(s.run(`UPDATE profile_wake_grants SET revoked=1,withdrawal=1
    WHERE schedule=? AND thread=? AND profile=? AND due=? AND used=0 AND (revoked=0 OR withdrawal=1)`,
    schedule,thread,profile,due).changes===1,refused)
  const guard=()=>{
    requireThat(destination(bridge,p,request)===thread&&s.one(`SELECT 1 FROM profile_wake_grants
      WHERE schedule=? AND profile=? AND thread=? AND due=? AND withdrawal=1 AND revoked=1`,schedule,profile,thread,due),refused)
  }
  try{
    const operation={action:'cancel_wake',address,revision,schedule,due}
    const receipt=await bridge.call(p,'desktop_address',{profile,generation,operation},guard)
    guard()
    requireThat(receipt?.status==='cancelled'&&Object.entries({profile,generation,address,revision,schedule,due})
      .every(([k,v])=>receipt[k]===v),refused)
    requireThat(s.run('UPDATE profile_wake_grants SET withdrawal=2 WHERE schedule=? AND withdrawal=1',schedule).changes===1,refused)
    return {schedule,due,cancelled:true}
  }catch(error){
    throw Error('Départ bloqué sur ce poste. Annulation à vérifier dans la fiche avant toute nouvelle programmation.',{cause:error})
  }
}

export async function requestProfileWake(bridge,p,request,confirm){
  const {name,due,profile}=request
  const {address,thread}=await verifiedMailbox(bridge,p,request)
  requireThat(request.address===address&&request.thread===thread&&Number.isSafeInteger(due)&&
    due>seconds()&&Number.isFinite(new Date(due*1000).getTime()),'Vérifiez le fil et choisissez une date à venir.')
  const {stamp}=scope(bridge,p,request)
  if(!await confirm(...wakeConfirmation({...request,action:undefined})))return null
  requireThat(scope(bridge,p,request).stamp===stamp&&bridge.store.must('agents',profile).name===name,refused)
  return schedulePersonalWake(bridge,p,request,seconds,stamp)
}

// Réservé à la décision locale. La perte du reçu laisse la même référence.
export async function schedulePersonalWake(bridge,p,request,now=seconds,approved){
  const {schedule,stamp}=await approvePersonalWake(bridge,p,request,now,approved)
  const s=bridge.store
  try{
    const reply=await exchange(bridge,p,linked(s,schedule),'schedule_wake',now,request.label)
    requireThat(reply.status==='scheduled',refused)
    s.run('UPDATE profile_wake_grants SET scheduled=1 WHERE schedule=? AND stamp=? AND revoked=0',schedule,stamp)
    return {schedule,due:reply.due}
  }catch(error){
    if(!approved)throw error
    throw Error('Programmation non confirmée. Vérifiez les rappels de ce profil avant tout nouvel envoi.',{cause:error})
  }
}

export async function collectPersonalWake(bridge,p,id,now=seconds,onStart){
  const s=bridge.store,grant=linked(s,id)
  if(!grant||grant.confirmed)return false
  let reply=await exchange(bridge,p,grant,'collect_wake',now)
  if(reply.status==='pending')return false
  if(reply.status==='closed'){
    s.run('UPDATE profile_wake_grants SET revoked=1 WHERE schedule=? AND confirmed=0',id)
    return false
  }
  if(reply.status==='ready'){
    const admission=await admitPersonalWake(bridge,p,{...reply,thread:grant.thread,stamp:grant.stamp},now)
    // Seule l'insertion prouvée du rappel compte. Une relecture du reçu ne relance pas le compteur.
    if(admission.inserted)onStart?.(grant.due)
    reply=await exchange(bridge,p,grant,'confirm_wake',now)
  }
  requireThat(reply.status==='confirmed',refused)
  return s.transaction(()=>{
    const held=s.waiting.one(id)
    requireThat(held.state==='held'&&held.next_choice?.wake?.stamp===grant.stamp&&
      check(bridge,p,{...reply,thread:grant.thread,label:held.text,stamp:grant.stamp},now()).used,refused)
    s.run('UPDATE profile_wake_grants SET confirmed=1 WHERE schedule=? AND revoked=0',id)
    return true
  })
}

// Seules les références déjà autorisées localement peuvent être interrogées.
// Le contrôle des messages ordinaires et des reçus ne dépend pas de cet aller-retour.
export function wakeReader({store:s,bridge,actions},nowMs=Date.now){
  const active=new Set(),retry=new Map()
  const clock=()=>Math.floor(nowMs()/1000)
  const onStart=due=>actions.tracer?.recordStage?.('wakeStart',nowMs()-due*1000)
  return function scan(projects,at=clock()){
    if(bridge.stopping||!s.db.isOpen)return
    const now=nowMs()
    for(const [id,until] of retry)if(until<=now)retry.delete(id)
    const stale=s.all(`SELECT g.schedule,g.thread,g.stamp FROM profile_wake_grants g
      JOIN waiting w ON w.id=g.schedule AND w.thread=g.thread
      WHERE (g.revoked=1 OR g.due<=?) AND w.state='held' AND g.used=1`,at-600)
    for(const {schedule,thread,stamp} of stale){
      const row=s.waiting.one(schedule)
      if(row.next_choice?.wake?.stamp!==stamp||s.job(schedule))continue
      s.run("DELETE FROM waiting WHERE id=? AND state='held'",schedule)
      actions.emit({type:'text',thread})
      actions.emit({type:'issue',message:'Un rappel a expiré ou son autorisation a été retirée. Aucun départ automatique.'})
      actions.release(thread)
    }
    const due=s.all(`SELECT g.schedule,g.thread,g.due,a.project FROM profile_wake_grants g
      JOIN agents a ON g.profile=a.id WHERE g.due>? AND g.due<=? AND g.confirmed=0
      AND g.revoked=0 ORDER BY g.due,g.schedule`,at-600,at)
    let delay=Infinity
    for(const {schedule,thread,project,due:deadline} of due){
      if(active.size>=4){delay=Math.min(delay,250);break}
      const p=projects.find(item=>item.id===project)
      if(!p){delay=Math.min(delay,16000);continue}
      if(retry.has(schedule)){delay=Math.min(delay,retry.get(schedule)-now);continue}
      const interval=now-deadline*1000<2000?250:2000
      delay=Math.min(delay,interval)
      if(active.has(schedule))continue
      active.add(schedule)
      collectPersonalWake(bridge,p,schedule,clock,onStart).then(confirmed=>{
        if(!s.db.isOpen||bridge.stopping)return
        if(confirmed){
          actions.emit({type:'text',thread})
          actions.release(thread)
        }else retry.set(schedule,nowMs()+interval)
      }).catch(()=>retry.set(schedule,nowMs()+15000)).finally(()=>active.delete(schedule))
    }
    const next=s.one('SELECT MIN(due) AS due FROM profile_wake_grants WHERE due>? AND revoked=0 AND confirmed=0',at)?.due
    if(next)delay=Math.min(delay,next*1000-now)
    // Un reçu confirmé ne libère pas forcément la file du fil occupé.
    const expiry=s.one(`SELECT MIN(g.due+600) AS deadline FROM profile_wake_grants g
      JOIN waiting w ON w.id=g.schedule AND w.thread=g.thread
      WHERE g.used=1 AND w.state='held' AND g.due>?`,at-600)?.deadline
    if(expiry)delay=Math.min(delay,expiry*1000-now)
    return Number.isFinite(delay)?Math.max(1,delay):undefined
  }
}
