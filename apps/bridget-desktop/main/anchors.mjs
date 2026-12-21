// Sur le poste des conversations uniquement. On ne cherche jamais un nom,
// un texte de message ou une date pour attribuer une consommation.
import { createHash } from 'node:crypto'
import { requireThat,uuid } from './store.mjs'
import { unpack,delegation,passageReader } from './history.mjs'

const decode=x=>{
  try{return typeof x==='string'?JSON.parse(x):x}catch{return null}
}
function receipt(out,field,ids=new Set(),depth=0){
  if(!out)return ids
  if(out.isError){ids.failed=true;return ids}
  if(depth>5)throw Error('Reçu imbriqué incomplet.')
  if(Array.isArray(out)){
    for(const entry of out)receipt(entry,field,ids,depth+1)
    return ids
  }
  if(out.type==='text')receipt(decode(out.text),field,ids,depth+1)
  if(typeof out[field]==='string')ids.add(out[field])
  if(out.structuredContent)receipt(out.structuredContent,field,ids,depth+1)
  if(Array.isArray(out.content)){
    for(const part of out.content)
      if(part?.type==='text')receipt(decode(part.text),field,ids,depth+1)
  }
  return ids
}
// Les valeurs conservées entre deux lecteurs ne contiennent aucun identifiant en clair.
const mark=id=>id?digest('admission',id):null
function call(bytes,hash){
  const step=unpack(bytes,2*1024*1024,hash)
  const tool=delegation(step.toolName)
  if(!tool)return null
  const group=tool==='delegate_graph'
  const input=decode(step.input)
  const result=receipt(decode(step.output),group?'graph_id':'task_id')
  return result.failed?null:{group,request:typeof input?.request_id==='string'?mark(input.request_id):null,
    result:[...result].map(mark)}
}
const key=(owner,group,id)=>JSON.stringify([owner,Boolean(group),id])
const threadOnly=(row,why)=>({thread:row.thread,agent:row.agent,generation:row.generation,proof:'thread',why})

function owned(db){
  const rows=db.prepare(`SELECT o.thread,o.address AS owner,f.agent,f.archived,a.project,
    coalesce(c.state,'active') AS custody,coalesce(c.generation,0) AS generation
    FROM origins o JOIN threads f ON f.id=o.thread
    JOIN agents a ON a.id=f.agent AND f.project=a.project AND o.address=a.address
    LEFT JOIN custody c ON c.agent=f.agent WHERE o.source='t3'`).all()
  const byOwner=new Map()
  for(const [owner,entries] of Map.groupBy(rows,r=>r.owner)){
    if(entries.length!==1||entries[0].custody!=='active'||entries[0].archived)continue
    byOwner.set(owner,entries[0])
  }
  return byOwner
}
function nativeJobs(db){
  const rows=db.prepare(`SELECT j.key AS job,j.task,j.thread,j.child,f.agent,
    json_extract(prefs.settings,'$') AS owner,coalesce(c.generation,0) AS generation,
    (SELECT CASE WHEN count(*)=1 THEN max(id) END FROM messages
       WHERE thread=j.thread AND job=j.key AND role='user') AS message
    FROM jobs j JOIN threads f ON j.thread=f.id AND j.project=f.project
    JOIN projects p ON p.id=f.project JOIN prefs ON prefs.key='owner:'||p.identity
    LEFT JOIN custody c ON c.agent=f.agent
    WHERE j.task IS NOT NULL AND j.kind IN ('mission','delegate') AND f.archived=0 AND coalesce(c.state,'active')='active'`).all()
  return Map.groupBy(rows,r=>r.task)
}

