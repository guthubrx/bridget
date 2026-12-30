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
import { requireThat } from './store.mjs'

export const ALLOWED_RETENTION_DAYS=[1,7,30]
export const DEFAULT_RETENTION_DAYS=7
const DAY_MS=86400*1000
const MIN_OUTPUT_BYTES=1024
const RECENT_PAGE=250
const MAX_WRITE_BYTES=256*1024
const closedSteps=new Set(['completed','failed','cancelled','interrupted','rolled_back'])

export function normalizeRetentionDays(value=DEFAULT_RETENTION_DAYS){
  if(value==='off')return 'off'
  const days=ALLOWED_RETENTION_DAYS.find(n=>value===n||value===String(n))
  requireThat(days!==undefined,'Durée de conservation invalide. Choisissez 1, 7 ou 30 jours, ou désactivez la purge automatique dans les paramètres.')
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
  if(row.kind==='note'||row.kind==='assistant_message')return true
  if(row.label==='t3-code.html_render')return true
  if(row.kind==='dynamic_tool'){
    const lower=String(row.label||'').toLowerCase()
    if(lower.includes('bridget')&&lower.includes('delegat'))return true
  }
  return false
}

// Les deux recherches par clé partagent le même instantané. Un agrégat
// min et max combiné parcourrait toutes les entrées de l’index.
export function storageStatus(store,{cacheRoot=defaultSystemCacheRoot()}={}){
  const prefs=store.pref('prefs')||{}
  const retentionDays=normalizeRetentionDays(prefs.retentionDays)
  const cutoff=retentionDays==='off'?0:Date.now()-retentionDays*DAY_MS
  const dbPath=store.db.location?.()||''
  const pageSize=store.db.prepare('PRAGMA page_size').get()?.page_size||4096
  const freelistPages=store.db.prepare('PRAGMA freelist_count').get()?.freelist_count||0
  const autoVacuumMode=store.db.prepare('PRAGMA auto_vacuum').get()?.auto_vacuum||0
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
    const configured=manual&&days!==undefined?retentionDays:normalizeRetentionDays(prefs.retentionDays)
    const interrupted=()=>({...storageStatus(store,{cacheRoot}),skipped:'transfer_active'})
    if(isTransferActive?.())return interrupted()
    if(manual&&days!==undefined&&prefs.retentionDays!==retentionDays)
      store.setPref('prefs',{...prefs,retentionDays})
    if(retentionDays==='off'){
      const status=storageStatus(store,{cacheRoot})
      const report={ranAt:Date.now(),retentionDays:'off',disabled:true,scannedSteps:0,expiredSteps:0,freedOutputBytes:0,compactedDelegateJobs:0,purgedAgentNames:0,purgedAgentPids:0,vacuumedPages:0,dbBytes:status.dbBytes,freelistBytes:status.freelistBytes,autoVacuumMode:status.autoVacuumMode}
      store.setPref('retention:last',report)
      return {...status,lastRun:report}
    }
    const parts=maintain(store,{...options,cacheRoot,retentionDays})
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
      // Une opération disque peut coûter plus que le budget. Toujours rendre
      // la main après quatre petits blocs, même quand les données sont en mémoire.
      for(let n=0;n<4;n++){
        step=parts.next()
        if(step.done||performance.now()-begin>=8)break
      }
      longest=Math.max(longest,performance.now()-begin)
      if(step.done){
        const report=step.value
        const status=storageStatus(store,{cacheRoot})
        report.durationMs=Math.round((performance.now()-started)*10)/10
        report.longestSliceMs=Math.round(Math.max(longest,performance.now()-begin)*10)/10
        store.setPref('retention:last',report)
        options.tracer?.recordRetention?.(report)
        return {...status,lastRun:report}
      }
      // Ni itérateur de base ni transaction ouverte pendant cette pause.
      await pause(2)
    }
  }finally{running.delete(store)}
}

