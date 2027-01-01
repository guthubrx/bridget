import {trafficMeter} from './portal-fixture.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { createServer as createHttpsServer } from 'node:https'
import { request as httpRequest } from 'node:http'
import { connect as netConnect } from 'node:net'
import { setTimeout as wait } from 'node:timers/promises'
import { brotliDecompressSync, crc32, deflateSync, gunzipSync, zstdDecompressSync } from 'node:zlib'
import { chromium } from 'playwright-core'
import WebSocket from '../main/vendor/ws/wrapper.mjs'
import { makeTlsCert, pairBrowser } from './portal-fixture.mjs'
import { startStation } from '../main/server.mjs'
import { downloadSize } from '../renderer/piece-limits.mjs'
import { allowedRemote, negotiateEncoding } from '../main/network.mjs'
import { createEventCoalescer } from '../main/sync-delta.mjs'
import { applyChunkDelta, applyThreadResponse, applyTreeResponse, isCacheableThread } from '../renderer/read-cache.mjs'
import { createWsTransport, WS_PART_BYTES } from '../renderer/ws-client.mjs'

const origin='https://bureau.example.test'

function tempDir(t,prefix='mobile-bw-'){
  const dir=realpathSync(mkdtempSync(join(tmpdir(),prefix)))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  return dir
}

function pngChunk(tag,bytes){
  const c=Buffer.alloc(12+bytes.length)
  c.writeUInt32BE(bytes.length)
  c.write(tag,4,'ascii')
  bytes.copy(c,8)
  c.writeUInt32BE(crc32(c.subarray(4,-4)),c.length-4)
  return c
}

// Génère un vrai PNG décodable (w x h) proche d'une capture d'écran (dégradés + blocs lisses > 150 Ko).
function makeLargePng(width=1024,height=768){
  const stride=width*3+1
  const raw=Buffer.alloc(stride*height)
  for(let y=0;y<height;y++){
    const rowOff=y*stride
    raw[rowOff]=0
    const band=y<120?0:y<640?1:2
    for(let x=0;x<width;x++){
      const px=rowOff+1+x*3
      const sidebar=x<260
      if(sidebar){
        raw[px]=30+((y>>3)&15)
        raw[px+1]=34+((x>>4)&15)
        raw[px+2]=48+(((x+y)>>4)&15)
      }else if(band===0){
        raw[px]=240-((x>>5)&15)
        raw[px+1]=242-((y>>4)&7)
        raw[px+2]=250
      }else{
        const card=((x-280)>>6)+((y-140)>>6)
        raw[px]=220+((card*7+(x>>3))&31)
        raw[px+1]=225+((card*5+(y>>3))&23)
        raw[px+2]=235+((card*3)&15)
      }
    }
  }
  const ihdr=Buffer.alloc(13)
  ihdr.writeUInt32BE(width,0)
  ihdr.writeUInt32BE(height,4)
  ihdr[8]=8;ihdr[9]=2;ihdr[10]=0;ihdr[11]=0;ihdr[12]=0
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a','hex'),
    pngChunk('IHDR',ihdr),
    pngChunk('IDAT',deflateSync(raw,{level:0})),
    pngChunk('IEND',Buffer.alloc(0))
  ])
}

async function startPortalFixture(t,extraConfig={},network){
  const dir=tempDir(t)
  const station=await startStation({
    dir,network,
    config:{id:'mobile',label:'Mobile',autoRetention:false,portal:{port:0,origin,requireSSO:false},...extraConfig}
  })
  t.after(()=>station.stop())
  const port=station.portal.address().port
  const base='http://127.0.0.1:'+port+'/bureau/'
  const {code}=await station.invoke({name:'deviceCode',params:{}},'setup')
  const paired=await fetch(base+'pair',{
    method:'POST',
    redirect:'manual',
    headers:{origin,'content-type':'application/x-www-form-urlencoded'},
    body:new URLSearchParams({code,name:'Téléphone'})
  })
  const cookie=paired.headers.get('set-cookie').split(';')[0]
  return {dir,station,port,base,cookie}
}

