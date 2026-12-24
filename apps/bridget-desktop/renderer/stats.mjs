// La liste comptable est le seul point de départ. Les tâches, leurs parents
// et les passages servent uniquement à filtrer ou à nommer des groupes.
export const hourly=d=>d.days===1&&!d.limited
export const pointKey=(d,r)=>new Date(r.at*1000).toISOString().slice(0,hourly(d)?13:10)
const fields=['input','read','write','output']
export function totals(rows,report){
  const t={input:0,read:0,write:0,output:0,tokens:0,count:0,unpriced:0,unknown:0,cost:null}
  for(const row of rows){
    let volume=0
    for(const key of fields){t[key]+=row[key];volume+=row[key]}
    t.tokens+=volume
    t.count+=row.n||1
    if(Number.isFinite(row.cost))t.cost=(t.cost||0)+row.cost
    else{t.unpriced+=volume;t.unknown+=row.n||1}
  }
  if(t.cost!==null&&report?.priced&&Number.isFinite(report.totalCost)&&rows.length===report.samples.length)t.cost=report.totalCost
  return t
}
export function dimension(data,r,key){
  if(key==='day')return pointKey(data,r)
  if(key==='agent')return data.byId.get(r.task)?.link?.agent||''
  return r[key]||''
}
export function filtered(data,filters={}){
  const {tasks,excludeChildren,unlinked,...rest}=filters
  const allowed=tasks?new Set(tasks):null
  const rules=Object.entries(rest).filter(([,v])=>v!==undefined)
  return data.samples.filter(row=>{
    if(allowed&&!allowed.has(row.task))return false
    const m=data.byId.get(row.task)
    if(excludeChildren&&m?.parent||unlinked&&m?.link?.message)return false
    return rules.every(([key,value])=>dimension(data,row,key)===value)
  })
}
export const amount=(t,cost)=>cost?t.cost:t.tokens
export function split(data,rows,key,cost=false){
  const buckets=Map.groupBy(rows,row=>dimension(data,row,key))
  return Array.from(buckets,([key,items])=>({key,items,...totals(items)}))
    .sort((a,b)=>(amount(b,cost)??-1)-(amount(a,cost)??-1)||b.tokens-a.tokens)
}
export function series(data,rows){
  const unit=hourly(data)?3600:86400
  const start=Math.floor((data.now-data.days*86400)/unit)*unit
  const buckets=Map.groupBy(rows,r=>pointKey(data,r))
  const points=[]
  for(let at=start;at<=data.now;at+=unit){
    const key=pointKey(data,{at})
    const items=buckets.get(key)||[]
    const byEngine=new Map(split(data,items,'provider').map(g=>[g.key,g]))
    points.push({key,at,items,byEngine,...totals(items)})
  }
  return {points,engines:split(data,rows,'provider')}
}
export function peak(points,cost){
  let best
  for(const p of points){
    const v=amount(p,cost)
    if(p.count&&v!==null&&(!best||v>amount(best,cost)))best=p
  }
  return best
}
