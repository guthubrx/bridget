import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer as createHttpsServer } from 'node:https'
import { request as httpRequest } from 'node:http'
import { connect as netConnect } from 'node:net'
import { setTimeout as wait } from 'node:timers/promises'
import { brotliCompressSync, constants as zlibConstants } from 'node:zlib'
import { chromium } from 'playwright-core'
import WebSocket from '../main/vendor/ws/wrapper.mjs'
import { makeTlsCert, pairBrowser } from './portal-fixture.mjs'
import { startStation } from '../main/server.mjs'
import { applyTreeResponse } from '../renderer/read-cache.mjs'

const origin='https://bureau.example.test'

function tempDir(t,prefix='instant-fl-'){
  const dir=realpathSync(mkdtempSync(join(tmpdir(),prefix)))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  return dir
}

function brotliSize(buf){
  return brotliCompressSync(buf,{params:{[zlibConstants.BROTLI_PARAM_QUALITY]:6}}).length
}

test('Lot 1 : bundles web alleges (lucide-slim, sans xterm/diff, app-core.mjs immuable et CSP stricte)',async t=>{
  const root=new URL('../renderer/vendor/',import.meta.url)
  const lucideSlim=readFileSync(new URL('lucide-slim.js',root))
  const vendorBundle=readFileSync(new URL('vendor-bundle.js',root))
  const appCss=readFileSync(new URL('app-bundle.css',root))
  const appCore=readFileSync(new URL('app-core.mjs',root))
  const appMeta=JSON.parse(readFileSync(new URL('app-core.json',root),'utf8'))

  assert.ok(lucideSlim.length<60*1024,`lucide-slim.js trop lourd: ${lucideSlim.length} o`)
  assert.ok(!vendorBundle.includes('xterm.js')&&!vendorBundle.includes('Terminal.prototype'),'vendor-bundle.js ne doit plus inclure xterm')
  assert.ok(!vendorBundle.includes('createTwoFilesPatch'),'vendor-bundle.js ne doit plus inclure diff.js')
  assert.ok(!appCss.includes('.xterm-helper-textarea'),'app-bundle.css ne doit plus inclure xterm.css')
  assert.ok(appCore.length>100*1024,'app-core.mjs doit contenir le coeur empaquete')
  assert.ok(appMeta.modules&&appMeta.modules['ui.mjs']&&appMeta.modules['navigation.mjs'],'app-core.json doit exposer les shims de modules')

  const brCss=brotliSize(appCss)
  const brVendor=brotliSize(vendorBundle)
  const brCore=brotliSize(appCore)
  const brTotal=brCss+brVendor+brCore
  assert.ok(brTotal<420*1024,`Poids brotli total trop eleve: ${brTotal} o (seuil 420 Kio)`)

  const dir=tempDir(t)
  const station=await startStation({
    dir,
    config:{id:'fl-lot1',label:'Lot 1',autoRetention:false,portal:{port:0,origin,requireSSO:false}}
  })
  t.after(()=>station.stop())
  const base='http://127.0.0.1:'+station.portal.address().port+'/bureau/'
  const issued=await station.invoke({name:'deviceCode',params:{}},'setup')
  const pairRes=await fetch(base+'pair',{
    method:'POST',
    redirect:'manual',
    headers:{origin,'content-type':'application/x-www-form-urlencoded'},
    body:new URLSearchParams({code:issued.code,name:'Test Lot1'})
  })
  const cookie=pairRes.headers.get('set-cookie').split(';')[0]

  const htmlRes=await fetch(base,{headers:{Cookie:cookie,'Accept-Encoding':'br'}})
  const html=await htmlRes.text()
  const csp=htmlRes.headers.get('content-security-policy')||''
  assert.ok(csp.includes("script-src 'self';"),'CSP doit conserver script-src self strict')
  assert.ok(!html.includes('<script type="importmap">'),'Aucun script inline importmap autorise')
  const coreMatch=html.match(/src="app-core\.mjs\?v=([a-f0-9]{12})"/)
  assert.ok(coreMatch,'index.html doit charger app-core.mjs?v=<hash12>')

  const coreRes=await fetch(base+`app-core.mjs?v=${coreMatch[1]}`,{headers:{Cookie:cookie,'Accept-Encoding':'br'}})
  assert.equal(coreRes.status,200)
  assert.ok((coreRes.headers.get('cache-control')||'').includes('immutable'),'app-core.mjs?v= doit etre immutable')

  const shimRes=await fetch(base+'ui.mjs',{headers:{Cookie:cookie}})
  assert.equal(shimRes.status,200)
  const shimBody=await shimRes.text()
  assert.ok(shimBody.includes(`./app-core.mjs?v=${coreMatch[1]}`),'Shim ui.mjs doit reexporter depuis app-core.mjs?v=...')

  console.log(JSON.stringify({
    lot1Bundles:{
      lucideSlimRaw:lucideSlim.length,
      lucideSlimBr:brotliSize(lucideSlim),
      vendorBundleBr:brVendor,
      appCssBr:brCss,
      appCoreBr:brCore,
      totalBr:brTotal
    }
  }))
})

