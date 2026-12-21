// Une seule lecture à la fois sur chaque liaison. Un dossier qui ne répond
// plus ne doit pas retarder une décision sur un autre projet.
export function createReceiptReader(now=Date.now){
  const projects=new Map(),deferred=new Map()
  // Le reçu d'une demande ancienne sans admission reste consultable à la main.
  // Une mission admise, même tardivement, reprend le rythme de suivi normal.
  const unconfirmed=j=>j.phase==='unknown'&&j.kind!=='message'&&!j.task&&now()-j.started>600000
  return async (jobs,inspect)=>{
    for(const [key,until] of deferred)if(until<=now())deferred.delete(key)
    const groups=Map.groupBy(jobs.filter(j=>!deferred.has(j.key)||!unconfirmed(j)),j=>j.project)
    let slots=3
    for(const [id,p] of projects){
      if(p.busy)slots--
      else if(!groups.has(id))projects.delete(id)
    }
    for(const id of groups.keys())if(!projects.has(id))projects.set(id,{cursor:0,busy:false})
    const selected=[...projects].filter(([,p])=>!p.busy).slice(0,slots)
    let budget=20
    await Promise.all(selected.map(async ([id,p],i)=>{
      const rows=groups.get(id)
      const count=Math.min(rows.length,Math.floor(budget/(selected.length-i)))
      budget-=count
      projects.delete(id)
      projects.set(id,p)
      p.busy=true
      try{
        for(let n=0;n<count;n++){
          const j=rows[p.cursor%rows.length]
          p.cursor=(p.cursor+1)%rows.length
          const ok=await inspect(j)
          if(unconfirmed(j))deferred.set(j.key,now()+900000)
          if(ok===false)break
        }
      }finally{p.busy=false}
    }))
  }
}
