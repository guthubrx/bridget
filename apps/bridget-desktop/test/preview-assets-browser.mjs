// Vérification navigateur réel : chargement des images liées d'une page HTML
// depuis un autre poste via le portail HTTPS, en mode actif, passif et zoom.
import assert from 'node:assert/strict'
import {mkdirSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {chromium} from 'playwright-core'
import {makeTlsCert,startHttpsFront,pairBrowser} from './portal-fixture.mjs'
import {stations} from './stations.mjs'

const PNG_1X1=Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
)

const cleanup=[]
const [desk,relay]=await stations({after:fn=>cleanup.push(fn)},['atelier','portail'])
const front=await startHttpsFront(makeTlsCert(relay.dir),()=>relay.station.portal.address().port)
const origin='https://127.0.0.1:'+front.address().port
const base=origin+'/bureau/'
relay.config.portal={port:0,origin,requireSSO:false}
relay.config.initial=desk.id

let browser
const errors=[]
try{
  await desk.open()
  writeFileSync(join(desk.dir,'published-reports.json'),JSON.stringify({linkedFiles:true}))
  const reportDir=join(desk.dir,'rapports-test')
  mkdirSync(join(reportDir,'macbook','pas','aqjs4'),{recursive:true})
  writeFileSync(join(reportDir,'macbook','pas','aqjs4','fixe1.png'),PNG_1X1)
  writeFileSync(join(reportDir,'macbook','pas','aqjs4','fixe2.png'),PNG_1X1)
  const htmlPath=join(reportDir,'Dimensions-paves.html')
  writeFileSync(htmlPath,`<!doctype html><html lang="fr"><head><meta charset="utf-8"><title>Pavés</title></head>
<body>
  <figure><a href="macbook/pas/aqjs4/fixe1.png" target="_blank"><img id="img1" src="macbook/pas/aqjs4/fixe1.png" loading="eager" alt="Avant"></a></figure>
  <figure><img id="img2" src="macbook/pas/aqjs4/fixe2.png" loading="lazy" alt="Après"></figure>
</body></html>`)

  const p=desk.store.project(desk.dir)
  const a=desk.store.agent(p.id,{name:'Jack',kind:'local'})
  const f=desk.store.newThread(a.id,'Test images HTML')
  desk.store.message(f.id,'assistant',`Voir le rapport : \`${htmlPath}\``)

  await relay.open()
  browser=await chromium.launch({headless:true,...(process.env.CHROME_BIN?{executablePath:process.env.CHROME_BIN}:{})})
  const {page}=await pairBrowser(browser,{station:relay.station,base})
  page.setDefaultTimeout(10000)
  page.on('pageerror',e=>errors.push(e.message))

  await page.goto(base+'#fil='+f.id)
  await page.waitForSelector('[data-act=sourcePath]')
  await page.click('[data-act=sourcePath]')

  // L'aperçu HTML doit s'ouvrir en mode actif (sandbox allow-scripts) et charger les 2 images en blob:
  const frameEl=page.locator('.codeReader iframe')
  await frameEl.waitFor({state:'visible'})
  const frame=page.frameLocator('.codeReader iframe')
  await frame.locator('#img1').waitFor({state:'visible'})
  await page.waitForFunction(()=>{
    const iframe=document.querySelector('.codeReader iframe')
    return iframe&&iframe.getAttribute('sandbox')==='allow-scripts'
  })
  // Vérifier que les images sont bien chargées (naturalWidth > 0, src blob:) dans l'iframe sandboxée
  const img1=frame.locator('#img1')
  const img2=frame.locator('#img2')
  await assert.doesNotReject(async()=>{
    await page.waitForTimeout(200)
    const state=await img1.evaluate(async el=>{
      const deadline=Date.now()+6000
      while(Date.now()<deadline){
        if(el.complete&&el.naturalWidth>0&&el.src.startsWith('blob:'))return {ok:true,src:el.src,w:el.naturalWidth}
        await new Promise(r=>setTimeout(r,50))
      }
      return {ok:false,src:el.src,w:el.naturalWidth,complete:el.complete}
    })
    assert.equal(state.ok,true,'img1 doit charger en blob: ('+JSON.stringify(state)+')')
    const state2=await img2.evaluate(async el=>{
      el.scrollIntoView()
      const deadline=Date.now()+6000
      while(Date.now()<deadline){
        if(el.complete&&el.naturalWidth>0&&el.src.startsWith('blob:'))return {ok:true,src:el.src,w:el.naturalWidth}
        await new Promise(r=>setTimeout(r,50))
      }
      return {ok:false,src:el.src,w:el.naturalWidth,complete:el.complete}
    })
    assert.equal(state2.ok,true,'img2 lazy doit charger en blob: ('+JSON.stringify(state2)+')')
  })

  // Cliquer sur <a href="...fixe1.png"> ouvre la vue agrandie dans le cadre
  await img1.click()
  await frame.locator('[role=dialog] img').waitFor({state:'visible'})
  await frame.locator('[role=dialog]').click()
  await frame.locator('[role=dialog]').waitFor({state:'detached'})

  // Basculer en mode passif (« Arrêter ») : l'image reste visible en mode protégé sans script
  await page.click('.codeReader [data-id=source]')
  await page.waitForFunction(()=>{
    const iframe=document.querySelector('.codeReader iframe')
    return iframe&&iframe.getAttribute('sandbox')===''&&iframe.srcdoc.includes('data:image/png;base64,')
  })

  assert.deepEqual(errors,[])
  console.log('preview-assets-browser: OK (active blob:, lazy, lightbox, passive data:, cross-station HTTPS portal)')
}finally{
  await browser?.close().catch(()=>{})
  await new Promise(r=>front.close(r))
  while(cleanup.length)await cleanup.pop()()
}
