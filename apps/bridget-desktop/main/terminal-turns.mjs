// Le repère de lecture reste dans le service du poste. Le navigateur ne
// fournit jamais de chemin ni de position en octets.
import {constants,watch} from 'node:fs'
import {open,readdir,realpath,lstat} from 'node:fs/promises'
import {join} from 'node:path'
import {createHash,randomUUID} from 'node:crypto'
import {requireThat} from './store.mjs'

const changed='Le journal local a changé. Actualisez le fil pour retrouver les échanges autorisés.'
const trusted=s=>s.uid===process.getuid()&&!(s.mode&0o077)
// Deux vues peuvent vérifier simultanément le même ajout. Partager uniquement
// le calcul en cours, jamais le résultat d’une lecture terminée.
const hashing=new Map()
function fingerprint(path,meta,previous){
  const key=JSON.stringify([path,meta,previous?.size])
  if(!hashing.has(key))hashing.set(key,hashJournal(path,meta,previous).finally(()=>hashing.delete(key)))
  return hashing.get(key)
}
async function hashJournal(path,meta,previous){
  const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
  try{
    const stat=await file.stat()
    requireThat(stamp(stat)===meta.id&&stat.isFile()&&trusted(stat)&&stat.nlink===1&&stat.size>=meta.size,changed)
    const hash=createHash('sha256')
    let prefix,at=0
    while(at<meta.size){
      const size=Math.min(bound,meta.size-at,previous?.size>at?previous.size-at:Infinity)
      hash.update(await readBytes(file,at,size))
      at+=size
      if(at===previous?.size)prefix=hash.copy().digest('hex')
    }
    let size=Math.min(at,blockSize),session=null
    while(size){
      const last=await readBytes(file,at-size,size)
      const end=last.lastIndexOf(10)
      const start=end>0?last.lastIndexOf(10,end-1)+1:0
      if(end>0&&(start||size===at)){
        session=JSON.parse(last.toString('utf8',start,end)).session_id
        break
      }
      if(size===at)break
      requireThat(size<recordBound,changed)
      size=Math.min(at,size*2,recordBound)
    }
    return {hash:hash.digest('hex'),prefix,session}
  }finally{await file.close()}
}
const stamp=s=>[s.dev,s.ino,s.birthtimeMs].join('/')
const blockSize=128*1024
const bound=16*blockSize
// Certains anciens messages comportent une image dans la même ligne.
// Agrandir uniquement la lecture locale de cette ligne, jamais la page publiée.
const recordBound=16*1024*1024
export const sourceKey=(...parts)=>createHash('sha256').update(JSON.stringify(parts)).digest('hex')

function listen(bridge,contact,dir){
  if(bridge.stopping||typeof bridge.emit!=='function')return
  const views=bridge.terminalWatches??=new Map()
  let item=views.get(contact)
  if(item&&item.dir!==dir){item.close();item=null}
  if(!item){
    let watcher,timer
    const waiters=new Set()
    function notify(){
      item.version=randomUUID()
      for(const finish of waiters)finish()
    }
    function close(){
      if(item)notify()
      watcher?.close()
      clearTimeout(timer)
      clearTimeout(item?.expiry)
      if(views.get(contact)===item)views.delete(contact)
    }
    try{
      watcher=watch(dir,{persistent:false},(_,name)=>{
        if(timer||name&&!name.endsWith('.jsonl'))return
        timer=setTimeout(()=>{
          timer=null
          notify()
          if(!bridge.stopping)bridge.emit({type:'terminal-change',contact})
        },24)
      })
      watcher.on('error',close)
      views.set(contact,item={dir,close,version:randomUUID(),wait(version){
        if(waiters.size>=8)return false
        if(version!==item.version)return
        return new Promise(resolve=>{
          const finish=()=>{clearTimeout(timer);waiters.delete(finish);resolve()}
          const timer=setTimeout(finish,2300)
          waiters.add(finish)
        })
      }})
    }catch{close();return} // La lecture différentielle reste disponible.
  }
  clearTimeout(item.expiry)
  item.expiry=setTimeout(item.close,20000)
  item.expiry.unref?.()
  return item.version
}

