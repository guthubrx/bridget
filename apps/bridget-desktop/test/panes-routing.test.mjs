import test from 'node:test'
import assert from 'node:assert/strict'
import { stations } from './stations.mjs'

test('un réglage tardif ne peut pas annuler une passation ni envoyer sous une autre option',async t=>{
  const [a,b]=await stations(t)
  await a.open()
  await b.open()
  const p=b.store.project(b.dir)
  const x=b.store.agent(p.id,{name:'Pilote',kind:'local'})
  const y=b.store.agent(p.id,{name:'Relais',kind:'local'})
  const {id}=b.store.newThread(x.id)
  const route=()=>a.call('thread',{id},b.id)
  const before=await route()
  const apply=(f,target,options={})=>a.call('changeTarget',{id,target,options,context:'',expectedChoice:f.choice},b.id)
  await apply(before,y.id)
  await assert.rejects(apply(before,x.id,{localModel:'essai'}),/choix/)
  const after=await route()
  assert.equal(after.target,y.id)
  assert.equal(after.history.length,1)
  await apply(after,y.id,{localModel:'autre'})
  await assert.rejects(a.call('back',{id,expectedChoice:after.choice},b.id),/choix/)
  await assert.rejects(a.call('send',{thread:id,target:y.id,expectedChoice:after.choice,version:0,text:'garder',key:crypto.randomUUID()},b.id),/choix/)
  assert.equal(b.store.one('select count(*) n from jobs').n,0)
  await a.call('back',{id,expectedChoice:(await route()).choice},b.id)
  assert.equal((await route()).target,x.id)
})

test('un même fil sur deux postes ne reçoit ni saisie ni lecture par erreur',async t=>{
  const [a,b]=await stations(t)
  await a.open()
  await b.open()
  let common
  for(const station of [a,b]){
    const p=station.store.project(station.dir)
    const agent=station.store.agent(p.id,{name:'Alice',kind:'local'})
    const f=await station.call('newThread',{agent:agent.id})
    if(common)station.store.run('UPDATE threads SET id=? WHERE id=?',common,f.id)
    else common=f.id
    station.store.notify('avant',common,'À lire')
  }
  const q={id:common,_expectedStation:b.id}
  await assert.rejects(a.call('draft',{...q,text:'à conserver',version:0}),/poste/)
  assert.equal((await a.call('thread',{id:common})).version,0)
  const open=await a.call('thread',q,b.id)
  assert.equal(open.hostStation,b.id)
  b.store.notify('après',common,'Arrivée après la lecture')
  await assert.rejects(a.call('seen',{...q,alerts:open.unread}),/poste/)
  await a.call('seen',{...q,alerts:open.unread},b.id)
  assert.deepEqual((await b.call('thread',q)).unread,['après'])
  assert.deepEqual((await a.call('thread',{id:common})).unread,['avant'])
  await a.call('draft',{...q,text:'à conserver',version:0},b.id)
  assert.equal((await b.call('thread',q)).draft.text,'à conserver')
  await assert.rejects(a.call('draft',{...q,_expectedStation:a.id,text:'erreur',version:1},b.id),/poste/)
  assert.equal((await b.call('thread',q)).version,1)
  await a.call('thread',q,b.id)
  assert.throws(()=>a.station.invoke({name:'devices',params:{_expectedStation:b.id}},'navigateur'),/poste demandé/)
  await b.close()
  const offline=await a.call('thread',q,b.id)
  assert.ok(offline.offline)
  assert.equal(offline.hostStation,b.id)
  assert.equal(offline.draft.text,'à conserver')
  await assert.rejects(a.call('thread',{...q,_expectedStation:a.id},b.id),/poste demandé/)
})
