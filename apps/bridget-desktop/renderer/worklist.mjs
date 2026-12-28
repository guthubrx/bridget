import { suggestion } from './subscriptions.mjs'

const order=['decision','paused','unknown']
export const attentionJobs=(jobs,now=Date.now())=>order.flatMap(phase=>jobs.filter(j=>j.phase===phase&&(phase==='decision'||!(Number(j.snoozedUntil||j.snoozed_until||0)>now))))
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
