// Cache de lecture persistant (IndexedDB) et fusion des deltas réseau.
// Isolé du coffre cryptographique (bridget-coffre) et de la boîte d'envoi (localStorage).

const DB_NAME='bridget-bureau-cache-v1'
const DB_VERSION=2
const MAX_THREADS_PER_STATION=20
const CACHE_TTL_MS=7*24*3600*1000

const AGENT_STRUCTURAL_KEYS=['quick_access','quick_access_order','groupId','project','parent','relation','root_order','position','snoozedUntil','archived','emptyCandidate','favorite']
const TREE_COLLECTIONS=[
  ['projects',r=>r.id],
  ['businessProjects',r=>r.id],
  ['groups',r=>r.id],
  ['labels',r=>r.id],
  ['agents',r=>r.id],
  ['snoozed',r=>r.id],
  ['alerts',r=>r.id],
  ['jobs',r=>r.key],
  ['recent',r=>r.key],
  ['agentLabels',r=>r.agent+':'+r.label]
]

export function splitStableMarkdownBlocks(text){
  const src=String(text||'')
  if(!src)return []
  const lines=src.split('\n')
  const blocks=[]
  let cur=[]
  let fence=null
  for(const line of lines){
    const m=/^\s*(`{3,}|~{3,})/.exec(line)
    if(m){
      const marker=m[1][0]
      if(!fence)fence={marker,len:m[1].length}
      else if(fence.marker===marker&&m[1].length>=fence.len&&/^\s*(?:`{3,}|~{3,})\s*$/.test(line))fence=null
    }
    if(!fence&&line.trim()===''){
      if(cur.length){blocks.push(cur.join('\n'));cur=[]}
    }else cur.push(line)
  }
  if(cur.length)blocks.push(cur.join('\n'))
  return blocks
}

export function applyChunkDelta(previousText='',event){
  const prev=typeof previousText==='string'?previousText:''
  if(!event||typeof event!=='object')return {text:prev,gap:false}
  if(typeof event.delta==='string'&&Number.isSafeInteger(event.offset)&&event.offset>=0){
    if(event.offset===prev.length)return {text:prev+event.delta,gap:false}
    if(event.offset<prev.length)return {text:prev.slice(0,event.offset)+event.delta,gap:false}
    return {text:prev,gap:true}
  }
  if(typeof event.text==='string')return {text:event.text,gap:false}
  return {text:prev,gap:false}
}

export function applyTreeResponse(current,response){
  if(!response||typeof response!=='object')return {applied:'mismatch',data:null}
  if(response.unchanged===true){
    if(!current?.revision||!Array.isArray(current.agents))return {applied:'mismatch',data:null}
    return {applied:'unchanged',data:{revision:response.revision||current.revision}}
  }
  if(response.delta===true){
    if(!current?.revision||response.baseRevision!==current.revision||!response.patch)return {applied:'mismatch',data:null}
    const next={}
    const colPatches=response.patch.collections||{}
    const changedCollections=Object.keys(colPatches)
    const changedFields=[]
    let agentsStructural=false
    const changedAgentIds=[]
    for(const [name,keyOf] of TREE_COLLECTIONS){
      const patch=colPatches[name]
      if(!patch)continue
      const prevArr=Array.isArray(current[name])?current[name]:[]
      const removed=new Set(patch.remove||[])
      const map=new Map()
      const order=[]
      for(const item of prevArr){
        const k=keyOf(item)
        if(removed.has(k))continue
        map.set(k,item)
        order.push(k)
      }
      if(name==='agents'&&(removed.size>0||Array.isArray(patch.order)))agentsStructural=true
      for(const item of patch.upsert||[]){
        const k=keyOf(item)
        const prevItem=map.get(k)
        if(!prevItem){
          order.push(k)
          if(name==='agents')agentsStructural=true
        }else if(name==='agents'){
          if(AGENT_STRUCTURAL_KEYS.some(f=>prevItem[f]!==item[f]))agentsStructural=true
          changedAgentIds.push(k)
        }
        map.set(k,item)
      }
      const finalOrder=Array.isArray(patch.order)?patch.order:order
      const out=[]
      for(const k of finalOrder){
        const item=map.get(k)
        if(item!==undefined)out.push(item)
      }
      next[name]=out
    }
    if(response.patch.fields){
      for(const [k,v] of Object.entries(response.patch.fields)){
        next[k]=v
        if(k!=='view'&&JSON.stringify(current[k])!==JSON.stringify(v))changedFields.push(k)
      }
    }
    next.revision=response.revision
    return {applied:'delta',data:next,meta:{changedCollections,changedFields,agentsStructural,changedAgentIds}}
  }
  return {applied:'full',data:response}
}

