import test from 'node:test'
import assert from 'node:assert/strict'
import { stations } from './stations.mjs'
import { single,place,serializeBoard,parseBoard,leaves } from '../renderer/board.mjs'

test('Une disposition du projet suit ses appareils. Conflit et session de navigateur jamais mémorisée',async t=>{
  const [a,b]=await stations(t)
  await a.open()
  await b.open()
  const p=a.store.project(a.dir)
  const scope=JSON.stringify([a.id,'project',p.business_project||p.id])
  const content=serializeBoard(place(single({post:a.id,id:'fil'}),{post:a.id,id:p.id,kind:'browser'},0,'right'))
  const old=await b.call('layouts',{},a.id)
  assert.deepEqual(old,{revision:0,rows:[]})
  const q={label:'Lecture',scope,content:content.replace('"browser"','"browser","session":"interdite","url":"https://example.test"'),action:'add',revision:0}
  const saved=await a.call('layouts',q)
  assert.equal(saved.rows[0].content,content)
  assert.equal(leaves(parseBoard(saved.rows[0].content))[1].tabs[0].kind,'browser')
  await assert.rejects(b.call('layouts',{...q,label:'Deux'},a.id),/autre appareil/)
  assert.deepEqual(await b.call('layouts',{},a.id),saved)
  await assert.rejects(b.call('layouts',{...q,action:'remove',revision:1},a.id),/disposition/)
  await b.call('layouts',{...q,content,action:'remove',revision:1},a.id)
  assert.deepEqual((await a.call('layouts')).rows,[])
})

import { chmodSync,copyFileSync,mkdirSync,rmSync,writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { present } from '../main/browser-host.mjs'
import { witness } from './browser-application.mjs'

test('Le poste de calcul présente une application, sans contacts ni lecture des conversations',async t=>{
  const [a,b]=await stations(t,['portail','calcul'])
  const extra=a.dir+'.applications'
  mkdirSync(extra,{mode:0o700})
  t.after(()=>rmSync(extra,{recursive:true}))
  const cert=join(extra,b.id+'.pem')
  copyFileSync(b.certificate,cert)
  chmodSync(cert,0o600)
  writeFileSync(join(extra,'postes.json'),JSON.stringify(a.config.peers),{mode:0o600})
  a.config.peers=[]
  const app=await witness(b.dir)
  t.after(()=>app.close())
  const host=await present({dir:b.dir,config:{...b.config,projects:[{root:b.dir,name:'Atelier'}]}})
  t.after(()=>host.close())
  await a.open()
  const info=await a.call('stations')
  assert.deepEqual(info.stations.map(p=>p.id),[a.id])
  assert.deepEqual(info.presenters.map(p=>p.id),[b.id])
  await assert.rejects(a.call('tree',{},b.id))
  await assert.rejects(host.mesh.call(a.id,{name:'tree',params:{}},'desktop'))
  await assert.rejects(a.call('deviceCode',{},b.id))
  const view=randomUUID()
  const call=(action,args={},owner='fenêtre')=>a.station.invoke({station:b.id,name:'browser',params:{view,action,...args}},owner)
  const {apps}=await call('list')
  const site=apps.find(r=>r.port===app.port)
  assert.ok(site)
  const {session}=await call('open',{mode:'direct',app:site.id})
  assert.throws(()=>call('list',{_expectedStation:a.id}))
  await assert.rejects(call('resource',{session,path:'/'},'appareil distinct'))
  await assert.rejects(call('resource',{session,path:'/',view:randomUUID()}))
  await assert.rejects(call('resource',{session,path:'http://localhost:9000'}))
  assert.equal((await call('resource',{session,path:'/'})).status,200)
  const socket=randomUUID()
  await call('socket',{session,socket,path:'/live'})
  assert.equal((await call('events',{session})).events[0].event,'open')
  await call('write',{session,socket,data:'test'})
  assert.equal((await call('events',{session})).events[0].data,'Données à jour')
  await call('disconnect')
  await assert.rejects(call('resource',{session,path:'/'}))
  assert.deepEqual(app.never,[])
})