// Les preuves d'un même appel peuvent être présentes dans deux tours.
// Regrouper sur toute la durée du fil, indépendamment de la période choisie.
function imported(db,missions,byOwner,memo){
  // Le contenu associé à une empreinte est immuable. Une modification change
  // la clé de l’étape. Les tours, les droits et les conflits restent relus.
  const previous=memo?.calls
  if(memo)memo.calls=new Map()
  const wanted=new Map()
  const ids=new Map(),requests=new Map(),seen=new Map(),unreadable=new Set()
  for(const m of missions){
    const row=byOwner.get(m.owner)
    if(!row||m.parent)continue
    wanted.set(row.thread,row)
    const token=key(m.owner,m.group,mark(m.group||m.id))
    ids.set(token,m)
    if(m.request){
      const k=key(m.owner,m.group,mark(m.request))
      requests.set(k,requests.has(k)&&requests.get(k)!==token?null:token)
    }
  }
  if(!wanted.size)return seen
  // Écarter les copies et les autres fils dès la lecture de l’index.
  // Une deuxième demande du même fil peut être plus ancienne que la période.
  const steps=db.prepare(`SELECT s.thread,s.turn,s.detail FROM steps s
    JOIN turns t ON t.thread=s.thread AND t.turn=s.turn
    WHERE s.kind='dynamic_tool' AND instr(lower(s.label),'bridget')>0 AND instr(lower(s.label),'delegat')>0
    AND s.thread IN (SELECT value FROM json_each(?))
    AND coalesce(json_extract(t.meta,'$.inherited'),0)=0`)
  const data=db.prepare('SELECT bytes FROM outputs WHERE hash=?')
  const cache=new Map()
  for(const s of steps.iterate(JSON.stringify([...wanted.keys()]))){
    const row=wanted.get(s.thread)
    let x=cache.get(s.detail)
    if(x===undefined){
      try{x=previous?.get(s.detail)??call(data.get(s.detail).bytes,s.detail)}catch{unreadable.add(s.thread);continue}
      cache.set(s.detail,x)
      // Borner la mémoire sans tronquer la lecture des réponses inhabituelles.
      if(memo&&x&&x.result.length<=4&&memo.calls.size<8192)memo.calls.set(s.detail,x)
    }
    if(!x)continue
    const asked=x.request&&requests.get(key(row.owner,x.group,x.request))
    const found=x.result.map(id=>key(row.owner,x.group,id))
    for(const k of new Set([asked,...found])){
      if(!k||!ids.has(k))continue
      const m=ids.get(k)
      if(!seen.has(k))seen.set(k,{turn:s.turn})
      const v=seen.get(k)
      if(s.turn!==v.turn)v.multiple=true
      if(found.some(id=>id!==k)||x.request&&m.request&&x.request!==mark(m.request))v.conflict=true
      if(asked===k)v.asked=true
      if(found.includes(k))v.received=true
    }
  }
  const passage=passageReader(db)
  for(const [k,v] of seen){
    const row=byOwner.get(ids.get(k).owner)
    const reason=v.conflict?'conflict':v.multiple?'multiple':unreadable.has(row.thread)?'unreadable':''
    let link=threadOnly(row,reason)
    if(!reason){
      const point=passage(row.thread,v.turn)
      if(point)link={...link,...point,turn:v.turn,why:'',
        proof:v.asked&&v.received?'both':v.received?'receipt':'request'}
      else link.why='passage'
    }
    seen.set(k,link)
  }
  return seen
}

export function readAnchors(db,missions,memo){
  const byOwner=owned(db),jobs=nativeJobs(db)
  const links=imported(db,missions,byOwner,memo)
  const tasks=new Map()
  for(const m of missions)tasks.set(m.id,tasks.has(m.id)?null:m)
  function resolve(m,chain){
    if(!m?.owner||tasks.get(m.id)!==m||chain.has(m.id)||chain.size>16)return null
    if(m.parent){
      const parent=tasks.get(m.parent)
      if(!parent?.child||parent.child!==m.owner)return null
      chain.add(m.id)
      const root=resolve(parent,chain)
      if(!root?.thread)return null
      return {...threadOnly(root,'parent'),proof:'parent'}
    }
    const rows=jobs.get(m.id)
    if(rows){
      if(rows.some(r=>r.owner!==m.owner||r.child&&m.child&&r.child!==m.child||r.thread!==rows[0].thread))return null
      const row=rows[0]
      if(rows.length!==1||!row.message)return threadOnly(row,'multiple')
      return {...threadOnly(row,''),proof:'native',job:row.job,message:row.message,focus:'question'}
    }
    const row=byOwner.get(m.owner)
    if(!row)return null
    return links.get(key(m.owner,m.group,mark(m.group||m.id)))||threadOnly(row,'owner')
  }
  return missions.map(m=>resolve(m,new Set()))
}

