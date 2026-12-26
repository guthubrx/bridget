import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { witness } from './browser-application.mjs'

export async function example(s,dir){
  const root=join(dir,'atelier')
  mkdirSync(root)
  const app=await witness(root)
  const project=s.project(root)
  const agent=s.agent(project.id,{kind:'local',name:'Livraisons'})
  const f=s.newThread(agent.id,'Vérifier le suivi')
  s.message(f.id,'user','Peux-tu ouvrir le tableau des livraisons et vérifier son actualisation ?')
  s.message(f.id,'assistant','Le tableau est prêt sur [le serveur du projet](http://localhost:'+app.port+'/). La page doit afficher les derniers changements sans rechargement.')
  s.setPref('launch',{time:Date.now()})
  s.setPref('view',{thread:f.id,project:project.id})
  return {app,project,f,agent}
}
export const button=(page,name)=>page.locator('.appBrowser [data-browse="'+name+'"]')
export async function watchPage(page,sample,shot=async()=>{}){
  const {app}=sample
  const press=id=>button(page,id).click()
  const select=()=>page.locator('.appEntry').filter({hasText:':'+app.port}).first().click()
  await page.waitForSelector('article[data-message]')
  await page.locator('article [data-act="showBrowser"]').first().click()
  await page.waitForSelector('.appEntry')
  await shot('choix')
  const start=performance.now()
  await select()
  const direct=page.frameLocator('.browserViewport iframe')
  await direct.getByText('12 livraisons en cours').waitFor({timeout:15500})
  await direct.getByText('Données à jour').waitFor()
  const load=Math.round(performance.now()-start)
  const frame=page.frames().find(f=>f.url().includes('vendor/direct.html'))
  assert.ok(frame)
  assert.deepEqual(await frame.evaluate(()=>{
    const result=[]
    for(const test of [()=>document.cookie,()=>parent.document.title,()=>localStorage.length,()=>window.desktop,()=>window.require,()=>window.process,()=>window.RTCPeerConnection,()=>window.WebTransport]){
      try{result.push(!!test())}catch{result.push(false)}
    }
    return result
  }),Array(8).fill(false))
  await frame.waitForFunction(()=>window.timings?.length>=90)
  const stats=await frame.evaluate(()=>{
    const times=window.timings.slice(0,90)
    const gaps=times.slice(1).map((t,i)=>t-times[i]).sort((a,b)=>a-b)
    const median=gaps[Math.floor(gaps.length/2)]
    const lost=gaps.reduce((sum,gap)=>sum+Math.max(0,Math.round(gap/median)-1),0)
    return {n:times.length,fps:Math.round((times.length-1)*1000/(times.at(-1)-times[0])),lost,p95:Math.round(gaps[Math.floor(gaps.length*.95)]*10)/10}
  })
  console.log('Chargement et WebSocket en '+load+' ms. Animation locale sur '+stats.n+' images, '+stats.fps+
    ' images par seconde, intervalle au 95e centile '+stats.p95+' ms, retards équivalant à '+stats.lost+' images.')
  assert.ok(stats.fps>30)
  await shot('direct')
  await direct.getByText('Vérifier').click()
  await direct.getByText('Confirmé 1').waitFor()
  await page.waitForFunction(()=>document.querySelector('.appIssues')?.textContent.includes('Repère manquant'))
  assert.doesNotMatch(await page.innerText('.appIssues'),/factice/)
  await page.click('.appIssues summary')
  await shot('erreur')
  await page.locator('.issueEntry').filter({hasText:'Repère manquant'}).first().click()
  await page.waitForFunction(()=>document.querySelector('#msg').value.includes('Repère manquant'))
  assert.doesNotMatch(await page.inputValue('#msg'),/factice/)
  await press('crop')
  await page.waitForSelector('.cropWindow canvas')
  const box=await page.locator('.cropWindow canvas').boundingBox()
  await page.mouse.move(box.x+box.width*.035,box.y+box.height*.135)
  await page.mouse.down()
  await page.mouse.move(box.x+box.width*.965,box.y+box.height*.59,{steps:10})
  await page.mouse.up()
  assert.doesNotMatch(await page.innerText('.cropSize'),/^0 /)
  await shot('capture')
  await page.click('.browserCrop [data-attach]')
  await page.waitForSelector('.composerThumb[data-img-name="capture.png"]')
  await press('home')
  await press('shared')
  await select()
  await page.waitForSelector('.browserScreen[src]',{timeout:20500})
  await page.waitForFunction(()=>document.querySelector('.browserScreen')?.naturalWidth>=320)
  const metrics=await page.locator('.browserScreen').evaluate(img=>[img.naturalWidth,img.clientWidth,img.parentElement.clientWidth])
  assert.equal(metrics[0],Math.min(metrics[2],1280))
  assert.ok(metrics[1]>=metrics[0]*.85)
  await shot('partage')
  await press('type')
  await page.locator('.screenInput input').fill('Rechercher')
  await page.click('.screenInput button[type=submit]')
  assert.equal(await page.inputValue('.screenInput input'),'')
  await press('crop')
  await page.waitForSelector('.cropWindow')
  await page.keyboard.press('Escape')
  await press('home')
  assert.deepEqual(app.never,[])
}
