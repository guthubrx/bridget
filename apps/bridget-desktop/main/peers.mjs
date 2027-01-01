// Connexions directes. Les adresses, certificats et ports proviennent exclusivement
// du profil privé. La fenêtre et la page ne manipulent que les identifiants.
import { Agent, createServer, request } from 'node:https'
import { checkServerIdentity } from 'node:tls'
import { X509Certificate } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { isIPv4 } from 'node:net'
import { once } from 'node:events'
import { setTimeout as wait } from 'node:timers/promises'
import { createInterface } from 'node:readline'
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { requireThat } from './validation.mjs'
import { bytes, readRequest, json, replyFailure, whileListening } from './network.mjs'

export const stationId=id=>id!=='cle'&&typeof id==='string'&&/^[a-z0-9][a-z0-9-]{0,47}$/.test(id)
export const PEER_SAFE_EVENTS=new Set(['terminal-change','service-ready','peer-stream-down','changed','remote-change','incoming','job','chunk','text','confirmed','issue'])
const dns=id=>id+'.bridget.invalid'
const personal=path=>{
  const st=lstatSync(path)
  requireThat(st.uid===process.getuid()&&st.isFile()&&!(st.mode&0o077),'Fichier de poste à protéger avant connexion.')
  return readFileSync(path)
}
export function provision(dir,id){
  requireThat(stationId(id),'Nom de poste invalide.')
  const home=join(dir,'pairs'),cert=join(home,id+'.pem'),key=join(home,'cle.pem')
  mkdirSync(home,{recursive:true,mode:0o700})
  if(!existsSync(key)&&!existsSync(cert)){
    // Écrire la clé sur le poste concerné, ne jamais la transporter ni l'imprimer.
    const dest=key+'.tmp'
    requireThat(!existsSync(dest),'La création de la clé a été interrompue. Vérifiez le dossier du poste.')
    const bytes=execFileSync('openssl',['req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:prime256v1',
      '-nodes','-keyout',dest,'-days','730','-subj','/CN='+dns(id),'-addext','subjectAltName=DNS:'+dns(id),
      '-addext','basicConstraints=critical,CA:FALSE','-addext','extendedKeyUsage=serverAuth,clientAuth'],{stdio:['ignore','pipe','pipe']})
    chmodSync(dest,0o600)
    writeFileSync(cert,bytes,{flag:'wx',mode:0o600})
    renameSync(dest,key)
  }
  requireThat(existsSync(key)&&existsSync(cert)&&new X509Certificate(personal(cert)).checkHost(dns(id)),
    'La clé ou le certificat de ce poste manque. Vérifiez son identité.')
  return cert
}
function address(host){
  const [a,b]=String(host).split('.').map(Number)
  requireThat(isIPv4(host)&&(a===127||a===100&&b>=64&&b<128),'Utilisez l’adresse privée du poste.')
  return host
}
function port(value){
  requireThat(Number.isInteger(value)&&value>0&&value<=65535,'Port du poste invalide.')
  return value
}
const offline='Poste injoignable. La liaison avec le poste du fil a été interrompue.'
const unverified='L’identité du poste n’a pas pu être vérifiée. Vérifiez le certificat du poste dans les réglages de la liaison.'
const transient=new Set(['ECONNRESET','ETIMEDOUT','ECONNREFUSED','EHOSTUNREACH','ENETUNREACH','EPIPE','EAI_AGAIN'])
const version=1
const max=18*1024*1024

