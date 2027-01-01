import {immediateGesture} from './shortcuts.mjs'
import {submissionEnvelope} from './envelope.mjs'
import {guardText} from './secret-text.mjs'
import {pieceLimit,imageLimit,partSize,downloadSize,checkFileCount,checkPieceSize} from './piece-limits.mjs'
import {purgeReadCache} from './read-cache.mjs'
import {createWsTransport} from './ws-client.mjs'
// Une seule interface. L'adresse réseau et les certificats des postes restent
// dans le service. Un changement de poste ouvre une nouvelle vue sans rejouer.
// L’identifiant HTML desktop est également exposé par le navigateur.
const native=typeof window.desktop?.stations==='function'?window.desktop:null
export const browser=!native
if(browser)window.addEventListener('pageshow',event=>{if(event.persisted)window.location.reload()})
export let stations=null
export let current=null
// Un seul ordre des choix pour le clavier, la barre et les zones de travail.
export let viewEpoch=0
export const beginView=()=>++viewEpoch
export function reloadWindow(){
  if(document.body.dataset.codeBusy)throw Error('Enregistrez le fichier avant de changer de poste.')
  beginView()
  const previous=document.body.inert
  document.body.inert=true
  try{location.reload()}catch(error){document.body.inert=previous;throw error}
}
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
const critical=new Set(['agent','newThread','draft','editThread','removeThread','back','changeTarget','link','transform','send','previewProtected','sendProtected','attachIncoming','intervene','decision','fork','missionDialogue','held','silenioForget','silenioRestoreMessage','silenioSaveScope'])
export function rememberTree(data){
  if(!data||typeof data!=='object')return
  if(data.uploadRoomV1===true)uploadRoomStation=current
  else if(data.uploadRoomV1===false)uploadRoomStation=null
  if(Array.isArray(data.agents))for(const a of data.agents)generations.set(a.id,a.generation||0)
}
function remember(name,data){
  if(name==='tree'){
    if(data?.unchanged===true)return data
    if(data?.delta===true){
      const fields=data.patch?.fields
      if(fields&&'uploadRoomV1' in fields)uploadRoomStation=fields.uploadRoomV1===true?current:null
      for(const a of data.patch?.collections?.agents?.upsert||[])generations.set(a.id,a.generation||0)
      return data
    }
    rememberTree(data)
  }
  if(name==='thread'||name==='newThread'){
    if(data?.unchanged===true)return data
    if(data?.delta===true){
      const owner=data.meta?.agent||threads.get(data.id)
      if(owner){
        threads.set(data.id,owner)
        for(const job of data.jobs||[])jobs.set(job.key,owner)
        for(const m of data.appendedMessages||[])messages.set(m.id,owner)
      }
      return data
    }
    if(data?.id&&data.agent)threads.set(data.id,data.agent)
    for(const job of data?.jobs||[])jobs.set(job.key,data.agent)
    for(const m of data?.messages||[])messages.set(m.id,data.agent)
  }
  if(name==='list')for(const row of data.rows)threads.set(row.id,row.agent)
  return data
}
function scoped(name,params){
  if(name==='thread'&&params.waitingOffset===undefined)params={...params,waitingOffset:0}
  if(current?.id&&!localOnly.has(name)&&!['overview','subscription'].includes(name))params={...params,_expectedStation:current.id}
  if(!critical.has(name)||params.generation!=null)return params
  const owner=name==='agent'?params.data?.id:name==='newThread'?params.agent:name==='transform'||name==='silenioRestoreMessage'?messages.get(params.id):
    name==='silenioSaveScope'?(typeof params.scope==='string'&&params.scope.startsWith('agent:')?params.scope.slice(6):typeof params.scope==='string'&&params.scope.startsWith('thread:')?threads.get(params.scope.slice(7)):null):
    name==='decision'&&params.kind==='maintainer'?params.agent:name==='intervene'||name==='decision'?jobs.get(params.key):threads.get(params.thread||params.id)
  return generations.has(owner)?{...params,generation:generations.get(owner)}:params
}
const localOnly=new Set(['stations','browserControl','devices','deviceCode','devicePolicy','deviceRevoke','ready','copy','version','closeReady','listen',
  'pageBounds','page','external','openDocument','revealDocument','savePiece','diffusion'])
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
let confirmStop=()=>false
export const setAsker=(fn,preference=()=>false)=>{ask=fn;confirmStop=preference}
async function original(id,file){
  const initial=current,station=current&&!current.local?current.id:'',parts=[]
  let piece,offset=0,size
  do{
    const row=await call('pieceData',scoped('pieceData',{id,file,offset}),station)
    if(current!==initial)throw Error('Le poste actif a changé. Rouvrez la pièce.')
    const bytes=Uint8Array.fromBase64?Uint8Array.fromBase64(row.data):Uint8Array.from(atob(row.data),c=>c.charCodeAt(0))
    // Les postes précédents renvoient le fichier entier à la première demande.
    if(!piece){piece=row;size=row.size??bytes.length}
    if(!Number.isSafeInteger(size)||size>pieceLimit(piece.name,piece.mime)||size<0||row.name!==piece.name||row.mime!==piece.mime||
      row.digest!==piece.digest||(row.offset??0)!==offset||(row.size??bytes.length)!==size||
      bytes.length!==(row.offset===undefined?size:Math.min(size-offset,downloadSize)))throw Error('Pièce incomplète. Relancez le téléchargement.')
    parts.push(bytes)
    offset+=bytes.length
  }while(offset<size)
  const blob=new Blob(parts,{type:piece.mime||'application/octet-stream'})
  // Une seule vérification sur les octets assemblés, avant affichage ou export.
  if(piece.digest!=null&&await fingerprint(await blob.arrayBuffer())!==piece.digest)
    throw Error('La pièce a été modifiée. Vérifiez le fichier sur le poste d’origine.')
  if(current!==initial)throw Error('Le poste actif a changé. Rouvrez la pièce.')
  return {name:piece.name,blob}
}
// Conserver les miniatures sans garder plusieurs dizaines de grandes images
// en base64. Les liens ne sont valables que dans cette fenêtre.
const previews=new Map()
let previewBytes=0
const pictureKey=(id,file)=>JSON.stringify([current?.id,id,file])
function rememberImage(key,blob){
  if(!/^image\/(png|jpeg|gif|webp)$/.test(blob.type))return null
  if(previews.has(key))return previews.get(key).src
  while(previews.size>=60||previewBytes+blob.size>2*imageLimit){
    const [old,entry]=previews.entries().next().value
    URL.revokeObjectURL(entry.src)
    previewBytes-=entry.size
    previews.delete(old)
  }
  const src=URL.createObjectURL(blob)
  previews.set(key,{size:blob.size,src})
  previewBytes+=blob.size
  return src
}
export function pieceUrl(id,file,{thumb=false,w=384}={}){
  const params=new URLSearchParams({project:id,file,v:2})
  if(current&&!current.local)params.set('station',current.id)
  if(thumb){params.set('thumb','1');params.set('w',String(w))}
  return './piece?'+params.toString()
}
export async function pdfBytes(id,file){
  if(browser){
    try{
      const res=await fetch(pieceUrl(id,file),{credentials:'same-origin',redirect:'error'})
      if(res.ok){
        const buf=await res.arrayBuffer()
        const view=new Uint8Array(buf)
        if(new TextDecoder().decode(view.subarray(0,5))!=='%PDF-')throw Error('PDF non reconnu.')
        return view
      }
    }catch(error){
      if(error?.message==='PDF non reconnu.')throw error
    }
  }
  const {blob}=await original(id,file)
  if(await blob.slice(0,5).text()!=='%PDF-')throw Error('PDF non reconnu.')
  return new Uint8Array(await blob.arrayBuffer())
}
export async function picture(id,file,{directUrl=false,thumb=false,w=384}={}){
  if(browser&&(directUrl||thumb)){
    const key=pictureKey(id,file)
    const cached=previews.get(key)
    if(cached&&!thumb)return cached.src
    return pieceUrl(id,file,{thumb,w})
  }
  const key=pictureKey(id,file)+(thumb?':thumb:'+w:'')
  const cached=previews.get(key)
  if(cached){
    previews.delete(key)
    previews.set(key,cached)
    return cached.src
  }
  if(thumb){
    const initial=current
    const row=await call('piecePreview',scoped('piecePreview',{id,file,maxDim:w}),current?.local?'':current?.id)
    if(current!==initial||!row?.data||row.size>=35*1024)throw Error('Aperçu indisponible.')
    return rememberImage(key,new Blob([Uint8Array.from(atob(row.data),c=>c.charCodeAt(0))],{type:row.mime}))
  }
  const {blob}=await original(id,file)
  return rememberImage(key,blob)
}
async function save({id,file}){
  const piece=await original(id,file)
  const url=URL.createObjectURL(piece.blob)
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
  if(!event.defaultPrevented&&event.target.matches('form[action="./logout"]')){
    loggingOut=true
    void purgeReadCache()
  }
})
function associated(){
  if(!checkingSession)checkingSession=fetch('./session',{credentials:'same-origin',redirect:'error',
    cache:'no-store',signal:AbortSignal.timeout(6000)})
    .then(async response=>response.ok?(await response.json()).associated:undefined)
    .catch(()=>undefined).finally(()=>{checkingSession=null})
  return checkingSession
}
async function post(path,body,headers,reading=false,retry=false,timeoutMs=0){
  const interrupted=(status=0)=>{
    if(reading)throw Object.assign(Error('Impossible de récupérer les données du Bureau. Vérifiez la connexion puis actualisez la vue.'),{code:interruptedRead,status})
    const error=Error('Réponse interrompue. Vérifiez le résultat dans le Bureau avant de répéter cette action.')
    if(!status||[502,503,504].includes(status))error.transportInterrupted=true
    throw error
  }
  const res=await fetch('./'+path,{method:'POST',credentials:'same-origin',redirect:'error',headers:{...headers,Accept:'application/json'},body,cache:'no-store',signal:timeoutMs?AbortSignal.timeout(timeoutMs):undefined})
    .catch(()=>interrupted())
  if(res.status===429){
    limitedUntil=Date.now()+60000
    throw Object.assign(Error('Trop de demandes depuis ce navigateur. La lecture reprendra automatiquement dans une minute. Vérifiez le résultat avant de répéter une action.'),{status:429})
  }
  if(res.status===401){
    const valid=await associated()
    if(valid===true&&retry)return post(path,body,headers,reading,false)
    if(valid!==false)interrupted(res.status)
    void purgeReadCache()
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
  const type=res.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
  const result=type==='application/json'?await res.json().catch(()=>null):null
  if(typeof result?.ok!=='boolean'||retry&&result.ok&&result.value===undefined){
    // Une coupure du portail peut renvoyer du HTML ou tronquer le JSON.
    // Seules les lectures déjà rejouables ont droit à un second essai.
    if(reading&&retry&&!loggingOut&&(res.ok||[502,503,504].includes(res.status)))return post(path,body,headers,true,false)
    interrupted(res.status)
  }
  if(!res.ok||!result.ok)throw Object.assign(Error(result.error||'Demande refusée par le poste.'),{status:res.status})
  return result.value
}
function call(name,params={},station=''){
  if(['draft','appendExcerpt','queueOffline','send'].includes(name))guardText(params.text)
  if(name==='intervene'){guardText(params.args?.text);guardText(params.args?.answer)}
  if(name==='queueOffline')return submitOffline(params,station)
  if((name==='send'||name==='sendProtected')&&params.key&&params.thread)
    return submitOnce(name,params,station)
  return invoke(name,params,station)
}
// Même règle pour le Bureau, le portail et les postes associés. La seule
// requête après une coupure est une lecture sur le poste du clic.
async function submitOnce(name,params,station){
  const {key,thread,target,_expectedStation}=params
  requestsSentHere.set(key,thread)
  if(requestsSentHere.size>200)requestsSentHere.delete(requestsSentHere.keys().next().value)
  const matches=r=>r?.thread===thread&&(!r.payload||r.payload.target===target)&&(
    r.key===key&&r.waiting===undefined||r.waiting===key&&r.key===undefined)
  try{
    const result=await invoke(name,params,station)
    if(matches(result))return result
    if(name==='send'&&result?.pieceChoice&&params.reviewRoute&&result.key===undefined&&result.waiting===undefined)
      return result
    throw Error('Réponse incomplète. Vérifiez le reçu du message avant tout nouvel envoi.')
  }catch(error){
    if([401,403,429].includes(error?.status)||loggingOut)throw error
    if(!globalThis.crypto?.subtle)throw error
    const stamp=await submissionStamp(name,params)
    const saved=await readDeposit({key,submission:{thread,target,stamp},_expectedStation},station).catch(()=>null)
    if(!matches(saved)||saved.verified!==true)throw error
    return saved.waiting?{waiting:key,thread}:{key,thread}
  }
}
// Seule la preuve du dépôt peut être relue. Garder la destination initiale
// même si l'utilisateur ouvre une autre tuile pendant la reconnexion.
async function readDeposit(params,station){
  const start=performance.now(),delays=[200,500,1000,1600,2200,3000]
  for(let attempt=0;;attempt++){
    try{return await invoke('receipt',params,station)}
    catch(error){
      const temporary=lostPeer(error)||error.code===interruptedRead&&(!error.status||[502,503,504].includes(error.status))
      const delay=delays[attempt]
      if(!temporary||[401,403,429].includes(error.status)||!delay||loggingOut||
        globalThis.navigator?.onLine===false||performance.now()-start+delay>10000)throw error
      await new Promise(resolve=>setTimeout(resolve,delay))
      if(loggingOut||globalThis.navigator?.onLine===false||limitedUntil>Date.now())throw error
    }
  }
}
function submissionStamp(name,params){
  return fingerprint(new TextEncoder().encode(submissionEnvelope(name,params)))
}
async function fingerprint(bytes){
  if(!globalThis.crypto?.subtle)throw Error('Ouvrez le Bureau en HTTPS ou dans l’application pour vérifier le contenu.')
  const hash=await crypto.subtle.digest('SHA-256',bytes)
  return Array.from(new Uint8Array(hash),n=>n.toString(16).padStart(2,'0')).join('')
}
async function submitOffline({attempted,...params},station){
  const {key,thread,target,_expectedStation}=params
  const read=async()=>{
    const stamp=await submissionStamp('queueOffline',params)
    const r=await readDeposit({key,submission:{thread,target,stamp,offline:true},_expectedStation},station)
    if(r?.key===key&&r.thread===thread){
      if(r.verified===true&&!r.absent)return {key,thread,accepted:true}
      if(r.absent===true&&!r.verified)return null
    }
    throw Error('Reçu différent ou indisponible. Le message reste sur cet appareil.')
  }
  if(attempted){
    const saved=await read()
    if(saved)return saved
  }
  try{
    if(loggingOut||readOnly)throw Error('Envoi suspendu pendant la déconnexion.')
    const result=await invoke('queueOffline',params,station)
    if(result?.key===key&&result.thread===thread&&
      (result.accepted===true&&!result.requiresReview||result.accepted===false&&
        (result.requiresReview===true||Number.isSafeInteger(result.queueFull)&&result.queueFull>0)))return result
    throw Error('Reçu du message incomplet.')
  }catch(error){
    if([401,403,429].includes(error?.status)||loggingOut||readOnly||!globalThis.crypto?.subtle)throw error
    const saved=await read().catch(()=>null)
    if(saved)return saved
    throw error
  }
}
// Seules ces consultations peuvent être refaites. Une écriture sans réponse
// conserve la procédure de vérification du reçu, sans deuxième envoi.
const peerOffline='Poste injoignable. La liaison avec le poste du fil a été interrompue.'
export const lostPeer=error=>(error?.message??error)===peerOffline
async function invoke(name,params,station){
  try{return await invokeOnce(name,params,station)}
  catch(error){
    if(!lostPeer(error)||!['changes','tree','thread','subagents','agentDiscussions','stations'].includes(name)||loggingOut)throw error
    await new Promise(resolve=>setTimeout(resolve,300))
    if(loggingOut)throw error
    try{return await invokeOnce(name,params,station)}
    catch(second){
      if(lostPeer(second))throw Object.assign(Error(peerOffline),{code:interruptedRead})
      throw second
    }
  }
}
function invokeOnce(name,params,station){
  const retry=['stations','changes','tree','thread'].includes(name)
  const reading=retry||['overview','subagents','agentDiscussions','receipt','list','findMessages','steps','story','preview','previewAsset','readCode','diff','pieceThumb'].includes(name)||
    name==='gitCheckpoints'&&['list','diff'].includes(params?.action||'list')||
    name==='subscription'&&['refresh','details','policy','removable','removePreview'].includes(params.op)
  const timeoutMs=name==='receipt'&&params.submission?2000:['queueOffline','voiceFollow'].includes(name)?8000:0
  if(native)return station?native.remote(name,params,station):native[name](params)
  if(browser&&wsClient?.isConnected()&&!loggingOut&&name!=='uploadPart'&&name!=='upload'){
    return wsClient.request(name,params,station,timeoutMs).catch(error=>{
      if(error?.wsUnavailable||(reading&&error?.wsClosed&&!loggingOut)){
        return post('api',JSON.stringify({name,params,station}),{'Content-Type':'application/json'},reading,retry,timeoutMs)
      }
      if(error?.status===429)limitedUntil=Date.now()+60000
      if(error?.transportInterrupted&&reading){
        throw Object.assign(Error('Impossible de récupérer les données du Bureau. Vérifiez la connexion puis actualisez la vue.'),{code:interruptedRead,status:0})
      }
      throw error
    })
  }
  return post('api',JSON.stringify({name,params,station}),{'Content-Type':'application/json'},reading,retry,timeoutMs)
}
// La destination du coffre ne suit jamais une tuile ni un changement de conversation.
export async function vaultRequest(packet,pick=false){
  if(!stations?.vault)throw Error('Le coffre n’est pas disponible depuis ce poste.')
  if(pick&&(browser||!stations.vault.local))throw Error('Ouvrez le fichier sur le Mac propriétaire.')
  return call(pick?'vaultOpen':'vault',{owner:stations.vault.id,packet})
}
export async function browserAccess(){
  const post=current
  if(!browser||!post||post.local)return {silenio:true,enabled:false}
  try{
    const access=await call('browserAccess',{_expectedStation:post.id},post.id)
    post.control=access?.enabled===true
    return access
  }catch{post.control=false;return null}
}
let bootState=null
let earlyEventHandler=null
const earlyEventBuffer=[]
export function beginWebBootstrap({station='',sinceRevision='',thread='',excludeArchived=false}={}){
  if(!browser||wsClient||typeof WebSocket!=='function')return null
  let resolveBoot
  const promise=new Promise(resolve=>{resolveBoot=resolve})
  const settle=value=>{if(resolveBoot){const fn=resolveBoot;resolveBoot=null;fn(value)}}
  const timer=setTimeout(()=>settle(null),1500)
  const wsUrlFor=(st,zones,boot,sinceSeq=0)=>{
    const u=new URL('./ws',location.href)
    u.protocol=u.protocol==='https:'?'wss:':'ws:'
    if(st)u.searchParams.set('station',st)
    if(zones?.length)u.searchParams.set('zones',zones.join(','))
    if(boot?.bootstrap){
      u.searchParams.set('bootstrap','1')
      if(boot.sinceRevision)u.searchParams.set('sinceRevision',boot.sinceRevision)
      if(boot.thread)u.searchParams.set('thread',boot.thread)
      if(boot.excludeArchived)u.searchParams.set('excludeArchived','1')
    }else if(Number.isSafeInteger(sinceSeq)&&sinceSeq>0){
      u.searchParams.set('sinceSeq',String(sinceSeq))
    }
    return u.href
  }
  bootState={promise,data:null,treeUsed:false,threadUsed:false}
  wsClient=createWsTransport({
    urlFor:wsUrlFor,
    onBoot:msg=>{
      clearTimeout(timer)
      if(bootState)bootState.data=msg
      settle(msg)
    },
    onEvent:data=>{
      if(earlyEventHandler)earlyEventHandler(data)
      else if(earlyEventBuffer.length<32)earlyEventBuffer.push(data)
    },
    onUnauthorized:()=>{
      clearTimeout(timer)
      settle(null)
      handleUnauthorizedWeb()
    },
    onStateChange:live=>{
      if(live){
        sseHealthy=true
        sseLastSeen=Date.now()
      }else{
        clearTimeout(timer)
        settle(null)
      }
      wsStateForward?.(live)
    }
  })
  wsClient.start(station,[],{bootstrap:true,sinceRevision,thread,excludeArchived})
  return promise
}
export function takeBootTree(){
  if(!bootState?.data?.tree||bootState.treeUsed)return null
  const target=current?.id||''
  if(bootState.data.station&&target&&bootState.data.station!==target)return null
  bootState.treeUsed=true
  return remember('tree',bootState.data.tree)
}
export function takeBootThread(id){
  if(!id||!bootState?.data?.thread||bootState.threadUsed)return null
  const th=bootState.data.thread
  if(th.id!==id||current?.id&&th.hostStation&&th.hostStation!==current.id)return null
  bootState.threadUsed=true
  return remember('thread',th)
}
export async function initialize(){
  const booted=bootState?await bootState.promise:null
  stations=booted?.stations||await call('stations')
  if(stations){
    const id=(browser&&destinationOf(location.hash)?.post)||sessionStorage.getItem(key)||(browser?stations.initial:null)
    current=stations.stations.find(r=>id?r.id===id:r.local)
    if(!current)throw Error('Le poste sélectionné n’est plus associé. Sélectionnez un poste pour continuer.')
    if(browser&&!current.local&&stations.tools)void browserAccess()
  }
  document.body.classList.toggle('browser',browser)
  document.body.classList.toggle('remote',remote())
}
function encoded(blob){
  return new Promise((ok,fail)=>{
    const reader=new FileReader()
    reader.onload=()=>ok(reader.result.split(',')[1])
    reader.onerror=()=>fail(Error('Impossible de lire la pièce.'))
    reader.readAsDataURL(blob)
  })
}
let uploadRoomStation
export async function uploadSelection(id,items,existing,progress,initial=current){
  checkFileCount(items,existing)
  let selectionBytes=0
  for(const {blob,name} of items){
    checkPieceSize(name,blob.size,blob.type)
    selectionBytes+=blob.size
  }
  function check(){
    if(initial!==current||readOnly)throw Error('Le poste actif n’est plus disponible. Vérifiez le fil avant de joindre la pièce.')
  }
  check()
  // Le poste qui stocke la sélection peut différer du portail. Cette
  // vérification ne réserve pas de place et ne transmet aucun contenu.
  if(selectionBytes&&initial&&uploadRoomStation===initial){
    const row=await call('uploadPart',scoped('uploadPart',{id,selectionBytes}),initial.local?'':initial.id)
    if(row?.selectionBytes!==selectionBytes)throw Error('Espace disponible non confirmé. Aucune pièce transmise.')
    check()
  }
  const files=[]
  for(const {blob,name} of items){
    files.push(await uploadFile(id,blob,name,progress))
    check()
  }
  return files
}
export async function uploadFile(id,file,name=file.name,progress){
  checkPieceSize(name,file.size,file.type)
  const initial=current,station=current?.local?'':current?.id||''
  function check(){
    if(initial!==current||readOnly)throw Error('Le poste actif n’est plus disponible. Vérifiez le fil avant de joindre la pièce.')
  }
  check()
  if(file.size>partSize){
    if(!crypto.subtle)throw Error('Ouvrez le Bureau en HTTPS ou dans l’application pour vérifier les grandes pièces.')
    const transfer=crypto.randomUUID(),total=file.size
    progress?.(name,0)
    const source=await file.arrayBuffer()
    const digest=await fingerprint(source)
    for(let at=0;at<total;at+=partSize){
      const next=Math.min(total,at+partSize)
      const data=await encoded(new Blob([new Uint8Array(source,at,next-at)]))
      check()
      const block=scoped('uploadPart',{id,name,transfer,total,at,digest})
      let row
      try{row=await call('uploadPart',{...block,data},station)}
      catch(error){
        check()
        if(!error.transportInterrupted||loggingOut||globalThis.navigator?.onLine===false)throw error
        // Une seule consultation du même bloc, jamais une seconde écriture.
        row=await call('uploadPart',{...block,pieceStatus:true},station).catch(()=>null)
        if(!row)throw error
      }
      check()
      if(next===total&&row?.id&&row.size===total&&row.name===name){
        if(row.mime?.startsWith('image/'))rememberImage(pictureKey(id,row.id),new Blob([source],{type:row.mime}))
        return row
      }
      if(next===total||row?.offset!==next)throw Error('Transfert incomplet. Joignez de nouveau cette pièce.')
      progress?.(name,Math.floor(next*100/total))
    }
    throw Error('Aucune pièce reçue.')
  }
  if(browser)return post('upload',file,{'Content-Type':'application/octet-stream',
    'X-Filename':encodeURIComponent(name),'X-Project':id,'X-Station':station,'X-Host':current?.id||''})
  const data=await encoded(file)
  check()
  return call('upload',scoped('upload',{id,name,data}),station)
}
function upload({id,existing=0},progress){
  const initial=current
  return new Promise((resolve,reject)=>{
    const input=document.createElement('input')
    input.type='file'
    input.multiple=true
    input.oncancel=()=>resolve([])
    input.onchange=async()=>{
      try{
        const items=Array.from(input.files,blob=>({blob,name:blob.name}))
        resolve(await uploadSelection(id,items,existing,progress,initial))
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
export function changeStation(id,thread,layout){
  if(!stations?.stations.some(row=>row.id===id))throw Error('Poste indisponible.')
  // L'onglet doit retrouver le poste, le fil et la disposition du même choix.
  const updates=[[key,id]]
  if(!browser)updates.push(['bridget.ouvrir',thread||null])
  if(layout)updates.push(layout)
  const prior=[],url=new URL(location.href)
  const write=(k,v)=>v===null?sessionStorage.removeItem(k):sessionStorage.setItem(k,v)
  let pushed=false
  try{
    for(const [k,v] of updates){
      const old=sessionStorage.getItem(k)
      if(old===v)continue
      write(k,v)
      prior.push([k,old])
    }
    if(browser){
      const next=new URL(url)
      next.hash=''
      history.pushState(null,'',thread?address(thread,id):next.href)
      pushed=true
    }
    reloadWindow()
  }catch{
    if(pushed)history.replaceState(null,'',url.href)
    for(const [k,old] of prior.reverse()){
      try{write(k,old)}catch{throw Error('Le stockage de la fenêtre est bloqué. Vérifiez le poste au prochain démarrage.')}
    }
    throw Error('Changement de poste impossible. Autorisez le stockage de la fenêtre. Votre saisie reste ici.')
  }
}
let readOnly=false
let peerDown=false,sseHealthy=false,sseLastSeen=0,wsClient=null,wsStateForward=null
export function streamLive(){
  if(!browser)return Boolean(current?.local)
  // Un canal ouvert vers le portail ne garantit pas la liaison avec le poste.
  if(peerDown)return false
  if(wsClient?.isConnected())return true
  return sseHealthy&&Date.now()-sseLastSeen<45000
}
export function setReadOnly(value){
  readOnly=Boolean(value)
  document.body.classList.toggle('offline',readOnly)
}
const unavailable=async()=>{throw Error('Poste hors ligne. Aucune action transmise.')}
let stationList='',refreshStream
export function observePosts(posts){
  if(!stations)return
  const selected=[...new Set([...posts,...(!browser&&current?.id?[current.id]:[])])].filter(id=>id&&stations.stations.some(p=>p.id===id)&&
    (browser?id!==current?.id:id!==stations.id)).sort().slice(0,4)
  const next=selected.join(',')
  if(next===stationList)return
  stationList=next
  if(browser){
    if(wsClient?.isConnected()){
      wsClient.setZones(current&&!current.local?current.id:'',selected)
    }else{
      refreshStream?.()
    }
  }else native.displayPosts({posts:selected}).catch(()=>{stationList=''})
}
function handleUnauthorizedWeb(){
  for(const entry of previews.values())URL.revokeObjectURL(entry.src)
  previews.clear()
  previewBytes=0
  if(loggingOut)return
  void associated().then(valid=>{
    if(valid!==false)return
    void purgeReadCache()
    document.body.inert=true
    document.documentElement.style.visibility='hidden'
    location.replace('./deconnecte')
  })
}
function listenWebEvents(onEvent){
  if(typeof onEvent!=='function')return ()=>{}
  let es=null,timer=null,stopped=false,backoff=1200
  const clearSse=()=>{
    clearTimeout(timer)
    timer=null
    if(es){
      es.onopen=es.onmessage=es.onerror=null
      es.close()
      es=null
    }
  }
  const dispatchEvent=data=>{
    if(!data||typeof data!=='object')return
    if(data.type==='peer-stream-down'){
      onEvent(data)
      if(!current?.local&&data.station===current?.id){
        peerDown=true
        const wasHealthy=sseHealthy
        sseHealthy=false
        if(wasHealthy)onEvent({type:'stream-disconnected'})
      }
      return
    }
    if(data.station&&data.station===current?.id)peerDown=false
    if(!data.station||!current?.id||data.station===current.id){
      sseHealthy=true
      sseLastSeen=Date.now()
    }
    onEvent(data)
  }
  const scheduleSseReconnect=()=>{
    if(stopped||loggingOut||wsClient?.isConnected())return
    clearTimeout(timer)
    const waitMs=backoff
    backoff=Math.min(20000,Math.round(backoff*1.8))
    timer=setTimeout(()=>{if(!document.hidden&&!wsClient?.isConnected())connectSse()},waitMs)
  }
  const connectSse=()=>{
    if(stopped||loggingOut||wsClient?.isConnected()||typeof EventSource!=='function')return
    clearSse()
    const params=new URLSearchParams()
    if(current&&!current.local)params.set('station',current.id)
    if(stationList)params.set('zones',stationList)
    const target=params.size?'?'+params.toString():''
    try{es=new EventSource('./events'+target,{withCredentials:true})}
    catch{sseHealthy=false;scheduleSseReconnect();return}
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
      dispatchEvent(data)
    }
    es.onerror=()=>{
      const wasHealthy=sseHealthy
      sseHealthy=false
      clearSse()
      if(wasHealthy&&!wsClient?.isConnected())onEvent({type:'stream-disconnected'})
      scheduleSseReconnect()
    }
  }
  const onWsState=live=>{
    if(live){
      clearSse()
      backoff=1200
      if(!current||current.local){
        sseHealthy=true
        sseLastSeen=Date.now()
      }
    }else if(!stopped&&!loggingOut&&!document.hidden){
      sseHealthy=false
      connectSse()
    }
  }
  wsStateForward=onWsState
  earlyEventHandler=dispatchEvent
  if(wsClient){
    const targetStation=current&&!current.local?current.id:''
    const zonesList=stationList?stationList.split(','):[]
    if(wsClient.isConnected()){
      onWsState(true)
      if(targetStation||zonesList.length)wsClient.setZones(targetStation,zonesList)
    }
    while(earlyEventBuffer.length)dispatchEvent(earlyEventBuffer.shift())
  }else{
    const wsUrlFor=(station,zones,_boot,sinceSeq=0)=>{
      const u=new URL('./ws',location.href)
      u.protocol=u.protocol==='https:'?'wss:':'ws:'
      if(station)u.searchParams.set('station',station)
      if(zones?.length)u.searchParams.set('zones',zones.join(','))
      if(Number.isSafeInteger(sinceSeq)&&sinceSeq>0)u.searchParams.set('sinceSeq',String(sinceSeq))
      return u.href
    }
    wsClient=createWsTransport({
      urlFor:wsUrlFor,
      onEvent:dispatchEvent,
      onUnauthorized:handleUnauthorizedWeb,
      onStateChange:onWsState
    })
    wsClient.start(current&&!current.local?current.id:'',stationList?stationList.split(','):[])
  }
  const onVisible=()=>{
    if(stopped)return
    if(!document.hidden){
      wsClient?.onVisible()
      if(!wsClient?.isConnected()&&!es)connectSse()
    }
  }
  refreshStream=()=>{
    if(wsClient?.isConnected()){
      wsClient.setZones(current&&!current.local?current.id:'',stationList?stationList.split(','):[])
      return
    }
    clearTimeout(timer)
    timer=setTimeout(()=>{if(!stopped&&!document.hidden&&!wsClient?.isConnected())connectSse();else clearSse()},250)
  }
  const online=()=>{
    if(!document.hidden){
      wsClient?.onOnline()
      if(!wsClient?.isConnected()&&!sseHealthy){backoff=1200;connectSse()}
    }
  }
  window.addEventListener('online',online)
  document.addEventListener('visibilitychange',onVisible)
  // Si WebSocket ne s'ouvre pas rapidement (ex. proxy sans Upgrade), SSE prend le relais sans délai perceptible.
  timer=setTimeout(()=>{if(!stopped&&!wsClient?.isConnected()&&!es&&!document.hidden)connectSse()},600)
  return ()=>{
    stopped=true
    refreshStream=null
    wsStateForward=null
    earlyEventHandler=null
    peerDown=false
    sseHealthy=false
    window.removeEventListener('online',online)
    document.removeEventListener('visibilitychange',onVisible)
    clearSse()
    wsClient?.stop()
    wsClient=null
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
    // L'écoute et l'état de la fenêtre restent locaux quand le fil est distant.
    // Une pièce distante, elle, se télécharge depuis le poste du fil.
    if(native&&localOnly.has(name)&&!(name==='savePiece'&&remote()))return native[name]
    if(remote()){
      if(name==='openFiles')return upload
      if(name==='savePiece')return save
      if(forbidden.has(name))return denied
      if(deviceCommands.has(name))return (args={})=>call(name,args)
      return async(args={})=>{
        const station=current,params=scoped(name,args),question=questions(name,args)
        // Le clic explicite suffit pour le bouton du fil. Conserver la preuve
        // d’accord du client et toutes les autres confirmations.
        const direct=!confirmStop()&&name==='intervene'&&args.operation==='cancel'&&args.control
        if(question&&!direct&&!await ask(...question))return null
        if(question&&station?.id!==current?.id)throw Error('Le poste a changé. Aucune commande transmise.')
        return remember(name,await call(name,{...params,...(question||immediateGesture(name,args)?{confirmed:true}:{})},station&&!station.local?station.id:''))
      }
    }
    return async(args={})=>remember(name,await call(name,scoped(name,args),current&&!current.local?current.id:''))
  }
})

// La création reste liée au poste choisi dans la fenêtre, même si le fil actif est ailleurs.
export function projectAt(id,params,create=false){
  if(readOnly)throw Error('Poste indisponible.')
  const action=create?'createProject':'folders'
  // Un Bureau autonome n’a aucun poste associé. Une adresse distante ne doit jamais y aboutir.
  if(native&&!stations&&id==='')return call(action,params)
  const post=stations?.stations.find(p=>p.id===id)
  if(!post)throw Error('Poste indisponible.')
  return call(action,{...params,_expectedStation:post.id},post.local?'':post.id)
}

// Lecture seule. Ne jamais mêler les générations des autres postes à celles du fil actif.
export function peerTree(id){
  const peer=stations?.stations.find(p=>p.id===id)
  if(!peer||peer.id===current?.id||readOnly)throw Error('Poste indisponible.')
  return call('tree',{},peer.local?'':peer.id)
}

// Seule la promotion du fil affiché sur le poste courant peut alimenter
// les références de ses actions. Les aperçus des autres postes restent isolés.
export function adoptThread(row){
  if(current?.id&&row.hostStation!==current.id)throw Error('Le poste du fil a changé.')
  return remember('thread',row)
}
// Lecture des zones inactives. Ne pas alimenter les références d'écriture du poste courant.
export function readOnStation(id,name,params={}){
  if(!['thread','tree','markPicture','publicationInfo','receipt','preview','previewAsset','readCode','diff','codeReceipt','publication'].includes(name)&&
    !(name==='gitCheckpoints'&&['list','diff'].includes(params?.action||'list')))throw Error('Cette zone est en lecture seule.')
  return onStation(id,name,params)
}
// Les références de lecture ne donnent aucun droit implicite d'écriture.
export function documentAction(id,name,params){
  if(readOnly||!['writeCode','appendExcerpt','gitCheckpoints'].includes(name))throw Error('Écriture indisponible. Gardez cette fenêtre ouverte et vérifiez la liaison.')
  return onStation(id,name,params)
}
// Une lecture suivie sur une autre machine reste rattachée à cet appareil.
// Le réglage du suivi appartient à la seule zone active.
export function followOnStation(id,name,params){
  if(name!=='speak'&&(name!=='voiceFollow'||!['poll','claim'].includes(params.action)))throw Error('Demande de lecture inconnue.')
  return onStation(id,name,params)
}
// Les postes de présentation n'acceptent ni conversation ni document.
export function applicationPosts(){
  return stations?[...stations.stations,...(stations.presenters||[])]:[{id:'local',label:'Ce Mac',local:true}]
}
export function browserAction(id,params){
  if(readOnly&&params.action!=='close')throw Error('Poste hors ligne. Rétablissez la liaison avant de naviguer.')
  const peer=applicationPosts().find(p=>p.id===id)
  if(!peer)throw Error('Le poste de navigation n’est plus associé.')
  return call('browser',{...params,_expectedStation:id},peer.local?'':id)
}
function onStation(id,name,params){
  if(!stations&&!id)return call(name,params)
  const peer=stations?.stations.find(p=>p.id===id)
  if(!peer)throw Error('Poste indisponible.')
  return call(name,{...params,_expectedStation:peer.id},peer.local?'':peer.id)
}
