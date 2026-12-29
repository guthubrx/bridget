import {PieceReceipts} from './piece-receipts.mjs'
import {IncomingDirect,directLimit,directSize,copyDirect,readBlocks} from './direct-piece.mjs'
import {constants} from 'node:fs'
import {lstat,mkdir,open,readdir,statfs,unlink,writeFile} from 'node:fs/promises'
import {createHash,randomUUID} from 'node:crypto'
import {basename,dirname,extname,join} from 'node:path'
import {requireThat} from './validation.mjs'
import {partSize,storedLimit,imageLimit,fileCount} from '../renderer/piece-limits.mjs'
import {localHost} from './bridge.mjs'

const sha=bytes=>createHash('sha256').update(bytes).digest('hex')
export const DEFAULT_PIECE_RETENTION_DAYS=30
const DAY_MS=24*3600000
const suffix=name=>/^\.(?:png|jpe?g|gif|webp|heic|avif|pdf|txt|csv|json|md|log|zip|docx|xlsx|pptx|mp[34]|mov|wav)$/i.test(extname(name))?extname(name).toLowerCase():'.bin'
const copyPath=(dir,name,digest,id)=>join(dir,'piece-'+digest+'-'+id+suffix(name))
// Même taille JSON que la copie locale. Seul le préfixe distant reste inconnu.
export function minimumPiecePath(delivery,host,name){
  return copyPath(host===delivery?.host?delivery.dir:'/',name,'0'.repeat(64),'0'.repeat(36))
}
const generated=/^piece-([a-f0-9]{64})-[a-f0-9-]{36}\.[a-z0-9]{1,6}$/
const owned=info=>info.uid===process.getuid()&&!(info.mode&0o077)
const wrongStation='Le poste de l’agent ne peut pas être confirmé.'
const changed='La destination ou la protection de la conversation a changé.'