export function applyThreadResponse(before,response){
  if(!response||typeof response!=='object')return response
  if(response.unchanged===true){
    if(!before||before.id!==response.id)return null
    return {
      ...before,
      ...(response.treeRevision?{treeRevision:response.treeRevision}:{}),
      ...(response.deltaDigests?{deltaDigests:response.deltaDigests}:{})
    }
  }
  if(response.delta===true){
    if(!before||before.id!==response.id)return null
    const messages=Array.isArray(response.appendedMessages)&&response.appendedMessages.length
      ?(before.messages||[]).concat(response.appendedMessages)
      :(before.messages||[])
    const jobs=Array.isArray(response.jobs)?response.jobs:(before.jobs||[])
    const meta=response.meta&&typeof response.meta==='object'?response.meta:{}
    return {
      ...before,
      ...meta,
      id:response.id,
      hostStation:response.hostStation??before.hostStation,
      ...(response.treeRevision?{treeRevision:response.treeRevision}:{}),
      messages,
      jobs,
      ...(response.deltaDigests?{deltaDigests:response.deltaDigests}:{})
    }
  }
  return response
}

export function isCacheableThread(row){
  if(!row||typeof row!=='object'||!row.id)return false
  if(row.offline||row.archived||row.hasNewer)return false
  if(row.silenioProtected===true||row.silenioActiveHandle===true)return false
  return true
}

let dbPromise=null,purgeOnUpgrade=false
function hasIdb(){
  return typeof globalThis.indexedDB==='object'&&typeof globalThis.indexedDB?.open==='function'
}
function openDb(){
  if(!hasIdb())return Promise.resolve(null)
  if(dbPromise)return dbPromise
  dbPromise=new Promise(resolve=>{
    try{
      const req=globalThis.indexedDB.open(DB_NAME,DB_VERSION)
      let blocked=false
      req.onupgradeneeded=()=>{
        const db=req.result
        if(!db.objectStoreNames.contains('trees'))db.createObjectStore('trees',{keyPath:'key'})
        if(!db.objectStoreNames.contains('threads')){
          const store=db.createObjectStore('threads',{keyPath:'key'})
          store.createIndex('by_scope','scope',{unique:false})
        }
        if(purgeOnUpgrade){
          req.transaction.objectStore('trees').clear()
          req.transaction.objectStore('threads').clear()
        }
        req.transaction.objectStore('threads').createIndex('by_age',['scope','savedAt'])
      }
      req.onsuccess=()=>{
        const db=req.result
        purgeOnUpgrade=false
        db.onversionchange=()=>{db.close();dbPromise=null}
        if(blocked)dbPromise=Promise.resolve(db)
        resolve(db)
      }
      req.onerror=()=>{dbPromise=null;resolve(null)}
      // Un ancien onglet peut retenir la version précédente. Une seule ouverture
      // en attente, sans suspendre la navigation ni lancer une demande par fil.
      req.onblocked=()=>{blocked=true;resolve(null)}
    }catch{dbPromise=null;resolve(null)}
  })
  return dbPromise
}
function txRequest(req){
  return new Promise((resolve,reject)=>{
    req.onsuccess=()=>resolve(req.result)
    req.onerror=()=>reject(req.error)
  })
}
const scopeOf=(owner,station)=>owner&&station?owner+':'+station:null

export async function readCachedTree(owner,station){
  const scope=scopeOf(owner,station)
  if(!scope)return null
  const db=await openDb()
  if(!db)return null
  try{
    const tx=db.transaction('trees','readonly')
    const row=await txRequest(tx.objectStore('trees').get(scope))
    if(!row||!row.data||Date.now()-(row.savedAt||0)>CACHE_TTL_MS)return null
    return row.data
  }catch{return null}
}

export async function writeCachedTree(owner,station,tree){
  const scope=scopeOf(owner,station)
  if(!scope||!tree||tree.offline||!Array.isArray(tree.agents))return false
  const db=await openDb()
  if(!db)return false
  try{
    const snapshot={
      revision:tree.revision||null,
      station:tree.station||null,
      projects:tree.projects||[],
      headingOrder:tree.headingOrder||{},
      businessProjects:tree.businessProjects||[],
      groups:tree.groups||[],
      labels:tree.labels||[],
      agentLabels:tree.agentLabels||[],
      agents:tree.agents||[],
      snoozed:tree.snoozed||[],
      alerts:tree.alerts||[],
      jobs:tree.jobs||[],
      recent:tree.recent||[],
      prefs:tree.prefs||{},
      view:tree.view||{},
      launch:Boolean(tree.launch),
      marks:tree.marks||{},
      silenio:tree.silenio||null,
      uploadRoomV1:Boolean(tree.uploadRoomV1)
    }
    const tx=db.transaction('trees','readwrite')
    await txRequest(tx.objectStore('trees').put({key:scope,owner,station,savedAt:Date.now(),revision:snapshot.revision,data:snapshot}))
    return true
  }catch{return false}
}