test('SC-001/002/003 : compression zstd/br/gzip, ETag/304, immutable, importmap+CSP et /bureau/api compressé',async t=>{
  assert.equal(negotiateEncoding('gzip, br, zstd'),typeof zstdDecompressSync==='function'?'zstd':'br')
  assert.equal(negotiateEncoding('zstd;q=0, br;q=0.8, gzip;q=0.9'),'gzip')
  assert.equal(negotiateEncoding('br, gzip'),'br')
  assert.equal(negotiateEncoding('identity'),null)
  assert.equal(allowedRemote('pieceThumb'),true)
  const preloadSrc=readFileSync(new URL('../preload.cjs',import.meta.url),'utf8')
  assert.ok(preloadSrc.includes("'pieceThumb'"))

  const {station,base,cookie}=await startPortalFixture(t)
  const store=station.service.store
  const proj=store.project(tempDir(t,'proj-'))
  for(let i=0;i<25;i++)store.agent(proj.id,{name:'Agent-'+i,kind:'local'})

  // 1. index.html : bundle CSS + bundle JS + CSP strict script-src 'self' + no-store préservé
  const htmlRes=await fetch(base,{headers:{cookie,'accept-encoding':'br, gzip'}})
  assert.equal(htmlRes.status,200)
  assert.equal(htmlRes.headers.get('cache-control'),'private, no-store')
  const html=await htmlRes.text()
  assert.match(html,/href="vendor\/app-bundle\.css\?v=[a-f0-9]{12}"/)
  assert.match(html,/src="vendor\/vendor-bundle\.js\?v=[a-f0-9]{12}"/)
  const csp=htmlRes.headers.get('content-security-policy')||''
  assert.match(csp,/script-src 'self';/)
  assert.match(csp,/connect-src 'self' wss:\/\/bureau\.example\.test/)

  // Module .mjs : ETag + 304 Not Modified (0 octet)
  const modRes=await fetch(base+'app.mjs',{headers:{cookie,'accept-encoding':'zstd, br, gzip'}})
  assert.equal(modRes.status,200)
  assert.equal(modRes.headers.get('cache-control'),'private, no-cache')
  const modEtag=modRes.headers.get('etag')
  assert.ok(modEtag,'ETag requis sur les modules .mjs')
  const mod304=await fetch(base+'app.mjs',{headers:{cookie,'if-none-match':modEtag}})
  assert.equal(mod304.status,304)
  assert.equal((await mod304.arrayBuffer()).byteLength,0)

  // 2. Actif versionné ?v=<hash> -> immutable + compression zstd/br
  const cssMatch=html.match(/href="(vendor\/app-bundle\.css\?v=[a-f0-9]{12})"/)
  assert.ok(cssMatch)
  const cssRes=await fetch(base+cssMatch[1],{headers:{cookie,'accept-encoding':'zstd, br, gzip'}})
  assert.equal(cssRes.status,200)
  assert.equal(cssRes.headers.get('cache-control'),'private, max-age=31536000, immutable')
  const cssEtag=cssRes.headers.get('etag')
  const css304=await fetch(base+cssMatch[1],{headers:{cookie,'if-none-match':cssEtag}})
  assert.equal(css304.status,304)

  // Version obsolète ?v=000000000000 -> JAMAIS immutable (no-cache)
  const staleRes=await fetch(base+'vendor/app-bundle.css?v=000000000000',{headers:{cookie}})
  assert.equal(staleRes.status,200)
  assert.equal(staleRes.headers.get('cache-control'),'private, no-cache')

  // 3. /bureau/api : compression directe (via socket/http brut pour observer Content-Encoding réel)
  const http=await import('node:http')
  const rawApi=enc=>new Promise((resolve,reject)=>{
    const body=JSON.stringify({name:'tree',params:{}})
    const req=http.request(base+'api',{
      method:'POST',
      headers:{origin,cookie,'content-type':'application/json','accept-encoding':enc,'content-length':Buffer.byteLength(body)}
    },res=>{
      const chunks=[]
      res.on('data',c=>chunks.push(c))
      res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,buf:Buffer.concat(chunks)}))
    })
    req.on('error',reject)
    req.end(body)
  })
  const plain=await rawApi('identity')
  const zstd=await rawApi('zstd, br, gzip')
  const br=await rawApi('br, gzip')
  const gz=await rawApi('gzip')
  assert.equal(plain.status,200)
  assert.equal(plain.headers['cache-control'],'private, no-store')
  assert.equal(zstd.headers['content-encoding'],'zstd')
  assert.equal(br.headers['content-encoding'],'br')
  assert.equal(gz.headers['content-encoding'],'gzip')
  assert.ok(zstd.buf.length<plain.buf.length*0.3,`zstd doit réduire >= 70% (${zstd.buf.length} vs ${plain.buf.length})`)
  assert.deepEqual(JSON.parse(zstdDecompressSync(zstd.buf).toString('utf8')),JSON.parse(plain.buf.toString('utf8')))
  assert.deepEqual(JSON.parse(brotliDecompressSync(br.buf).toString('utf8')),JSON.parse(plain.buf.toString('utf8')))
  assert.deepEqual(JSON.parse(gunzipSync(gz.buf).toString('utf8')),JSON.parse(plain.buf.toString('utf8')))
})

