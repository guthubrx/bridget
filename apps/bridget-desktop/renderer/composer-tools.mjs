// Une mission est rattachée par le reçu du poste. Une adresse seule ne suffit pas.
export const childrenOf=(f,jobs)=>!f||f.archived?[]:jobs.filter(j=>
  j.kind==='delegate'&&j.thread===f.id&&j.project===f.project&&j.owner===f.agent&&j.child&&
  !['finished','failed','refused','cancelled'].includes(j.phase))
export const waitingChildren=(f,jobs,questions)=>childrenOf(f,jobs)
  .filter(j=>j.phase==='decision'||questions.get(j.key)===j.child)

let provider
// Point d'extension pour un module de confiance chargé par le Bureau.
// Le module ne reçoit ni profil, ni micro du Bureau, ni contenu du fil.
export function registerDictation(request){
  if(typeof request!=='function'||provider)throw Error('Module de dictée indisponible.')
  provider=request
  document.dispatchEvent(new Event('dictation-change'))
  return ()=>{
    if(provider===request){
      provider=null
      document.dispatchEvent(new Event('dictation-change'))
    }
  }
}
export const dictationModule=()=>provider
export function dictation({request,accept,valid,changed=()=>{}}){
  let active
  function stop(){
    const old=active
    active=null
    if(old){old.abort();changed(false)}
  }
  async function toggle(){
    if(active)return stop()
    const turn=active=new AbortController()
    changed(true)
    try{
      const text=await request({signal:turn.signal,lang:'fr-FR'})
      if(active!==turn||!valid())return
      if(typeof text!=='string')throw Error('Réponse de dictée invalide.')
      if(text.trim())accept(text.trim())
    }catch{
      if(active===turn)throw Error('Impossible d’ajouter la dictée. Votre brouillon est conservé.')
    }finally{
      if(active===turn){active=null;changed(false)}
    }
  }
  return {toggle,stop}
}
