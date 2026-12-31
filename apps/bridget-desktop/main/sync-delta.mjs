import { createHash } from 'node:crypto'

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
const TREE_FIELDS=['headingOrder','prefs','launch','silenio','marks','station','uploadRoomV1','view','remote']
const THREAD_META_FIELDS=[
  'project','agent','target','title','manual','favorite','archived','updated','draft','version',
  'options','handoff','history','kairn','snoozedUntil','unread_mark','unseenReply','unread',
  'waiting','waitingPage','voiceManaged','silenioActiveHandle','silenioProtected','generation',
  'custody','origin','asleep','offlineRecipient','control','choice','recovering','hasOlder',
  'hasNewer','immediateSend','passage','offline'
]

function hash16(value){
  return createHash('sha256').update(typeof value==='string'?value:JSON.stringify(value)).digest('hex').slice(0,16)
}

function sameSequence(a,b){
  if(a.length!==b.length)return false
  for(let i=0;i<a.length;i++)if(a[i]!==b[i])return false
  return true
}

export function diffTree(prev,next){
  if(!prev||!next)return null
  const collections={}
  let hasCollectionChanges=false
  for(const [name,keyOf] of TREE_COLLECTIONS){
    const prevArr=Array.isArray(prev[name])?prev[name]:[]
    const nextArr=Array.isArray(next[name])?next[name]:[]
    const prevMap=new Map()
    const prevOrder=[]
    for(const item of prevArr){
      const k=keyOf(item)
      prevMap.set(k,JSON.stringify(item))
      prevOrder.push(k)
    }
    const upsert=[],nextOrder=[],added=[],nextKeys=new Set()
    for(const item of nextArr){
      const k=keyOf(item)
      nextKeys.add(k)
      nextOrder.push(k)
      const encoded=JSON.stringify(item)
      const old=prevMap.get(k)
      if(old===undefined){
        added.push(k)
        upsert.push(item)
      }else if(old!==encoded){
        upsert.push(item)
      }
    }
    const remove=[]
    for(const k of prevOrder)if(!nextKeys.has(k))remove.push(k)
    const naturalOrder=prevOrder.filter(k=>nextKeys.has(k)).concat(added)
    const orderChanged=!sameSequence(naturalOrder,nextOrder)
    if(upsert.length||remove.length||orderChanged){
      hasCollectionChanges=true
      const entry={}
      if(upsert.length)entry.upsert=upsert
      if(remove.length)entry.remove=remove
      if(orderChanged)entry.order=nextOrder
      collections[name]=entry
    }
  }
  const fields={}
  let hasFieldChanges=false
  for(const field of TREE_FIELDS){
    const prevVal=prev[field],nextVal=next[field]
    if(JSON.stringify(prevVal)!==JSON.stringify(nextVal)){
      hasFieldChanges=true
      fields[field]=nextVal===undefined?null:nextVal
    }
  }
  if(!hasCollectionChanges&&!hasFieldChanges)return {empty:true,collections:{},fields:{}}
  const patch={}
  if(hasCollectionChanges)patch.collections=collections
  if(hasFieldChanges)patch.fields=fields
  const patchBytes=Buffer.byteLength(JSON.stringify(patch),'utf8')
  const fullBytes=Buffer.byteLength(JSON.stringify(next),'utf8')
  if(fullBytes>0&&patchBytes>=fullBytes*0.6)return null
  return {empty:false,patch}
}

export function compactJobEvents(jobs){
  if(!Array.isArray(jobs))return jobs
  return jobs.map(job=>{
    if(!Array.isArray(job?.events)||!job.events.length)return job
    let changed=false
    const events=job.events.map(ev=>{
      if(!ev||ev.type==='note'||!Number.isSafeInteger(ev.seq))return ev
      const hasHeavy=ev.output!==undefined||ev.input!==undefined||(typeof ev.text==='string'&&ev.text.length>600)
      if(!hasHeavy)return ev
      changed=true
      const {output:_output,input:_input,...rest}=ev
      if(typeof rest.text==='string'&&rest.text.length>600)rest.text=rest.text.slice(0,600)
      rest.hasDetail=true
      return rest
    })
    return changed?{...job,events}:job
  })
}

export function prefixDigest(messages=[]){
  const summary=messages.map(m=>[
    m.id,m.role,m.body?.length??0,m.summary?.length??0,m.time,m.job??'',
    m.meta?.status??'',m.meta?.ended??0,m.meta?.steps??0,
    m.meta?.partial?1:0,m.meta?.silenioRestored?1:0,
    m.files?.length??0,m.results?.length??0,
    m.meta?.story?m.meta.story.length:0,m.agentMail?.confirmed?1:0
  ])
  return hash16(summary)
}

export function extractThreadMeta(thread){
  const out={}
  for(const key of THREAD_META_FIELDS){
    if(key in thread)out[key]=thread[key]
  }
  return out
}