test('SC-006 : streaming local par deltas O(N) + reconstruction service.partials + gestion reset/gap',()=>{
  const chunks=Array.from({length:100},(_,i)=>`Mot_${String(i).padStart(3,'0')} `+'x'.repeat(92))
  let cumulativeBytes=0,deltaBytes=0,full='',acc=''
  for(const part of chunks){
    const offset=full.length
    full+=part
    cumulativeBytes+=Buffer.byteLength(JSON.stringify({type:'chunk',key:'k1',thread:'t1',text:full}))
    const ev={type:'chunk',key:'k1',thread:'t1',offset,delta:part}
    deltaBytes+=Buffer.byteLength(JSON.stringify(ev))
    const res=applyChunkDelta(acc,ev)
    assert.equal(res.gap,false)
    acc=res.text
  }
  assert.equal(acc,full)
  assert.ok(deltaBytes<cumulativeBytes*0.2,`Delta (${deltaBytes}) doit être < 20% du cumulatif (${cumulativeBytes})`)

  // Repli texte complet + détection de trou d'offset
  assert.deepEqual(applyChunkDelta('abc',{type:'chunk',offset:0,text:'reset'}),{text:'reset',gap:false})
  assert.deepEqual(applyChunkDelta('abc',{type:'chunk',offset:10,delta:'xyz'}),{text:'abc',gap:true})
})

test('SC-007 : GET /bureau/piece binaire, miniature < 40 Ko, ETag/304, Range/206 et sécurité 401',async t=>{
  const {station,base,cookie}=await startPortalFixture(t)
  const store=station.service.store
  const proj=store.project(tempDir(t,'img-proj-'))
  const pngBuf=makeLargePng(640,480)
  assert.ok(pngBuf.length>150*1024,`PNG témoin attendu > 150 Ko, obtenu ${pngBuf.length}`)
  const saved=await station.service.workspace.saveBytes(proj,'capture.png',pngBuf)

  // Sans cookie -> 401
  const unauth=await fetch(`${base}piece?project=${proj.id}&file=${saved.id}&thumb=1`)
  assert.equal(unauth.status,401)

  // Miniature binaire cachée
  const thumbRes=await fetch(`${base}piece?project=${proj.id}&file=${saved.id}&thumb=1&w=384`,{headers:{cookie}})
  assert.equal(thumbRes.status,200)
  assert.equal(thumbRes.headers.get('cache-control'),'private, no-cache, must-revalidate')
  assert.equal(thumbRes.headers.get('accept-ranges'),'bytes')
  const thumbEtag=thumbRes.headers.get('etag')
  assert.ok(thumbEtag)
  const thumbBytes=Buffer.from(await thumbRes.arrayBuffer())
  assert.ok(thumbBytes.length<40*1024,`Miniature attendue < 40 Ko, obtenue ${thumbBytes.length} o (original ${pngBuf.length} o)`)

  // Revalidation ETag -> 304
  const thumb304=await fetch(`${base}piece?project=${proj.id}&file=${saved.id}&thumb=1&w=384`,{headers:{cookie,'if-none-match':thumbEtag}})
  assert.equal(thumb304.status,304)

  // Original binaire avec Range: bytes=0-1023 -> 206 Partial Content
  const rangeRes=await fetch(`${base}piece?project=${proj.id}&file=${saved.id}`,{headers:{cookie,range:'bytes=0-1023'}})
  assert.equal(rangeRes.status,206)
  assert.equal(rangeRes.headers.get('cache-control'),'private, no-cache, must-revalidate')
  assert.notEqual(rangeRes.headers.get('etag'),thumbEtag)
  assert.equal(rangeRes.headers.get('content-range'),`bytes 0-1023/${pngBuf.length}`)
  const slice=Buffer.from(await rangeRes.arrayBuffer())
  assert.equal(slice.length,1024)
  assert.deepEqual(slice,pngBuf.subarray(0,1024))

  // Range invalide -> 416
  const badRange=await fetch(`${base}piece?project=${proj.id}&file=${saved.id}`,{headers:{cookie,range:'bytes=99999999-999999999'}})
  assert.equal(badRange.status,416)
  const revoked=await fetch(base+'piece?project='+proj.id+'&file='+saved.id+'&thumb=1',{headers:{'if-none-match':thumbEtag}})
  assert.equal(revoked.status,401)
})

