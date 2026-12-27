// Deux postes fictifs, aucun envoi à un agent réel.
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {evidence} from './evidence.mjs'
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
const errors=[]
try{
  await desk.open()
  await relay.open()
  const {store,station}=desk
  const p=store.project(desk.dir)
  store.editProject(p.id,{settings:{bridget:true}})
  const address=randomUUID(),agent=store.agent(p.id,{kind:'contact',name:'Relecture',address})
  const thread=store.newThread(agent.id,'Plan de travail')
  const recipient={address,root:p.root,name:agent.name,state:'connected',host:localHost,projectHost:localHost}
  const bridge=station.service.bridge
  bridge.directory=async()=>[{...recipient}]
  bridge.session=async()=>({address:randomUUID()})
  bridge.cursor=async()=>null
  bridge.call=async(_p,name,args)=>name==='bridget_send'?{status:'stored',id:args.id}:{}
  for(let n=1;n<=40;n++)store.message(thread.id,'assistant','Relecture du chapitre '+n+' terminée.')
  browser=await chromium.launch({headless:true,...(process.env.CHROME_BIN?{executablePath:process.env.CHROME_BIN}:{})})
  const {context,page}=await pairBrowser(browser,{station:relay.station,base})
  page.setDefaultTimeout(15000)
  page.on('pageerror',e=>errors.push(e.message))
  await page.goto(base+'#fil='+thread.id)
  await page.waitForSelector('#msg')
  await page.setViewportSize({width:1240,height:710})
  const feed=page.locator('.feed')
  const measure=()=>feed.evaluate(el=>({top:el.scrollTop,gap:el.scrollHeight-el.clientHeight-el.scrollTop}))
  const results=[]
  for(const gap of [0,380,8]){
    await feed.evaluate((el,g)=>{el.scrollTop=el.scrollHeight-el.clientHeight-g},gap)
    const start=await measure()
    const lines='Vérifie les titres.\nRelis le premier paragraphe.\nGarde les exemples.\nPrécise les dates.\nVérifie les notes.\nMerci.'
    await page.fill('#msg',lines)
    const typed=await measure()
    const count=await page.locator('.mine:not(.isSending)').count()
    await page.click('#send')
    await page.locator('.mine:not(.isSending)').nth(count).waitFor()
    await page.waitForFunction(async()=>!(await import('./ui.mjs')).state.sending)
    results.push({gap,start,typed,sent:await measure()})
  }
  // Un extrait trouvé par recherche reste ouvert, même après l'envoi.
  await page.click('[data-act=findMessages]')
  await page.fill('dialog input[type=search]','chapitre 1 terminée')
  await page.click('.historyHits .hit')
  const recent=page.locator('[data-act=latestMessages]')
  await recent.waitFor()
  const reading=await measure()
  await page.fill('#msg','Conserve le premier chapitre.')
  await page.press('#msg','Enter')
  await page.waitForFunction(async()=>!document.querySelector('#msg').value&&!(await import('./ui.mjs')).state.sending)
  assert.ok(await recent.isVisible())
  assert.equal((await measure()).top,reading.top)
  await recent.click()
  await recent.waitFor({state:'detached'})
  assert.ok((await measure()).gap<=1)
  for(const text of [
    'Vérifie les légendes.',
    'Conserve les titres des chapitres et vérifie que chaque illustration est citée dans le texte.',
    '١٢. راجع عناوين الفصول أيضًا.\nثم راجع الصور.'
  ])
    store.waiting.add({thread:thread.id,target:agent.id,text})
  await page.evaluate(async()=>{await (await import('./ui.mjs')).go('reload')})
  const held=await measure()
  const alignment=()=>page.locator('.heldText p').evaluateAll(nodes=>nodes.map(p=>{
    const row=p.closest('.heldRow'),box=row.getBoundingClientRect()
    const buttons=row.querySelector('.heldActions').getBoundingClientRect()
    const block=p.getBoundingClientRect(),range=document.createRange()
    range.selectNodeContents(p)
    const lines=[...range.getClientRects()].filter(r=>r.width>0)
    const last=lines.at(-1)
    return {dir:getComputedStyle(p).direction,width:block.width,gap:buttons.left-block.right,
      icons:box.right-buttons.right,overflow:row.scrollWidth-row.clientWidth,
      lines:lines.length,left:last.left-block.left,right:block.right-last.right}
  }))
  const desktop=await alignment()
  console.log(desktop,held,results)
  await page.mouse.move(2,2)
  if(process.env.DESKTOP_EVIDENCE)await evidence(page,process.env.DESKTOP_EVIDENCE,'lecture')
  for(const {gap,start,typed,sent} of results){
    assert.ok(start.top>0&&Math.abs(start.gap-gap)<=1)
    for(const pos of [typed,sent])assert.ok(Math.abs(gap?pos.top-start.top:pos.gap)<=1)
  }
  assert.ok(held.gap<=1)
  const [short,fr,ar]=desktop
  assert.ok(short.lines===1&&Math.abs(short.left)<=1&&Math.abs(short.right)<=1)
  assert.ok(fr.dir==='ltr'&&fr.lines>1&&Math.abs(fr.left)<=1&&fr.right>10)
  assert.ok(ar.dir==='rtl'&&ar.lines>1&&Math.abs(ar.right)<=1&&ar.left>10)
  await page.setViewportSize({width:390,height:844})
  if(process.env.DESKTOP_EVIDENCE)await evidence(page,process.env.DESKTOP_EVIDENCE,'etroit')
  for(const rows of [desktop,await alignment()]){
    assert.equal(rows.length,3)
    assert.ok(rows.every(r=>Math.abs(r.icons)<=1&&Math.abs(r.gap-6)<=1&&r.overflow<=1))
  }
  await page.locator('[data-act=heldEdit]').last().click()
  const edit=page.locator('.heldForm textarea')
  const direction=()=>edit.evaluate(el=>[getComputedStyle(el).direction,getComputedStyle(el).textAlign])
  assert.deepEqual(await direction(),['rtl','start'])
  await edit.fill('Relis les titres.')
  assert.deepEqual(await direction(),['ltr','start'])
  await edit.press('Escape')
  await edit.waitFor({state:'detached'})
  assert.deepEqual(errors,[])
  await context.close()
}finally{
  await browser?.close()
  front.closeAllConnections()
  front.close()
  for(const stop of cleanup.reverse())await stop()
}