function* maintain(store,{retentionDays,cacheRoot,vacuumPages=1024,manual=false,resetCursor=false}){
  const now=Date.now()
  const cutoff=now-retentionDays*DAY_MS
  const prev=store.pref('retention:cursorState',null)
  const maxStepId=store.one('SELECT coalesce(max(id),0) AS last FROM steps').last
  const resume=!resetCursor&&prev?.retentionDays===retentionDays&&prev.cursor<=maxStepId
  let scanId=resume?Math.max(0,Number(prev.cursor)||0):0
  // Finir le tour commencé, même si d’autres étapes arrivent entre-temps.
  const ceiling=resume&&prev.ceiling>scanId?Math.min(prev.ceiling,maxStepId):maxStepId
  // L’ancien format ne mémorisait pas les lignes écartées lorsqu’un agent
  // travaillait. Revoir une fois le début après avoir terminé le tour commencé.
  const legacy=resume&&prev.format!==2&&scanId>0
  let revisit=legacy?1:resume&&prev.revisit>0?prev.revisit:Infinity
  const continuing=resume&&prev.ceiling>scanId
  const limit=manual?60000:8000
  let expiredSteps=0,freedOutputBytes=0,scannedSteps=0,stubHash,stubCompressed
  function* scan(cursor,end,stopOnRecent,defer){
    let pageSizeRead=0,allRecent=true

    while(scannedSteps<limit&&cursor<end){
      const from=cursor
      store.transaction(()=>{
        const rows=store.all(`
          SELECT s.id,s.thread,s.turn,s.time,s.kind,s.status,s.label,s.detail,
            coalesce(c.state,'active') AS custody
          FROM steps s
          JOIN threads f ON f.id=s.thread
          LEFT JOIN custody c ON c.agent=f.agent
          WHERE s.id>? AND s.id<=? ORDER BY s.id LIMIT ?`,cursor,end,
          Math.min(32,limit-scannedSteps,RECENT_PAGE-pageSizeRead))
        let volume=0
        for(const row of rows){
          const recent=row.time>=cutoff
          // Éviter la consultation aléatoire du gros index des sorties quand
          // la date ou le type suffisent à exclure la ligne.
          const bytes=recent||isProtectedStep(row)?0:
            store.one('SELECT octet_length(bytes) AS n FROM outputs WHERE hash=?',row.detail)?.n
          if(volume>0&&volume+bytes>MAX_WRITE_BYTES)break
          cursor=row.id
          scannedSteps++
          pageSizeRead++
          if(recent){defer(cursor);continue}
          allRecent=false
          if(!(bytes>MIN_OUTPUT_BYTES))continue
          const turn=store.one("SELECT json_extract(meta,'$.status') AS status FROM turns WHERE thread=? AND turn=?",row.thread,row.turn)
          if(row.custody!=='active'||!closedSteps.has(row.status)||(turn&&!closedSteps.has(turn.status))||
            store.one("SELECT 1 FROM jobs WHERE thread=? AND phase NOT IN ('finished','cancelled','refused','failed') LIMIT 1",row.thread)){
            defer(cursor)
            continue
          }
          if(!stubHash){
            const stubRaw=JSON.stringify({
              expired:true,retentionDays,purgedAt:now,
              notice:'Sortie technique brute purgée automatiquement selon votre règle de conservation ('+retentionDays+(retentionDays>1?' jours':' jour')+'). Les messages et réponses de la conversation sont intégralement conservés.'
            })
            stubHash=digest(stubRaw)
            stubCompressed=deflateRawSync(stubRaw,{level:1})
          }
          store.run('INSERT OR IGNORE INTO outputs(hash,bytes) VALUES(?,?)',stubHash,stubCompressed)
          const changed=store.run('UPDATE steps SET detail=? WHERE id=? AND detail=?',stubHash,row.id,row.detail).changes
          if(changed){
            volume+=bytes
            expiredSteps++
            freedOutputBytes+=Math.max(0,bytes-stubCompressed.length)
          }
        }
      })
      // Une étape peut disparaître avec son importation entre deux passages.
      // Une plage sans ligne est entièrement parcourue, même si sa dernière clé a disparu.
      if(cursor===from){cursor=end;break}
      yield
      // Au premier passage, s’arrêter comme avant sur une page entière récente.
      // Au suivant, avancer à plein débit jusqu’au plafond déjà enregistré.
      if(pageSizeRead===RECENT_PAGE){
        if(allRecent&&stopOnRecent)break
        pageSizeRead=0
        allRecent=true
      }
    }
    return cursor
  }

  // Si les importations avancent plus vite que le parcours historique,
  // réserver une page au bout du fichier sans déplacer le point de reprise.
  // Les deux lectures se partagent le même budget.
  if(resume&&prev.format===2&&maxStepId!==prev.maxStepId&&maxStepId-scanId>limit){
    yield* scan(maxStepId-RECENT_PAGE,maxStepId,false,()=>{})
  }
  scanId=yield* scan(scanId,ceiling,!continuing,id=>{revisit=Math.min(revisit,id)})
  const done=scanId>=ceiling
  // Une importation peut reprendre les identifiants libérés en fin de table.
  // Une fois toutes les lignes traitées, laisser le prochain tour les revoir.
  const nextCursor=done?(revisit<Infinity?revisit-1:0):scanId
  const position={format:2,cursor:nextCursor,maxStepId,retentionDays,updatedAt:now}
  if(!done){
    position.ceiling=ceiling
    if(revisit<Infinity)position.revisit=revisit
  }

  // Ne vider que le journal intermédiaire des tâches réellement terminées.
  let compactedDelegateJobs=0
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
  const cache={purgedPids:0,purgedNames:0}
  let cacheDeferred=false
  try{yield* cleanCacheFiles({cacheRoot,cutoff,store},cache)}
  catch(error){
    // Un refus d’accès aux marqueurs de processus ne doit pas annuler
    // l’avancement des sorties. Ne pas recopier le chemin dans les traces.
    if(!error?.syscall)throw error
    cacheDeferred=true
  }

  let vacuumedPages=0
  const autoVacuumMode=store.db.prepare('PRAGMA auto_vacuum').get()?.auto_vacuum||0
  // La recopie du journal reste assurée par le suivi en arrière-plan et le
  // seuil de secours de SQLite. Ne pas la forcer sur le fil des requêtes.
  if(autoVacuumMode===2&&vacuumPages>0){
    const free=()=>store.db.prepare('PRAGMA freelist_count').get().freelist_count
    const budget=Math.min(2048,Math.max(1,vacuumPages|0))
    while(vacuumedPages<budget){
      const before=free()
      if(!before)break
      try{store.db.exec('PRAGMA incremental_vacuum('+Math.min(32,budget-vacuumedPages)+')')}
      catch{break}
      const count=before-free()
      if(count<=0)break
      vacuumedPages+=count
      yield
    }
  }
  const dbPath=store.db.location?.()||''
  const pageSize=store.db.prepare('PRAGMA page_size').get()?.page_size||4096
  const freelistPages=store.db.prepare('PRAGMA freelist_count').get()?.freelist_count||0
  store.transaction(()=>{
    store.setPref('retention:cursor',nextCursor)
    store.setPref('retention:cursorState',position)
  })
  return {
    ranAt:now,retentionDays,scannedSteps,cursor:nextCursor,maxStepId,
    morePending:!done||ceiling<maxStepId,expiredSteps,freedOutputBytes,compactedDelegateJobs,
    purgedAgentNames:cache.purgedNames,purgedAgentPids:cache.purgedPids,cacheDeferred,
    vacuumedPages,dbBytes:fileSize(dbPath),freelistBytes:freelistPages*pageSize,autoVacuumMode
  }
}