test('380 - le portail vérifie chaque bloc distant puis l’empreinte de l’image avant de servir un extrait',async t=>{
  const bytes=Buffer.alloc(downloadSize+31,17)
  bytes.writeUInt32BE(0x89504e47)
  const digest=createHash('sha256').update(bytes).digest('hex')
  let fault=''
  const {base,cookie}=await startPortalFixture(t,{},async()=>({
    list:()=>[{id:'source'}],close:async()=>{},
    async call(_to,{params:{offset}}){
      const chunk=Buffer.from(bytes.subarray(offset,offset+downloadSize))
      if(offset&&fault==='contenu')chunk[0]++
      return {offset:offset&&fault==='position'?0:offset,name:'Plan.png',mime:'image/png',size:bytes.length,
        digest:fault==='absente'?null:digest,data:chunk.toString('base64')}
    }
  }))
  const url=base+'piece?station=source&project='+randomUUID()+'&file='+randomUUID()
  const headers={cookie,range:'bytes=0-8'}
  const ok=await fetch(url,{headers})
  assert.equal(ok.status,206)
  assert.deepEqual(Buffer.from(await ok.arrayBuffer()),bytes.subarray(0,9))
  for(fault of ['position','contenu','absente']){
    const response=await fetch(url,{headers:{...headers,'if-none-match':ok.headers.get('etag')}})
    assert.ok(response.status>=400)
    assert.equal(response.headers.get('content-range'),null)
  }
})

test('SC-004/005 : treeDiff < 5%, threadDelta < 15%, élagage output + stepDetail à la demande et coalescence 55 ms',async t=>{
  const {station}=await startPortalFixture(t)
  const store=station.service.store
  const proj=store.project(tempDir(t,'delta-proj-'))
  const agents=[]
  for(let i=0;i<200;i++)agents.push(store.agent(proj.id,{name:`Agent ${String(i).padStart(3,'0')}`,kind:'local'}))

  const fullTree=await station.invoke({name:'tree',params:{}},'tel')
  const fullTreeBytes=Buffer.byteLength(JSON.stringify(fullTree))
  assert.equal(fullTree.agents.length,200)

  // Inchangé -> < 120 octets
  const unchangedTree=await station.invoke({name:'tree',params:{sinceRevision:fullTree.revision}},'tel')
  assert.equal(unchangedTree.unchanged,true)
  assert.ok(Buffer.byteLength(JSON.stringify(unchangedTree))<120)

  // Modification d'un seul agent -> delta < 5%
  await station.invoke({name:'agent',params:{project:proj.id,data:{id:agents[5].id,name:'Agent 005 Modifié',kind:'local'}}},'tel')
  const deltaTree=await station.invoke({name:'tree',params:{sinceRevision:fullTree.revision}},'tel')
  assert.equal(deltaTree.delta,true)
  const deltaTreeBytes=Buffer.byteLength(JSON.stringify(deltaTree))
  assert.ok(deltaTreeBytes<fullTreeBytes*0.05,`Delta arbre (${deltaTreeBytes}) doit être < 5% du complet (${fullTreeBytes})`)

  // Reconstruction exacte côté client
  const state={...fullTree}
  const applied=applyTreeResponse(state,deltaTree)
  assert.equal(applied.applied,'delta')
  Object.assign(state,applied.data)
  assert.equal(state.agents.find(a=>a.id===agents[5].id).name,'Agent 005 Modifié')
  assert.equal(state.agents.length,200)

  // Thread avec 60 messages + job riche en sorties d'outils
  const th=store.newThread(agents[0].id,'Fil volumineux')
  for(let i=0;i<58;i++)store.message(th.id,i%2?'assistant':'user',`Message ${i} : `+'contenu détaillé '.repeat(25))
  const jobKey=randomUUID()
  store.begin({key:jobKey,thread:th.id,kind:'mission',payload:{target:agents[0].id},text:'Lance les vérifications',version:0,consume:false})
  store.progress(jobKey,'working',{task:'task-1',remoteId:'rem-1',child:randomUUID()})
  const heavyOutput='SORTIE_OUTIL_LONGUE_'.repeat(120)
  const jRow=store.job(jobKey)
  store.writeJournal(jRow,{
    next:5,
    events:[1,2,3,4,5].map(seq=>({seq,type:'command',kind:'command',text:'cmd '+seq,output:heavyOutput,input:'in '+seq,time:Date.now()}))
  })

  const fullThreadVerbose=await station.invoke({name:'thread',params:{id:th.id,waitingOffset:0}},'tel')
  const fullThreadCompact=await station.invoke({name:'thread',params:{id:th.id,waitingOffset:0,compactEvents:true}},'tel')
  const verboseBytes=Buffer.byteLength(JSON.stringify(fullThreadVerbose))
  const compactBytes=Buffer.byteLength(JSON.stringify(fullThreadCompact))
  assert.ok(compactBytes<verboseBytes*0.8,`compactEvents doit alléger le fil (${compactBytes} vs ${verboseBytes})`)
  const compactJob=fullThreadCompact.jobs.find(j=>j.key===jobKey)
  assert.equal(compactJob.events[0].output,undefined)
  assert.equal(compactJob.events[0].hasDetail,true)

  // Chargement à la demande via stepDetail({ id, turn, seq })
  const detail=await station.invoke({name:'stepDetail',params:{id:th.id,turn:jobKey,seq:1,offset:0}},'tel')
  assert.equal(detail.output,heavyOutput)

  // Thread inchangé -> unchanged
  const unchangedTh=await station.invoke({name:'thread',params:{id:th.id,waitingOffset:0,compactEvents:true,deltaFrom:fullThreadCompact.deltaDigests}},'tel')
  assert.equal(unchangedTh.unchanged,true)

  // Ajout d'un message -> threadDelta < 15% + reconstruction exacte
  store.message(th.id,'assistant','Nouvelle réponse courte.')
  const deltaTh=await station.invoke({name:'thread',params:{id:th.id,waitingOffset:0,compactEvents:true,deltaFrom:fullThreadCompact.deltaDigests}},'tel')
  assert.equal(deltaTh.delta,true)
  assert.equal(deltaTh.appendedMessages.length,1)
  const deltaThBytes=Buffer.byteLength(JSON.stringify(deltaTh))
  assert.ok(deltaThBytes<compactBytes*0.15,`threadDelta (${deltaThBytes}) doit être < 15% du complet (${compactBytes})`)
  const merged=applyThreadResponse(fullThreadCompact,deltaTh)
  assert.equal(merged.messages.length,fullThreadCompact.messages.length+1)
  assert.equal(merged.messages.at(-1).body,'Nouvelle réponse courte.')

  // Coalescence 55 ms + flush immédiat sur job terminal
  const sent=[]
  const coalescer=createEventCoalescer(ev=>sent.push(ev),{delayMs:40})
  coalescer.push({type:'chunk',station:'s',key:'j1',thread:'t1',offset:0,delta:'Bon'})
  coalescer.push({type:'chunk',station:'s',key:'j1',thread:'t1',offset:3,delta:'jour'})
  coalescer.push({type:'changed',station:'s',thread:'t1',revision:'r1'})
  coalescer.push({type:'changed',station:'s',thread:'t1',revision:'r2'})
  assert.equal(sent.length,0,'Rafale regroupée avant expiration')
  coalescer.push({type:'job',station:'s',key:'j1',phase:'finished'})
  assert.equal(sent.length,3,'Flush immédiat devant un événement critique')
  assert.equal(sent[0].delta,'Bonjour')
  assert.equal(sent[1].revision,'r2')
  assert.equal(sent[2].type,'job')
  coalescer.close()

  // Exclusion Silenio du cache IndexedDB
  assert.equal(isCacheableThread({id:'a',silenioProtected:true}),false)
  assert.equal(isCacheableThread({id:'a',silenioActiveHandle:true}),false)
  assert.equal(isCacheableThread({id:'a',archived:true}),false)
  assert.equal(isCacheableThread({id:'a',offline:Date.now()}),false)
  assert.equal(isCacheableThread({id:'a',silenioProtected:false}),true)
})

