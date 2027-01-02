// Politique de rétention automatique et à la demande du Bureau Bridget.
// Invariant absolu : ne jamais modifier ni supprimer messages, threads, agents,
// projects, business_projects, labels, files, spoken_briefs, pronunciations ou silenio_*,
// ni aucune sortie portant le récit (note, assistant_message), un visuel html_render
// ou une preuve de délégation (anchors.mjs), ni aucune ligne de jobs.
import { setTimeout as pause } from 'node:timers/promises'
import { createHash } from 'node:crypto'
import { deflateRawSync } from 'node:zlib'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { lstatSync, readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs'
import { digest } from './history.mjs'
import { waitForCheckpoint } from './checkpoint.mjs'
import { requireThat, isExternalFts, installFtsTriggers } from './store.mjs'
import { pruneCheckpoints } from './git-checkpoints.mjs'

export const ALLOWED_RETENTION_DAYS=[1,7,30]
export const DEFAULT_RETENTION_DAYS=7
export const ALLOWED_STEP_DELETE_DAYS=[7,30]
export const DEFAULT_STEP_DELETE_DAYS=30
export const ALLOWED_AUTO_SETTLE_DAYS=[7,14,30]
export const SUBAGENT_IDLE_DAYS=2
export const COMPACTED_OUTPUT_DAYS=2
const DAY_MS=86400*1000
const MIN_OUTPUT_BYTES=1024
const MIN_PRE_COMPACTION_BYTES=4096
const RECENT_PAGE=250
const MAX_WRITE_BYTES=256*1024
const closedSteps=new Set(['completed','failed','cancelled','interrupted','rolled_back'])
const deletableStepStatuses=new Set(['completed','cancelled'])
const deletableStepKinds=new Set(['command_execution','dynamic_tool','file_change','tool','web_search','reasoning'])

export function normalizeRetentionDays(value=DEFAULT_RETENTION_DAYS){
  if(value==='off')return 'off'
  const days=ALLOWED_RETENTION_DAYS.find(n=>value===n||value===String(n))
  requireThat(days!==undefined,'Durée de conservation invalide. Choisissez 1, 7 ou 30 jours, ou désactivez la purge automatique dans les paramètres.')
  return days
}
export function normalizeStepDeleteDays(value=DEFAULT_STEP_DELETE_DAYS){
  if(value==='off')return 'off'
  if(value===undefined||value===null)return DEFAULT_STEP_DELETE_DAYS
  const days=ALLOWED_STEP_DELETE_DAYS.find(n=>value===n||value===String(n))
  requireThat(days!==undefined,'Délai de suppression des étapes invalide. Choisissez 7 jours, 30 jours ou désactivé.')
  return days
}
export function normalizeAutoSettleDays(value='off'){
  if(value===undefined||value===null||value==='off'||value===0||value==='0')return 'off'
  const days=ALLOWED_AUTO_SETTLE_DAYS.find(n=>value===n||value===String(n))
  requireThat(days!==undefined,'Délai de classement Au calme invalide. Choisissez 7, 14, 30 jours ou désactivé.')
  return days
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
// Seules les références que nous avons pu relire sont nettoyées. Un
// changement du répertoire des processus pendant l’examen préserve les noms.
function* cleanCacheFiles({cacheRoot,cutoff,store},report){
  const namesDir=resolve(cacheRoot,'agent-names')
  const pidsDir=resolve(cacheRoot,'agent-pids')
  const keep=new Set()
  const keepProof=new Set()
  function signature(){
    const d=lstatSync(pidsDir,{throwIfNoEntry:false,bigint:true})
    if(!d)return 'absent'
    if(!d.isDirectory()||d.uid!==BigInt(process.getuid()))return null
    return [d.dev,d.ino,d.mtimeNs,d.ctimeNs].join('/')
  }
  function* references(purge){
    let version=signature()
    if(!version)return null
    const pids=version==='absent'?[]:readdirSync(pidsDir)
    let unreadable=false
    for(const [index,entry] of pids.entries()){
      if(index%16===0){
        yield
        if(signature()!==version)return null
      }
      if(!/^\d+$/.test(entry))continue
      const pid=Number(entry)
      const full=join(pidsDir,entry)
      try{
        const st=lstatSync(full)
        if(!st.isFile()||st.uid!==process.getuid()||st.size>65536){unreadable=true;continue}
        const marker=JSON.parse(readFileSync(full,'utf8'))
        const id=marker?.instance_id||marker?.parent_instance_id
        const path=marker?.name_file||marker?.parent_name_file
        if(Number(marker?.pid)!==pid||typeof id!=='string'||typeof path!=='string'){unreadable=true;continue}
        if(!purge||processAlive(pid)||st.mtimeMs>=cutoff){
          keep.add(resolve(path))
          keepProof.add(proofFilename(id))
        }else{
          const current=lstatSync(full)
          if(signature()!==version||current.ino!==st.ino||current.ctimeMs!==st.ctimeMs||processAlive(pid))return null
          unlinkSync(full)
          report.purgedPids++
          version=signature()
        }
      }catch{unreadable=true}
    }
    return unreadable?null:version
  }
  let version=yield* references(true)
  if(!version)return report
  // Une création concomitante peut avoir modifié le dossier en même temps
  // que notre retrait. Toujours refaire alors une lecture sans écriture.
  if(report.purgedPids){
    version=yield* references(false)
    if(!version)return report
  }
  function namesIdentity(){
    const d=lstatSync(namesDir,{throwIfNoEntry:false,bigint:true})
    if(d?.isDirectory()&&d.uid===BigInt(process.getuid()))return [d.dev,d.ino].join('/')
  }
  const directory=namesIdentity()
  if(!directory)return report
  const names=inspectCacheFolder(namesDir)
  let active,revision
  for(const [index,entry] of names.entries()){
    if(index%32===0){
      yield
      if(signature()!==version||namesIdentity()!==directory)return report
    }
    const proof=/^proof-[a-f0-9]{64}\.json$/.test(entry)
    if(!proof&&!entry.startsWith('instance-')&&!entry.startsWith('t3-identity-'))continue
    const full=join(namesDir,entry)
    if(keep.has(full)||keepProof.has(entry))continue
    const st=lstatSync(full,{throwIfNoEntry:false})
    if(!st?.isFile()||st.uid!==process.getuid()||st.mtimeMs>=cutoff)continue
    const changes=store.one('SELECT total_changes() AS n').n
    if(revision!==changes){
      revision=changes
      active=new Set()
      for(const row of store.all('SELECT address FROM agents WHERE address IS NOT NULL')){
        const addr=String(row.address).trim()
        if(addr){active.add('instance-'+addr);active.add(proofFilename(addr))}
      }
    }
    if(active.has(entry))continue
    try{
      if(signature()!==version||namesIdentity()!==directory)return report
      const current=lstatSync(full)
      if(current.ino!==st.ino||current.ctimeMs!==st.ctimeMs)return report
      unlinkSync(full)
      report.purgedNames++
    }catch{/* Le fichier a pu changer. */}
  }
  return report
}

function fileSize(path){
  if(!path||path===':memory:')return 0
  try{return statSync(path,{throwIfNoEntry:false})?.size||0}catch{return 0}
}

function isProtectedStep(row){
  if(row.kind==='note'||row.kind==='assistant_message'||row.kind==='checkpoint'||row.kind==='compaction')return true
  if(row.label==='t3-code.html_render')return true
  if(row.kind==='dynamic_tool'){
    const lower=String(row.label||'').toLowerCase()
    if(lower.includes('bridget')&&lower.includes('delegat'))return true
  }
  return false
}
function isDeletableStep(row){
  return !isProtectedStep(row)&&deletableStepKinds.has(row.kind)&&deletableStepStatuses.has(row.status)
}

const statusCountsCache=new WeakMap()
const COUNTS_CACHE_TTL_MS=45000
const LARGE_DB_THRESHOLD_BYTES=32*1024*1024

// Les tailles se lisent dans les métadonnées. Le bilan demandé dans les
// réglages peut compter les lignes, mais le minuteur ne le consulte jamais.
function storageFootprint(store){
  const dbPath=store.db.location?.()||''
  const dbBytes=fileSize(dbPath)
  const pageSize=store.db.prepare('PRAGMA page_size').get()?.page_size||4096
  const freelistPages=store.db.prepare('PRAGMA freelist_count').get()?.freelist_count||0
  const autoVacuumMode=store.db.prepare('PRAGMA auto_vacuum').get()?.auto_vacuum||0
  return {
    dbBytes,
    walBytes:fileSize(dbPath?dbPath+'-wal':''),
    freelistBytes:freelistPages*pageSize,
    reclaimableBytes:freelistPages*pageSize,
    autoVacuumMode
  }
}

export function storageStatus(store,{cacheRoot=defaultSystemCacheRoot()}={}){
  const prefs=store.pref('prefs')||{}
  const retentionDays=normalizeRetentionDays(prefs.retentionDays)
  const stepDeleteDays=normalizeStepDeleteDays(prefs.stepDeleteDays)
  const autoSettleDays=normalizeAutoSettleDays(prefs.autoSettleDays)
  const cutoff=retentionDays==='off'?0:Date.now()-retentionDays*DAY_MS
  const footprint=storageFootprint(store)
  const {dbBytes}=footprint
  // Les deux recherches par clé partagent le même instantané. Un agrégat
  // min et max combiné parcourrait toutes les entrées de l’index.
  const bounds=store.one(`SELECT coalesce((SELECT min(id) FROM steps),0) AS minId,
    coalesce((SELECT max(id) FROM steps),0) AS maxId`)
  const maxStepId=Number(bounds.maxId||0)
  const cursor=Math.min(maxStepId,Math.max(0,Number(store.pref('retention:cursor',0))||0))
  const eligibleJobs=store.one(`
    SELECT count(*) AS n FROM jobs
    WHERE kind='delegate' AND phase IN ('finished','cancelled','refused','failed')
      AND coalesce(ended,started)<? AND events<>'[]'`,cutoff)||{n:0}
  const namesCount=inspectCacheFolder(join(cacheRoot,'agent-names')).length
  const pidsCount=inspectCacheFolder(join(cacheRoot,'agent-pids')).length
  const ftsLegacy=!isExternalFts(store.db)
  const cachedCounts=dbBytes>=LARGE_DB_THRESHOLD_BYTES?statusCountsCache.get(store):null
  let counts
  if(cachedCounts&&Date.now()-cachedCounts.at<COUNTS_CACHE_TTL_MS){
    counts=cachedCounts.value
  }else{
    counts={
      agents:Number(store.one('SELECT count(*) AS n FROM agents')?.n||0),
      archivedAgents:Number(store.one('SELECT count(*) AS n FROM agents a WHERE NOT EXISTS (SELECT 1 FROM threads t WHERE t.agent=a.id AND t.archived=0) AND EXISTS (SELECT 1 FROM threads t WHERE t.agent=a.id AND t.archived=1)')?.n||0),
      threads:Number(store.one('SELECT count(*) AS n FROM threads')?.n||0),
      messages:Number(store.one('SELECT count(*) AS n FROM messages')?.n||0),
      steps:Number(store.one('SELECT count(*) AS n FROM steps')?.n||0),
      outputs:Number(store.one('SELECT count(*) AS n FROM outputs')?.n||0)
    }
    if(dbBytes>=LARGE_DB_THRESHOLD_BYTES)statusCountsCache.set(store,{at:Date.now(),value:counts})
  }
  return {
    retentionDays,
    stepDeleteDays,
    autoSettleDays,
    ftsLegacy,
    counts,
    ...footprint,
    stepBounds:{minId:Number(bounds.minId||0),maxId:maxStepId,cursor},
    eligibleDelegateJobs:Number(eligibleJobs.n||0),
    cacheFiles:{agentNames:namesCount,agentPids:pidsCount},
    lastRun:store.pref('retention:last',null)
  }
}

export function reclaimFreePages(store,{maxPages=512,maxWalBytes=256*1024*1024}={}){
  if(!store?.db?.isOpen||store.db.isTransaction)return 0
  const mode=store.db.prepare('PRAGMA auto_vacuum').get()?.auto_vacuum||0
  if(mode!==2)return 0
  const dbPath=store.db.location?.()||''
  if(dbPath&&fileSize(dbPath+'-wal')>maxWalBytes)return 0
  const free=()=>store.db.prepare('PRAGMA freelist_count').get()?.freelist_count||0
  let reclaimed=0
  const budget=Math.max(1,maxPages|0)
  while(reclaimed<budget){
    const before=free()
    if(!before)break
    const batch=Math.min(32,budget-reclaimed)
    try{store.db.exec(`PRAGMA incremental_vacuum(${batch})`)}
    catch{break}
    const delta=before-free()
    if(delta<=0)break
    reclaimed+=delta
  }
  return reclaimed
}

export async function optimizeFts(store,options={}){
  const {cacheRoot=defaultSystemCacheRoot(),isTransferActive,isClosing}=options
  requireThat(!running.has(store),'Un entretien est déjà en cours. Attendez son résultat avant de relancer.')
  const ready=()=>{
    requireThat(store.db.isOpen&&!isClosing?.(),'Le Bureau se ferme. Reprenez l’entretien après son ouverture.')
    requireThat(!store.db.isTransaction,'Une écriture est en cours. Réessayez après sa fin.')
  }
  ready()
  if(isExternalFts(store.db))return {...storageStatus(store,{cacheRoot}),alreadyOptimized:true,indexedMessages:0}
  if(isTransferActive?.())return {...storageStatus(store,{cacheRoot}),skipped:'transfer_active'}
  running.add(store)
  const started=performance.now()
  try{
    const recopy=options.checkpoint?.()
    if(recopy)requireThat(await waitForCheckpoint(recopy,60000),
      'Recopie du journal encore en cours. Reprenez l’optimisation après sa fin.')
    ready()
    store.transaction(()=>{
      store.db.exec(`
        DROP TRIGGER IF EXISTS message_search;
        DROP TRIGGER IF EXISTS message_delete;
        DROP TRIGGER IF EXISTS message_edit;
        DROP TABLE IF EXISTS search;
        CREATE VIRTUAL TABLE search USING fts5(body,content='messages',content_rowid='id',tokenize='trigram');
      `)
      installFtsTriggers(store.db)
    })
    let cursor=0,indexedMessages=0
    const batchSize=2000
    for(;;){
      ready()
      if(isTransferActive?.())break
      const sliceStart=performance.now()
      const rows=store.all(`SELECT id,body FROM messages
        WHERE id>? AND role<>'integration' AND json_extract(meta,'$.copied') IS NULL
        ORDER BY id LIMIT ?`,cursor,batchSize)
      if(!rows.length)break
      store.transaction(()=>{
        const stmt=store.db.prepare('INSERT INTO search(rowid,body) VALUES(?,?)')
        for(const r of rows)stmt.run(r.id,r.body)
      })
      cursor=rows.at(-1).id
      indexedMessages+=rows.length
      const elapsed=performance.now()-sliceStart
      await pause(Math.max(2,Math.min(80,Math.round(elapsed*2))))
    }
    const vacuumedPages=reclaimFreePages(store,{maxPages:4096})
    store.setPref('fts:optimizedAt',Date.now())
    statusCountsCache.delete(store)
    const status=storageStatus(store,{cacheRoot})
    return {
      ...status,
      optimized:true,
      indexedMessages,
      vacuumedPages,
      durationMs:Math.round((performance.now()-started)*10)/10
    }
  }finally{running.delete(store)}
}

const running=new WeakSet()

// Un seul écrivain, y compris pendant une pause. Le service peut arrêter un
// passage entre deux transactions. Une reprise ne voit jamais une position
// postérieure à une écriture qui n’a pas été validée.
export async function runRetention(store,options={}){
  const {days,manual=false,cacheRoot=defaultSystemCacheRoot(),isTransferActive,isClosing}=options
  requireThat(!running.has(store),'Un entretien est déjà en cours. Attendez son résultat avant de relancer.')
  const ready=()=>{
    requireThat(store.db.isOpen&&!isClosing?.(),'Le Bureau se ferme. Reprenez l’entretien après son ouverture.')
    requireThat(!store.db.isTransaction,'Une écriture est en cours. Réessayez après sa fin.')
  }
  ready()
  running.add(store)
  try{
    const started=performance.now()
    const prefs=store.pref('prefs')
    const retentionDays=normalizeRetentionDays(days===undefined?prefs.retentionDays:days)
    const requestedSteps=options.stepDeleteDays===undefined?prefs.stepDeleteDays:options.stepDeleteDays
    // Les anciens profils ne connaissaient qu’un seul bouton de désactivation.
    const stepDeleteDays=retentionDays==='off'&&requestedSteps===undefined?'off':normalizeStepDeleteDays(requestedSteps)
    const configured=manual&&days!==undefined?retentionDays:normalizeRetentionDays(prefs.retentionDays)
    const statusForCaller=()=>options.reportOnly?storageFootprint(store):storageStatus(store,{cacheRoot})
    const interrupted=()=>({...statusForCaller(),skipped:'transfer_active'})
    if(isTransferActive?.())return interrupted()
    if(manual&&(days!==undefined&&prefs.retentionDays!==retentionDays||options.stepDeleteDays!==undefined&&prefs.stepDeleteDays!==stepDeleteDays)){
      store.setPref('prefs',{...prefs,retentionDays,stepDeleteDays})
    }
    if(retentionDays==='off'&&stepDeleteDays==='off'){
      const status=statusForCaller()
      const report={ranAt:Date.now(),retentionDays:'off',stepDeleteDays:'off',disabled:true,scannedSteps:0,expiredSteps:0,deletedSteps:0,compactedPreCompaction:0,freedOutputBytes:0,compactedDelegateJobs:0,purgedAgentNames:0,purgedAgentPids:0,vacuumedPages:0,dbBytes:status.dbBytes,freelistBytes:status.freelistBytes,autoVacuumMode:status.autoVacuumMode}
      store.setPref('retention:last',report)
      return {...status,lastRun:report}
    }
    const parts=maintain(store,{...options,cacheRoot,retentionDays,stepDeleteDays})
    let longest=0
    for(;;){
      const recopy=options.checkpoint?.()
      // Une recopie passive a pris 25 s sur un volume cloné. Cette minute
      // ne retient que l’entretien, jamais le lecteur ni sa transaction.
      if(recopy)requireThat(await waitForCheckpoint(recopy,60000),
        'Recopie du journal encore en cours. Reprenez l’entretien après sa fin.')
      ready()
      if(isTransferActive?.())return interrupted()
      requireThat(normalizeRetentionDays(store.pref('prefs').retentionDays)===configured,
        'La durée de conservation a changé. Vérifiez le nouveau réglage avant de reprendre l’entretien.')
      const begin=performance.now()
      let step
      // Budget non bloquant ~10% de charge : tranches courtes puis repos proportionnel.
      for(let n=0;n<4;n++){
        step=parts.next()
        if(step.done||performance.now()-begin>=15)break
      }
      const sliceMs=performance.now()-begin
      longest=Math.max(longest,sliceMs)
      if(step.done){
        const report=step.value
        let prunedCheckpoints=0
        try{
          const roots=store.all('SELECT DISTINCT root FROM projects WHERE root IS NOT NULL').map(r=>r.root).filter(Boolean).slice(0,50)
          for(const root of roots){
            if(isClosing?.()||isTransferActive?.())break
            const res=await pruneCheckpoints({root,timeout:1500}).catch(()=>({pruned:0}))
            prunedCheckpoints+=Number(res?.pruned||0)
          }
        }catch{/* La purge des points de reprise ne bloque jamais la rétention principale. */}
        report.prunedCheckpoints=prunedCheckpoints
        statusCountsCache.delete(store)
        const status=statusForCaller()
        report.durationMs=Math.round((performance.now()-started)*10)/10
        report.longestSliceMs=Math.round(Math.max(longest,sliceMs)*10)/10
        store.setPref('retention:last',report)
        options.tracer?.recordRetention?.(report)
        return {...status,lastRun:report}
      }
      // Ni itérateur de base ni transaction ouverte pendant cette pause.
      await pause(Math.max(2,Math.min(120,Math.round(sliceMs*4))))
    }
  }finally{running.delete(store)}
}

function* maintain(store,{retentionDays,stepDeleteDays=DEFAULT_STEP_DELETE_DAYS,cacheRoot,vacuumPages,manual=false,resetCursor=false}){
  const now=Date.now()
  const cutoff=retentionDays==='off'?0:now-retentionDays*DAY_MS
  const stepDeleteCutoff=stepDeleteDays==='off'?0:now-stepDeleteDays*DAY_MS
  const subagentCutoff=now-SUBAGENT_IDLE_DAYS*DAY_MS
  const compactionCutoff=now-COMPACTED_OUTPUT_DAYS*DAY_MS
  const prev=store.pref('retention:cursorState',null)
  const maxStepId=store.one('SELECT coalesce(max(id),0) AS last FROM steps').last
  const resume=!resetCursor&&prev?.retentionDays===retentionDays&&prev?.stepDeleteDays===stepDeleteDays&&prev.cursor<=maxStepId
  let scanId=resume?Math.max(0,Number(prev.cursor)||0):0
  // Finir le tour commencé, même si d’autres étapes arrivent entre-temps.
  const ceiling=resume&&prev.ceiling>scanId?Math.min(prev.ceiling,maxStepId):maxStepId
  const legacy=resume&&prev.format!==3&&scanId>0
  let revisit=legacy?1:resume&&prev.revisit>0?prev.revisit:Infinity
  const continuing=resume&&prev.ceiling>scanId
  const limit=manual?200000:8000
  let expiredSteps=0,deletedSteps=0,compactedPreCompaction=0,freedOutputBytes=0,scannedSteps=0,stubHash,stubCompressed
  const compactionByThread=new Map()
  function compactionThreshold(threadId){
    if(compactionByThread.has(threadId))return compactionByThread.get(threadId)
    const row=store.one(`SELECT max(time) AS t FROM steps WHERE thread=? AND kind='compaction' AND status='completed' AND time<=?`,threadId,compactionCutoff)
    const t=row?.t?Number(row.t):0
    compactionByThread.set(threadId,t)
    return t
  }
  function ensureStub(){
    if(!stubHash){
      const labelDays=retentionDays==='off'?stepDeleteDays:retentionDays
      const stubRaw=JSON.stringify({
        expired:true,retentionDays:labelDays,purgedAt:now,
        notice:'Sortie technique brute purgée automatiquement selon votre règle de conservation ('+labelDays+(labelDays>1?' jours':' jour')+'). Les messages et réponses de la conversation sont intégralement conservés.'
      })
      stubHash=digest(stubRaw)
      stubCompressed=deflateRawSync(stubRaw,{level:1})
    }
    store.run('INSERT OR IGNORE INTO outputs(hash,bytes) VALUES(?,?)',stubHash,stubCompressed)
  }
  function* scan(cursor,end,stopOnRecent,defer){
    let pageSizeRead=0,allRecent=true

    while(scannedSteps<limit&&cursor<end){
      const from=cursor
      const prunedByTurn=new Map()
      store.transaction(()=>{
        const rows=store.all(`
          SELECT s.id,s.thread,s.turn,s.ref,s.position,s.time,s.kind,s.status,s.label,s.detail,
            f.archived,f.updated AS threadUpdated,a.parent AS agentParent,
            coalesce(c.state,'active') AS custody
          FROM steps s
          JOIN threads f ON f.id=s.thread
          JOIN agents a ON a.id=f.agent
          LEFT JOIN custody c ON c.agent=f.agent
          WHERE s.id>? AND s.id<=? ORDER BY s.id LIMIT ?`,cursor,end,
          Math.min(64,limit-scannedSteps,RECENT_PAGE-pageSizeRead))
        let volume=0
        for(const row of rows){
          const compTime=compactionThreshold(row.thread)
          const preCompaction=cutoff>0&&compTime>0&&row.time<compTime&&(row.kind==='command_execution'||row.kind==='dynamic_tool')
          const eligibleDelete=stepDeleteDays!=='off'&&isDeletableStep(row)&&(
            (row.agentParent&&row.threadUpdated<subagentCutoff&&row.time<subagentCutoff)||
            (Boolean(row.archived)&&cutoff>0&&row.time<cutoff)||
            (stepDeleteCutoff>0&&row.time<stepDeleteCutoff)
          )
          const recentByRetention=cutoff===0||row.time>=cutoff
          const skipEarly=!eligibleDelete&&!preCompaction&&(recentByRetention||isProtectedStep(row))
          const bytes=skipEarly?0:
            (store.one('SELECT octet_length(bytes) AS n FROM outputs WHERE hash=?',row.detail)?.n||0)
          if(volume>0&&volume+bytes>MAX_WRITE_BYTES)break
          cursor=row.id
          scannedSteps++
          pageSizeRead++
          if(recentByRetention&&!eligibleDelete&&!preCompaction){defer(cursor);continue}
          allRecent=false
          if(isProtectedStep(row))continue
          const turn=store.one("SELECT json_extract(meta,'$.status') AS status FROM turns WHERE thread=? AND turn=?",row.thread,row.turn)
          if(row.custody!=='active'||!closedSteps.has(row.status)||(turn&&!closedSteps.has(turn.status))||
            store.one("SELECT 1 FROM jobs WHERE thread=? AND phase NOT IN ('finished','cancelled','refused','failed') LIMIT 1",row.thread)){
            defer(cursor)
            continue
          }
          if(eligibleDelete&&!store.one('SELECT 1 FROM step_images WHERE thread=? AND turn=? AND ref=? LIMIT 1',row.thread,row.turn,row.ref)){
            const removed=store.run('DELETE FROM steps WHERE id=?',row.id).changes
            if(removed){
              volume+=Math.max(256,bytes)
              deletedSteps++
              freedOutputBytes+=bytes
              const key=row.thread+'\0'+row.turn
              prunedByTurn.set(key,(prunedByTurn.get(key)||0)+1)
            }
            continue
          }
          const minBytes=preCompaction&&recentByRetention?MIN_PRE_COMPACTION_BYTES:MIN_OUTPUT_BYTES
          if(!(bytes>minBytes))continue
          ensureStub()
          const changed=store.run('UPDATE steps SET detail=? WHERE id=? AND detail=?',stubHash,row.id,row.detail).changes
          if(changed){
            volume+=bytes
            expiredSteps++
            if(preCompaction&&recentByRetention)compactedPreCompaction++
            freedOutputBytes+=Math.max(0,bytes-stubCompressed.length)
          }
        }
        // Enregistrer le compteur d'étapes purgées dans turns.meta SANS toucher à turns.stamp (anti-réimportation).
        for(const [key,count] of prunedByTurn){
          const sep=key.indexOf('\0')
          const tid=key.slice(0,sep),trn=key.slice(sep+1)
          store.run(`UPDATE turns SET meta=json_set(meta,'$.prunedSteps',coalesce(json_extract(meta,'$.prunedSteps'),0)+?,'$.prunedAt',?)
            WHERE thread=? AND turn=?`,count,now,tid,trn)
        }
      })
      if(cursor===from){cursor=end;break}
      yield
      if(pageSizeRead===RECENT_PAGE){
        if(allRecent&&stopOnRecent)break
        pageSizeRead=0
        allRecent=true
      }
    }
    return cursor
  }

  if(resume&&prev.format===3&&maxStepId!==prev.maxStepId&&maxStepId-scanId>limit){
    yield* scan(maxStepId-RECENT_PAGE,maxStepId,false,()=>{})
  }
  scanId=yield* scan(scanId,ceiling,!continuing,id=>{revisit=Math.min(revisit,id)})
  const done=scanId>=ceiling
  const nextCursor=done?(revisit<Infinity?revisit-1:0):scanId
  const position={format:3,cursor:nextCursor,maxStepId,retentionDays,stepDeleteDays,updatedAt:now}
  if(!done){
    position.ceiling=ceiling
    if(revisit<Infinity)position.revisit=revisit
  }

  // Ne vider que le journal intermédiaire des tâches réellement terminées.
  let compactedDelegateJobs=0
  if(cutoff>0){
    let jobId=0
    const lastJob=store.one('SELECT coalesce(max(rowid),0) AS last FROM jobs').last
    while(jobId<lastJob){
      const rows=store.all("SELECT rowid AS num,octet_length(events) AS size FROM jobs WHERE rowid>? AND rowid<=? ORDER BY rowid LIMIT 16",jobId,lastJob)
      if(!rows.length)break
      let end=jobId,bytes=0
      for(const row of rows){
        if(end>jobId&&bytes+row.size>MAX_WRITE_BYTES)break
        end=row.num
        bytes+=row.size
      }
      compactedDelegateJobs+=store.run(`
        UPDATE jobs SET events='[]'
        WHERE rowid>? AND rowid<=? AND kind='delegate' AND phase IN ('finished','cancelled','refused','failed')
          AND coalesce(ended,started)<? AND events<>'[]'
          AND EXISTS(
            SELECT 1 FROM threads f LEFT JOIN custody c ON c.agent=f.agent
            WHERE f.id=jobs.thread AND coalesce(c.state,'active')='active'
          )`,jobId,end,cutoff).changes
      jobId=end
      yield
    }
  }
  const cache={purgedPids:0,purgedNames:0}
  let cacheDeferred=false
  if(cutoff>0){
    try{yield* cleanCacheFiles({cacheRoot,cutoff,store},cache)}
    catch(error){
      if(!error?.syscall)throw error
      cacheDeferred=true
    }
  }

  const dbPath=store.db.location?.()||''
  const pageSize=store.db.prepare('PRAGMA page_size').get()?.page_size||4096
  const freelistBefore=store.db.prepare('PRAGMA freelist_count').get()?.freelist_count||0
  const autoVacuumMode=store.db.prepare('PRAGMA auto_vacuum').get()?.auto_vacuum||0
  const targetVacuum=vacuumPages??(freelistBefore*pageSize>=64*1024*1024?4096:1024)
  let vacuumedPages=0
  if(autoVacuumMode===2&&targetVacuum>0&&freelistBefore>0){
    const budget=Math.min(8192,Math.max(1,targetVacuum|0))
    while(vacuumedPages<budget){
      const freed=reclaimFreePages(store,{maxPages:Math.min(64,budget-vacuumedPages)})
      if(freed<=0)break
      vacuumedPages+=freed
      yield
    }
  }
  const freelistPages=store.db.prepare('PRAGMA freelist_count').get()?.freelist_count||0
  store.transaction(()=>{
    store.setPref('retention:cursor',nextCursor)
    store.setPref('retention:cursorState',position)
  })
  return {
    ranAt:now,retentionDays,stepDeleteDays,scannedSteps,cursor:nextCursor,maxStepId,
    morePending:!done||ceiling<maxStepId,expiredSteps,deletedSteps,compactedPreCompaction,freedOutputBytes,compactedDelegateJobs,
    purgedAgentNames:cache.purgedNames,purgedAgentPids:cache.purgedPids,cacheDeferred,
    vacuumedPages,dbBytes:fileSize(dbPath),freelistBytes:freelistPages*pageSize,autoVacuumMode
  }
}
