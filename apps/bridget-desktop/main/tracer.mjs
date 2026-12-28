// Traceur local borné (« Rayon X »). N'enregistre jamais de texte de message,
// de jeton, d'adresse personnelle ni de contenu de fichier : uniquement les
// noms d'opérations vérifiés, identifiants techniques de travail et durées mesurées.
import { appendFileSync, chmodSync, existsSync, lstatSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const MAX_SPANS=500
const MAX_JOBS=250
const MAX_FILE_BYTES=2*1024*1024

function roundMs(value){
  const n=Number(value)
  return Number.isFinite(n)&&n>=0?Math.round(n*10)/10:0
}
function percentile(sorted,p){
  if(!sorted.length)return 0
  const idx=Math.min(sorted.length-1,Math.max(0,Math.ceil(sorted.length*p)-1))
  return roundMs(sorted[idx])
}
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
      try{
        if(!existsSync(this.file))writeFileSync(this.file,'',{mode:0o600})
        else{
          const st=lstatSync(this.file)
          if(!st.isFile()||st.isSymbolicLink())this.disabledFile=true
          else chmodSync(this.file,0o600)
        }
      }catch{this.disabledFile=true}
    }
  }
  writeLine(record){
    this.spans.push(record)
    if(this.spans.length>MAX_SPANS)this.spans.splice(0,this.spans.length-MAX_SPANS)
    if(!this.file||this.disabledFile)return
    try{
      const line=JSON.stringify(record)+'\n'
      const st=statSync(this.file,{throwIfNoEntry:false})
      if(st&&st.size+Buffer.byteLength(line)>MAX_FILE_BYTES){
        renameSync(this.file,this.rotated)
        writeFileSync(this.file,line,{mode:0o600})
        return
      }
      appendFileSync(this.file,line,{mode:0o600})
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
  recordSubmission(key,state,{preparationMs,editorMs,queuedMs,error}){
    if(typeof key!=='string'||!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(key))return
    if(!['queued','choice','submitted','interrupted'].includes(state))return
    this.writeLine({ts:Date.now(),kind:'submission',station:this.station,jobKey:key,state,
      preparationMs:roundMs(preparationMs),
      ...(Number.isFinite(editorMs)?{editorMs:roundMs(editorMs)}:{}),
      ...(Number.isFinite(queuedMs)?{queuedMs:roundMs(queuedMs)}:{}),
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
  markJobPhase(key,phase,now=Date.now()){
    const row=this.ensureJob(key,now)
    if(!row)return null
    row.phase=String(phase||row.phase).slice(0,32)
    if(phase==='emitted'&&!row.emittedAt)row.emittedAt=now
    if((phase==='accepted'||phase==='working'||phase==='delivered')&&!row.acceptedAt){
      row.acceptedAt=now
      if(!row.emittedAt)row.emittedAt=row.createdAt
    }
    if(['finished','failed','cancelled','refused'].includes(phase)&&!row.finishedAt){
      row.finishedAt=now
      const base=row.emittedAt||row.createdAt
      this.writeLine({
        ts:now,
        kind:'job',
        station:this.station,
        jobKey:row.key,
        phase:row.phase,
        ...(row.acceptedAt?{admissionMs:roundMs(row.acceptedAt-base)}:{}),
        ...(row.firstChunkAt?{ttftMs:roundMs(row.firstChunkAt-base)}:{}),
        totalMs:roundMs(now-base),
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
      if(!row.emittedAt)row.emittedAt=row.createdAt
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
    const base=row.emittedAt||row.createdAt
    const end=row.finishedAt||Date.now()
    return {
      ...row,
      admissionMs:row.acceptedAt?roundMs(row.acceptedAt-base):null,
      ttftMs:row.firstChunkAt?roundMs(row.firstChunkAt-base):null,
      totalMs:base?roundMs(end-base):null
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
        rpcCount:rpcs.length,
        rpcP50Ms:percentile(rpcs,0.5),
        rpcP95Ms:percentile(rpcs,0.95),
        peerCount:peers.length,
        peerP50Ms:percentile(peers,0.5),
        pollCount:this.pollCount,
        slowestRecent
      },
      job:this.jobSnapshot(key),
      recent:this.spans.slice(-cap).reverse()
    }
  }
}
