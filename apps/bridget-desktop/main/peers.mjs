// Connexions directes. Les adresses, certificats et ports proviennent exclusivement
// du profil privé. La fenêtre et la page ne manipulent que les identifiants.
import { createServer, request } from 'node:https'
import { checkServerIdentity } from 'node:tls'
import { X509Certificate } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { isIPv4 } from 'node:net'
import { once } from 'node:events'
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { requireThat } from './store.mjs'
import { bytes, readRequest, json, replyFailure, whileListening } from './network.mjs'

export const stationId=id=>id!=='cle'&&typeof id==='string'&&/^[a-z0-9][a-z0-9-]{0,47}$/.test(id)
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
  for(const entry of config.peers){
    const {id:name,label,origin}=entry
    requireThat(stationId(name)&&name!==id&&!peers.has(name)&&label,'Poste absent ou en double.')
    if(origin)requireThat(new URL(origin).origin===origin&&origin.startsWith('https://'),'Portail invalide.')
    const cert=certFor(name)
    const x=new X509Certificate(cert)
    requireThat((entry.fingerprint===undefined||entry.fingerprint===x.fingerprint256)&&
      x.checkHost(dns(name))&&!fingerprints.has(x.fingerprint256),'Identité de poste ambiguë.')
    const peer={id:name,label,origin,cert,port:port(entry.port),host:address(entry.address),fp:x.fingerprint256}
    peers.set(name,peer)
    fingerprints.set(peer.fp,name)
  }
  return {identity,peers,fingerprints,inbound:port(config.port),host:address(bind)}
}
export async function connectPeers({config,dir,receive,admin}){
  const {id}=config
  const {identity,peers,fingerprints,inbound,host}=peerSettings(config,dir)
  async function handle(req,res){
    const from=fingerprints.get(req.socket.getPeerCertificate().fingerprint256)
    requireThat(req.socket.authorized&&from,'Poste non associé.')
    requireThat(req.method==='POST'&&req.url==='/bureau/1','Appel inconnu.')
    const packet=await readRequest(req,max)
    requireThat(packet?.version===version&&packet.to===id&&packet.from===from,'Identité ou version du poste invalide.')
    const {op,body,device}=packet
    let value
    if(op==='view'){
      requireThat(typeof device==='string'&&device.length<=80,'Appareil inconnu.')
      if(body?.name==='silenioSetKey'||body?.name==='silenioClearKey'){
        requireThat(config.peers.some(p=>p.id===from&&p.control===true),'Clé Silenio réservée au poste de contrôle.')
      }
      value=await receive(body,from+':'+device)
    }else{
      requireThat(op==='admin','Opération non autorisée.')
      value=await admin(from,body)
    }
    json(res,200,{ok:true,value})
  }
  const server=createServer({...identity,ca:[...peers.values()].map(peer=>peer.cert),requestCert:true,
    rejectUnauthorized:true,requestTimeout:30000,headersTimeout:12000,handshakeTimeout:8000},
    whileListening((req,res)=>handle(req,res).catch(e=>replyFailure(res,e))))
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
  await listen()
  async function invoke(to,op,body,device){
    const peer=peers.get(to)
    requireThat(peer,'Poste non associé.')
    const data=JSON.stringify({version,from:id,to,op,device,body})
    requireThat(Buffer.byteLength(data)<=max,'Appel trop volumineux. Réduisez la taille de l’envoi.')
    const selected={...identity,ca:[peer.cert],host:peer.host,port:peer.port,servername:dns(to),agent:false,
      checkServerIdentity:(name,cert)=>checkServerIdentity(name,cert)||(cert.fingerprint256===peer.fp?undefined:Error(unverified))}
    return new Promise((resolve,reject)=>{
      const req=request({...selected,path:'/bureau/1',method:'POST',
        headers:{'content-type':'application/json','content-length':Buffer.byteLength(data)}},async res=>{
        let result
        try{result=JSON.parse((await bytes(res,32*1024*1024)).toString())}
        catch{reject(Error(offline));return}
        if(result?.ok&&res.statusCode===200)resolve(result.value)
        else reject(Object.assign(Error(result?.error||offline),{status:res.statusCode}))
      })
      const opening=setTimeout(()=>req.destroy(),5000)
      req.on('socket',socket=>socket.once('secureConnect',()=>clearTimeout(opening)))
      req.on('close',()=>clearTimeout(opening))
      req.on('error',error=>{
        const certificate=error.message===unverified||/CERT|SELF_SIGNED|UNABLE_TO_VERIFY|UNABLE_TO_GET_ISSUER/.test(error.code||'')
        reject(Object.assign(Error(certificate?unverified:offline),{temporary:transient.has(error.code)}))
      })
      req.setTimeout(op==='admin'&&!['anchorScope','anchors','measures'].includes(body?.action)?3600000:body?.name==='changes'?6000:125000,()=>req.destroy())
      req.end(data)
    })
  }
  // Copies de consultation en mémoire, bornées pour tout le poste, cloisonnées
  // par session. Ne jamais répondre depuis une copie à une action ou à un refus.
  const copies=new Map()
  let size=0
  function remove(key){
    size-=copies.get(key)?.bytes||0
    copies.delete(key)
  }
  async function consult(to,q,device){
    const summary=q.name==='tree'||q.name==='thread'&&Object.keys(q.params).length===1&&q.params.id
    const read=['tree','thread','changes','stations','piece','story','steps','publication','resultCatalogue','stepDetail','list','overview','subagents','directory'].includes(q.name)
    const request=async()=>{
      try{return await invoke(to,'view',q,device)}
      catch(error){
        if(!read&&[offline,unverified].includes(error.message))
          throw Error(error.message+' Vérifiez le résultat sur le poste du fil avant de répéter cette action.')
        if(!read||!error.temporary)throw error
        return invoke(to,'view',q,device)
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
  return {
    list:()=>[...peers.values()].map(({id,label,origin})=>({id,label,origin})),
    call:consult,
    forget:device=>{for(const [k,v] of copies)if(v.device===device)remove(k)},
    manage:(to,body)=>invoke(to,'admin',body),
    incoming:()=>server.listening,
    async close(){
      closing=true
      clearTimeout(timer)
      await pending
      if(server.listening)await new Promise(resolve=>server.close(resolve))
    }
  }
}
