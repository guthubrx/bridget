import {requireThat,uuid} from './validation.mjs'

export class PieceReceipts {
  #receipts=new Map()
  constructor(ttl){this.ttl=ttl}
  clear(){this.#receipts.clear()}
  // Seul le dernier reçu est utile. Une consultation ne prolonge ni
  // le transfert ni la durée de conservation de ce reçu.
  handle(owner,project,q,write){
    requireThat(typeof owner==='string'&&owner&&typeof project==='string'&&project&&uuid(q.transfer),
      'Transfert invalide. Vérifiez le poste et la pièce.')
    const {transfer,name,total,digest,at}=q
    const key=JSON.stringify([owner,project,transfer])
    const saved=this.#receipts.get(key)
    if(q.pieceStatus===true){
      return saved&&saved.at===at&&saved.name===name&&saved.total===total&&saved.digest===digest&&
        saved.expires>Date.now()?saved.receipt:null
    }
    requireThat(!saved||saved.receipt?.offset===at&&saved.digest===digest&&saved.name===name&&saved.total===total,'Cette remise a déjà été traitée.')
    const result=write()
    // Réserver la dernière écriture pendant la copie sur disque. Un échec
    // ou une écriture encore en cours ne vaut jamais confirmation.
    const row={name,total,digest,at,receipt:null,expires:Date.now()+this.ttl}
    this.#receipts.delete(key)
    if(this.#receipts.size>=256)this.#receipts.delete(this.#receipts.keys().next().value)
    this.#receipts.set(key,row)
    return Promise.resolve(result).then(receipt=>{
      row.receipt=receipt
      return receipt
    })
  }
}
