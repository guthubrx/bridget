// Une seule lecture pour les onglets du même Bureau dans ce navigateur.
// Réserver avant de réclamer un rapport. Une réponse écartée reste disponible.
const seats=new WeakMap()
export const hasSpeaker=owner=>!!seats.get(owner)?.held
export function freeSpeaker(owner){
  const current=seats.get(owner)
  if(current){
    seats.delete(owner)
    current.release?.()
  }
}
export const canFollow=()=>typeof navigator.locks?.request==='function'
export function takeSpeaker(owner,automatic=false){
  const known=seats.get(owner)
  if(known)return known.ready
  const seat={}
  seats.set(owner,seat)
  if(!canFollow()){
    if(automatic){seats.delete(owner);return Promise.resolve(false)}
    seat.held=true
    return seat.ready=Promise.resolve(true)
  }
  seat.ready=new Promise((resolve,reject)=>{
    navigator.locks.request('bridget.lecture',{ifAvailable:true},lock=>{
      if(!lock||seats.get(owner)!==seat){
        if(seats.get(owner)===seat)seats.delete(owner)
        resolve(false)
        return
      }
      seat.held=true
      resolve(true)
      return new Promise(done=>{seat.release=done})
    }).catch(error=>{
      if(seats.get(owner)===seat)seats.delete(owner)
      reject(error)
    })
  })
  return seat.ready
}
