import {randomUUID} from 'node:crypto'
import {requireThat,uuid} from './store.mjs'

// Aucune consigne, sortie ou réponse dans les curseurs. Le navigateur ne
// choisit ni dossier, ni adresse, ni propriétaire, ni position arbitraire.
const changed='La source de cet historique a changé. Rouvrez la fiche.'
const unavailable={unavailable:true,events:[]}
const closed=new Set(['result_available','failed','cancelled'])
const cursors=new WeakMap()
function remember(bridge,context){
  let pages=cursors.get(bridge)
  if(!pages)cursors.set(bridge,pages=new Map())
  if(pages.size>=128)pages.delete(pages.keys().next().value)
  const key=randomUUID()
  pages.set(key,context)
  return key
}

export function journalTime(ts){
  const date=typeof ts==='number'?(ts>1e12?ts:ts*1000):Date.parse(ts)
  return Number.isFinite(date)&&date>0?date:undefined
}

function terminalText(entries,human){
  const events=[]
  for(const {event,payload:p,session_id:session,ts} of entries){
    // Certains terminaux donnent une référence différente à la réponse.
    // Le tour humain reste lié à sa session, même entre deux pages.
    if(human&&human.session!==session)human=null
    if(event==='prompt_dispatched'&&p?.from&&p.from!=='human')human=null
    if(event==='turn_start'||event==='user_message'){
      human=p?.from==='human'?{session}:null
      if(human&&typeof p.body==='string')events.push({type:'question',text:p.body,time:journalTime(ts)})
    }else if(event==='turn_end')human=null
    else if(human&&(event==='assistant'||event==='update'&&['text','assistant_message','commentary'].includes(p?.kind))){
      const text=p?.content??p?.text
      if(typeof text!=='string'||!text)continue
      if(events.at(-1)?.type==='note')events.at(-1).text+=text
      else events.push({type:'note',text,time:journalTime(ts)})
    }
  }
  return {events,human}
}

export async function contactHistory(bridge,p,{contact,cursor,from=1},archivePage){
  const check=()=>{
    bridge.assert(p)
    const project=bridge.store.must('projects',p.id)
    const a=bridge.store.must('agents',contact)
    requireThat(project.root===p.root&&project.identity===p.identity&&a.project===p.id&&a.kind==='contact'&&uuid(a.address),changed)
    return a.address
  }
  const address=check()
  const key=JSON.stringify([p.id,p.identity,p.root,contact,address])
  let context=cursors.get(bridge)?.get(cursor)
  requireThat(cursor===undefined?from===1:context?.key===key&&context.next===from,changed)
  let verified
  if(!context||context.direct){
    try{
      verified=await bridge.read(p,['task','history',address,String(from),'--json'],8000)
      requireThat(check()===address&&verified?.agent===address,changed)
      if(verified.unassigned===true){
        requireThat(!context,changed)
        context={key}
        verified=null
      }else{
        requireThat(uuid(verified.task_id)&&uuid(verified.owner)&&typeof verified.closed==='boolean',changed)
        context??={key,direct:true,task:verified.task_id,owner:verified.owner,closed:verified.closed}
        requireThat(context.closed===verified.closed,changed)
      }
    }catch(error){
      // Seul le refus de syntaxe d'un ancien programme autorise la lecture
      // historique par la liste. Un refus du service reste définitif.
      if(context||error.code!=='invalid_arguments'||!error.cause?.message?.startsWith('usage: bridget task'))throw error
    }
  }
  if(!context){
    const overview=await bridge.read(p,['task','list','--state','all','--limit','100','--json'],8000)
    requireThat(check()===address&&Array.isArray(overview?.items),changed)
    const rows=overview.items.filter(r=>r.child===address)
    requireThat(rows.length<=1,'Plusieurs missions utilisent cette adresse. Ouvrez la mission depuis son pilote.')
    const row=rows[0]
    if(row){
      requireThat(uuid(row.task_id)&&uuid(row.owner)&&row.owner!==address,changed)
      context={key,task:row.task_id,owner:row.owner,closed:closed.has(row.state)}
    }else context={key}
  }
  let data
  if(verified||context.closed){
    // Le service revalide le dossier d’origine, les deux agents et la fin
    // de la mission à chaque page, même après disparition de la présence.
    const archive=verified||await bridge.read(p,['task','journal',context.task,context.owner,address,String(from),'--json'],8000)
    requireThat(check()===address,changed)
    data=archivePage(archive,{task_id:context.task,owner:context.owner},address,from)
    data.closed=context.closed
    data.archived=context.closed
    data.machine=typeof archive.machine==='string'?archive.machine.slice(0,80):undefined
    const revision=JSON.stringify([archive.message_id,archive.round,archive.references,archive.machine])
    requireThat(!context.revision||context.revision===revision,changed)
    context={...context,revision}
  }else{
    // Une présence seule, sans projet établi, n'autorise aucune lecture.
    const live=async()=>{
      const rows=await bridge.rosterRows(p,0)
      const hits=rows.filter(r=>r.agent_id===address)
      if(hits.length!==1||hits[0].mode!=='cli'||!['busy','connected'].includes(hits[0].state))return null
      const member=bridge.projectMember(p,hits)
      return member&&JSON.stringify([member.host,member.root,member.projectHost,hits[0].connection_id])
    }
    const identity=await live()
    if(!identity)return unavailable
    requireThat(check()===address&&(!context.identity||identity===context.identity),changed)
    const page=await bridge.read(p,['journal',address,'--from-seq',String(from)],8000)
    requireThat(page.agent===address&&Array.isArray(page.entries)&&await live()===identity&&check()===address,changed)
    const next=page.next_seq
    const more=Number.isSafeInteger(next)&&next>from&&page.notices?.some(n=>String(n).startsWith('excerpt_limit:'))===true
    const {events,human}=terminalText(page.entries,context.human)
    data={events,next,more,partial:(!more&&page.complete!==true)||
      page.notices?.some(n=>!String(n).startsWith('excerpt_limit:'))===true}
    context={...context,identity,human}
  }
  if(data.more)data.cursor=remember(bridge,{...context,next:data.next})
  return data
}
