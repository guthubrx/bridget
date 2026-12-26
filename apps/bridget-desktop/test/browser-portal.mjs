import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { makeTlsCert,startHttpsFront,pairBrowser } from './portal-fixture.mjs'
import { stations } from './stations.mjs'
import { randomUUID } from 'node:crypto'
import { connectPeers } from '../main/peers.mjs'
import { example,watchPage,button } from './browser-journey.mjs'

const cleanup=[]
const [desk,relay]=await stations({after:fn=>cleanup.push(fn)},['atelier','portable'])
const front=await startHttpsFront(makeTlsCert(relay.dir),()=>relay.station.portal.address().port)
const origin='https://127.0.0.1:'+front.address().port
const base=origin+'/bureau/'
relay.config.portal={port:0,origin,requireSSO:false}
relay.config.initial=desk.id
const errors=[]
let browser,page,sample,peer
relay.network=async args=>{peer=await connectPeers(args);return peer}
try{
  await desk.open()
  sample=await example(desk.store,desk.dir)
  desk.store.editProject(sample.project.id,{settings:{bridget:true}})
  const actor=randomUUID()
  const agent=desk.store.agent(sample.project.id,{kind:'contact',name:'Suivi',address:actor})
  const other=desk.store.newThread(agent.id,'Contre-visite')
  desk.store.message(other.id,'user','Reprends le contrôle de cette vue.')
  desk.store.message(other.id,'assistant','[Application à vérifier](http://localhost:'+sample.app.port+'/)')
  await relay.open()
  browser=await chromium.launch({headless:true,...(process.env.CHROME_BIN?{executablePath:process.env.CHROME_BIN}:{})})
  const paired=await pairBrowser(browser,{station:relay.station,base})
  page=paired.page
  page.setDefaultTimeout(7500)
  page.on('pageerror',e=>errors.push(e.message))
  await page.goto(base+'#fil='+sample.f.id)
  await watchPage(page,sample)
  const draft=desk.store.getThread(sample.f.id).draft
  assert.match(draft.text,/Repère manquant/)
  assert.equal(draft.files.length,1)
  assert.equal(desk.store.one('SELECT COUNT(*) AS n FROM messages WHERE thread=?',sample.f.id).n,2)
  const opened=[]
  page.on('request',req=>{
    if(req.url().endsWith('/api')&&req.method()==='POST'){
      const {name,params}=req.postDataJSON()
      if(name==='browser'&&['control','open'].includes(params.action))opened.push(params.action)
    }
  })
  await page.reload()
  await page.waitForSelector('.appEntry')
  assert.deepEqual(opened,[])
  const second=await paired.context.newPage()
  second.setDefaultTimeout(7500)
  second.on('pageerror',e=>errors.push(e.message))
  await checkControl({page:second,peer,base,sample,desk,actor,other})
  assert.deepEqual(errors,[])
  await paired.context.close()
  console.log('Deux postes via le portail, application, navigation, citation et capture isolées sur le bon fil.')
}catch(error){
  console.error(errors,await page?.locator('.browserNotice,.cropError,#toast').allTextContents().catch(()=>[]))
  throw error
}finally{
  await browser?.close()
  await sample?.app.close()
  front.closeAllConnections()
  front.close()
  for(const stop of cleanup.reverse())await stop()
}

