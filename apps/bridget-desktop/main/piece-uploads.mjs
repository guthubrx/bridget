import {createHash} from 'node:crypto'
import {basename} from 'node:path'
import {requireThat,uuid} from './validation.mjs'
import {imageLimit,checkPieceSize,partSize} from '../renderer/piece-limits.mjs'

export const isImage=b=>b.length>12&&(b.readUInt32BE(0)===0x89504e47||b.readUIntBE(0,3)===0xffd8ff||
  b.toString('latin1',0,4)==='GIF8'||b.toString('latin1',0,4)==='RIFF'&&b.toString('latin1',8,12)==='WEBP')

export function checkContent(name,total,header,mime){
  checkPieceSize(name,total,mime)
  if(total>imageLimit&&isImage(header))throw Error('Cette image dépasse 32 Mio.')
}

export function checkFilename(name){
  requireThat(typeof name==='string'&&name.length>0&&name.length<=512&&basename(name)===name&&name!=='.'&&name!=='..'&&!/[\p{Cc}\\]/u.test(name),'Nom de pièce invalide.')
}

// Les fragments proviennent du même appareil authentifié et du même projet.
// Rien dans l'historique, sur disque ou dans le brouillon avant le dernier contrôle.
export class PieceUploads {
  #pending=new Map()
  constructor(ttl=90000){this.ttl=ttl}
  #forget(key){
    clearTimeout(this.#pending.get(key)?.timer)
    this.#pending.delete(key)
  }
  close(){for(const key of this.#pending.keys())this.#forget(key)}
  receive(owner,project,{transfer,name,total,at,digest,data},complete){
    checkFilename(name)
    checkPieceSize(name,total)
    requireThat(owner&&project&&uuid(transfer)&&Number.isSafeInteger(total)&&total>0&&
      Number.isSafeInteger(at)&&at>=0&&at<total&&typeof digest==='string'&&/^[a-f0-9]{64}$/.test(digest),
      'Transfert invalide. Vérifiez la pièce et sa taille.')
    const key=JSON.stringify([owner,project,transfer])
    const pending=this.#pending.get(key)
    requireThat(pending?pending.next===at&&pending.name===name&&pending.total===total&&pending.digest===digest:at===0,
      'Transfert interrompu ou pièce modifiée. Joignez de nouveau le fichier.')
    const length=Math.min(total-at,partSize)
    requireThat(typeof data==='string'&&data.length===4*Math.ceil(length/3),'Morceau de pièce incomplet.')
    const bytes=Buffer.from(data,'base64')
    requireThat(bytes.length===length&&bytes.toString('base64')===data,'Morceau de pièce invalide.')
    requireThat(pending||this.#pending.size<4,'Quatre transferts sont déjà en cours. Attendez la fin d’un transfert.')
    if(at===0)checkContent(name,total,bytes)
    const item=pending||{name,total,digest,parts:[],hash:createHash('sha256')}
    item.parts.push(bytes)
    item.hash.update(bytes)
    item.next=at+length
    if(item.next===total){
      this.#forget(key)
      requireThat(item.hash.digest('hex')===digest,'La pièce reçue diffère de l’original. Joignez de nouveau le fichier.')
      return complete(name,Buffer.concat(item.parts,total))
    }
    clearTimeout(item.timer)
    item.timer=setTimeout(()=>this.#forget(key),this.ttl).unref()
    this.#pending.set(key,item)
    return {offset:item.next}
  }
}
