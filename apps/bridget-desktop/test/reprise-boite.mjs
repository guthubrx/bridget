// Le moteur et les liaisons sont réels. Seule la perte de la confirmation
// est injectée, après l'écriture locale et avant son envoi au maître.
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdtempSync,mkdirSync,realpathSync,rmSync} from 'node:fs'
import {execFileSync} from 'node:child_process'
import {join,resolve} from 'node:path'
import {isolated} from './daemon.mjs'
import {Store} from '../main/store.mjs'
import {missionProof,missionDialogue} from '../main/branches.mjs'
import {verifiedMailbox} from '../main/personal-inbox.mjs'
import {profileReminders,requestProfileWake,withdrawProfileWake,collectPersonalWake,wakeReader} from '../main/personal-wake.mjs'
import {Tracer} from '../main/tracer.mjs'
import {checkDelays} from './delais.mjs'
import {Bridge} from '../main/bridge.mjs'

process.umask(0o077)
assert.ok(process.env.BRIDGET_TEST_CLI&&process.argv[2])
const dir=realpathSync(mkdtempSync('/tmp/desktop-'))
const binary=resolve(process.argv[2]),database=join(dir,'bureau.sqlite')
const {bin,env,ready,closeChildren}=isolated(dir)
let store,bridge
const arrivals=[]
function open(){
  store=new Store(database)
  bridge=new Bridge({store,binary,cli:bin,env,emit:event=>{
    if(event.type==='incoming')arrivals.push(event.thread)
  }})
}
async function close(){
  if(bridge){
    assert.equal(await bridge.close(),true)
    store.close()
    bridge=null
  }
  await closeChildren()
}
function project(name){
  const root=join(dir,name)
  mkdirSync(root)
  execFileSync('git',['init','-q',root],{env,timeout:5000})
  return store.editProject(store.project(root).id,{settings:{bridget:true}})
}
async function observed(signal){
  const limit=setTimeout(()=>signal.reject(Error('Confirmation non observée')),6000)
  try{return await signal.promise}finally{clearTimeout(limit)}
}
try{
  await ready()
  open()
  const p=project('cible'),origin=project('source')
  const parent=store.startConversation({project:p.id})
  store.run('UPDATE agents SET mandate=? WHERE id=?','Consigne du profil initial',parent.agent)
  store.message(parent.id,'user','Question fictive')
  const anchor=Number(store.message(parent.id,'assistant','Réponse fictive'))
  const thread=store.fork({thread:parent.id,message:anchor})
  const preview=()=>store.previewMigration({thread:parent.id,branch:thread.id})
  assert.equal(preview().history.match,true)
  assert.equal(preview().authorized,false)
  assert.equal(preview().destination.mandate,false)
  const owner=(await bridge.session(p)).address
  const sender=(await bridge.session(origin)).address
  await bridge.syncAddresses(p)
  const {address}=store.pref('personalAddress:'+thread.agent).receipt
  const initial=store.pref('personalAddress:'+parent.agent).receipt
  assert.notEqual(initial.address,address)
  store.editThread(parent.id,{archived:true})
  await bridge.syncAddresses(p)
  assert.equal((await bridge.personalAddress(p,parent.agent,'read')).archived,true)
  const checkIndependent=async()=>{
    const active=await bridge.personalAddress(p,thread.agent,'read')
    assert.equal(active.address,address)
    assert.equal(active.archived,false)
    assert.equal(store.must('agents',thread.agent).mandate,'')
    assert.equal(store.getThread(parent.id).archived,true)
    assert.equal(store.one('SELECT count(*) n FROM incoming WHERE thread=?',parent.id).n,0)
    assert.equal(store.one('SELECT count(*) n FROM messages WHERE thread=? AND body=?',thread.id,'Réponse fictive').n,1)
  }
  await checkIndependent()
  const ask={to:address,id:randomUUID(),issued_at:Math.floor(Date.now()/1000),body:'Un seul avis',
    reply:false,cross_project_reason:'Contrôle sur deux projets fictifs'}
  const send=()=>bridge.call(origin,'bridget_send',ask)
  const before=Promise.withResolvers(),call=bridge.call.bind(bridge)
  bridge.call=async(project,name,args,check)=>{
    if(name==='desktop_address'&&args.operation.action==='confirm'){
      before.resolve(args.operation.delivery)
      throw Error('Coupure simulée après écriture')
    }
    return call(project,name,args,check)
  }
  const first=await send()
  assert.equal(first.status,'in_flight')
  const delivery=await observed(before)
  assert.equal(delivery,first.delivery_id)
  assert.deepEqual(arrivals,[thread.id])
  await close()
  await ready()
  open()
  const after=Promise.withResolvers(),second=bridge.call.bind(bridge)
  bridge.call=async(project,name,args,check)=>{
    const value=await second(project,name,args,check)
    if(name==='desktop_address'&&args.operation.action==='confirm')after.resolve(value.confirmed)
    return value
  }
  assert.equal((await bridge.session(p)).address,owner)
  assert.equal(await observed(after),delivery)
  await checkIndependent()
  assert.equal((await bridge.session(origin)).address,sender)
  assert.equal((await send()).status,'accepted')
  assert.deepEqual(arrivals,[thread.id])
  assert.equal(store.one('SELECT count(*) AS n FROM incoming').n,1)
  assert.equal(store.one('SELECT count(*) AS n FROM messages WHERE thread=? AND body=?',thread.id,ask.body).n,1)
  console.log('Après redémarrage du maître et du Bureau, même remise confirmée, une seule écriture, un seul signal.')

  // Le projet éphémère ne possède aucun mandat réel. Seul l'accord de lecture
  // est simulé. Le maître, le calendrier, le lien et les deux bases sont réels.
  bridge.patientRights=async()=>({scope:'project',root:p.root,mandate:'read'})
  const receipt=store.pref('personalAddress:'+thread.agent).receipt
  const schedule=randomUUID(),due=Math.floor(Date.now()/1000)+3
  const profile={profile:thread.agent,project:p.id,generation:receipt.generation,name:store.must('agents',thread.agent).name}
  assert.deepEqual(await verifiedMailbox(bridge,p,profile),{thread:thread.id,address})
  const request={...receipt,...profile,schedule,thread:thread.id,due,label:'Relire un document fictif'}
  const lost=Promise.withResolvers(),rpc=bridge.call.bind(bridge)
  bridge.call=async(project,method,args,guard)=>{
    assert.equal(method,'desktop_address')
    const result=await rpc(project,method,args,guard)
    if(args.operation.action==='confirm_wake'){
      lost.resolve(result.status)
      throw Error('Perte simulée du reçu du rappel')
    }
    return result
  }
  assert.deepEqual(await requestProfileWake(bridge,p,request,async()=>true),{schedule,due})
  assert.deepEqual(profileReminders(store,thread.agent),[{due,state:'scheduled'}])
  const released=[],tracer=new Tracer({dir:':memory:'})
  const scan=wakeReader({bridge,store,actions:{tracer,emit:()=>{},release:id=>released.push(id)}})
  const deadline=setTimeout(()=>lost.reject(Error('Rappel sans confirmation')),15000)
  let timer
  function inspect(){
    const wait=scan([p])
    if(wait)timer=setTimeout(inspect,wait)
  }
  inspect()
  try{assert.equal(await lost.promise,'confirmed')}finally{clearTimeout(deadline);clearTimeout(timer)}
  const stages=tracer.snapshot().summary.stages
  console.log('Échéance à première mise en file avant perte du reçu',stages.wakeStart)
  checkDelays(stages,{wakeStart:2000},1)
  assert.equal(stages.workStart,undefined)
  assert.equal(store.waiting.list(thread.id).length,1)
  assert.deepEqual(released,[])
  const future={...request,schedule:randomUUID(),due:due+300,label:'Second rappel à retirer'}
  assert.equal((await requestProfileWake(bridge,p,future,async()=>true)).schedule,future.schedule)
  bridge.call=async(project,method,args,guard)=>{
    const value=await rpc(project,method,args,guard)
    if(args.operation.action==='cancel_wake'){
      assert.equal(value.status,'cancelled')
      throw Error('Perte simulée de la confirmation de retrait')
    }
    return value
  }
  await assert.rejects(withdrawProfileWake(bridge,p,future,async()=>true),/Départ bloqué/)
  assert.equal(profileReminders(store,thread.agent).at(-1).state,'withdrawing')
  await close()
  await ready()
  open()
  assert.equal((await bridge.session(p)).address,owner)
  await bridge.syncAddresses(p)
  assert.deepEqual(await withdrawProfileWake(bridge,p,future,async()=>true),
    {schedule:future.schedule,due:future.due,cancelled:true})
  assert.equal(profileReminders(store,thread.agent).at(-1).state,'cancelled')
  assert.equal(await collectPersonalWake(bridge,p,future.schedule,()=>future.due),false)
  console.log('Retrait ciblé confirmé après perte du reçu et redémarrage, sans nouveau départ.')
  assert.equal(await collectPersonalWake(bridge,p,schedule),true)
  assert.equal(await collectPersonalWake(bridge,p,schedule),false)
  assert.deepEqual(store.waiting.list(thread.id).map(r=>r.id),[schedule])
  assert.equal(store.job(schedule),undefined)
  await checkIndependent()
  store.editThread(parent.id,{archived:false})
  await bridge.syncAddresses(p)
  const restored=await bridge.personalAddress(p,parent.agent,'read')
  assert.deepEqual(restored,{...initial,revision:initial.revision+2})
  assert.deepEqual(await bridge.personalAddress(p,thread.agent,'read'),receipt)
  assert.equal(store.must('agents',parent.agent).mandate,'Consigne du profil initial')
  assert.equal(store.waiting.list(parent.id).length,0)
  assert.deepEqual(store.waiting.list(thread.id).map(r=>r.id),[schedule])
  assert.deepEqual(arrivals,[thread.id])
  console.log('Bifurcation autonome avec parent archivé puis restauré, adresses et rappels séparés.')
  console.log('Rappel personnel confirmé après coupure et redémarrage, une seule entrée, aucun modèle lancé.')

  // Le reçu terminé est fictif. La réservation, la remise et la reprise
  // utilisent le registre natif et la liaison du Bureau isolé.
  const key=randomUUID(),child=randomUUID(),task=randomUUID(),question='Compter les fenêtres'
  store.begin({key,thread:parent.id,kind:'delegate',consume:false,payload:{target:parent.agent,question},text:question})
  store.claim(key)
  store.progress(key,'working',{task,child,details:{round:1}})
  store.progress(key,'finished',{body:'Trois fenêtres.'})
  const finished=store.job(key)
  const proof=missionProof(store,finished)
  const discussion=missionDialogue(store,proof)
  await bridge.syncAddresses(p)
  const route=await bridge.personalAddress(p,discussion.agent,'read')
  assert.equal(new Set([route.address,child,address,owner,initial.address]).size,5)
  assert.equal(profileReminders(store,discussion.agent).length,0)
  await close()
  await ready()
  open()
  assert.equal((await bridge.session(p)).address,owner)
  assert.equal((await bridge.session(origin)).address,sender)
  assert.equal(missionDialogue(store,proof).id,discussion.id)
  store.editThread(parent.id,{archived:true})
  await bridge.syncAddresses(p)
  assert.equal((await bridge.personalAddress(p,parent.agent,'read')).archived,true)
  assert.deepEqual(await bridge.personalAddress(p,discussion.agent,'read'),route)
  const confirmation=Promise.withResolvers(),native=bridge.call.bind(bridge)
  bridge.call=async(project,name,args,check)=>{
    const value=await native(project,name,args,check)
    if(name==='desktop_address'&&args.profile===discussion.agent&&args.operation.action==='confirm')
      confirmation.resolve(value.confirmed)
    return value
  }
  const notice={...ask,to:route.address,id:randomUUID(),issued_at:Math.floor(Date.now()/1000),body:'Relevé de contrôle prêt'}
  const sent=await bridge.call(origin,'bridget_send',notice)
  assert.ok(sent.delivery_id)
  assert.equal(await observed(confirmation),sent.delivery_id)
  assert.deepEqual(arrivals,[thread.id,discussion.id])
  assert.equal(store.one('SELECT count(*) n FROM messages WHERE thread=? AND body=?',discussion.id,notice.body).n,1)
  assert.equal(store.one('SELECT count(*) n FROM jobs WHERE thread=?',discussion.id).n,0)
  assert.deepEqual(store.job(key),finished)
  console.log('Après redémarrage, la discussion de mission reçoit un seul avis, parent archivé, sans nouveau départ.')
}finally{
  await close()
  rmSync(dir,{recursive:true,force:true})
}
