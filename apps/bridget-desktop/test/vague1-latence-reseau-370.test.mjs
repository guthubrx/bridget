// Spec 370 (Vague 1) : caches bridge/storageStatus, replay circulaire WSS seq, streaming Markdown incremental, prechargement survol 120 ms et watchdog gel serveur.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { chromium } from 'playwright-core'
import WebSocket from '../main/vendor/ws/wrapper.mjs'
import { startStation } from '../main/server.mjs'
import { Bridge } from '../main/bridge.mjs'
import { createWsTransport } from '../renderer/ws-client.mjs'
import { splitStableMarkdownBlocks } from '../renderer/read-cache.mjs'
import { makeTlsCert, pairBrowser, startHttpsFront } from './portal-fixture.mjs'

function tempDir(t,prefix='vague1-370-'){
  const dir=realpathSync(mkdtempSync(join(tmpdir(),prefix)))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  return dir
}

test('Vague 1.1 : deduplication en vol et cache court sur bridge.rosterRows et bridge.subagents',async t=>{
  const dir=tempDir(t,'v1-bridge-')
  const station=await startStation({dir,config:{id:'v1-br',label:'V1 Bridge',autoRetention:false}})
  t.after(()=>station.stop())
  const store=station.service.store
  const proj=store.project(tempDir(t,'v1-proj-'))
  store.agent(proj.id,{name:'ContactUn',kind:'contact',address:'11111111-1111-4111-8111-111111111111'})

  const bridge=new Bridge({store,binary:'/bin/true',cli:'/bin/true',emit:()=>{},cacheRoot:dir})
  bridge.assert=()=>{}
  let agentsCalls=0,taskCalls=0
  bridge.read=async(_p,args)=>{
    await wait(25)
    if(args[0]==='agents'){
      agentsCalls++
      return [{agent_id:'11111111-1111-4111-8111-111111111111',display_name:'ContactUn',state:'connected',mode:'cli',host:'local'}]
    }
    if(args[0]==='task'){
      taskCalls++
      return {items:[]}
    }
    return {}
  }

  // 5 appels concurrents a directory(p, false, 5000) -> 1 seule lecture agents --global
  await Promise.all([1,2,3,4,5].map(()=>bridge.directory(proj,false,5000)))
  assert.equal(agentsCalls,1,'Les appels concurrents a rosterRows doivent etre dedupliques')

  // 4 appels concurrents a subagents -> 1 seul jeu de lectures task list + cache 3 s
  await Promise.all([1,2,3,4].map(()=>bridge.subagents(proj)))
  assert.equal(taskCalls,2,'Un seul couple active+all attendu pour 4 appels concurrents a subagents')
  const second=await bridge.subagents(proj)
  assert.ok(Array.isArray(second))
  assert.equal(taskCalls,2,'Un appel immediatement suivant doit etre servi par le cache 3 s')
})

