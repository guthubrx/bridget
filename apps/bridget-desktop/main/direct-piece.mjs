import {constants} from 'node:fs'
import {open,mkdir,lstat,link,unlink} from 'node:fs/promises'
import {createHash,randomUUID} from 'node:crypto'
import {join,dirname,basename} from 'node:path'
import {requireThat,uuid} from './validation.mjs'
import {checkFilename,isImage} from './piece-uploads.mjs'
import {partSize,storedLimit,imageLimit,pieceLimit} from '../renderer/piece-limits.mjs'

export const directLimit=2*1024**3
const changed='La pièce est incomplète ou a été modifiée. Joignez de nouveau le fichier.'
const invalid='Transfert direct interrompu. Vérifiez le fichier et le poste destinataire.'
const privateDir='Le dossier de remise doit être privé.'
export function directSize(name,size){
  checkFilename(name)
  requireThat(Number.isSafeInteger(size)&&size>=0&&size<=directLimit,'Ce fichier dépasse 2 Gio en transfert direct.')
  if(pieceLimit(name)===imageLimit)requireThat(size<=imageLimit,'Cette image dépasse 32 Mio.')
}

// Le même descripteur reste ouvert pendant la lecture. La dernière portion
// ne part qu'après contrôle du fichier entier et de son identité.
export async function* readBlocks(path,size,expected){
  const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
  try{
    const before=await file.stat({bigint:true})
    requireThat(before.isFile()&&before.size===BigInt(size),changed)
    const hash=createHash('sha256')
    for(let at=0;at<size;at+=partSize){
      const bytes=Buffer.alloc(Math.min(partSize,size-at))
      let pos=0
      while(pos<bytes.length){
        const {bytesRead}=await file.read(bytes,pos,bytes.length-pos,at+pos)
        requireThat(bytesRead>0,changed)
        pos+=bytesRead
      }
      if(!at&&size>imageLimit)requireThat(!isImage(bytes),'Cette image dépasse 32 Mio.')
      hash.update(bytes)
      if(at+bytes.length===size){
        const after=await file.stat({bigint:true})
        const current=await lstat(path,{bigint:true})
        requireThat(current.dev===before.dev&&current.ino===before.ino&&before.ctimeNs===after.ctimeNs&&
          before.size===after.size&&(!expected||hash.digest('hex')===expected),changed)
      }
      yield bytes
    }
  }finally{await file.close()}
}

// Le nom définitif n'existe qu'après contrôle du contenu. Une destination
// préexistante ne peut pas être remplacée par une copie ou un nouvel essai.
async function staging(path,privateFolder){
  const dir=dirname(path)
  if(privateFolder){
    await mkdir(dir,{recursive:true,mode:0o700})
    const info=await lstat(dir)
    requireThat(info.isDirectory()&&info.uid===process.getuid()&&!(info.mode&0o077),privateDir)
  }
  const temp=join(dir,'.transfert-'+randomUUID())
  const file=await open(temp,'wx',0o600)
  const hash=createHash('sha256')
  return {
    async write(bytes){await file.writeFile(bytes);hash.update(bytes)},
    async publish(size,expected,mode){
      const digest=hash.digest('hex')
      requireThat((await file.stat()).size===size&&(!expected||digest===expected),changed)
      await file.chmod(mode)
      await file.sync()
      const current=await lstat(temp)
      const info=await file.stat()
      requireThat(current.isFile()&&current.nlink===1&&current.ino===info.ino&&current.dev===info.dev,changed)
      await link(temp,path)
      return {path,digest,size}
    },
    async discard(){
      try{
        const info=await file.stat()
        const current=await lstat(temp)
        if(current.dev===info.dev&&current.ino===info.ino)await unlink(temp)
      }finally{await file.close()}
    }
  }
}

export async function copyDirect(source,path,size,digest,{mode=0o600,external=false,permitted=()=>true}={}){
  directSize(basename(source),size)
  const draft=await staging(path,!external)
  try{
    for await(const bytes of readBlocks(source,size,digest)){
      requireThat(permitted(),invalid)
      await draft.write(bytes)
    }
    requireThat(permitted(),invalid)
    return await draft.publish(size,digest,mode)
  }finally{await draft.discard()}
}

export class IncomingDirect {
  #pending=new Map()
  #closed=false
  async #discard(key,row){
    if(this.#pending.get(key)!==row)return
    this.#pending.delete(key)
    clearTimeout(row.timer)
    await row.draft?.discard()
  }
  async close(){
    this.#closed=true
    await Promise.all([...this.#pending].map(([key,row])=>row.busy?row.done:this.#discard(key,row)))
  }
  async receive(key,{transfer,name,total,digest,at,data},target,ttl,checkRoom){
    directSize(name,total)
    requireThat(!this.#closed&&uuid(transfer)&&total>storedLimit&&Number.isSafeInteger(at)&&at>=0&&at<total&&
      typeof digest==='string'&&/^[a-f0-9]{64}$/.test(digest),invalid)
    const pending=this.#pending.get(key)
    requireThat(pending?!pending.busy&&pending.at===at&&pending.total===total&&pending.digest===digest&&pending.name===name:
      !at&&this.#pending.size<4,invalid)
    const len=Math.min(total-at,partSize)
    requireThat(typeof data==='string'&&data.length===4*Math.ceil(len/3),invalid)
    const bytes=Buffer.from(data,'base64')
    requireThat(bytes.length===len&&bytes.toString('base64')===data,invalid)
    if(!at)requireThat(!isImage(bytes),'Cette image dépasse 32 Mio.')
    const row=pending||{name,total,digest,at}
    clearTimeout(row.timer)
    row.busy=true
    this.#pending.set(key,row)
    const end=Promise.withResolvers()
    row.done=end.promise
    try{
      if(!pending){
        await checkRoom(total)
        row.draft=await staging(target(),true)
      }
      await row.draft.write(bytes)
      requireThat(!this.#closed,invalid)
      row.at+=len
      if(row.at===total)return await row.draft.publish(total,digest,0o400)
      row.timer=setTimeout(()=>this.#discard(key,row).catch(()=>{}),ttl).unref()
      row.busy=false
      return {offset:row.at}
    }finally{
      try{if(row.busy)await this.#discard(key,row)}finally{end.resolve()}
    }
  }
}
