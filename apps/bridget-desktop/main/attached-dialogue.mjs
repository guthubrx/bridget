import {humanText,journalTime} from './contact-history.mjs'

// Les saisies de « bridget attach » ont leur propre référence. Elles ne
// confirment aucune mission et ne passent jamais par la file des demandes.
function binding(bridge,store,view,protectedThread){
  const {thread,project,address}=view
  const row=store.one(`SELECT t.agent AS id,t.project,p.identity,p.root,min(j.started) AS since
    FROM threads t JOIN projects p ON t.project=p.id JOIN agents a ON t.target=a.id
    JOIN jobs j ON j.thread=t.id AND j.kind='mission' AND j.child=?
    WHERE t.id=? AND t.project=? AND t.archived=0 AND t.target=t.agent AND a.kind='auto'
      AND NOT EXISTS(SELECT 1 FROM origins WHERE thread=t.id)
      AND NOT EXISTS(SELECT 1 FROM jobs WHERE kind='mission' AND child=? AND thread<>t.id)
    GROUP BY t.id`,address,thread,project,address)
  if(!row||protectedThread(thread)||bridge.addressOf(row)!==address)return
  return row
}

function consume(store,thread,link,rows,state){
  let changed=false,pending
  // Une seule écriture par fragment continu et par page, index de recherche compris.
  function flush(){
    if(!pending)return
    const {turn,text,time}=pending
    if(turn.answer&&turn.fragment){
      store.run("UPDATE messages SET body=body||? WHERE thread=? AND id=? AND json_extract(meta,'$.attached')=?",
        text,thread,turn.answer,turn.token)
    }else{
      turn.answer=store.message(thread,'assistant',text,{time,meta:{attached:turn.token}})
    }
    pending=null
    changed=true
  }
  for(const entry of rows){
    const {seq,event,message_id:ref,session_id:session,payload:p}=entry
    if(!Number.isSafeInteger(seq)||seq<state.next)continue
    if(seq!==state.next||['turn_start','user_message','prompt_dispatched'].includes(event)){flush();state.turn=null}
    state.next=seq+1
    const time=journalTime(entry.ts)
    if(!time||time<link.since||!ref||!session||!p||p.private||p.expired||entry.workSource)continue
    if(event==='prompt_dispatched'){
      if(typeof ref!=='string'||p.from!=='humain'||typeof p.body!=='string'||!p.body.trim()||ref.startsWith('thread-notice:'))continue
      const token=JSON.stringify([session,ref])
      if(store.one("SELECT 1 FROM messages WHERE thread=? AND json_extract(meta,'$.attached')=? LIMIT 1",thread,token))continue
      store.message(thread,'user',humanText(p.body),{time,meta:{attached:token}})
      state.turn={ref,session,token}
      changed=true
      continue
    }
    const turn=state.turn
    if(!turn||turn.session!==session||turn.ref!==ref)continue
    if(event==='turn_end'||event==='error'){flush();state.turn=null;continue}
    const text=p.content??p.text
    if(typeof text!=='string'||!text)continue
    if(event!=='assistant'&&(event!=='update'||!['text','assistant_message','commentary'].includes(p.kind)))continue
    if(p.kind==='text'&&pending)pending.text+=text
    else{
      flush()
      if(p.kind!=='text'||!turn.fragment)turn.answer=null
      pending={turn,text,time}
    }
    turn.fragment=p.kind==='text'
    if(!turn.fragment)flush()
  }
  flush()
  return changed
}

// Le repère et les messages avancent dans la même transaction. Une fermeture
// entre deux pages conserve le lien avec la réponse, sans sauvegarder le journal.
export async function syncAttached(bridge,store,view,last,current,protectedThread){
  if(!Number.isSafeInteger(last)||last<1||!current())return false
  const key='attached:'+view.thread+':'+view.address
  // À la première ouverture, quatre pages récentes au maximum. Puis uniquement le différentiel.
  const state=store.pref(key,{next:Math.max(1,last-799)})
  if(state.next>last)return false
  const link=binding(bridge,store,view,protectedThread)
  if(!link)return false
  const project=store.must('projects',view.project)
  let changed=false
  for(let i=0;i<4&&state.next<=last;i++){
    const from=state.next
    const page=await bridge.read(project,['journal',view.address,'--from-seq',String(from)],3500)
    if(!current()||page.agent!==view.address||!page.entries?.length||
      page.notices?.some(n=>!String(n).startsWith('excerpt_limit:')))break
    bridge.assert(project)
    const after=binding(bridge,store,view,protectedThread)
    if(!after||after.id!==link.id||after.identity!==link.identity||after.root!==link.root)break
    changed=store.transaction(()=>{
      const updated=consume(store,view.thread,link,page.entries,state)
      store.setPref(key,state)
      return updated
    })||changed
    if(state.next<=from)break
  }
  return changed
}