export async function readCachedThread(owner,station,threadId){
  const scope=scopeOf(owner,station)
  if(!scope||!threadId)return null
  const db=await openDb()
  if(!db)return null
  try{
    const tx=db.transaction('threads','readonly')
    const row=await txRequest(tx.objectStore('threads').get(scope+':'+threadId))
    if(!row||!row.data||Date.now()-(row.savedAt||0)>CACHE_TTL_MS)return null
    if(!isCacheableThread(row.data))return null
    return row.data
  }catch{return null}
}

export async function deleteCachedThread(owner,station,threadId){
  const scope=scopeOf(owner,station)
  if(!scope||!threadId)return
  const db=await openDb()
  if(!db)return
  try{
    const tx=db.transaction('threads','readwrite')
    await txRequest(tx.objectStore('threads').delete(scope+':'+threadId))
  }catch{/* ignore */}
}

export async function writeCachedThread(owner,station,thread){
  if(thread?.terminalPage){
    thread={...thread}
    delete thread.terminalPage
  }
  const scope=scopeOf(owner,station)
  if(!scope||!thread?.id)return false
  if(!isCacheableThread(thread)){
    await deleteCachedThread(owner,station,thread.id)
    return false
  }
  const db=await openDb()
  if(!db)return false
  try{
    const now=Date.now()
    const key=scope+':'+thread.id
    const tx=db.transaction('threads','readwrite')
    const store=tx.objectStore('threads')
    await txRequest(store.put({key,scope,owner,station,threadId:thread.id,savedAt:now,data:thread}))
    // Seules les clés sont nécessaires. Éviter la désérialisation de toutes
    // les conversations du poste pour chaque nouvel événement.
    const age=store.index('by_age')
    const cutoff=now-CACHE_TTL_MS
    const [expired,alive]=await Promise.all([
      txRequest(age.getAllKeys(IDBKeyRange.bound([scope],[scope,cutoff],false,true))),
      txRequest(age.getAllKeys(IDBKeyRange.bound([scope,cutoff],[scope,[]])))
    ])
    for(const obsolete of expired)store.delete(obsolete)
    let excess=alive.length-MAX_THREADS_PER_STATION
    for(const oldest of alive){
      if(excess<=0)break
      if(oldest!==key){store.delete(oldest);excess--}
    }
    return true
  }catch{return false}
}

export async function purgeReadCache(){
  if(!hasIdb())return
  try{
    const db=await openDb()
    if(!db){purgeOnUpgrade=true;return}
    const tx=db.transaction(['trees','threads'],'readwrite')
    tx.objectStore('trees').clear()
    tx.objectStore('threads').clear()
    await new Promise(resolve=>{tx.oncomplete=tx.onerror=tx.onabort=resolve})
  }catch{/* ignore */}
}

// Même périmètre, durée de vie et purge à la déconnexion que les fils.
// Le curseur opaque doit encore être accepté par le poste avant tout rendu.
export async function terminalResume(owner,station,id,agent){
  if(agent?.kind!=='contact'||!agent.address||!agent.project)return
  const source=JSON.stringify([station,agent.project,agent.id,agent.address])
  const saved=await terminalCache(owner,station,{id})?.read(source)
  if(saved?.sourceId)return {cursor:saved.cursor,from:saved.from}
}

export function terminalCache(owner,station,thread){
  if(!owner||!station||!isCacheableThread(thread))return null
  const key=source=>'terminal-v1:'+JSON.stringify([thread.id,source])
  return {
    scope:JSON.stringify([owner,station,thread.id]),
    async read(source){
      const row=await readCachedThread(owner,station,key(source))
      if(row?.id===key(source)&&typeof row.cursor==='string'&&row.cursor&&
        Number.isSafeInteger(row.from)&&row.from>0&&Array.isArray(row.events)&&
        row.events.every(e=>e&&typeof e.text==='string'))return row
      return null
    },
    save(source,data){
      const id=key(source)
      if(JSON.stringify(data).length>2*1024*1024)return deleteCachedThread(owner,station,id)
      // Figer la dernière ligne avant que la page suivante complète un fragment.
      const events=data.events.slice()
      if(events.length)events[events.length-1]={...events.at(-1)}
      return writeCachedThread(owner,station,{id,...data,events})
    },
    clear:source=>deleteCachedThread(owner,station,key(source))
  }
}
