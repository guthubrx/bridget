import {constants} from 'node:fs'
import {open,readdir,realpath} from 'node:fs/promises'
import {homedir} from 'node:os'
import {join} from 'node:path'
import {uuid} from './validation.mjs'

// Adaptateur du terminal local. Seul l'intitulé autonome publié dans la
// barre d'état est éligible. Jamais de contenu brut ni de paragraphe.
function caption(text){
  if(typeof text!=='string')return
  return /^\*\*([\p{L}\p{N}][\p{L}\p{M}\p{N} '’.,()-]{1,119})\*\*$/u.exec(text)?.[1].trim()
}

async function source(session){
  // La date de création est portée par l'identifiant de la session.
  const day=new Date(Number.parseInt(session.slice(0,8)+session.slice(9,13),16))
  const root=await realpath(join(homedir(),'.codex','sessions'))
  const dir=join(root,String(day.getFullYear()),String(day.getMonth()+1).padStart(2,'0'),String(day.getDate()).padStart(2,'0'))
  if(await realpath(dir)!==dir)return
  const files=(await readdir(dir)).filter(n=>n.startsWith('rollout-')&&n.endsWith('-'+session+'.jsonl'))
  if(files.length===1)return join(dir,files[0])
}

const blockSize=1024*1024,limit=128*blockSize,lineLimit=65536
// Recherche à rebours jusqu'à la preuve du tour, puis uniquement dans les
// octets ajoutés. Ne conserver ni sortie de commande ni ligne incomplète.
async function scan(file,size,previous,turn,root){
  const base=previous?.end??0
  let pos=size,end,rest=Buffer.alloc(0),title,seen=false,verified=false
  const buf=Buffer.allocUnsafe(blockSize)
  while(pos>base&&size-pos<limit){
    const len=Math.min(pos-base,blockSize)
    pos-=len
    if((await file.read(buf,0,len,pos)).bytesRead!==len)return
    const bytes=Buffer.concat([buf.subarray(0,len),rest])
    let right=bytes.length
    if(end===undefined){
      right=bytes.lastIndexOf(10)
      if(right<0)return previous&&{end:base,title:previous.title}
      end=pos+right+1
    }
    while(right>0){
      const start=bytes.lastIndexOf(10,right-1)+1
      if(!start&&pos>base)break
      const line=bytes.subarray(start,right)
      right=start-1
      const head=line.subarray(0,180).toString()
      if(!head.includes('"turn_context"')&&!head.includes('"event_msg"'))continue
      if(line.length>lineLimit){
        if(head.includes('"turn_context"'))return
        continue
      }
      const {type,payload:p}=JSON.parse(line.toString())
      if(type==='turn_context'){
        if(p.turn_id!==turn||p.cwd!==root)return
        // Un même tour peut republier son contexte après un résumé.
        // À froid, chercher le titre avant ce repère, sans franchir le
        // début du tour ni le plafond de lecture. À chaud, garder le cache.
        if(seen||previous)return {end,title:seen?title:previous.title}
        verified=true
        continue
      }
      if(type!=='event_msg')continue
      if(p.type==='task_started')return verified&&p.turn_id===turn?{end}:undefined
      if(['task_complete','turn_aborted'].includes(p.type))return
      if(!seen&&p.type==='agent_reasoning'){
        title=caption(p.text)
        seen=true
      }
    }
    rest=Buffer.from(bytes.subarray(0,Math.min(right,lineLimit+1)))
  }
  if(verified&&!previous)return {end}
  if(pos===base&&previous)return {end:end??base,title:seen?title:previous.title}
}

export async function terminalTitle({session,turn},root,cache){
  if(!uuid(session)||session[14]!=='7'||!uuid(turn))return
  try{
    const path=await source(session)
    if(!path)return
    const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
    try{
      const s=await file.stat()
      if(!s.isFile()||s.uid!==process.getuid()||s.nlink!==1)return
      const key=JSON.stringify([path,s.dev,s.ino,root,turn])
      if(cache?.key===key&&cache.size===s.size&&cache.mtime===s.mtimeMs&&cache.ctime===s.ctimeMs)return cache
      const first=Buffer.alloc(lineLimit)
      const n=(await file.read(first,0,first.length,0)).bytesRead
      const newline=first.subarray(0,n).indexOf(10)
      if(newline<0)return
      const meta=JSON.parse(first.toString('utf8',0,newline))
      if(meta.type!=='session_meta'||meta.payload?.id!==session||meta.payload.cwd!==root)return
      const prev=cache?.key===key&&cache.end&&s.size>cache.size?cache:undefined
      const state=await scan(file,s.size,prev,turn,root)
      return {key,size:s.size,mtime:s.mtimeMs,ctime:s.ctimeMs,...state}
    }finally{await file.close()}
  }catch{ /* Une indication facultative ne bloque jamais le fil. */ }
}

// Pour les anciennes connexions, ne rapprocher que des fils du même poste
// dont le journal natif confirme à la fois l'identifiant et le dossier.
export async function sameTerminalProject(session,root){
  if(!uuid(session)||session[14]!=='7')return false
  try{
    const path=await source(session)
    if(!path)return false
    const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
    try{
      const s=await file.stat()
      if(!s.isFile()||s.uid!==process.getuid()||s.nlink!==1||(s.mode&0o077))return false
      const buf=Buffer.alloc(lineLimit)
      const n=(await file.read(buf,0,lineLimit,0)).bytesRead
      const end=buf.subarray(0,n).indexOf(10)
      if(end<0)return false
      const {type,payload}=JSON.parse(buf.toString('utf8',0,end))
      return type==='session_meta'&&payload?.id===session&&payload.cwd===root&&
        payload.originator==='bridget'&&typeof payload.source==='string'
    }finally{await file.close()}
  }catch{return false}
}
