import {roundMs,percentile,stageSummary} from '../renderer/timings.mjs'
// Traceur local borné (« Rayon X »). N'enregistre jamais de texte de message,
// de jeton, d'adresse personnelle ni de contenu de fichier : uniquement les
// noms d'opérations vérifiés, identifiants techniques de travail et durées mesurées.
import { closeSync, constants, fstatSync, lstatSync, openSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const MAX_SPANS=500
const MAX_JOBS=250
const MAX_FILE_BYTES=2*1024*1024

const privateLog=st=>st.isFile()&&st.uid===process.getuid()&&st.nlink===1&&!(st.mode&0o077)
const timedStages=new Set(['storage','piece','link','response','remoteReceipt','localReceipt','wakeStart','workStart'])
function safeCode(error){
  if(!error)return undefined
  if(typeof error.code==='string'&&/^[A-Za-z0-9_.-]{1,48}$/.test(error.code))return error.code
  if(Number.isInteger(error.status))return 'HTTP_'+error.status
  return 'ERROR'
}

export class Tracer {
  constructor({dir,station='local'}={}){
    this.station=String(station||'local').slice(0,64)
    this.file=dir&&dir!==':memory:'?join(dir,'traces.jsonl'):null
    this.rotated=this.file?this.file+'.1':null
    this.spans=[]
    this.jobs=new Map()
    this.pollCount=0
    this.disabledFile=false
    if(this.file){
      try{this.append('')}catch{this.disabledFile=true}
    }
  }
  append(line){
    // Contrôler le fichier ouvert à chaque écriture. Un remplacement après
    // le démarrage ne doit pas détourner une trace ni modifier les droits.
    const flags=constants.O_WRONLY|constants.O_APPEND|constants.O_CREAT|constants.O_NOFOLLOW|constants.O_NONBLOCK
    const fd=openSync(this.file,flags,0o600)
    try{
      const current=fstatSync(fd)
      if(!privateLog(current)){this.disabledFile=true;return}
      if(!line)return
      if(current.size+Buffer.byteLength(line)<=MAX_FILE_BYTES){
        writeFileSync(fd,line)
        return
      }
      const source=lstatSync(this.file)
      const previous=lstatSync(this.rotated,{throwIfNoEntry:false})
      if(source.dev!==current.dev||source.ino!==current.ino||previous&&!privateLog(previous)){
        this.disabledFile=true
        return
      }
      renameSync(this.file,this.rotated)
      writeFileSync(this.file,line,{flag:'wx',mode:0o600})
    }finally{closeSync(fd)}
  }
  writeLine(record){
    this.spans.push(record)
    if(this.spans.length>MAX_SPANS)this.spans.splice(0,this.spans.length-MAX_SPANS)
    if(!this.file||this.disabledFile)return
    try{
      this.append(JSON.stringify(record)+'\n')
    }catch{/* Une trace locale ne bloque jamais une commande utilisateur. */}
  }
  recordRpc({name,allowedNames=null,remote=false,targetStation='',durationMs,checkpointWaitMs=0,error=null}){
    const rawName=typeof name==='string'?name:''
    const safeName=allowedNames?allowedNames.has(rawName)?rawName:'<unknown>':rawName.replace(/[^A-Za-z0-9_:-]/g,'').slice(0,64)||'<unknown>'
    if(safeName==='changes'&&!error&&roundMs(durationMs)<25){
      this.pollCount++
      return
    }
    this.writeLine({
      ts:Date.now(),
      kind:'rpc',
      station:this.station,
      name:safeName,
      remote:Boolean(remote),
      ...(targetStation?{targetStation:String(targetStation).slice(0,64)}:{}),
      durationMs:roundMs(durationMs),
      ...(checkpointWaitMs>0?{checkpointWaitMs:roundMs(checkpointWaitMs)}:{}),
      ok:!error,
      ...(error?{errorCode:safeCode(error)}:{})
    })
  }
  recordPeer({to,op,name='',durationMs,reused=false,error=null}){
    const cleanName=typeof name==='string'?name.replace(/[^A-Za-z0-9_:-]/g,'').slice(0,64):''
    if(cleanName==='changes'&&!error&&roundMs(durationMs)<25){
      this.pollCount++
      return
    }
    this.writeLine({
      ts:Date.now(),
      kind:'peer',
      station:this.station,
      to:String(to||'').slice(0,64),
      op:String(op||'').slice(0,32),
      ...(cleanName?{name:cleanName}:{}),
      reused:Boolean(reused),
      durationMs:roundMs(durationMs),
      ok:!error,
      ...(error?{errorCode:safeCode(error)}:{})
    })
  }
  recordStage(stage,durationMs,ok=true){
    if(!timedStages.has(stage)||!Number.isFinite(durationMs)||durationMs<0)return
    // Pas d'écriture disque supplémentaire sur le chemin d'envoi.
    this.spans.push({kind:'stage',ts:Date.now(),stage,durationMs:roundMs(durationMs),ok:ok===true})
    if(this.spans.length>MAX_SPANS)this.spans.shift()
  }
  recordSubmission(key,state,{preparationMs,editorMs,queuedMs,rightsMs,statusMs,routingMs,statusAccess,error}){
    if(typeof key!=='string'||!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(key))return
    if(!['queued','choice','submitted','interrupted'].includes(state))return
    this.writeLine({ts:Date.now(),kind:'submission',station:this.station,jobKey:key,state,
      ...(statusAccess===true?{statusAccess:true}:{}),
      ...(Number.isFinite(rightsMs)&&rightsMs>=0?{rightsMs:roundMs(rightsMs)}:{}),
      ...(Number.isFinite(statusMs)&&statusMs>=0?{statusMs:roundMs(statusMs)}:{}),
      ...(Number.isFinite(routingMs)&&routingMs>=0?{routingMs:roundMs(routingMs)}:{}),
      ...(Number.isFinite(preparationMs)&&preparationMs>=0?{preparationMs:roundMs(preparationMs)}:{}),
      ...(Number.isFinite(editorMs)&&editorMs>=0?{editorMs:roundMs(editorMs)}:{}),
      ...(Number.isFinite(queuedMs)&&queuedMs>=0?{queuedMs:roundMs(queuedMs)}:{}),
      ...(error?{errorCode:safeCode(error)}:{})})
  }
  ensureJob(key,now=Date.now()){
    if(!key||typeof key!=='string')return null
    let row=this.jobs.get(key)
    if(!row){
      if(this.jobs.size>=MAX_JOBS)this.jobs.delete(this.jobs.keys().next().value)
      row={
        key:key.slice(0,80),
        station:this.station,
        createdAt:now,
        emittedAt:null,
        acceptedAt:null,
        firstChunkAt:null,
        finishedAt:null,
        phase:'prepared',
        chunkCount:0,
        inspectCount:0,
        lastInspectMs:0
      }
      this.jobs.set(key,row)
    }
    return row
  }
  markJobPhase(key,phase,now=Date.now(),{route,receipt}={}){
    const row=this.ensureJob(key,now)
    if(!row)return null
    row.phase=String(phase||row.phase).slice(0,32)
    if(phase==='emitted'&&!row.emittedAt)row.emittedAt=now
    if(row.emittedAt!=null&&now>=row.emittedAt&&!row.finishedAt){
      // Le dépôt local ne confirme pas la remise. Un reçu relu ne compte qu’une fois.
      const refused=phase==='refused'||phase==='failed'
      if(!row.receiptObserved&&['local','remote'].includes(route)&&
          (phase==='delivered'&&receipt==='recu'||refused)){
        row.receiptObserved=true
        this.recordStage(route==='local'?'localReceipt':'remoteReceipt',now-row.emittedAt,!refused)
      }
      if(!row.workObserved&&phase==='working'){
        row.workObserved=true
        this.recordStage('workStart',now-row.emittedAt)
      }
    }
    if((phase==='accepted'||phase==='working'||phase==='delivered')&&!row.acceptedAt){
      row.acceptedAt=now
    }
    if(['finished','failed','cancelled','refused'].includes(phase)&&!row.finishedAt){
      row.finishedAt=now
      const base=row.emittedAt
      this.writeLine({
        ts:now,
        kind:'job',
        station:this.station,
        jobKey:row.key,
        phase:row.phase,
        ...(base!=null&&row.acceptedAt>=base?{admissionMs:roundMs(row.acceptedAt-base)}:{}),
        ...(base!=null&&row.firstChunkAt>=base?{ttftMs:roundMs(row.firstChunkAt-base)}:{}),
        ...(base!=null&&now>=base?{totalMs:roundMs(now-base)}:{}),
        chunkCount:row.chunkCount,
        inspectCount:row.inspectCount
      })
    }
    return row
  }
  markJobChunk(key,now=Date.now()){
    const row=this.ensureJob(key,now)
    if(!row)return null
    row.chunkCount++
    if(!row.firstChunkAt){
      row.firstChunkAt=now
    }
    return row
  }
  markJobInspect(key,durationMs,now=Date.now()){
    const row=this.ensureJob(key,now)
    if(!row)return null
    row.inspectCount++
    row.lastInspectMs=roundMs(durationMs)
    return row
  }
  recordStall({lagMs,detectedAt=Date.now()}){
    if(!Number.isFinite(lagMs)||lagMs<=0)return
    this.lastStall={detectedAt,lagMs:roundMs(lagMs)}
    this.writeLine({ts:detectedAt,kind:'stall',station:this.station,lagMs:roundMs(lagMs)})
  }
  recordRetention(report){
    this.writeLine({
      ts:Date.now(),
      kind:'retention',
      station:this.station,
      retentionDays:report.retentionDays,
      scannedSteps:report.scannedSteps,
      longestSliceMs:roundMs(report.longestSliceMs),
      cacheDeferred:report.cacheDeferred,
      expiredSteps:report.expiredSteps,
      compactedDelegateJobs:report.compactedDelegateJobs,
      purgedCacheFiles:(report.purgedAgentNames||0)+(report.purgedAgentPids||0),
      durationMs:roundMs(report.durationMs)
    })
  }
  jobSnapshot(key){
    const row=key?this.jobs.get(key):null
    if(!row)return null
    const base=row.emittedAt
    const end=row.finishedAt||Date.now()
    return {
      ...row,
      admissionMs:base!=null&&row.acceptedAt>=base?roundMs(row.acceptedAt-base):null,
      ttftMs:base!=null&&row.firstChunkAt>=base?roundMs(row.firstChunkAt-base):null,
      totalMs:base!=null&&end>=base?roundMs(end-base):null
    }
  }
  snapshot({key=null,limit=60}={}){
    const cap=Math.max(1,Math.min(200,Number(limit)||60))
    const rpcs=this.spans.filter(s=>s.kind==='rpc').map(s=>s.durationMs).sort((a,b)=>a-b)
    const peers=this.spans.filter(s=>s.kind==='peer').map(s=>s.durationMs).sort((a,b)=>a-b)
    const slowestRecent=[...this.spans]
      .filter(s=>s.kind==='rpc'||s.kind==='peer')
      .sort((a,b)=>b.durationMs-a.durationMs)
      .slice(0,5)
      .map(({ts,kind,name,to,durationMs,checkpointWaitMs,ok})=>({ts,kind,name:name||to,durationMs,checkpointWaitMs:checkpointWaitMs||0,ok}))
    return {
      station:this.station,
      now:Date.now(),
      summary:{
        stages:stageSummary(this.spans),
        rpcCount:rpcs.length,
        rpcP50Ms:percentile(rpcs,0.5),
        rpcP95Ms:percentile(rpcs,0.95),
        rpcP99Ms:rpcs.length?percentile(rpcs,0.99):null,
        peerP95Ms:peers.length?percentile(peers,0.95):null,
        peerP99Ms:peers.length?percentile(peers,0.99):null,
        peerCount:peers.length,
        peerP50Ms:percentile(peers,0.5),
        pollCount:this.pollCount,
        lastStall:this.lastStall||null,
        slowestRecent
      },
      job:this.jobSnapshot(key),
      recent:this.spans.slice(-cap).reverse()
    }
  }
}