test('SC-009 : WebSocket /bureau/ws multiplexé compressé, découpage 48 Ko non bloquant, ping au repos et révocation',async t=>{
  const {station,port,cookie}=await startPortalFixture(t)
  const store=station.service.store
  const proj=store.project(tempDir(t,'ws-proj-'))
  const ag=store.agent(proj.id,{name:'WS Agent',kind:'local'})
  const th=store.newThread(ag.id,'Fil WS')
  // Créer un gros contenu > 160 Ko pour déclencher le découpage 48 Ko
  for(let i=0;i<25;i++)store.message(th.id,'assistant',`Bloc ${i} : `+'A'.repeat(7000))

  const wsUrl=`ws://127.0.0.1:${port}/bureau/ws`

  // 1. Sécurité : sans cookie -> 401 ; mauvaise Origin -> 403
  await assert.rejects(()=>new Promise((resolve,reject)=>{
    const s=new WebSocket(wsUrl,{headers:{origin}})
    s.once('open',()=>resolve())
    s.once('unexpected-response',(_req,res)=>reject(Object.assign(Error('status '+res.statusCode),{status:res.statusCode})))
    s.once('error',reject)
  }),err=>err.status===401)

  await assert.rejects(()=>new Promise((resolve,reject)=>{
    const s=new WebSocket(wsUrl,{headers:{origin:'https://evil.example',cookie}})
    s.once('open',()=>resolve())
    s.once('unexpected-response',(_req,res)=>reject(Object.assign(Error('status '+res.statusCode),{status:res.statusCode})))
    s.once('error',reject)
  }),err=>err.status===403)

  // 2. Client WS multiplexé réel (observe aussi les trames brutes pour prouver <= 48 Ko et les pings)
  const rawFrames=[]
  const sentFrames=[]
  class InstrumentedWS extends WebSocket {
    constructor(url){
      super(url,{headers:{origin,cookie},perMessageDeflate:true})
      this.on('message',buf=>{rawFrames.push(JSON.parse(buf.toString('utf8')))})
      const origSend=this.send.bind(this)
      this.send=(data,...rest)=>{
        if(typeof data==='string')sentFrames.push(JSON.parse(data))
        return origSend(data,...rest)
      }
    }
  }

  const events=[]
  let liveState=false
  const client=createWsTransport({
    urlFor:()=>wsUrl,
    onEvent:ev=>events.push(ev),
    onStateChange:live=>{liveState=live},
    idlePingMs:1200,
    pongTimeoutMs:1000,
    WebSocketImpl:InstrumentedWS
  })
  t.after(()=>client.stop())
  client.start('',[])

  for(let i=0;i<50&&!liveState;i++)await wait(20)
  assert.equal(liveState,true,'WebSocket connecté')
  for(let i=0;i<50&&!events.some(e=>e.type==='service-ready');i++)await wait(20)
  assert.equal(events[0]?.type,'service-ready')

  // 3. RPC multiplexé avec gros payload > 160 Ko -> découpé en trames <= 48 Ko + événement concurrent
  const bigPromise=client.request('thread',{id:th.id,waitingOffset:0},'',10000)
  station.emit({type:'chunk',key:'live-k',thread:th.id,offset:0,delta:'concurrent'})
  const bigThread=await bigPromise
  assert.equal(bigThread.id,th.id)
  assert.equal(bigThread.messages.length,25)

  const parts=rawFrames.filter(f=>f.t==='part')
  assert.ok(parts.length>=3,`Réponse > 160 Ko doit être fragmentée en >= 3 morceaux (reçu ${parts.length})`)
  assert.ok(parts.every(p=>p.data.length<=WS_PART_BYTES),'Chaque morceau doit respecter <= 48 Ko')
  for(let i=0;i<40&&!events.some(e=>e.type==='chunk'&&e.delta==='concurrent');i++)await wait(20)
  assert.equal(events.some(e=>e.type==='chunk'&&e.delta==='concurrent'),true,'Événement temps réel reçu sur le même socket')

  // 4. Battement au repos uniquement : aucun ping pendant l'activité, puis 1 ping/pong après repos
  assert.equal(sentFrames.filter(f=>f.t==='ping').length,0,'Aucun ping pendant l’activité')
  for(let i=0;i<40&&!rawFrames.some(f=>f.t==='pong');i++)await wait(50)
  assert.ok(sentFrames.some(f=>f.t==='ping'),'Ping envoyé après repos')
  assert.ok(rawFrames.some(f=>f.t==='pong'),'Pong reçu du serveur')

  // 5. Révocation d'appareil ferme immédiatement le WebSocket
  const [device]=(await station.invoke({name:'devices',params:{}},'setup')).devices
  await station.invoke({name:'deviceRevoke',params:{id:device.id}},'setup')
  for(let i=0;i<50&&liveState;i++)await wait(20)
  assert.equal(liveState,false,'Révocation coupe immédiatement le WebSocket')

  // 6. Repli automatique si le serveur refuse l'upgrade WS
  const fallbackClient=createWsTransport({
    urlFor:()=>`ws://127.0.0.1:${port}/bureau/not-ws`,
    WebSocketImpl:class extends WebSocket {
      constructor(url){super(url,{headers:{origin,cookie}})}
    }
  })
  t.after(()=>fallbackClient.stop())
  fallbackClient.start('',[])
  for(let i=0;i<40&&!fallbackClient.isFallbackActive();i++)await wait(25)
  assert.equal(fallbackClient.isFallbackActive(),true,'Repli HTTP+SSE activé après échec upgrade')
})

