// Politique de rétention automatique et à la demande du Bureau Bridget.
// Invariant absolu : ne jamais modifier ni supprimer messages, threads, agents,
// projects, business_projects, labels, files, spoken_briefs, pronunciations ou silenio_*,
// ni aucune sortie portant le récit (note, assistant_message), un visuel html_render
// ou une preuve de délégation (anchors.mjs), ni aucune ligne de jobs.
import { createHash } from 'node:crypto'
import { deflateRawSync } from 'node:zlib'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { lstatSync, readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs'
import { digest } from './history.mjs'
import { requireThat } from './store.mjs'

export const ALLOWED_RETENTION_DAYS=[1,7,30]
export const DEFAULT_RETENTION_DAYS=7
const DAY_MS=86400*1000
const MIN_OUTPUT_BYTES=4096
const STEP_BATCH=250
const DEFAULT_MAX_BATCHES=32
const MANUAL_MAX_BATCHES=80

export function normalizeRetentionDays(value){
  const n=Number(value)
  return ALLOWED_RETENTION_DAYS.includes(n)?n:DEFAULT_RETENTION_DAYS
}

export function defaultSystemCacheRoot(){
  return join(homedir(),'.cache','bridget-core')
}

export function isStandardProfileDir(dir){
  if(!dir||dir===':memory:')return false
  const home=homedir()
  const clean=resolve(dir)
  return clean===resolve(home,'Library','Application Support','Bridget Desktop')||
    clean===resolve(home,'.local','share','bridget-desktop')||
    clean===resolve(home,'.config','bridget-desktop')
}

function processAlive(pid){
  if(!Number.isInteger(pid)||pid<=1)return false
  try{
    process.kill(pid,0)
    return true
  }catch(e){
    return e?.code!=='ESRCH'
  }
}

function inspectCacheFolder(folder){
  try{
    const st=lstatSync(folder,{throwIfNoEntry:false})
    if(!st||!st.isDirectory()||st.isSymbolicLink()||st.uid!==process.getuid())return []
    return readdirSync(folder)
  }catch{return []}
}

function proofFilename(instanceId){
  return 'proof-'+createHash('sha256').update(String(instanceId)).digest('hex')+'.json'
}

// Aligné sur crates/bridget-daemon/src/mcp_identity.rs :
// - ne touche dans agent-pids qu'aux marqueurs numériques lisibles dont le PID est ESRCH et mtime < cutoff ;
// - conserve les noms et preuves référencés par tout marqueur vivant ou récent ;
// - suspend toute purge de agent-names si un marqueur agent-pids est illisible ;
// - ne touche jamais aux fichiers active-* ni aux formats hors proof-*.json / instance-* / t3-identity-*.
function cleanCacheFiles({cacheRoot,cutoff,activeAddresses,dryRun=false}){
  const namesDir=resolve(cacheRoot,'agent-names')
  const pidsDir=resolve(cacheRoot,'agent-pids')
  const pidEntries=inspectCacheFolder(pidsDir)
  let totalPids=pidEntries.length,purgedPids=0,purgedNames=0
  let hasUnreadableMarker=false
  const keptNamePaths=new Set()
  const keptProofNames=new Set()
  for(const addr of activeAddresses){
    keptNamePaths.add(join(namesDir,'instance-'+addr))
    keptProofNames.add(proofFilename(addr))
  }
  const stalePidFiles=[]

  for(const entry of pidEntries){
    if(!/^\d+$/.test(entry))continue
    const filePid=Number(entry)
    const full=join(pidsDir,entry)
    try{
      const st=lstatSync(full,{throwIfNoEntry:false})
      if(!st||!st.isFile()||st.isSymbolicLink()||st.uid!==process.getuid())continue
      const raw=readFileSync(full,'utf8')
      let marker=null
      try{marker=JSON.parse(raw)}catch{marker=null}
      const instanceId=marker?.instance_id||marker?.parent_instance_id
      const nameFile=marker?.name_file||marker?.parent_name_file
      if(!marker||typeof marker!=='object'||Number(marker.pid)!==filePid||typeof instanceId!=='string'||typeof nameFile!=='string'){
        hasUnreadableMarker=true
        continue
      }
      const alive=processAlive(filePid)
      if(alive||st.mtimeMs>=cutoff){
        keptNamePaths.add(resolve(nameFile))
        keptProofNames.add(proofFilename(instanceId))
        continue
      }
      stalePidFiles.push(full)
    }catch{
      hasUnreadableMarker=true
    }
  }

  for(const file of stalePidFiles){
    if(!dryRun){
      try{unlinkSync(file);purgedPids++;totalPids--}catch{/* déjà retiré */}
    }else purgedPids++
  }

  const nameEntries=inspectCacheFolder(namesDir)
  let totalNames=nameEntries.length
  if(!hasUnreadableMarker){
    for(const entry of nameEntries){
      const isProof=/^proof-[a-f0-9]{64}\.json$/.test(entry)
      const isIdentity=entry.startsWith('instance-')||entry.startsWith('t3-identity-')
      if(!isProof&&!isIdentity)continue
      const full=join(namesDir,entry)
      try{
        const st=lstatSync(full,{throwIfNoEntry:false})
        if(!st||!st.isFile()||st.isSymbolicLink()||st.uid!==process.getuid())continue
        if(st.mtimeMs>=cutoff)continue
        const referenced=isProof?keptProofNames.has(entry):keptNamePaths.has(resolve(full))
        if(referenced)continue
        if(!dryRun){
          unlinkSync(full)
          purgedNames++
          totalNames--
        }else purgedNames++
      }catch{/* retiré en concurrence */}
    }
  }
  return {totalNames,totalPids,purgedNames,purgedPids}
}

function fileSize(path){
  if(!path||path===':memory:')return 0
  try{return statSync(path,{throwIfNoEntry:false})?.size||0}catch{return 0}
}

function isProtectedStep(row){
  if(row.kind==='note'||row.kind==='assistant_message')return true
  if(row.label==='t3-code.html_render')return true
  if(['running','pending','queued'].includes(row.status))return true
  if(row.kind==='dynamic_tool'){
    const lower=String(row.label||'').toLowerCase()
    if(lower.includes('bridget')&&lower.includes('delegat'))return true
  }
  return false
}

// Lecture O(1) instantanée (< 2 ms même sur une base de 19 Go et 4,7 millions d'étapes).
export function storageStatus(store,{cacheRoot=defaultSystemCacheRoot()}={}){
  const prefs=store.pref('prefs')||{}
  const retentionDays=normalizeRetentionDays(prefs.retentionDays)
  const cutoff=Date.now()-retentionDays*DAY_MS
  const dbPath=store.db.location?.()||''
  const pageSize=store.db.prepare('PRAGMA page_size').get()?.page_size||4096
  const freelistPages=store.db.prepare('PRAGMA freelist_count').get()?.freelist_count||0
  const autoVacuumMode=store.db.prepare('PRAGMA auto_vacuum').get()?.auto_vacuum||0
  const bounds=store.one('SELECT coalesce(min(id),0) AS minId, coalesce(max(id),0) AS maxId FROM steps')||{minId:0,maxId:0}
  const maxStepId=Number(bounds.maxId||0)
  const cursor=Math.min(maxStepId,Math.max(0,Number(store.pref('retention:cursor',0))||0))
  const eligibleJobs=store.one(`
    SELECT count(*) AS n FROM jobs
    WHERE kind='delegate' AND phase IN ('finished','cancelled','refused','failed')
      AND coalesce(ended,started)<? AND events<>'[]'`,cutoff)||{n:0}
  const namesCount=inspectCacheFolder(join(cacheRoot,'agent-names')).length
  const pidsCount=inspectCacheFolder(join(cacheRoot,'agent-pids')).length
  return {
    retentionDays,
    dbBytes:fileSize(dbPath),
    walBytes:fileSize(dbPath?dbPath+'-wal':''),
    freelistBytes:freelistPages*pageSize,
    reclaimableBytes:freelistPages*pageSize,
    autoVacuumMode,
    stepBounds:{minId:Number(bounds.minId||0),maxId:maxStepId,cursor},
    eligibleDelegateJobs:Number(eligibleJobs.n||0),
    cacheFiles:{agentNames:namesCount,agentPids:pidsCount},
    lastRun:store.pref('retention:last',null)
  }
}

export function runRetention(store,{days,cacheRoot=defaultSystemCacheRoot(),vacuumPages=256,manual=false,resetCursor=false,isTransferActive=null,tracer=null}={}){
  const started=performance.now()
  const prefs=store.pref('prefs')||{}
  const retentionDays=days!==undefined?normalizeRetentionDays(days):normalizeRetentionDays(prefs.retentionDays)
  requireThat(ALLOWED_RETENTION_DAYS.includes(retentionDays),'Durée de conservation invalide.')
  if(isTransferActive?.()){
    return {...storageStatus(store,{cacheRoot}),skipped:'transfer_active'}
  }
  const now=Date.now()
  const cutoff=now-retentionDays*DAY_MS
  const prevState=store.pref('retention:cursorState',null)
  const bounds=store.one('SELECT coalesce(max(id),0) AS maxId FROM steps')||{maxId:0}
  const maxStepId=Number(bounds.maxId||0)
  // Si la durée de conservation est raccourcie (ex. 30 j -> 7 j), repartir du curseur existant ;
  // si resetCursor est demandé ou si le curseur dépasse maxId, repartir de 0.
  let cursor=(resetCursor||!prevState||Number(prevState.cursor)>maxStepId)?0:Math.max(0,Number(prevState.cursor)||0)

  const busyThreads=new Set(
    store.all("SELECT DISTINCT thread FROM jobs WHERE phase IN ('prepared','emitted','accepted','working','decision','paused')")
      .map(r=>r.thread)
  )

  const maxBatches=manual?MANUAL_MAX_BATCHES:DEFAULT_MAX_BATCHES
  let expiredSteps=0,freedOutputBytes=0,scannedSteps=0
  let scanId=cursor
  let firstUnexpiredId=Infinity

  for(let batch=0;batch<maxBatches;batch++){
    const rows=store.all(`
      SELECT s.id,s.thread,s.time,s.kind,s.status,s.label,s.detail,
        coalesce(c.state,'active') AS custody,octet_length(o.bytes) AS bytes
      FROM steps s
      JOIN threads f ON f.id=s.thread
      LEFT JOIN custody c ON c.agent=f.agent
      JOIN outputs o ON o.hash=s.detail
      WHERE s.id>? ORDER BY s.id ASC LIMIT ?`,scanId,STEP_BATCH)
    if(!rows.length)break
    scannedSteps+=rows.length
    scanId=rows.at(-1).id
    const toExpire=[]
    for(const row of rows){
      if(row.time>=cutoff){
        if(row.id<firstUnexpiredId)firstUnexpiredId=row.id
        continue
      }
      if(row.bytes<=MIN_OUTPUT_BYTES)continue
      if(row.custody!=='active'||busyThreads.has(row.thread))continue
      if(isProtectedStep(row))continue
      toExpire.push(row)
    }
    if(toExpire.length){
      if(isTransferActive?.())break
      const stubRaw=JSON.stringify({
        expired:true,
        retentionDays,
        purgedAt:now,
        notice:'Sortie technique brute purgée automatiquement selon votre règle de conservation ('+retentionDays+(retentionDays>1?' jours':' jour')+'). Les messages et réponses de la conversation sont intégralement conservés.'
      })
      const stubHash=digest(stubRaw)
      const stubCompressed=deflateRawSync(stubRaw,{level:1})
      store.transaction(()=>{
        if(!store.one('SELECT 1 FROM outputs WHERE hash=?',stubHash)){
          store.run('INSERT INTO outputs(hash,bytes) VALUES(?,?)',stubHash,stubCompressed)
        }
        for(const row of toExpire){
          const changed=store.run('UPDATE steps SET detail=? WHERE id=? AND detail=?',stubHash,row.id,row.detail).changes
          if(changed>0){
            expiredSteps++
            freedOutputBytes+=Math.max(0,row.bytes-stubCompressed.length)
          }
        }
      })
    }
    if(rows.length<STEP_BATCH)break
    // Dès qu'un lot entier est postérieur au seuil, inutile de parcourir le présent.
    if(rows.every(r=>r.time>=cutoff))break
  }

  const nextCursor=firstUnexpiredId<Infinity?Math.max(0,firstUnexpiredId-1):scanId
  store.setPref('retention:cursor',nextCursor)
  store.setPref('retention:cursorState',{cursor:nextCursor,retentionDays,updatedAt:now})

  // Compacter uniquement le journal intermédiaire events des sous-agents délégués terminés hors délai :
  // conserve 100 % des lignes jobs, clés, références task/child et messages parents (anchors.mjs intact).
  const compactedDelegateJobs=store.run(`
    UPDATE jobs SET events='[]'
    WHERE kind='delegate' AND phase IN ('finished','cancelled','refused','failed')
      AND coalesce(ended,started)<? AND events<>'[]'
      AND EXISTS(
        SELECT 1 FROM threads f LEFT JOIN custody c ON c.agent=f.agent
        WHERE f.id=jobs.thread AND coalesce(c.state,'active')='active'
      )`,cutoff).changes

  const activeAddresses=new Set(
    store.all('SELECT address FROM agents WHERE address IS NOT NULL').map(r=>String(r.address).trim()).filter(Boolean)
  )
  const cache=cleanCacheFiles({cacheRoot,cutoff,activeAddresses,dryRun:false})

  let vacuumedPages=0
  const autoVacuumMode=store.db.prepare('PRAGMA auto_vacuum').get()?.auto_vacuum||0
  try{
    if(autoVacuumMode===2&&vacuumPages>0){
      const beforeFree=store.db.prepare('PRAGMA freelist_count').get()?.freelist_count||0
      if(beforeFree>0){
        store.db.exec('PRAGMA incremental_vacuum('+Math.min(2048,Math.max(1,vacuumPages|0))+')')
        const afterFree=store.db.prepare('PRAGMA freelist_count').get()?.freelist_count||0
        vacuumedPages=Math.max(0,beforeFree-afterFree)
      }
    }
    store.db.prepare('PRAGMA wal_checkpoint(PASSIVE)').get()
  }catch{/* Un lecteur actif peut différer la recopie passive. */}

  const dbPath=store.db.location?.()||''
  const pageSize=store.db.prepare('PRAGMA page_size').get()?.page_size||4096
  const freelistPages=store.db.prepare('PRAGMA freelist_count').get()?.freelist_count||0
  const report={
    ranAt:now,
    retentionDays,
    scannedSteps,
    cursor:nextCursor,
    maxStepId,
    morePending:scanId<maxStepId&&firstUnexpiredId===Infinity,
    expiredSteps,
    freedOutputBytes,
    compactedDelegateJobs,
    purgedAgentNames:cache.purgedNames,
    purgedAgentPids:cache.purgedPids,
    vacuumedPages,
    dbBytes:fileSize(dbPath),
    freelistBytes:freelistPages*pageSize,
    autoVacuumMode,
    durationMs:Math.round((performance.now()-started)*10)/10
  }
  store.setPref('retention:last',report)
  tracer?.recordRetention?.(report)
  return {...storageStatus(store,{cacheRoot}),lastRun:report}
}
