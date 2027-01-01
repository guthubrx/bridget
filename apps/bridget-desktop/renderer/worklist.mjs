import { suggestion } from './subscriptions.mjs'

// Un signal de suivi n'établit ni un échec ni une autorisation de relance.
export const deadlinePassed=(seconds,now=Date.now())=>seconds!=null&&
  (!Number.isSafeInteger(seconds)||seconds>8640000000000||seconds<=Math.floor(now/1000))
export function attentionReason(j,now=Date.now()){
  if(j.phase==='decision')return deadlinePassed(j.deadline,now)?'expired':'decision'
  if(j.phase==='paused'||j.phase==='unknown')return j.phase
  if(j.kind==='mission'&&!j.waitingForChildren&&['working','accepted'].includes(j.phase)&&
      ['receipt','journal','start','quiet','command'].includes(j.watchKind))return j.watchKind
  if(j.kind==='message'&&j.answerExpected&&!j.storedOnly&&!j.directActivity&&j.started>0&&
      ['accepted','delivered'].includes(j.phase)&&now-j.started>=600000)
    return j.phase==='delivered'?'answer':'delivery'
  return ''
}
const order=['decision','paused','unknown']
export function attentionJobs(jobs,now=Date.now()){
  const ready=jobs.filter(j=>attentionReason(j,now)&&
    (j.phase==='decision'||!(Number(j.snoozedUntil||j.snoozed_until||0)>now)))
  return [...order.flatMap(phase=>ready.filter(j=>j.phase===phase)),...ready.filter(j=>!order.includes(j.phase))]
}
export function reportConflict(j,m){
  if(!j?.task||j.task!==m.id||j.key!==m.link?.job||m.retained||m.earlier)return false
  if(j.round&&m.round&&j.round!==m.round)return true
  return ['ended','error'].includes(stage(m))&&['working','accepted','paused','decision','unknown'].includes(j.phase)
}

export function incidentSummary(alerts){
  return alerts.flatMap(({incident:j})=>{
    if(!j)return []
    if(j.kind==='message'&&j.phase==='failed')return [{...j,label:'Remise impossible',next:'Vérifiez le destinataire dans le reçu avant de le recontacter.'}]
    if(j.kind!=='mission')return []
    const label={finished:'Réponse disponible',cancelled:'Arrêt confirmé',failed:'Mission interrompue',refused:'Demande refusée'}[j.phase]
    return label?[{...j,label,next:'Après une interruption du suivi'}]:[]
  })
}
export const needsHelp=i=>i.human===true&&['open','in_progress'].includes(i.state)
export const actionable=value=>['blocked','exhausted','incompatible'].includes(value.type)

export function blockedDrafts(drafts,rows,agent,defaults){
  if(!rows.length)return []
  const hits=[]
  for(const d of drafts){
    const target=agent(d.target),owner=agent(d.agent)
    if(target?.kind!=='auto'||target.project!==d.project||owner?.project!==d.project||
        target.custody!=='active'||owner.custody!=='active')continue
    const options={...defaults(target),...d.options}
    const result=suggestion(rows,options)
    if(actionable(result)){
      const selected=options.account?rows.find(r=>r.account===options.account&&(!options.engine||r.engine===options.engine)):null
      hits.push({d,target,owner,options,result,selected})
    }
  }
  return hits
}
export const recent=m=>Math.max(m.updated||0,m.ended||0,m.measured||0,m.started||0,m.created||0)
export function stage(m){
  if(['failed','refused','expired','cancelled','stopped'].includes(m.state))return 'error'
  if(m.ended||['result_available','completed','finished'].includes(m.state))return 'ended'
  if(m.retained)return 'other'
  if(m.paused||['paused','quota_wait','suspended'].includes(m.state))return 'pause'
  return ['queued','admitted','assigned','starting','mission_pending','running','working','waiting','waiting_for_children'].includes(m.state)?'working':'other'
}
const active=m=>['working','pause'].includes(stage(m))
// Une mission ne peut figurer que dans un groupe. Les filtres s'appliquent
// avant les sommes et avant la pagination. Les étapes absentes du filtre
// restent accessibles par les liens de dépendance du reçu.
export function missionGroups(missions,filters={}){
  const keep=missions.filter(m=>(!filters.project||m.project===filters.project)&&
    (!filters.machine||m.machine===filters.machine)&&(!filters.agent||m.link?.agent===filters.agent)&&
    (!filters.state||stage(m)===filters.state))
  const groups=Map.groupBy(keep,m=>m.group||m)
  const priority=m=>Number(active(m))*2+Number(!m.earlier)
  const lines=Array.from(groups.values(),rows=>rows.sort((a,b)=>priority(b)-priority(a)||recent(b)-recent(a)))
  return lines.sort(([a],[b])=>Number(active(b))-Number(active(a))||recent(b)-recent(a))
}