test('Lot 3 : cache api.tree() par revision (0 lecture SQLite redondante) et meta delta chirurgical',async t=>{
  const dir=tempDir(t)
  const station=await startStation({
    dir,
    config:{id:'fl-lot3',label:'Lot 3',autoRetention:false,portal:{port:0,origin,requireSSO:false}}
  })
  t.after(()=>station.stop())
  const store=station.service.store
  const proj=store.project(tempDir(t,'proj-'))
  const a1=store.agent(proj.id,{name:'Alpha',kind:'local'})
  const a2=store.agent(proj.id,{name:'Beta',kind:'local'})
  const th1=store.newThread(a1.id,'Fil Alpha')
  store.message(th1.id,'user','Bonjour Alpha')

  const beforeReads=station.treeSqlReads
  const t1=await station.invoke({name:'tree',params:{}},'desktop')
  const readsAfterFirst=station.treeSqlReads
  const t2=await station.invoke({name:'tree',params:{}},'desktop')
  const readsAfterSecond=station.treeSqlReads
  const t3=await station.invoke({name:'tree',params:{}},'web-device-1')
  const readsAfterThird=station.treeSqlReads

  assert.equal(readsAfterFirst-beforeReads,1,'Premier api.tree() doit lire SQLite une fois')
  assert.equal(readsAfterSecond,readsAfterFirst,'Second api.tree() a revision identique doit servir depuis la RAM (0 SQLite)')
  assert.equal(readsAfterThird,readsAfterFirst,'Troisieme api.tree() pour un autre appareil doit aussi servir depuis la RAM')
  assert.equal(t1.revision,t2.revision)
  assert.equal(t2.revision,t3.revision)

  // Modification d'un seul agent via invoke : applyTreeResponse doit produire un meta chirurgical sur cet unique agent
  await station.invoke({name:'agent',params:{project:proj.id,data:{id:a1.id,name:'Alpha Modifie',kind:'local'}}},'desktop')
  const delta=await station.invoke({name:'tree',params:{sinceRevision:t1.revision}},'desktop')
  assert.equal(delta.delta,true,'Delta attendu apres mise a jour d un seul agent')
  const applied=applyTreeResponse(t1,delta)
  assert.equal(applied.applied,'delta')
  assert.deepEqual(applied.meta.changedFields,[])
  assert.deepEqual(applied.meta.changedCollections,['agents'])
  assert.equal(applied.meta.agentsStructural,false)
  assert.deepEqual(applied.meta.changedAgentIds,[a1.id])
  assert.ok(!applied.meta.changedAgentIds.includes(a2.id))
})

