import {uuid,requireThat} from './store.mjs'

const unavailable='Ce fil collectif n’est plus disponible pour cette session.'
const clean=value=>typeof value==='string'?value.trim().replace(/[\p{Cc}\p{Cf}]/gu,' ').slice(0,180):''
const name=value=>clean(value)&&!uuid(clean(value))?clean(value):'Participant'

// La clé de mission désigne une conversation locale. L'adresse du membre
// vient du reçu de cette conversation, jamais du navigateur.
export async function agentDiscussions(store,bridge,project,{thread,key,channel,before,after}){
  const latestKey=()=>store.one("SELECT key FROM jobs WHERE thread=? AND kind='mission' ORDER BY started DESC,rowid DESC LIMIT 1",thread)?.key
  const activeKey=key||latestKey()
  const resolvedKey=store.job(activeKey)?.thread===thread?activeKey:latestKey()
  const job=store.job(resolvedKey)
  const p=project(job?.project)
  const check=()=>{
    const row=store.getThread(thread),current=store.job(resolvedKey)
    requireThat(!row.archived&&row.project===p.id&&job?.thread===thread&&job.kind==='mission'&&
      uuid(job.child)&&current?.child===job.child&&current.task===job.task&&
      latestKey()===resolvedKey,unavailable)
    bridge.assert(p)
  }
  async function read(request,status){
    check()
    const result=await bridge.call(p,'desktop_address',{profile:job.child,generation:0,operation:{action:'discussion',request}},check)
    check()
    requireThat(result?.status===status,unavailable)
    return result
  }
  if(!channel){
    requireThat(!after||typeof after==='string'&&after.length<160,unavailable)
    const page=await read({action:'list_recent',limit:16,after:after||null},'listed_recent')
    return {next:page.next_after,rows:page.threads.filter(t=>uuid(t.thread_id)).map(t=>({
      channel:t.thread_id,title:clean(t.title)||'Fil entre agents',count:t.members.length,at:t.last_activity_at*1000
    }))}
  }
  requireThat(uuid(channel)&&(!before||Number.isSafeInteger(before)&&before>0),unavailable)
  const info=await read({action:'show',thread_id:channel},'shown')
  requireThat(info.thread_id===channel&&info.members.some(m=>m.agent_id===job.child),unavailable)
  const members=new Map(info.members.map(m=>[m.agent_id,name(m.name)]))
  const page=await read({action:'history_recent',thread_id:channel,limit:24,before_seq:before||null},'history_recent')
  requireThat(page.thread_id===channel,unavailable)
  return {title:clean(info.title)||'Fil entre agents',members:[...members.values()],earlier:page.next_before_seq,
    entries:page.entries.map(e=>({seq:e.seq,author:members.get(e.author_id)||name(e.author_name),body:e.body,at:e.created_at*1000})).sort((a,b)=>a.seq-b.seq)}
}