test('Vague 1.2 : replay WebSocket par numero de sequence (micro-coupure 4G en 1 trame sans reload) et detection de trou',async t=>{
  const origin='https://replay.example.test'
  const dir=tempDir(t,'v1-ws-')
  const station=await startStation({
    dir,
    config:{id:'v1-ws',label:'V1 WS',autoRetention:false,portal:{port:0,origin,requireSSO:false}}
  })
  t.after(()=>station.stop())
  const port=station.portal.address().port
  const base=`http://127.0.0.1:${port}/bureau/`
  const issued=await station.invoke({name:'deviceCode',params:{}},'setup')
  const pairRes=await fetch(base+'pair',{
    method:'POST',redirect:'manual',
    headers:{origin,'content-type':'application/x-www-form-urlencoded'},
    body:new URLSearchParams({code:issued.code,name:'Test Replay'})
  })
  const cookie=pairRes.headers.get('set-cookie').split(';')[0]

  // 1. Premier client WSS recoit 2 evenements avec seq croissant
  const received1=[]
  let seqAfterFirst=0
  const ws1=new WebSocket(`ws://127.0.0.1:${port}/bureau/ws`,{headers:{Cookie:cookie,Origin:origin}})
  await new Promise((resolve,reject)=>{
    ws1.on('open',resolve)
    ws1.on('error',reject)
  })
  const gotEv1=new Promise(resolve=>{
    ws1.on('message',buf=>{
      const m=JSON.parse(buf.toString('utf8'))
      if(m.t==='ev'){
        received1.push(m)
        if(Number.isSafeInteger(m.seq))seqAfterFirst=m.seq
        if(m.data?.type==='incoming')resolve()
      }
    })
  })
  station.emit({type:'incoming',thread:'th-1'})
  await gotEv1
  assert.ok(seqAfterFirst>=1,'Chaque evenement diffuse doit porter un seq monotone')

  // Un second client ouvert maintient la souscription serveur pendant la micro-coupure du client 1
  const keeper=new WebSocket(`ws://127.0.0.1:${port}/bureau/ws`,{headers:{Cookie:cookie,Origin:origin}})
  await new Promise((resolve,reject)=>{keeper.on('open',resolve);keeper.on('error',reject)})
  t.after(()=>{try{keeper.close()}catch{/* ferme */}})

  // Fermer client 1 (simule une coupure tunnel 4G) puis emettre un evenement pendant son absence
  ws1.close()
  await wait(80)
  const keeperGot=new Promise(resolve=>{
    keeper.on('message',buf=>{
      const m=JSON.parse(buf.toString('utf8'))
      if(m.t==='ev'&&m.data?.thread==='th-missed')resolve()
    })
  })
  station.emit({type:'incoming',thread:'th-missed'})
  await keeperGot

  // Reconnecter avec ?sinceSeq=seqAfterFirst -> doit recevoir replay gap:false avec th-missed
  const ws2=new WebSocket(`ws://127.0.0.1:${port}/bureau/ws?sinceSeq=${seqAfterFirst}`,{headers:{Cookie:cookie,Origin:origin}})
  t.after(()=>{try{ws2.close()}catch{/* ferme */}})
  const replayFrame=await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(new Error('Timeout attente trame replay')),4000)
    ws2.on('message',buf=>{
      const m=JSON.parse(buf.toString('utf8'))
      if(m.t==='replay'){clearTimeout(timer);resolve(m)}
    })
    ws2.on('error',e=>{clearTimeout(timer);reject(e)})
  })
  assert.equal(replayFrame.gap,false,'Une micro-coupure recente doit se rejouer sans trou')
  assert.ok(replayFrame.events.some(e=>e.data?.thread==='th-missed'),'L evenement manque doit figurer dans la trame replay')

  // Reconnecter avec un sinceSeq hors borne (ex. 999999) -> gap:true
  const ws3=new WebSocket(`ws://127.0.0.1:${port}/bureau/ws?sinceSeq=999999`,{headers:{Cookie:cookie,Origin:origin}})
  t.after(()=>{try{ws3.close()}catch{/* ferme */}})
  const gapFrame=await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(new Error('Timeout attente trame gap')),4000)
    ws3.on('message',buf=>{
      const m=JSON.parse(buf.toString('utf8'))
      if(m.t==='replay'){clearTimeout(timer);resolve(m)}
    })
    ws3.on('error',e=>{clearTimeout(timer);reject(e)})
  })
  assert.equal(gapFrame.gap,true)

  // Verifier aussi createWsTransport cote client : expose lastSeq et emet stream-resumed
  const seenUrls=[]
  const clientEvents=[]
  let lastWs=null
  class FakeWs {
    constructor(url){
      lastWs=this
      seenUrls.push(url)
      this.readyState=1
      setTimeout(()=>{
        this.onopen?.()
        if(seenUrls.length===1){
          this.onmessage?.({data:JSON.stringify({t:'ev',seq:42,data:{type:'incoming',thread:'a'}})})
        }else{
          this.onmessage?.({data:JSON.stringify({t:'replay',seq:44,gap:false,events:[{seq:43,data:{type:'incoming',thread:'b'}}]})})
        }
      },5)
    }
    send(){}
    close(){this.readyState=3}
  }
  const transport=createWsTransport({
    urlFor:(st,_z,_b,sinceSeq)=>`wss://x/ws?st=${st}&sinceSeq=${sinceSeq}`,
    onEvent:e=>clientEvents.push(e),
    WebSocketImpl:FakeWs
  })
  t.after(()=>transport.stop())
  transport.start('poste-a',[])
  await wait(30)
  assert.equal(transport.lastSeq(),42)
  // Simuler une coupure puis reconnexion immediate
  lastWs.readyState=3
  lastWs.onclose?.({code:1006})
  transport.onOnline()
  await wait(30)
  assert.ok(seenUrls[1]?.includes('sinceSeq=42'),'La reconnexion doit transmettre sinceSeq=42')
  assert.ok(clientEvents.some(e=>e.type==='stream-resumed'&&e.gap===false&&e.count===1))
  transport.stop()
})

