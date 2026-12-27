// Portail et poste privés de l'essai, avec un navigateur vierge et une clé fictive.
import assert from 'node:assert/strict'
import { chromium, firefox } from 'playwright-core'
import { stations } from './stations.mjs'
import { makeTlsCert, startHttpsFront, pairBrowser } from './portal-fixture.mjs'
import { createMockSilenio } from './silenio-fixture.mjs'
import { join } from 'node:path'
const cleanup=[]
const [desk,relay]=await stations({after:fn=>cleanup.push(fn)},['atelier','portail'])
const mock=createMockSilenio()
const front=await startHttpsFront(makeTlsCert(relay.dir),()=>relay.station.portal.address().port)
const origin='https://127.0.0.1:'+front.address().port
relay.config.portal={port:0,origin,requireSSO:true}
relay.config.tools=true
relay.config.initial=desk.id
desk.config.peers[0].control=false
desk.env={...process.env,SILENIO_SOCKET:mock.socketPath}
relay.env={...process.env,SILENIO_SOCKET:join(relay.dir,'absent.sock')}
let browser
try{
  await mock.start()
  await desk.open()
  await relay.open()
  const project=desk.store.project(desk.dir)
  const agent=desk.store.agent(project.id,{name:'Atelier',kind:'local'})
  desk.store.newThread(agent.id,'Accueil')
  await desk.call('silenioStatus',{force:true})
  const engine=process.env.FIREFOX_BIN?firefox:chromium
  browser=await engine.launch({headless:true,executablePath:process.env.FIREFOX_BIN||process.env.CHROME_BIN||undefined})
  const {page}=await pairBrowser(browser,{station:relay.station,base:origin+'/bureau/',principal:'essai'})
  const errors=[]
  page.setDefaultTimeout(5000)
  page.on('pageerror',e=>errors.push(e.message))
  const show=async()=>{
    await page.waitForSelector('[data-act="settings"]',{state:'attached'})
    await page.evaluate(async()=>(await import('./ui.mjs')).go('settings','silenio'))
    await page.waitForSelector('[data-silenio-refresh]')
  }
  const shot=async name=>{
    if(!process.env.CONTROL_SHOTS)return
    await page.locator('#toast').waitFor({state:'hidden'})
    await page.mouse.move(1,1)
    await page.evaluate(()=>document.fonts.ready)
    await page.screenshot({path:join(process.env.CONTROL_SHOTS,name+'.png')})
  }
  await show()
  await page.getByText('Pour gérer la clé ici',{exact:false}).waitFor()
  assert.equal(await page.locator('input[name=apiKey]').count(),0)
  await shot('refus')
  const rows=(await desk.call('devices')).devices.filter(d=>d.station===relay.id)
  assert.equal(rows.length,1)
  assert.equal(rows[0].control,false)
  const grant={station:relay.id,id:rows[0].id}
  await desk.call('browserControl',{...grant,enabled:true})
  await page.click('[data-silenio-refresh]')
  await page.locator('input[name=apiKey]').waitFor()
  await shot('autorise')
  await page.fill('input[name=apiKey]',mock.apiKey)
  await page.click('[data-silenio-key-form] button[type=submit]')
  await page.waitForSelector('[data-silenio-key-clear]')
  assert.equal((await desk.call('silenioStatus')).authorized,true)
  await shot('valide')
  await page.click('[data-silenio-key-clear]')
  await page.locator('input[name=apiKey]').waitFor()
  assert.equal((await desk.call('silenioStatus')).configured,false)
  await desk.call('browserControl',{...grant,enabled:false})
  await page.click('[data-silenio-refresh]')
  await page.getByText('Pour gérer la clé ici',{exact:false}).waitFor()
  assert.deepEqual(errors,[])
  console.log('Accès limité, autorisation, saisie, retrait et révocation vérifiés.')
}finally{
  await browser?.close()
  front.close()
  front.closeAllConnections()
  for(const close of cleanup.reverse())await close()
  await mock.stop()
}
