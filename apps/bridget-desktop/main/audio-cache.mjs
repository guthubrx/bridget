// Cache disque léger des passages audio WAV déjà synthétisés, rangé par agent.
// Permet une réécoute immédiate sans relancer le résumé ni la synthèse vocale.
// Effacé par agent lors d'un changement de voix, sans aucune régénération.
import { createHash, randomBytes } from 'node:crypto'
import { mkdir, readdir, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const DEFAULT_MAX_BYTES=300*1024*1024
const PRUNE_EVERY=20

function safeScope(agentId){
  const clean=String(agentId||'').trim()
  return /^[a-zA-Z0-9_-]{1,80}$/.test(clean)?clean:'_default'
}

export class AudioCache {
  constructor(dir,{maxBytes=DEFAULT_MAX_BYTES}={}){
    this.dir=dir||null
    this.maxBytes=maxBytes
    this.writes=0
    this.pruning=null
  }
  static key({msg,voice,engine,speed=0,seg=0,total=1,text=''}){
    return createHash('sha256')
      .update(JSON.stringify([Number(msg)||0,String(voice||''),String(engine||''),Number(speed)||0,Number(seg)||0,Number(total)||1,String(text||'')]))
      .digest('hex')
      .slice(0,24)
  }
  filePath(agentId,key){
    if(!this.dir)return null
    return join(this.dir,safeScope(agentId),key+'.wav')
  }
  async read(agentId,key){
    const file=this.filePath(agentId,key)
    if(!file)return null
    try{
      const bytes=await readFile(file)
      if(bytes.length<=44)return null
      const now=new Date()
      utimes(file,now,now).catch(()=>{})
      return bytes.toString('base64')
    }catch{
      return null
    }
  }
  async write(agentId,key,base64Audio){
    const file=this.filePath(agentId,key)
    if(!file||typeof base64Audio!=='string'||!base64Audio)return
    const bytes=Buffer.from(base64Audio,'base64')
    if(bytes.length<=44)return
    const scopeDir=join(this.dir,safeScope(agentId))
    const tmp=file+'.tmp-'+randomBytes(6).toString('hex')
    try{
      await mkdir(scopeDir,{recursive:true,mode:0o700})
      await writeFile(tmp,bytes,{mode:0o600})
      await rename(tmp,file)
      this.writes++
      if(this.writes%PRUNE_EVERY===0)this.schedulePrune()
    }catch{
      await rm(tmp,{force:true}).catch(()=>{})
    }
  }
  async clearAgent(agentId){
    if(!this.dir)return
    const scopeDir=join(this.dir,safeScope(agentId))
    await rm(scopeDir,{recursive:true,force:true}).catch(()=>{})
  }
  async clearAgents(agentIds){
    if(!this.dir||!Array.isArray(agentIds))return
    const unique=new Set(agentIds.map(safeScope))
    await Promise.all([...unique].map(scope=>rm(join(this.dir,scope),{recursive:true,force:true}).catch(()=>{})))
  }
  schedulePrune(){
    if(!this.dir||this.pruning)return
    this.pruning=this.prune().catch(()=>{}).finally(()=>{this.pruning=null})
  }
  async prune(){
    if(!this.dir||!(this.maxBytes>0))return
    let scopes
    try{scopes=await readdir(this.dir,{withFileTypes:true})}catch{return}
    const entries=[]
    let total=0
    for(const entry of scopes){
      if(!entry.isDirectory())continue
      const folder=join(this.dir,entry.name)
      let files
      try{files=await readdir(folder,{withFileTypes:true})}catch{continue}
      for(const f of files){
        if(!f.isFile()||!f.name.endsWith('.wav'))continue
        const full=join(folder,f.name)
        try{
          const st=await stat(full)
          total+=st.size
          entries.push({full,size:st.size,mtime:st.mtimeMs})
        }catch{ /* Fichier déjà retiré. */ }
      }
    }
    if(total<=this.maxBytes)return
    const target=Math.floor(this.maxBytes*0.8)
    entries.sort((a,b)=>a.mtime-b.mtime)
    for(const item of entries){
      if(total<=target)break
      await rm(item.full,{force:true}).catch(()=>{})
      total-=item.size
    }
  }
}