export function peerSettings(config,dir){
  const {id,bind}=config
  requireThat(stationId(id)&&Array.isArray(config.peers),'Configuration des postes incomplète.')
  const home=join(dir,'pairs')
  const certFor=name=>personal(join(home,name+'.pem'))
  const identity={key:personal(join(home,'cle.pem')),cert:certFor(id),minVersion:'TLSv1.3'}
  const peers=new Map(),fingerprints=new Map()
  // Un poste de présentation reste uniquement une destination. Ni son
  // certificat ni son identifiant ne sont acceptés par notre serveur.
  const auxiliary=dir+'.applications'
  const extra=join(auxiliary,'postes.json')
  const sources=!config.receiverOnly&&!config.dispatchOnly&&!config.presentationOnly&&existsSync(extra)?JSON.parse(personal(extra)):[]
  requireThat(Array.isArray(sources)&&sources.length<=20,'Liste de présentation incorrecte.')
  for(const entry of [...config.peers,...sources]){
    const {id:name,label,origin}=entry
    requireThat(stationId(name)&&name!==id&&!peers.has(name)&&label,'Poste absent ou en double.')
    if(origin)requireThat(new URL(origin).origin===origin&&origin.startsWith('https://'),'Portail invalide.')
    const browserOnly=sources.includes(entry)
    const cert=browserOnly?personal(join(auxiliary,name+'.pem')):certFor(name)
    const x=new X509Certificate(cert)
    requireThat((entry.fingerprint===undefined||entry.fingerprint===x.fingerprint256)&&
      x.checkHost(dns(name))&&!fingerprints.has(x.fingerprint256),'Identité de poste ambiguë.')
    const peer={id:name,label,origin,cert,browserOnly,port:port(entry.port),host:address(entry.address),fp:x.fingerprint256}
    peers.set(name,peer)
    if(!browserOnly)fingerprints.set(peer.fp,name)
  }
  return {identity,peers,fingerprints,inbound:port(config.port),host:address(bind)}
}
export async function connectPeers({config,dir,receive,admin,pilot,tracer=null}){
  const {id}=config
  const {identity,peers,fingerprints,inbound,host}=peerSettings(config,dir)
  for(const peer of peers.values()){
    // maxCachedSessions:0 garantit que checkServerIdentity vérifie l'empreinte à chaque poignée de main TLS.
    peer.checkIdentity=(name,cert)=>checkServerIdentity(name,cert)||(cert.fingerprint256===peer.fp?undefined:Error(unverified))
    const pool=(maxSockets,maxFreeSockets=1)=>new Agent({keepAlive:true,maxSockets,maxFreeSockets,keepAliveMsecs:30000,maxCachedSessions:0,
      ...identity,ca:[peer.cert],checkServerIdentity:peer.checkIdentity})
    // Les consultations longues ne doivent pas bloquer le fil et ses reçus.
    // Plafond de quatre lectures génériques (toutes gardées chaudes), deux pour le fil,
    // et pool persistant dédié aux écritures (même pinning mTLS + contrôle allowed()).
    peer.readAgent=pool(4,4)
    peer.threadAgent=pool(2,2)
    peer.writeAgent=pool(2,2)
  }
  const peerStreams=new Set()
  const peerWatchers=new Map()
  async function handle(req,res){
    const from=fingerprints.get(req.socket.getPeerCertificate().fingerprint256)
    requireThat(req.socket.authorized&&from,'Poste non associé.')
    requireThat(!config.receiverOnly||req.method==='POST'&&req.url==='/bureau/1', 'Liaison de remise uniquement.')
    if(!config.presentationOnly&&req.method==='GET'&&req.url==='/bureau/1/events'){
      req.socket.setNoDelay?.(true)
      req.socket.setTimeout?.(0)
      res.writeHead(200,{'Content-Type':'application/x-ndjson','Cache-Control':'no-store'})
      res.write(JSON.stringify({type:'service-ready',station:id})+'\n')
      peerStreams.add(res)
      res.on('close',()=>peerStreams.delete(res))
      return
    }
    requireThat(req.method==='POST'&&req.url==='/bureau/1','Appel inconnu.')
    const packet=await readRequest(req,max)
    requireThat(packet?.version===version&&packet.to===id&&packet.from===from,'Identité ou version du poste invalide.')
    const {op,body,device}=packet
    requireThat(!config.receiverOnly||op==='admin'&&body?.action==='vaultDeliver','Liaison de remise uniquement.')
    let value
    if(op==='pilot'){
      requireThat(pilot&&body?.to===id,'Ce poste ne reçoit pas de commandes de navigation.')
      value=await pilot(body.actor,body)
    }else if(op==='view'){
      requireThat(!config.presentationOnly||body?.name==='browser','Ce poste ne présente que des applications.')
      requireThat(typeof device==='string'&&device.length<=80,'Appareil inconnu.')
      if(body?.name==='silenioSetKey'||body?.name==='silenioClearKey'){
        requireThat(config.peers.some(p=>p.id===from&&p.control===true),'Clé Silenio réservée au poste de contrôle.')
      }
      value=await receive(body,from+':'+device)
    }else{
      requireThat(!config.presentationOnly&&op==='admin','Opération non autorisée.')
      value=await admin(from,body)
    }
    json(res,200,{ok:true,value},req)
  }
  const server=createServer({...identity,ca:[...peers.values()].filter(peer=>!peer.browserOnly).map(peer=>peer.cert),requestCert:true,
    rejectUnauthorized:true,requestTimeout:70000,headersTimeout:66000,handshakeTimeout:8000},
    whileListening((req,res)=>handle(req,res).catch(e=>replyFailure(res,e))))
  // Aligner le délai keep-alive serveur au-dessus des pools clients (30 s) pour éviter
  // tout ECONNRESET sur une écriture envoyée sur un socket persistant.
  server.keepAliveTimeout=65000
  // Le poste peut ouvrir sa session avant que l’adresse privée soit disponible.
  // Seule l’écoute reprend. Une commande interrompue n’est jamais mise en file.
  let timer,closing=false,pending
  async function listen(){
    try{
      server.listen(inbound,host)
      await once(server,'listening')
    }catch(error){
      if(!['EADDRINUSE','EADDRNOTAVAIL','ENETDOWN'].includes(error.code))throw error
      if(!closing)timer=setTimeout(retry,4000)
    }
  }
  function retry(){
    pending=listen().catch(()=>{if(!closing)timer=setTimeout(retry,30000)})
  }
  if(!config.dispatchOnly)await listen()
  async function invoke(to,op,body,device,readOnly=false,allowed,fresh=false){
    const peer=peers.get(to)
    requireThat(peer,'Poste non associé.')
    requireThat(!config.receiverOnly&&(!config.dispatchOnly||op==='admin'&&body?.action==='vaultDeliver'),'Envoi non autorisé.')
    requireThat(!config.presentationOnly&&(!peer.browserOnly||op==='pilot'||op==='view'&&body?.name==='browser'),
      'Ce poste ne présente que des applications.')
    const data=JSON.stringify({version,from:id,to,op,device,body})
    requireThat(Buffer.byteLength(data)<=max,'Appel trop volumineux. Réduisez la taille de l’envoi.')
    const selected=fresh?{...identity,ca:[peer.cert],host:peer.host,port:peer.port,servername:dns(to),agent:false,checkServerIdentity:peer.checkIdentity}:
      readOnly||op==='view'&&body?.name==='browser'?{host:peer.host,port:peer.port,servername:dns(to),agent:op==='view'&&['thread','receipt'].includes(body?.name)?peer.threadAgent:peer.readAgent}:
      {host:peer.host,port:peer.port,servername:dns(to),agent:peer.writeAgent}
    const started=performance.now()
    return new Promise((resolve,reject)=>{
      let reused=false,submitted=false
      const doneError=err=>{
        tracer?.recordPeer?.({to,op,name:body?.name||body?.action||'',durationMs:performance.now()-started,reused,error:err})
        reject(err)
      }
      const req=request({...selected,path:'/bureau/1',method:'POST',
        headers:{'content-type':'application/json','accept-encoding':'gzip','content-length':Buffer.byteLength(data)}},async res=>{
        let result
        try{
          const raw=await bytes(res,32*1024*1024)
          const enc=String(res.headers['content-encoding']||'').trim().toLowerCase()
          const text=(enc==='gzip'?gunzipSync(raw,{maxOutputLength:32*1024*1024}):raw).toString('utf8')
          result=JSON.parse(text)
        }
        catch{doneError(Error(offline));return}
        if(result?.ok&&res.statusCode===200){
          tracer?.recordPeer?.({to,op,name:body?.name||body?.action||'',durationMs:performance.now()-started,reused,error:null})
          resolve(result.value)
        }
        else doneError(Object.assign(Error(result?.error||offline),{status:res.statusCode}))
      })
      const opening=setTimeout(()=>req.destroy(),5000)
      req.on('socket',socket=>{
        reused=Boolean(req.reusedSocket||socket.authorized&&!socket.connecting)
        const connected=()=>{
          clearTimeout(opening)
          if(!allowed)return
          // Une révocation pendant la négociation interdit toute écriture.
          try{
            if(socket.authorized&&allowed()&&!req.destroyed){
              submitted=true
              return req.end(data)
            }
          }catch{}
          req.destroy(Error(offline))
        }
        if(reused)connected()
        else socket.once('secureConnect',connected)
      })
      req.on('close',()=>clearTimeout(opening))
      req.on('error',error=>{
        const certificate=error.message===unverified||/CERT|SELF_SIGNED|UNABLE_TO_VERIFY|UNABLE_TO_GET_ISSUER/.test(error.code||'')
        doneError(Object.assign(Error(certificate?unverified:offline),{temporary:!certificate&&transient.has(error.code),unsent:!!allowed&&!submitted}))
      })
      req.setTimeout(op==='admin'&&['vault','vaultDeliver'].includes(body?.action)?45000:op==='admin'&&!['anchorScope','anchors','measures'].includes(body?.action)?3600000:body?.name==='changes'?6000:readOnly&&reused?15000:125000,()=>req.destroy())
      if(!allowed)req.end(data)
    })
  }
  // Garder le corps côté portail tant que la liaison authentifiée n'est pas prête.
  // Après req.end, même un reset ne prouve plus que la demande n'est pas arrivée.
  async function submitConnected(to,q,device,stillAllowed){
    const allowed=()=>!closing&&stillAllowed()
    const start=performance.now(),delays=[200,500,1000,1600,2200,3000]
    for(let attempt=0;;attempt++){
      try{return await invoke(to,'view',q,device,false,allowed,attempt>0)}
      catch(error){
        const delay=delays[attempt]
        if(!error.unsent||!error.temporary||!delay||performance.now()-start+delay>9000||!allowed())throw error
        await wait(delay)
        if(!allowed())throw error
      }
    }
  }
  // Copies de consultation en mémoire, bornées pour tout le poste, cloisonnées
  // par session. Ne jamais répondre depuis une copie à une action ou à un refus.
  const copies=new Map()
  let size=0
  function remove(key){
    size-=copies.get(key)?.bytes||0
    copies.delete(key)
  }
  async function consult(to,q,device,stillAllowed){
    const summary=q.name==='tree'&&!q.params.sinceRevision||q.name==='thread'&&!q.params.deltaFrom&&Object.keys(q.params).every(k=>k==='id'||k==='_expectedStation'||k==='compactEvents')&&q.params.id
    const read=['tree','archivedAgents','thread','messageBody','receipt','changes','stations','piece','piecePreview','pieceThumb','preview','previewAsset','story','steps','publication','resultCatalogue','stepDetail','list','overview','subagents','agentDiscussions','directory','diagnostics'].includes(q.name)||
      q.name==='storageMaintenance'&&['status','worktrees'].includes(q.params?.action||'status')||
      q.name==='gitCheckpoints'&&['list','diff'].includes(q.params?.action||'list')
    const request=async()=>{
      try{
        if(stillAllowed&&['draft','send','sendProtected'].includes(q.name))
          return await submitConnected(to,q,device,stillAllowed)
        return await invoke(to,'view',q,device,read)
      }catch(error){
        if(!read&&[offline,unverified].includes(error.message))
          throw Error(error.message+' Vérifiez le résultat sur le poste du fil avant de répéter cette action.')
        if(!read||!error.temporary)throw error
        return invoke(to,'view',q,device,false,undefined,true)
      }
    }
    if(!summary)return request()
    const key=JSON.stringify([to,device,q.name,q.params.id])
    const now=Date.now()
    for(const [k,v] of copies)if(now-v.time>8*3600000)remove(k)
    let value
    try{value=await request()}
    catch(e){
      const last=copies.get(key)
      if(!last||e.message!==offline)throw e
      return {...JSON.parse(last.content),offline:last.time}
    }
    remove(key)
    const content=JSON.stringify(value)
    const length=Buffer.byteLength(content)
    if(length<=12*1024*1024){
      copies.set(key,{device,time:Date.now(),content,bytes:length})
      size+=length
      while(size>32*1024*1024||copies.size>150)remove(copies.keys().next().value)
    }
    return value
  }
  function notify(data){
    if(!peerStreams.size||!PEER_SAFE_EVENTS.has(data?.type))return
    const line=JSON.stringify({...data,station:id})+'\n'
    for(const res of peerStreams){
      if(res.writableLength>4*1024*1024)res.destroy()
      else res.write(line)
    }
  }
  function openPeerWatcher(to){
    const peer=peers.get(to)
    requireThat(peer,'Poste non associé.')
    requireThat(!config.receiverOnly&&!config.dispatchOnly&&!config.presentationOnly&&!peer.browserOnly,'Les événements de ce poste ne sont pas accessibles.')
    let watcher=peerWatchers.get(to)
    if(watcher)return watcher
    watcher={listeners:new Set(),req:null,rl:null,timer:null,active:false,gen:0,retryDelayMs:2000}
    peerWatchers.set(to,watcher)
    const connect=()=>{
      if(closing||!watcher.listeners.size||watcher.active)return
      const myGen=++watcher.gen
      watcher.active=true
      const selected={...identity,ca:[peer.cert],host:peer.host,port:peer.port,servername:dns(to),agent:false,
        checkServerIdentity:peer.checkIdentity}
      const req=watcher.req=request({...selected,path:'/bureau/1/events',method:'GET'},res=>{
        if(myGen!==watcher.gen||!watcher.listeners.size){res.destroy();return}
        if(res.statusCode!==200){
          // Pair sur une version antérieure sans /bureau/1/events : notifier le repli polling et ne pas boucler à 2 s.
          watcher.retryDelayMs=60000
          for(const fn of watcher.listeners){
            try{fn({type:'peer-stream-down',station:to})}catch{/* isolé */}
          }
          res.resume()
          return
        }
        watcher.retryDelayMs=2000
        const rl=watcher.rl=createInterface({input:res})
        rl.on('error',()=>rl.close())
        res.on('error',()=>rl.close())
        rl.on('line',raw=>{
          if(closing||myGen!==watcher.gen||!watcher.listeners.size)return
          let parsed
          try{parsed=JSON.parse(raw)}catch{return}
          if(!PEER_SAFE_EVENTS.has(parsed?.type))return
          const payload={...parsed,station:to}
          for(const fn of watcher.listeners){
            try{fn(payload)}catch{/* Un abonné en erreur n'arrête pas les autres. */}
          }
        })
      })
      const opening=setTimeout(()=>req.destroy(),5000)
      req.on('socket',socket=>{
        socket.setNoDelay?.(true)
        socket.setTimeout?.(0)
        socket.once('secureConnect',()=>clearTimeout(opening))
      })
      req.on('error',()=>{})
      req.on('close',()=>{
        clearTimeout(opening)
        if(myGen!==watcher.gen)return
        watcher.rl?.close()
        watcher.rl=null
        watcher.req=null
        watcher.active=false
        if(!closing&&watcher.listeners.size){
          for(const fn of watcher.listeners){
            try{fn({type:'peer-stream-down',station:to})}catch{/* isolé */}
          }
          clearTimeout(watcher.timer)
          watcher.timer=setTimeout(connect,watcher.retryDelayMs)
          watcher.timer.unref?.()
        }
      })
      req.end()
    }
    watcher.connect=connect
    return watcher
  }
  function subscribeEvents(to,listener){
    const watcher=openPeerWatcher(to)
    watcher.listeners.add(listener)
    watcher.connect()
    return ()=>{
      watcher.listeners.delete(listener)
      if(!watcher.listeners.size){
        watcher.gen++
        clearTimeout(watcher.timer)
        watcher.rl?.close()
        watcher.req?.destroy()
        watcher.active=false
        peerWatchers.delete(to)
      }
    }
  }
  return {
    list:()=>[...peers.values()].filter(p=>!p.browserOnly).map(({id,label,origin})=>({id,label,origin})),
    presenters:()=>[...peers.values()].filter(p=>p.browserOnly).map(({id,label})=>({id,label})),
    pilot:(to,body)=>invoke(to,'pilot',body),
    call:consult,
    notify,
    subscribeEvents,
    forget:device=>{for(const [k,v] of copies)if(v.device===device)remove(k)},
    manage:(to,body,allowed)=>invoke(to,'admin',body,undefined,body?.action==='measures'||body?.action==='anchorScope'||body?.action==='anchors'||body?.action==='list',allowed),
    incoming:()=>server.listening,
    async close(){
      closing=true
      clearTimeout(timer)
      for(const res of peerStreams){
        try{res.end();res.destroy()}catch{/* déjà fermé */}
      }
      peerStreams.clear()
      for(const watcher of peerWatchers.values()){
        watcher.gen++
        clearTimeout(watcher.timer)
        watcher.rl?.close()
        watcher.req?.destroy()
      }
      peerWatchers.clear()
      for(const peer of peers.values()){
        peer.readAgent.destroy()
        peer.threadAgent.destroy()
        peer.writeAgent.destroy()
      }
      await pending
      if(server.listening){
        server.closeIdleConnections?.()
        await new Promise(resolve=>{
          const killTimer=setTimeout(()=>server.closeAllConnections?.(),1500)
          killTimer.unref?.()
          server.close(()=>{clearTimeout(killTimer);resolve()})
        })
      }
    }
  }
}
