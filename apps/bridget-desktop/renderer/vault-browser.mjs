// La preuve du Mac est vérifiée avant de présenter la saisie du mot de passe.
// La clé du navigateur ne quitte pas IndexedDB sous forme exportable.
import { importBrowserKey,browserProof,verifyBrowser } from './vault-packet.mjs'

function credential(id,value){
  return new Promise((resolve,reject)=>{
    const req=indexedDB.open('bridget-coffre',1)
    req.onupgradeneeded=()=>req.result.createObjectStore('navigateurs')
    req.onerror=req.onblocked=()=>reject(Error('Stockage local indisponible.'))
    req.onsuccess=()=>{
      const db=req.result
      try{
        const tx=db.transaction('navigateurs',value?'readwrite':'readonly')
        const store=tx.objectStore('navigateurs')
        const action=value?store.put(value,id):store.get(id)
        tx.oncomplete=()=>resolve(action.result)
        tx.onabort=()=>reject(Error('Enregistrement impossible.'))
      }catch(e){reject(e)}finally{db.close()}
    }
  })
}
export async function enroll(channel){
  const bytes=crypto.getRandomValues(new Uint8Array(32))
  try{
    const token=btoa(String.fromCharCode(...bytes))
    const key=await importBrowserKey(token)
    const result=await channel.ask({op:'enroll',token})
    // Ne pas faire confiance à un interlocuteur qui annoncerait seul
    // son approbation. La comparaison sur le Mac précède la mémorisation.
    return {result,async save(){
      try{await credential(result.invite,key)}
      catch{throw Error('Stockage indisponible. Révoquez cette association sur le Mac et demandez un accès ponctuel.')}
    }}
  }finally{bytes.fill(0)}
}
export async function authenticate(channel,status){
  if(!status.grant||status.open||status.join)return status
  const key=await credential(status.grant).catch(()=>null)
  if(!key)return {...status,missing:true}
  const mac=await channel.ask({op:'identify'})
  if(!await verifyBrowser(key,'mac',channel.binding,mac))throw Error('Mac non reconnu. Vérifiez le navigateur sur le Mac.')
  const proof=await browserProof(key,'web',channel.binding)
  const result=await channel.ask({op:'authenticate',proof})
  channel.verified=true
  return result
}
