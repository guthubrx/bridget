// Une seule interface. L'adresse réseau et les certificats des postes restent
// dans le service. Un changement de poste ouvre une nouvelle vue sans rejouer.
// L’identifiant HTML desktop est également exposé par le navigateur.
const native=typeof window.desktop?.stations==='function'?window.desktop:null
export const browser=!native
if(browser)window.addEventListener('pageshow',event=>{if(event.persisted)window.location.reload()})
export let stations=null
export let current=null
export const remote=()=>browser||!!current&&!current.local
import {address,destinationOf} from './passage.mjs'
const key='bridget.poste'
const generations=new Map(),threads=new Map(),jobs=new Map(),messages=new Map()
const requestsSentHere=new Map()
export function takeSentRequest(thread,request){
  return Boolean(request)&&requestsSentHere.get(request)===thread&&requestsSentHere.delete(request)
}
// Demandes parties de cette fenêtre dont la réponse n'est pas encore arrivée.
export const sentRequests=thread=>[...requestsSentHere].filter(([,to])=>to===thread).map(([key])=>key)
const critical=new Set(['agent','newThread','draft','editThread','back','changeTarget','link','transform','send','attachIncoming','intervene','decision','fork','held','silenioForget','silenioRestoreMessage','silenioSaveScope'])
function remember(name,data){
  if(name==='tree')for(const a of data.agents)generations.set(a.id,a.generation||0)
  if(name==='thread'||name==='newThread'){
    threads.set(data.id,data.agent)
    for(const job of data.jobs||[])jobs.set(job.key,data.agent)
    for(const m of data.messages||[])messages.set(m.id,data.agent)
  }
  if(name==='list')for(const row of data.rows)threads.set(row.id,row.agent)
  return data
}
function scoped(name,params){
  if(!critical.has(name)||params.generation!=null)return params
  const owner=name==='agent'?params.data?.id:name==='newThread'?params.agent:name==='transform'||name==='silenioRestoreMessage'?messages.get(params.id):
    name==='silenioSaveScope'?(typeof params.scope==='string'&&params.scope.startsWith('agent:')?params.scope.slice(6):typeof params.scope==='string'&&params.scope.startsWith('thread:')?threads.get(params.scope.slice(7)):null):
    name==='intervene'||name==='decision'?jobs.get(params.key):threads.get(params.thread||params.id)
  return generations.has(owner)?{...params,generation:generations.get(owner)}:params
}
const localOnly=new Set(['stations','devices','deviceCode','devicePolicy','deviceRevoke','ready','copy','version','closeReady','listen',
  'pageBounds','page','external','savePiece'])
// Le terminal s'ouvre seulement dans l'application du poste.
const forbidden=new Set(['input','terminal'])
// Le portail qui a ouvert la page gère les appareils de tous les postes.
const deviceCommands=new Set(['devices','deviceCode','devicePolicy','deviceRevoke'])
// Questions posées par le système dans la fenêtre du Mac, posées ici par la page.
const questions=(name,p)=>name==='spawn'?['Lancer cet agent dans Bridget ?',(p.data?.name||'Cet agent')+' travaillera en lecture dans le projet choisi.','Lancer']:
  name==='intervene'&&p.operation==='cancel'?['Annuler le travail en cours ?','Les messages et les reçus resteront disponibles.','Demander l’arrêt']:
  name==='intervene'&&p.operation==='switch'?['Changer de compte ?','Ce travail s’arrête et la même demande repart sur un autre compte, avec un résumé.','Changer de compte']:
  name==='intervene'&&p.operation==='respond'&&p.args?.decision==='accept'?['Transmettre cette autorisation ?','L’accord est limité à la demande sélectionnée.','Autoriser']:null
