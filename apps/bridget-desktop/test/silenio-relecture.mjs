// Test du portail avec deux postes simulés. Aucun compte réel.
import {createMockSilenio} from './silenio-fixture.mjs'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {chromium} from 'playwright-core'
import {makeTlsCert,startHttpsFront,pairBrowser} from './portal-fixture.mjs'
import {stations} from './stations.mjs'
import {localHost} from '../main/bridge.mjs'

const cleanup=[]
const [desk,relay]=await stations({after:fn=>cleanup.push(fn)},['atelier','portable'])
const front=await startHttpsFront(makeTlsCert(relay.dir),()=>relay.station.portal.address().port)
const origin='https://127.0.0.1:'+front.address().port,base=origin+'/bureau/'
relay.config.portal={port:0,origin,requireSSO:false}
relay.config.initial=desk.id
let browser
const errors=[],received=[]
try{
  const mock=createMockSilenio()
  await mock.start()
  cleanup.push(()=>mock.stop())
  process.env.SILENIO_SOCKET=mock.socketPath
  await desk.open()
  await relay.open()
  const {store,station}=desk
  const p=store.project(desk.dir,desk.dir,'Documents')
  store.editProject(p.id,{settings:{bridget:true}})
  const address=randomUUID(),agent=store.agent(p.id,{kind:'contact',name:'Comptes rendus',address})
  const thread=store.newThread(agent.id,'Comptes rendus')
  store.message(thread.id,'user','Regroupons ici les comptes rendus des réunions.')
  store.setSilenioScope('project:'+p.id,{enabled:true});store.setSilenioScope('thread:'+thread.id,{enabled:false})
  await station.service.actions.silenio.setKey(mock.apiKey)
  const recipient={address,root:p.root,name:agent.name,state:'connected',host:localHost,projectHost:localHost}
  const bridge=station.service.bridge
  bridge.directory=async()=>[{...recipient}]
  bridge.session=async()=>({address:randomUUID()})
  bridge.cursor=async()=>null
  bridge.call=async(_p,name)=>{
    if(name!=='bridget_send')return {}
    received.push(name);throw Error("Envoi interdit")
  }

  const calls=[]
  station.service.actions.protectedReply=async (input,signal,check,model)=>{
    check()
    calls.push([input,model])
    return 'Compte rendu pour [PERSONNE_1] chez [ORGANISATION_1].'
  }
  browser=await chromium.launch({headless:true})
  const {page}=await pairBrowser(browser,{station:relay.station,base})
  page.setDefaultTimeout(4500)
  page.on('pageerror',e=>errors.push(e.message))
  await page.goto(base+'#fil='+thread.id)
  await page.waitForSelector('#msg')
  await page.evaluate(()=>document.fonts.ready)

  await page.locator('#msg').fill('Prépare un compte rendu pour Jean Dupont chez Acme Corp.')
  await page.locator('.silenioPill').first().waitFor()
  await page.locator('#msg').blur()
  const settings=async()=>{
    await page.locator('.silenioPill').first().click()
    await page.locator('#popup [data-act="settings"]').click()
    await page.waitForSelector('[data-silenio-global-form]')
    await page.evaluate(()=>document.fonts.ready)
  }
  await settings()
  const choice=page.locator('select[name="silenioReview"]')
  assert.equal(await choice.inputValue(),'')
  await choice.selectOption('haiku')
  await page.keyboard.press('Escape')
  await page.reload()
  await page.waitForSelector('#msg')

  // Même sans relecture, une erreur doit laisser le brouillon intact.
  mock.state.failMaskWith={status:503,code:'occupe'}
  await page.locator('#send').click()
  await page.getByText(/Silenio est momentanément occupé/).first().waitFor()
  assert.equal(calls.length,0)
  assert.equal(await page.locator('#msg').inputValue(),'Prépare un compte rendu pour Jean Dupont chez Acme Corp.')
  mock.state.failMaskWith=null

  await page.locator('#send').click()
  await page.getByText('Compte rendu pour Jean Dupont chez Acme Corp.',{exact:true}).first().waitFor()
  assert.equal(await page.locator('#approveProtected').count(),0)
  assert.deepEqual(calls,[['Prépare un compte rendu pour [PERSONNE_1] chez [ORGANISATION_1].','haiku']])
  await settings()
  assert.equal(await choice.inputValue(),'haiku')
  await choice.selectOption('')
  await page.keyboard.press('Escape')
  await page.locator('#msg').fill('Prépare un compte rendu pour Jean Dupont chez Acme Corp.')
  await page.locator('#send').click()
  await page.locator('#approveProtected').waitFor()
  assert.equal(calls.length,1)
  assert.deepEqual(received,[])
  assert.deepEqual(errors,[])
}finally{
  await browser?.close()
  front.closeAllConnections()
  front.close()
  for(const stop of cleanup.reverse())await stop()
}