// Le destinataire ne reçoit jamais le chemin de l'original du fil. Seule
// une copie privée, sans droit d’écriture, est mise à sa disposition.
export class PieceDelivery {
  constructor(dir,uploads,host=localHost){
    this.host=host
    this.dir=dir
    this.uploads=uploads
    this.#receipts=new PieceReceipts(uploads.ttl)
  }
  async availableBytes(folder=this.dir){
    const disk=await statfs(folder).catch(error=>{
      if(error.code!=='ENOENT')throw error
      return statfs(dirname(folder))
    })
    return disk.bavail*disk.bsize
  }
  async checkRoom(required,folder=this.dir){
    requireThat(Number.isSafeInteger(required)&&required>=0&&required<=fileCount*directLimit&&
      await this.availableBytes(folder)>=required,
      'Vérifiez l’espace libre pour toutes les pièces sur le poste qui reçoit les fichiers.')
  }
  async keep(name,bytes){
    const digest=sha(bytes)
    await mkdir(this.dir,{mode:0o700,recursive:true})
    const info=await lstat(this.dir)
    requireThat(info.isDirectory()&&owned(info),'Dossier de remise indisponible sur ce poste.')
    const path=copyPath(this.dir,name,digest,randomUUID())
    await writeFile(path,bytes,{flag:'wx',mode:0o400,flush:true})
    return {path,digest,size:bytes.length}
  }
  #incoming=new IncomingDirect()
  async close(){
    await this.#incoming.close()
    this.#receipts.clear()
  }
  #receipts
  receive(from,q){
    requireThat(q.to===this.host&&typeof from==='string'&&from.length>0,wrongStation)
    if(q.probe===true){
      const features={host:this.host,fileBytes:storedLimit,directBytesV1:directLimit,pieceReceiptsV1:true}
      return q.remainingBytes===undefined?features:this.checkRoom(q.remainingBytes).then(()=>features)
    }
    const {name,total,digest}=q
    return this.#receipts.handle(from,'remise',q,()=>{
      const key=JSON.stringify([from,q.transfer])
      return total>storedLimit?
        this.#incoming.receive(key,q,()=>copyPath(this.dir,name,digest,randomUUID()),this.uploads.ttl,n=>this.checkRoom(n)):
        this.uploads.receive('poste:'+from,'remise',q,(file,bytes)=>this.keep(file,bytes))
    })
  }
  async #sendPart(host,part,permitted,probe){
    try{return await this.send(host,part)}
    catch(error){
      requireThat(permitted(),changed)
      if(probe.pieceReceiptsV1!==true)throw error
      const {transfer,name,total,digest,at}=part
      let receipt
      try{receipt=await this.send(host,{pieceStatus:true,transfer,name,total,digest,at})}
      catch{throw error}
      if(!receipt)throw error
      return receipt
    }
  }
  async deliver(host,name,bytes,permitted,largest=bytes.length,remaining=bytes.length){
    const total=bytes.length
    const blocks=function*(){
      for(let at=0;at<total;at+=partSize)yield bytes.subarray(at,at+partSize)
    }
    return this.#deliver(host,name,total,permitted,largest,remaining,()=>this.keep(name,bytes),blocks,()=>sha(bytes))
  }
  async deliverFile(host,name,{source,size,digest},permitted,largest=size,remaining=size){
    directSize(name,size)
    requireThat(size>storedLimit&&typeof digest==='string'&&/^[a-f0-9]{64}$/.test(digest),'Original non vérifié.')
    const local=()=>copyDirect(source,copyPath(this.dir,name,digest,randomUUID()),size,digest,{mode:0o400,permitted})
    // Vérifier l'original entier avant le premier envoi. Retenir seulement
    // les empreintes des blocs pour détecter aussi un changement en cours.
    const blocks=async function*(){
      const fingerprints=[]
      for await(const bytes of readBlocks(source,size,digest)){
        requireThat(permitted(),changed)
        fingerprints.push(sha(bytes))
      }
      let index=0
      for await(const bytes of readBlocks(source,size,digest)){
        requireThat(sha(bytes)===fingerprints[index++],'La pièce a été modifiée pendant le transfert.')
        yield bytes
      }
    }
    return this.#deliver(host,name,size,permitted,largest,remaining,local,blocks,()=>digest)
  }
  async #deliver(host,name,total,permitted,largest,remaining,local,blocks,hash){
    requireThat(permitted(),changed)
    const remainingBytes=Math.max(remaining,total)
    if(host===this.host){
      await this.checkRoom(remainingBytes)
      requireThat(permitted(),changed)
      const copy=await local()
      requireThat(permitted(),changed)
      return copy
    }
    requireThat(this.send&&host&&total>0,wrongStation)
    // Vérifier l'hôte réel du pair avant de lui transmettre le premier octet.
    const probe=await this.send(host,{probe:true,remainingBytes})
    requireThat(probe?.host===host,wrongStation)
    const required=Math.max(largest,total)
    if(required>storedLimit)requireThat(Number.isSafeInteger(probe.directBytesV1)&&probe.directBytesV1>=required,
      'Mettez à jour le poste de destination pour le transfert direct de ce fichier.')
    else requireThat(required<=imageLimit||Number.isSafeInteger(probe.fileBytes)&&probe.fileBytes>=required,
      'Mettez à jour le poste de destination pour transmettre un fichier de plus de 32 Mio.')
    const transfer=randomUUID(),digest=hash()
    let at=0
    for await(const bytes of blocks()){
      requireThat(permitted(),changed)
      const next=Math.min(total,at+partSize)
      const data=bytes.toString('base64')
      const receipt=await this.#sendPart(host,{transfer,digest,total,at,data,name:'piece'+suffix(name)},permitted,probe)
      requireThat(permitted(),changed)
      if(next<total){
        requireThat(receipt?.offset===next,'Remise de la pièce interrompue.')
        at=next
        continue
      }
      const path=receipt?.path
      requireThat(receipt?.size===total&&receipt.digest===digest&&typeof path==='string'&&path.startsWith('/')&&
        path.length<2048&&!/[\p{Cc}]/u.test(path)&&generated.exec(basename(path))?.[1]===digest&&path.endsWith(suffix(name)),
        'La copie reçue par le poste de l’agent n’a pas pu être vérifiée.')
      return receipt
    }
    throw Error('Pièce vide.')
  }

  // Ne retirer que nos copies intactes et inutilisées. L'original appartient toujours au fil.
  async clean(now=Date.now(),{retentionDays=DEFAULT_PIECE_RETENTION_DAYS,protectedPaths=null}={}){
    if(retentionDays===0||retentionDays===null||retentionDays===false)return
    const days=Number.isFinite(retentionDays)&&retentionDays>0?retentionDays:DEFAULT_PIECE_RETENTION_DAYS
    const root=await lstat(this.dir).catch(()=>null)
    if(!root?.isDirectory()||!owned(root))return
    const limit=now-days*DAY_MS
    for(const name of await readdir(this.dir)){
      const match=generated.exec(name)
      if(!match)continue
      const path=join(this.dir,name)
      if(protectedPaths?.has?.(path)||protectedPaths?.has?.(name))continue
      const file=await open(path,constants.O_RDONLY|constants.O_NONBLOCK|constants.O_NOFOLLOW).catch(()=>null)
      if(!file)continue
      try{
        const info=await file.stat()
        if(!info.isFile()||!owned(info)||info.nlink!==1||(info.mode&0o777)!==0o400||info.mtimeMs>=limit||info.size>directLimit)continue
        const hash=createHash('sha256')
        for await(const part of file.createReadStream({autoClose:false}))hash.update(part)
        const current=await lstat(path)
        if(hash.digest('hex')===match[1]&&current.dev===info.dev&&current.ino===info.ino&&current.ctimeMs===info.ctimeMs)await unlink(path)
      }catch{/* Une copie incertaine reste en place. */}
      finally{await file.close()}
    }
  }
}
