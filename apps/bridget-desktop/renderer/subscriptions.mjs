import {serviceAvailable} from './model-confirmation.mjs'
let machines
export function machineNames(stations){
  if(stations)machines=new Map(stations.map(m=>[m.id,m.label]))
}
export const displayMachine=id=>machines?.get(id)||(!machines&&id==='monordinateur'?'Ce Mac':id)

export function accountName(row){
  const label=String(row.label||'').trim()
  if(!label||label.includes('@')||/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(label))return 'Compte demandé'
  return label.replace(/^account-/,'').replaceAll('-',' ')
}

export function subscriptionSummary(rows){
  const groups=new Map()
  for(const r of rows){
    const key=JSON.stringify([r.engine,r.quotaGroup||[r.machine,r.account]])
    let sub=groups.get(key)
    if(!sub){
      sub={...r,windows:[],connections:[]}
      groups.set(key,sub)
    }
    for(const win of r.windows)if(!sub.windows.some(w=>w.i===win.i))sub.windows.push(win)
    if(!sub.connections.some(c=>c.machine===r.machine&&c.account===r.account))sub.connections.push(r)
    sub.disabled&&=r.disabled
    sub.exhausted&&=r.exhausted
    sub.empty&&=r.empty
    sub.stale||=r.stale
    sub.fresh&&=r.fresh
  }
  return [...groups.values()].sort((a,b)=>Number(a.disabled)-Number(b.disabled)||a.label.localeCompare(b.label,'fr'))
}

const axes=['engine','model','effort','machine','account','service']
export const activeRows=(rows,o,without=[])=>rows.filter(r=>axes.every(k=>without.includes(k)||!o[k]||
  (k==='effort'?r.efforts.includes(o[k]):k==='service'?r.services.includes(o[k]):r[k]===o[k])))

// Le niveau de service appartient à une combinaison complète du catalogue.
export function fastTier(rows,o){
  if(!o.model)return ''
  const choices=activeRows(rows,o,['service']).filter(r=>!r.disabled&&!r.exhausted&&!r.ended&&serviceAvailable(r))
  return [o.service,'priority','fast'].find(t=>['priority','fast'].includes(t)&&choices.some(r=>r.services?.includes(t)))||''
}

// Le compte pressenti n'est jamais recopié dans les contraintes d'envoi.
export function suggestion(rows,o,now=Date.now()/1000){
  const matching=activeRows(rows,o).map(r=>r.validUntil&&now>=r.validUntil&&!r.stale?
    {...r,stale:true,exhausted:false,empty:false,recommended:false}:r)
  const good=matching.filter(r=>!r.disabled&&!r.exhausted)
  const candidates=subscriptionSummary(good)
  if(o.account)return !good.length?{type:'blocked'}:
    {type:'manual',row:candidates.length===1?candidates[0]:null}
  if(!matching.length)return {type:'incompatible'}
  if(!good.length)return {type:matching.some(r=>!r.disabled)?'exhausted':'incompatible'}
  const recommended=subscriptionSummary(good.filter(r=>r.recommended&&r.fresh&&!r.stale))
  if(recommended.length===1&&recommended[0].quotaGroup&&
      matching.every(r=>r.engine===recommended[0].engine)&&
      (o.model||!['antigravity','claude'].includes(recommended[0].engine)))
    return {type:'recommended',row:recommended[0]}
  return {type:'automatic'}
}
