// Un seul écrivain, celui du bureau. Les lots rendent la main entre les tours.
// Le navigateur voit l’avancement mais n’ouvre jamais la source du poste.
import { lstatSync,statfsSync } from 'node:fs'
import { SourceReader } from './source-reader.mjs'
import { groupProjectRoots, importedProject } from './archive.mjs'
import { followJournal } from './checkpoint.mjs'
import { writable } from './custody.mjs'
import { requireThat } from './store.mjs'

const interval=2000
// Pendant un échange, regarder plus souvent. Une vérification coûte environ
// 7 ms pour 600 fils, dans le fil de lecture séparé.
const liveInterval=350
const retry=30000
const pref='synchronisation:t3'
// Préserver le seuil de travail de 15 Gio du Mac, avec de la marge pour les
// écritures des autres applications entre deux relevés.
const reserveGiB=process.platform==='darwin'?17:5
const reserve=reserveGiB*1024**3
const space=`Copie de l’historique en pause. Elle reprend automatiquement quand le poste dispose d’au moins ${reserveGiB} Gio libres.`
const unreadable='La base de conversations est inaccessible. Vérifiez le poste source. La copie reprendra automatiquement.'
const first=set=>set.values().next().value
const active=status=>['queued','pending','running','starting','preparing','waiting'].includes(status)
const failure=e=>{
  if(e.code==='ENOSPC'||e.errcode===13)return space
  if(e.errcode===5||e.errcode===6)return 'La source est occupée. Nouvelle lecture automatique dans quelques secondes.'
  if(/transfert|poste responsable/i.test(e.message))return 'Ce poste ne peut plus modifier cet agent. Vérifiez son transfert.'
  if(/historique d’origine|séparation|filiation/.test(e.message))return 'Une partie du fil d’origine manque. Les messages propres au fil restent accessibles.'
  if(/rattachement|identité|copies existent/.test(e.message))return 'Vérifiez le rattachement de la conversation sur le poste source.'
  return 'Lecture interrompue. Vérifiez la conversation et relancez la lecture.'
}

