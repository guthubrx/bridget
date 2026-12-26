// Recette du paquet en mode service avec une seconde machine de test.
import { evidence } from './evidence.mjs'
import { strict as assert } from 'node:assert'
import { join } from 'node:path'
import { mkdirSync,writeFileSync,rmSync } from 'node:fs'
import { windowTest,profile,dir } from './window.mjs'
import { stations } from './stations.mjs'
import { attachSample,visibleHistory,visibleUpdate,visibleSearch } from './archive-sample.mjs'
import { configuration } from '../main/connection.mjs'

const output=process.env.DESKTOP_EVIDENCE
if(output)mkdirSync(output,{recursive:true})
const cleanup=[]
const [a,b]=await stations({after:fn=>cleanup.push(fn)},['atelier','maison'],{atelier:profile})
a.config.label=b.config.peers[0].label='Mac du bureau'
b.config.label=a.config.peers[0].label='Portable'
b.config.portal={origin:'https://test.invalid',port:0,requireSSO:true}
a.config.peers[0].origin=b.config.portal.origin
writeFileSync(configuration(profile),JSON.stringify(a.config),{mode:0o600})
let window
const capture=async (name)=>{
  const {page}=window
  if(output)await evidence(page,output,name)
  const size=await page.evaluate(()=>{
    const shell=document.querySelector('#appShell').getBoundingClientRect()
    return [innerWidth-shell.width,innerHeight-shell.height]
  })
  assert.deepEqual(size,[0,0])
}
async function close(){
  const {app,errors}=window
  await app.close()
  window=null
  assert.deepEqual(errors,[])
}

