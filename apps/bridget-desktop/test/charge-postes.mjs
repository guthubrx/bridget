// Portail, poste du fil et moteur de test. Toutes les adresses sont privées
// et les deux postes écoutent uniquement sur la boucle locale.
import {checkDelays} from './delais.mjs'
import assert from 'node:assert/strict'
import {createHash,randomUUID} from 'node:crypto'
import {mkdtempSync,mkdirSync,realpathSync,rmSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {isolated} from './daemon.mjs'
import {stations} from './stations.mjs'
import {localHost} from '../main/bridge.mjs'
import {submissionEnvelope} from '../renderer/envelope.mjs'
import {stageSummary} from '../renderer/timings.mjs'

process.umask(0o077)
const count=Number(process.argv[3]||100)
assert.ok(Number.isInteger(count)&&count>0&&count<=100)
assert.ok(process.env.BRIDGET_TEST_CLI&&process.argv[2])
const home=realpathSync(mkdtempSync('/tmp/desktop-'))
process.env.HOME=home
const daemon=isolated(home),cleanup=[]
const [desk,portal]=await stations({after:fn=>cleanup.push(fn)})
for(const node of [desk,portal]){
  node.cli=daemon.bin
  node.env=daemon.env
  node.binary=resolve(process.argv[2])
}
try{
  await daemon.ready()
  await desk.open()
  await portal.open()
  const {store,bridge,actions}=desk.station.service
  function project(name){
    const root=join(home,name)
    mkdirSync(root)
    return store.editProject(store.project(root).id,{settings:{bridget:true}})
  }
  const sender=project('debut'),recipient=project('fin')
  const owner=(await bridge.session(sender)).address
  const address=(await bridge.session(recipient)).address
  assert.notEqual(owner,address)
  // Les opérateurs du Bureau ne figurent pas dans l'annuaire ordinaire.
  const scope={address,root:recipient.root,projectHost:localHost,reason:'Essai privé de liaison entre projets fictifs'}
  bridge.directory=async()=>[{...scope,external:true,host:localHost,state:'connected'}]
  const target=store.agent(sender.id,{name:'Réception',kind:'contact',address})
  const waiting=new Map(),seen=new Set(),unexpected=[]
  // Observer le signal normal du Bureau. Une inspection forcée par le banc
  // masquerait le délai de mise à jour ou lirait un reçu encore en vol.
  const signals=new Map(),emit=actions.emit.bind(actions)
  actions.emit=event=>{
    emit(event)
    if(event.type==='job'&&event.phase==='delivered')signals.get(event.key)?.()
  }
  const incoming=bridge.incoming.bind(bridge)
  bridge.incoming=(p,m)=>{
    incoming(p,m)
    const resolve=waiting.get(m.id)
    if(!resolve||p.id!==recipient.id||seen.has(m.id))unexpected.push(m.id)
    else {seen.add(m.id);resolve({at:performance.now(),message:m})}
  }
  const call=(name,params)=>portal.call(name,{...params,_expectedStation:desk.id},desk.id)
  // Un reçu en vol est normal pendant la transmission. Le contrôle suivant
  // doit rester rapide même si des pages entières de messages le précèdent.
  const realCall=bridge.call.bind(bridge)
  let delayedKey,delayed=false,ledgerReads=0,sends=0
  bridge.call=async(p,action,args,...rest)=>{
    if(action==='bridget_send')sends++
    const result=await realCall(p,action,args,...rest)
    if(action==='bridget_ledger'&&p.id===sender.id&&args.view==='messages'){
      ledgerReads++
      if(!delayed&&delayedKey&&result.messages.some(row=>row.id===delayedKey)){
        delayed=true
        return {...result,messages:result.messages.map(row=>row.id===delayedKey?{...row,delivery_status:'en_vol'}:row)}
      }
    }
    return result
  }
  let last=0
  for(const mode of ['repos','lectures','premier reçu en vol']){
    const n=mode==='premier reçu en vol'?1:count
    const samples=[]
    const record=(stage,start,end=performance.now())=>samples.push({kind:'stage',stage,durationMs:end-start,ok:true})
    for(let i=0;i<n;i++){
      const remaining=150-(performance.now()-last)
      if(remaining>0)await delay(remaining)
      const thread=store.newThread(target.id)
      const key=randomUUID(),q={thread:thread.id,target:thread.target,key,text:'Message privé '+mode+' '+i,
        version:thread.version,generation:thread.generation,scope}
      if(mode==='repos'&&i===0){
        assert.notEqual(portal.id,desk.id)
        await assert.rejects(portal.call('send',{...q,_expectedStation:portal.id},desk.id),/poste demandé ne correspond plus au destinataire/i)
        assert.ok(!store.job(key),'Une autre station ne doit pas recevoir la demande')
      }
      if(mode==='premier reçu en vol')delayedKey=key
      const stamp=createHash('sha256').update(submissionEnvelope('send',q)).digest('hex')
      const wait=Promise.withResolvers()
      waiting.set(key,wait.resolve)
      const delivered=Promise.withResolvers()
      signals.set(key,delivered.resolve)
      const reads=Promise.allSettled(mode==='lectures'?Array.from({length:4},()=>call('thread',{id:thread.id})):[])
      const before=ledgerReads
      last=performance.now()
      const result=await call('send',q)
      assert.equal(result.key,key)
      assert.equal(result.thread,thread.id)
      const submission={thread:thread.id,target:thread.target,stamp}
      const deposit=await call('receipt',{key,submission})
      assert.equal(deposit?.verified,true)
      assert.equal(deposit?.key,key)
      record('depot',last)
      const timeout=setTimeout(()=>wait.reject(Error('Remise non observée')),3000)
      const {at,message}=await wait.promise.finally(()=>clearTimeout(timeout))
      waiting.delete(key)
      assert.equal(message.from,owner)
      assert.equal(message.to,address)
      assert.equal(message.body,store.job(key).payload.args.body)
      record('remise',last,at)
      const limit=setTimeout(()=>delivered.reject(Error('Signal de remise absent')),3200)
      try{await delivered.promise}
      catch(error){
        const row=store.job(key)
        console.error({mode,i,phase:row?.phase,receipt:row?.details?.receipt,reads:ledgerReads-before,delayed,
          pending:store.receiptProjects().find(j=>j.project===sender.id)?.lastRow})
        throw error
      }finally{clearTimeout(limit)}
      signals.delete(key)
      const proof=await call('receipt',{key})
      assert.equal(proof?.key,key)
      assert.equal(proof.thread,thread.id)
      assert.equal(proof?.details.receipt,'recu')
      record('confirmation',last)
      for(const row of await reads)assert.equal(row.status,'fulfilled',row.reason?.message)
      await actions.journals.get(key)?.promise
    }
    const summary=stageSummary(samples)
    console.log(JSON.stringify({mode,count:n,...summary}))
    checkDelays(summary,{depot:1000,remise:1000,confirmation:2000},n)
  }
  assert.equal(waiting.size,0)
  assert.equal(signals.size,0)
  assert.equal(delayed,true)
  assert.equal(sends,2*count+1)
  assert.equal(seen.size,2*count+1)
  assert.equal(unexpected.length,0)
}finally{
  try{for(const close of cleanup.reverse())await close()}
  finally{await daemon.closeChildren();rmSync(home,{recursive:true,force:true})}
}
