import {wakeConfirmation} from './wake-confirmation.mjs'
import { request } from 'node:http'
import { join,resolve } from 'node:path'
import { lstatSync,readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

export const socketPath=dir=>join(dir,'bureau.sock')
export const configuration=dir=>join(dir,'poste.json')
// Une restauration du profil ne doit pas faire disparaître les cessions ultérieures.
export const retirementDirectory=dir=>resolve(dir)+'.retraits'
export function verifiedRetirements(dir,config){
  const outside=retirementDirectory(dir)
  const st=lstatSync(outside,{throwIfNoEntry:false})
  if(st?.isDirectory()&&st.uid===process.getuid()&&!(st.mode&0o077)&&typeof config.register==='string'){
    const marker=join(outside,'poste')
    if(lstatSync(marker,{throwIfNoEntry:false})?.isFile()&&readFileSync(marker,'utf8')===config.register)return outside
  }
  throw Error('Le registre des transferts manque ou ne correspond pas au profil. Rétablissez le dernier registre du poste avant de continuer.')
}
const lost='Le service du poste ne répond plus. Vérifiez le reçu avant toute nouvelle demande.'
export function sendLocal(dir,q){
  return new Promise((resolve,reject)=>{
    const data=JSON.stringify(q)
    // Connexion neuve : une connexion gardée peut être fermée par le service au moment où on la réutilise.
    const req=request({method:'POST',socketPath:socketPath(dir),path:'/call',agent:false,
      headers:{'content-type':'application/json','content-length':Buffer.byteLength(data)}},res=>{
      const parts=[]
      res.on('data',v=>parts.push(v))
      res.on('error',()=>reject(Error(lost)))
      res.on('end',()=>{
        try{
          const reply=JSON.parse(Buffer.concat(parts).toString())
          if(!reply.ok)reject(Error(reply.error||lost))
          else resolve(reply.value)
        }catch{reject(Error(lost))}
      })
    })
    req.setTimeout(q.name==='archiveImport'||q.name?.endsWith('Transfer')?3600000:180000,()=>req.destroy())
    req.on('error',()=>reject(Error(lost)))
    req.end(data)
  })
}

// Une fenêtre n'a jamais le choix d'un chemin système à transmettre. Les
// chemins et les confirmations viennent uniquement des dialogues natifs.
export function connectWindow({dir,emit,pick,confirm}){
  let closed=false,stream,reconnect,events,zones=''
  const forward=(name,params={},meta)=>sendLocal(dir,{name,params,meta})
  async function call(name,params={}){
    if(name==='displayPosts'){
      const posts=params.posts
      if(!Array.isArray(posts)||posts.length>4||!posts.every(x=>typeof x==='string'&&/^[a-z0-9][a-z0-9-]{0,47}$/.test(x)))throw Error('Liste de postes invalide.')
      const next=posts.join(',')
      if(zones!==next&&!closed){
        zones=next
        clearTimeout(reconnect)
        stream?.destroy()
        listen()
      }
      return true
    }
    const meta={}
    if(name==='vaultOpen'){
      const [file]=await pick('vault')
      if(!file)throw Error('Aucun fichier sélectionné. Votre coffre reste fermé.')
      return forward('vault',params,{vaultFile:file})
    }
    if(name==='project'||name==='openFiles')meta.files=await pick(name==='project'?'directory':'files')
    const question=name==='spawn'?['Lancer cet agent dans Bridget ?',params.data.name+' travaillera en lecture dans le projet choisi.','Lancer']:
      name==='profileWake'?wakeConfirmation(params):
      name==='held'&&params.operation==='interrupt'?['Interrompre cette réponse ?','Le message sélectionné partira après confirmation de l’arrêt.','Interrompre et envoyer',true]:
      name==='intervene'&&params.operation==='cancel'?['Annuler le travail en cours ?','Les messages et les reçus resteront disponibles.','Demander l’arrêt',!!params.control]:
      name==='intervene'&&params.operation==='respond'&&params.args?.decision==='accept'?
        ['Transmettre cette autorisation ?','L’accord est limité à la demande sélectionnée.','Autoriser']:null
    if(question){
      if(!await confirm(...question))return null
      meta.confirmed=true
    }
    return forward(name,params,meta)
  }
  function listen(){
    if(closed)return
    const channel=stream=request({socketPath:socketPath(dir),path:'/events'+(zones?'?zones='+zones:''),agent:false},res=>{
      if(closed||stream!==channel){res.destroy();return}
      // La coupure HTTP est aussi transmise au lecteur de lignes. La
      // fermeture volontaire et la perte du service doivent finir ce flux.
      const lines=events=createInterface({input:res})
      lines.on('error',()=>lines.close())
      res.on('error',()=>lines.close())
      lines.on('line',line=>{
        if(closed||channel!==stream)return
        let event
        try{event=JSON.parse(line)}catch{return}
        emit(event)
      })
    })
    stream.on('error',()=>{})
    stream.on('close',()=>{
      if(closed||channel!==stream)return
      reconnect=setTimeout(listen,1800)
    })
    stream.end()
  }
  listen()
  return {call,
    remote:(name,params,station)=>sendLocal(dir,{name,params,station}),
    hasTerminal:()=>forward('hasTerminal'),
    close(){
      closed=true
      clearTimeout(reconnect)
      events?.close()
      stream?.destroy()
      return forward('windowClosed').catch(()=>{})
    }}
}