async function readBytes(file,at,size){
  const buf=Buffer.alloc(size)
  const {bytesRead}=await file.read(buf,0,size,at)
  requireThat(bytesRead===size,changed)
  return buf
}

async function recent(file,end,before,visible){
  let count=0,start=end,rest=Buffer.alloc(0),first,newest
  while(start&&end-start<recordBound){
    const n=Math.min(start,Math.max(blockSize,rest.length),recordBound-(end-start))
    start-=n
    const buf=Buffer.concat([await readBytes(file,start,n),rest])
    let stop=buf.length
    while(stop>0){
      const offset=buf.lastIndexOf(10,stop-1)+1
      if(!offset&&start)break
      const line=buf.subarray(offset,stop)
      if(line.includes('turn_start')||line.includes('user_message')){
        let e
        try{e=JSON.parse(line.toString())}catch{return null}
        if(e.v===1&&Number.isSafeInteger(e.seq)&&e.seq>0&&e.seq<before&&
          ['turn_start','user_message'].includes(e.event)&&visible(e.payload,e)){
          newest??=start+stop
          if(first&&newest-start-offset>bound)return first
          first={at:start+offset,seq:e.seq}
          if(++count>=10)return first
        }
      }
      stop=offset-1
    }
    if(first&&newest-start>=bound)return first
    rest=buf.subarray(0,stop)
  }
  return first||null
}

