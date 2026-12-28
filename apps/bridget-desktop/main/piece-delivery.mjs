import {constants} from 'node:fs'
import {lstat,mkdir,open,readdir,unlink,writeFile} from 'node:fs/promises'
import {createHash,randomUUID} from 'node:crypto'
import {basename,extname,join} from 'node:path'
import {requireThat} from './validation.mjs'
import {partSize,storedLimit} from '../renderer/piece-limits.mjs'
import {localHost} from './bridge.mjs'

const sha=bytes=>createHash('sha256').update(bytes).digest('hex')
const lifetime=7*24*3600000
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
  // Reçu uniquement sur la liaison authentifiée entre postes habilités.
  receive(from,q){
    requireThat(q.to===this.host,wrongStation)
    if(q.probe===true)return {host:this.host}
    return this.uploads.receive('poste:'+from,'remise',q,(name,bytes)=>this.keep(name,bytes))
  }
  async deliver(host,name,bytes,permitted){
    requireThat(permitted(),changed)
    if(host===this.host){
      const copy=await this.keep(name,bytes)
      requireThat(permitted(),changed)
      return copy
    }
    requireThat(this.send&&host&&bytes.length>0,wrongStation)
    // Vérifier l'hôte réel du pair avant de lui transmettre le premier octet.
    const probe=await this.send(host,{probe:true})
    requireThat(probe?.host===host,wrongStation)
    const transfer=randomUUID(),digest=sha(bytes),total=bytes.length
    for(let at=0;at<total;at+=partSize){
      requireThat(permitted(),changed)
      const next=Math.min(total,at+partSize)
      const data=bytes.toString('base64',at,next)
      const receipt=await this.send(host,{transfer,digest,total,at,data,name:'piece'+suffix(name)})
      requireThat(permitted(),changed)
      if(next<total){
        requireThat(receipt?.offset===next,'Remise de la pièce interrompue.')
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

  // Ne retirer que nos copies intactes. L'original appartient toujours au fil.
  async clean(now=Date.now()){
    const root=await lstat(this.dir).catch(()=>null)
    if(!root?.isDirectory()||!owned(root))return
    const limit=now-lifetime
    for(const name of await readdir(this.dir)){
      const match=generated.exec(name)
      if(!match)continue
      const path=join(this.dir,name)
      const file=await open(path,constants.O_RDONLY|constants.O_NONBLOCK|constants.O_NOFOLLOW).catch(()=>null)
      if(!file)continue
      try{
        const info=await file.stat()
        if(!info.isFile()||!owned(info)||info.nlink!==1||(info.mode&0o777)!==0o400||info.mtimeMs>=limit||info.size>storedLimit)continue
        const hash=createHash('sha256')
        for await(const part of file.createReadStream({autoClose:false}))hash.update(part)
        const current=await lstat(path)
        if(hash.digest('hex')===match[1]&&current.dev===info.dev&&current.ino===info.ino&&current.ctimeMs===info.ctimeMs)await unlink(path)
      }catch{/* Une copie incertaine reste en place. */}
      finally{await file.close()}
    }
  }
}