try{
  await a.open()
  await b.open()
  const src=join(dir,'Twinz'),dest=join(b.dir,'Twinz')
  mkdirSync(src)
  mkdirSync(dest)
  const p=a.store.project(src)
  b.store.project(dest)
  const g=a.store.group(p.id,{name:'Direction 3D'})
  const pilot=a.store.agent(p.id,{name:'Pilote 3D',kind:'local',groupId:g.id,mandate:'Coordonner les contrôles du quartier.',pilot:true})
  const thread=a.store.newThread(pilot.id,'Passage des Ormes')
  a.store.message(thread.id,'user','La pente a-t-elle été vérifiée des deux côtés ?')
  a.store.message(thread.id,'assistant','La pente est conforme côté ouest. Il manque le relevé côté est pour conclure.')
  a.store.setPref('view',{thread:thread.id,project:p.id})
  window=await windowTest()
  const {page}=window
  const shot=async n=>capture('poste-'+n)
  const selector='[data-act="agent"][data-id="'+pilot.id+'"]'
  const context=async()=>{
    await page.click(selector,{button:'right'})
    await page.click('#popup [data-act="transfer"]')
  }
  await page.fill('#msg','Reprends avec la mesure côté est.')
  await context()
  await page.selectOption('#modal [name=station]',b.id)
  await page.waitForSelector('#prepareMove')
  const pathShown=async()=>{
    assert.equal(await page.locator('#destinationRoot').innerText(),dest)
    assert.ok(await page.locator('#destinationRoot').evaluate(el=>el.scrollWidth===el.clientWidth))
  }
  await pathShown()
  await shot('01-avant')
  await page.click('#prepareMove')
  await page.waitForSelector('#commitMove')
  await pathShown()
  await shot('02-prete')
  await page.click('#cancelMove')
  await page.getByText('Transfert annulé').waitFor()
  await page.keyboard.press('Escape')
  await page.waitForFunction(()=>!document.querySelector('#msg').readOnly)
  await context()
  await page.selectOption('#modal [name=station]',b.id)
  await page.click('#prepareMove')
  await page.click('#commitMove')
  await page.waitForSelector('#modal [data-act=follow]')
  await pathShown()
  await shot('03-confirmation')
  await page.click('#modal [data-act=follow]')
  await page.getByText('Portable',{exact:true}).first().waitFor()
  await page.waitForSelector('#msg')
  assert.ok(await page.evaluate(async()=>{
    const {client,current}=await import('./client.mjs')
    return !current.local&&['listen','ready','closeReady','version','copy','pageBounds'].every(k=>client[k]===window.desktop[k])
  }))
  assert.equal(await page.inputValue('#msg'),'Reprends avec la mesure côté est.')
  await page.fill('#msg','Brouillon repris sur le portable.')
  await context()
  await page.selectOption('#modal [name=station]',a.id)
  await page.click('#prepareMove')
  await page.click('#commitMove')
  await page.click('#modal [data-act=follow]')
  await page.getByText('Mac du bureau',{exact:true}).first().waitFor()
  await page.waitForSelector('#msg')
  assert.equal(await page.inputValue('#msg'),'Brouillon repris sur le portable.')
  await page.fill('#msg','Message après retour du poste.')
  await page.click('#btnSettings')
  await page.locator('.sk-nav').getByText('Appareils',{exact:true}).click()
  await page.waitForSelector('[data-code]')
  await shot('04-appareils')
  await page.click('[data-code]')
  await page.waitForSelector('.pairCode strong')
  await page.keyboard.press('Escape')
  await close()
  assert.equal(a.store.getThread(thread.id).draft.text,'Message après retour du poste.')
  assert.equal(a.store.one('select count(*) n from messages').n,2)
  assert.equal(a.store.one('select count(*) n from jobs').n,0)
  assert.equal((await a.call('health')).busy,false)
  window=await windowTest()
  await window.page.waitForSelector('#msg')
  assert.equal(await window.page.inputValue('#msg'),'Message après retour du poste.')
  const source=attachSample(a)
  try{
    const ui=window.page
    await ui.click('#btnSettings')
    await ui.locator('.sk-nav').getByText('Synchronisation',{exact:true}).click()
    await ui.waitForSelector('[data-sync="start"]')
    await shot('05-suivi-desactive')
    await ui.click('[data-sync="start"]')
    const updated=ui.getByText('2 fils dans 2 projets',{exact:true})
    await updated.waitFor()
    await shot('06-suivi-actif')
    await ui.setViewportSize({width:1660,height:960})
    await shot('07-suivi-grand')
    await ui.click('[data-sync="pause"]')
    await ui.getByText('En pause',{exact:true}).waitFor()
    source.turn('a',3,[{...source.user,text:'Question posée pendant la pause.'}])
    assert.equal(a.store.one("SELECT count(*) AS n FROM messages WHERE body='Question posée pendant la pause.'").n,0)
    await ui.click('[data-sync="start"]')
    await ui.waitForSelector('[data-sync="refresh"]')
    await ui.click('[data-sync="refresh"]')
    await updated.waitFor()
    await ui.keyboard.press('Escape')
    assert.equal(await ui.inputValue('#msg'),'Message après retour du poste.')
    assert.equal(a.store.one('select count(*) n from jobs').n,0)
    assert.equal(a.store.one("SELECT count(*) AS n FROM messages WHERE body='Question posée pendant la pause.'").n,1)
    await visibleUpdate(ui,a,source)
    await visibleHistory(ui,a,source,()=>shot('08-historique'))
    await visibleSearch(ui,a,result=>shot(result?'10-resultat':'09-recherche'))
  }finally{await a.call('syncControl',{action:'pause'});source.db.close()}
  await close()
  console.log('Fenêtre, service, préparation, annulation, aller-retour, brouillon et association vérifiés sans envoi.')
}catch(error){
  if(window){
    console.error(await window.page.locator('.problem,#toast,.lockedScreen').allTextContents().catch(()=>[]))
    if(output)await window.page.screenshot({path:join(output,'erreur.png')}).catch(()=>{})
  }
  throw error
}finally{
  if(window)await window.app.close()
  for(const end of cleanup)await end()
  rmSync(dir,{recursive:true,force:true})
}