export async function windowOf(bridge,contact,address,context,from,visible,around){
  const dir=join(bridge.cacheRoot,'sessions',address)
  const mark=context.mark
  let names
  try{
    requireThat(await realpath(dir)===dir&&trusted(await lstat(dir)),changed)
    names=(await readdir(dir)).filter(n=>/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(n)).sort()
  }catch(e){if(!mark&&e.code==='ENOENT')return null;throw e}
  if(!names.length&&!mark)return null
  requireThat(!mark||names.includes(mark.name),changed)
  // À minuit le dernier échange humain peut se trouver dans un fichier
  // antérieur. Garder la position exacte, même si seul le trafic des agents suit.
  const watchVersion=!context.stop&&listen(bridge,contact,dir)
  const before=around!==undefined?around+1:context.stop??context.resumeAt??Infinity
  // Le curseur antérieur connaît déjà le début de la page suivante.
  // Ne pas rescanner toute la fin du fichier ni tronquer une grande ligne.
  const ceiling=context.beforeMark
  let i=mark?names.indexOf(mark.name):ceiling?names.indexOf(ceiling.name):names.length-1
  requireThat(i>=0,changed)
  let point=mark&&{at:mark.at,seq:from}
  if(!point){
    for(;i>=0;i--){
      const file=await open(join(dir,names[i]),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
      try{
        const stat=await file.stat()
        requireThat(stat.isFile()&&trusted(stat)&&stat.nlink===1,changed)
        const limit=ceiling?.name===names[i]?ceiling.at:stat.size
        requireThat(limit<=stat.size,changed)
        point=await recent(file,limit,before,visible)
        if(point)break
      }finally{await file.close()}
    }
    if(!point)return null
  }
  const start=point.seq,entries=[],startMark={name:names[i],at:point.at}
  let next=start,checkpoint=mark,total=0,hidden=false,last
  for(;;){
    const part=await portion(dir,names[i],checkpoint,point,context.stop)
    if(!part)return null
    next=part.next
    checkpoint=part.mark
    total+=checkpoint.at-point.at
    for(const entry of part.entries){
      last=entry
      const wasHidden=hidden
      if(entry.event==='turn_start'||entry.event==='user_message')hidden=!visible(entry.payload,entry)
      if(!hidden||!wasHidden)entries.push(entry)
    }
    const another=i+1<names.length
    const more=(part.more||another)&&(!context.stop||next<context.stop)
    if(more&&another&&!part.more&&checkpoint.at!==checkpoint.size)return null
    if(!more||!hidden||entries.length>=4096||total>=recordBound){
      // Si un autre jour commence à cette position, la prochaine lecture
      // reprend à la fin vérifiée du précédent, puis passe au nouveau.
      if(more&&next===start&&another&&!part.more){
        i++
        checkpoint=null
        point={at:0,seq:next}
        continue
      }
      if(last&&entries.at(-1)!==last)entries.push(last)
      return {watchVersion,start,startMark,entries,next,more,mark:checkpoint}
    }
    if(!part.more){
      i++
      checkpoint=null
    }
    point={at:checkpoint?.at??0,seq:next}
  }
}

// La position n'est jamais fournie par le client ni extraite du JSON.
const locations=new WeakMap()
export const journalLocation=entry=>locations.get(entry)
export async function journalStep(root,address,mark,seq){
  const dir=join(root,'sessions',address)
  requireThat(await realpath(dir)===dir&&trusted(await lstat(dir)),changed)
  const page=await portion(dir,mark.name,mark,{at:mark.at,seq},seq+1)
  return page?.entries[0]
}

async function portion(dir,name,mark,point,stop){
  const path=join(dir,name)
  const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
  try{
    const stat=await file.stat(),id=stamp(stat)
    requireThat(stat.isFile()&&trusted(stat)&&stat.nlink===1,changed)
    if(mark){
      requireThat(id===mark.id&&stat.size>=mark.size&&
        (stat.size>mark.size||stat.mtimeMs===mark.mtime),changed)
    }
    let at=point.at,next=point.seq
    let end=Math.min(stat.size,at+bound)
    let bytes=await readBytes(file,at,end-at)
    while(!bytes.includes(10)&&end<stat.size){
      requireThat(end-at<recordBound,changed)
      end=Math.min(stat.size,at+2*(end-at))
      bytes=await readBytes(file,at,end-at)
    }
    const entries=[]
    let pos=0
    while(pos<bytes.length){
      const nl=bytes.indexOf(10,pos)
      if(nl<0)break // Dernière ligne en cours d'écriture.
      let e
      try{e=JSON.parse(bytes.toString('utf8',pos,nl))}catch{return null}
      if(e.v!==1||!Number.isSafeInteger(e.seq)||e.seq!==next||typeof e.session_id!=='string')return null
      if(stop&&next>=stop)break
      if(e.event==='update'&&['command','tool','file'].includes(e.payload?.kind))
        locations.set(e,{name,id,at:at+pos,size:stat.size,mtime:stat.mtimeMs})
      entries.push(e)
      next++
      pos=nl+1
      if(entries.length>=4096)break
    }
    if(!pos&&end<stat.size)return null
    const current=await lstat(path)
    requireThat(await realpath(dir)===dir&&stamp(current)===id&&trusted(current)&&current.nlink===1&&
      current.size>=stat.size&&(current.size>stat.size||current.mtimeMs===stat.mtimeMs),changed)
    return {entries,next,more:(entries.length>=4096&&at+pos<stat.size||end<stat.size)&&(!stop||next<stop),
      mark:{name,id,at:at+pos,size:stat.size,mtime:stat.mtimeMs}}
  }finally{await file.close()}
}

// Les détails sont des capacités temporaires délivrées par public-step.
// Seuls les libellés et les textes visibles rejoignent la recherche locale.
export function projectTurns(store,contact,scope,events,start,next){
  if(!store?.db)return
  store.transaction(()=>{
    store.run('DELETE FROM terminal_turns WHERE contact=? AND scope<>?',contact,scope)
    if(next<=start)return
    store.run('DELETE FROM terminal_turns WHERE contact=? AND seq>=? AND seq<?',contact,start,next)
    const insert=store.db.prepare('INSERT INTO terminal_turns(contact,scope,seq,role,body,time) VALUES(?,?,?,?,?,?)')
    for(const e of events)if(e.text)insert.run(contact,scope,e.seq,e.type==='question'?'user':'assistant',e.text,e.time||0)
  })
}

// L'index de recherche est reconstruit uniquement sur demande. Vérifier aussi
// les anciens jours, dont la suppression doit retirer les résultats associés.
export async function inspectJournal(root,address,previous,continuity){
  const dir=join(root,'sessions',address)
  try{
    requireThat(await realpath(dir)===dir&&trusted(await lstat(dir)),changed)
    const names=(await readdir(dir)).filter(n=>/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(n)).sort()
    if(!names.length)return null
    const files=[]
    let valid=!!previous&&previous.files.length<=names.length
    for(const name of names){
      const stat=await lstat(join(dir,name))
      requireThat(stat.isFile()&&trusted(stat)&&stat.nlink===1,changed)
      const meta={name,id:stamp(stat),size:stat.size,mtime:stat.mtimeMs,ctime:stat.ctimeMs}
      const old=previous?.files[files.length]
      if(old&&old.name===name&&old.id===meta.id&&old.size===meta.size&&old.ctime===meta.ctime&&old.mtime===meta.mtime){
        files.push(old)
        continue
      }
      const {hash,prefix,session}=await fingerprint(join(dir,name),meta,old)
      if(old&&(old.name!==name||old.id!==meta.id||meta.size<=old.size||prefix!==old.hash))valid=false
      files.push({...meta,hash,session})
    }
    const session=files.findLast(f=>f.session)?.session
    if(!previous&&!session&&files.every(f=>!f.size))return null
    requireThat(typeof session==='string'&&session.length>0,changed)
    const linked=valid&&continuity&&continuity.key===previous.projectKey
    const connected=linked&&continuity.connection===previous.connection
    const keep=valid&&(previous.session===session||connected&&continuity.join(previous.session,session))
    const lineage=linked&&keep?[...new Set([...(previous.lineage||[]),previous.session])]:[]
    return {files,session,generation:keep?previous.generation:sourceKey(files),projectKey:continuity?.key,connection:continuity?.connection,lineage}
  }catch(e){if(!previous&&e.code==='ENOENT')return null;throw e}
}

export async function indexJournal(root,address,manifest,project,allowed=id=>id===manifest.session){
  const output=[],sessions=new Map([[manifest.session,true]])
  let human,start=1,partial=false
  for(const meta of manifest.files){
    const path=join(root,'sessions',address,meta.name)
    const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
    try{
      const stat=await file.stat()
      requireThat(stamp(stat)===meta.id&&trusted(stat)&&stat.nlink===1&&stat.size>=meta.size,changed)
      let pos=0,parts=[],pending=0
      while(pos<meta.size){
        const buf=await readBytes(file,pos,Math.min(blockSize,meta.size-pos))
        pos+=buf.length
        const bytes=buf
        let first=0
        const entries=[]
        for(let nl=bytes.indexOf(10);nl>=0;nl=bytes.indexOf(10,first)){
          requireThat(pending+nl-first<=recordBound,changed)
          const line=pending?Buffer.concat([...parts,bytes.subarray(first,nl)]).toString():bytes.toString('utf8',first,nl)
          parts=[]
          pending=0
          first=nl+1
          let e
          try{e=JSON.parse(line)}catch{throw Error(changed)}
          requireThat(e?.v===1&&Number.isSafeInteger(e.seq)&&e.seq>0&&typeof e.session_id==='string',changed)
          if(!sessions.has(e.session_id))sessions.set(e.session_id,await allowed(e.session_id))
          if(sessions.get(e.session_id))entries.push(e)
        }
        if(first<bytes.length){
          parts.push(bytes.subarray(first))
          pending+=bytes.length-first
          requireThat(pending<=recordBound,changed)
        }
        if(!entries.length)continue
        const startBefore=start,wasHuman=!!human
        const result=project(entries,human,start,()=>undefined)
        human=result.human
        start=entries.at(-1).seq+1
        const firstNote=result.events[0],last=output.at(-1)
        if(firstNote?.fragment&&last?.fragment&&firstNote.seq===startBefore&&wasHuman){
          last.text+=firstNote.text
          result.events.shift()
        }
        output.push(...result.events)
      }
      if(pending){partial=true;human=null}
    }finally{await file.close()}
  }
  const check=await inspectJournal(root,address,manifest)
  requireThat(check?.generation===manifest.generation,changed)
  return {output,partial}
}
