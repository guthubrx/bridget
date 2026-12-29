import {queuePolicy} from '../main/queue-policy.mjs'
// Deux Bureaux fictifs, un moteur privé, aucun compte ni réseau extérieur.
// L'horloge de mesure est celle du même processus pour les deux extrémités.
import {checkDelays} from './delais.mjs'
import assert from 'node:assert/strict'
import {randomUUID,createHash} from 'node:crypto'
import {mkdtempSync,mkdirSync,realpathSync,rmSync,existsSync} from 'node:fs'
import {once} from 'node:events'
import {execFileSync} from 'node:child_process'
import {join,resolve} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {isolated} from './daemon.mjs'
import {Store} from '../main/store.mjs'
import {Bridge,localHost} from '../main/bridge.mjs'
import {Actions} from '../main/actions.mjs'
import {Tracer} from '../main/tracer.mjs'
import {stageSummary} from '../renderer/timings.mjs'

process.umask(0o077)
const count=Number(process.argv[3]||10)
const repeat=process.argv[4]==='identique'
const reconnect=process.argv[4]==='reconnexion'
assert.ok(Number.isInteger(count)&&count>0&&count<=100)
assert.ok(process.env.BRIDGET_TEST_CLI&&process.argv[2])
const binary=resolve(process.argv[2])
assert.ok(existsSync(binary))
const dir=realpathSync(mkdtempSync('/tmp/desktop-'))
const {bin,env,ready,closeChildren}=isolated(dir)
const store=new Store(join(dir,'app.sqlite'))
const bridge=new Bridge({store,binary,cli:bin,emit:()=>{},env})
const project=name=>{
  const root=join(dir,name)
  mkdirSync(root)
  if(repeat||reconnect)execFileSync('git',['init','-q',root],{env,timeout:5000})
  const p=store.project(root)
  store.editProject(p.id,{settings:{bridget:true}})
  return store.must('projects',p.id)
}
const sender=project('debut'),recipient=project('fin')
const pending=new Map(),seen=new Set(),unexpected=[]
const incoming=bridge.incoming.bind(bridge)
bridge.incoming=(p,m)=>{
  const at=performance.now()
  incoming(p,m)
  const entry=pending.get(m.id)
  if(!entry||p.id!==entry.project||seen.has(m.id))unexpected.push(m.id)
  else{
    seen.add(m.id)
    entry.resolve({at,m})
  }
}
try{
  await ready()
  const address=(await bridge.session(recipient)).address
  const owner=(await bridge.session(sender)).address
  assert.notEqual(address,owner)
  if(repeat){
    const original=store.agent(sender.id,{name:'Conseil',kind:'auto'})
    const f=store.newThread(original.id)
    const anchor=Number(store.message(f.id,'assistant','Première réponse',{time:Date.now()}))
    const fork=store.fork({thread:f.id,message:anchor})
    const request=action=>bridge.personalAddress(sender,fork.agent,action)
    const sync=async()=>{
      await bridge.syncAddresses(sender)
      assert.equal(store.one('SELECT profile FROM profile_address_changes WHERE project=?',sender.id),undefined)
      return store.pref('personalAddress:'+fork.agent).receipt
    }
    const first=await sync()
    const checkQueue=await queuePolicy(store,bridge,fork.id)
    assert.deepEqual(checkQueue(),{})
    const rule={project:sender.id,level:'agent',profile:fork.agent,generation:0,rule:'work_seconds'}
    const initial=await bridge.limitInfo(sender,rule)
    assert.equal(initial.effective.source,'factory')
    assert.equal(initial.effective.choice.mode,'off')
    const preview=await bridge.limitInfo(sender,{...rule,preview:{revision:initial.revision,choice:{mode:'warn',value:3600}}})
    assert.equal(preview.effective.choice.value,3600)
    assert.equal(preview.effective.source,'agent')
    assert.deepEqual(await bridge.limitInfo(sender,rule),initial)
    const target={level:'profile',profile:fork.agent,generation:0,address:first.address,revision:first.revision}
    await assert.rejects(bridge.call(recipient,'desktop_limits_read',{target,rule:rule.rule,operation:{action:'read'}}),/profil/)
    await assert.rejects(bridge.call(sender,'desktop_limits_read',{target,rule:rule.rule,operation:{action:'set'}}),
      error=>error.code==='invalid_arguments')
    // Contrat de la vraie liaison et du service privé, sans démarrer de mission.
    const guard={task_id:randomUUID(),round:8,idle_deadline_at:Math.floor(Date.now()/1000)+60}
    await assert.rejects(bridge.call(sender,'desktop_release_idle',{...guard,operation:'cancel'}),
      error=>error.code==='invalid_arguments')
    await assert.rejects(bridge.call(sender,'desktop_release_idle',guard),
      error=>error.code==='idle_release_unconfirmed')
    assert.equal((await bridge.session(sender)).address,owner)
    assert.equal(store.one('SELECT count(*) AS total FROM jobs').total,0)
    const parent=store.pref('personalAddress:'+original.id).receipt
    assert.equal(first.profile,fork.agent)
    assert.equal(first.generation,0)
    assert.equal(first.revision,1)
    assert.equal(first.archived,false)
    assert.notEqual(first.address,owner)
    assert.notEqual(first.address,address)
    assert.notEqual(first.address,parent.address)
    assert.equal(bridge.addressOf(original),null)
    assert.equal(bridge.addressOf(store.must('agents',fork.agent)),null)
    const direct=(p,operation)=>bridge.call(p,'desktop_address',{profile:fork.agent,generation:0,operation})
    await assert.rejects(direct(recipient,{action:'reserve'}),/rattachement/)
    store.editThread(fork.id,{archived:true})
    const archived=await sync()
    assert.deepEqual(archived,{...first,archived:true,revision:2})
    const link=await bridge.session(sender),closed=once(link.child,'close')
    link.close()
    await closed
    assert.deepEqual(await request('read'),archived)
    assert.deepEqual(await request('reserve'),archived)
    assert.deepEqual(await bridge.personalAddress(sender,original.id,'read'),parent)
    store.editThread(fork.id,{archived:false})
    await assert.rejects(direct(sender,{action:'restore',address:first.address,revision:first.revision}),/rattachement/)
    const restored=await sync()
    assert.deepEqual(restored,{...first,revision:3})
    const collect={action:'collect',address:first.address,revision:restored.revision}
    await assert.rejects(direct(recipient,collect))
    await assert.rejects(direct(sender,{...collect,revision:first.revision}))
    await assert.rejects(direct(sender,{...collect,action:'confirm',delivery:randomUUID()}))
    assert.equal(await bridge.collectPersonal(sender,fork.agent),false,'boîte vide vérifiée par le maître')
    // Le poste ferme sa liaison. Les envois restent chez le maître jusqu'au retour.
    const personal=(body)=>({to:first.address,id:randomUUID(),issued_at:Math.floor(Date.now()/1000),body,
      reply:false,cross_project_reason:'Vérification de la remise entre deux projets fictifs'})
    const send=q=>bridge.call(recipient,'bridget_send',q)
    const offline=await bridge.session(sender),end=once(offline.child,'close')
    offline.close()
    await end
    const one=personal('Premier avis hors ligne'),two=personal('Deuxième avis hors ligne')
    const withheld=await send(one)
    assert.equal(withheld.status,'in_flight',JSON.stringify(withheld))
    assert.equal((await send(one)).status,'in_flight')
    assert.equal((await send(two)).status,'in_flight')
    assert.equal(store.one('SELECT count(*) AS n FROM incoming').n,0)
    const notice=Promise.withResolvers(),received=[]
    const emit=bridge.emit
    bridge.emit=msg=>{
      if(msg.type==='incoming'){
        received.push(msg.thread)
        if(received.length===2)notice.resolve()
      }
    }
    const reopened=await bridge.session(sender)
    const timeout=setTimeout(()=>notice.reject(Error('Réception personnelle non observée')),4000)
    await notice.promise.finally(()=>clearTimeout(timeout))
    await reopened.mailWork
    assert.deepEqual(received,[fork.id,fork.id])
    assert.deepEqual(store.all('SELECT payload FROM incoming WHERE thread=? ORDER BY rowid',fork.id)
      .map(row=>row.payload.text),[one.body,two.body])
    assert.equal((await send(one)).status,'accepted')
    assert.equal(store.one('SELECT count(*) AS n FROM incoming WHERE thread=?',f.id).n,0)
    const live=personal('Avis sur liaison ouverte'),event=Promise.withResolvers()
    bridge.emit=msg=>{if(msg.type==='incoming'&&msg.thread===fork.id)event.resolve()}
    const sent=await send(live)
    assert.ok(['accepted','in_flight'].includes(sent.status),JSON.stringify(sent))
    const limit=setTimeout(()=>event.reject(Error('Signal de remise personnelle absent')),4000)
    await event.promise.finally(()=>clearTimeout(limit))
    await reopened.mailWork
    bridge.emit=emit
    assert.equal((await send(live)).status,'accepted')
    assert.equal(store.one('SELECT count(*) AS n FROM incoming WHERE thread=?',fork.id).n,3)
    // Sans lecteur, le dépôt reste en attente. L'archivage suivi d'une
    // réouverture ne doit ni le réattribuer ni masquer un blocage de la file.
    const reader=bridge.collectPending
    bridge.collectPending=async()=>{}
    try{
      const prior=personal('Révision précédente')
      assert.equal((await send(prior)).status,'in_flight')
      store.editThread(fork.id,{archived:true})
      assert.equal((await sync()).archived,true)
      store.editThread(fork.id,{archived:false})
      assert.equal((await sync()).revision,5)
      const blocked=await send(personal('Après réouverture'))
      assert.equal(blocked.status,'personal_inbox_pending',JSON.stringify(blocked))
      assert.equal(blocked.delivery_id,undefined)
      assert.match(blocked.reason,/Aucun nouveau dépôt/)
      assert.equal((await send(prior)).status,'in_flight')
      assert.equal(store.one('SELECT count(*) AS n FROM incoming WHERE thread=?',fork.id).n,3)
    }finally{bridge.collectPending=reader}
    console.log('Boîte du clone hors ligne, ordre, signal et reçu vérifiés.')
    console.log('Adresses du parent et du clone, refus du second projet et réouverture après archivage vérifiés.')
  }
  // Les opérateurs du Bureau sont exclus de la liste des agents ordinaires.
  // Seul le choix du destinataire est simulé. Le message passe par le moteur.
  const scope={address,root:recipient.root,projectHost:localHost,reason:'Essai isolé de remise entre deux projets fictifs'}
  bridge.directory=async()=>[{...scope,external:true,host:localHost,state:'connected'}]
  const target=store.agent(sender.id,{name:'Réception',kind:'contact',address})
  const shared=repeat?store.newThread(target.id):null
  const cursor=bridge.cursor.bind(bridge)
  let lastStart=0
  for(const mode of reconnect?['reconnexion']:['repos','lectures','journal lent']){
    const spans=[],tracer=new Tracer(),positions=[]
    const actions=new Actions({store,bridge,workspace:{content:async()=>[]},emit:()=>{},tracer})
    const record=(stage,durationMs,ok=true)=>spans.push({kind:'stage',stage,durationMs,ok})
    bridge.cursor=(...args)=>{
      const result=position(...args)
      positions.push(result)
      return result
    }
    const position=async(...args)=>{
      const start=performance.now()
      try{
        if(mode==='journal lent')await delay(400)
        return await cursor(...args)
      }finally{record('position',performance.now()-start)}
    }
    const n=mode==='journal lent'?Math.min(count,4):count
    for(let i=0;i<n;i++){
      // Plusieurs gestes humains rapprochés, en restant sous le plafond de rafale.
      const pause=150-(performance.now()-lastStart)
      if(pause>0)await delay(pause)
      if(reconnect){
        // Fermer seulement le relais de test de l'auteur. Le temps de départ
        // inclut la reconnexion, le contrôle du projet et le premier envoi.
        const old=bridge.links.get(sender.identity)
        assert.ok(old&&!old.closed)
        bridge.disconnect(sender)
      }
      lastStart=performance.now()
      const f=shared??store.newThread(target.id),key=randomUUID(),body='Essai '+mode+' '+(repeat?0:i)
      const wait=Promise.withResolvers()
      pending.set(key,{project:recipient.id,resolve:wait.resolve})
      const reads=mode==='lectures'?Array.from({length:4},()=>bridge.call(sender,'bridget_ledger',{view:'messages',limit:200})):[]
      const settled=Promise.allSettled(reads)
      const start=performance.now()
      const j=await actions.send({thread:f.id,target:f.target,version:store.getThread(f.id).version,key,text:body,scope})
      record('admission',performance.now()-start,j.phase==='accepted')
      assert.equal(j.phase,'accepted',mode+' envoi '+(i+1)+' après '+seen.size+' remises. '+j.details.reason)
      const timer=setTimeout(()=>wait.reject(Error('Remise non observée')),3000)
      const {at,m}=await wait.promise.finally(()=>clearTimeout(timer))
      assert.equal(m.from,owner)
      assert.equal(m.to,address)
      assert.equal(m.body,j.payload.args.body)
      record('remise',at-start)
      pending.delete(key)
      const results=await settled
      assert.equal(results.filter(r=>r.status==='rejected').length,0)
      const proof=()=>bridge.call(sender,'bridget_ledger',{action:'read',id:key,target:address,
        digest:createHash('sha256').update(m.body).digest('hex')})
      const first=await proof()
      // La copie locale du destinataire peut précéder la confirmation du maître.
      const result=first.delivery_status==='en_vol'?await delay(75).then(proof):first
      assert.equal(result.status,'ok')
      assert.equal(result.sender,owner)
      assert.equal(result.target,address)
      assert.equal(result.id,key)
      assert.equal(result.delivery_status,'recu')
      record('confirmation',performance.now()-start)
      const checked=await actions.inspect(key)
      assert.equal(checked.details.receipt,'recu')
      record('confirmationBureau',performance.now()-start)
      await actions.journals.get(key)?.promise
      if(repeat&&i===0){
        // Sur le moteur jetable seulement, simuler une réponse perdue puis
        // une réutilisation de la même clé avec une enveloppe différente.
        const same=await bridge.call(sender,'bridget_send',j.payload.args)
        assert.equal(same.id,key)
        assert.equal(same.status,'accepted')
        const altered=await bridge.call(sender,'bridget_send',{...j.payload.args,body:body+' modifié'})
        assert.equal(altered.id,key)
        assert.equal(altered.status,'envelope_mismatch')
        assert.equal((await proof()).delivery_status,'recu')
      }
      if(repeat&&i===n-1){
        const id=randomUUID(),answer=Promise.withResolvers(),text='Réponse '+mode
        pending.set(id,{project:sender.id,resolve:answer.resolve})
        const accepted=await bridge.call(recipient,'bridget_send',{to:owner,id,body:text,
          issued_at:Math.floor(Date.now()/1000),in_reply_to:key})
        assert.equal(accepted.id,id)
        assert.ok(['accepted','in_flight'].includes(accepted.status),accepted.reason)
        const limit=setTimeout(()=>answer.reject(Error('Réponse non observée')),3000)
        const received=await answer.promise.finally(()=>clearTimeout(limit))
        pending.delete(id)
        assert.equal(received.m.in_reply_to,key)
        assert.equal(store.job(key).phase,'finished')
        assert.equal(store.thread(f.id).messages.at(-1).body,text)
      }
    }
    await Promise.allSettled(positions)
    assert.equal(unexpected.length,0)
    const summary=stageSummary([...spans,...tracer.spans])
    console.log(JSON.stringify({mode,n,...summary}))
    checkDelays(summary,{admission:null,remise:!reconnect&&n>=100?300:null,
      confirmation:null,confirmationBureau:reconnect?3000:null,storage:n>=100?150:null},n)
  }
  // Mesurer les petits envois séparément. La saisie maximale doit aussi
  // franchir la liaison et le journal sans être raccourcie ni dédoublée.
  if(repeat){
    const actions=new Actions({store,bridge,workspace:{content:async()=>[]},emit:()=>{}})
    const f=store.newThread(target.id),key=randomUUID(),wait=Promise.withResolvers()
    const text='𐐷'.repeat(149999)+'Z'
    const before=seen.size
    pending.set(key,{project:recipient.id,resolve:wait.resolve})
    const job=await actions.send({thread:f.id,target:f.target,version:f.version,key,text,scope})
    assert.equal(job.phase,'accepted',job.details.reason)
    const timer=setTimeout(()=>wait.reject(Error('Texte long non reçu')),4000)
    const {m}=await wait.promise.finally(()=>clearTimeout(timer))
    pending.delete(key)
    assert.equal(m.from,owner)
    assert.equal(m.to,address)
    assert.ok(m.body.includes(text),'le texte intégral doit parvenir au bon destinataire')
    assert.ok(m.body===job.payload.args.body,'le corps reçu diffère de la demande')
    const same=await bridge.call(sender,'bridget_send',job.payload.args)
    assert.equal(same.status,'accepted')
    assert.equal(same.id,key)
    const proof=await bridge.call(sender,'bridget_ledger',{action:'read',id:key,target:address,
      digest:createHash('sha256').update(m.body).digest('hex')})
    assert.equal(proof.delivery_status,'recu')
    assert.equal(proof.sender,owner)
    assert.equal(proof.target,address)
    await actions.journals.get(key)?.promise
    assert.deepEqual(unexpected,[])
    assert.equal(seen.size,before+1)
    console.log('150 000 caractères, dernier caractère et reçu unique vérifiés.')
  }
  assert.equal(pending.size,0)
  assert.equal(seen.size,reconnect?count:2*count+Math.min(count,4)+(repeat?4:0))
}finally{
  assert.equal(await bridge.close(),true)
  store.close()
  await closeChildren()
  rmSync(dir,{recursive:true,force:true})
}
