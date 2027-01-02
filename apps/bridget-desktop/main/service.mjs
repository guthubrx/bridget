import {agentDiscussions} from './agent-discussions.mjs'
import {collectiveTracker} from './collective-activity.mjs'
import {missionPage} from './public-step.mjs'
import {missionDialogue,missionProof} from './branches.mjs'
import {checkFileCount} from '../renderer/piece-limits.mjs'
import {shortcuts,stopQuestion} from '../renderer/shortcuts.mjs'
import {submissionEnvelope} from '../renderer/envelope.mjs'
import {sharedSpeech} from './voix-mac.mjs'
import { layouts } from './layouts.mjs'
import { readMarks,updateMark,markPicture } from './marks.mjs'
import { createHash,randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { join } from 'node:path'
import {removeInWorker} from './thread-removal.mjs'
import {reminderControls,requestProfileWake,withdrawProfileWake,wakeReader} from './personal-wake.mjs'
import { verifiedMailbox } from './personal-inbox.mjs'
import { Store, isTerminalSpace, line, requireThat, uuid } from './store.mjs'
import { sessionControls } from './session-controls.mjs'
import { Bridge, enabled } from './bridge.mjs'
import { Archive } from './archive.mjs'
import { custody,writable } from './custody.mjs'
import { Workspace,humanTerminal } from './workspace.mjs'
import { Local } from './local.mjs'
import { normalizeBriefLevel, normalizeBriefModel } from './spoken-brief.mjs'
import { Actions, checkDeadline, recentContext, offlineDigest } from './actions.mjs'
import { Links,suggest } from './links.mjs'
import { SilenioClient, sanitizeScopeConfig, validateScopeKey } from './silenio.mjs'
import { normalizeRetentionDays, normalizeStepDeleteDays, normalizeAutoSettleDays, optimizeFts, runRetention, storageStatus } from './retention.mjs'
import { inspectWorktrees, cleanWorktree } from './worktree-cleanup.mjs'
import { captureCheckpoint, diffCheckpoint, listCheckpoints, pruneCheckpoints, restoreCheckpoint } from './git-checkpoints.mjs'
import { compactJobEvents } from './sync-delta.mjs'

const MAX_COMPACT_BODY_CHARS=65536

const withoutIdentity=({identity:_identity,...row})=>row
// L’édition d’un brouillon ne change pas la destination. L’inverse est aussi
// vrai. Un choix dans une autre fenêtre doit invalider le réglage encore ouvert.
const choiceOf=f=>createHash('sha256').update(JSON.stringify([f.id,f.target,f.options,f.handoff,f.history])).digest('hex')
function publicCoverage(value){
  if(!value)return
  const {messages,shortened,older,tools,failed,incomplete,accepted,declined}=value
  if(typeof older!=='boolean'||typeof incomplete!=='boolean'||
    ![messages,shortened,tools,failed,accepted,declined].every(n=>Number.isSafeInteger(n)&&n>=0)||
    messages<1||messages>200||shortened>messages||failed>tools)return
  return {messages,shortened,older,tools,failed,incomplete,accepted,declined}
}
function publicJob(job){
  if(!job)return null
  const p=job.payload
  // Un ancien reçu a perdu le motif détaillé. Ne pas déduire une absence
  // au catalogue, ni altérer le reçu privé ou remettre le message en file.
  const legacy=job.phase==='refused'&&!job.task&&job.details.code==='routing_candidate_unavailable'&&
    job.details.reason?.startsWith('Aucune combinaison compatible dans le catalogue.')
  const details=legacy?{...job.details,reason:'Aucun agent n’a démarré pour cette demande. Votre message est conservé. Pour le reprendre sans le renvoyer, cliquez sur « Récupérer le texte ».'}:job.details
  return {...job,details:{...details,human:(job.details.human||[]).map(h=>({...h,canAccept:sufficientFacts(h.facts)}))},payload:{target:p.target,name:p.name,question:p.question,options:p.options,files:p.files,
    address:p.address,reference:p.reference,base:p.args?.expected_base_commit,workspace:p.args?.workspace?.strategy,resume:Boolean(p.args?.resume_task_id),recap:p.recap,coverage:publicCoverage(p.coverage),retryOf:p.retryOf}}
}
function agentData(row) {
  const clean={...row,name:line(row.name)}
  if(row.options)clean.options=runtimeFields(row.options)
  return clean
}
function runtimeFields(data={}){
  const valid=['engine','model','machine','effort','account','service','access','workspace','localModel','reason']
  const result={}
  for(const name of valid)if(typeof data[name]==='string') result[name]=data[name].trim().slice(0,240)
  if(typeof data.resume==='boolean')result.resume=data.resume
  requireThat(!result.access||['read','edit'].includes(result.access),'Accès inconnu.')
  return result
}
function safeSettings(value={}) {
  const o={}
  for(const k of ['bridget','kairn','iris','readOnly','autoSummary','autoTitle','brief','hints','notify','externalLinks','desktopNotifications','confirmStop','quotaRelay','spokenBriefDisabled']){
    if(typeof value[k]==='boolean')o[k]=value[k]
  }
  for(const k of ['writer','voice','summaryInstructions','titleInstructions','kairnProject','kairnUrl','consoleUrl']){
    if(typeof value[k]==='string')o[k]=value[k].trim().slice(0,800)
  }
  if(typeof value.briefLevel==='string')o.briefLevel=normalizeBriefLevel(value.briefLevel)
  if(typeof value.briefModel==='string')o.briefModel=normalizeBriefModel(value.briefModel)
  if(['transfer','also'].includes(value.voiceFollowDefault))o.voiceFollowDefault=value.voiceFollowDefault
  if([0,10,20,30,40,50].includes(value.contactDelay))o.contactDelay=value.contactDelay
  if(value.speed)o.speed=Math.min(260,Math.max(100,Number(value.speed)||175))
  if(value.retentionDays!==undefined)o.retentionDays=normalizeRetentionDays(value.retentionDays)
  if(value.stepDeleteDays!==undefined)o.stepDeleteDays=normalizeStepDeleteDays(value.stepDeleteDays)
  if(value.autoSettleDays!==undefined)o.autoSettleDays=normalizeAutoSettleDays(value.autoSettleDays)
  if(value.shortcuts!==undefined)o.shortcuts=shortcuts(value.shortcuts)
  if(value.runtime)o.runtime=runtimeFields(value.runtime)
  if(value.channels)o.channels=Object.fromEntries(['permission','incident','resultat'].map(k=>[k,value.channels[k]==='coupe'?'coupe':'app']))
  if(value.savedModels)o.savedModels=value.savedModels.filter(v=>typeof v==='string').slice(0,40)
  if(Array.isArray(value.savedViews)){
    o.savedViews=value.savedViews
      .filter(v=>v&&typeof v==='object'&&typeof v.id==='string'&&v.id.length<=64&&typeof v.name==='string'&&v.name.trim())
      .slice(0,24)
      .map(v=>({
        id:v.id.slice(0,64),
        name:v.name.trim().slice(0,48),
        project:typeof v.project==='string'?v.project.trim().slice(0,120):'',
        board:typeof v.board==='string'?v.board.slice(0,8192):'',
        thread:typeof v.thread==='string'?v.thread.slice(0,64):''
      }))
  }
  if(Array.isArray(value.pinnedDiscussions)){
    o.pinnedDiscussions=value.pinnedDiscussions
      .filter(v=>v&&typeof v==='object'&&uuid(v.channel)&&uuid(v.thread))
      .slice(0,32)
      .map(v=>({
        channel:v.channel,
        thread:v.thread,
        title:typeof v.title==='string'?v.title.trim().replace(/[\p{Cc}\p{Cf}]/gu,' ').slice(0,120)||'Fil de groupe':'Fil de groupe',
        project:typeof v.project==='string'?v.project.trim().slice(0,120):''
      }))
  }
  return o
}

// La liaison native exige une référence et une date pour chaque message.
export const advisorMessage=(to,scope)=>({to,body:advisorNotice(scope),reply:false,id:randomUUID(),issued_at:Math.floor(Date.now()/1000)})
const advisorNotice=scope=>'Je te nomme conseiller. '+(scope==='all'?'Tu peux agir sur tous les agents.':'Tu peux agir sur les agents de ce projet.')+
  ' Tu peux leur écrire en plein travail (bridget_send, intent=steer), changer l’ordre de leur file et arrêter leur mission (bridget_task_cancel avec l’identifiant de l’agent). Ils verront que tu parles en mon nom. N’interviens que si c’est utile, explique toujours pourquoi, et demande-moi avant un choix qui me revient. Tu ne peux nommer personne ni élargir des droits. Aucune réponse attendue.'

export function sufficientFacts(facts){
  if(!facts||facts.duration!=='once'||facts.paths_cited_truncated||facts.paths_cited_changed)return false
  const filled=v=>typeof v==='string'&&v.trim().length>0
  const paths=Array.isArray(facts.paths_cited)&&facts.paths_cited.length>0&&facts.paths_cited.every(filled)
  if(!filled(facts.command)&&!paths)return false
  if(facts.effects?.command===true&&(!filled(facts.command)||!filled(facts.cwd)))return false
  if(facts.effects?.file_write===true&&!paths)return false
  return ['network','command','file_write'].every(k=>typeof facts.effects?.[k]==='boolean')
}

export function permission(job,id,choice,shown) {
  const h=job?.details.human?.find(v=>v.id===id)
  requireThat(uuid(id)&&job?.phase==='decision'&&h&&h.request===shown?.request&&
    ['accept','decline'].includes(choice)&&h.options.includes(choice)&&
    job.details.pending?.some(r=>r.request_id===h.request&&r.verdict==='human'),
    'La décision a changé. Relisez le reçu.')
  checkDeadline(job.details.pending.find(r=>r.request_id===h.request&&r.verdict==='human'))
  if(choice==='accept'){
    requireThat(sufficientFacts(h.facts),'Commande ou effets incomplets. Ouvrez la demande dans Bridget.')
    requireThat(isDeepStrictEqual(shown.facts,h.facts),'Les effets de la demande ont changé. Vérifiez le reçu.')
  }
  return {...h,kind:'permission',choice}
}

export function desktopService({dir,binary,voiceKit,emit,pick,confirm,authorizeImmediate=confirm,env,cli,stationLabel,tracer=null,cacheRoot,isTransferActive=null,isClosing,checkpoint}) {
  const s=new Store(join(dir,'desktop.db'))
  const workspace=new Workspace(s,join(dir,'pieces'),cacheRoot)
  const archive=new Archive({store:s,workspace,binary})
  const silenio=new SilenioClient({dir,store:s,env})
  const initialProbe=silenio.refresh().catch(()=>{})
  // Si les règles ne sont pas lisibles, ne jamais transmettre de résumé externe.
  const isSilenioProtected=threadId=>{
    try{return Boolean(threadId&&silenio.resolveForThread(threadId).effective.enabled)}
    catch{return true}
  }
  const isSilenioLocalMasked=threadId=>{
    try{
      if(!threadId)return false
      const eff=silenio.resolveForThread(threadId).effective
      return Boolean(eff.enabled&&eff.maskLocal)
    }catch{return true}
  }
  const local=new Local(workspace,{cli,env,sharedVoice:sharedSpeech(voiceKit),audioCacheDir:join(dir,'audio-cache'),isSilenioProtected,isSilenioLocalMasked})
  const links=new Links(s)
  let stopping=false,prompt=null,preparing=null,draining=null
  // Les postes voisins reçoivent uniquement un signal de changement.
  // Renvoyer le texte provisoire avec la lecture autorisée du fil concerné.
  const partials=new Map()
  const safeEmit=msg=>{
    if(stopping)return
    if(msg.type==='chunk'&&msg.key){
      tracer?.markJobChunk?.(msg.key)
      if(msg.thread){
        if(typeof msg.delta==='string'&&Number.isSafeInteger(msg.offset)&&msg.offset>=0){
          const prev=partials.get(msg.key)?.text||''
          const next=msg.offset===prev.length?prev+msg.delta:msg.offset<prev.length?prev.slice(0,msg.offset)+msg.delta:prev
          partials.set(msg.key,{thread:msg.thread,text:next})
        }else if(typeof msg.text==='string'){
          partials.set(msg.key,{thread:msg.thread,text:msg.text})
        }
      }
    }else if(msg.type==='job'&&msg.key){
      tracer?.markJobPhase?.(msg.key,msg.phase)
      if(msg.phase!=='working')partials.delete(msg.key)
    }
    emit(msg)
  }
  const bridge=new Bridge({store:s,binary,cli,env,cacheRoot,emit:msg=>{
    if(msg.type==='refresh-job')actions.inspect(msg.key).catch(()=>{})
    else if(msg.type==='incoming'&&msg.key){
      const job=s.job(msg.key)
      actions.afterResult(job)
      if(job?.kind==='message')actions.release(job.thread)
      safeEmit({...msg,type:'job',phase:'finished'})
    }else if(msg.type==='incoming'&&msg.thread){
      if(msg.personalRequest)actions.release(msg.thread)
      actions.restoreThreadPending(msg.thread).catch(()=>{})
      safeEmit(msg)
    }else safeEmit(msg)
  }})
  const collective=collectiveTracker(bridge,s,safeEmit,isSilenioProtected)
  bridge.observeCollective=collective.journal
  const actions=new Actions({store:s,bridge,workspace,archive,local,silenio,tracer,emit:safeEmit,stationLabel})
  bridge.preparePersonalRequest=(...args)=>actions.preparePersonalRequest(...args)
  setTimeout(()=>{if(!stopping&&s.db.isOpen)actions.resumeWaiting()},4000).unref()
  const project=id=>s.must('projects',id)
  // Après une demi-heure sans travail, Bridget arrête le programme de l'agent.
  // Sa conversation reste, et il la retrouve au prochain message.
  const asleep=row=>{
    const agent=s.one('SELECT kind,lifetime FROM agents WHERE id=?',row.target)
    if(row.archived||agent?.kind!=='auto'||agent.lifetime!=='persistent'||!s.pref('reprise',false))return false
    const last=s.one("SELECT phase,ended,task FROM jobs WHERE thread=? AND kind='mission' ORDER BY started DESC,rowid DESC LIMIT 1",row.id)
    return Boolean(last?.task&&last.ended&&Date.now()-last.ended>1800000)
  }
  const checkChoice=(id,expected)=>{
    if(expected!==undefined)requireThat(expected===choiceOf(s.getThread(id)),
      'Le choix de l’agent ou du modèle a changé. Vérifiez le fil avant de continuer. Aucun message envoyé.')
  }
  const thread=(id,before,around,waitingOffset,{compactEvents=false}={})=>{
    const row=s.thread(id,before,around,waitingOffset)
    // Une conversation en lecture seule reste consultable après une passation.
    let offlineRecipient=null
    if(!row.archived&&row.custody==='active'){
      try{offlineRecipient=actions.deliveryChoice(id)}catch{ /* pas de remise automatique */ }
    }
    const mapped=row.jobs.map(publicJob)
    if(!before&&!around&&!stopping)collective.observe(row,mapped)
    const jobs=compactEvents?compactJobEvents(mapped):mapped
    for(const job of jobs){
      const partial=partials.get(job.key)
      if(partial?.thread===id&&job.phase==='working'&&job.kind==='local')job.partialText=partial.text
    }
    const messages=compactEvents&&Array.isArray(row.messages)?row.messages.map(m=>{
      if(typeof m.body==='string'&&m.body.length>MAX_COMPACT_BODY_CHARS){
        return {...m,body:m.body.slice(0,MAX_COMPACT_BODY_CHARS),bodyTruncated:true,bodyLength:m.body.length}
      }
      return m
    }):row.messages
    return {...row,messages,immediateSend:true,offlineRecipient,control:actions.control(row),choice:choiceOf(row),jobs,silenioProtected:isSilenioProtected(id),asleep:asleep(row),unread:before||around?[]:s.unread(id)}
  }
  bridge.terminalAllowed=(contact,threadId)=>{
    const row=s.one('SELECT id FROM threads WHERE agent=? AND archived=0 ORDER BY updated DESC,rowid DESC LIMIT 1',contact)
    return !!row&&(!threadId||threadId===row.id)&&custody(s,contact).state==='active'&&
      !isSilenioProtected(row.id)&&!s.one('SELECT 1 FROM silenio_threads WHERE thread=? AND handle IS NOT NULL',row.id)
  }
  function terminalView(row,search=false,resume){
    if(row.archived||custody(s,row.agent).state!=='active'||row.silenioProtected||row.silenioActiveHandle||isSilenioProtected(row.id))return
    const a=s.must('agents',row.agent)
    if(a.kind!=='contact'||!uuid(a.address)||a.project!==row.project)return
    const p=project(row.project)
    // Aucun identifiant de session, d’agent ou de projet fourni par le cache.
    const query={id:p.id,contact:a.id,threadId:row.id,compact:true}
    if(!search&&typeof resume?.cursor==='string'&&uuid(resume.cursor)&&Number.isSafeInteger(resume.from)&&resume.from>0){
      query.cursor=resume.cursor
      query.from=resume.from
    }
    return bridge.subagents(p,query,search).then(page=>{
      const current=s.getThread(row.id)
      requireThat(current.agent===row.agent&&current.project===row.project&&!current.archived&&
        custody(s,current.agent).state==='active'&&!isSilenioProtected(row.id),'Ce fil a changé. Rouvrez la conversation.')
      return query.cursor&&page.live?{...page,resumeFrom:query.from}:page
    })
  }
  const disconnect=()=>{
    for(const p of s.all('SELECT * FROM projects')){
      links.invalidate(p)
      if(!enabled(s,p,'bridget'))bridge.disconnect(p)
    }
  }
  async function questions({key,project:projectId}){
    if(key){
      const job=s.job(key)
      requireThat(job,'Reçu introuvable.')
      return bridge.questions(project(job.project),job.child||job.payload.address)
    }
    const p=project(projectId)
    const link=await bridge.session(p)
    return bridge.questions(p,link.address)
  }
  function closeTerminals(){
    if(draining)return draining
    draining=(async()=>{
      if(preparing)await preparing.catch(()=>{})
      const active=prompt
      if(active&&!active.sent){
        active.sent=true
        active.answer('Escape')
      }
      await Promise.all([workspace.close(),active?.exited])
    })().finally(()=>{draining=null})
    return draining
  }
  // Accès complet de ce poste : une seule décision, pour tous les projets.
  function launchAccess(full){
    if(Boolean(s.pref('launch',null))===full)return
    s.setPref('launch',full?{time:Date.now()}:null)
    const prefs=s.pref('prefs')||{}
    s.setPref('prefs',{...prefs,runtime:{...prefs.runtime,access:full?'edit':'read'}})
    safeEmit({type:'launch',full})
  }
  bridge.onAccess=launchAccess
  // Un navigateur n'a pas de flux d'événements : garder l'issue pour qu'il la relise.
  const results=new Map()
  function settled(data){
    if(data.type!=='confirmed')return
    results.set(data.id,{exitCode:data.exitCode,...(data.message?{message:data.message}:{})})
    if(results.size>40)results.delete(results.keys().next().value)
  }
  // Une page fermée pendant la question ne doit pas bloquer les décisions suivantes.
  function expire(){
    const open=prompt
    setTimeout(()=>{if(prompt===open&&!open.sent){open.sent=true;open.answer('Escape')}},180000).unref()
  }
  async function accessDecision(choice){
    requireThat(['full','off'].includes(choice),'Accès inconnu.')
    const terminal=await humanTerminal(null,{kind:'access',choice},data=>{
      if(data.type==='confirmed'){
        if(data.exitCode===0&&!stopping)launchAccess(choice==='full')
        prompt=null
        settled(data)
      }
      safeEmit(data)
    })
    prompt={...terminal,request:{kind:'access',choice}}
    expire()
    return {id:prompt.id}
  }
  async function decision({key,kind,id,choice,shown,answers,revision,project:projectId,agent}){
    requireThat(!prompt,'Une confirmation est déjà ouverte.')
    if(kind==='access')return accessDecision(choice)
    const checkThread=key&&(kind!=='permission'||choice!=='decline')
    if(checkThread)actions.requireAgentAccess(s.job(key)?.thread)
    const job=key?await actions.inspect(key):null
    const p=project(job?.project||projectId)
    bridge.assert(p)
    let request
    if(kind==='rights'){
      requireThat(!key&&!id&&['read','edit','revoke'].includes(choice),'Autorisation de délégation inconnue.')
      requireThat(choice!=='edit'||!p.settings.readOnly,'Ce projet est limité à la lecture.')
      await workspace.inside(p)
      const link=await bridge.session(p)
      bridge.assert(p)
      request={kind,choice,address:link.address,root:p.root}
    }else if(kind==='maintainer'){
      requireThat(!key&&!id&&choice==='transfer','Transfert de mainteneur inconnu.')
      const profile=s.must('agents',agent)
      requireThat(profile.project===p.id,'Cet agent appartient à un autre projet.')
      const fresh=await bridge.maintainerTransfer(p,profile)
      requireThat(shown?.from===fresh.from&&shown?.to===fresh.to&&shown?.revision===fresh.revision&&shown?.targetRevision===fresh.targetRevision&&shown?.generation===fresh.generation,
        'Le titulaire ou les droits ont changé. Rouvrez le menu pour vérifier le transfert.')
      request={kind,choice,agent,...fresh,command:randomUUID()}
    }else if(kind==='advisor'){
      requireThat(!key&&!id&&['project','all','revoke'].includes(choice),'Rôle de conseiller inconnu.')
      const profile=s.must('agents',agent)
      requireThat(profile.project===p.id,'Cet agent appartient à un autre projet.')
      const address=bridge.addressOf(profile)
      requireThat(address,'Cet agent n’a pas encore travaillé avec Bridget. Écrivez-lui une première demande, puis nommez-le.')
      request={kind,choice,agent,address}
    }else if(kind==='permission'){
      request=permission(job,id,choice,shown)
    }else{
      const items=await questions({key,project:projectId})
      const question=items.find(r=>r.request_id===id)
      requireThat(question?.can_respond===true && question.revision===revision && question.state==='pending','Question absente, modifiée ou déjà traitée.')
      request={kind:'answer',id,revision,answers,command:randomUUID()}
    }
    if(checkThread)actions.requireAgentAccess(job.thread)
    const saved=kind==='rights'?'rights:'+p.identity:kind==='advisor'?'advisor:'+agent:kind==='maintainer'?'maintainer:'+request.command:'decision:'+id
    const previous=s.pref(saved,null)
    // Donner ou retirer un rôle deux fois a le même effet : rien à vérifier avant.
    requireThat(!previous||kind==='advisor'||previous.stage==='dismissed'||(kind==='rights'&&previous.stage==='submitted'),
      'Une décision est déjà enregistrée. Vérifiez le reçu.')
    requireThat(!prompt,'Une confirmation est déjà ouverte.')
    s.setPref(saved,{stage:'preparing',request,record:previous?.record})
    try{
      const terminal=await humanTerminal(p,request,data=>{
        if(data.type==='confirmed'){
          const stage=data.exitCode===125?'dismissed':data.exitCode===0?'submitted':'unknown'
          const record=kind==='rights'&&stage==='submitted'?{root:p.root,choice,time:Date.now()}:previous?.record
          if(!stopping)s.setPref(saved,{stage,request,record})
          prompt=null
          settled(data)
          // L'agent apprend son rôle de la bouche de l'utilisateur, une seule fois.
          if(kind==='advisor'&&stage==='submitted'&&choice!=='revoke'&&!stopping)
            bridge.call(p,'bridget_send',advisorMessage(request.address,choice)).catch(()=>safeEmit({type:'issue',message:'Le rôle est donné. L’agent n’a pas pu en être averti : dites-le-lui dans la conversation.'}))
        }
        safeEmit(data)
      })
      if(!results.has(terminal.id)){
        prompt={...terminal,request,projectId:p.id,key}
        expire()
      }
      return {id:terminal.id}
    }catch(error){s.setPref(saved,previous);throw error}
  }
  // Un reçu demandé pendant la préparation rejoint le même dépôt. Les
  // fenêtres concurrentes ne peuvent pas préparer deux fois le même brouillon.
  const preparations=new Map()
  async function submit(q,name,send){
    const offline=name==='queueOffline'
    if(!offline)checkChoice(q.thread,q.expectedChoice)
    const {key,thread,target,version}=q
    // Le même geste peut être observé par le navigateur et la fenêtre locale.
    // Les deux chemins réservent la clé avant la première lecture distante.
    requireThat(!preparations.has(key)&&(offline||!s.one('SELECT 1 FROM waiting WHERE id=?',key)&&
      !s.one('SELECT 1 FROM offline_receipts WHERE id=?',key)),
      'Cet envoi est déjà en cours. Vérifiez son reçu.')
    const draft=!offline&&q.delegate!==true
    if(draft)requireThat(![...preparations.values()].some(p=>p.draft&&p.thread===thread&&p.version===version),
      'Ce brouillon est déjà en cours d’envoi.')
    const {promise,resolve}=Promise.withResolvers()
    preparations.set(key,{thread,target,version,draft,done:promise})
    try{return await send(offline?null:createHash('sha256').update(submissionEnvelope(name,q)).digest('hex'))}
    finally{preparations.delete(key);resolve()}
  }
  function deposit(key,submission){
    // Un dépôt local ne prouve ni transport ni lecture. La file et le
    // journal échangent la même clé dans une transaction atomique.
    const {thread,target}=submission??{}
    if(!uuid(key)||!uuid(thread)||!uuid(target))return null
    if(submission.offline===true){
      if(typeof submission.stamp!=='string'||!/^[a-f0-9]{64}$/.test(submission.stamp))return null
      const previous=s.one('SELECT digest FROM offline_receipts WHERE id=?',key)
      if(!previous)return s.one('SELECT 1 FROM waiting WHERE id=?',key)||s.job(key)?null:{key,thread,absent:true}
      return previous.digest===offlineDigest({key,thread,target},submission.stamp)?{key,thread,verified:true}:null
    }
    const check=(row,result)=>{
      if(!row)return null
      if(submission.stamp===undefined)return result
      return typeof row.deposit==='string'&&row.deposit===submission.stamp?{...result,verified:true}:null
    }
    const job=s.one("SELECT thread,json_extract(payload,'$.target') AS target,json_extract(payload,'$.deposit') AS deposit FROM jobs WHERE key=?",key)
    if(job)return job.thread===thread&&job.target===target?check(job,{key,thread}):null
    const queued=s.one('SELECT deposit FROM waiting WHERE id=? AND thread=? AND target=?',key,thread,target)
    if(queued)return check(queued,{waiting:key,thread})
    // Une intervention peut avoir déjà absorbé la ligne. Exclure les copies.
    const messages=s.all(`SELECT json_extract(meta,'$.deposit') AS deposit FROM messages WHERE thread=? AND role='user'
      AND json_extract(meta,'$.copied') IS NULL AND json_extract(meta,'$.during') IN ('now','next','confirmed')
      AND json_extract(meta,'$.target')=? AND coalesce(json_extract(meta,'$.submission'),json_extract(meta,'$.receipt'))=? LIMIT 2`,
      thread,target,key)
    return messages.length===1?check(messages[0],{key,thread}):null
  }
  // Le fil est déjà durable. Son ouverture ne dépend ni du réseau ni de la
  // disponibilité immédiate du registre. La réconciliation reprend au démarrage.
  const syncProfile=row=>{
    if(!stopping&&row?.project)bridge.syncAddresses(project(row.project)).catch(()=>{})
    return row
  }
  const scanWakes=wakeReader({store:s,bridge,actions})
  let wakeTimer
  // Le calendrier fonctionne aussi avec une fenêtre sans service partagé.
  // Une échéance proche ne doit pas accélérer la lecture de tous les reçus.
  let wakeReadFailed=false
  function inspectWakes(){
    try{
      pollWakes()
      wakeReadFailed=false
    }catch{
      if(stopping||isClosing?.()||!s.db.isOpen)return
      wakeTimer=setTimeout(inspectWakes,2000).unref()
      if(!wakeReadFailed)safeEmit({type:'issue',message:'Lecture des rappels interrompue. Bridget va vérifier à nouveau leur état.'})
      wakeReadFailed=true
    }
  }
  function pollWakes(){
    clearTimeout(wakeTimer)
    if(stopping||isClosing?.()||!s.db.isOpen)return
    if(checkpoint?.()){wakeTimer=setTimeout(inspectWakes,250).unref();return}
    if(!s.one('SELECT 1 FROM profile_wake_grants WHERE revoked=0 AND confirmed=0 OR used=1 AND schedule IN (SELECT id FROM waiting) LIMIT 1'))return
    const projects=s.all('SELECT * FROM projects').filter(p=>enabled(s,p,'bridget'))
    const delay=scanWakes(projects)
    if(delay)wakeTimer=setTimeout(inspectWakes,Math.min(delay,16000)).unref()
  }
  wakeTimer=setTimeout(inspectWakes,0).unref()
  const commands={
    markUpdate:q=>updateMark(s,q),
    markPicture:q=>markPicture(s,q),
    tree:async()=>{
      if(!silenio.cached.checkedAt){
        await Promise.race([initialProbe,new Promise(r=>setTimeout(r,300).unref())])
      }
      const tree=s.tree()
      const {reports,linkedFiles}=await workspace.publishedReports()
      const projects=tree.projects.map(row=>{
        const rule=reports.get(row.id),project=withoutIdentity(row)
        if(linkedFiles)return {...project,linkedFiles:true}
        return rule?{...project,reportFolders:[rule.alias,rule.root]}:project
      })
      return {...tree,uploadRoomV1:true,marks:readMarks(s),projects,silenio:silenio.snapshot()}
    },
    createProject:async args=>{
      const result=await workspace.createProject(args)
      if(result.exists)return result
      const project=result.project.id
      const recent=s.list({project}).rows[0]
      if((args.directory||args.terminalAttach===true)&&!recent&&args.homeIfEmpty===true)return {project}
      const thread=recent||syncProfile(s.startConversation({project}))
      return {project,thread:thread.id}
    },
    project:async()=>{
      const files=await pick('directory')
      if(!files?.length)return null
      return withoutIdentity(await workspace.project(files[0]))
    },
    editProject:({id,name,settings,collapsed})=>{
      const row=s.editProject(id,{name,settings:settings?safeSettings(settings):undefined,collapsed})
      disconnect()
      return withoutIdentity(row)
    },
    group:({project,data})=>s.group(project,data),
    ungroup:({id})=>s.ungroup(id),
    label:({data})=>s.label(data),
    unlabel:({id})=>s.unlabel(id),
    setAgentLabels:q=>s.setAgentLabels(q),
    reorderTree:q=>s.reorderTree(q),
    ...sessionControls(s,bridge,isSilenioProtected,authorizeImmediate),
    setQuickAccess:q=>s.setQuickAccess(q),
    businessProject:({data})=>{const bp=s.businessProject(data);disconnect();return bp},
    assignBusinessProject:({project:projectId,businessProject})=>{const row=s.assignBusinessProject(projectId,businessProject);disconnect();return withoutIdentity(row)},
    agent:async({project:projectId,data,renameCard,previous})=>{
      if(renameCard===true){
        const a=s.must('agents',data.id)
        requireThat(a.project===projectId&&a.name===previous,'La fiche a changé. Actualisez la liste.')
        const name=line(data.name,80)
        return s.agent(projectId,{id:a.id,name:a.address?await bridge.renameContact(project(projectId),a,name):name})
      }
      const cleaned=agentData(data)
      if(!data.id&&data.kind==='contact'){
        if(typeof data.terminalHost==='string'){
          if(data.terminalAttach===true&&data.autoPlace===true){
            const source=(projectId?s.one('SELECT * FROM projects WHERE id=?',projectId):null)
            const chosenSource=source&&enabled(s,source,'bridget')?source:s.all('SELECT * FROM projects').find(q=>enabled(s,q,'bridget'))
            requireThat(chosenSource,'Activez la liaison Bridget dans les réglages d’un projet.')
            const rows=await bridge.terminalNames(chosenSource,null,0)
            const live=rows.find(r=>r.address===data.address&&r.host===data.terminalHost&&r.name===cleaned.name)
            requireThat(live,'La session du terminal a changé. Relancez la recherche.')
            return s.transaction(()=>{
              let targetProject=null
              if(live.project){
                const matched=s.one('SELECT * FROM projects WHERE id=?',live.project)
                if(matched&&!isTerminalSpace(matched)){
                  if(!enabled(s,matched,'bridget'))s.editProject(matched.id,{settings:{...matched.settings,bridget:true}})
                  targetProject=matched
                }
              }
              if(!targetProject)targetProject=s.ensureTerminalSpace(join(dir,'terminaux'))
              return s.attachTerminal(targetProject.id,live)
            })
          }
          const p=project(projectId)
          if(data.terminalAttach===true){
            const source=enabled(s,p,'bridget')?p:s.all('SELECT * FROM projects').find(q=>enabled(s,q,'bridget'))
            requireThat(source,'Activez la liaison Bridget dans les réglages du projet.')
            const rows=await bridge.terminalNames(source,null,0)
            const live=rows.find(r=>r.address===data.address&&r.host===data.terminalHost&&r.name===cleaned.name)
            requireThat(live,'La session du terminal a changé. Relancez la recherche.')
            if(data.verifiedProject===true)requireThat(live.project===p.id,
              'Le projet de cette session a changé. Actualisez la liste des terminaux avant de la rouvrir.')
            requireThat(!live.project||live.project===p.id,'Choisissez le projet du terminal pour retrouver ses échanges.')
            return s.transaction(()=>{
              const fresh=project(p.id)
              requireThat(fresh.root===p.root&&fresh.identity===p.identity,'Le dossier du projet a changé.')
              if(!enabled(s,fresh,'bridget')){
                requireThat(data.activate===true&&data.verifiedProject!==true,'Activez Bridget pour ce projet.')
                s.editProject(p.id,{settings:{...fresh.settings,bridget:true}})
              }
              return s.attachTerminal(p.id,live)
            })
          }
          // Classer une présence crée uniquement une fiche locale. La remise
          // reste soumise au répertoire et à la vérification du projet.
          const rows=await bridge.terminalNames(p,cleaned.name,0)
          requireThat(rows.some(r=>r.address===data.address&&r.host===data.terminalHost&&r.name===cleaned.name),
            'La session du terminal a changé. Relancez la recherche.')
          return s.agent(p.id,{kind:'contact',name:cleaned.name,address:data.address})
        }
        if(data.moveFromTerminalSpace===true&&uuid(data.address)){
          const p=project(projectId)
          requireThat(!isTerminalSpace(p),'Choisissez un projet du Bureau pour classer cette conversation.')
          const existing=s.one("SELECT * FROM agents WHERE kind='contact' AND address=? LIMIT 1",data.address)
          requireThat(existing&&isTerminalSpace(s.one('SELECT * FROM projects WHERE id=?',existing.project)),
            'Cette session n’est plus dans l’espace Terminaux.')
          return s.transaction(()=>{
            const fresh=project(p.id)
            if(!enabled(s,fresh,'bridget')){
              requireThat(data.activate===true,'Activez Bridget pour ce projet.')
              s.editProject(p.id,{settings:{...fresh.settings,bridget:true}})
            }
            return s.attachTerminal(p.id,{address:existing.address,name:existing.name})
          })
        }
        const p=project(projectId)
        const rows=await bridge.directory(p,data.external===true)
        requireThat(rows.some(a=>a.address===data.address),'Cet agent n’est plus annoncé dans le projet. Actualisez le répertoire.')
      }
      return syncProfile(s.agent(projectId,cleaned))
    },
    newThread:async({agent,title,childAddress})=>{
      if(childAddress!==undefined){
        // Consultation du fil direct, sans réveil de l’agent. Deux ouvertures
        // concurrentes retrouvent le même fil, même après une passation.
        const a=s.must('agents',agent)
        requireThat(a.kind==='contact'&&uuid(childAddress)&&a.address===childAddress,'Ce sous-agent a changé. Actualisez la liste.')
        const direct=s.one('SELECT id FROM threads WHERE agent=? AND target=? AND archived=0 ORDER BY updated DESC,rowid DESC LIMIT 1',agent,agent)
        if(direct)return s.getThread(direct.id)
        return s.newThread(agent,title)
      }
      const created=syncProfile(s.newThread(agent,title))
      if(typeof bridge.setAgentDormant==='function'){
        const a=s.one('SELECT * FROM agents WHERE id=?',created.agent)
        const p=a?s.one('SELECT * FROM projects WHERE id=?',a.project):null
        if(p&&a){
          const serverFreeze=await bridge.setAgentDormant(p,a,false)
          if(serverFreeze?.synced||serverFreeze?.notice)return {...created,serverFreeze}
        }
      }
      return created
    },
    migrationPreview:({thread})=>{
      const from=s.getThread(thread).forkedFrom
      requireThat(from?.thread&&!from.side,'Choisissez une bifurcation directe de ce projet.')
      return s.previewMigration({thread:from.thread,branch:thread})
    },
    limitInfo:q=>bridge.limitInfo(project(q.project),q),
    profileMailbox:q=>verifiedMailbox(bridge,project(q.project),q),
    profileWakeInfo:async q=>{
      const verified=await verifiedMailbox(bridge,project(q.project),q)
      const {revision}=s.pref('personalAddress:'+q.profile).receipt
      return {...verified,revision,choice:actions.deliveryChoice(verified.thread),rows:reminderControls(s,q.profile,verified.thread)}
    },
    profileWake:async q=>{
      const current=()=>requireThat(q.choice===actions.deliveryChoice(q.thread),
        'Les réglages du fil ont changé. Rouvrez les rappels du profil.')
      current()
      try{
        requireThat(q.action===undefined||q.action==='withdraw','Action de rappel inconnue.')
        const operation=q.action==='withdraw'?withdrawProfileWake:requestProfileWake
        return await operation(bridge,project(q.project),q,async(...args)=>{
          current()
          const agreed=await confirm(...args)
          if(agreed)current()
          return agreed
        })
      }finally{inspectWakes()}
    },
    startConversation:({project:id,label})=>syncProfile(s.startConversation({project:project(id).id,label})),
    fork:({thread:id,message,side,quote})=>syncProfile(s.fork({thread:id,message,side:side===true,quote})),
    held:async q=>{
      if(q.operation==='interrupt'&&!await authorizeImmediate('held',q))return null
      return actions.held(q,{fromClient:true})
    },
    queueOffline:q=>submit(q,'queueOffline',()=>actions.queueOffline(q)),
    list:query=>s.list(query),
    thread:({id,before,around,restoring,forRemoval,waitingOffset,compactEvents,terminal,terminalResume})=>{
      if(restoring&&!s.one('SELECT 1 FROM threads WHERE id=?',id))return {id,missing:true}
      if(forRemoval){
        const {agent,title,project,version,updated}=s.getThread(id)
        return {id,agent,title,project,version,updated}
      }
      // Les fenêtres antérieures ne savent pas demander la page suivante.
      requireThat(waitingOffset!==null,'Vérifiez la page des messages en attente.')
      const row=thread(id,before,around,waitingOffset===undefined?null:waitingOffset,{compactEvents:compactEvents===true})
      const read=terminal===true&&!before&&!around&&terminalView(row,false,terminalResume)
      return read?read.then(terminalPage=>({...row,terminalPage}),()=>row):row
    },
    findMessages:q=>{
      const row=s.getThread(q.id),read=terminalView(row,true)
      return read?read.then(page=>s.history.find(q,page.live&&page.sourceId?{contact:row.agent,scope:page.sourceId}:null),
        ()=>({...s.history.find(q),terminalIncomplete:true})):s.history.find(q)
    },
    messageBody:({thread:threadId,id})=>{
      requireThat(uuid(threadId)&&Number.isSafeInteger(Number(id)),'Message introuvable.')
      const row=s.one('SELECT id,thread,body FROM messages WHERE thread=? AND id=?',threadId,Number(id))
      requireThat(row,'Ce message ne fait pas partie de cette conversation.')
      return {id:row.id,thread:row.thread,body:row.body}
    },
    archivedAgents:({offset=0,limit=25}={})=>{
      const off=Math.max(0,Number(offset)||0)
      const lim=Math.min(100,Math.max(1,Number(limit)||25))
      const allArchived=s.tree().agents.filter(a=>!a.latest&&a.hasArchived)
      const rows=allArchived.slice(off,off+lim)
      return {rows,total:allArchived.length,next:off+rows.length<allArchived.length?off+rows.length:null}
    },
    steps:q=>s.history.steps(q),
    story:({id,turn,before})=>s.history.story({id,turn,before}),
    shownImages:({id,file})=>s.history.shown({id,file}),
    publication:q=>archive.publication(q),
    resultCatalogue:q=>archive.catalogue(q),
    stepDetail:q=>s.history.detail(q),
    archiveList:q=>archive.list(q),
    archiveImport:async q=>{
      const result=await archive.import(q,progress=>safeEmit({type:'migration',progress}))
      safeEmit({type:'incoming'})
      return result
    },
    removeThread:q=>{
      requireThat(!archive.busy||!s.one('SELECT 1 FROM origins WHERE thread=?',q.id),
        'Copie du fil en cours. Attendez la fin de la copie.')
      return removeInWorker(s,workspace,q)
    },
    editThread:async({id,patch})=>{
      if(patch?.renameCard){
        const f=s.getThread(id),a=s.must('agents',f.agent)
        requireThat(a.id===patch.renameCard&&a.name===patch.previous,'La fiche a changé. Actualisez la liste.')
        let name=line(patch.title,80)
        if(a.address)name=await bridge.renameContact(project(a.project),a,name)
        return s.transaction(()=>{
          requireThat(s.must('agents',a.id).name===a.name,'Le nom a changé. Relisez la fiche.')
          s.run('UPDATE agents SET name=?,manual_name_override=1 WHERE id=?',name,a.id)
          return s.editThread(id,{title:name})
        })
      }
      const {title,archived,favorite,snoozedUntil}=patch||{}
      requireThat(archived===undefined||typeof archived==='boolean','État d’archivage invalide.')
      const prev=s.getThread(id)
      const saved=s.editThread(id,{title,archived,favorite,snoozedUntil})
      let serverFreeze
      if(typeof archived==='boolean'&&Boolean(prev.archived)!==archived&&typeof bridge.setAgentDormant==='function'){
        syncProfile(saved)
        const p=s.one('SELECT * FROM projects WHERE id=?',saved.project)
        const a=s.one('SELECT * FROM agents WHERE id=?',saved.agent)
        if(p&&a){
          serverFreeze=await bridge.setAgentDormant(p,a,archived)
        }
      }
      if(archived===false&&!serverFreeze?.notice)actions.release(id)
      return serverFreeze?{...saved,serverFreeze}:saved
    },
    appendExcerpt:({id,target,version,generation,choice,text})=>{
      const row=s.getThread(id)
      requireThat(!row.archived&&row.target===target&&Number.isSafeInteger(generation)&&typeof choice==='string',
        'La conversation ou son destinataire a changé. Vérifiez la zone de dépôt.')
      checkChoice(id,choice)
      requireThat(typeof text==='string'&&text.trim()&&text.length<=110000,'Sélection vide ou trop longue.')
      const previous=row.draft.text||''
      const value=previous+(previous&&!previous.endsWith('\n')?'\n':'')+text
      return {id,target,...s.draft(id,version,{...row.draft,text:value})}
    },
    draft:({id,version,text,files=[],refs=[],target,recipient})=>{
      const row=s.getThread(id)
      if(target!==undefined||recipient!==undefined){
        requireThat(!row.archived&&row.target===target&&
          (recipient===undefined||recipient===actions.deliveryChoice(id)),
          'Le destinataire du brouillon a changé. Vérifiez le fil avant de conserver votre texte.')
      }
      const p=project(row.project)
      const trusted=files.map(f=>workspace.file(p,f.id))
      const chosen=s.references(id,refs)
      return s.draft(id,version,{text,files:trusted,...(chosen.length?{refs:chosen}:{})})
    },
    changeTarget:({id,target,options,context,expectedChoice})=>{
      checkChoice(id,expectedChoice)
      const next=syncProfile(s.changeTarget(id,target,runtimeFields(options),context))
      return {...next,choice:choiceOf(next)}
    },
    back:({id,expectedChoice})=>{
      checkChoice(id,expectedChoice)
      return syncProfile(s.goBack(id))
    },
    context:({id,...opts})=>recentContext(s,id,opts),
    send:q=>submit(q,'send',async deposit=>{
      if(q.immediate)requireThat(await authorizeImmediate('send',q),'Envoi immédiat non demandé depuis ce poste.')
      return actions.submit({...q,deposit,held:null,options:runtimeFields(q.options)})
    }),
    receipt:({key,submission})=>{
      if(submission===undefined)return publicJob(s.job(key))
      const active=preparations.get(key)
      if(active){
        if(active.thread!==submission?.thread||active.target!==submission?.target)return null
        return active.done.then(()=>deposit(key,submission))
      }
      return deposit(key,submission)
    },
    inspect:async({key})=>publicJob(await actions.inspect(key)),
    intervene:async({key,operation,args,thread:threadId,control})=>{
      if(operation==='cancel'&&!await confirm(...stopQuestion(args),!!control&&!args?.stopTree))return null
      if(control!==undefined){
        requireThat(operation==='cancel'&&uuid(threadId)&&!key,'Action inconnue pour cette réponse.')
        return actions.stop(threadId,control,undefined,args?.stopTree===true)
      }
      if(operation==='respond'&&args?.decision==='accept'&&!await confirm('Transmettre cette autorisation ?','L’accord est limité à la demande sélectionnée.','Autoriser'))return null
      return publicJob(await actions.intervene(key,operation,args))
    },
    uploadPart:(q,device='desktop')=>workspace.uploadPart(project(q.id),q,device),
    upload:({id,name,data})=>{
      requireThat(typeof data==='string'&&data.length<=16*1024*1024&&/^[A-Za-z0-9+/]*={0,2}$/.test(data),'Contenu de la pièce invalide.')
      const bytes=Buffer.from(data,'base64')
      requireThat(bytes.toString('base64')===data,'Pièce incomplète.')
      return workspace.saveBytes(project(id),name,bytes)
    },
    openFiles:async({id,existing=0})=>{
      const p=project(id),chosen=await pick('files')
      checkFileCount(chosen,existing)
      await workspace.checkSelection(chosen)
      // Ne pas charger simultanément toutes les pièces du lot en mémoire.
      const files=[]
      for(const path of chosen)files.push(await workspace.attach(p,path))
      return files
    },
    attach:({id,path})=>workspace.attach(project(id),path,true),
    preview:({id,path,thread,parent})=>workspace.preview(project(id),path,thread,parent),
    previewAsset:({id,path,thread,parent,asset,maxDim})=>workspace.previewAsset(project(id),path,thread,parent,asset,{maxDim}),
    readCode:async({id,path,thread,variant})=>{
      const data=await workspace.readCode(project(id),path,variant)
      const row=uuid(thread)&&s.getThread(thread)
      const lease=row&&row.project===id&&!row.archived&&custody(s,row.agent)
      return {...data,generation:lease?.generation,writable:!!data.writable&&lease?.state==='active'}
    },
    writeCode:q=>{
      requireThat(uuid(q.request)&&uuid(q.thread)&&Number.isSafeInteger(q.generation),'Rouvrez le fichier depuis son fil avant de le modifier.')
      const permitted=()=>{
        const row=s.getThread(q.thread)
        return row.project===q.id&&!row.archived&&writable(s,row.agent,q.generation)
      }
      requireThat(permitted(),'Le fil a changé ou n’appartient pas à ce projet. Rouvrez le fichier.')
      return workspace.writeCode(project(q.id),q,permitted)
    },
    codeReceipt:({id,path,request})=>workspace.fileWrites.status(id,path,request),
    pieceData:({id,file,offset})=>workspace.pieceData(project(id),file,offset),
    piecePreview:({id,file,maxDim})=>workspace.pieceThumb(project(id),file,maxDim),
    pieceThumb:({id,file,maxDim})=>workspace.pieceThumb(project(id),file,maxDim),
    folders:({path,finder}={})=>workspace.folders(path,finder),
    decisionResult:({id})=>results.get(id)||null,
    piece:({id,file,infoOnly})=>workspace.piece(project(id),file,infoOnly===true),
    folder:({id,path})=>workspace.list(project(id),path),
    diff:({id})=>workspace.diff(project(id)),
    gitCheckpoints:async({id,thread='',turn='',phase='before',action='list',confirmed=false}={})=>{
      const p=project(id)
      requireThat(['list','capture','diff','restore','prune'].includes(action),'Action de point de reprise inconnue.')
      if(action==='list')return listCheckpoints({root:p.root,thread})
      if(action==='diff')return diffCheckpoint({root:p.root,thread,turn})
      if(action==='prune')return pruneCheckpoints({root:p.root})
      requireThat(!p.settings?.readOnly,'Ce projet est en lecture seule.')
      if(action==='capture')return captureCheckpoint({root:p.root,thread,turn,phase})
      return restoreCheckpoint({root:p.root,thread,turn,phase,confirmed:confirmed===true})
    },
    terminal:({id,cols,rows})=>{
      requireThat(!draining&&!stopping,'Fermeture des terminaux en cours.')
      return workspace.terminal(project(id),Math.max(10,Math.min(500,cols|0)),Math.max(3,Math.min(200,rows|0)),safeEmit)
    },
    input:({id,terminal,...data})=>workspace.input(project(id),terminal,data),
    settings:async({prefs})=>{
      const previous=s.pref('prefs')||{}
      const prevVoice=String(previous.voice||'').trim()
      // Une fenêtre antérieure peut ignorer ce réglage. Seul un choix
      // explicite peut raccourcir la protection des résultats techniques.
      const saved=s.setPref('prefs',safeSettings({...prefs,
        shortcuts:prefs.shortcuts===undefined?previous.shortcuts:prefs.shortcuts,
        quotaRelay:typeof prefs.quotaRelay==='boolean'?prefs.quotaRelay:previous.quotaRelay,
        contactDelay:prefs.contactDelay===undefined?previous.contactDelay:prefs.contactDelay,
        confirmStop:typeof prefs.confirmStop==='boolean'?prefs.confirmStop:previous.confirmStop,
        retentionDays:prefs.retentionDays===undefined?previous.retentionDays:prefs.retentionDays,
        stepDeleteDays:prefs.stepDeleteDays===undefined?previous.stepDeleteDays:prefs.stepDeleteDays,
        autoSettleDays:prefs.autoSettleDays===undefined?previous.autoSettleDays:prefs.autoSettleDays,
        savedViews:prefs.savedViews===undefined?previous.savedViews:prefs.savedViews,
        pinnedDiscussions:prefs.pinnedDiscussions===undefined?previous.pinnedDiscussions:prefs.pinnedDiscussions}))
      disconnect()
      if(String(saved.voice||'').trim()!==prevVoice){
        const inherited=s.all("SELECT id FROM agents WHERE COALESCE(voice,'')=''").map(r=>r.id)
        await local.clearAudioCacheForAgents([...inherited,'_default'])
      }
      return saved
    },
    view:values=>s.setPref('view',values),
    layouts:q=>layouts(s,q),
    inbox:({id})=>s.inbox(id),
    attachIncoming:({id,message,thread})=>{
      s.attachIncoming(id,message,thread)
      actions.restoreThreadPending(thread).catch(()=>{})
    },
    seen:({id,alerts,reply,mark,scope,read})=>scope===undefined?s.markSeen(id,alerts,reply,mark):s.markBranch(scope,read),
    alertsRead:()=>{s.run('UPDATE alerts SET seen=1')},
    catalogue:({id,force})=>bridge.catalogue(project(id),force),
    directory:async({id,all,thread,terminalQuery,terminalList})=>{
      if(terminalList==='presence')return bridge.terminalNames(project(id),null,3000,false)
      if(terminalList===true)return bridge.terminalNames(project(id),null)
      if(typeof terminalQuery==='string')return bridge.terminalNames(project(id),terminalQuery)
      const f=thread&&s.getThread(thread)
      const a=f?.project===id&&!f.archived&&f.agent===f.target?s.must('agents',f.agent):null
      const recipient=a?.kind==='contact'&&a.project===id?a.address:undefined
      const rows=await bridge.directory(project(id),all===true,thread?0:5000,recipient)
      const origin=f?.project===id?s.desktopThreadProject(f):null
      return origin?rows.map(row=>row.address===origin.address?{...row,external:false}:row):rows
    },
    missionDialogue:q=>{
      requireThat(enabled(s,project(q.id),'bridget'),'Activez Bridget dans ce projet avant de reprendre la discussion.')
      return syncProfile(missionDialogue(s,q))
    },
    agentDiscussions:q=>agentDiscussions(s,bridge,project,q),
    subagents:q=>{
      const read=q=>{
        if(!q.job)return bridge.subagents(project(q.id),q)
        const j=s.job(q.job)
        requireThat(j?.kind==='delegate'&&j.project===q.id&&s.getThread(j.thread).agent===q.parent,
          'Cette mission ne correspond plus au fil.')
        const answer=j.result&&s.one('SELECT body,time FROM messages WHERE id=? AND thread=? AND job=?',j.result,j.thread,j.key)
        return {phase:j.phase,question:j.payload.question,questionTime:j.started,events:j.events,answer:answer?.body,
          answerTime:answer?.time,dialogue:missionProof(s,j)}
      }
      if(q.contact!==undefined||!q.compact||(!q.job&&!q.mission))return read(q)
      const p=project(q.id)
      return missionPage(s,JSON.stringify([p.id,p.identity,p.root,q.parent,q.mission,q.job]),q,read)
    },
    rights:({id})=>bridge.rights(project(id)),
    maintainer:async({id})=>{
      const profile=s.must('agents',id)
      return bridge.maintainerTransfer(project(profile.project),profile)
    },
    advisors:async()=>{
      const p=s.tree().projects.find(row=>enabled(s,row,'bridget')&&uuid(row.identity))
      return p?bridge.advisors(p):null
    },
    types:({id})=>bridge.types(project(id)),
    spawn:async({id,data})=>{
      const p=project(id)
      const profile=agentData(data)
      const accepted=await confirm('Lancer cet agent dans Bridget ?',profile.name+' travaillera en lecture dans '+p.root+'.','Lancer')
      if(accepted)return bridge.spawn(p,profile)
      return null
    },
    connect:async({id})=>{
      const p=project(id)
      const session=await bridge.session(p)
      return {connected:!session.closed}
    },
    questions,
    async decision(data){
      requireThat(!preparing&&!draining&&!stopping,'Une confirmation est en cours de préparation ou de fermeture.')
      preparing=decision(data)
      try{return await preparing}finally{preparing=null}
    },
    confirm:async({id,key})=>{
      const active=prompt
      if(!active||active.id!==id||active.sent)return
      active.sent=true
      if(key!=='Enter')return active.answer('Escape')
      if(active.request.kind==='access')return active.answer('Enter')
      try{
        const p=project(active.projectId)
        bridge.assert(p)
        if(active.request.kind==='permission'){
          const live=await actions.inspect(active.key)
          bridge.assert(p)
          permission(live,active.request.id,active.request.choice,active.request)
        }
        if(active.request.kind==='answer'){
          const fresh=await questions({key:active.key,project:active.projectId})
          bridge.assert(p)
          const match=fresh.filter(q=>q.request_id===active.request.id)
          requireThat(match.length===1&&match[0].state==='pending'&&match[0].can_respond===true&&
            match[0].revision===active.request.revision,'La question a changé ou a déjà reçu une réponse. Rouvrez le reçu.')
        }
        if(active.request.kind==='rights'){
          await workspace.inside(p)
          const link=await bridge.session(p)
          requireThat(!link.closed&&link.address===active.request.address&&active.request.root===p.root,
            'La liaison a changé. Vérifiez le projet avant d’autoriser.')
          const latest=project(active.projectId)
          bridge.assert(latest)
          requireThat(active.request.choice!=='edit'||!latest.settings.readOnly,'Le projet est désormais limité à la lecture.')
        }
        if(active.request.kind==='maintainer')requireThat(bridge.addressOf(s.must('agents',active.request.agent))===active.request.to&&custody(s,active.request.agent).generation===active.request.generation,
          'Cet agent vient de changer de session. Rouvrez le transfert.')
        if(active.request.kind==='advisor')requireThat(bridge.addressOf(s.must('agents',active.request.agent))===active.request.address,
          'Cet agent vient de changer de session. Recommencez.')
        if(active.key&&(active.request.kind!=='permission'||active.request.choice!=='decline')){
          actions.requireAgentAccess(s.job(active.key)?.thread)
        }
        active.answer('Enter')
      }catch(error){active.answer('Escape');throw error}
    },
    models:()=>local.models(),
    voices:()=>local.voices(),
    briefModels:({all}={})=>local.briefModels({all:all===true}),
    prepareBrief:({id})=>{
      const m=s.one('SELECT thread FROM messages WHERE id=?',id)
      if(m?.thread){
        const briefModel=String(s.pref('prefs')?.briefModel||'auto')
        if(!briefModel.startsWith('ollama:')&&silenio.resolveForThread(m.thread).effective.enabled){
          throw Error('Le résumé vocal externe est bloqué sur une conversation protégée par Silenio. Choisissez un modèle Ollama local ou le texte complet.')
        }
      }
      return local.prepareBrief(s,id)
    },
    silenioStatus:({force}={})=>silenio.refresh({force:force===true}),
    silenioSetKey:({key})=>silenio.setKey(key),
    silenioClearKey:()=>silenio.clearKey(),
    silenioSaveScope:({scope,config})=>{
      const valid=validateScopeKey(scope)
      const clean=sanitizeScopeConfig(config)
      s.setSilenioScope(valid,clean)
      return {scope:valid,config:clean,scopes:s.silenioScopes()}
    },
    previewProtected:q=>{checkChoice(q.thread,q.expectedChoice);return actions.previewProtected(q)},
    sendProtected:q=>submit(q,'sendProtected',deposit=>actions.sendProtected({...q,deposit})),
    silenioPreview:({thread,text})=>silenio.previewForThread(thread,text),
    silenioForget:({thread})=>silenio.forgetThread(thread),
    silenioRestoreMessage:({id})=>actions.restoreMessage(Number(id)),
    diagnostics:({key=null,limit=60,versionProject}={})=>{
      const snapshot=tracer?tracer.snapshot({key,limit}):
        {station:stationLabel||'local',now:Date.now(),summary:{rpcCount:0,rpcP50Ms:0,rpcP95Ms:0,peerCount:0,peerP50Ms:0,slowestRecent:[]},job:null,recent:[]}
      if(typeof versionProject==='string'){
        const p=s.one('SELECT * FROM projects WHERE id=?',versionProject)
        if(p)return bridge.runningBuild(p).then(runningBuild=>({...snapshot,runningBuild}))
      }
      return snapshot
    },
    storageMaintenance:({action='status',retentionDays,stepDeleteDays,resetCursor=false,projectId,path:wtPath}={})=>{
      requireThat(['status','run','optimizeFts','worktrees','cleanWorktree'].includes(action),'Action de maintenance inconnue.')
      if(action==='status')return storageStatus(s,{cacheRoot})
      if(action==='optimizeFts')return optimizeFts(s,{cacheRoot,isTransferActive,isClosing:()=>stopping||isClosing?.(),checkpoint,tracer})
      if(action==='worktrees')return inspectWorktrees(s)
      if(action==='cleanWorktree')return cleanWorktree(s,{projectId,path:wtPath})
      return runRetention(s,{days:retentionDays,stepDeleteDays,cacheRoot,manual:true,resetCursor:Boolean(resetCursor),
        isTransferActive,isClosing:()=>stopping||isClosing?.(),checkpoint,tracer})
    },
    agentVoice:async({id,voice,autoSpeak}={})=>{
      const prev=s.must('agents',id)
      const globalVoice=String(s.must('projects',prev.project).settings?.voice||s.pref('prefs').voice||'').trim()
      const prevEffective=String(prev.voice||'').trim()||globalVoice
      const saved=s.agentVoice(id,{voice,autoSpeak})
      const nextEffective=String(saved.voice||'').trim()||globalVoice
      if(prevEffective!==nextEffective)await local.clearAudioCache(id)
      return saved
    },
    voiceFollow:q=>{
      const state=s.voiceFollow.request(q)
      if(q.action==='set')emit({type:'incoming',thread:q.thread})
      return state
    },
    voicePrefs:async({voice,speed,briefLevel,briefModel,project:projectId,projectBriefDisabled}={})=>{
      const current=s.pref('prefs')||{}
      const prevVoice=String(current.voice||'').trim()
      const patch={}
      if(typeof voice==='string')patch.voice=voice.trim().slice(0,120)
      if(speed!=null)patch.speed=Math.min(260,Math.max(125,Number(speed)||175))
      if(typeof briefLevel==='string')patch.briefLevel=normalizeBriefLevel(briefLevel)
      if(typeof briefModel==='string')patch.briefModel=normalizeBriefModel(briefModel)
      if(projectId&&typeof projectBriefDisabled==='boolean'){
        const p=project(projectId)
        s.editProject(p.id,{settings:{...p.settings,spokenBriefDisabled:projectBriefDisabled}})
      }
      const saved=s.setPref('prefs',{...current,...patch})
      if(String(saved.voice||'').trim()!==prevVoice){
        const inherited=s.all("SELECT id FROM agents WHERE COALESCE(voice,'')=''").map(r=>r.id)
        await local.clearAudioCacheForAgents([...inherited,'_default'])
      }
      return saved
    },
    pronunciations:()=>local.pronunciations.list(s),
    pronounce:({word,spoken}={})=>local.pronunciations.save(s,{word,spoken}),
    unpronounce:({word}={})=>local.pronunciations.remove(s,{word}),
    sayWord:({spoken,voice}={})=>local.sayWord({spoken,voice},s.pref('prefs')||{}),
    transform:({id,kind})=>local.transform(s,id,kind),
    speak:({id,segment,source,voice,text,from,announce})=>local.speak(s,id,{segment,source,voice,text,from,announce:announce===true}),
    items:({id,offset})=>links.items(id,offset),
    link:({id,item,share})=>links.link(id,item,share),
    knowledge:({id})=>links.context(id),
    searchKnowledge:({id,query,offset})=>links.search(id,query,offset),
    source:({id,project,media})=>links.source(id,project,media),
    suggest:async({id})=>{
      const f=s.getThread(id)
      const {rows}=await links.items(f.project)
      return suggest(f.title,rows)
    },
    publicationInfo:({id})=>links.publicationInfo(id),
    iris:({id})=>links.iris(id),
  }
  return {
    commands,store:s,bridge,workspace,actions,archive,silenio,
    closeTerminals,browse:path=>workspace.browse(path),
    async close(){
      await closeTerminals()
      stopping=true
      collective.close()
      clearTimeout(wakeTimer)
      await workspace.delivery.close()
      workspace.uploads.close()
      workspace.uploadReceipts.clear()
      const [released]=await Promise.all([bridge.close(),local.close()])
      s.close()
      requireThat(released,'Une liaison du Bureau utilise encore son identité. Vérifiez sa fermeture avant de rouvrir le poste.')
    },
    importing:()=>archive.busy,
    busy:()=>!!prompt||!!preparing||!!draining||preparations.size>0||actions.running.size>0||archive.busy||workspace.terminals.size>0,
    hasTerminal:()=>workspace.terminals.size>0
  }
}
