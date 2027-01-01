import {syncAttached} from './attached-dialogue.mjs'
import {workSource} from './work-source.mjs'
import {uuid} from './validation.mjs'
import {journalTime} from './contact-history.mjs'

// Une notification de fil n'est jamais un reçu de la demande humaine.
// Seuls le nom vérifié, l'état et l'heure peuvent quitter le service. Aucun texte du groupe.
export function collectiveSignal(entry,address,now){
  if(!entry||!uuid(address)||entry.payload?.private||entry.payload?.expired)return
  const source=workSource(entry,address)
  // Le format historique sans attribution ne corrige jamais une preuve contradictoire.
  if(source?.receiptOnly||entry.workSource!=null&&!source)return
  const origin=source?{name:source.name,collective:source.collective}:{}
  const parts=typeof entry.message_id==='string'?entry.message_id.split(':'):[]
  if(!source&&(parts.length!==4||parts[0]!=='thread-notice'||!uuid(parts[1])||
      parts[2]!==address||!/^[1-9]\d*$/.test(parts[3])))return
  const at=journalTime(entry.ts)
  if(!at||at>now+5000||now-at>1800000)return
  // Le lanceur écrit turn_start avant la remise, même si celle-ci échoue.
  if(!source&&entry.event==='prompt_dispatched'&&entry.payload?.from!=='bridget')return
  if(['prompt_dispatched','update','reasoning'].includes(entry.event))return {state:'active',at,...origin}
  if(entry.event==='turn_end')return {state:'ended',at,...origin}
  if(entry.event==='error')return {state:'stopped',at,...origin}
}

// La dernière ligne signale une avancée du journal, y compris si une mission
// attend encore son démarrage. La lecture complémentaire reprend au curseur.
export function collectiveTracker(bridge,store,emit,protectedThread=()=>false){
  const views=new Map()
  let stopped=false
  function report(view,entry){
    if(stopped||views.get(view.address)!==view)return
    if(entry&&(!Number.isSafeInteger(entry.seq)||entry.seq<view.seq))return
    if(entry)view.seq=entry.seq
    const signal=collectiveSignal(entry,view.address,Date.now())
    if(signal&&signal.collective!==false)signal.channel=entry.message_id.split(':')[1]
    if(view.signal?.state===signal?.state&&view.signal?.channel===signal?.channel&&view.signal?.name===signal?.name&&view.signal?.collective===signal?.collective){view.signal=signal;return}
    view.signal=signal
    emit({type:'text',thread:view.thread})
  }
  async function check(view){
    if(stopped||views.get(view.address)!==view||!store.db.isOpen)return
    if(Date.now()>view.until){views.delete(view.address);return}
    const job=store.one(`SELECT j.phase,j.child,j.project FROM jobs j JOIN threads t ON t.id=j.thread
      WHERE j.thread=? AND t.archived=0 AND j.kind='mission' ORDER BY j.started DESC,j.rowid DESC LIMIT 1`,view.thread)
    if(!job||job.project!==view.project||job.child!==view.address){views.delete(view.address);return}
    if(view.attached||job.phase==='finished'||view.first||view.signal?.state==='active'&&Date.now()-view.signal.at>12000){
      view.first=false
      const seq=view.seq
      try{
        const p=store.must('projects',view.project)
        bridge.assert(p)
        const page=await bridge.read(p,['journal',view.address,'--tail','1'],3500)
        if(page.agent!==view.address||!Array.isArray(page.entries)||page.notices?.length)throw Error()
        if(view.seq===seq)report(view,page.entries.at(-1))
        const current=()=>!stopped&&store.db.isOpen&&views.get(view.address)===view
        if(view.attached&&await syncAttached(bridge,store,view,page.entries.at(-1)?.seq,current,protectedThread))
          emit({type:'text',thread:view.thread})
      }catch{if(view.seq===seq)report(view,null)}
    }
    if(!stopped&&views.get(view.address)===view)view.timer=setTimeout(()=>check(view),6000).unref()
  }
  return {
    observe(row,jobs){
      const job=jobs.findLast(j=>j.kind==='mission')
      if(row.origin||row.archived||row.hasNewer||row.custody!=='active'||!job?.task||!uuid(job.child)||
        !['finished','working','accepted'].includes(job.phase))return
      let view=views.get(job.child)
      if(!view||view.thread!==row.id||view.project!==row.project){
        if(view)clearTimeout(view.timer)
        if(views.size>=8){
          const oldest=views.keys().next().value
          clearTimeout(views.get(oldest).timer)
          views.delete(oldest)
        }
        view={attached:!!row.agent&&row.target===row.agent,address:job.child,thread:row.id,project:row.project,seq:0,first:true}
        views.set(job.child,view)
        view.timer=setTimeout(()=>check(view),100).unref()
      }
      view.until=Date.now()+1800000
      const signal=view.signal
      if(!signal||Date.now()-signal.at>1800000)return
      if(job.ended?signal.at>=job.ended:
        job.details.waiting?(signal.state==='active'||signal.at>=job.started):
        signal.state==='active'&&!job.details.turnObserved&&!job.details.steps&&!job.events?.length)
        job.details.collective=signal
    },
    journal(project,address,entries){
      const view=views.get(address)
      if(view&&view.project===project&&entries?.length)report(view,entries.at(-1))
    },
    close(){stopped=true;for(const view of views.values())clearTimeout(view.timer);views.clear()}
  }
}
