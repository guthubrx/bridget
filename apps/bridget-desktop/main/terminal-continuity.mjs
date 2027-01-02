// Les messages récupérés restent sur le poste, hors du journal d'exécution.
// Ils n'ont ni droit de commande, ni reçu, ni effet sur le contexte du terminal.
import {constants} from 'node:fs'
import {open,realpath} from 'node:fs/promises'
import {join} from 'node:path'
import {uuid} from './validation.mjs'
import {sourceKey} from './terminal-turns.mjs'

export async function recoveredHistory(root,address,project,manifest,allowed){
  const path=join(root,'sessions',address,'recovered.json')
  try{
    if(await realpath(path)!==path)return
    const f=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
    try{
      const s=await f.stat()
      if(!s.isFile()||s.nlink!==1||s.uid!==process.getuid()||(s.mode&0o077)||s.size>256*1024)return
      const bytes=Buffer.alloc(s.size)
      if((await f.read(bytes,0,s.size,0)).bytesRead!==s.size)return
      const data=JSON.parse(bytes.toString())
      const {after,turns}=data
      if(data.version!==1||data.address!==address||data.project!==project.identity||data.root!==project.root||
        !Number.isSafeInteger(after)||after<=0||!uuid(data.session)||!Array.isArray(turns)||!turns.length||turns.length>128||
        !Number.isSafeInteger(data.offset)||data.offset<0||!await allowed(data.session))return
      // Ancrer l'import sur la première demande réellement enregistrée
      // après le manque. Un remplacement ou une rotation le rend caduc.
      const meta=manifest.files.find(file=>file.id===data.fileId&&file.size>data.offset)
      if(!meta)return
      const journal=await open(join(root,'sessions',address,meta.name),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
      try{
        const stat=await journal.stat()
        if([stat.dev,stat.ino,stat.birthtimeMs].join('/')!==meta.id||stat.nlink!==1||
          !stat.isFile()||stat.uid!==process.getuid()||(stat.mode&0o077))return
        const part=Buffer.alloc(Math.min(meta.size-data.offset,65536))
        const n=(await journal.read(part,0,part.length,data.offset)).bytesRead
        const nl=part.subarray(0,n).indexOf(10)
        if(nl<0)return
        const anchor=JSON.parse(part.toString('utf8',0,nl))
        if(anchor.seq!==after+1||anchor.session_id!==data.session||anchor.event!=='turn_start'||
          anchor.payload?.private||anchor.payload?.expired||anchor.payload?.from!=='human'||
          !uuid(data.turn)||anchor.payload.provider_turn_id!==data.turn)return
      }finally{await journal.close()}
      const events=[]
      let seq=after
      for(const {question,answer,start,end} of turns){
        if(typeof question!=='string'||typeof answer!=='string'||!Number.isSafeInteger(start)||
          !Number.isSafeInteger(end)||start<=0||end<start)return
        events.push({seq:++seq,type:'question',text:question,time:start},{seq:++seq,type:'note',text:answer,time:end})
      }
      return {events,after,key:sourceKey(data)}
    }finally{await f.close()}
  }catch{ /* Une pièce absente ou non vérifiable ne bloque pas la lecture ordinaire. */ }
}

// Le curseur du service reste dans le journal réel. Les positions supplémentaires
// ne servent qu'à l'affichage, à la pagination et à la recherche.
export function position(extra,n){
  return extra&&n>extra.after+1?n+extra.events.length:n
}
export function nativePosition(extra,n){
  return extra&&n>extra.after+1?Math.max(extra.after+1,n-extra.events.length):n
}
export function withRecovered(extra,events,start,next){
  if(!extra||next<=extra.after+1)return events
  const i=events.findIndex(e=>e.seq>extra.after)
  const left=i<0?events:events.slice(0,i)
  const right=i<0?[]:events.slice(i).map(e=>({...e,seq:e.seq+extra.events.length}))
  return [...left,...(start<=extra.after+1?extra.events:[]),...right]
}
