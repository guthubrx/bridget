import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {Actions} from '../main/actions.mjs'
import {Store} from '../main/store.mjs'
import {queuePolicy,workTarget} from '../main/queue-policy.mjs'

function sample(t){
  const s=new Store(':memory:')
  t.after(()=>s.close())
  const p=s.project('/atelier')
  s.editProject(p.id,{settings:{bridget:true}})
  const a=s.agent(p.id,{name:'Pilote',kind:'auto'})
  const f=s.newThread(a.id)
  const address=randomUUID(),key='personalAddress:'+a.id
  const bind=(generation=0)=>s.setPref(key,{receipt:{address,generation,revision:1,archived:false}})
  const calls=[]
  let choice={mode:'limit',value:1}
  const bridge={limitInfo:async(project,q)=>{
    calls.push(q)
    assert.equal(project.id,p.id)
    return {...q,scope:q.level==='work'?{agent:address}:{},effective:{choice}}
  }}
  const add=()=>s.waiting.add({thread:f.id,target:a.id,text:'Un message'})
  return {s,p,a,f,key,bind,calls,bridge,add,read:()=>queuePolicy(s,bridge,f.id),set:value=>{choice=value}}
}

test('la file vérifie le seuil au dépôt même si une seconde préparation a déjà lu la règle',async t=>{
  const {s,p,f,calls,read,add,set}=sample(t)
  const [first,second]=await Promise.all([read(),read()])
  assert.deepEqual(calls[0],{project:p.id,rule:'queue_messages',level:'project'})
  assert.deepEqual(first(),{})
  const prior=add()
  assert.deepEqual(second(),{queueFull:1})
  set({mode:'warn',value:1})
  assert.deepEqual((await read())(),{queueWarning:1})
  set({mode:'off'})
  assert.deepEqual((await read())(),{})
  assert.deepEqual(s.waiting.list(f.id),[prior])
})

test('la file du profil vérifie l’adresse et la génération sans repli sur le projet',async t=>{
  const {s,p,a,f,key,bind,calls,read}=sample(t)
  const prior=await read()
  bind()
  assert.throws(prior,/changé/)
  const policy=await read()
  assert.deepEqual(calls.at(-1),{project:p.id,rule:'queue_messages',level:'work',profile:a.id,generation:0,work:f.id})
  assert.deepEqual(policy(),{})
  s.setPref(key,{receipt:{address:randomUUID(),generation:0,archived:false}})
  assert.throws(policy,/changé/)
  bind(8)
  await assert.rejects(read(),/seuil/)
  assert.equal(calls.length,2)
})

test('un retrait suivi du retour de la même adresse invalide le contrôle précédent',async t=>{
  const {s,key,bind,read}=sample(t)
  bind()
  const check=await read()
  const {receipt}=s.pref(key)
  s.setPref(key,{receipt:{...receipt,revision:3}})
  assert.throws(check,/changé/)
  assert.deepEqual((await read())(),{})
})

test('un fil personnel rouvert ne contourne pas son seuil pendant la restauration de son adresse',async t=>{
  const {s,a,key,bind,read,calls}=sample(t)
  s.run("UPDATE agents SET lifetime='persistent' WHERE id=?",a.id)
  bind()
  const {receipt}=s.pref(key)
  s.setPref(key,{receipt:{...receipt,archived:true,revision:2}})
  await assert.rejects(read(),/adresse/)
  assert.equal(calls.length,0)
  s.setPref(key,{receipt:{...receipt,revision:3}})
  assert.deepEqual((await read())(),{})
  assert.equal(calls.at(-1).level,'work')
})

test('un seuil refusé ou invalide ne devient jamais une autorisation de dépasser la file',async t=>{
  const {bridge,set,read}=sample(t)
  for(const choice of [{mode:'limit',value:0},{mode:'warn',value:'3'},{mode:'inherit'},null]){
    set(choice)
    await assert.rejects(read(),/seuil/)
  }
  bridge.limitInfo=async()=>{throw Error('Liaison indisponible')}
  await assert.rejects(read(),/Liaison/)
})

function posting(t){
  const fixture=sample(t)
  const {s,f,bridge,add}=fixture
  const actions=new Actions({store:s,bridge,emit:()=>{}})
  const first=add()
  s.waiting.mark(first.id,'held','En pause')
  const offline=()=>({thread:f.id,target:f.target,key:randomUUID(),text:'Copie locale',recipient:actions.deliveryChoice(f.id)})
  const send=()=>{
    const draft=s.getThread(f.id)
    return actions.send({thread:f.id,target:f.target,key:randomUUID(),version:draft.version,text:draft.draft.text})
  }
  return {...fixture,actions,first,offline,send}
}

