import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {desktopService} from '../main/service.mjs'
import {Actions} from '../main/actions.mjs'

globalThis.window={addEventListener(){}}
const {client}=await import('../renderer/client.mjs')
const json=value=>Response.json({ok:true,value})
function fixture(t){
  const dir=mkdtempSync(join(tmpdir(),'remise-'))
  const open=()=>desktopService({dir,binary:'/bin/true',emit:()=>{},pick:async()=>[],confirm:async()=>false})
  let service=open()
  t.after(async()=>{await service.close();rmSync(dir,{recursive:true,force:true})})
  const {store:s,commands:api}=service
  const p=s.project(dir),address=randomUUID()
  s.editProject(p.id,{settings:{bridget:true}})
  const a=s.agent(p.id,{name:'Atelier',kind:'contact',address})
  const f=s.newThread(a.id,'Essai')
  const q={key:randomUUID(),thread:f.id,target:f.target,version:f.version,text:'Essai unique'}
  return {s,api,q,address,p,bridge:service.bridge,async restart(){await service.close();service=open();return service.commands}}
}
for(const state of ['enregistré','attente','réponse tronquée','protégé','délégation'])test('coupure après prise en charge, '+state,async t=>{
  const {s,q,restart}=fixture(t),calls=[]
  const name=state==='protégé'?'sendProtected':'send'
  if(state==='délégation')q.delegate=true
  t.mock.method(globalThis,'fetch',async(_path,options)=>{
    const {name:op,params}=JSON.parse(options.body)
    calls.push(op)
    if(op==='receipt'){
      assert.equal(params.key,q.key)
      assert.equal(JSON.stringify(params).includes(q.text),false)
      return json((await restart()).receipt(params))
    }
    assert.equal(op,name)
    assert.equal(calls.length,1)
    if(state==='attente')s.waiting.add({id:q.key,thread:q.thread,target:q.target,text:q.text})
    else s.begin({...q,kind:q.delegate?'delegate':name==='sendProtected'?'local':'message',payload:{target:q.target}})
    if(state==='réponse tronquée')return json({})
    throw Error('réponse perdue')
  })
  const r=await client[name](q)
  assert.deepEqual(calls,[name,'receipt'])
  assert.deepEqual(r,state==='attente'?{waiting:q.key,thread:q.thread}:{key:q.key,thread:q.thread})
})
test('un reçu de dépôt reste propre au fil et au destinataire, sans contenu',t=>{
  const {s,api,q}=fixture(t)
  const {key,thread,target}=q,submission={thread,target}
  s.waiting.add({id:key,thread,target,text:q.text})
  const read=()=>api.receipt({key,submission})
  assert.deepEqual(read(),{waiting:key,thread})
  s.waiting.mark(key,'sending')
  s.begin({...q,held:key,kind:'message',payload:{target,question:q.text}})
  assert.deepEqual(read(),{key,thread})
  for(const other of [{thread:randomUUID()},{target:randomUUID()}])
    assert.equal(api.receipt({key,submission:{...submission,...other}}),null)
  assert.equal(api.receipt({key}).payload.question,q.text)
})
for(const value of [null,{},'incorrect','absent'])test('aucun succès inventé pour un reçu '+value,async t=>{
  const {q}=fixture(t),calls=[]
  t.mock.method(globalThis,'fetch',async(_path,options)=>{
    const {name}=JSON.parse(options.body)
    calls.push(name)
    if(name==='send'||value==='absent')throw Error('coupure')
    return json(value==='incorrect'?{key:q.key,thread:randomUUID()}:value)
  })
  await assert.rejects(client.send(q),/Vérifiez/)
  assert.deepEqual(calls,['send','receipt'])
})
for(const variant of ['autre','absent','doublon'])test('la réponse directe ne prouve rien si '+variant,async t=>{
  const {s,q,address}=fixture(t),calls=[]
  const bridge={directory:async()=>[{address}],call:async(p,name,args)=>{
    calls.push(name)
    if(name==='bridget_ledger')return {messages:[{id:q.key,to:address,delivery_status:'recu'}]}
    return variant==='doublon'?{id:args.id,status:'duplicate'}:{id:variant==='autre'?randomUUID():undefined,status:'stored'}
  }}
  const actions=new Actions({store:s,bridge,workspace:{content:async()=>[]},emit:()=>{}})
  const j=await actions.send(q)
  if(variant==='doublon'){
    assert.equal(j.phase,'refused')
    assert.match(j.details.reason,/premier envoi/)
    assert.deepEqual(calls,['bridget_send'])
    return
  }
  assert.equal(j.phase,'unknown')
  assert.ok(!j.remoteId||j.remoteId===q.key)
  assert.equal((await actions.inspect(q.key)).phase,'delivered')
  assert.deepEqual(calls,['bridget_send','bridget_ledger'])
})
test('la file peut se vider dans le tour en cours avant la relecture',t=>{
  const {s,api,q}=fixture(t),{key,thread,target}=q
  s.message(thread,'user',q.text,{meta:{target,during:'now',receipt:key,copied:true}})
  const read=()=>api.receipt({key,submission:{thread,target}})
  assert.equal(read(),null)
  s.message(thread,'user',q.text,{meta:{target,during:'now',receipt:key}})
  assert.deepEqual(read(),{key,thread})
})
test('un refus du portail après écriture exige une lecture du dépôt, jamais un deuxième envoi',async t=>{
  const {s,api,q,address,bridge}=fixture(t),ops=[],sent=[]
  bridge.directory=async()=>[{address}]
  bridge.session=async()=>{}
  bridge.cursor=async()=>null
  bridge.call=async(_p,name,args)=>{
    assert.equal(name,'bridget_send')
    sent.push(args.id)
    return {id:args.id,status:'accepted'}
  }
  q.version=s.draft(q.thread,q.version,{text:q.text,files:[]}).version
  t.mock.method(globalThis,'fetch',async(_path,options)=>{
    const {name,params}=JSON.parse(options.body)
    ops.push(name)
    const result=await api[name](params)
    return name==='send'?Response.json({ok:false,error:'Réponse interrompue.'},{status:400}):json(result)
  })
  assert.deepEqual(await client.send(q),{key:q.key,thread:q.thread})
  assert.deepEqual(ops,['send','receipt'])
  assert.deepEqual(sent,[q.key])
  assert.equal(s.job(q.key).phase,'accepted')
  assert.equal(s.getThread(q.thread).draft.text,'')
  await assert.rejects(api.send({...q,key:randomUUID()}),/saisie|brouillon/i)
  assert.deepEqual(sent,[q.key])
})
test('un reçu contradictoire ne libère pas la suite de la conversation',async t=>{
  const {s,q,address}=fixture(t)
  const bridge={directory:async()=>[{address}],call:async()=>({id:q.key,to:randomUUID(),status:'stored'})}
  const actions=new Actions({store:s,bridge,workspace:{content:async()=>[]},emit:()=>{}})
  assert.equal((await actions.send(q)).phase,'unknown')
  const row=s.waiting.add({thread:q.thread,target:q.target,text:'Après'})
  await actions.releaseNext(q.thread,true)
  assert.equal(s.waiting.one(row.id).state,'held')
})
test('une continuation ne valide jamais le résultat d’une autre mission',async t=>{
  const {s,q,p}=fixture(t),task_id=randomUUID()
  const actions=new Actions({store:s,bridge:{call:async()=>({task_id:randomUUID(),status:'result_available',result:'Autre mission'})},emit:()=>{}})
  s.begin({...q,kind:'mission',payload:{target:q.target,call:'bridget_task_continue',args:{request_id:q.key,task_id}}})
  s.claim(q.key)
  const j=await actions.dispatch(p,s.job(q.key))
  assert.equal(j.phase,'unknown')
  assert.equal(j.task,null)
  assert.equal(s.thread(q.thread).messages.length,1)
})
test('la relecture rejoint la préparation en cours, deux fenêtres ne préparent pas deux fois le même brouillon',async t=>{
  const {s,api,q,address,bridge}=fixture(t),sent=[]
  const gate=Promise.withResolvers(),started=Promise.withResolvers()
  let reads=0
  bridge.directory=async()=>{reads++;started.resolve();await gate.promise;return [{address}]}
  bridge.session=async()=>{}
  bridge.cursor=async()=>null
  bridge.call=async(_p,name,args)=>{sent.push(args.id);return {id:args.id,status:'accepted'}}
  q.version=s.draft(q.thread,q.version,{text:q.text,files:[]}).version
  const send=api.send(q)
  await started.promise
  const {key,thread,target}=q
  const proof=api.receipt({key,submission:{thread,target}})
  const second=Promise.resolve().then(()=>api.send({...q,key:randomUUID()}))
  await Promise.resolve()
  gate.resolve()
  await send
  await assert.rejects(second)
  assert.deepEqual(await proof,{key,thread})
  assert.equal(reads,1)
  assert.deepEqual(sent,[key])
})
test('un départ incertain arrête la préparation suivante avant la copie des pièces',async t=>{
  const {s,q}=fixture(t)
  const key=randomUUID()
  s.begin({...q,key,kind:'message',payload:{target:q.target}})
  s.claim(key)
  s.progress(key,'unknown')
  let reads=0
  const actions=new Actions({store:s,workspace:{content:async()=>{reads++;return []}},bridge:{directory:async()=>[]},emit:()=>{}})
  const row=s.waiting.add({thread:q.thread,target:q.target,text:'Suite',files:[{id:randomUUID()}]})
  await actions.releaseNext(q.thread,true)
  assert.equal(s.waiting.one(row.id).state,'held')
  assert.equal(reads,0)
})
