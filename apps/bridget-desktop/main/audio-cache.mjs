// Cache disque léger des passages audio WAV déjà synthétisés, rangé par agent.
// Permet une réécoute immédiate sans relancer le résumé ni la synthèse vocale.
// Effacé par agent lors d'un changement de voix, sans aucune régénération.
import { createHash, randomBytes } from 'node:crypto'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const DEFAULT_MAX_BYTES=300*1024*1024
const PRUNE_EVERY=20
const FFMPEG_PATHS=['/opt/homebrew/bin/ffmpeg','/usr/local/bin/ffmpeg','/usr/bin/ffmpeg']

function findFfmpeg(){
  for(const candidate of FFMPEG_PATHS)if(existsSync(candidate))return candidate
  return 'ffmpeg'
}

export function normalizeTempoRate(speed){
  const raw=(Number(speed)||175)/175
  const clamped=Math.max(0.7,Math.min(1.5,raw))
  const rounded=Math.round(clamped*100)/100
  return Math.abs(rounded-1)<0.02?1:rounded
}

export function applyWavTempo(buf,rate,{ffmpegBin}={}){
  const tempo=Math.round(Math.max(0.7,Math.min(1.5,Number(rate)||1))*100)/100
  if(Math.abs(tempo-1)<0.02)return Promise.resolve({buffer:buf,applied:true})
  const parsed=parseWavPcm(buf)
  if(!parsed)return Promise.resolve({buffer:buf,applied:false})
  const bin=ffmpegBin||findFfmpeg()
  const sr=String(parsed.sampleRate)
  const ch=String(parsed.channels)
  return new Promise(resolve=>{
    let settled=false
    const done=res=>{if(!settled){settled=true;clearTimeout(timer);resolve(res)}}
    let child
    try{
      child=spawn(bin,[
        '-hide_banner','-loglevel','error',
        '-f','s16le','-ar',sr,'-ac',ch,'-i','pipe:0',
        '-filter:a','atempo='+tempo.toFixed(2),
        '-f','s16le','-ar',sr,'-ac',ch,'pipe:1'
      ],{stdio:['pipe','pipe','ignore'],windowsHide:true})
    }catch{
      return done({buffer:buf,applied:false})
    }
    const chunks=[]
    let total=0
    const timer=setTimeout(()=>{
      try{child.kill('SIGTERM')}catch{ /* Déjà arrêté. */ }
      done({buffer:buf,applied:false})
    },6000)
    child.stdout.on('data',part=>{
      total+=part.length
      if(total<=32*1024*1024)chunks.push(part)
    })
    child.on('error',()=>done({buffer:buf,applied:false}))
    child.on('close',code=>{
      if(code!==0||!chunks.length)return done({buffer:buf,applied:false})
      const outPcm=Buffer.concat(chunks)
      if(outPcm.length<parsed.channels*2)return done({buffer:buf,applied:false})
      done({buffer:buildWavPcm(parsed,outPcm),applied:true})
    })
    child.stdin.on('error',()=>{})
    child.stdin.end(parsed.pcm)
  })
}

export function parseWavPcm(buf){
  if(!Buffer.isBuffer(buf)||buf.length<44)return null
  if(buf.toString('ascii',0,4)!=='RIFF'||buf.toString('ascii',8,12)!=='WAVE')return null
  let fmt=null,dataOffset=-1,dataSize=0
  for(let off=12;off+8<=buf.length;){
    const id=buf.toString('ascii',off,off+4)
    const size=buf.readUInt32LE(off+4)
    const body=off+8
    if(body+size>buf.length)break
    if(id==='fmt '&&size>=16){
      const audioFormat=buf.readUInt16LE(body)
      const channels=buf.readUInt16LE(body+2)
      const sampleRate=buf.readUInt32LE(body+4)
      const bitsPerSample=buf.readUInt16LE(body+14)
      if(audioFormat===1&&bitsPerSample===16&&channels>=1&&sampleRate>=8000){
        fmt={channels,sampleRate,bitsPerSample}
      }
    }else if(id==='data'){
      dataOffset=body
      dataSize=size
      break
    }
    off=body+size+(size&1)
  }
  if(!fmt||dataOffset<0||dataSize<fmt.channels*2)return null
  return {...fmt,pcm:buf.subarray(dataOffset,dataOffset+dataSize)}
}

function buildWavPcm({channels,sampleRate,bitsPerSample},pcm){
  const header=Buffer.alloc(44)
  header.write('RIFF',0)
  header.writeUInt32LE(36+pcm.length,4)
  header.write('WAVEfmt ',8)
  header.writeUInt32LE(16,16)
  header.writeUInt16LE(1,20)
  header.writeUInt16LE(channels,22)
  header.writeUInt32LE(sampleRate,24)
  header.writeUInt32LE(sampleRate*channels*(bitsPerSample/8),28)
  header.writeUInt16LE(channels*(bitsPerSample/8),32)
  header.writeUInt16LE(bitsPerSample,34)
  header.write('data',36)
  header.writeUInt32LE(pcm.length,40)
  return Buffer.concat([header,pcm])
}

export function trimWavSilence(buf,{threshold=180,leadPadMs=15,trailPadMs=55,fadeMs=4}={}){
  const parsed=parseWavPcm(buf)
  if(!parsed)return buf
  const {channels,sampleRate,pcm}=parsed
  const frameBytes=channels*2
  const totalFrames=Math.floor(pcm.length/frameBytes)
  if(totalFrames<Math.floor(sampleRate*0.08))return buf
  const framePeak=frame=>{
    let peak=0
    const base=frame*frameBytes
    for(let ch=0;ch<channels;ch++){
      const v=Math.abs(pcm.readInt16LE(base+ch*2))
      if(v>peak)peak=v
    }
    return peak
  }
  let first=0
  while(first<totalFrames&&framePeak(first)<threshold)first++
  if(first>=totalFrames)return buf
  let last=totalFrames-1
  while(last>first&&framePeak(last)<threshold)last--
  const leadFrames=Math.round(sampleRate*leadPadMs/1000)
  const trailFrames=Math.round(sampleRate*trailPadMs/1000)
  const start=Math.max(0,first-leadFrames)
  const end=Math.min(totalFrames,last+1+trailFrames)
  if(start===0&&end===totalFrames)return buf
  const outPcm=Buffer.from(pcm.subarray(start*frameBytes,end*frameBytes))
  const outFrames=end-start
  const fadeFrames=Math.min(Math.round(sampleRate*fadeMs/1000),Math.floor(outFrames/4))
  if(fadeFrames>1){
    for(let i=0;i<fadeFrames;i++){
      const gain=i/fadeFrames
      for(let ch=0;ch<channels;ch++){
        const headOff=i*frameBytes+ch*2
        outPcm.writeInt16LE(Math.round(outPcm.readInt16LE(headOff)*gain),headOff)
        const tailOff=(outFrames-1-i)*frameBytes+ch*2
        outPcm.writeInt16LE(Math.round(outPcm.readInt16LE(tailOff)*gain),tailOff)
      }
    }
  }
  return buildWavPcm(parsed,outPcm)
}

export function concatWavs(buffers){
  if(!Array.isArray(buffers)||buffers.length===0)return null
  const parsed=buffers.map(parseWavPcm)
  if(parsed.some(p=>!p))return null
  const first=parsed[0]
  if(parsed.some(p=>p.sampleRate!==first.sampleRate||p.channels!==first.channels||p.bitsPerSample!==first.bitsPerSample))return null
  return buildWavPcm(first,Buffer.concat(parsed.map(p=>p.pcm)))
}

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