async function checkControl({page,peer,base,sample,desk,actor,other}){
  await page.goto(base+'#fil='+other.id+'&poste='+desk.id)
  await page.getByText('Application à vérifier',{exact:true}).waitFor()
  await page.locator('article [data-act="showBrowser"]').first().click()
  const press=id=>button(page,id).click()
  await page.waitForSelector('.appEntry')
  await press('shared')
  await page.locator('.appEntry').filter({hasText:':'+sample.app.port}).first().click()
  await page.waitForSelector('.browserScreen[src]',{timeout:20500})
  const hand=async()=>{
    await press('hand')
    await page.click('[data-yes]')
    await page.waitForFunction(()=>document.querySelector('[data-browse="hand"]').textContent.includes('Reprendre'))
  }
  await hand()
  const request=async n=>{
    await page.waitForFunction(n=>document.querySelector('#msg').value.split('bridget_navigateur ').length===n+1,n)
    const text=await page.inputValue('#msg')
    return JSON.parse(text.split('bridget_navigateur ').at(-1).match(/^\{[^}]+\}/)[0])
  }
  const first=await request(1)
  assert.equal(first.post,desk.id)
  const pilot=(command,fields={},uid=actor)=>peer.pilot(desk.id,{to:desk.id,actor:uid,command,kind:'read',...fields})
  await assert.rejects(pilot(first.command,{},randomUUID()))
  const read=await pilot(first.command)
  const {x,y}=read.controls.find(c=>c.name==='Vérifier')
  const click={kind:'click',x,y,serial:read.next}
  assert.equal((await pilot(first.command,click)).done,true)
  await assert.rejects(pilot(first.command,click))
  const state=await pilot(first.command)
  assert.ok(state.controls.some(c=>c.name==='Confirmé 1'))
  let outage=false
  const interrupt=async route=>{
    const {name,params}=route.request().postDataJSON()
    if(name!=='browser'||params.action!=='state'||outage)return route.continue()
    outage=true
    await route.abort('failed')
  }
  await page.route('**/bureau/api',interrupt)
  await page.waitForFunction(()=>document.querySelector('.browserNotice')?.textContent.includes('non confirmée'))
  assert.ok(outage)
  assert.equal(await button(page,'hand').isDisabled(),false)
  await press('hand')
  await page.unroute('**/bureau/api',interrupt)
  await page.waitForFunction(()=>document.querySelector('.browserNotice')?.textContent.includes('repris'))
  assert.equal(await page.locator('.browserScreen').getAttribute('tabindex'),'0')
  await assert.rejects(pilot(first.command))
  let received=0
  await page.route('**/bureau/api',async route=>{
    const {name,params}=route.request().postDataJSON()
    if(name!=='browser'||params.action!=='step'||params.kind!=='click')return route.continue()
    received++
    const reply=await route.fetch()
    assert.ok(reply.ok())
    return route.abort('failed')
  })
  const box=await page.locator('.browserScreen').boundingBox()
  const [width,height]=await page.locator('.browserScreen').evaluate(img=>[img.naturalWidth,img.naturalHeight])
  await page.mouse.click(box.x+box.width*x/width,box.y+box.height*y/height)
  await page.waitForFunction(()=>document.querySelector('.browserNotice')?.textContent.includes('non confirmée'))
  await hand()
  const second=await request(2)
  assert.notEqual(first.command,second.command)
  await assert.rejects(pilot(first.command))
  assert.equal(received,1)
  const after=await pilot(second.command)
  assert.ok(after.controls.some(c=>c.name==='Confirmé 2'))
  await press('crop')
  await page.waitForSelector('.cropWindow')
  await page.click('.browserCrop [data-attach]')
  const picture=await request(3)
  assert.equal(picture.kind,'capture')
  await assert.rejects(pilot(picture.command,{kind:'capture'},randomUUID()))
  assert.match((await pilot(picture.command,{kind:'capture'})).jpeg,/^\/9j\//)
  await press('home')
  await page.waitForSelector('.appEntry')
  await assert.rejects(pilot(second.command))
  await page.setViewportSize({width:390,height:844})
  // Le poste accorde la main, mais la tuile est fermée avant le retour.
  await page.locator('.appEntry').filter({hasText:':'+sample.app.port}).first().click()
  await page.waitForSelector('.browserScreen[src]',{timeout:20500})
  const receivedGrant=Promise.withResolvers(),release=Promise.withResolvers()
  await page.route('**/bureau/api',async route=>{
    const {name,params}=route.request().postDataJSON()
    if(name!=='browser'||params.action!=='control'||!params.agent)return route.fallback()
    const reply=await route.fetch()
    receivedGrant.resolve(await reply.json())
    await release.promise
    return route.fulfill({response:reply})
  })
  await press('hand')
  await page.click('[data-yes]')
  const grant=await Promise.race([receivedGrant.promise,new Promise((_,reject)=>{
    setTimeout(()=>reject(Error('Accord non reçu.')),6000).unref()
  })])
  const command=(grant.result||grant.value||grant).command
  assert.ok(command)
  await press('home')
  await page.waitForSelector('.appEntry')
  release.resolve()
  await assert.rejects(pilot(command))
  assert.equal((await page.inputValue('#msg')).split('bridget_navigateur ').length,4)
  assert.equal(desk.store.one('SELECT COUNT(*) AS n FROM messages WHERE thread=?',other.id).n,2)
  assert.doesNotMatch(desk.store.getThread(sample.f.id).draft.text,/bridget_navigateur/)
  console.log('Main et capture réservées au contact. Reprise malgré une coupure, clic confirmé côté poste, accusé perdu, un seul effet, tuile fermée pendant un passage, aucun envoi.')
}
