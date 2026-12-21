import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import { lstatSync, readFileSync, rmSync, chmodSync } from 'node:fs'
import { once } from 'node:events'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Transfer,transferCommands } from './transfer.mjs'
import { guardCommand } from './custody.mjs'
import { desktopService } from './service.mjs'
import { requireThat } from './store.mjs'
import { enabled } from './bridge.mjs'
import { createReceiptReader } from '../renderer/checks.mjs'
import { readRequest, checkRequest, json, replyFailure, handleRemote, exclusive, whileListening } from './network.mjs'
import { Devices, createPortal } from './web.mjs'
import { ArchiveSync } from './sync.mjs'
import { connectPeers, stationId } from './peers.mjs'
import { configuration, socketPath, verifiedRetirements } from './connection.mjs'

const modifying=new Set(['agent','project','group','ungroup','editProject','editThread','newThread','draft','changeTarget','back',
  'send','intervene','attachIncoming','settings','link','transform','spawn','archiveImport','confirm'])

export async function listen(server,...args){
  server.listen(...args)
  await once(server,'listening')
  return server
}
function configOf(dir){
  const file=configuration(dir)
  for(const path of [dir,file]){
    const stat=lstatSync(path)
    requireThat((path===dir?stat.isDirectory():stat.isFile())&&stat.uid===process.getuid()&&(stat.mode&0o077)===0,
      'Le profil et sa configuration doivent rester privés.')
  }
  const config=JSON.parse(readFileSync(file,'utf8'))
  return {...config,retirements:verifiedRetirements(dir,config)}
}
export async function startStation({dir,config=configOf(dir),binary,cli,env,network}){
  const {id,label,portal}=config
  requireThat(stationId(id)&&typeof label==='string','Nom de poste invalide.')
  const release=exclusive(dir)
  const streams=new Set(),servers=[]
  const local=new AsyncLocalStorage()
  let service,closing=false,revision=randomUUID(),timer,mesh,sync,active=0
  const stop=async()=>{
    if(closing)return
    closing=true
    clearTimeout(timer)
    await sync?.close()
    for(const res of streams)res.end()
    await Promise.all(servers.map(server=>new Promise(resolve=>{if(server.listening)server.close(resolve);else resolve()})))
    await mesh?.close()
    service?.close()
    release()
  }
  function changed(){
    revision=randomUUID()
  }
  function emit(data){
    if(['job','incoming','text','confirmed','issue'].includes(data.type))changed()
    if(!streams.size)return
    const event=JSON.stringify(data)+'\n'
    for(const stream of streams){
      if(stream.writableLength>4*1024*1024)stream.destroy()
      else stream.write(event)
    }
  }
  try{
    service=desktopService({dir,binary,cli,env,emit,stationLabel:label,pick:async()=>local.getStore()?.files||[],
      confirm:async()=>local.getStore()?.confirmed===true})
    const devices=new Devices(service.store)
    devices.onRevoke=device=>mesh?.forget(device)
    const list=()=>[{id,label,local:true,origin:portal?.origin},...mesh?.list()||[]]
    const version=JSON.parse(readFileSync(new URL('../package.json',import.meta.url),'utf8')).version
    const info=()=>({id,label,version,stations:list(),initial:config.initial,incoming:mesh?.incoming?.()})
    const rpc=async (q,remote,device)=>{
      checkRequest(q)
      active++
      try{
        const {name,params}=q
        const result=await guardCommand(service.store,q,()=>{
          if(remote)return handleRemote(service,q,device)
          requireThat(Object.hasOwn(service.commands,name),'Action inconnue sur ce poste.')
          return local.run(q.meta,()=>service.commands[name](params))
        })
        if(modifying.has(name)){
          changed()
          if(remote)emit({type:'remote-change',thread:params.thread||params.id})
        }
        if(name==='tree')return {...result,station:{id,label,version},revision}
        if(name==='thread'&&sync?.opening(result))return {...result,recovering:true}
        return result
      }finally{active--}
    }
    let transfer
    function administration(from,q){
      requireThat(q&&typeof q==='object','Opération inconnue.')
      const sender=config.peers?.find(p=>p.id===from)
      const control=from===id||sender?.control===true
      if(['issue','revoke','list','control'].includes(q.action))
        requireThat(control,'Action réservée au poste de contrôle.')
      // Accepter les profils de ce poste ne lui permet ni de saisir une
      // commande au nom du propriétaire ni d'associer un nouveau navigateur.
      else if(q.action!=='retirement'&&q.action!=='discard')
        requireThat(control||sender?.receiveTransfers===true,'Ce poste n’est pas autorisé pour le transfert. Vérifiez le contrôle sur la machine d’arrivée.')
      if(q.action==='control'){
        requireThat(transferCommands.includes(q.name),'Commande inconnue.')
        return transfer.command(q.name,q.params)
      }
      if(q.action==='list')return devices.list()
      if(q.action==='revoke')return devices.revoke(q.id)
      if(q.action==='issue'){
        requireThat(portal,'L’accès par navigateur n’est pas configuré sur ce poste.')
        return {...devices.issue(),url:portal.origin+'/bureau/'}
      }
      return transfer.receive(from,q)
    }
    if(network||config.peers?.length)mesh=await (network||connectPeers)({config,dir,service,receive:(q,d)=>rpc(q,true,d),
      admin:administration,changed,emit})
    transfer=new Transfer({service,dir,config,mesh,changed})
    for(const name of transferCommands)service.commands[name]=params=>transfer.command(name,params)
    function manage(station,q){
      if(!station||station===id)return administration(id,q)
      requireThat(mesh,'Poste non associé.')
      return mesh.manage(station,q)
    }
    function invoke(q,device){
      checkRequest(q)
      if(q.name==='stations')return info()
      if(q.station&&q.station!==id){
        requireThat(mesh,'Poste inaccessible.')
        if(!device&&transferCommands.includes(q.name))return mesh.manage(q.station,{action:'control',name:q.name,params:q.params})
        return mesh.call(q.station,{name:q.name,params:q.params},device||'desktop')
      }
      return rpc({...q,station:undefined},!!device,device)
    }
    sync=new ArchiveSync({archive:service.archive,dir,notify:()=>emit({type:'incoming'})})
    Object.assign(service.commands,{
      syncStatus:()=>sync.status(),
      syncControl:({action})=>sync.control(action),
      changes:()=>({revision}),
      hasTerminal:service.hasTerminal,
      devices:async()=>{
        const stations=list()
        const entries=await Promise.all(stations.map(async row=>{
          try{
            const entries=await manage(row.id,{action:'list'})
            return entries.map(item=>({...item,station:row.id,stationLabel:row.label}))
          }catch{row.unavailable=true;return []}
        }))
        return {stations,devices:entries.flat(),incoming:mesh?.incoming?.(),unavailable:stations.filter(row=>row.unavailable).map(row=>row.label)}
      },
      deviceCode:({station})=>manage(station,{action:'issue'}),
      deviceRevoke:({station,id})=>manage(station,{action:'revoke',id}),
      health:()=>({...info(),busy:!!service.busy()||!!transfer.pending.size||active>1}),
      windowClosed:()=>service.workspace.close()
    })
    if(portal){
      const web=createPortal({...portal,label,devices,invoke})
      servers.push(web)
      await listen(web,portal.port,'127.0.0.1')
    }
    const socket=socketPath(dir)
    const stale=lstatSync(socket,{throwIfNoEntry:false})
    if(stale){
      requireThat(stale.isSocket()&&stale.uid===process.getuid(),'Le point de connexion local est occupé.')
      rmSync(socket)
    }
    const server=createServer(whileListening((req,res)=>{
      if(req.method==='GET'&&req.url==='/events'){
        res.writeHead(200,{'Content-Type':'application/x-ndjson'})
        res.write(JSON.stringify({type:'service-ready'})+'\n')
        streams.add(res)
        res.on('close',()=>streams.delete(res))
        return
      }
      if(req.method!=='POST'||req.url!=='/call')return json(res,404,{ok:false})
      readRequest(req,18*1024*1024).then(q=>invoke(q)).then(value=>json(res,200,{ok:true,value})).catch(e=>replyFailure(res,e))
    }))
    servers.push(server)
    await listen(server,socket)
    chmodSync(socket,0o600)
    const readReceipts=createReceiptReader()
    function inspect(){
      if(closing)return
      const {store,bridge}=service
      const projects=store.all('SELECT * FROM projects').filter(p=>enabled(store,p,'bridget'))
      const known=new Set()
      for(const p of projects){
        if(!store.pref('owner:'+p.identity,null)||known.has(p.identity))continue
        known.add(p.identity)
        if(!bridge.links.has(p.identity)||bridge.links.get(p.identity).closed)
          bridge.session(p).catch(()=>{})
      }
      const jobs=store.pendingJobs().filter(j=>j.kind!=='local'&&j.phase!=='emitted'&&projects.some(p=>p.id===j.project))
      readReceipts(jobs,async j=>{
        try{await service.commands.inspect({key:j.key})}
        catch{return false}
      }).catch(()=>{})
      timer=setTimeout(inspect,jobs.length?5500:16000)
    }
    inspect()
    return {service,stop,invoke,portal:servers.length>1?servers[0]:null}
  }catch(error){await stop();throw error}
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  process.umask(0o077)
  const dir=resolve(process.argv[2])
  const binary=join(dirnameOfServer(),'../../bridget-desktop-link')
  const station=await startStation({dir,binary})
  for(const signal of ['SIGTERM','SIGINT'])process.once(signal,()=>station.stop().catch(()=>{process.exitCode=1}))
}
function dirnameOfServer(){return fileURLToPath(new URL('.',import.meta.url))}
