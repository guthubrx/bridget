// Écriture sur le poste du fichier et citation sur celui du brouillon.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { dirname,join } from 'node:path'
import { readFileSync,writeFileSync } from 'node:fs'
import { chromium } from 'playwright-core'
import { makeTlsCert,startHttpsFront,pairBrowser } from './portal-fixture.mjs'
import { stations } from './stations.mjs'
import { tool,closeCode,witness,prepareCode,visitCode } from './code-journey.mjs'

const cleanup=[]
const [desk,relay]=await stations({after:fn=>cleanup.push(fn)},['atelier','portable'])
const front=await startHttpsFront(makeTlsCert(relay.dir),()=>relay.station.portal.address().port)
const origin='https://127.0.0.1:'+front.address().port
const base=origin+'/bureau/'
relay.config.portal={port:0,origin,requireSSO:false}
relay.config.initial=desk.id
const guard=await witness()
const errors=[]
let browser,page,step='préparation'
try{
  await desk.open()
  const main=prepareCode(desk.store,desk.dir,guard.url)
  await relay.open()
  const s=relay.store,p=s.project(relay.dir)
  const a=s.agent(p.id,{name:'Portable',kind:'local'})
  const f=s.newThread(a.id,'Fil du portable')
  s.run('UPDATE threads SET id=? WHERE id=?',main.f.id,f.id)
  s.message(main.f.id,'assistant','Réponse du portable')
  browser=await chromium.launch({headless:true,...(process.env.CHROME_BIN?{executablePath:process.env.CHROME_BIN}:{})})
  const paired=await pairBrowser(browser,{station:relay.station,base})
  page=paired.page
  page.setDefaultTimeout(7500)
  page.on('pageerror',e=>errors.push(e.message))
  await page.goto(base+'#fil='+main.f.id)
  await page.waitForSelector('article[data-message]')
  step='lecture et comparaison sur un pair, aperçu isolé'
  await visitCode(page,main,guard)
  step='coupure après écriture, nouvelles frappes avant relecture du reçu'
  await page.click('[data-act=sourcePath]')
  await tool(page,'edit')
  let writes=0,offline=false
  const edit=page.locator('.codeWork textarea')
  const value='const postes = 5\n'
  await edit.fill(value)
  await page.route('**/bureau/api',async route=>{
    const {name}=route.request().postDataJSON()
    if(name==='writeCode'){
      writes++
      if(writes>1)return route.continue()
      const result=await route.fetch()
      assert.equal((await result.json()).ok,true)
      offline=true
      return route.abort()
    }
    if(offline&&['readCode','codeReceipt'].includes(name))return route.abort()
    return route.continue()
  })
  await tool(page,'save')
  await page.waitForSelector('.codeReader [data-id=receipt]')
  assert.equal(readFileSync(main.file,'utf8'),value)
  const newer='const postes = 6\n'
  await edit.fill(newer)
  offline=false
  await tool(page,'receipt')
  await page.waitForSelector('.codeReader [data-id=save]:enabled')
  assert.equal(await edit.inputValue(),newer)
  assert.equal(writes,1)
  await tool(page,'save')
  await page.waitForSelector('.codeList')
  assert.equal(readFileSync(main.file,'utf8'),newer)
  assert.equal(writes,2)
  step='retrouver à distance les deux versions conservées après une interruption'
  const prefix=createHash('sha256').update('["'+main.project.id+'", "bilan.js"]').digest('hex').slice(0,20)
  const copy=join(dirname(main.file),'.bridget-'+prefix+'-'+'e'.repeat(32))
  writeFileSync(copy,'// Version concurrente\nconst postes = 9\n')
  await tool(page,'reload')
  await tool(page,'recovery')
  await page.waitForFunction(()=>document.querySelector('.codeSnapshot')?.innerText.includes('postes = 9'))
  assert.equal(readFileSync(main.file,'utf8'),newer)
  await page.keyboard.press('Escape')
  await closeCode(page)
  step='deux brouillons homonymes, dépôt dans une autre zone, aucun envoi'
  const first=await page.inputValue('#msg')
  s.run("INSERT INTO custody VALUES(?,1,'active','','')",a.id)
  const dest=await relay.call('thread',{id:main.f.id})
  const unrelated=s.agent(p.id,{name:'Maintenance',kind:'local'})
  const spare=s.newThread(unrelated.id,'Travail séparé')
  const params={id:dest.id,target:dest.target,version:dest.version,generation:dest.generation-1,
    choice:dest.choice,text:'Ne doit pas arriver',_expectedStation:relay.id}
  await assert.rejects(relay.call('appendExcerpt',params),/poste responsable/i)
  await assert.rejects(relay.call('appendExcerpt',{...params,thread:spare.id}),/poste responsable/i)
  await assert.rejects(relay.call('appendExcerpt',{...params,generation:dest.generation,target:unrelated.id}),/destinataire/)
  assert.equal(s.getThread(main.f.id).draft.text,'')
  await page.click('[data-act=mosaic]')
  await page.selectOption('[name=position]','right')
  await page.locator('.tileChoices .tileChoice b').filter({hasText:'Portable'}).first().click()
  await page.waitForFunction(()=>document.querySelector('.tile.focused .tileTab.selected')?.innerText.includes('Portable'))
  await page.fill('#msg','Relecture en cours.')
  await page.keyboard.press('Meta+1')
  await page.waitForFunction(text=>document.querySelector('#msg')?.value===text,first)
  await page.click('[data-act=sourcePath]')
  const drag=page.locator('[data-excerpt]')
  await page.locator('[data-num="1"] button').click()
  const target=page.locator('.tileRead').filter({hasText:'Réponse du portable'})
  await target.locator('.tileLine').first().waitFor()
  await drag.dragTo(target)
  await page.waitForFunction(()=>document.querySelector('#toast').innerText.toLowerCase().includes('portable'))
  const draft=s.getThread(main.f.id).draft.text
  assert.match(draft,/^Relecture en cours\.\nPoste atelier · atelier · bilan.js · ligne 1/)
  assert.match(draft,/const postes = 6/)
  assert.equal(await page.inputValue('#msg'),first)
  await drag.dragTo(page.locator('#msg'))
  await page.waitForFunction(()=>document.querySelector('#msg').value.includes('const postes = 6'))
  assert.equal(s.getThread(main.f.id).draft.text,draft)
  assert.equal(s.one('SELECT COUNT(*) AS n FROM messages WHERE thread=?',main.f.id).n,1)
  assert.equal(desk.store.one('SELECT COUNT(*) AS n FROM messages WHERE thread=?',main.f.id).n,1)
  step='transfert de la garde pendant l’édition'
  const editRef={id:main.project.id,path:'bilan.js',thread:main.f.id,_expectedStation:desk.id}
  const view=await desk.call('readCode',editRef)
  assert.equal(view.generation,0)
  assert.ok(view.writable)
  const save={...editRef,request:crypto.randomUUID(),revision:view.revision,text:'refusé',generation:view.generation}
  desk.store.run("INSERT INTO custody VALUES(?,1,'active','','')",main.agent.id)
  await assert.rejects(desk.call('writeCode',save),/poste responsable/)
  desk.store.run("UPDATE custody SET state='frozen' WHERE agent=?",main.agent.id)
  await assert.rejects(desk.call('writeCode',{...save,generation:1}),/lecture seule/)
  assert.equal((await desk.call('readCode',editRef)).writable,false)
  assert.equal(readFileSync(main.file,'utf8'),newer)
  assert.deepEqual(errors,[])
  await paired.context.close()
  console.log('Deux postes, citation locale et distante, conflit, coupure, reprise et isolement du schéma et de la page vérifiés.')
}catch(error){
  console.error(step,errors,await page?.locator('.codeWarn,#toast').allTextContents().catch(()=>[]))
  throw error
}finally{
  guard.close()
  await browser?.close()
  front.closeAllConnections()
  front.close()
  for(const stop of cleanup.reverse())await stop()
}
