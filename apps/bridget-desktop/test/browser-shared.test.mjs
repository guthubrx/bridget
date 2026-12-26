import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { destination,publicUrl,asLocal } from '../main/browser-network.mjs'
import { Controller } from '../main/browser-shared.mjs'
import { cleanReport } from '../renderer/browser-info.mjs'

test('Une visite externe refuse les réseaux privés, les rebonds et les adresses mélangées',async()=>{
  for(const raw of ['http://example.test','https://user:pass@example.test','https://localhost/','https://compte.exemple.fr:8443',
    'https://sous.portail.exemple.fr','https://portail.exemple.fr./','https://0x7f000001/','https://machine.ts.net','file:///tmp/test'])
    assert.throws(()=>publicUrl(raw,['portail.exemple.fr']))
  assert.equal(publicUrl('https://www.example.org/page').pathname,'/page')
  const good='1.1.1.1'
  const fake=(...list)=>async()=>list.map(address=>({address}))
  for(const address of ['127.0.0.1','10.2.3.4','192.168.3.4','169.254.169.254','::1','::ffff:127.0.0.2','100.75.6.1','fe80::1','fd00::1','192.0.2.1']){
    await assert.rejects(destination('site',fake(address)))
    await assert.rejects(destination('site',fake(good,address)))
  }
  assert.equal(await destination('site',fake(good)),good)
  assert.throws(()=>asLocal('http://localhost:3001/','http://localhost:3000'))
})

test('Un pilote à la fois, retrait immédiat et conclusion du geste avant reprise',async()=>{
  const controller=new Controller()
  const actor=randomUUID()
  const epoch=await controller.grant(1,actor)
  let finish
  const started=controller.run(actor,{epoch,serial:1},()=>new Promise(resolve=>{finish=resolve}))
  await assert.rejects(controller.run(null,{epoch,serial:2},()=>true))
  const human=controller.grant(epoch,null)
  await assert.rejects(controller.run(actor,{epoch,serial:2},()=>true))
  await assert.rejects(controller.run(null,{epoch:epoch+1,serial:1},()=>true))
  finish('retour tardif')
  await assert.rejects(started)
  const next=await human
  let calls=0
  const click=()=>controller.run(null,{epoch:next,serial:1},()=>++calls)
  await click()
  await assert.rejects(click())
  await assert.rejects(controller.run(actor,{epoch:next,serial:2},()=>++calls))
  assert.equal(calls,1)
})

test('Des erreurs de développement sont expurgées avant affichage et citation',()=>{
  const example='factice'
  for(const detail of ['https://exemple.fr/module?x='+example,'Authorization: Bearer '+example,'test API_KEY='+example,
    'password='+example,'user@'+example+'.fr','https://'+example+'@exemple.fr/']){
    assert.ok(!cleanReport(detail).includes(example))
  }
})

import { SharedPage } from '../main/browser-shared.mjs'
import { BrowserHub } from '../main/browser.mjs'

test('Une reprise pendant la vérification de la page empêche encore le clic',async()=>{
  const actor=randomUUID(),shared=new SharedPage({})
  let clicked=0
  const visit=Promise.withResolvers(),inspection=Promise.withResolvers()
  shared.page={url:()=>'about:blank',evaluate(){visit.resolve();return inspection.promise},mouse:{click(){clicked++}}}
  const {epoch,command}=await shared.change({epoch:1,agent:actor})
  const request=shared.perform(actor,{epoch,command,serial:1,kind:'click',x:10,y:10})
  await visit.promise
  assert.ok(shared.state().moving)
  const back=shared.change({epoch,agent:null})
  inspection.resolve(true)
  await assert.rejects(request)
  assert.equal((await back).agent,false)
  assert.equal(clicked,0)
})

test('Fermer pendant le passage ne redonne la main à personne',async()=>{
  const page=new SharedPage({}),wait=Promise.withResolvers()
  page.page={url:()=>'about:blank'}
  const pending=page.controller.run(null,{epoch:1,serial:1},()=>wait.promise)
  await Promise.resolve()
  const grant=page.change({epoch:1,agent:randomUUID()})
  await page.close()
  wait.resolve()
  await assert.rejects(pending)
  await assert.rejects(grant)
  assert.equal(page.command,null)
  assert.equal(page.controller.closing,true)
  await assert.rejects(page.controller.grant(page.controller.epoch))
})

test('Une interaction figée ferme le navigateur et interdit toute reprise ambiguë',async()=>{
  const shared=new SharedPage({})
  shared.controller.deadline=35
  const clicked=Promise.withResolvers()
  shared.page={url:()=>'about:blank',evaluate:async()=>true,mouse:{click(){clicked.resolve();return new Promise(()=>{})}}}
  const actor=randomUUID()
  const {epoch,command}=await shared.change({epoch:1,agent:actor})
  const request=shared.perform(actor,{epoch,command,serial:1,kind:'click',x:10,y:10})
  await clicked.promise
  const back=shared.change({epoch,agent:null})
  await assert.rejects(request,/figée/)
  await assert.rejects(back)
  assert.equal(shared.closed,true)
  assert.equal(shared.command,null)
})

test('Le poste met fin à la permission si la vue disparaît ou reste sans nouvelles',async t=>{
  const hub=new BrowserHub({id:'chez-moi',roots:()=>[]})
  t.after(()=>hub.close())
  const id=randomUUID(),view=randomUUID(),actor=randomUUID(),shared=new SharedPage({})
  let clicks=0
  shared.page={url:()=>'about:blank',evaluate:async()=>true,mouse:{click(){clicks++}}}
  const s={id,view,owner:'moi',shared,ready:true,pending:0,until:Date.now()+60000}
  hub.sessions.set(id,s)
  const call=(action,params)=>hub.handle({action,_expectedStation:hub.id,view,session:id,...params},'moi')
  const first=await call('control',{epoch:1,agent:actor})
  const revoked=await call('state',{observing:false})
  assert.equal(revoked.agent,false)
  await assert.rejects(hub.pilot(actor,{command:first.command,kind:'click',x:5,y:5,serial:1}))
  const next=await call('control',{epoch:revoked.epoch,agent:actor})
  s.attendedUntil=Date.now()-1
  await assert.rejects(hub.pilot(actor,{command:next.command,kind:'click',x:5,y:5,serial:1}))
  assert.equal((await call('state',{observing:true})).agent,false)
  assert.equal(clicks,0)
})
