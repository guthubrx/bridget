// Une ouverture, une destination et une génération non réutilisables.
const mismatch='Réponse d’un autre poste ou d’une ancienne fenêtre. Aucune action relancée.'
const ended='Cette page est fermée.'
const valid=v=>typeof v==='string'&&/^[a-f0-9-]{36}$/i.test(v)

export function linkTo(post,send){
  const view=crypto.randomUUID()
  let session,closed=false
  const verify=r=>{
    if(r?.post!==post||r?.view!==view||session&&session!==r?.session)throw Error(mismatch)
    return r
  }
  const closeSession=()=>send(post,{view,session,action:'close'}).catch(()=>{})
  return {
    get post(){return post},
    get closed(){return closed},
    async list(){
      const reply=verify(await send(post,{view,action:'list'}))
      if(!Array.isArray(reply.apps)||reply.apps.length>250)throw Error(mismatch)
      return reply.apps.filter(a=>valid(a?.id)&&typeof a.label==='string'&&Number.isInteger(a.port)&&a.port>0&&a.port<=65535)
    },
    async open(options){
      if(session||closed)throw Error(ended)
      const reply=verify(await send(post,{...options,view,action:'open'}))
      if(!valid(reply.session))throw Error(mismatch)
      session=reply.session
      if(closed){await closeSession();throw Error(ended)}
      return reply
    },
    async call(action,params={}){
      if(!session||closed)throw Error(ended)
      const value=verify(await send(post,{...params,action,view,session}))
      if(closed)throw Error(ended)
      return value
    },
    close(){
      if(closed)return
      closed=true
      if(session)return closeSession()
    }
  }
}

export function relayRequest(message){
  const {action,path,method,type,data,accept,socket,protocols,binary}=message
  // Ne jamais recopier un nom de commande ni une cible fournis par la page.
  if(action==='resource')return {path,method,type,data,accept}
  if(action==='socket')return {socket,path,protocols}
  if(action==='write')return {socket,binary,data}
  if(action==='end')return {socket}
  throw Error('Opération indisponible pour cette page.')
}