// Seul le poste qui détient les échanges connaît leur inventaire. Il indique
// les propriétaires actifs et les missions locales sous une empreinte propre
// à cette lecture. Aucun titre ni texte ne circule pendant cette sélection.
const digest=(nonce,...fields)=>createHash('sha256').update(JSON.stringify([nonce,...fields])).digest('hex')
export function anchorScope(db,nonce){
  requireThat(uuid(nonce),'Demande de rapprochement incorrecte.')
  const names=[...owned(db).keys()].map(owner=>digest(nonce,owner))
  const jobs=db.prepare(`SELECT DISTINCT j.task,json_extract(prefs.settings,'$') AS owner
    FROM jobs j JOIN threads f ON j.thread=f.id AND j.project=f.project
    JOIN projects p ON p.id=f.project JOIN prefs ON prefs.key='owner:'||p.identity
    LEFT JOIN custody c ON c.agent=f.agent
    WHERE j.task IS NOT NULL AND j.kind IN ('mission','delegate')
    AND f.archived=0 AND coalesce(c.state,'active')='active'`)
  for(const r of jobs.iterate())names.push(digest(nonce,r.owner,r.task))
  return names
}
export function localReferences(nonce,names,refs){
  requireThat(Array.isArray(names)&&names.every(n=>typeof n==='string'&&/^[a-f0-9]{64}$/.test(n)),
    'Les références du poste sont indisponibles.')
  const present=new Set(names)
  const known=new Map(refs.map(m=>[m.id,m]))
  const used=new Map()
  function matches(m,depth=0){
    if(!m?.owner||depth>16)return false
    if(used.has(m.id))return used.get(m.id)
    const p=m.parent&&known.get(m.parent)
    const yes=m.parent?!!(p&&p.child===m.owner&&matches(p,depth+1)):
      present.has(digest(nonce,m.owner))||present.has(digest(nonce,m.owner,m.id))
    used.set(m.id,yes)
    return yes
  }
  return refs.filter(m=>matches(m))
}

function validLink(l){
  if(l===null)return true
  if(!l||!uuid(l.thread)||!uuid(l.agent)||!Number.isSafeInteger(l.generation)||l.generation<0)return false
  const fields=['thread','agent','generation','proof','why']
  const exact=more=>Object.keys(l).every(k=>fields.includes(k)||more.includes(k))
  if(l.proof==='thread')return exact([])&&['owner','conflict','multiple','unreadable','passage'].includes(l.why)
  if(l.proof==='parent')return exact([])&&l.why==='parent'
  if(l.why!==''||!Number.isSafeInteger(l.message)||l.message<1)return false
  if(l.proof==='native')return exact(['job','message','focus'])&&uuid(l.job)&&l.focus==='question'
  return ['both','request','receipt'].includes(l.proof)&&['work','question'].includes(l.focus)&&
    exact(['turn','message','focus'])&&typeof l.turn==='string'&&/^[\w.:%-]{1,512}$/.test(l.turn)
}
export function verifiedLinks(refs,reply){
  requireThat(Array.isArray(reply)&&reply.length===refs.length&&reply.every((entry,i)=>
    entry&&Object.keys(entry).length===2&&entry.id===refs[i].id&&validLink(entry.link)),
  'La réponse des échanges est incomplète. Actualisez le relevé.')
  return new Map(reply.map(row=>[row.id,row.link]))
}