export function threadDigests(thread){
  const messages=Array.isArray(thread?.messages)?thread.messages:[]
  return {
    lastMessageId:messages.at(-1)?.id??0,
    messageCount:messages.length,
    prefixDigest:prefixDigest(messages),
    jobsDigest:hash16(thread?.jobs||[]),
    metaDigest:hash16(extractThreadMeta(thread||{}))
  }
}

export function buildThreadDelta(thread,deltaFrom){
  if(!thread||!deltaFrom||typeof deltaFrom!=='object')return null
  if(!Number.isSafeInteger(deltaFrom.lastMessageId)||!Number.isSafeInteger(deltaFrom.messageCount)||
    typeof deltaFrom.prefixDigest!=='string')return null
  const messages=Array.isArray(thread.messages)?thread.messages:[]
  const prefix=[],appended=[]
  for(const m of messages){
    if(m.id<=deltaFrom.lastMessageId)prefix.push(m)
    else appended.push(m)
  }
  if(prefix.length!==deltaFrom.messageCount)return null
  if(prefixDigest(prefix)!==deltaFrom.prefixDigest)return null
  const digests=threadDigests(thread)
  const jobsChanged=digests.jobsDigest!==deltaFrom.jobsDigest
  const metaChanged=digests.metaDigest!==deltaFrom.metaDigest
  const base={
    id:thread.id,
    hostStation:thread.hostStation,
    ...(thread.treeRevision?{treeRevision:thread.treeRevision}:{}),
    deltaDigests:digests
  }
  if(!appended.length&&!jobsChanged&&!metaChanged){
    return {unchanged:true,...base}
  }
  const delta={
    delta:true,
    ...base,
    ...(appended.length?{appendedMessages:appended}:{}),
    ...(jobsChanged?{jobs:thread.jobs}:{}),
    ...(metaChanged?{meta:extractThreadMeta(thread)}:{})
  }
  const deltaBytes=Buffer.byteLength(JSON.stringify(delta),'utf8')
  const fullBytes=Buffer.byteLength(JSON.stringify(thread),'utf8')
  if(fullBytes>0&&deltaBytes>=fullBytes*0.75)return null
  return delta
}

const IMMEDIATE_EVENT_TYPES=new Set(['job','incoming','text','confirmed','issue','service-ready','peer-stream-down','vault-request','launch'])

export function createEventCoalescer(send,{delayMs=55}={}){
  let timer=null,closed=false
  const pendingChunks=new Map()
  const pendingChanges=new Map()
  const pendingPanes=new Map()
  function flush(){
    if(timer){clearTimeout(timer);timer=null}
    if(closed)return
    if(pendingChunks.size){
      for(const ev of pendingChunks.values())send(ev)
      pendingChunks.clear()
    }
    if(pendingChanges.size){
      for(const ev of pendingChanges.values())send(ev)
      pendingChanges.clear()
    }
    if(pendingPanes.size){
      for(const ev of pendingPanes.values())send(ev)
      pendingPanes.clear()
    }
  }
  function schedule(){
    if(timer||closed)return
    timer=setTimeout(flush,delayMs)
    timer.unref?.()
  }
  function push(event){
    if(closed||!event)return
    const type=event.type
    if(IMMEDIATE_EVENT_TYPES.has(type)){
      flush()
      send(event)
      return
    }
    if(type==='chunk'&&event.key){
      const key=(event.station||'')+':'+event.key
      const prev=pendingChunks.get(key)
      if(prev&&typeof prev.delta==='string'&&typeof event.delta==='string'&&
        Number.isSafeInteger(prev.offset)&&Number.isSafeInteger(event.offset)&&
        prev.offset+prev.delta.length===event.offset){
        pendingChunks.set(key,{...event,offset:prev.offset,delta:prev.delta+event.delta})
      }else if(prev&&typeof prev.text==='string'&&typeof event.delta==='string'&&
        Number.isSafeInteger(event.offset)&&prev.text.length===event.offset){
        pendingChunks.set(key,{...event,offset:0,text:prev.text+event.delta,delta:undefined})
      }else{
        pendingChunks.set(key,event)
      }
      schedule()
      return
    }
    if(type==='changed'||type==='remote-change'){
      const key=(event.station||'')+':'+(event.thread||'*')
      const prev=pendingChanges.get(key)
      pendingChanges.set(key,prev?{...prev,...event}:event)
      schedule()
      return
    }
    if(type==='pane-change'){
      const key=(event.station||'')+':'+(event.thread||'*')
      pendingPanes.set(key,event)
      schedule()
      return
    }
    flush()
    send(event)
  }
  function close(){
    closed=true
    if(timer){clearTimeout(timer);timer=null}
    pendingChunks.clear()
    pendingChanges.clear()
    pendingPanes.clear()
  }
  return {push,flush,close}
}