export class ArchiveSync {
  constructor({archive,dir,notify=()=>{},automatic=true,available}){
    this.archive=archive
    this.s=archive.s
    this.dir=dir
    this.available=available??(()=>{
      const disk=statfsSync(this.dir)
      return disk.bavail*disk.bsize
    })
    this.notify=notify
    this.automatic=automatic
    this.mode=this.s.pref(pref,'off')
    this.entries=new Map()
    this.priority=new Set()
    this.backlog=new Set()
    this.s.db.exec(`CREATE TABLE IF NOT EXISTS sync_progress(
      remote TEXT PRIMARY KEY,thread TEXT NOT NULL,stamp TEXT NOT NULL,ordinal INTEGER NOT NULL,missing INTEGER NOT NULL)`)
    this.schedule(0)
  }
  get pending(){return this.priority.size+this.backlog.size>0}
  get checkpoint(){return this.journal?.pending}
  get live(){return Date.now()<(this.liveUntil||0)}
  // Une personne regarde ce travail ou vient d'écrire : réduire l'attente.
  follow(ms=20000){
    if(this.stopped||this.mode!=='on')return
    const resting=!this.live
    this.liveUntil=Math.max(this.liveUntil||0,Date.now()+ms)
    if(resting&&!this.task&&!this.error)this.schedule(liveInterval)
  }
  // La lecture d’un fil déjà retenu peut changer l’ordre du rattrapage,
  // jamais son périmètre ni le droit d’activer la copie depuis un navigateur.
  opening(thread){
    if(this.mode!=='on'||this.error||!this.backlog.size||thread.origin?.source!=='t3')return false
    const source=this.s.one("SELECT remote FROM origins WHERE thread=? AND source='t3'",thread.id)
    const entry=this.entries.get(source?.remote)
    if(!this.backlog.has(entry)||entry.onlyMissing)return false
    if(thread.hasOlder){
      if(this.preferred===entry)this.preferred=null
      return false
    }
    this.preferred=entry
    return true
  }
  status(){
    let copied=0,available=0,missing=0
    let present=false
    try{present=lstatSync(this.archive.source).isFile()}catch{ /* Source absente ou non montée. */ }
    const projects=new Set(),issues=[]
    for(const entry of this.entries.values()){
      projects.add(entry.row.workspace_root)
      if(entry.done)copied++
      if(entry.available)available++
      missing+=entry.missing||0
      if(entry.problem||entry.missing)issues.push({title:entry.row.title,reason:entry.problem||'Pièce absente ou trop volumineuse dans la source.'})
    }
    return {mode:this.mode,present,total:this.entries.size,projects:projects.size,copied,available,missing,issues,
      checked:this.checked||null,lastChange:this.lastChange||null,error:this.error||'',
      running:this.mode==='on'&&!this.error&&Boolean(this.pending||this.reset||!this.checked)}
  }
  schedule(ms){
    clearTimeout(this.timer)
    if(!this.automatic||this.stopped||this.mode!=='on')return
    this.timer=setTimeout(()=>this.tick(),ms)
    this.timer.unref()
  }
  disconnect(){
    this.reader?.close()
    this.reader=null
    this.index=null
    this.archive.paths=null
  }
  async control(action){
    requireThat(['start','pause','refresh'].includes(action),'Choisissez une action de synchronisation.')
    if(action==='pause'){
      this.mode=this.s.setPref(pref,'paused')
      clearTimeout(this.timer)
      await this.task
      if(this.mode==='paused'){
        this.disconnect()
        const finished=this.journal?.close?.()
        this.journal=null
        await finished
        this.notify()
      }
    }else{
      if(action==='start')this.mode=this.s.setPref(pref,'on')
      requireThat(this.mode==='on','Reprenez la synchronisation pour actualiser les fils.')
      this.reset=true
      this.error=''
      this.schedule(0)
    }
    return this.status()
  }
  async close(){
    this.stopped=true
    clearTimeout(this.timer)
    await this.task
    this.disconnect()
    await this.journal?.close?.()
  }
  tick(force=false){
    if(this.task)return this.task
    if(this.stopped||this.mode!=='on')return
    clearTimeout(this.timer)
    this.journal??=followJournal(this.s.db)??{}
    this.task=this.work(force).catch(error=>{
      this.disconnect()
      this.error=error.code==='ENOSPC'||error.errcode===13?space:unreadable
    }).finally(async()=>{
      // Sur un volume cloné, la lecture suivante peut attendre le même fichier.
      // Suspendre ce cycle de copie sans monopoliser la boucle du service.
      await this.journal.check?.()
      this.task=null
      this.schedule(this.error?retry:this.reset?0:this.pending?12:this.live?liveInterval:interval)
    })
    return this.task
  }
  async scan(){
    const file=lstatSync(this.archive.source)
    requireThat(file.isFile(),'Archive indisponible.')
    const key=file.dev+':'+file.ino
    if(key!==this.file){
      this.disconnect()
      this.file=key
    }
    const reader=this.reader??=new SourceReader(this.archive.source)
    const version=await reader.version()
    const reset=this.reset
    this.reset=false
    const now=Date.now()
    const retryDue=now>=(this.retryAt||0)
    if(!reset&&this.index&&version===this.version&&!retryDue){
      this.checked=now
      return
    }
    const removed=new Set(this.s.all("SELECT remote FROM removed_sources WHERE source='t3'").map(r=>r.remote))
    const source=(await reader.index()).filter(r=>!removed.has(r.thread_id))
    const groupRoots=groupProjectRoots(source)
    const index=new Map(source.map(r=>[r.thread_id,JSON.stringify([
      r.updated_at,r.project_id,r.groupName,r.pin,r.title,importedProject(r,groupRoots)
    ])]))
    const ids=this.index&&!reset?[...index.keys()].filter(id=>this.index.get(id)!==index.get(id)):undefined
    const rows=ids?.length===0?[]:await this.archive.catalog(reader,null,{ids,known:this.entries,groupRoots})
    const replacing=ids?new Set(ids):null
    if(this.stopped||this.mode!=='on')return
    // Ce rattachement léger reste possible quand le disque suspend la copie.
    const projectsChanged=this.archive.syncImportedProjects(rows)
    const visible=new Set(rows.map(r=>r.thread_id))
    for(const [id,entry] of this.entries){
      if(!index.has(id)||(!replacing||replacing.has(id))&&!visible.has(id)){
        if(this.preferred===entry)this.preferred=null
        this.backlog.delete(entry)
        this.priority.delete(entry)
        this.entries.delete(id)
      }
    }
    for(const row of rows){
      const id=row.thread_id
      const previous=this.entries.get(id)
      if(previous)previous.row=row
      else this.entries.set(id,{row,missing:0})
    }
    const heads=await reader.heads([...this.entries.keys()])
    for(const head of heads){
      const entry=this.entries.get(head.id)
      const stamp=JSON.stringify([index.get(head.id),head.run_id,head.status,head.completed_at,head.item_count,head.floor])
      if(entry.stamp===undefined){
        const saved=this.s.one(`SELECT c.* FROM sync_progress c JOIN origins o ON o.thread=c.thread
          WHERE c.remote=? AND o.remote=c.remote AND o.source='t3' AND o.address=?`,head.id,entry.row.address)
        if(saved){
          entry.ordinal=saved.ordinal
          entry.stamp=saved.stamp
          entry.recorded=saved.stamp
          entry.missing=saved.missing
          entry.done=true
          entry.available=true
        }
      }
      const repair=(reset||retryDue)&&(entry.problem||entry.missing)||entry.problem&&entry.stamp!==stamp
      const initial=entry.stamp===undefined||!this.index&&entry.stamp!==stamp
      if(initial||repair||reset&&this.backlog.has(entry)){
        entry.onlyMissing=!initial&&!entry.problem&&entry.done&&entry.missing>0
        if(!entry.onlyMissing)entry.done=false
        entry.runs=null
        entry.recent=null
        entry.problem=null
        entry.target=null
        this.backlog.add(entry)
      }
      if(initial||repair||entry.stamp!==stamp||head.floor!=null||active(head.status)||reset){
        entry.stamp=stamp
        entry.head=head
        entry.refresh=true
        this.priority.add(entry)
      }
    }
    // Traiter les historiques courts avant les longues branches.
    // Les nouvelles réponses et le fil consulté restent prioritaires.
    if(!this.index)this.backlog=new Set([...this.backlog].sort((a,b)=>
      Number(!!a.row.forkedFrom)-Number(!!b.row.forkedFrom)||(a.head.ordinal??0)-(b.head.ordinal??0)))
    if(retryDue||reset||rows.length)this.archive.paths=null
    if(retryDue||reset){
      this.retryAt=now+5*60000
    }
    this.index=index
    this.checked=Date.now()
    this.version=version
    this.error=''
    if(projectsChanged)this.notify()
  }
  async target(entry){
    if(!entry.target){
      entry.target=await this.archive.syncTarget(entry.row)
      this.dirty=true
    }else if(this.s.syncAgentLabelFromT3(entry.target.f.agent,entry.row.group,!!entry.row.pin,{threadId:entry.target.f.id,title:entry.row.hasTitle?entry.row.title:null,groupProject:entry.row.groupProject})){
      this.dirty=true
    }
    writable(this.s,entry.target.f.agent)
    return entry.target
  }
  async copy(entry){
    const reader=this.reader
    const {row,head}=entry
    if(this.s.one("SELECT 1 FROM removed_sources WHERE source='t3' AND remote=?",row.thread_id)){
      this.priority.delete(entry)
      this.backlog.delete(entry)
      this.entries.delete(row.thread_id)
      return
    }
    const {p,f}=await this.target(entry)
    if(this.stopped||this.mode!=='on')return
    const urgent=this.priority.delete(entry)
    if(urgent&&entry.refresh){
      // Ne pas sauter les tours intervenus pendant la veille, même si plusieurs
      // se terminent entre deux lectures. Relire aussi le dernier tour connu.
      const next=head.floor??head.ordinal
      let recent
      if(next==null&&!row.forkedFrom&&this.backlog.has(entry)&&!entry.runs&&!entry.onlyMissing){
        // La dernière page est souvent la seule. Conserver les pages plus
        // anciennes pour la suite au lieu de recommencer la même lecture.
        entry.runs=await reader.turns(row)
        recent=entry.runs.splice(-1)
      }else{
        recent=await reader.since({thread_id:row.thread_id,historyOrigin:row.historyOrigin},next==null?null:Math.min(entry.ordinal??next,next))
      }
      entry.recent=[...new Map([...(entry.recent||[]),...recent].map(r=>[r.run_id,r])).values()]
      entry.refresh=false
      entry.ordinal=next??0
    }else if(!urgent&&!entry.runs){
      entry.runs=await reader.turns(row)
      if(entry.onlyMissing){
        const missing=new Set(this.s.all("SELECT turn FROM turns WHERE thread=? AND stamp=''",f.id).map(r=>r.turn))
        entry.runs=entry.runs.filter(r=>missing.has('t3:'+r.run_id))
      }
    }
    // Retirer un groupe de la file seulement une fois sa transaction validée.
    const copied=!urgent&&entry.runs.length>1?await this.archive.copyKnown(reader,p,f,entry.runs,row):0
    if(copied)entry.runs.length-=copied
    const run=urgent?entry.recent.shift():copied?null:entry.runs.pop()
    let update=copied
    if(run){
      const current=run.thread_id===row.thread_id&&!run.legacy&&active(run.status)?
        await reader.current(run.run_id,run.thread_id):run
      if(current)update=await this.archive.copyTurn(reader,p,f,current,row,{deep:urgent||active(current.status)})
    }
    if(update){
      entry.recorded=null
      this.dirty=true
      this.lastChange=Date.now()
    }
    entry.available=true
    if(urgent&&entry.recent.length){
      this.priority.add(entry)
      return
    }
    if(this.backlog.has(entry)&&(!entry.runs||entry.runs.length))return
    // Un événement sur un autre fil ne doit pas provoquer une écriture
    // durable pour chaque réponse encore ouverte et inchangée.
    if(!this.backlog.has(entry)&&entry.done&&entry.recorded===entry.stamp)return
    this.backlog.delete(entry)
    entry.runs=null
    entry.onlyMissing=false
    entry.done=true
    entry.problem=null
    const missing=this.s.one("SELECT sum(json_extract(meta,'$.missing')) n FROM turns WHERE thread=? AND stamp=''",f.id).n||0
    entry.missing=missing
    this.s.transaction(()=>{
      this.s.run('UPDATE origins SET fetched=? WHERE thread=?',Date.now(),f.id)
      this.s.run('INSERT OR REPLACE INTO sync_progress(remote,thread,stamp,ordinal,missing) VALUES(?,?,?,?,?)',
        row.thread_id,f.id,entry.stamp,entry.ordinal,missing)
    })
    entry.recorded=entry.stamp
  }
  async work(force){
    if(this.archive.busy)return
    const now=Date.now()
    if(force||this.reset||!this.reader||now-this.checked>=(this.live?liveInterval-50:interval))await this.scan()
    if(this.stopped||this.mode!=='on'||this.archive.busy)return
    if(this.pending&&(!this.spaceAt||now-this.spaceAt>3000)){
      const blocked=this.available()<reserve
      if(blocked!==this.spaceBlocked){
        this.error=blocked?space:''
        if(blocked||this.spaceBlocked)this.notify()
        this.spaceBlocked=blocked
      }
      if(blocked){this.error=space;this.spaceAt=0;return}
      this.spaceAt=now
      this.error=''
    }
    const end=performance.now()+26
    while(this.pending&&!this.stopped&&this.mode==='on'&&!this.reset&&performance.now()<end){
      const entry=first(this.priority)||this.preferred||first(this.backlog)
      this.archive.busy=true
      try{
        await this.copy(entry)
      }catch(error){
        this.priority.delete(entry)
        this.backlog.delete(entry)
        entry.runs=null
        entry.target=null
        entry.problem=failure(error)
        entry.done=false
        if(entry.problem===space)throw error
      }finally{
        this.archive.busy=false
        if(this.preferred===entry&&!this.backlog.has(entry)){
          this.preferred=null
          this.dirty=true
        }
      }
    }
    if(this.dirty&&(!this.pending||!this.published||now-this.published>(this.live?250:1600))){
      this.published=now
      this.dirty=false
      this.notify()
    }
  }
}
