// Ne jamais attribuer au poste du fil la version du portail qui le présente.
export function versionsFor(version,id,diag){
  const read=value=>typeof value==='string'&&/^[0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}$/.test(value)?value:null
  const exact=!!id&&diag?.desktop?.id===id
  const owner=exact?read(diag.desktop.version):null,view=read(version)
  const build=exact&&typeof diag.runningBuild==='string'&&/^[a-f0-9]{12}$/.test(diag.runningBuild)?diag.runningBuild:null
  return {view,owner,different:!!(owner&&view&&owner!==view),build}
}

// Le projet affiché peut changer pendant la connexion. Un contrôle invalidé
// par une coupure ou un réglage ne confirme jamais le contrôle suivant.
export async function checkConnection(state,api,id,onError){
  if(!id||state.offline||state.stopping||state.online.has(id))return
  const attempt=Symbol()
  state.online.set(id,attempt)
  try{
    const reply=await api.connect({id})
    if(state.online.get(id)!==attempt)return
    if(!state.offline&&!state.stopping&&reply.connected===true)state.online.set(id,true)
    else state.online.delete(id)
  }catch(error){
    if(state.online.get(id)!==attempt)return
    state.online.delete(id)
    if(!state.offline&&!state.stopping&&state.p?.id===id)onError?.(error)
  }
}

// Seules les clés sont gardées en mémoire. La pagination durable prend le
// relais en cas de saturation ou d'expiration. Aucun chemin d'envoi ici.
export function recentReceipts(){
  const pending=new Map(),delays=[150,300,600,600]
  return {
    get size(){return pending.size},
    add(key,now){
      if(pending.has(key))return
      if(pending.size>=20)pending.delete(pending.keys().next().value)
      // Le premier passage est déjà groupé par le temporisateur du Bureau.
      pending.set(key,{next:now,end:now+2000,attempt:0})
    },
    take(now,lookup){
      const jobs=[]
      for(const [key,item] of pending){
        if(now>=item.end){pending.delete(key);continue}
        if(!lookup||now<item.next)continue
        const job=lookup(key)
        const waiting=job?.phase==='accepted'||job?.phase==='unknown'
        if(job&&job.kind!=='local'&&(waiting||(!item.attempt&&job.phase==='delivered')))jobs.push(job)
        if(!waiting||job.kind!=='message'||item.attempt>=delays.length)pending.delete(key)
        else item.next=now+delays[item.attempt++]
      }
      return jobs
    },
  }
}

// Une seule lecture à la fois sur chaque liaison. Un dossier qui ne répond
// plus ne doit pas retarder une décision sur un autre projet.
export function createReceiptReader(now=Date.now){
  const projects=new Map(),deferred=new Map()
  // Le reçu d'une demande ancienne sans admission reste consultable à la main.
  // Une mission admise, même tardivement, reprend le rythme de suivi normal.
  const unconfirmed=j=>j.phase==='unknown'&&j.kind!=='message'&&!j.task&&now()-j.started>600000
  return async (jobs,inspect,{page,early=false}={})=>{
    for(const [key,until] of deferred)if(until<=now())deferred.delete(key)
    const ready=j=>!deferred.has(j.key)||!unconfirmed(j)
    const groups=Map.groupBy(page?jobs:jobs.filter(ready),j=>j.project)
    let slots=3
    for(const [id,p] of projects){
      if(p.busy)slots--
      else if(!early&&!groups.has(id))projects.delete(id)
    }
    for(const id of groups.keys())if(!projects.has(id))projects.set(id,{cursor:0,busy:false})
    const selected=[...projects].filter(([id,p])=>groups.has(id)&&!p.busy).slice(0,slots)
    let budget=20
    await Promise.all(selected.map(async ([id,p],i)=>{
      const limit=Math.floor(budget/(selected.length-i))
      let rows=groups.get(id)
      if(page){
        p.through??=rows[0].lastRow
        rows=page(id,p.after??0,p.through,limit)
        if(!rows.length){p.after=0;p.through=null;return}
      }
      const count=Math.min(rows.length,limit)
      budget-=count
      projects.delete(id)
      projects.set(id,p)
      p.busy=true
      try{
        for(let n=0;n<count;n++){
          const j=rows[page?n:p.cursor%rows.length]
          if(page){
            p.after=j.position
            if(p.after>=p.through||n===rows.length-1&&rows.length<limit){p.after=0;p.through=null}
            if(!ready(j))continue
          }else p.cursor=(p.cursor+1)%rows.length
          const ok=await inspect(j)
          if(unconfirmed(j))deferred.set(j.key,now()+900000)
          if(ok===false)break
        }
      }finally{p.busy=false}
    }))
  }
}
