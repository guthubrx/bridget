import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, rmSync, realpathSync, utimesSync, linkSync, symlinkSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import { startStation } from '../main/server.mjs'
import { provision } from '../main/peers.mjs'
import { Tracer } from '../main/tracer.mjs'
import { runRetention, storageStatus } from '../main/retention.mjs'
import { Store } from '../main/store.mjs'
import { allowedRemote } from '../main/network.mjs'
import { buildParcel, stageParcel } from '../main/parcel.mjs'
import { prose, proseCacheStats, clearProseCache } from '../renderer/prose.mjs'

const origin='https://bureau.example.test'

function tempDir(t,prefix='lot1-'){
  const dir=realpathSync(mkdtempSync(join(tmpdir(),prefix)))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  return dir
}

test('parité des nouvelles commandes diagnostics et storageMaintenance entre preload.cjs et network.mjs',()=>{
  const preloadSrc=readFileSync(new URL('../preload.cjs',import.meta.url),'utf8')
  for(const cmd of ['diagnostics','storageMaintenance']){
    assert.ok(preloadSrc.includes("'"+cmd+"'"),cmd+' doit figurer dans preload.cjs')
    assert.equal(allowedRemote(cmd),true,cmd+' doit être autorisée à distance dans network.mjs')
  }
})

test('flux SSE GET /bureau/events : sécurité, zéro fuite terminal, changement local immédiat, révocation et arrêt propre',async t=>{
  const dir=tempDir(t,'sse-local-')
  const station=await startStation({
    dir,
    config:{id:'atelier',label:'Atelier',autoRetention:false,portal:{port:0,origin,requireSSO:false}}
  })
  t.after(()=>station.stop())
  const base='http://127.0.0.1:'+station.portal.address().port+'/bureau/'

  // Non associé -> 401
  const unauth=await fetch(base+'events')
  assert.equal(unauth.status,401)

  // Associer un appareil
  const {code}=await station.invoke({name:'deviceCode',params:{}},'tel')
  const paired=await fetch(base+'pair',{
    method:'POST',
    redirect:'manual',
    headers:{origin,'content-type':'application/x-www-form-urlencoded'},
    body:new URLSearchParams({code,name:'Mon téléphone'})
  })
  const cookie=paired.headers.get('set-cookie').split(';')[0]
  const [device]=(await station.invoke({name:'devices',params:{}},'tel')).devices

  // HEAD /bureau/events ne doit jamais laisser de flux ouvert
  const headRes=await fetch(base+'events',{method:'HEAD',headers:{cookie}})
  assert.equal(headRes.status,200)
  assert.equal(await headRes.text(),'')

  // Poste inconnu -> 400 avant tout en-tête 200 SSE
  const badStation=await fetch(base+'events?station=inconnu',{headers:{cookie}})
  assert.equal(badStation.status,400)

  // Ouvrir le flux SSE authentifié
  const ac=new AbortController()
  t.after(()=>ac.abort())
  const res=await fetch(base+'events',{headers:{cookie},signal:ac.signal})
  assert.equal(res.status,200)
  assert.match(res.headers.get('content-type')||'',/text\/event-stream/)
  assert.equal(res.headers.get('x-accel-buffering'),'no')

  const reader=res.body.getReader()
  const decoder=new TextDecoder()
  let buf=''
  const events=[]
  let closed=false
  const pump=(async()=>{
    try{
      while(true){
        const {done,value}=await reader.read()
        if(done){closed=true;break}
        buf+=decoder.decode(value,{stream:true})
        let idx
        while((idx=buf.indexOf('\n\n'))>=0){
          const frame=buf.slice(0,idx)
          buf=buf.slice(idx+2)
          for(const line of frame.split('\n')){
            if(line.startsWith('data: '))events.push(JSON.parse(line.slice(6)))
          }
        }
      }
    }catch{closed=true}
  })()

  for(let i=0;i<30&&!events.length;i++)await wait(10)
  assert.equal(events[0]?.type,'service-ready')
  assert.equal(events[0]?.station,'atelier')

  // B1 : un événement terminal ne doit JAMAIS franchir le flux SSE
  station.emit({type:'terminal',id:'term-1',data:'SECRET_SHELL_OUTPUT'})
  station.emit({type:'closing'})

  // Émettre un chunk légitime et vérifier la latence < 150 ms
  const t0=performance.now()
  station.emit({type:'chunk',key:'job-1',thread:'th-1',text:'Bonjour en direct'})
  while(!events.some(e=>e.type==='chunk')&&performance.now()-t0<500)await wait(5)
  const latency=performance.now()-t0
  assert.ok(latency<150,`Latence SSE attendue < 150 ms, observée ${latency.toFixed(1)} ms`)
  assert.equal(events.some(e=>e.type==='terminal'||e.type==='closing'),false,'Aucun événement terminal/closing sur SSE')

  // B2 : une modification locale sur le poste pousse immédiatement un événement changed sur le flux SSE
  const store=station.service.store
  const proj=store.project(dir)
  const ag=store.agent(proj.id,{name:'Local',kind:'local'})
  const th=await station.invoke({name:'newThread',params:{agent:ag.id}})
  await station.invoke({name:'draft',params:{id:th.id,version:0,text:'Brouillon local'}})
  for(let i=0;i<30&&!events.some(e=>e.type==='changed'&&e.thread===th.id);i++)await wait(10)
  assert.equal(events.some(e=>e.type==='changed'&&e.thread===th.id),true,'Modification locale poussée avec thread exact')

  // Révoquer l'appareil coupe immédiatement le flux SSE
  await station.invoke({name:'deviceRevoke',params:{id:device.id}},'tel')
  for(let i=0;i<40&&!closed;i++)await wait(10)
  assert.equal(closed,true,'Le flux SSE doit se fermer dès révocation de l’appareil.')
  await pump
})