test('Vague 1.3 : decoupage Markdown incremental (blocs stables et blocs de code ouverts preserves)',()=>{
  const blocks=splitStableMarkdownBlocks('Paragraphe 1.\n\nParagraphe 2.\n\n```js\nconst a = 1\n\nconst b = 2\n```\n\nFin en cours')
  assert.equal(blocks.length,4)
  assert.equal(blocks[0],'Paragraphe 1.')
  assert.equal(blocks[1],'Paragraphe 2.')
  assert.match(blocks[2],/const a = 1\n\nconst b = 2/,'Une ligne vide dans un bloc de code ne doit pas couper le bloc')
  assert.equal(blocks[3],'Fin en cours')

  // Bloc de code encore ouvert pendant le streaming
  const streaming=splitStableMarkdownBlocks('Intro\n\n```python\ndef f():\n\n  return 1')
  assert.equal(streaming.length,2)
  assert.equal(streaming[0],'Intro')
  assert.match(streaming[1],/return 1/)
})

test('Vague 1.4 : watchdog gel boucle d evenements dans tracer/diagnostics',async t=>{
  const dir=tempDir(t,'v1-stall-')
  const station=await startStation({dir,config:{id:'v1-stall',label:'V1 Stall',autoRetention:false}})
  t.after(()=>station.stop())
  station.tracer.recordStall({lagMs:1240,detectedAt:1700000000000})
  const diag=await station.invoke({name:'diagnostics',params:{limit:10}})
  assert.deepEqual(diag.summary.lastStall,{detectedAt:1700000000000,lagMs:1240})
})

test('Vague 1.5 : E2E Chromium (prechargement au survol 120 ms -> ouverture instantanee et 0 erreur)',async t=>{
  const dir=tempDir(t,'v1-e2e-')
  const front=await startHttpsFront(makeTlsCert(dir),()=>station.portal.address().port)
  const origin='https://127.0.0.1:'+front.address().port
  const base=origin+'/bureau/'
  const station=await startStation({
    dir,
    config:{id:'v1-e2e',label:'V1 E2E',autoRetention:false,portal:{port:0,origin,requireSSO:false}}
  })
  let browser
  t.after(async()=>{
    try{await browser?.close()}
    finally{
      await station.stop()
      front.closeAllConnections?.()
      await new Promise(r=>front.close(r))
    }
  })

  const store=station.service.store
  const proj=store.project(tempDir(t,'v1-e2e-proj-'))
  const a1=store.agent(proj.id,{name:'Premier Agent',kind:'local'})
  const a2=store.agent(proj.id,{name:'Agent Survol',kind:'local'})
  const th1=store.newThread(a1.id,'Fil Un')
  const th2=store.newThread(a2.id,'Fil Survol')
  store.message(th1.id,'assistant','Contenu initial')
  store.message(th2.id,'assistant','CONTENU_PRECHARGE_SURVOL_370')

  browser=await chromium.launch({headless:true,...(process.env.CHROME_BIN?{executablePath:process.env.CHROME_BIN}:{})})
  const {page}=await pairBrowser(browser,{station,base})
  const pageErrors=[]
  page.on('pageerror',e=>pageErrors.push(e.message))

  await page.goto(base+'#fil='+th1.id)
  await page.getByText('Contenu initial').waitFor({timeout:5000})

  // Survoler Agent Survol 250 ms (> 120 ms d'intention) puis cliquer : ouverture quasi instantanee
  const targetBtn=page.locator(`button.person[data-act="agent"][data-id="${a2.id}"]`)
  await targetBtn.hover()
  await wait(300)
  const openMs=await page.evaluate(async id=>{
    const t0=performance.now()
    document.querySelector(`button.person[data-act="agent"][data-id="${id}"]`).click()
    for(let i=0;i<100;i++){
      if(document.body.textContent.includes('CONTENU_PRECHARGE_SURVOL_370'))return performance.now()-t0
      await new Promise(r=>requestAnimationFrame(r))
    }
    return -1
  },a2.id)
  assert.ok(openMs>=0&&openMs<150,`Ouverture apres survol attendue < 150 ms, observe ${openMs.toFixed(1)} ms`)
  assert.deepEqual(pageErrors,[])
})
