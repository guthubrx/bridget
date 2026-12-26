// Lecture privée du coordinateur. Aucune saisie du navigateur ne détermine
// un fichier, une adresse, un chemin d'API ou un en-tête d'authentification.
import { DatabaseSync } from 'node:sqlite'
import { Worker, parentPort, workerData } from 'node:worker_threads'
import { lstatSync,readFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { requireThat } from './store.mjs'
import { bytes } from './network.mjs'
import { quotaRenewal, quotaWindows } from './bridge.mjs'
import { readAnchors } from './anchors.mjs'

const periods=[1,7,30,90]
const count=v=>Number.isSafeInteger(v)&&v>0?v:0
const clean=(text,max=120)=>typeof text==='string'&&!/[\p{Cc}@/\\]/u.test(text)&&!/^account-/i.test(text)?text.trim().slice(0,max):''
const list=v=>Array.isArray(v)?v:[]
const unknown='indisponible'
const seconds=()=>Math.floor(Date.now()/1000)

const knobs=['produce_s_to_a_pct','standalone_s_to_a_pct','verify_s_to_a_pct','escalation_to_s_pct']
export function checkOverview(q){
  if(q?.efficiency){
    const e=q.efficiency,p=q.simulation
    const filter=v=>typeof v==='string'&&/^[\p{L}\p{N}_. +()-]{1,120}$/u.test(v)
    requireThat(Object.keys(q).every(k=>['days','refresh','efficiency','simulation'].includes(k))&&periods.includes(q.days)&&
      (q.refresh===undefined||typeof q.refresh==='boolean')&&Object.keys(e).length===5&&
      ['hour','day','month'].includes(e.step)&&[e.machine,e.provider,e.project].every(filter)&&
      Number.isInteger(e.offset)&&e.offset>=-720&&e.offset<=840,'Vérifiez la période et les filtres d’efficacité.')
    requireThat(p===undefined||p&&Object.keys(p).length===5&&typeof p.preverify_a_to_b==='boolean'&&
      knobs.every(k=>Number.isInteger(p[k])&&p[k]>=0&&p[k]<=(k==='escalation_to_s_pct'?60:100)),
      'Vérifiez les pourcentages de la simulation.')
    return
  }
  requireThat(q&&Object.keys(q).every(k=>['days','refresh','fleet','limits','connections'].includes(k))&&periods.includes(q.days)&&
    (q.refresh===undefined||typeof q.refresh==='boolean')&&(q.fleet===undefined||typeof q.fleet==='boolean')&&
    (q.limits===undefined||typeof q.limits==='boolean')&&!(q.limits&&q.fleet)&&
    (q.connections===undefined||q.connections===true&&q.limits===true),
  'Choisissez une période de 24 heures, 7, 30 ou 90 jours.')
}

// Le moteur de tarification de la console est le seul à connaître les prix.
// Un modèle et une vitesse ont les mêmes taux pour l'ensemble des machines.
// Garder les montants avant l'arrondi d'affichage, y compris les inconnus.
const columns=['input','output','write','read']
function breakdown(r){
  return {input:count(r.input_tokens),output:count(r.output_tokens),write:count(r.cache_creation_tokens),read:count(r.cache_read_tokens)}
}
const volume=s=>s.input+s.output+s.write+s.read
const priceKey=row=>JSON.stringify([row.model,row.speed])
// Les relevés du service et la lecture locale n'ont pas la même transaction.
// Un montant n'est utilisable que si les quantités par tarif concordent aussi.
function sameVolumes(analytics,samples){
  const balances=new Map()
  function add(row,units,direction){
    const key=priceKey({model:clean(row.model)||unknown,speed:row.speed==='fast'?'fast':'standard'})
    if(!balances.has(key))balances.set(key,{input:0,output:0,write:0,read:0})
    const b=balances.get(key)
    for(const k of columns)b[k]+=direction*units[k]
  }
  for(const b of list(analytics.buckets))add(b,breakdown(b),1)
  for(const s of samples)add(s,s,-1)
  return [...balances.values()].every(b=>columns.every(k=>b[k]===0))
}
function prices(analytics){
  const rates=new Map()
  for(const row of list(analytics?.buckets)){
    if(!row.priced)continue
    const key=priceKey(row)
    if(!rates.has(key))rates.set(key,{input:0,output:0,write:0,read:0,usd:[0,0,0,0]})
    const r=rates.get(key)
    const n=breakdown(row)
    const dollars=[row.input_usd,row.output_usd,row.cache_write_usd,row.cache_read_usd]
    for(const [i,k] of columns.entries()){
      r[k]+=n[k]
      r.usd[i]+=dollars[i]
    }
  }
  return sample=>{
    const r=rates.get(priceKey(sample))
    if(!r)return null
    let amount=0
    for(const [i,k] of columns.entries()){
      if(!sample[k])continue
      if(!r[k]||!Number.isFinite(r.usd[i])||r.usd[i]<0)return null
      amount+=r.usd[i]*(sample[k]/r[k])
    }
    return amount
  }
}

// Les identifiants techniques de connexion peuvent contenir le nom du
// titulaire. Ne jamais présenter provider_kind comme nom de moteur.
function provider(kind,source,model){
  const k=String(kind||'').toLowerCase(),s=String(source||'').toLowerCase()
  if(/glm|gclaude/.test(k)||/glm/i.test(model))return 'glm'
  if(k.includes('cursor'))return 'cursor'
  if(k.includes('antigravity')||s==='acp')return 'antigravity'
  if(k.includes('codex')||s.includes('codex')||/^gpt-/i.test(model))return 'codex'
  if(k.includes('claude')||s.includes('claude')||/claude|sonnet|haiku|opus/i.test(model))return 'claude'
  if(k.includes('gemini')||/gemini/i.test(model))return 'gemini'
  return 'other'
}
function projectName(cwd){
  const parts=String(cwd||'').split('/').filter(Boolean)
  const i=parts.findIndex(t=>t==='.worktrees'||t==='.bridget-commit-views')
  return clean(i>0?parts[i-1]:parts.at(-1))
}
function aggregateOnly(analytics,days,now){
  const samples=list(analytics?.buckets).map((b,i)=>({
    id:i,at:Date.parse(b.day_utc+'T00:00:00Z')/1000,...breakdown(b),project:clean(b.project),
    machine:clean(b.machine),provider:clean(b.provider),model:clean(b.model)||unknown,speed:b.speed==='fast'?'fast':'standard',
    cost:b.priced&&Number.isFinite(b.total_usd)?b.total_usd:null,n:count(b.samples)
  }))
  requireThat(samples.length&&samples.length<=20000&&samples.every(s=>Number.isFinite(s.at))&&
    samples.reduce((n,s)=>n+volume(s),0)===analytics?.totals?.processed_tokens,
  'Le détail des mesures est trop volumineux. Réduisez la période.')
  return {now,days,samples,missions:[],limited:true,priced:true,totalCost:analytics.totals.total_usd}
}

function groups(db,refs){
  const byTask=new Map()
  // Ne lire que les arêtes. Les textes, extraits de résultats et mandats
  // ne sont pas nécessaires pour montrer les dépendances.
  // Le titulaire courant peut avoir remplacé une tentative antérieure.
  // Chercher dans la table de liaison, seulement pour la sélection.
  const rows=db.prepare(`SELECT t.task_id AS attempt,g.graph_id AS id,g.owner,g.owner_instance AS instance,g.request_id AS request,
    json_extract(e.value,'$.task_id') AS task,t.step_id AS step,json_extract(e.value,'$.depends_on') AS needs
    FROM native_delegation_graph_tasks t JOIN native_delegation_graphs g ON g.graph_id=t.graph_id,
      json_each(g.payload,'$.steps') e
    WHERE t.task_id IN (SELECT value FROM json_each(?)) AND json_extract(e.value,'$.step_id')=t.step_id`)
  for(const r of rows.iterate(refs))byTask.set(r.attempt,byTask.has(r.attempt)?null:r)
  return byTask
}
function work(db,since,samples,limit){
  const wanted=new Set(samples.map(s=>s.task).filter(Boolean))
  const tasks=new Map()
  const rows=db.prepare(`SELECT task_id AS id,owner_instance AS instance,request_id AS request,
    json_extract(payload,'$.owner') AS owner,json_extract(payload,'$.child') AS child,
    json_extract(payload,'$.parent_task_id') AS parent,json_extract(payload,'$.cwd') AS cwd,
    json_extract(payload,'$.remote_placement.machine_id') AS machine,
    json_extract(payload,'$.request.model') AS model,json_extract(payload,'$.request.agent_type') AS engine,
    json_extract(payload,'$.request.effort') AS effort,json_extract(payload,'$.service_tier') AS tier,
    json_extract(payload,'$.round') AS round,json_extract(payload,'$.state') AS state,
    json_extract(payload,'$.created_at') AS created,json_extract(payload,'$.started_at') AS started,
    json_extract(payload,'$.completed_at') AS ended,json_extract(payload,'$.updated_at') AS updated,
    json_extract(payload,'$.roadmap_ref.item_id') AS item,json_extract(payload,'$.roadmap_ref.project_id') AS tracker,
    json_extract(payload,'$.quota_hold') IS NOT NULL AS paused
    FROM native_delegations
    WHERE task_id IN (SELECT value FROM json_each(?1)) OR max(coalesce(created,0),coalesce(ended,0),coalesce(updated,0))>=?2
       OR coalesce(state,'') NOT IN ('cancelled','failed','refused','result_available','completed','expired','finished','stopped')
    ORDER BY rowid DESC LIMIT ?3`).all({'1':JSON.stringify([...wanted]),'2':since,'3':limit+1})
  for(const r of rows)wanted.add(r.id)
  if(rows.length>limit||wanted.size>limit)return null
  const refs=JSON.stringify([...wanted])
  const graphs=groups(db,refs)
  for(const r of rows){
    const g=graphs.get(r.id)
    const same=g&&g.owner===r.owner&&g.instance===r.instance
    const group=same?g.id:null
    const depends=same&&g.needs?list(JSON.parse(g.needs)).map(s=>clean(s)).filter(Boolean).slice(0,100):[]
    const m={id:r.id,owner:r.owner,child:r.child,parent:r.parent,request:same?g.request:null,group,
      step:same?clean(g.step):'',earlier:Boolean(same&&g.task!==r.id),depends,project:projectName(r.cwd),machine:clean(r.machine),model:clean(r.model),
      engine:provider(r.engine,'',r.model),effort:clean(r.effort),speed:['fast','priority'].includes(String(r.tier||'').trim().toLowerCase())?'fast':'standard',
      round:count(r.round),state:clean(r.state),created:count(r.created),started:count(r.started),ended:count(r.ended),
      updated:count(r.updated),paused:Boolean(r.paused),item:clean(r.item),tracker:clean(r.tracker),admission:null}
    tasks.set(m.id,m)
  }
  // Les mesures peuvent survivre au dossier d'exécution. Conserver alors
  // la mission historique. Le graphe peut encore prouver le propriétaire,
  // contrairement à un identifiant de demande isolé après purge.
  for(const s of samples){
    if(!s.task||tasks.has(s.task))continue
    const g=graphs.get(s.task)
    const group=g&&g.id===s.graphId&&g.step===s.step?g.id:null
    tasks.set(s.task,{id:s.task,child:s.agent,owner:group?g.owner:null,group,
      request:group?g.request:null,step:group?clean(g.step):'',earlier:!!group&&g.task!==s.task,
      project:projectName(s.project),machine:clean(s.machine),engine:provider(s.kind,s.source,s.model),
      state:clean(s.taskState),model:clean(s.model),speed:'standard',item:clean(s.item),
      measured:s.at,retained:true,depends:group&&g.needs?list(JSON.parse(g.needs)).map(v=>clean(v)).slice(0,100):[]})
  }
  // Résoudre aussi les admissions des travaux sans mesure. Les graphes ont
  // une clé collective. Une décision ambiguë ne désigne jamais un abonnement.
  const decisions=db.prepare(`SELECT r.task_id AS task,r.request_id AS request,r.owner,
    json_extract(r.metadata,'$.decision.connection_id') AS account,
    json_extract(r.metadata,'$.decision.engine') AS engine,
    json_extract(r.metadata,'$.decision.model') AS model,
    json_extract(r.metadata,'$.decision.machine_id') AS machine,
    json_extract(r.metadata,'$.decision.effort') AS effort
    FROM auto_admission_receipts r JOIN native_delegations d
    ON d.task_id=r.task_id AND d.request_id=r.request_id AND r.owner=json_extract(d.payload,'$.owner')
    WHERE r.task_id IN (SELECT value FROM json_each(?))`)
  const seen=new Set()
  for(const d of decisions.iterate(refs)){
    const m=tasks.get(d.task)
    if(!m||m.retained||m.owner!==d.owner)continue
    if(seen.has(m.id)){m.admission=null;if(!m.group)m.request=null;continue}
    seen.add(m.id)
    if(!m.group)m.request=d.request
    m.admission={account:clean(d.account),machine:clean(d.machine),engine:clean(d.engine),model:clean(d.model),effort:clean(d.effort)}
  }
  return tasks
}

export function readMeasures(db,{days,now,analytics=null,limit=20000}){
  checkOverview({days})
  const since=now-days*86400
  if(analytics?.now!==now||analytics?.since_ts!==since)analytics=null
  // Une ligne par clé de mesure. La jointure d'attribution est unique sur
  // l'agent. Les reçus et les graphes ne participent jamais à cette somme.
  const source=db.prepare(`SELECT s.id,s.observed_at AS at,s.agent,s.provider_kind AS kind,s.source,s.model,
    s.input_tokens AS input,s.output_tokens AS output,s.cache_creation_input_tokens AS cw,s.cache_read_input_tokens AS cr,
    a.task_id AS task,a.machine,a.project,a.step_id AS step,a.graph_id AS graphId,a.task_state AS taskState,a.roadmap_item AS item
    FROM usage_samples s LEFT JOIN usage_attribution a ON a.agent_id=s.agent
    WHERE s.observed_at>=? AND s.observed_at<=? ORDER BY s.observed_at DESC,s.id DESC LIMIT ?`)
  const rows=source.all(since,now,limit+1)
  if(rows.length>limit)return aggregateOnly(analytics,days,now)
  const tasks=work(db,since,rows,limit)
  if(!tasks)return aggregateOnly(analytics,days,now)
  const samples=[]
  const ids=new Set()
  let duplicate=false
  for(const r of rows){
    if(ids.has(r.id)){duplicate=true;continue}
    ids.add(r.id)
    const m=tasks.get(r.task)
    const verified=m&&m.child&&m.child===r.agent?m:null
    const model=clean(r.model?.trim()||r.kind?.trim()||r.source?.trim()||'inconnu')||unknown
    const machine=verified?.machine||clean(r.machine)
    const project=verified?.project||projectName(r.project)
    samples.push({id:r.id,at:r.at,input:count(r.input),output:count(r.output),write:count(r.cw),read:count(r.cr),
      project,machine,model,speed:verified?.speed||'standard',provider:provider(r.kind,r.source,model),
      task:verified?.id||null,cost:null,n:1})
  }
  const total=samples.reduce((n,r)=>n+volume(r),0)
  const priced=!!analytics&&analytics.samples_count===samples.length&&analytics.totals?.processed_tokens===total&&
    sameVolumes(analytics,samples)
  if(priced){
    const value=prices(analytics)
    for(const s of samples)s.cost=value(s)
  }
  return {now,days,samples,missions:[...tasks.values()],priced,duplicate,
    totalCost:priced?analytics.totals.total_usd:null,saved:priced?analytics.totals.cache_savings_usd:null}
}

export async function fleetStatus(read){
  const [inventory,log]=await Promise.all(['machines','incidents'].map(name=>read(name).catch(()=>null)))
  const machines=Array.isArray(inventory?.machines)?inventory.machines.slice(0,256).map(m=>({
    id:clean(m.machine_id),reachable:typeof m.reachable==='boolean'?m.reachable:null,version:clean(m.bridget_version),
    system:clean(m.os),master:!!m.is_master,engines:list(m.clients).filter(e=>e.installed).map(e=>clean(e.id)).filter(Boolean),
    diskFree:Number.isFinite(m.disk?.available_bytes)?m.disk.available_bytes:null
  })):null
  const incidents=Array.isArray(log?.incidents)?log.incidents.slice(0,300).map(i=>({
    id:clean(i.incident_id),title:clean(i.title,160)||'Incident signalé',state:clean(i.status),
    severity:clean(i.severity),count:count(i.occurrences),at:count(i.updated_at)||count(i.created_at),human:i.escalated_human===true
  })):null
  return {now:seconds(),machines,incidents}
}

const quotaPools={
  antigravity:{gemini:'Gemini','3p':'Claude/GPT'},
  claude:{default:'Claude',fable:'Fable'},
  codex:{default:'Codex'},
  cursor:{default:'Cursor'}
}

function quotaRouting(data){
  const groups=Map.groupBy(list(data.arbitrage).filter(r=>r&&Object.hasOwn(quotaPools,r.engine)&&
    Object.hasOwn(quotaPools[r.engine],r.pool)&&['auto','relay','manual'].includes(r.mode)),r=>r.engine+'/'+r.pool)
  return [...groups.values()].flatMap(rows=>{
    if(rows.length!==1)return []
    const [row]=rows
    const preferred=list(row.ranking).filter(r=>r.is_recommended===true)
    const winner=preferred.length===1?preferred[0]:null
    const matches=winner?.account_key&&winner.account_key===row.recommended_account_key&&
      winner.eligible===true&&winner.enabled===true&&winner.logged_in===true?
      data.subscriptions.flatMap((s,i)=>s.engine===row.engine&&(s.account_email||s.account_id||s.id)===winner.account_key&&
        s.logged_in!==false?[i]:[]):[]
    const index=matches.length===1?matches[0]:null
    return [{engine:row.engine,family:quotaPools[row.engine][row.pool],mode:row.mode,account:index}]
  })
}

const manageableEngine=engine=>['antigravity','claude','codex'].includes(engine)
const machineId=id=>typeof id==='string'&&/^[a-z0-9._-]{1,80}$/i.test(id)
const accountKey=(engine,email)=>`${engine}/${email.toLowerCase()}`

// L'indicateur `online` des quotas dit seulement qu'une mesure a réussi.
// L'état des connexions, lui, interroge réellement chaque machine.
export function machineOnline(data,status,id){
  const probes=list(status?.connections).filter(c=>c?.machine_id===id)
  if(probes.length)return probes.some(c=>c.auth_state!=='machine_unreachable')
  return list(data?.machines).find(m=>m?.machine_id===id)?.online
}
// Ne publier que les décomptes. Une connexion ouverte ne prouve aucune affectation.
export function activeAssignments(db){
  return db.prepare(`WITH running AS (
    SELECT d.task_id, json_extract(r.metadata,'$.decision.engine') AS engine,
      json_extract(r.metadata,'$.decision.connection_id') AS connection,
      json_extract(r.metadata,'$.decision.machine_id') AS machine,
      json_extract(d.payload,'$.remote_placement.machine_id') AS placed,
      json_extract(d.payload,'$.request.agent_type') AS agent
    FROM native_delegations d LEFT JOIN auto_admission_receipts r
      ON d.task_id=r.task_id AND d.request_id=r.request_id AND r.owner=json_extract(d.payload,'$.owner')
    WHERE json_extract(d.payload,'$.state')='working'
      AND json_extract(d.payload,'$.quota_hold') IS NULL
      AND json_extract(d.payload,'$.completed_at') IS NULL
    GROUP BY d.task_id HAVING count(*)=1
  ) SELECT engine,coalesce(placed,machine) AS station,
    CASE WHEN placed IS NULL OR placed=machine THEN connection END AS confirmed,agent,
    count(*) AS total FROM running GROUP BY engine,station,confirmed,agent`).all()
    .map(r=>({engine:r.engine,machine:r.station,connection:r.confirmed,agent:r.agent,total:r.total}))
}

function readAssignments(path){
  let db
  try{
    const file=join(path,'bridget.db')
    privateFile(file)
    db=new DatabaseSync(file,{readOnly:true,allowExtension:false})
    db.exec('PRAGMA query_only=ON;PRAGMA trusted_schema=OFF;PRAGMA busy_timeout=1000')
    return activeAssignments(db)
  }catch{return null}finally{db?.close()}
}

function connectionView(data,status,assignments){
  if(!Array.isArray(status?.known_machines)||!Array.isArray(status.connections))return null
  const machines=[...new Set(status.known_machines.filter(machineId))]
  if(!machines.length||machines.length>100||status.connections.length>5000)return null
  const online=new Map(machines.map(id=>[id,machineOnline(data,status,id)]))
  const records=Map.groupBy(status.connections.filter(c=>machineId(c?.machine_id)&&typeof c.engine==='string'),c=>`${c.engine}/${c.machine_id}`)
  const subscriptionKeys=Map.groupBy(data.subscriptions.filter(r=>typeof r.account_email==='string'),r=>accountKey(r.engine,r.account_email))
  return (r,email)=>{
    const actionable=Boolean(email&&manageableEngine(r.engine)&&subscriptionKeys.get(accountKey(r.engine,email))?.length===1)
    const ids=new Set(list(r.connection_ids))
    return machines.map(id=>{
      const current=records.get(`${r.engine}/${id}`)||[]
      const matching=current.filter(c=>email&&c.account_email?String(c.account_email).toLowerCase()===email.toLowerCase():
        ids.has(c.connection_id)||list(c.covered_connections).some(alias=>ids.has(alias)))
      const connected=matching.filter(c=>c.auth_state==='authenticated')
      if(online.get(id)===false)return {id,state:'offline'}
      if(current.length&&current.every(c=>c.auth_state==='binary_missing'))return {id,state:'missing'}
      if(connected.length){
        const result={id,state:'connected',replace:actionable}
        if(assignments&&email&&subscriptionKeys.get(accountKey(r.engine,email))?.length===1){
          const owns=(c,key)=>c.connection_id===key||list(c.covered_connections).includes(key)
          result.running=assignments.filter(a=>a.engine===r.engine&&a.machine===id&&a.connection&&
            connected.some(c=>owns(c,a.connection)&&a.agent&&(a.agent===a.connection||a.agent===c.agent_type))&&
            !current.some(c=>!matching.includes(c)&&owns(c,a.connection)))
            .reduce((n,a)=>n+count(a.total),0)
        }
        return result
      }
      const locked=rows=>rows.some(c=>c.auth_state==='keychain_locked')
      if(locked(matching))return {id,state:'locked'}
      const canPrepare=current.some(c=>!c.managed&&typeof c.connection_id==='string'&&
        !/^(?:detected-)|glm/i.test(c.connection_id)&&['authenticated','unauthenticated'].includes(c.auth_state))
      const canResume=matching.length===1&&matching[0].auth_state==='unauthenticated'
      return {id,state:actionable&&(canResume||canPrepare)?'connect':locked(current)?'locked':current.length?'unavailable':'unknown'}
    })
  }
}

export function publicLimits(data,now=seconds(),withAccountEmail=false,status,assignments){
  requireThat(Array.isArray(data?.subscriptions)&&data.subscriptions.length<=1000,'Quotas indisponibles.')
  if(withAccountEmail){
    // Un ancien relevé déconnecté ne constitue pas un second abonnement.
    const active=new Set(data.subscriptions.filter(s=>s.logged_in===true&&typeof s.account_email==='string'&&s.account_email.includes('@'))
      .map(s=>accountKey(s.engine,s.account_email)))
    data={...data,subscriptions:data.subscriptions.filter(s=>s.logged_in!==false||typeof s.account_email!=='string'||
      !active.has(accountKey(s.engine,s.account_email)))}
  }
  const connections=withAccountEmail?connectionView(data,status,assignments):null
  const accounts=data.subscriptions.map(r=>{
    const listed=list(r.machines)
    const machines=[...new Set((listed.length?listed:[r.machine_id]).map(m=>clean(m)).filter(Boolean))]
    const ttl=data.cache_ttl_secs||300
    // Un relevé Codex est complet : une durée absente du dernier n'est plus publiée.
    const latest=r.engine==='codex'&&r.source_state==='live_probe'?Math.max(0,...list(r.windows).map(w=>count(w?.observed_at))):0
    const published=latest?{...r,windows:r.windows.filter(w=>!count(w?.observed_at)||latest-w.observed_at<=ttl||
      ['rejected','rate_limit_reached'].includes(w.status))}:r
    const windows=quotaWindows(published,r.engine,undefined,data).map(w=>({...w,
      label:r.engine==='antigravity'&&/^Claude\/GPT · (5h|7j)$/.test(w.label)?w.label:clean(w.label,60)||'Durée non précisée'}))
    const observed=count(r.observed_at)
    const observationsStale=!observed||now-observed>ttl||r.source_state!=='live_probe'
    const current=windows.filter(w=>!w.passed&&(!w.resets||w.resets>now)&&w.observed&&now-w.observed<=ttl)
    const stale=observationsStale||windows.length>0&&current.length===0
    const empty=!observationsStale&&current.length>0&&current.every(w=>w.blocked||w.percent===0)
    const hasCredits=r.engine==='codex'&&(r.credits_unlimited===true||Number(r.credits_balance)>0)
    // Les surnoms libres restent sur le poste du projet.
    const name=clean(r.account_label,80)
    const label=/^(principal|personnel|travail|secours|renfort|studio|production|test|pro|équipe|cursor|glm)$/iu.test(name)?name:''
    const email=r.account_email
    const identity=withAccountEmail&&typeof email==='string'&&email.length<=254&&
      /^[a-z0-9.!#$%&'*+=?^_`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(email)?{email}:{}
    if(identity.email){
      const matches=list(data.arbitrage).filter(pool=>pool.engine===r.engine).flatMap(pool=>list(pool.ranking))
        .filter(a=>a.account_key?.toLowerCase()===identity.email.toLowerCase())
      const a=matches[0]
      identity.plan=clean(a?.plan_label||r.plan_type,60)
      identity.price=Number.isFinite(a?.monthly_price)?a.monthly_price:null
      identity.currency=a?.currency==='€'?'€':'$'
      // Le classement met zéro par défaut même si le fournisseur ne publie aucun solde.
      const source=r.manual_resets_available!=null?r:a?.manual_resets_available>0?a:null
      const resets=source?.manual_resets_available
      if(Number.isSafeInteger(resets)&&resets>=0){
        identity.resets=resets
        identity.expirations=list(source.manual_reset_expirations).filter(t=>Number.isSafeInteger(t)&&t>now).sort((a,b)=>a-b)
      }
    }
    return {engine:clean(r.engine),label,observed,machines,windows,stale,ttl,observationsStale,renewal:quotaRenewal(data,r),disabled:r.logged_in===false,
      fresh:r.logged_in===true&&!stale,empty,hasCredits,exhausted:empty&&!hasCredits,...identity,
      ...(connections?{placements:connections(r,identity.email)}:{})}
  })
  const activity={}
  if(connections&&assignments){
    // Afficher les missions non attribuables sans exposer de clé de connexion.
    const known=new Map()
    for(const a of accounts)for(const m of a.placements){
      if(!m.running)continue
      const key=JSON.stringify([a.engine,m.id])
      known.set(key,(known.get(key)||0)+m.running)
    }
    const totals=Map.groupBy(assignments,a=>JSON.stringify([a.engine,a.machine]))
    activity.unidentified=[...totals].flatMap(([key,rows])=>{
      const total=rows.reduce((n,r)=>n+count(r.total),0)-(known.get(key)||0)
      const {engine,machine}=rows[0]
      return total>0?[{engine:clean(engine),machine:machineId(machine)?machine:'',total}]:[]
    })
  }
  return {accounts,now,routing:quotaRouting(data),...activity,...(connections?{placementsAvailable:true}:{})}
}
function privateFile(path){
  const st=lstatSync(path)
  requireThat(st.isFile()&&st.uid===process.getuid()&&!(st.mode&0o077),'Source de mesure non protégée.')
}
export function accountRequest(path,body){
  return consoleRead(join(homedir(),'.cache','bridget-core'),path,body,45000)
}
async function consoleRead(home,name,body,timeout=12000){
  const file=join(home,'console-session.json')
  privateFile(file)
  const auth=JSON.parse(readFileSync(file,'utf8'))
  requireThat(auth.port===4747&&/^[a-z0-9-]+$/i.test(auth.client_token||'')&&/^[a-z0-9-]+$/i.test(auth.session_id||''),
    'La console locale ne fournit pas de lecture.')
  const response=await fetch('http://127.0.0.1:4747/api/'+name,{redirect:'error',signal:AbortSignal.timeout(timeout),
    ...(body?{method:'POST',body:JSON.stringify(body)}:{}),
    headers:{...(body?{origin:'http://127.0.0.1:4747','content-type':'application/json'}:{}),cookie:'bridget_console_sid_4747='+auth.session_id,'x-bridget-token':auth.client_token}})
  if(!response.ok||!response.body){
    // Un refus d'écriture (4xx) porte sa cause. Une panne (5xx) laisse le résultat incertain.
    const refusal=body&&response.status>=400&&response.status<500?(await response.json().catch(()=>null))?.message:undefined
    throw Object.assign(Error('Lecture indisponible.'),{refusal})
  }
  return JSON.parse((await bytes({headers:{},[Symbol.asyncIterator]:()=>response.body[Symbol.asyncIterator]()},24*1024*1024)).toString())
}

async function obtain(settings){
  const {path,kind,args,withAccountEmail}=settings
  const read=name=>consoleRead(path,name)
  if(kind==='efficiency'){
    checkOverview(args)
    const {machine,provider,project,step,offset}=args.efficiency
    const filters={window_days:args.days,machine,provider,project}
    if(args.simulation){
      // La console limite elle-même le détail horaire à 14 jours.
      const window_days=step==='hour'?Math.min(14,args.days):args.days
      const simulation=await consoleRead(path,'usage/efficiency/simulate',{...filters,...args.simulation,window_days})
      requireThat(simulation?.window_days===window_days&&Number.isFinite(simulation.simulated_api_usd),'Simulation incomplète.')
      return {now:seconds(),simulation}
    }
    const query=new URLSearchParams({...filters,step,tz_offset_min:offset})
    const data=await read('usage/efficiency?'+query)
    requireThat(data?.window_days===args.days&&data.step===step&&Array.isArray(data.series)&&
      Number.isSafeInteger(data.kpis?.total_tasks),'Rapport d’efficacité incomplet.')
    return data
  }
  if(kind==='fleet')return fleetStatus(read)
  if(kind==='limits'){
    // L'état des comptes interroge chaque machine et ralentit sur un serveur chargé.
    const [data,status]=await Promise.all([consoleRead(path,'usage',undefined,30000),
      args.connections&&withAccountEmail?consoleRead(path,'status',undefined,30000):null])
    return publicLimits(data,seconds(),withAccountEmail,status,status?readAssignments(path):null)
  }
  let analytics
  if(kind==='measures'){
    checkOverview(args)
    const report=await read('usage/analytics?window_days='+args.days).catch(()=>null)
    analytics=report?.degraded?null:report?.analytics
  }
  const file=join(path,kind==='measures'?'bridget.db':'desktop.db')
  privateFile(file)
  const db=new DatabaseSync(file,{readOnly:true,allowExtension:false})
  try{
    db.exec('PRAGMA query_only=ON;PRAGMA trusted_schema=OFF;PRAGMA busy_timeout=1000;PRAGMA cache_size=-32768;BEGIN')
    if(kind==='anchors')return readAnchors(db,args,settings.memo)
    const at=seconds()
    const now=analytics?.now&&Math.abs(analytics.now-at)<60?analytics.now:at
    return readMeasures(db,{days:args.days,now,analytics})
  }finally{db.close()}
}

if(workerData?.job==='bureau-mesures'){
  obtain(workerData).then(data=>parentPort.postMessage({data,calls:workerData.memo?.calls}),
    ()=>parentPort.postMessage({error:true}))
}

// Un lecteur court n'a aucun accès en écriture. Sa fin ferme le cliché même
// si l'appelant se déconnecte. Le contenu d'une erreur SQL n'est pas publié.
export function readIsolated(kind,args,dir,memo,withAccountEmail=false){
  const path=kind==='anchors'?dir:join(homedir(),'.cache','bridget-core')
  return new Promise((resolve,reject)=>{
    const worker=new Worker(new URL(import.meta.url),{workerData:{job:'bureau-mesures',kind,args,path,memo,withAccountEmail},execArgv:[]})
    // Le lecteur a reçu une copie. En cas d’échec, repartir sans empreintes.
    if(memo)delete memo.calls
    const failed=()=>reject(Error('Mesures indisponibles. Vérifiez le poste de mesure ou réduisez la période.'))
    const timer=setTimeout(()=>worker.terminate(),45000)
    worker.once('error',failed)
    worker.once('message',m=>{
      if(m.error)return failed()
      if(memo)memo.calls=m.calls
      resolve(m.data)
    })
    worker.once('exit',()=>{clearTimeout(timer);failed()})
  })
}