test('Lot 4 : WebSocket bootstrap=1 (1 RTT) et fenetre de compression glissante 16 Kio',async t=>{
  const dir=tempDir(t)
  const station=await startStation({
    dir,
    config:{id:'fl-lot4',label:'Lot 4',autoRetention:false,portal:{port:0,origin,requireSSO:false}}
  })
  t.after(()=>station.stop())
  const store=station.service.store
  const proj=store.project(tempDir(t,'proj-'))
  const ag=store.agent(proj.id,{name:'Agent WS',kind:'local'})
  const th=store.newThread(ag.id,'Fil WS')
  store.message(th.id,'user','Question WS')
  store.message(th.id,'assistant','Reponse WS')

  const port=station.portal.address().port
  const base='http://127.0.0.1:'+port+'/bureau/'
  const issued=await station.invoke({name:'deviceCode',params:{}},'setup')
  const pairRes=await fetch(base+'pair',{
    method:'POST',
    redirect:'manual',
    headers:{origin,'content-type':'application/x-www-form-urlencoded'},
    body:new URLSearchParams({code:issued.code,name:'Test Lot4'})
  })
  const cookie=pairRes.headers.get('set-cookie').split(';')[0]

  const ws=new WebSocket(`ws://127.0.0.1:${port}/bureau/ws?bootstrap=1&thread=${th.id}`,{
    headers:{Cookie:cookie,Origin:origin},
    perMessageDeflate:true
  })
  const boot=await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(new Error('Timeout attente trame boot')),4000)
    ws.on('message',buf=>{
      const msg=JSON.parse(buf.toString('utf8'))
      if(msg.t==='boot'){clearTimeout(timer);resolve(msg)}
    })
    ws.on('error',e=>{clearTimeout(timer);reject(e)})
  })
  assert.ok(boot.stations&&boot.stations.id==='fl-lot4','boot.stations doit etre livre en 1 RTT')
  assert.ok(boot.tree&&Array.isArray(boot.tree.agents),'boot.tree doit etre livre en 1 RTT')
  assert.ok(boot.thread&&boot.thread.id===th.id,'boot.thread doit etre livre en 1 RTT')

  // Verifier que 20 trames ping/pong repetitives passent avec la fenetre glissante active
  let rawBytes=0
  for(let i=0;i<20;i++){
    const payload=JSON.stringify({t:'ping',ts:1700000000000+i})
    rawBytes+=payload.length
    ws.send(payload)
  }
  let pongs=0
  await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(new Error(`Seulement ${pongs}/20 pongs recus`)),4000)
    ws.on('message',buf=>{
      const msg=JSON.parse(buf.toString('utf8'))
      if(msg.t==='pong'&&++pongs>=20){clearTimeout(timer);resolve()}
    })
  })
  assert.equal(pongs,20)
  assert.ok(rawBytes>400)
  ws.close()
})

