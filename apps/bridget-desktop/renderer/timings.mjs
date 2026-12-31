export function roundMs(value){
  const n=Number(value)
  return Number.isFinite(n)&&n>=0?Math.round(n*10)/10:0
}
export function percentile(sorted,p){
  if(!sorted.length)return 0
  const idx=Math.min(sorted.length-1,Math.max(0,Math.ceil(sorted.length*p)-1))
  return roundMs(sorted[idx])
}
// L'anneau est local et borné. Les échecs ne deviennent jamais des succès rapides.
export function stageSummary(spans){
  const groups=new Map()
  function add(name,value,ok=true){
    if(!Number.isFinite(value)||value<0)return
    if(!groups.has(name))groups.set(name,{values:[],failed:0})
    const group=groups.get(name)
    if(ok)group.values.push(value)
    else group.failed++
  }
  for(const s of spans){
    if(s.kind==='stage')add(s.stage,s.durationMs,s.ok)
    if(s.kind==='submission'){
      add('editor',s.editorMs)
      add('preparation',s.preparationMs,s.state!=='interrupted')
      add('queue',s.queuedMs)
    }
    if(s.kind==='rpc'&&s.name==='thread')add('threadRead',s.durationMs,s.ok)
    if(s.kind==='peer'&&['send','sendProtected'].includes(s.name))add('peerRoundTrip',s.durationMs,s.ok)
    if(s.kind==='job'){
      add('admission',s.admissionMs)
      add('firstChunk',s.ttftMs)
      add('completion',s.totalMs,s.phase==='finished')
    }
  }
  return Object.fromEntries([...groups].map(([name,{values,failed}])=>{
    values.sort((a,b)=>a-b)
    const at=p=>values.length?percentile(values,p):null
    return [name,{count:values.length,failed,p50Ms:at(.5),p95Ms:at(.95),p99Ms:at(.99)}]
  }))
}

// Ne pas envoyer de télémétrie au poste distant ni mêler des horloges différentes.
const frames=[]
export function measureFrame(stage,start,stillCurrent){
  if(!['reaction','visual','open','online'].includes(stage)||document.hidden)return
  requestAnimationFrame(()=>{
    if(document.hidden||!stillCurrent())return
    const durationMs=performance.now()-start
    if(!Number.isFinite(durationMs)||durationMs<0)return
    frames.push({kind:'stage',stage,durationMs,ok:true})
    if(frames.length>500)frames.shift()
  })
}
export const frameSummary=()=>stageSummary(frames)

// Le premier événement fixe le délai. Une seule lecture en cours, au plus un
// prochain lot. Aucun texte ni identifiant n’est gardé dans le lot.
export function refreshBatch(read){
  let pending=null,busy=false
  function schedule(){
    if(!pending||busy)return
    busy=true
    setTimeout(async()=>{
      const batch=pending
      pending=null
      try{await read(batch)}
      finally{busy=false;schedule()}
    },100)
  }
  return (thread,start=performance.now())=>{
    pending??={thread:false,start}
    pending.thread||=thread
    schedule()
  }
}

// Le récit est découpé à chaque consigne immédiate. Seule la copie présentée
// dans le fil change de période. Le reçu garde les horaires de la mission.
export function timeThread(thread){
  if(!thread?.jobs?.length||!thread.messages?.length)return thread
  let index,jobs
  for(const m of thread.messages){
    if(m.role!=='user'||!m.job||m.meta?.during!=='now'||m.meta.copied||!Number.isFinite(m.time))continue
    index??=new Map(thread.jobs.map((job,i)=>[job.key,i]))
    const i=index.get(m.job),job=(jobs||thread.jobs)[i]
    if(!job||job.kind==='message'||!(m.time>job.started)||job.ended&&m.time>job.ended)continue
    jobs??=thread.jobs.slice()
    jobs[i]={...job,started:m.time,details:{...job.details,duration:undefined}}
  }
  return jobs?{...thread,jobs}:thread
}

// Un ancien moteur peut rapporter le cumul de plusieurs échanges.
// Tolérer uniquement l'arrondi à la seconde du temps de ce tour.
export function turnDuration({started,ended,details},now=Date.now()){
  const observed=Math.max(0,(ended||now)-started)
  const seconds=details?.duration
  const reported=Boolean(ended)&&Number.isFinite(seconds)&&seconds>=0&&seconds*1000<=observed+1000
  return {reported,milliseconds:reported?seconds*1000:observed}
}
