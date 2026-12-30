// Parcours du menu du Bureau, sur un poste et des décisions fictifs.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { stations } from './stations.mjs'
import { makeTlsCert, startHttpsFront, pairBrowser } from './portal-fixture.mjs'

const cleanup=[]
const [desk]=await stations({after:fn=>cleanup.push(fn)},['atelier'])
const front=await startHttpsFront(makeTlsCert(desk.dir),()=>desk.station.portal.address().port)
const origin='https://127.0.0.1:'+front.address().port
const base=origin+'/bureau/'
desk.config.portal={port:0,origin,requireSSO:false}
desk.config.initial=desk.id
let browser
try{
  await desk.open()
  const s=desk.store,p=s.project(desk.dir,desk.dir,'Bridget')
  s.editProject(p.id,{settings:{bridget:true}})
  const a=s.agent(p.id,{name:'Nouveau mainteneur',kind:'contact',address:randomUUID()})
  const f=s.newThread(a.id,'Maintenance de Bridget')
  s.message(f.id,'assistant','Le travail de maintenance est prêt.')
  const preview={from:randomUUID(),fromName:'Ancien mainteneur',to:a.address,toName:a.name,generation:0,revision:4,targetRevision:0}
  const prompt=randomUUID()
  let prepares=0,confirmations=0,finished=false
  Object.assign(desk.station.service.commands,{
    directory:async()=>[],catalogue:async()=>({}),advisors:async()=>({}),questions:async()=>[],
    maintainer:async({id})=>{assert.equal(id,a.id);return preview},
    decision:async(q)=>{assert.equal(q.kind,'maintainer');assert.equal(q.agent,a.id);assert.deepEqual(q.shown,preview);prepares++;return {id:prompt}},
    decisionResult:async()=>finished?{exitCode:0}:null,
    confirm:async({id,key})=>{assert.equal(id,prompt);assert.equal(key,'Enter');confirmations++;finished=true}
  })
  browser=await chromium.launch({headless:true,...(process.env.CHROME_BIN?{executablePath:process.env.CHROME_BIN}:{})})
  const {page}=await pairBrowser(browser,{station:desk.station,base})
  page.setDefaultTimeout(7500)
  await page.goto(base+'#fil='+f.id)
  await page.waitForSelector('article[data-message]')
  const row=page.locator(`[data-context="agent:${a.id}"]`).first()
  await row.click({button:'right'})
  const item=page.getByText('Transférer le rôle de mainteneur',{exact:true})
  await item.waitFor()
  if(process.env.DESKTOP_EVIDENCE){mkdirSync(process.env.DESKTOP_EVIDENCE,{recursive:true});await page.screenshot({path:join(process.env.DESKTOP_EVIDENCE,'menu.png')})}
  await item.click()
  const dialog=page.locator('#modal')
  await dialog.getByRole('heading',{name:'Transférer le rôle de mainteneur'}).waitFor()
  assert.match(await dialog.innerText(),/Ancien mainteneur/)
  assert.match(await dialog.innerText(),/Nouveau mainteneur/)
  const confirm=dialog.getByRole('button',{name:'Confirmer',exact:true})
  await confirm.waitFor()
  assert.equal(await confirm.count(),1)
  assert.equal(prepares,1)
  assert.equal(confirmations,0)
  if(process.env.DESKTOP_EVIDENCE){
    await page.screenshot({path:join(process.env.DESKTOP_EVIDENCE,'confirmation.png')})
    // Une copie figée du DOM réel permet l'audit mécanique hors liaison.
    const html=(await page.content()).replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi,'')
      .replace(/<meta[^>]*http-equiv="Content-Security-Policy"[^>]*>/i,'')
      .replace(/(<link[^>]*href=")([^"#:]+)(")/gi,(_,start,path,end)=>start+new URL('../renderer/'+path.replace(/^\/bureau\//,''),import.meta.url).href+end)
      .replace(/(<img[^>]*src=")(?!data:|blob:|https?:|file:)([^"#]+)(")/gi,(_,start,path,end)=>start+new URL('../renderer/'+path.replace(/^\/bureau\//,''),import.meta.url).href+end)
      .replace('</body>', '<script>const d=document.querySelector("#modal");d.removeAttribute("open");d.showModal()</script></body>')
    writeFileSync(join(process.env.DESKTOP_EVIDENCE,'confirmation-dom.html'),html)
  }
  await confirm.click()
  await page.getByText('Rôle de mainteneur transféré.',{exact:true}).waitFor()
  assert.equal(confirmations,1)
  assert.equal(await dialog.count(),0)
  console.log('Menu contextuel, noms des deux agents, une confirmation et reçu vérifiés.')
}finally{
  await browser?.close()
  await new Promise(resolve=>front.close(resolve))
  for(const fn of cleanup.reverse())await fn()
}