let ask=async()=>false
export const setAsker=fn=>{ask=fn}
async function save({id,file}){
  const piece=await call('pieceData',{id,file},current&&!current.local?current.id:'')
  const url=URL.createObjectURL(new Blob([Uint8Array.from(atob(piece.data),c=>c.charCodeAt(0))],{type:piece.mime||'application/octet-stream'}))
  const link=document.createElement('a')
  link.href=url;link.download=piece.name
  document.body.append(link);link.click();link.remove()
  setTimeout(()=>URL.revokeObjectURL(url),60000)
  return true
}
const safeURL=address=>{
  const u=new URL(address)
  if(!['https:','http:'].includes(u.protocol)||u.username||u.password)throw Error('Adresse web non autorisée.')
  return u.href
}
const denied=()=>{throw Error('Cette action se fait dans l’application Bridget Desktop de ce poste.')}
export let limitedUntil=0
export const interruptedRead='desktop_read_unavailable'
let checkingSession
let loggingOut=false
if(browser)window.addEventListener('submit',event=>{
  if(!event.defaultPrevented&&event.target.matches('form[action="./logout"]'))loggingOut=true
})
function associated(){
  if(!checkingSession)checkingSession=fetch('./session',{credentials:'same-origin',redirect:'error',
    cache:'no-store',signal:AbortSignal.timeout(6000)})
    .then(async response=>response.ok?(await response.json()).associated:undefined)
    .catch(()=>undefined).finally(()=>{checkingSession=null})
  return checkingSession
}
async function post(path,body,headers,reading=false,retry=false,limitedWrite=false){
  const interrupted=()=>{
    if(reading)throw Object.assign(Error('Impossible de récupérer les données du Bureau. Vérifiez la connexion puis actualisez la vue.'),{code:interruptedRead})
    throw Error('Réponse interrompue. Vérifiez le résultat dans le Bureau avant de répéter cette action.')
  }
  const res=await fetch('./'+path,{method:'POST',credentials:'same-origin',redirect:'error',headers:{...headers,Accept:'application/json'},body,cache:'no-store',signal:limitedWrite?AbortSignal.timeout(8000):undefined})
    .catch(interrupted)
  if(res.status===429){
    limitedUntil=Date.now()+60000
    throw Object.assign(Error('Trop de demandes depuis ce navigateur. La lecture reprendra automatiquement dans une minute. Vérifiez le résultat avant de répéter une action.'),{status:429})
  }
  if(res.status===401){
    const valid=await associated()
    if(valid===true&&retry)return post(path,body,headers,reading,false)
    if(valid!==false)interrupted()
    // Une navigation ferme aussi les lectures, délais et composants de la session.
    // Ne pas retirer les nœuds pendant que ses autres réponses sont encore en vol.
    document.body.inert=true
    document.documentElement.style.visibility='hidden'
    // Le formulaire de déconnexion redirige déjà vers l’association. Une
    // lecture tardive ne doit pas annuler cette navigation ni son effacement du cookie.
    if(loggingOut)setTimeout(()=>location.replace('./'),3000)
    else location.replace('./deconnecte')
    throw Error('Cet appareil n’est plus autorisé.')
  }
  if(!res.headers.get('content-type')?.startsWith('application/json'))throw Error('Réponse incomplète du poste. Vérifiez le reçu avant de poursuivre.')
  const result=await res.json().catch(interrupted)
  if(!res.ok||!result.ok)throw Error(result.error||'Demande refusée par le poste.')
  return result.value
}
function call(name,params={},station=''){
  // La clé de l’envoi reste dans la fenêtre émettrice, même si le reçu tarde.
  if(name==='send'&&params.key&&params.thread){
    requestsSentHere.set(params.key,params.thread)
    if(requestsSentHere.size>200)requestsSentHere.delete(requestsSentHere.keys().next().value)
  }
  const retry=['stations','changes','tree','thread'].includes(name)
  return native?(station?native.remote(name,params,station):native[name](params)):
    post('api',JSON.stringify({name,params,station}),{'Content-Type':'application/json'},
      retry||name==='overview'||name==='subscription'&&['refresh','details','policy','removable','removePreview'].includes(params.op),
      retry,['queueOffline','voiceFollow'].includes(name))
}
export async function initialize(){
  stations=await call('stations')
  if(stations){
    const id=(browser&&destinationOf(location.hash)?.post)||sessionStorage.getItem(key)||(browser?stations.initial:null)
    current=stations.stations.find(r=>id?r.id===id:r.local)
    if(!current)throw Error('Le poste sélectionné n’est plus associé. Sélectionnez un poste pour continuer.')
  }
  document.body.classList.toggle('browser',browser)
  document.body.classList.toggle('remote',remote())
}
function upload({id}){
  return new Promise((resolve,reject)=>{
    const input=document.createElement('input')
    input.type='file'
    input.multiple=true
    input.oncancel=()=>resolve([])
    input.onchange=async()=>{
      try{
        const list=Array.from(input.files)
        if(list.length>12||list.some(f=>f.size>12*1024*1024))throw Error('Choisissez au plus douze pièces de 12 Mio chacune.')
        const files=[]
        const station=current?.local?'':current?.id||''
        for(const file of list){
          if(browser)files.push(await post('upload',file,{'Content-Type':'application/octet-stream',
            'X-Filename':encodeURIComponent(file.name),'X-Project':id,'X-Station':station}))
          else{
            const data=await new Promise((ok,fail)=>{
              const reader=new FileReader()
              reader.onload=()=>ok(reader.result.split(',')[1])
              reader.onerror=()=>fail(Error('Impossible de lire la pièce.'))
              reader.readAsDataURL(file)
            })
            files.push(await call('upload',{id,name:file.name,data},station))
          }
        }
        resolve(files)
      }catch(error){reject(error)}
    }
    input.click()
  })
}
export function firstThread(){
  const target=sessionStorage.getItem('bridget.ouvrir')
  sessionStorage.removeItem('bridget.ouvrir')
  return target
}
export function changeStation(id,thread){
  if(!stations?.stations.some(row=>row.id===id))throw Error('Poste indisponible.')
  sessionStorage.setItem(key,id)
  if(browser){
    const url=new URL(location.href)
    url.hash=''
    history.pushState(null,'',thread?address(thread,id):url.href)
    location.reload()
    return
  }
  if(thread)sessionStorage.setItem('bridget.ouvrir',thread)
  location.reload()
}
let readOnly=false
let sseHealthy=false,sseLastSeen=0
export function streamLive(){
  if(!browser)return Boolean(current?.local)
  return sseHealthy&&Date.now()-sseLastSeen<45000
}
export function setReadOnly(value){
  readOnly=Boolean(value)
  document.body.classList.toggle('offline',readOnly)
}
const unavailable=async()=>{throw Error('Poste hors ligne. Aucune action transmise.')}
function listenWebEvents(onEvent){
  if(typeof EventSource!=='function'||typeof onEvent!=='function')return ()=>{}
  let es=null,timer=null,stopped=false,backoff=1200
  const clear=()=>{
    clearTimeout(timer)
    timer=null
    if(es){
      es.onopen=es.onmessage=es.onerror=null
      es.close()
      es=null
    }
  }
  const scheduleReconnect=()=>{
    if(stopped||loggingOut)return
    clearTimeout(timer)
    const waitMs=backoff
    backoff=Math.min(20000,Math.round(backoff*1.8))
    timer=setTimeout(()=>{if(!document.hidden)connect()},waitMs)
  }
  const connect=()=>{
    if(stopped||loggingOut)return
    clear()
    const target=current&&!current.local?'?station='+encodeURIComponent(current.id):''
    try{es=new EventSource('./events'+target,{withCredentials:true})}
    catch{sseHealthy=false;scheduleReconnect();return}
    es.onopen=()=>{
      backoff=1200
      if(!current||current.local){
        sseHealthy=true
        sseLastSeen=Date.now()
      }
    }
    es.onmessage=ev=>{
      let data
      try{data=JSON.parse(ev.data)}catch{return}
      if(data?.type==='peer-stream-down'){
        if(!current?.local&&data.station===current?.id){
          const wasHealthy=sseHealthy
          sseHealthy=false
          if(wasHealthy)onEvent({type:'stream-disconnected'})
        }
        return
      }
      if(!data?.station||!current?.id||data.station===current.id){
        sseHealthy=true
        sseLastSeen=Date.now()
      }
      onEvent(data)
    }
    es.onerror=()=>{
      const wasHealthy=sseHealthy
      sseHealthy=false
      clear()
      if(wasHealthy)onEvent({type:'stream-disconnected'})
      scheduleReconnect()
    }
  }
  const onVisible=()=>{
    if(!stopped&&!document.hidden&&!es)connect()
  }
  document.addEventListener('visibilitychange',onVisible)
  connect()
  return ()=>{
    stopped=true
    sseHealthy=false
    document.removeEventListener('visibilitychange',onVisible)
    clear()
  }
}
const web={
  copy:({text})=>navigator.clipboard.writeText(text),version:async()=>stations?.version,
  external:async({url})=>window.open(safeURL(url),'_blank','noopener,noreferrer'),
  ready:async()=>{},listen:listenWebEvents,pageBounds:async()=>{},
  page:async({url})=>{if(url)await web.external({url})}
}
export const client=new Proxy({},{
  get(_t,name){
    if(typeof name!=='string'||name==='then')return undefined
    if(browser&&Object.hasOwn(web,name))return web[name]
    if(readOnly&&!localOnly.has(name)&&!['tree','thread','changes','overview'].includes(name)){
      return ['seen','view'].includes(name)?async()=>{}:unavailable
    }
    if(remote()){
      if(name==='openFiles')return upload
      if(name==='savePiece')return save
      if(forbidden.has(name))return denied
      if(deviceCommands.has(name))return (args={})=>call(name,args)
      return async(args={})=>{
        const question=questions(name,args)
        if(question&&!await ask(...question))return null
        return remember(name,await call(name,{...scoped(name,args),...(question?{confirmed:true}:{})},current&&!current.local?current.id:''))
      }
    }
    if(localOnly.has(name))return native?.[name]
    return async(args={})=>remember(name,await call(name,scoped(name,args),current&&!current.local?current.id:''))
  }
})

// Lecture seule. Ne jamais mêler les générations des autres postes à celles du fil actif.
export function peerTree(id){
  const peer=stations?.stations.find(p=>p.id===id)
  if(!peer||peer.id===current?.id||readOnly)throw Error('Poste indisponible.')
  return call('tree',{},peer.local?'':peer.id)
}