test('E2E navigateur réel (Chromium) : WSS multiplexé, cache immutable/304, IndexedDB + Silenio et 0 polling au repos',async t=>{
  const dir=tempDir(t,'e2e-mobile-')
  const tls=makeTlsCert(dir)
  let backendPort=0
  const proxyMetrics={httpReqs:[],wsUpgrades:0}
  const front=createHttpsServer(tls,(req,res)=>{
    const rec={method:req.method,url:req.url,status:0,bytes:0}
    const upstream=httpRequest({host:'127.0.0.1',port:backendPort,method:req.method,path:req.url,headers:req.headers},upRes=>{
      rec.status=upRes.statusCode
      res.writeHead(upRes.statusCode,upRes.headers)
      upRes.on('data',c=>{rec.bytes+=c.length})
      upRes.on('end',()=>proxyMetrics.httpReqs.push(rec))
      upRes.pipe(res)
    })
    upstream.on('error',()=>{if(!res.headersSent)res.writeHead(502);res.end()})
    res.on('close',()=>upstream.destroy())
    req.pipe(upstream)
  })
  front.on('upgrade',(req,socket,head)=>{
    proxyMetrics.wsUpgrades++
    const up=netConnect(backendPort,'127.0.0.1',()=>{
      let raw=`${req.method} ${req.url} HTTP/1.1\r\n`
      for(let i=0;i<req.rawHeaders.length;i+=2)raw+=`${req.rawHeaders[i]}: ${req.rawHeaders[i+1]}\r\n`
      raw+='\r\n'
      up.write(raw)
      if(head?.length)up.write(head)
      up.pipe(socket)
      socket.pipe(up)
    })
    up.on('error',()=>socket.destroy())
    socket.on('error',()=>up.destroy())
  })
  await new Promise(resolve=>front.listen(0,'127.0.0.1',resolve))
  t.after(()=>front.close())
  const frontOrigin='https://127.0.0.1:'+front.address().port
  const base=frontOrigin+'/bureau/'

  const station=await startStation({
    dir,
    config:{id:'e2e',label:'E2E Mobile',autoRetention:false,portal:{port:0,origin:frontOrigin,requireSSO:false}}
  })
  t.after(()=>station.stop())
  backendPort=station.portal.address().port

  const store=station.service.store
  const proj=store.project(tempDir(t,'e2e-proj-'))
  const ag=store.agent(proj.id,{name:'Agent Mobile',kind:'local'})
  const th=store.newThread(ag.id,'Fil Mobile')
  store.message(th.id,'user','Bonjour depuis le téléphone')
  store.message(th.id,'assistant','Réponse concise pour mobile.')

  const browser=await chromium.launch({headless:true,...(process.env.CHROME_BIN?{executablePath:process.env.CHROME_BIN}:{})})
  t.after(()=>browser.close())
  const {page}=await pairBrowser(browser,{station,base})
  const meter=trafficMeter()
  meter.attach(page)
  await page.goto(base+'#fil='+th.id)
  await page.waitForSelector('#msg')
  await wait(800)

  const firstLoadBytes=proxyMetrics.httpReqs.reduce((a,r)=>a+r.bytes,0)
  const firstLoadCount=proxyMetrics.httpReqs.length
  assert.ok(proxyMetrics.wsUpgrades>=1,`Connexion WSS attendue (>=1), observée ${proxyMetrics.wsUpgrades}`)

  // Vérifier que IndexedDB bridget-bureau-cache-v1 contient bien l'arbre et le fil
  const idbCounts=await page.evaluate(()=>new Promise(resolve=>{
    const req=indexedDB.open('bridget-bureau-cache-v1',1)
    req.onsuccess=()=>{
      const db=req.result
      const tx=db.transaction(['trees','threads'],'readonly')
      const r1=tx.objectStore('trees').count()
      const r2=tx.objectStore('threads').count()
      tx.oncomplete=()=>resolve({trees:r1.result,threads:r2.result})
    }
    req.onerror=()=>resolve({trees:-1,threads:-1})
  }))
  assert.ok(idbCounts.trees>=1,'Arbre persisté dans IndexedDB')
  assert.ok(idbCounts.threads>=1,'Fil persisté dans IndexedDB')

  // Rechargement : les bundles CSS/JS/app-core sont immuables (0 requête, 0 304)
  proxyMetrics.httpReqs.length=0
  await page.reload({waitUntil:'networkidle'})
  await page.waitForSelector('#msg')
  await wait(600)

  const reloadBytes=proxyMetrics.httpReqs.reduce((a,r)=>a+r.bytes,0)
  const reloadCssJs=proxyMetrics.httpReqs.filter(r=>r.url.includes('app-bundle.css')||r.url.includes('vendor-bundle.js')||r.url.includes('app-core.mjs'))
  const reload304=proxyMetrics.httpReqs.filter(r=>r.status===304)
  assert.equal(reloadCssJs.length,0,'Bundles CSS/JS/app-core immuables ne doivent pas être redemandés au rechargement')
  assert.ok(reload304.length<=2&&proxyMetrics.httpReqs.length<=6||reload304.length>=10,`Rechargement immuable (<=2 304, <=6 req) ou fallback 304 attendu, observé ${reload304.length} 304 / ${proxyMetrics.httpReqs.length} req`)
  assert.ok(reloadBytes<firstLoadBytes*0.05,`Rechargement (${reloadBytes} o) doit être < 5% du premier chargement (${firstLoadBytes} o)`)

  // SC-008 : 0 requête HTTP polling au repos sur 4 secondes quand WSS est actif
  const idleStart=proxyMetrics.httpReqs.length
  await wait(4000)
  const idleReqs=proxyMetrics.httpReqs.slice(idleStart)
  assert.equal(idleReqs.length,0,`0 requête HTTP attendue au repos avec WSS actif, observé: ${JSON.stringify(idleReqs)}`)

  // Vérifier que les événements temps réel arrivent bien par WSS
  store.message(th.id,'assistant','Message temps réel WSS')
  station.emit({type:'changed',station:'e2e',thread:th.id,revision:createHash('sha256').update(randomUUID()).digest('hex')})
  await page.getByText('Message temps réel WSS').waitFor({timeout:5000})

  console.log(JSON.stringify({
    e2eMeasure:{
      wire:meter.report(),
      firstLoadReqs:firstLoadCount,
      firstLoadBytes,
      reloadReqs:proxyMetrics.httpReqs.length,
      reload304Count:reload304.length,
      reloadBytes,
      reloadReductionPct:Number(((1-reloadBytes/firstLoadBytes)*100).toFixed(2)),
      wsUpgrades:proxyMetrics.wsUpgrades,
      idleHttpReqs4s:idleReqs.length,
      idbCounts
    }
  }))
})