test('relais SSE inter-postes mTLS à la demande, keep-alive lectures longues et arrêt propre avec flux ouverts',async t=>{
  const dirA=tempDir(t,'peer-a-'),dirB=tempDir(t,'peer-b-')
  const certA=provision(dirA,'alpha'),certB=provision(dirB,'beta')
  writeFileSync(join(dirA,'pairs','beta.pem'),readFileSync(certB),{mode:0o600})
  writeFileSync(join(dirB,'pairs','alpha.pem'),readFileSync(certA),{mode:0o600})

  const net=await import('node:net')
  const freePort=()=>new Promise(resolve=>{
    const s=net.createServer()
    s.listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(()=>resolve(p))})
  })
  const portA=await freePort(),portB=await freePort()

  const stationA=await startStation({
    dir:dirA,
    config:{
      id:'alpha',label:'Alpha',bind:'127.0.0.1',port:portA,autoRetention:false,
      portal:{port:0,origin,requireSSO:false},
      peers:[{id:'beta',label:'Beta',address:'127.0.0.1',port:portB}]
    }
  })
  const stationB=await startStation({
    dir:dirB,
    config:{
      id:'beta',label:'Beta',bind:'127.0.0.1',port:portB,autoRetention:false,
      peers:[{id:'alpha',label:'Alpha',address:'127.0.0.1',port:portA}]
    }
  })
  t.after(async()=>{await stationA.stop();await stationB.stop()})

  // Deux lectures successives vers beta réutilisent le pool keep-alive (reused === true sur la 2e)
  await stationA.invoke({name:'tree',params:{},station:'beta'},'tel')
  await wait(20)
  const projectB=stationB.service.store.project(dirB)
  const diagB=await stationA.invoke({name:'diagnostics',params:{versionProject:projectB.id},station:'beta'},'tel')
  assert.equal(diagB.runningBuild,null)
  assert.equal(diagB.desktop.id,'beta')
  assert.match(diagB.desktop.version,/^[0-9]+[.][0-9]+[.][0-9]+$/)
  const diagA=await stationA.invoke({name:'diagnostics',params:{}})
  const peerSpans=diagA.recent.filter(s=>s.kind==='peer'&&s.to==='beta')
  assert.ok(peerSpans.length>=2)
  assert.equal(peerSpans.some(s=>s.reused===true),true,'La connexion TLS keep-alive doit être réutilisée sur la seconde lecture')

  // S'abonner au flux SSE de beta à travers le portail de alpha
  const base='http://127.0.0.1:'+stationA.portal.address().port+'/bureau/'
  const {code}=await stationA.invoke({name:'deviceCode',params:{}},'tel')
  const paired=await fetch(base+'pair',{
    method:'POST',redirect:'manual',
    headers:{origin,'content-type':'application/x-www-form-urlencoded'},
    body:new URLSearchParams({code,name:'Tablette'})
  })
  const cookie=paired.headers.get('set-cookie').split(';')[0]
  const res=await fetch(base+'events?station=beta',{headers:{cookie}})
  assert.equal(res.status,200)
  const reader=res.body.getReader()
  const decoder=new TextDecoder()
  let buf=''
  const events=[]
  let streamEnded=false
  const pump=(async()=>{
    try{
      while(true){
        const {done,value}=await reader.read()
        if(done){streamEnded=true;break}
        buf+=decoder.decode(value,{stream:true})
        let idx
        while((idx=buf.indexOf('\n\n'))>=0){
          const frame=buf.slice(0,idx)
          buf=buf.slice(idx+2)
          for(const line of frame.split('\n'))if(line.startsWith('data: '))events.push(JSON.parse(line.slice(6)))
        }
      }
    }catch{streamEnded=true}
  })()

  for(let i=0;i<50&&!events.some(e=>e.type==='service-ready');i++)await wait(15)
  assert.equal(events[0]?.station,'beta')

  // B1 : un événement terminal sur Beta ne traverse jamais le relais mTLS
  stationB.emit({type:'terminal',id:'t-beta',data:'PRIVÉ'})
  stationB.emit({type:'chunk',key:'job-beta',thread:'th-beta',text:'Flux depuis Beta'})
  for(let i=0;i<50&&!events.some(e=>e.type==='chunk');i++)await wait(10)
  assert.equal(events.some(e=>e.type==='terminal'),false)
  const relayed=events.find(e=>e.type==='chunk')
  assert.equal(relayed?.station,'beta')
  assert.equal(relayed?.text,'Flux depuis Beta')

  // B3 : arrêter stationA puis stationB pendant que le flux SSE relayé est ouvert ne doit jamais bloquer
  const stopStart=performance.now()
  await stationA.stop()
  await stationB.stop()
  assert.ok(performance.now()-stopStart<2000,'Arrêt propre en moins de 2 s malgré flux SSE relayé ouvert')
  await pump
  assert.equal(streamEnded,true)
})

