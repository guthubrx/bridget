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

// La commande accepte un identifiant de connexion. L'abonnement, lui, peut
// desservir plusieurs connexions. Ne jamais les rapprocher d'après leur nom.
export function connectionOptions(rows,selected=''){
  const byId=Map.groupBy(rows,r=>r.account)
  const choices=[]
  for(const [id,entries] of byId){
    const usable=entries.filter(r=>!r.disabled)
    const r=usable.find(v=>!v.exhausted)||usable[0]||entries[0]
    const name=accountName(r)
    const suffix=r.disabled?' · indisponible':r.exhausted?' · quota épuisé':''
    choices.push({id,name,suffix,disabled:r.disabled||r.exhausted,machine:displayMachine(r.machine),engine:r.engine})
  }
  for(const key of ['machine','engine','id']){
    for(const list of Map.groupBy(choices,c=>c.name).values()){
      if(list.length===1)continue
      for(const entry of list){
        const part=key==='id'?accountName({label:entry.id}):entry[key]
        entry.name=part+' · '+entry.name
      }
    }
  }
  const opts=choices.map(c=>[c.id,c.name+c.suffix,c.disabled])
  if(selected&&!byId.has(selected))opts.push([selected,'Connexion indisponible',true])
  return opts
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
