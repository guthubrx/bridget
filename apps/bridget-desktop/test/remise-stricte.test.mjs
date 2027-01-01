import test from 'node:test'
import assert from 'node:assert/strict'
import {submissionEnvelope} from '../renderer/envelope.mjs'
import {randomUUID,createHash} from 'node:crypto'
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
  const open=()=>{
    const service=desktopService({dir,binary:'/bin/true',emit:()=>{},pick:async()=>[],confirm:async()=>false})
    // Cette liaison fictive n’a pas de moteur. Les refus et les seuils
    // de la file sont exercés séparément dans queue-policy.test.mjs.
    service.bridge.limitInfo=async(p,q)=>{
      assert.equal(q.project,p.id)
      assert.equal(q.rule,'queue_messages')
      return {...q,effective:{source:'factory',choice:{mode:'off'}}}
    }
    return service
  }
  let service=open()
  t.after(async()=>{await service.close();rmSync(dir,{recursive:true,force:true})})
  const {store:s,commands:api}=service
  const p=s.project(dir),address=randomUUID(),owner=randomUUID()
  s.setPref('owner:'+p.identity,owner)
  s.editProject(p.id,{settings:{bridget:true}})
  const a=s.agent(p.id,{name:'Atelier',kind:'contact',address})
  const f=s.newThread(a.id,'Essai')
  const q={key:randomUUID(),thread:f.id,target:f.target,version:f.version,text:'Essai unique'}
  return {s,api,q,address,p,owner,bridge:service.bridge,async restart(){await service.close();service=open();return service.commands}}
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
    const deposit=createHash('sha256').update(submissionEnvelope(op,params)).digest('hex')
    if(state==='attente')s.waiting.add({id:q.key,deposit,thread:q.thread,target:q.target,text:q.text})
    else s.begin({...q,kind:q.delegate?'delegate':name==='sendProtected'?'local':'message',payload:{target:q.target,deposit}})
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
  assert.deepEqual(calls,value==='absent'?['send',...Array(7).fill('receipt')]:['send','receipt'])
})
for(const variant of ['autre','absent','doublon'])test('la réponse directe ne prouve rien si '+variant,async t=>{
  const {s,q,address,owner}=fixture(t),calls=[]
  const bridge={directory:async()=>[{address}],call:async(p,name,args)=>{
    calls.push(name)
    if(name==='bridget_ledger')return {messages:[{id:q.key,from:owner,to:address,body:s.job(q.key).payload.args.body,delivery_status:'recu'}]}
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

test('deux intentions volontaires identiques ont deux reçus, répéter une clé ne crée rien',async t=>{
  const {s,q,api,address,bridge}=fixture(t)
  const sent=[]
  bridge.directory=async()=>[{address,state:'connected'}]
  bridge.call=async(_p,name,args)=>{
    assert.equal(name,'bridget_send')
    sent.push(args.id)
    return {id:args.id,to:address,status:'stored'}
  }
  bridge.session=async()=>{}
  const first=await api.send(q)
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(first.key,q.key)
  const next={...q,key:randomUUID(),version:s.getThread(q.thread).version}
  await api.send(next)
  await new Promise(resolve=>setImmediate(resolve))
  assert.deepEqual(sent,[q.key,next.key])
  await api.send(q).catch(()=>{})
  assert.deepEqual(sent,[q.key,next.key])
  assert.equal(s.thread(q.thread).messages.filter(m=>m.role==='user'&&m.body===q.text).length,2)
})

test('une coupure ne rattache jamais le reçu d’un autre contenu à la même clé',async t=>{
  const {api,q,bridge,address}=fixture(t),sent=[]
  bridge.directory=async()=>[{address,state:'connected'}]
  bridge.session=async()=>{}
  bridge.cursor=async()=>null
  bridge.call=async(_p,name,args)=>{sent.push(name);return {id:args.id,to:address,status:'stored'}}
  await api.send(q)
  t.mock.method(globalThis,'fetch',async(_path,options)=>{
    const {name,params}=JSON.parse(options.body)
    if(name==='send')throw Error('coupure')
    assert.equal(name,'receipt')
    assert.equal(JSON.stringify(params).includes(q.text),false)
    return json(await api.receipt(params))
  })
  assert.equal((await client.send({...q,editorMs:105})).key,q.key)
  for(const delta of [{text:'Autre texte'},{version:q.version+1},{expectedChoice:'autre'},{delegate:true},
    {options:{machine:'poste-différent'}},{scope:{reason:'autre autorisation'}}])
    await assert.rejects(client.send({...q,...delta}),/coupure|Vérifiez/)
  assert.deepEqual(sent,['bridget_send'])
})

test('un changement de mandat pendant le raccordement empêche le premier octet',async t=>{
  const {s,q,address}=fixture(t),sent=[]
  const bridge={directory:async()=>[{address}],call:async(_p,name,args,check)=>{
    s.run("UPDATE agents SET mandate='Autre mandat' WHERE id=?",q.target)
    try{check()}catch(error){throw Object.assign(error,{notWritten:true})}
    sent.push(args.id)
    return {id:args.id,status:'stored'}
  }}
  const actions=new Actions({store:s,bridge,workspace:{content:async()=>[]},emit:()=>{}})
  const job=await actions.send(q)
  assert.deepEqual(sent,[])
  assert.equal(job.phase,'refused')
  assert.equal(job.details.notWritten,true)
  assert.equal(s.thread(q.thread).messages.at(-1).body,q.text)
})

test('deux preuves contradictoires dans le même journal ne confirment pas une remise',async t=>{
  const {s,q,address,owner}=fixture(t)
  const bridge={directory:async()=>[{address}],call:async(_p,name)=>{
    if(name==='bridget_ledger')return {messages:[
      {id:q.key,from:owner,to:address,body:s.job(q.key).payload.args.body,delivery_status:'recu'},
      {id:q.key,to:randomUUID(),delivery_status:'recu'}]}
    throw Error('Déconnexion pendant la remise')
  }}
  const actions=new Actions({store:s,bridge,workspace:{content:async()=>[]},emit:()=>{}})
  await actions.send(q)
  assert.equal((await actions.inspect(q.key)).phase,'unknown')
})

test('un reçu confirmé reste acquis face à une lecture tardive du journal',async t=>{
  const {s,q,address,owner}=fixture(t)
  let release
  const bridge={directory:async()=>[{address}],call:async(p,name,args)=>{
    if(name==='bridget_ledger')return new Promise(resolve=>{release=resolve})
    return {id:args.id,status:'accepted'}
  }}
  const actions=new Actions({store:s,bridge,workspace:{content:async()=>[]},emit:()=>{}})
  await actions.send(q)
  const late=actions.inspect(q.key)
  s.progress(q.key,'delivered',{details:{receipt:'recu'}})
  release({messages:[{id:q.key,from:owner,to:address,body:s.job(q.key).payload.args.body,delivery_status:'en_vol'}]})
  await late
  assert.equal(s.job(q.key).details.receipt,'recu')
  assert.equal(s.job(q.key).phase,'delivered')
})

for(const variant of ['texte','auteur','profil remplacé','sans preuve']){
  test('un statut de remise exige la bonne enveloppe et le bon profil, cas '+variant,async t=>{
    const {s,p,q,address,owner}=fixture(t)
    const bridge={directory:async()=>[{address}],call:async(project,name)=>{
      if(name!=='bridget_ledger')throw Error('réponse perdue')
      if(variant==='profil remplacé')s.setPref('owner:'+p.identity,randomUUID())
      return {messages:[{id:q.key,to:address,from:variant==='auteur'?randomUUID():owner,
        body:variant==='texte'?'Autre contenu':s.job(q.key).payload.args.body,
        delivery_status:variant==='sans preuve'?undefined:'recu'}]}
    }}
    const actions=new Actions({store:s,bridge,workspace:{content:async()=>[]},emit:()=>{}})
    await actions.send(q)
    const state=await actions.inspect(q.key)
    assert.equal(state.phase,'unknown')
    assert.ok(state.details.reason)
  })
}

for(const variant of ['reçu exact','ancien moteur','autre auteur','autre empreinte','autre identifiant','autre adresse','absence de statut','retrait du profil']){
  test('au-delà des 200 derniers échanges, vérification ciblée sans rejeu, cas '+variant,async t=>{
    const {s,p,q,address,owner}=fixture(t),calls=[]
    q.text='À vérifier '.repeat(1600)
    const bridge={directory:async()=>[{address}],call:async(project,name,args)=>{
      calls.push(name)
      if(name==='bridget_send')throw Error('réponse perdue')
      if(args.view==='messages')return {messages:Array.from({length:200},()=>({id:randomUUID()}))}
      const body=s.job(q.key).payload.args.body,digest=createHash('sha256').update(body).digest('hex')
      assert.deepEqual(args,{action:'read',id:q.key,target:address,digest})
      if(variant==='ancien moteur')throw Error('action inconnue')
      if(variant==='retrait du profil')s.setPref('owner:'+p.identity,randomUUID())
      return {status:'ok',sender:variant==='autre auteur'?randomUUID():owner,
        id:variant==='autre identifiant'?randomUUID():q.key,target:variant==='autre adresse'?randomUUID():address,
        digest:variant==='autre empreinte'?'0'.repeat(64):digest,body_bytes:Buffer.byteLength(body),
        fragment:body.slice(0,100),delivery_status:variant==='absence de statut'?undefined:'recu'}
    }}
    const actions=new Actions({store:s,bridge,workspace:{content:async()=>[]},emit:()=>{}})
    await actions.send(q)
    const state=await actions.inspect(q.key)
    assert.equal(state.phase,variant==='reçu exact'?'delivered':'unknown')
    assert.deepEqual(calls,['bridget_send','bridget_ledger','bridget_ledger'])
  })
}
test('le repère du journal ne peut ni retenir l’envoi ni masquer les premières opérations en arrivant après',async t=>{
  const {s,q,address,bridge}=fixture(t),sent=[],starts=[]
  const gate=Promise.withResolvers()
  bridge.directory=async()=>[{address}]
  bridge.session=async()=>{}
  bridge.cursor=()=>gate.promise
  bridge.journal=async(_p,a,id,from)=>{
    assert.equal(a,address)
    assert.equal(id,q.key)
    starts.push(from)
    return {events:[],partial:true,next:500,more:false}
  }
  bridge.call=async(_p,name,args)=>{
    assert.equal(name,'bridget_send')
    sent.push(args.id)
    return {id:args.id,status:'accepted'}
  }
  const actions=new Actions({store:s,bridge,workspace:{content:async()=>[]},emit:()=>{}})
  const timer=setTimeout(()=>gate.resolve(600),350)
  let job
  try{job=await actions.send(q)}finally{clearTimeout(timer);gate.resolve(600)}
  assert.deepEqual(sent,[q.key])
  assert.equal(job.payload.cursor,null)
  await actions.collectJournal(s.must('projects',job.project),s.job(q.key),address,q.key)
  assert.equal(starts[0],null)
  assert.equal(s.job(q.key).details.next,500)
})
test('une consultation en retard ne rétablit pas une ancienne demande de décision',async t=>{
  const {s,q}=fixture(t),task=randomUUID(),key=q.key
  s.begin({...q,kind:'delegate',payload:{target:q.target}})
  s.claim(key)
  s.progress(key,'working',{task,details:{round:1}})
  const gate=Promise.withResolvers(),started=Promise.withResolvers()
  const bridge={call:async(_p,name)=>{
    assert.equal(name,'bridget_task_status')
    started.resolve()
    return gate.promise
  }}
  const actions=new Actions({store:s,bridge,workspace:{},emit:()=>{}})
  const read=actions.inspect(key)
  await started.promise
  s.recordIntervention(key,{text:'Décision reçue.'})
  gate.resolve({task_id:task,round:1,status:'running',pending_requests:[{request_id:'ancienne'}]})
  assert.equal((await read).phase,'working')
  assert.equal(s.job(key).details.actionReceipt.text,'Décision reçue.')
  assert.equal(s.job(key).details.pending,undefined)
})
test('après absorption, un reçu confirmé se retrouve uniquement avec une preuve unique',t=>{
  const {s,api,q}=fixture(t),stamp='b'.repeat(64)
  const meta={target:q.target,receipt:q.key,during:'confirmed',deposit:stamp}
  const read=()=>api.receipt({key:q.key,submission:{thread:q.thread,target:q.target,stamp}})
  s.message(q.thread,'user',q.text,{meta})
  assert.deepEqual(read(),{key:q.key,thread:q.thread,verified:true})
  s.message(q.thread,'user','Autre',{meta:{...meta,deposit:'c'.repeat(64)}})
  assert.equal(read(),null)
})
test('hors ligne, un autre mandat ne peut pas récupérer la demande même si le profil porte toujours le même nom',async t=>{
  const {s,api,q,address,bridge}=fixture(t)
  const f=api.thread({id:q.thread})
  bridge.directory=async()=>[{address}]
  s.run("UPDATE agents SET mandate='Autre mission' WHERE id=?",q.target)
  const r=await api.queueOffline({...q,generation:f.generation,recipient:f.offlineRecipient})
  assert.equal(r.requiresReview,true)
  assert.equal(s.waiting.list(q.thread).length,0)
  assert.equal(s.one('SELECT id FROM offline_receipts WHERE id=?',q.key),undefined)
})
test('hors ligne, perte du reçu et reconnexion, lecture seule sur le poste du clic',async t=>{
  const {s,api,q,address,bridge,restart}=fixture(t)
  const f=api.thread({id:q.thread})
  const request={...q,generation:f.generation,recipient:f.offlineRecipient}
  bridge.directory=async()=>[{address}]
  bridge.session=async()=>{}
  bridge.cursor=async()=>null
  bridge.call=async(_p,name,args)=>({status:'accepted',id:args.id})
  const calls=[]
  let opened
  t.mock.method(globalThis,'fetch',async(_path,options)=>{
    const {name,params}=JSON.parse(options.body)
    calls.push(name)
    if(name==='queueOffline'){
      assert.equal(calls.length,1)
      assert.equal((await api.queueOffline(params)).accepted,true)
      assert.ok(s.one('SELECT id FROM offline_receipts WHERE id=?',q.key))
      opened=await restart()
      throw Error('Coupure après dépôt')
    }
    assert.equal(name,'receipt')
    assert.equal(JSON.stringify(params).includes(q.text),false)
    return json(await opened.receipt(params))
  })
  const ok={accepted:true,key:q.key,thread:q.thread}
  assert.deepEqual(await client.queueOffline(request),ok)
  assert.deepEqual(await client.queueOffline({...request,attempted:true}),ok)
  assert.deepEqual(calls,['queueOffline','receipt','receipt'])
  for(const changed of [{text:'Changé'},{target:randomUUID()},{generation:f.generation+1},{recipient:'a'.repeat(64)}]){
    await assert.rejects(client.queueOffline({...request,...changed,attempted:true}))
  }
  assert.equal(calls.filter(n=>n==='queueOffline').length,1)
})

test('un reçu hors ligne ne peut pas être attribué à un autre fil ou destinataire avec la même empreinte',async t=>{
  const {api,q,address,bridge}=fixture(t)
  const f=api.thread({id:q.thread})
  bridge.directory=async()=>[{address}]
  const request={...q,generation:f.generation,recipient:f.offlineRecipient}
  const stamp=createHash('sha256').update(submissionEnvelope('queueOffline',request)).digest('hex')
  assert.equal((await api.queueOffline(request)).accepted,true)
  const check=patch=>api.receipt({key:q.key,submission:{thread:q.thread,target:q.target,offline:true,stamp,...patch}})
  assert.equal((await check({})).verified,true)
  for(const other of [{thread:randomUUID()},{target:randomUUID()},{stamp:[stamp]}])
    assert.equal(await check(other),null)
})

function browserStorage(t,openOutbox){
  const original=Object.getOwnPropertyDescriptor(globalThis,'localStorage')
  const locks=Object.getOwnPropertyDescriptor(navigator,'locks')
  t.after(()=>{
    openOutbox(null,null)
    if(original)Object.defineProperty(globalThis,'localStorage',original)
    else delete globalThis.localStorage
    if(locks)Object.defineProperty(navigator,'locks',locks)
    else delete navigator.locks
  })
  const data=Object.create({getItem(k){return this[k]},setItem(k,v){this[k]=v},removeItem(k){delete this[k]}})
  Object.defineProperty(globalThis,'localStorage',{configurable:true,value:data})
  let switchTo=null
  Object.defineProperty(navigator,'locks',{configurable:true,value:{request:async(key,fn)=>{
    if(switchTo&&key.endsWith('remise'))openOutbox('profil',switchTo)
    return fn()
  }}})
  return station=>{switchTo=station}
}

test('le navigateur ne vide jamais les messages d’un poste voisin ou remplacé pendant le verrou',async t=>{
  const {openOutbox,stageOutbox,drainOutbox,outboxRows}=await import('../renderer/outbox.mjs')
  const switchPost=browserStorage(t,openOutbox)
  const f={id:randomUUID(),target:randomUUID(),offlineRecipient:'b'.repeat(64),generation:1}
  const sent=[]
  const run=()=>drainOutbox(async row=>{
    sent.push(row.text)
    return {accepted:true,key:row.key,thread:row.thread}
  },()=>{},()=>true)
  openOutbox('profil','poste.fr')
  await stageOutbox(f,'Autre poste')
  openOutbox('profil','poste')
  await stageOutbox(f,'Premier poste')
  await run()
  assert.deepEqual(sent,['Premier poste'])
  switchPost('poste.fr')
  await run()
  assert.deepEqual(sent,['Premier poste'])
  assert.equal(outboxRows(f.id)[0].attempted,false)
})

for(const op of ['send','sendProtected','queueOffline'])test('coupure du premier contrôle de dépôt, seconde lecture seule pour '+op,async t=>{
  const {q}=fixture(t),calls=[]
  const {thread,key}=q
  t.mock.method(globalThis,'fetch',async(_path,options)=>{
    const {name,params}=JSON.parse(options.body)
    calls.push(name)
    if(name===op)throw Error('réponse perdue')
    assert.equal(name,'receipt')
    assert.ok(!JSON.stringify(params).includes(q.text))
    if(calls.length===2)throw Error('lecture coupée')
    return json({thread,key,verified:true})
  })
  const r=await client[op](q)
  assert.equal(r.key,key)
  assert.deepEqual(calls,[op,'receipt','receipt'])
})
test('un retrait de droit pendant la vérification suspend les consultations et conserve le message',async t=>{
  const {q}=fixture(t),calls=[]
  t.mock.method(globalThis,'fetch',async(_path,options)=>{
    const {name}=JSON.parse(options.body)
    calls.push(name)
    if(name==='queueOffline')throw Error('réponse perdue')
    return Response.json({ok:false,error:'Accès retiré'},{status:403})
  })
  await assert.rejects(client.queueOffline(q))
  assert.deepEqual(calls,['queueOffline','receipt'])
})

test('une admission hors ligne en cours ne peut pas être déclarée absente ni doublée en ligne',async t=>{
  const {api,q,bridge,address}=fixture(t)
  const f=api.thread({id:q.thread})
  const request={...q,generation:f.generation,recipient:f.offlineRecipient}
  const stamp=createHash('sha256').update(submissionEnvelope('queueOffline',request)).digest('hex')
  const ready=Promise.withResolvers(),release=Promise.withResolvers()
  bridge.directory=async()=>{ready.resolve();await release.promise;return [{address}]}
  const pending=api.queueOffline(request)
  await ready.promise
  const {key,thread,target}=q
  const check=api.receipt({key,submission:{thread,target,stamp,offline:true}})
  try{
    assert.equal(typeof check?.then,'function')
    await assert.rejects(api.send(q),/déjà en cours/)
  }finally{release.resolve();await pending}
  assert.deepEqual(await check,{key,thread,verified:true})
})

test('lecture par morceaux, une altération de même longueur interdit la création d’une image',async t=>{
  const {picture}=await import('../renderer/client.mjs')
  const {downloadSize}=await import('../renderer/piece-limits.mjs')
  const bytes=Buffer.alloc(downloadSize+1,19)
  const digest=createHash('sha256').update(bytes).digest('hex')
  const file=randomUUID(),id=randomUUID()
  let changed=true
  t.mock.method(globalThis,'fetch',async(_path,options)=>{
    const {params:{offset}}=JSON.parse(options.body)
    const part=Buffer.from(bytes.subarray(offset,offset+downloadSize))
    if(offset&&changed)part[0]++
    return json({offset,name:'Photo.png',mime:'image/png',size:bytes.length,data:part.toString('base64'),digest})
  })
  await assert.rejects(picture(id,file),/modifiée/)
  changed=false
  const url=await picture(id,file)
  assert.match(url,/^blob:/)
  URL.revokeObjectURL(url)
})

test('reconnexion, un texte déjà conservé ne crée pas une version ni un conflit fictif',async()=>{
  const {draftRecovery}=await import('../renderer/outbox.mjs')
  const target=randomUUID()
  const f={target,generation:2,version:4,draft:{text:'',files:[],refs:[]},offlineRecipient:'b'.repeat(64)}
  const local={target,generation:2,version:3,text:''}
  assert.equal(draftRecovery(local,f),'same')
  assert.equal(draftRecovery({...local,version:4},f),'same')
  assert.equal(draftRecovery({...local,version:4,text:'À garder'},f),'save')
  assert.equal(draftRecovery({...local,text:'À garder'},{...f,draft:{text:'À garder',files:[]}}),'same')
  for(const other of [{target:randomUUID()},{generation:3},{version:2},{archived:true},
    {draft:{text:'Autre saisie'}},{draft:{text:'',files:[{id:randomUUID()}]}},
    {draft:{text:'',refs:[{message:randomUUID()}]}}]){
    assert.equal(draftRecovery(local,{...f,...other}),'conflict')
  }
  assert.equal(draftRecovery({...local,recipient:'a'.repeat(64)},f),'conflict')
  assert.equal(draftRecovery({...local,plain:false},f),'conflict')
})

test('une sauvegarde différée ne franchit pas un changement de mandat ou de destinataire',t=>{
  const {s,api,q}=fixture(t),f=api.thread({id:q.thread})
  const draft={id:f.id,version:f.version,text:'Saisie du téléphone',target:f.target,recipient:f.offlineRecipient}
  assert.throws(()=>api.draft({...draft,target:randomUUID()}),/destinataire/)
  s.run("UPDATE agents SET mandate='Autre mission' WHERE id=?",q.target)
  assert.throws(()=>api.draft(draft),/destinataire/)
  assert.equal(s.getThread(f.id).version,f.version)
  assert.equal(s.getThread(f.id).draft.text,'')
  const fresh=api.thread({id:q.thread})
  assert.equal(api.draft({...draft,recipient:fresh.offlineRecipient}).version,f.version+1)
})

test('fusion de deux brouillons, aucune citation distincte ne disparaît',async()=>{
  const {combineReferences}=await import('../renderer/outbox.mjs')
  const refs=Array.from({length:99},(_,i)=>({message:i+1,quote:'extrait'}))
  const last={message:99,quote:'second passage'}
  assert.deepEqual(combineReferences(refs,[...refs,last]),[...refs,last])
  assert.throws(()=>combineReferences(refs,[last,{message:100}]),/100 références/)
  assert.equal(refs.length,99)
})

test('une délégation ne reprend pas le reçu d’un autre contexte ou d’une autre tâche liée',async t=>{
  const {s,api,q}=fixture(t)
  const original={...q,delegate:true,reference:{project_id:'atelier',item_id:'examen'},context:'Extrait choisi'}
  const digest=packet=>createHash('sha256').update(submissionEnvelope('send',packet)).digest('hex')
  s.begin({...q,kind:'delegate',payload:{target:q.target,deposit:digest(original)}})
  const check=patch=>api.receipt({key:q.key,submission:{thread:q.thread,target:q.target,stamp:digest({...original,...patch})}})
  assert.equal((await check({reference:{item_id:'examen',project_id:'atelier'}})).verified,true)
  for(const other of [{context:'Autre extrait'},{context:''},{reference:null},{reference:{project_id:'atelier',item_id:'suite'}}])
    assert.equal(await check(other),null)
})

test('un reçu de reprise importé ne publie que des décomptes attestés',t=>{
  const {s,api,q}=fixture(t)
  const counts={messages:3,shortened:1,older:false,tools:2,failed:1,incomplete:true,accepted:0,declined:1}
  for(const [coverage,expected] of [[{...counts,trace:'PRIVE'},counts],[{...counts,failed:3},undefined],[{...counts,accepted:'PRIVE'},undefined]]){
    const key=randomUUID()
    s.begin({...q,key,kind:'mission',payload:{target:q.target,coverage},consume:false})
    s.claim(key)
    s.progress(key,'finished',{body:'Réponse'})
    assert.deepEqual(api.receipt({key}).payload.coverage,expected)
  }
})

for(const status of ['personal_inbox_pending','personal_inbox_unavailable','intent_not_permitted','cross_project_reason_required'])
  test('un refus explicite de la boîte ne laisse pas un envoi incertain : '+status,async t=>{
    const {s,q,address}=fixture(t),calls=[]
    const reason='Vérifiez la remise précédente. Aucun nouveau dépôt.'
    const bridge={directory:async()=>[{address}],call:async(p,name,args)=>{
      calls.push(name)
      return {id:args.id,status,reason}
    }}
    const actions=new Actions({store:s,bridge,workspace:{content:async()=>[]},emit:()=>{}})
    const j=await actions.send(q)
    assert.equal(j.phase,'refused')
    assert.equal(j.details.receipt,status)
    assert.equal(j.details.reason,reason)
    assert.deepEqual(calls,['bridget_send'])
  })

test('362 - le dépôt hors ligne conserve les choix effectifs du clic',async t=>{
  const {s,api,q,p}=fixture(t)
  const a=s.agent(p.id,{name:'Profil automatique',kind:'auto'})
  const f=s.newThread(a.id,'Départ différé')
  const view=()=>api.thread({id:f.id})
  const put=opts=>s.run('UPDATE threads SET options=? WHERE id=?',JSON.stringify(opts),f.id)
  const initial={access:'read',machine:'poste-a',model:'initial',account:'premier'}
  put(initial)
  const recipient=view().offlineRecipient
  const request={...q,thread:f.id,target:f.target,generation:view().generation,recipient}
  for(const delta of [{access:'edit'},{machine:'poste-b'},{model:'autre'},{account:'second'},{service:'priority'},{localModel:'local'}]){
    put({...initial,...delta})
    assert.notEqual(view().offlineRecipient,recipient)
    assert.equal((await api.queueOffline(request)).requiresReview,true)
    assert.equal(s.waiting.list(f.id).length,0)
    assert.equal(s.one('SELECT id FROM offline_receipts WHERE id=?',q.key),undefined)
  }
  put(initial)
  s.waiting.add({thread:f.id,target:f.target,text:'En attente'})
  s.waiting.mark(s.waiting.list(f.id)[0].id,'held','En pause')
  const old=s.waiting.recipient(f.id,f.target)
  assert.equal((await api.queueOffline({...request,recipient:old})).requiresReview,true)
  assert.equal((await api.queueOffline(request)).accepted,true)
  assert.ok(s.waiting.one(q.key).next_choice?.route)
  put({...initial,access:'edit'})
  assert.equal((await api.queueOffline(request)).accepted,true,'Le reçu initial reste consultable')
  await assert.rejects(api.queueOffline({...request,recipient:view().offlineRecipient}),/autre message/)
})

test('362 - un clic sur une ancienne adresse ne confirme aucun nouveau mandat',async t=>{
  const {s,api,q}=fixture(t)
  const row=s.waiting.add(q)
  s.waiting.mark(row.id,'held','Le travail précédent a échoué.')
  const f=api.thread({id:q.thread})
  const expected={text:q.text,target:q.target,thread:q.thread,control:null,recipient:f.offlineRecipient}
  s.run("UPDATE agents SET mandate='autre mandat' WHERE id=?",q.target)
  await assert.rejects(api.held({operation:'now',id:row.id,expected,generation:f.generation}),/mandat/)
  assert.equal(s.waiting.one(row.id).recipient,row.recipient)
  assert.match(s.waiting.one(row.id).note,/mandat/)
  assert.ok(!s.job(row.id))
})

test('362 - maintenant exige le geste vu et ne reporte aucune consigne',async t=>{
  const {s,api,q}=fixture(t)
  const row=s.waiting.add(q),f=api.thread({id:q.thread})
  s.waiting.mark(row.id,'held','Pause volontaire')
  const expected={text:q.text,target:q.target,thread:q.thread,control:randomUUID(),recipient:f.offlineRecipient}
  for(const proof of [undefined,expected]){
    await assert.rejects(api.held({operation:'now',id:row.id,generation:f.generation,expected:proof}),/réponse|geste/)
    assert.equal(s.waiting.one(row.id).note,'Pause volontaire')
    assert.ok(!s.job(row.id))
  }
})

test('362 - confirmer le mandat relu autorise une seule remise manuelle',async t=>{
  const {s,api,q,address,bridge}=fixture(t),sent=[]
  bridge.directory=async()=>[{address}]
  bridge.session=async()=>{}
  bridge.cursor=async()=>null
  bridge.call=async(_p,name,args)=>{
    if(name==='bridget_send')sent.push(args.id)
    return {status:'accepted',id:args.id}
  }
  const row=s.waiting.add(q)
  s.waiting.mark(row.id,'held','Le travail précédent a échoué.')
  s.run("UPDATE agents SET mandate='Mandat revu' WHERE id=?",q.target)
  const send=()=>{
    const f=api.thread({id:q.thread})
    const expected={text:q.text,target:q.target,thread:q.thread,control:null,recipient:f.offlineRecipient}
    expected.note=f.waiting.find(item=>item.id===row.id)?.note
    return api.held({operation:'now',id:row.id,expected,generation:f.generation})
  }
  await assert.rejects(send(),/mandat/)
  assert.equal(sent.length,0)
  assert.equal((await send()).sent,true)
  await assert.rejects(send(),/attente/)
  assert.equal(sent.length,1)
})

test('363 - cent messages hors ligne conservent leur ordre après coupure et réouverture',async t=>{
  const {s,api,p,restart}=fixture(t)
  const {openOutbox,stageOutbox,drainOutbox,outboxRows,resumeOutbox,outboxPage}=await import('../renderer/outbox.mjs')
  browserStorage(t,openOutbox)
  const a=s.agent(p.id,{name:'Profil automatique',kind:'auto'})
  const f=api.thread({id:s.newThread(a.id,'File durable').id})
  const first=s.waiting.add({thread:f.id,target:f.target,text:'En attente'})
  s.waiting.mark(first.id,'held','En pause')
  openOutbox('profil','poste')
  const rows=[]
  for(let i=0;i<100;i++)rows.push(await stageOutbox(f,i===50||i===51?'Même consigne':'Message '+i))
  assert.equal(new Set(rows.map(r=>r.key)).size,100)
  assert.deepEqual(outboxPage(f).rows,rows.slice(80))
  assert.deepEqual(outboxPage(f,0).rows,rows.slice(0,20))
  const visible={...f,messages:[{job:rows[0].key}],waiting:[{id:rows[1].key}]}
  assert.deepEqual(outboxPage(visible,0).rows,rows.slice(2,22))
  assert.equal(outboxPage(visible,0).total,98)
  let calls=0
  await drainOutbox(async row=>{
    const receipt=await api.queueOffline(row)
    if(++calls===47)throw Error('Réponse perdue')
    return receipt
  },()=>{},()=>true)
  assert.equal(calls,47)
  assert.equal(outboxRows(f.id)[0].key,rows[46].key)
  assert.equal(s.waiting.list(f.id).length,48)
  assert.equal(outboxPage(f).rows[0].key,rows[46].key)
  assert.equal(outboxPage(f,80).offset,40)
  const next=await restart()
  resumeOutbox()
  const after=[]
  t.mock.method(globalThis,'fetch',async(_path,options)=>{
    const {name,params}=JSON.parse(options.body)
    after.push([name,params.key])
    return json(await next[name](params))
  })
  await drainOutbox(row=>client.queueOffline(row),()=>{},()=>true)
  assert.deepEqual(after[0],['receipt',rows[46].key])
  assert.deepEqual(after.slice(1),rows.slice(47).map(row=>['queueOffline',row.key]))
  assert.deepEqual(outboxRows(f.id),[])
  const entries=[]
  for(let offset=0;offset<=100;offset+=20){
    const page=next.thread({id:f.id,waitingOffset:offset})
    assert.equal(page.waiting.length,Math.min(20,101-offset))
    assert.equal(page.waitingPage.offset,offset)
    assert.equal(page.waitingPage.total,101)
    assert.equal(page.waitingPage.first,first.id)
    entries.push(...page.waiting)
  }
  for(const waitingOffset of [-1,0.5,'1',Number.MAX_SAFE_INTEGER+1])
    assert.throws(()=>next.thread({id:f.id,waitingOffset}),/page/i)
  assert.equal(next.thread({id:f.id,waitingOffset:160}).waitingPage.offset,100)
  assert.equal(next.thread({id:f.id}).waiting.length,101,'compatibilité du lecteur précédent')
  assert.deepEqual(entries.map(row=>row.id),[first.id,...rows.map(row=>row.key)])
  assert.deepEqual(entries.slice(1).map(row=>row.text),rows.map(row=>row.text))
})

test('363 - si le navigateur manque de place, la file et le dernier brouillon restent intacts',async t=>{
  const {openOutbox,stageOutbox,keepOutboxDraft,outboxDraft,outboxRows}=await import('../renderer/outbox.mjs')
  browserStorage(t,openOutbox)
  openOutbox('profil','poste')
  const f={id:randomUUID(),target:randomUUID(),offlineRecipient:'b'.repeat(64),generation:1}
  const prior=await stageOutbox(f,'Déjà en attente')
  keepOutboxDraft(f,'À conserver')
  localStorage.setItem=()=>{throw new DOMException('Quota','QuotaExceededError')}
  await assert.rejects(stageOutbox(f,'À conserver'),/espace/i)
  assert.equal(outboxDraft(f.id).text,'À conserver')
  assert.deepEqual(outboxRows(f.id),[prior])
})

test('363 - une file pleine conserve les deux consignes hors ligne puis admet chaque clé dans l’ordre',async t=>{
  const {openOutbox,stageOutbox,drainOutbox,outboxRows,resumeOutbox}=await import('../renderer/outbox.mjs')
  browserStorage(t,openOutbox)
  openOutbox('profil','file-pleine')
  const f={id:randomUUID(),target:randomUUID(),version:0,generation:0,offlineRecipient:'destination'}
  const first=await stageOutbox(f,'Même texte')
  const last=await stageOutbox(f,'Même texte')
  const writes=[],alerts=[]
  let full=true
  t.mock.method(globalThis,'fetch',async(_path,options)=>{
    const {name,params:{key,thread}}=JSON.parse(options.body)
    assert.equal(name,'queueOffline')
    writes.push(key)
    return json(full?{key,thread,accepted:false,queueFull:1}:{key,thread,accepted:true,queueWarning:1})
  })
  const drain=()=>drainOutbox(row=>client.queueOffline(row),(ok,n)=>{if(ok)alerts.push(n)},()=>true)
  await drain()
  await drain()
  assert.deepEqual(writes,[first.key])
  const rows=outboxRows(f.id)
  assert.equal(rows[0].queueFull,1)
  assert.equal(rows[0].attempted,false)
  assert.deepEqual(rows.map(row=>row.key),[first.key,last.key])
  assert.deepEqual(alerts,[])
  full=false
  resumeOutbox()
  await drain()
  assert.deepEqual(writes,[first.key,first.key,last.key])
  assert.deepEqual(alerts,[1,1])
  assert.deepEqual(outboxRows(f.id),[])
})

for(const op of ['send','sendProtected','queueOffline'])test('retour du poste après deux lectures impossibles, seul le reçu est redemandé pour '+op,async t=>{
  const {q}=fixture(t),calls=[]
  const offline='Poste injoignable. La liaison avec le poste du fil a été interrompue.'
  t.mock.method(globalThis,'fetch',async(_path,options)=>{
    const {name,params}=JSON.parse(options.body)
    calls.push(name)
    if(name===op)return Response.json({ok:false,error:offline+' Vérifiez le résultat sur le poste du fil avant de répéter cette action.'},{status:400})
    assert.equal(params.key,q.key)
    assert.equal(params.submission.thread,q.thread)
    assert.equal(params.submission.target,q.target)
    assert.equal(JSON.stringify(params).includes(q.text),false)
    if(calls.length<4)return Response.json({ok:false,error:offline},{status:400})
    return json({thread:q.thread,key:q.key,verified:true})
  })
  assert.equal((await client[op](q)).key,q.key)
  assert.deepEqual(calls,[op,'receipt','receipt','receipt'])
})