test('une miniature impossible ne fait passer aucun original sur les deux liaisons',async t=>{
  const {station,base,cookie}=await startPortalFixture(t)
  const {store,workspace}=station.service
  const proj=store.project(tempDir(t,'preview-'))
  const saved=await workspace.saveBytes(proj,'capture.png',makeLargePng(800,600))
  const source=trafficMeter(),client=trafficMeter()
  const original=workspace.pieceBinary.bind(workspace)
  workspace.pieceBinary=(...args)=>source.read(()=>original(...args))
  workspace.buildThumbnail=async()=>null
  await assert.rejects(station.invoke({name:'piecePreview',params:{id:proj.id,file:saved.id}},'tel'),/Aperçu/)
  const res=await client.read(async()=>{
    const response=await fetch(base+'piece?project='+proj.id+'&file='+saved.id+'&thumb=1',{headers:{cookie}})
    assert.equal(response.ok,false)
    return (await response.arrayBuffer()).byteLength
  })
  assert.ok(res<1024)
  assert.equal(source.report().bytes,0)
  assert.equal(client.report().calls,1)
  assert.equal(allowedRemote('piecePreview'),true)
})

test('le terminal conserve sa position pendant dix secondes hors ligne et reprend une seule fois',async t=>{
  const browser=await chromium.launch({headless:true,...(process.env.CHROME_BIN?{executablePath:process.env.CHROME_BIN}:{})})
  t.after(()=>browser.close())
  const page=await browser.newPage()
  const src=readFileSync(new URL('../renderer/contact-history.mjs',import.meta.url)).toString('base64')
  await page.setContent('<details open data-contact="a"><summary>Fil</summary><div class="contactBody"></div></details>')
  await page.evaluate(async src=>{
    const {mountContactHistory}=await import('data:text/javascript;base64,'+src)
    const panel=document.querySelector('details')
    window.calls=[]
    const timeout=window.setTimeout
    window.setTimeout=(fn,ms,...args)=>ms===2500?(window.tick=fn):timeout(fn,ms,...args)
    const api={subagents:async q=>{
      window.calls.push(q.from||1)
      if(!navigator.onLine)throw Error('Hors ligne')
      const seq=q.from||1
      return {events:[{type:'note',seq,text:seq===1?'Début':'Retour'}],next:seq+1,cursor:'suite',live:true,state:'working'}
    }}
    mountContactHistory(panel,{id:'a',project:'p'},false,()=>true,{
      api,post:()=>({id:'Mac'}),esc:s=>s,wirePublic(){},publishedSteps:rows=>rows.map(r=>r.text).join(' ')
    })
  },src)
  await page.getByText('Début',{exact:false}).first().waitFor({timeout:2000})
  await page.context().setOffline(true)
  for(let i=0;i<4;i++)await page.evaluate(()=>{window.tick()})
  assert.deepEqual(await page.evaluate(()=>window.calls),[1])
  assert.match(await page.locator('.contactBody').innerText(),/Début/)
  await page.context().setOffline(false)
  await page.evaluate(()=>{window.tick()})
  assert.deepEqual(await page.evaluate(()=>window.calls),[1,2])
  assert.match(await page.locator('.contactBody').innerText(),/Début[\s\S]*Retour/)
})