test('la limite choisie préserve le brouillon, une alerte accepte le dépôt sans arrêter la file',async t=>{
  const {s,f,send,first,set}=posting(t)
  const draft={text:'Mon brouillon',files:[]}
  s.draft(f.id,f.version,draft)
  await assert.rejects(send(),/limite.*1 message/i)
  assert.equal(s.getThread(f.id).draft.text,draft.text)
  assert.deepEqual(s.waiting.list(f.id).map(r=>r.id),[first.id])
  set({mode:'warn',value:1})
  const reply=await send()
  assert.equal(reply.queueWarning,1)
  assert.equal(s.getThread(f.id).draft.text,'')
  assert.equal(s.waiting.one(reply.waiting).note,'')
  assert.equal(s.waiting.one(reply.waiting).text,draft.text)
})

test('le dépôt hors ligne attend une place, puis son reçu reste accessible même si le seuil change',async t=>{
  const {s,f,offline,actions,bridge,set,first}=posting(t)
  const q=offline()
  assert.deepEqual(await actions.queueOffline(q),{key:q.key,thread:f.id,accepted:false,queueFull:1})
  assert.equal(s.one('SELECT 1 FROM offline_receipts WHERE id=?',q.key),undefined)
  set({mode:'off'})
  const saved=await actions.queueOffline(q)
  assert.equal(saved.accepted,true)
  bridge.limitInfo=async()=>{throw Error('Liaison fermée')}
  assert.deepEqual(await actions.queueOffline(q),saved)
  await assert.rejects(actions.queueOffline(offline()),/Liaison fermée/)
  assert.deepEqual(s.waiting.list(f.id).map(r=>r.id),[first.id,q.key])
})

test('la mission porte uniquement la preuve du fil et refuse une adresse périmée',t=>{
  const {s,p,a,f,key}=sample(t)
  const read=()=>workTarget(s,f.id,a.id)
  assert.equal(read(),undefined)
  const owner=randomUUID(),address=randomUUID()
  const receipt={profile:a.id,address,revision:7,generation:0,archived:false}
  const saved={project:p.id,identity:p.identity,root:p.root,owner,receipt}
  s.setPref('owner:'+p.identity,owner)
  s.setPref(key,saved)
  assert.deepEqual(read(),{level:'profile',profile:a.id,address,generation:0,revision:7,work:f.id})
  for(const override of [{owner:randomUUID()},{root:'/autre'},{project:randomUUID()},
    {receipt:{...receipt,generation:3}},{receipt:{...receipt,revision:0}},
    {receipt:{...receipt,archived:true}},{receipt:{...receipt,profile:randomUUID()}}]){
    s.setPref(key,{...saved,...override})
    assert.throws(read)
  }
})

const reconnect='Vérifiez la liaison du projet et le profil avant de consulter les limites.'

test('reconnexion pendant Entrée : seule la lecture reprend et un seul dépôt est créé',async t=>{
  const {s,f,bridge,set,send,first}=posting(t)
  s.draft(f.id,f.version,{text:'Complément en cours',files:[]})
  set({mode:'off'})
  const read=bridge.limitInfo
  let attempts=0
  bridge.limitInfo=async(...args)=>{
    if(++attempts===1)throw Error(reconnect)
    return read(...args)
  }
  const reply=await send()
  assert.equal(attempts,2)
  assert.deepEqual(s.waiting.list(f.id).map(r=>r.id),[first.id,reply.waiting])
  assert.equal(s.getThread(f.id).draft.text,'')
})

test('après reconnexion la limite actuelle reste opposable et le texte reste disponible',async t=>{
  const {s,f,bridge,send,first}=posting(t)
  s.draft(f.id,f.version,{text:'Question',files:[]})
  const read=bridge.limitInfo
  let attempts=0
  bridge.limitInfo=async(...args)=>++attempts===1?Promise.reject(Error(reconnect)):read(...args)
  await assert.rejects(send(),/Limite de 1 message/)
  assert.equal(attempts,2)
  assert.deepEqual(s.waiting.list(f.id).map(r=>r.id),[first.id])
  assert.equal(s.getThread(f.id).draft.text,'Question')
})

test('aucune reprise sur une adresse remplacée, même de révision identique',async t=>{
  const {s,bridge,bind,key,read}=sample(t)
  bind()
  let attempts=0
  bridge.limitInfo=async()=>{
    attempts++
    const {receipt}=s.pref(key)
    s.setPref(key,{receipt:{...receipt,address:randomUUID()}})
    throw Error(reconnect)
  }
  await assert.rejects(read(),/changé/)
  assert.equal(attempts,1)
})

test('refus persistant : vérifications bornées et aucun dépôt, brouillon intact',async t=>{
  const {s,f,bridge,send,first}=posting(t)
  s.draft(f.id,f.version,{text:'À conserver',files:[]})
  let attempts=0
  bridge.limitInfo=async()=>{attempts++;throw Error(reconnect)}
  await assert.rejects(send(),/brouillon.*conservé/)
  assert.ok(attempts>1&&attempts<=5)
  assert.deepEqual(s.waiting.list(f.id).map(r=>r.id),[first.id])
  assert.equal(s.getThread(f.id).draft.text,'À conserver')
})