test('rétention SQLite, exclusions B10, transfert parcel intact et protection des marqueurs MCP vivants',async t=>{
  const dir=tempDir(t,'ret-')
  const cacheRoot=join(dir,'cache')
  const namesDir=join(cacheRoot,'agent-names')
  const pidsDir=join(cacheRoot,'agent-pids')
  mkdirSync(namesDir,{recursive:true,mode:0o700})
  mkdirSync(pidsDir,{recursive:true,mode:0o700})

  const store=new Store(join(dir,'desktop.db'))
  t.after(()=>store.close())

  assert.equal(store.db.prepare('PRAGMA synchronous').get().synchronous,2)
  assert.equal(store.db.prepare('PRAGMA auto_vacuum').get().auto_vacuum,2)

  const p=store.project(dir)
  const contactAddr=randomUUID()
  const a=store.agent(p.id,{name:'Pilote',kind:'contact',address:contactAddr})
  const th=store.newThread(a.id,'Conversation précieuse')
  const now=Date.now()
  const tenDaysAgo=now-10*86400*1000

  // Messages humains et réponses assistant anciens -> 100 % conservés
  const mUserId=store.message(th.id,'user','Question importante il y a 10 jours',{time:tenDaysAgo})
  const mAsstId=store.message(th.id,'assistant','Réponse finale livrée il y a 10 jours',{time:tenDaysAgo+1000})

  let bigNoise=''
  for(let i=0;i<2500;i++)bigNoise+=randomUUID()

  // 1) Étape ancienne lourde ordinaire -> DOIT expirer
  store.history.saveStep(th.id,'turn-old',{
    ref:'step-heavy',position:1,time:tenDaysAgo,kind:'command',status:'completed',label:'Build lourd',
    detail:{output:bigNoise}
  })
  // 2) Étape ancienne assistant_message (récit B10) -> NE DOIT JAMAIS expirer
  store.history.saveStep(th.id,'turn-old',{
    ref:'step-story',position:2,time:tenDaysAgo,kind:'assistant_message',status:'completed',label:'Récit',
    detail:{text:bigNoise+'-story'}
  })
  // 3) Étape ancienne html_render (visuel B10) -> NE DOIT JAMAIS expirer
  store.history.saveStep(th.id,'turn-old',{
    ref:'step-html',position:3,time:tenDaysAgo,kind:'dynamic_tool',status:'completed',label:'t3-code.html_render',
    detail:{html:bigNoise+'-html'}
  })
  // 4) Étape ancienne de délégation Bridget (preuve anchors.mjs B10) -> NE DOIT JAMAIS expirer
  store.history.saveStep(th.id,'turn-old',{
    ref:'step-deleg',position:4,time:tenDaysAgo,kind:'dynamic_tool',status:'completed',label:'mcp__bridget__bridget_auto_delegate',
    detail:{input:'{"request_id":"req-1"}',output:bigNoise+'-deleg'}
  })
  // 5) Étape récente lourde -> NE DOIT PAS expirer
  store.history.saveStep(th.id,'turn-recent',{
    ref:'step-recent',position:1,time:now-1000,kind:'command',status:'completed',label:'Build récent',
    detail:{output:bigNoise+'-recent'}
  })

  // Sous-agent délégué terminé il y a 10 jours avec gros journal events -> ligne jobs préservée, events compacté à []
  const delegateKey=randomUUID()
  store.run(`INSERT INTO jobs(key,thread,project,kind,phase,payload,started,ended,task,result,events) VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
    delegateKey,th.id,p.id,'delegate','finished',JSON.stringify({target:a.id,name:'Sous-agent',question:'sous-tache'}),
    tenDaysAgo,tenDaysAgo+5000,randomUUID(),mAsstId,JSON.stringify([{type:'tool',text:'gros journal'}]))

  // Marqueurs typés MCP (format réel AgentPidMarker + proof-<sha256>.json + active-*)
  const deadInst=randomUUID(),liveInst=randomUUID()
  const deadName=join(namesDir,'instance-'+deadInst)
  const deadProof=join(namesDir,'proof-'+createHash('sha256').update(deadInst).digest('hex')+'.json')
  const deadPidFile=join(pidsDir,'999991')
  const liveName=join(namesDir,'instance-'+liveInst)
  const liveProof=join(namesDir,'proof-'+createHash('sha256').update(liveInst).digest('hex')+'.json')
  const livePidFile=join(pidsDir,String(process.pid))
  const activeMarker=join(namesDir,'active-preserve-me')

  writeFileSync(deadName,'dead-agent')
  writeFileSync(deadProof,'{"instance_id":"'+deadInst+'"}')
  writeFileSync(deadPidFile,JSON.stringify({pid:999991,birth:100,instance_id:deadInst,name_file:deadName}))
  writeFileSync(liveName,'live-agent')
  writeFileSync(liveProof,'{"instance_id":"'+liveInst+'"}')
  writeFileSync(livePidFile,JSON.stringify({pid:process.pid,birth:200,instance_id:liveInst,name_file:liveName}))
  writeFileSync(activeMarker,'keep')

  const oldDate=new Date(tenDaysAgo)
  for(const f of [deadName,deadProof,deadPidFile,liveName,liveProof,livePidFile,activeMarker])utimesSync(f,oldDate,oldDate)

  const beforeStatus=storageStatus(store,{cacheRoot})
  assert.equal(beforeStatus.eligibleDelegateJobs,1)

  const result=await runRetention(store,{days:7,cacheRoot,manual:true})
  assert.equal(result.lastRun.expiredSteps,1,'Seule step-heavy doit expirer (les 3 étapes protégées B10 et la récente restent intactes)')
  assert.equal(result.lastRun.compactedDelegateJobs,1)
  assert.equal(result.lastRun.purgedAgentPids,1)
  assert.equal(result.lastRun.purgedAgentNames,2) // deadName + deadProof

  // 100 % des messages intacts
  const msgs=store.all('SELECT id,body FROM messages WHERE thread=? ORDER BY id',th.id)
  assert.equal(msgs.length,2)
  assert.equal(msgs[0].id,mUserId)
  assert.equal(msgs[1].body,'Réponse finale livrée il y a 10 jours')

  // La ligne jobs déléguée existe toujours (B9), seul son events est vidé
  const keptJob=store.job(delegateKey)
  assert.ok(keptJob,'La ligne jobs doit être préservée pour anchors.mjs et unicité des clés')
  assert.deepEqual(keptJob.events,[])

  // L'étape lourde ancienne affiche la notice française ; le récit, html_render et la délégation sont intacts
  const stepsOld=store.history.steps({id:th.id,turn:'turn-old'}).rows
  const detailByRef=idx=>store.history.detail({id:th.id,event:stepsOld[idx].id})
  assert.equal(detailByRef(0).expired,true)
  assert.match(detailByRef(0).notice,/purgée automatiquement/)
  assert.ok(detailByRef(1).text.endsWith('-story'))
  assert.ok(detailByRef(2).html.endsWith('-html'))
  assert.ok(detailByRef(3).output.endsWith('-deleg'))

  // Transfert buildParcel + stageParcel réussit à 100 % après purge (vérification d'empreinte SHA-256 des outputs)
  const parcelFile=join(dir,'agent.parcel')
  const stageDir=join(dir,'staged')
  const meta={id:randomUUID(),agent:a.id,generation:1,kind:a.kind,address:a.address,mode:'same',destination:randomUUID(),threads:1,files:0}
  const built=await buildParcel({store,workspace:{dir:join(dir,'pieces')}},meta,parcelFile)
  await stageParcel({...meta,...built},parcelFile,stageDir)

  // Les caches vivants et les fichiers active-* sont intacts ; les morts sont retirés
  assert.equal(existsSync(deadPidFile),false)
  assert.equal(existsSync(deadName),false)
  assert.equal(existsSync(deadProof),false)
  assert.equal(existsSync(livePidFile),true)
  assert.equal(existsSync(liveName),true)
  assert.equal(existsSync(liveProof),true)
  assert.equal(existsSync(activeMarker),true)
})

test('traceur Rayon X : capture TTFT, durée totale, filtrage des noms inconnus, rotation à 2 Mio et zéro fuite privée',t=>{
  const dir=tempDir(t,'trace-')
  const tracer=new Tracer({dir,station:'monordinateur'})
  const allowed=new Set(['thread','send','changes'])
  const key='job-secret-test'
  tracer.markJobPhase(key,'emitted',1000)
  tracer.markJobPhase(key,'accepted',1120)
  tracer.markJobChunk(key,1450)
  tracer.markJobChunk(key,1600)
  tracer.markJobInspect(key,12.4,1700)
  tracer.markJobPhase(key,'finished',2300)
  tracer.recordRpc({name:'thread',allowedNames:allowed,remote:true,durationMs:6.8,checkpointWaitMs:1.2})
  tracer.recordRpc({name:'changes',allowedNames:allowed,remote:true,durationMs:1.1})
  tracer.recordRpc({name:'Bonjour secret-token injecté',allowedNames:allowed,remote:true,durationMs:2.5})

  const snap=tracer.snapshot({key})
  assert.equal(snap.job.admissionMs,120)
  assert.equal(snap.job.ttftMs,450)
  assert.equal(snap.job.totalMs,1300)
  assert.equal(snap.job.chunkCount,2)
  assert.equal(snap.summary.pollCount,1,'changes rapide est agrégé hors de l’anneau des spans')
  assert.equal(snap.recent[0].name,'<unknown>','Un nom RPC non déclaré ne fuit jamais dans les traces')

  // Déclencher la rotation à 2 Mio (> 2 097 152 octets)
  for(let i=0;i<22000;i++){
    tracer.recordRpc({name:'thread',allowedNames:allowed,targetStation:'cartae-station-benchmark',durationMs:i%15})
  }
  assert.equal(existsSync(join(dir,'traces.jsonl')),true)
  assert.equal(existsSync(join(dir,'traces.jsonl.1')),true)
  for(const f of ['traces.jsonl','traces.jsonl.1']){
    const content=readFileSync(join(dir,f),'utf8')
    assert.doesNotMatch(content,/Bonjour|secret-token/i)
  }
})

test('cache LRU prose() : sur 250 messages, un 251e message évite 250 recalculs Markdown (< 16 ms)',()=>{
  clearProseCache()
  const messages=Array.from({length:250},(_,i)=>
    `### Réponse numéro ${i}\n\nVoici un bloc de code vérifié :\n\`\`\`js\nexport const step${i} = async () => ({ ok: true, index: ${i} })\n\`\`\`\n- Point A\n- Point B`)
  for(const body of messages)prose(body,{hasFiles:false})
  const afterInitial=proseCacheStats()
  assert.equal(afterInitial.size,250)
  assert.equal(afterInitial.misses,250)

  const t0=performance.now()
  for(const body of messages)prose(body,{hasFiles:false})
  prose('### Nouveau message 251\n\nTexte **frais** ajouté en fin de conversation.',{hasFiles:false})
  const elapsed=performance.now()-t0
  const afterIncremental=proseCacheStats()
  assert.equal(afterIncremental.hits-afterInitial.hits,250,'Les 250 messages existants doivent être servis par le cache')
  assert.equal(afterIncremental.misses-afterInitial.misses,1,'Seul le nouveau message est mis en forme')
  assert.ok(elapsed<16,`Re-rendu des 250 messages + 1 nouveau attendu < 16 ms, observé ${elapsed.toFixed(2)} ms`)
})

test('les délais de préparation et de file ont la même clé, sans texte ni chemin',()=>{
  const tracer=new Tracer({dir:':memory:'}),key=randomUUID()
  const details={editorMs:40,preparationMs:10,text:'Ne jamais conserver ce texte',path:'/privé/image.png'}
  tracer.recordSubmission(key,'queued',details)
  tracer.recordSubmission(key,'submitted',{preparationMs:80,queuedMs:700,rightsMs:33,statusMs:20,routingMs:'privé',statusAccess:true})
  assert.equal(tracer.spans.at(-1).statusAccess,true)
  const {rightsMs,statusMs,routingMs}=tracer.spans.at(-1)
  assert.deepEqual([rightsMs,statusMs,routingMs],[33,20,undefined])
  tracer.recordSubmission('clé invalide','submitted',details)
  assert.deepEqual(tracer.spans.map(r=>[r.jobKey,r.state,r.editorMs,r.preparationMs,r.queuedMs]),
    [[key,'queued',40,10,undefined],[key,'submitted',undefined,80,700]])
  assert.doesNotMatch(JSON.stringify(tracer.spans),/privé|conserver|invalide/)
})

test('les centiles distinguent les mesures des échecs et des valeurs absentes',()=>{
  const tracer=new Tracer({dir:':memory:'})
  for(let n=100;n>0;n--)tracer.recordStage('storage',n)
  tracer.recordStage('storage',4000,false)
  tracer.recordStage('storage',NaN)
  tracer.recordStage('storage',-1)
  tracer.recordStage('confidentiel',5)
  tracer.recordSubmission(randomUUID(),'interrupted',{editorMs:18,preparationMs:250})
  const snap=tracer.snapshot()
  assert.deepEqual(snap.summary.stages.storage,{count:100,failed:1,p50Ms:50,p95Ms:95,p99Ms:99})
  assert.deepEqual(snap.summary.stages.preparation,{count:0,failed:1,p50Ms:null,p95Ms:null,p99Ms:null})
  assert.equal(snap.summary.stages.editor.p99Ms,18)
  assert.equal(snap.summary.stages.queue,undefined)
  assert.doesNotMatch(JSON.stringify(snap),/confidentiel/)
})

test('un reçu vu seulement après réouverture ne donne pas une fausse admission instantanée',()=>{
  const tracer=new Tracer(),key=randomUUID()
  tracer.markJobPhase(key,'working',1000)
  tracer.markJobPhase(key,'finished',1600)
  const snap=tracer.snapshot({key})
  assert.equal(snap.job.admissionMs,null)
  assert.equal(snap.job.totalMs,null)
  assert.equal(snap.summary.stages.admission,undefined)
})

test('une rafale sans pause déclenche une lecture bornée et garde le dernier changement sans chevauchement',async t=>{
  const {refreshBatch}=await import('../renderer/timings.mjs')
  t.mock.timers.enable({apis:['setTimeout']})
  const events=[],release=Promise.withResolvers()
  let running=0,peak=0
  const changed=refreshBatch(async batch=>{
    peak=Math.max(peak,++running)
    events.push(batch)
    if(events.length===1)await release.promise
    running--
  })
  for(let n=0;n<50;n++){
    changed(n===1||n===49,n*20)
    t.mock.timers.tick(20)
  }
  assert.deepEqual(events,[{thread:true,start:0}])
  release.resolve()
  await new Promise(resolve=>setImmediate(resolve))
  t.mock.timers.tick(100)
  assert.equal(peak,1)
  assert.equal(events.length,2)
  assert.equal(events[1].thread,true)
  assert.ok(events[1].start<=100)
  t.mock.timers.reset()
})

test('la copie locale, le reçu distant et le début du travail ont des mesures distinctes',()=>{
  const tracer=new Tracer(),key=randomUUID()
  tracer.markJobPhase(key,'emitted',1000)
  tracer.markJobPhase(key,'delivered',1020,{route:'remote',receipt:'stored'})
  assert.equal(tracer.snapshot().summary.stages.remoteReceipt,undefined)
  tracer.markJobPhase(key,'delivered',1340,{route:'remote',receipt:'recu'})
  tracer.markJobPhase(key,'delivered',1400,{route:'remote',receipt:'recu'})
  tracer.markJobPhase(key,'working',1420)
  tracer.markJobPhase(key,'working',1500)
  const local=randomUUID()
  tracer.markJobPhase(local,'emitted',1800)
  tracer.markJobPhase(local,'delivered',1930,{route:'local',receipt:'recu'})
  const detached=randomUUID()
  tracer.markJobPhase(detached,'delivered',1940,{route:'local',receipt:'recu'})
  const stages=tracer.snapshot().summary.stages
  assert.deepEqual(stages.remoteReceipt,{count:1,failed:0,p50Ms:340,p95Ms:340,p99Ms:340})
  assert.equal(stages.localReceipt.count,1)
  assert.equal(stages.localReceipt.p99Ms,130)
  assert.equal(stages.workStart.p95Ms,420)
})

test('cinquante changements en une seconde ne repoussent jamais la première lecture et limitent le nombre de lectures',async t=>{
  const {refreshBatch}=await import('../renderer/timings.mjs')
  t.mock.timers.enable({apis:['setTimeout']})
  const starts=[]
  let now=0
  const notify=refreshBatch(async()=>starts.push(now))
  for(let n=0;n<50;n++){
    notify(true,now)
    now+=20
    t.mock.timers.tick(20)
    await new Promise(resolve=>setImmediate(resolve))
  }
  assert.equal(starts[0],100)
  assert.equal(starts.at(-1),1000)
  assert.equal(starts.length,10)
})

test('après le repos, une rafale de messages vérifie les reçus ensemble sans attendre le prochain tour',async t=>{
  const dir=tempDir(t,'recu-')
  t.mock.timers.enable({apis:['setTimeout']})
  const station=await startStation({dir,config:{id:'atelier',label:'Atelier',autoRetention:false}})
  try{
    const {store:s,bridge,actions}=station.service
    const p=s.project(dir),address=randomUUID()
    s.editProject(p.id,{settings:{bridget:true}})
    const a=s.agent(p.id,{name:'Atelier',kind:'contact',address})
    const sent=[],reads=[],owner=randomUUID()
    s.setPref('owner:'+p.identity,owner)
    bridge.session=async()=>({})
    bridge.cursor=async()=>null
    bridge.journal=undefined
    const bodies=new Map()
    bridge.directory=async()=>[{address}]
    bridge.call=async(project,name,args)=>{
      assert.equal(project.id,p.id)
      if(name==='bridget_send'){
        sent.push(args.id)
        bodies.set(args.id,args.body)
        return {id:args.id,status:'stored'}
      }
      assert.equal(name,'bridget_ledger')
      reads.push(project.id)
      return {messages:sent.map(id=>({id,from:owner,to:address,body:bodies.get(id),delivery_status:'recu'}))}
    }
    for(let i=0;i<12;i++){
      const f=s.newThread(a.id,'Essai')
      await actions.send({key:randomUUID(),thread:f.id,target:f.target,version:f.version,text:'Essai '+i})
    }
    assert.equal(sent.length,12)
    assert.equal(reads.length,0)
    t.mock.timers.tick(100)
    await new Promise(resolve=>setImmediate(resolve))
    assert.equal(reads.length,1)
    assert.ok(sent.every(id=>s.job(id).details.receipt==='recu'))
    t.mock.timers.tick(16000)
    await new Promise(resolve=>setImmediate(resolve))
    assert.equal(reads.length,1)
    assert.equal(sent.length,12)
  }finally{t.mock.timers.reset();await station.stop()}
})

for(const kind of ['lien physique','lien remplacé','rotation étrangère'])test('traces privées, '+kind+' préservé sans bloquer la mesure',t=>{
  const dir=mkdtempSync(join(tmpdir(),'bureau-traces-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const log=join(dir,'traces.jsonl'),other=join(dir,'autre')
  writeFileSync(other,'Conserver',{mode:0o640})
  const mode=statSync(other).mode
  if(kind==='lien physique')linkSync(other,log)
  const tracer=new Tracer({dir})
  if(kind==='lien remplacé'){
    rmSync(log)
    symlinkSync(other,log)
  }
  if(kind==='rotation étrangère'){
    symlinkSync(other,log+'.1')
    writeFileSync(log,Buffer.alloc(2*1024*1024))
  }
  tracer.recordRpc({name:'thread',durationMs:37})
  assert.equal(tracer.snapshot().summary.rpcCount,1)
  assert.equal(statSync(other).mode,mode)
  assert.equal(readFileSync(other,'utf8'),'Conserver')
  if(kind==='rotation étrangère')assert.equal(realpathSync(log+'.1'),realpathSync(other))
})