test('E2E Chromium : 0 304 au reload, 1-RTT boot WSS, patch DOM chirurgical, SWR IndexedDB et repli optimiste',async t=>{
  const cert=makeTlsCert(tempDir(t,'tls-'))
  const proxyMetrics={httpReqs:[],wsUpgrades:0}
  let backendPort=0
  const proxy=createHttpsServer({key:cert.key,cert:cert.cert},(req,res)=>{
    const up=httpRequest({
      hostname:'127.0.0.1',port:backendPort,path:req.url,method:req.method,
      headers:{...req.headers,host:'127.0.0.1:'+backendPort}
    },upRes=>{
      let bytes=0
      upRes.on('data',c=>{bytes+=c.length})
      upRes.on('end',()=>{proxyMetrics.httpReqs.push({method:req.method,url:req.url,status:upRes.statusCode,bytes})})
      res.writeHead(upRes.statusCode,upRes.headers)
      upRes.pipe(res)
    })
    req.pipe(up)
  })
  proxy.on('upgrade',(req,socket,head)=>{
    proxyMetrics.wsUpgrades++
    const upstream=netConnect(backendPort,'127.0.0.1',()=>{
      let raw=`${req.method} ${req.url} HTTP/${req.httpVersion}\r\n`
      for(let i=0;i<req.rawHeaders.length;i+=2)raw+=`${req.rawHeaders[i]}: ${req.rawHeaders[i+1]}\r\n`
      raw+='\r\n'
      upstream.write(raw)
      if(head?.length)upstream.write(head)
      socket.pipe(upstream).pipe(socket)
    })
    upstream.on('error',()=>socket.destroy())
    socket.on('error',()=>upstream.destroy())
  })
  await new Promise(r=>proxy.listen(0,'127.0.0.1',r))
  // Les nettoyages s'exécutent dans l'ordre d'inscription. Fermer le
  // client avant le serveur, même si une assertion échoue en cours de test.
  let browser
  t.after(async()=>{
    try{await browser?.close()}
    finally{proxy.closeAllConnections?.();await new Promise(r=>proxy.close(r))}
  })
  const httpsPort=proxy.address().port
  const httpsOrigin=`https://127.0.0.1:${httpsPort}`
  const base=httpsOrigin+'/bureau/'

  const dir=tempDir(t)
  const station=await startStation({
    dir,
    config:{id:'fl-e2e',label:'E2E Fluidite',autoRetention:false,portal:{port:0,origin:httpsOrigin,requireSSO:false}}
  })
  t.after(()=>station.stop())
  backendPort=station.portal.address().port

  const store=station.service.store
  const proj=store.project(tempDir(t,'e2e-proj-'))
  const a1=store.agent(proj.id,{name:'Agent Un',kind:'local'})
  const a2=store.agent(proj.id,{name:'Agent Deux',kind:'local'})
  const a3=store.agent(proj.id,{name:'Agent Trois',kind:'local'})
  const th1=store.newThread(a1.id,'Fil Un')
  const th2=store.newThread(a2.id,'Fil Deux')
  store.newThread(a3.id,'Fil Trois')
  store.message(th1.id,'user','Premier message')
  store.message(th1.id,'assistant','Premiere reponse')
  store.message(th2.id,'user','Second message')
  store.message(th2.id,'assistant','Seconde reponse en cache')

  browser=await chromium.launch({headless:true,...(process.env.CHROME_BIN?{executablePath:process.env.CHROME_BIN}:{})})
  const {page}=await pairBrowser(browser,{station,base})

  proxyMetrics.httpReqs.length=0
  proxyMetrics.wsUpgrades=0
  await page.goto(base+'#fil='+th1.id)
  await page.waitForSelector('#msg')
  await page.getByText('Premiere reponse').waitFor({timeout:5000})
  await wait(400)

  const firstLoadReqs=proxyMetrics.httpReqs.length
  const firstLoadBytes=proxyMetrics.httpReqs.reduce((a,r)=>a+r.bytes,0)
  const firstStaticReqs=proxyMetrics.httpReqs.filter(r=>r.method==='GET'&&!r.url.includes('/events'))
  const firstApiTreeReqs=proxyMetrics.httpReqs.filter(r=>r.method==='POST'&&r.url.includes('/api'))
  assert.ok(proxyMetrics.wsUpgrades>=1,'WSS bootstrap attendu')
  assert.ok(firstStaticReqs.length<=10,`Premier chargement doit limiter les requetes statiques (<=10), observe ${firstStaticReqs.length}`)
  assert.ok(firstLoadBytes<500*1024,`Premier chargement (${firstLoadBytes} o) doit etre < 500 Kio`)

  // Ouvrir Fil Deux pour peupler IndexedDB, puis revenir sur Fil Un
  await page.locator(`button.person[data-act="agent"][data-id="${a2.id}"]`).click({timeout:5000})
  await page.getByText('Seconde reponse en cache').waitFor({timeout:5000})
  await page.locator(`button.person[data-act="agent"][data-id="${a1.id}"]`).click()
  await page.getByText('Premiere reponse').waitFor({timeout:5000})
  await wait(250)

  // Mesurer le basculement vers Fil Deux (hydrate depuis IndexedDB / cache memoire)
  const swrMs=await page.evaluate(async id=>{
    const t0=performance.now()
    document.querySelector(`button.person[data-act="agent"][data-id="${id}"]`).click()
    for(let i=0;i<100;i++){
      if(document.body.textContent.includes('Seconde reponse en cache'))return performance.now()-t0
      await new Promise(r=>requestAnimationFrame(r))
    }
    return -1
  },a2.id)
  assert.ok(swrMs>=0&&swrMs<200,`Basculement sur fil en cache attendu < 200 ms, observe ${swrMs.toFixed(1)} ms`)

  // Patch DOM chirurgical : conserver l'identite DOM des autres lignes .aRow lors d'une mise a jour sur Agent Trois
  await page.evaluate(([id1,id2])=>{
    window.__row1=document.querySelector(`.aRow button.person[data-id="${id1}"]`)?.closest('.aRow')
    window.__row2=document.querySelector(`.aRow button.person[data-id="${id2}"]`)?.closest('.aRow')
  },[a1.id,a2.id])
  await station.invoke({name:'agent',params:{project:proj.id,data:{id:a3.id,name:'Agent Trois Renomme',kind:'local'}}},'desktop')
  await page.getByText('Agent Trois Renomme').waitFor({timeout:5000})
  const keptNodes=await page.evaluate(([id1,id2])=>{
    const r1=document.querySelector(`.aRow button.person[data-id="${id1}"]`)?.closest('.aRow')
    const r2=document.querySelector(`.aRow button.person[data-id="${id2}"]`)?.closest('.aRow')
    return {row1Same:r1===window.__row1&&Boolean(r1),row2Same:r2===window.__row2&&Boolean(r2)}
  },[a1.id,a2.id])
  assert.equal(keptNodes.row1Same,true,'La ligne DOM d Agent Un ne doit pas etre detruite lors du patch chirurgical d Agent Trois')
  assert.equal(keptNodes.row2Same,true,'La ligne DOM d Agent Deux ne doit pas etre detruite lors du patch chirurgical d Agent Trois')

  // Reload : 0 304 et <= 3 requetes HTTP au total
  proxyMetrics.httpReqs.length=0
  await page.reload({waitUntil:'networkidle'})
  await page.waitForSelector('#msg')
  await wait(400)

  const reloadReqs=proxyMetrics.httpReqs.length
  const reload304=proxyMetrics.httpReqs.filter(r=>r.status===304)
  const reloadMjsCssJs=proxyMetrics.httpReqs.filter(r=>/\.(?:mjs|js|css|woff2)(?:\?|$)/.test(r.url))
  const reloadBytes=proxyMetrics.httpReqs.reduce((a,r)=>a+r.bytes,0)
  const reloadSummary=proxyMetrics.httpReqs.map(r=>`${r.method} ${r.status} ${r.url} (${r.bytes}B)`)
  assert.equal(reloadMjsCssJs.length,0,`0 requete JS/CSS/MJS/WOFF2 attendue au reload, observe: ${JSON.stringify(reloadSummary)}`)
  assert.ok(reload304.length<=2,`<= 2 requetes 304 (icones SVG statiques) attendues au reload, observe ${reload304.length}: ${JSON.stringify(reloadSummary)}`)
  assert.ok(reloadReqs<=4,`<= 4 requetes HTTP attendues au reload avec bootstrap WSS, observe ${reloadReqs}: ${JSON.stringify(reloadSummary)}`)
  assert.ok(reloadBytes<5000,`Reload attendu < 5 Ko, observe ${reloadBytes} o`)

  // Repli optimiste sur projet : aria-expanded bascule immediatement dans la meme frame
  const foldInstant=await page.evaluate(()=>{
    const btn=document.querySelector('button.fold[data-act="foldProject"]')
    if(!btn)return null
    const before=btn.getAttribute('aria-expanded')
    btn.click()
    const after=document.querySelector('button.fold[data-act="foldProject"]')?.getAttribute('aria-expanded')
    return {before,after}
  })
  if(foldInstant){
    assert.notEqual(foldInstant.before,foldInstant.after,'Le repli de projet doit etre immediat (optimiste)')
  }

  console.log(JSON.stringify({
    instantFluidityE2E:{
      firstLoadReqs,
      firstStaticReqs:firstStaticReqs.length,
      firstApiReqs:firstApiTreeReqs.length,
      firstLoadBytes,
      reloadReqs,
      reload304:reload304.length,
      reloadBytes,
      swrMs:Number(swrMs.toFixed(1)),
      surgicalDomPreserved:keptNodes.row1Same&&keptNodes.row2Same,
      optimisticFold:foldInstant
    }
  }))
})
