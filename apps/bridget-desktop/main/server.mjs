import { enableCompileCache } from 'node:module'
import { systemPresence } from './presence.mjs'
try{enableCompileCache?.()}catch{/* Optionnel selon version Node. */}
import {macKit} from './voix-mac.mjs'
import { createServer } from 'node:http'
import { homedir } from 'node:os'
import { vaultHost } from './vault-host.mjs'
import { BrowserHub } from './browser.mjs'
import { allowPilots } from './browser-agent.mjs'
import { createHash,randomUUID } from 'node:crypto'
import { checkPieceSize,downloadSize } from '../renderer/piece-limits.mjs'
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
import { createReceiptReader,recentReceipts } from '../renderer/checks.mjs'
import { readRequest, checkRequest, checkAnchors, json, replyFailure, handleRemote, deviceCommands, exclusive, whileListening } from './network.mjs'
import { browserControls } from './browser-control.mjs'
import { Devices, createPortal } from './web.mjs'
import { anchorScope,localReferences,verifiedLinks } from './anchors.mjs'
import { limitChanges,administerLimit } from './limit-change.mjs'
import { accountManager } from './accounts.mjs'
import { checkOverview,readIsolated,accountRequest as localAccounts } from './overview.mjs'
import { ArchiveSync } from './sync.mjs'
import { waitForCheckpoint } from './checkpoint.mjs'
import { connectPeers, stationId, PEER_SAFE_EVENTS } from './peers.mjs'
import { configuration, socketPath, verifiedRetirements } from './connection.mjs'
import { Tracer } from './tracer.mjs'
import { defaultSystemCacheRoot, isStandardProfileDir, reclaimFreePages, runRetention } from './retention.mjs'
import { buildThreadDelta, createEventCoalescer, diffTree, threadDigests } from './sync-delta.mjs'

const modifying=new Set(['profileWake','writeCode','agent','project','createProject','group','ungroup','label','unlabel','setAgentLabels','reorderTree','markUpdate','setQuickAccess','terminalModel','promoteMessage','businessProject','assignBusinessProject','editProject','editThread','removeThread','newThread','startConversation','draft','appendExcerpt','changeTarget','back',
  'send','previewProtected','sendProtected','fork','missionDialogue','held','queueOffline','intervene','attachIncoming','settings','voicePrefs','pronounce','unpronounce','link','transform','spawn','archiveImport','confirm',
  'silenioSetKey','silenioClearKey','silenioSaveScope','silenioForget','silenioRestoreMessage'])
const threadFieldByCommand=new Map([
  ['promoteMessage','thread'],['terminalModel','thread'],['terminalOptions','thread'],['send','thread'],['previewProtected','thread'],['sendProtected','thread'],['held','thread'],['queueOffline','thread'],['attachIncoming','thread'],
  ['draft','id'],['appendExcerpt','id'],['editThread','id'],['removeThread','id'],['changeTarget','id'],['back','id'],['link','id'],['fork','id'],['missionDialogue','thread']
])
const READ_ONLY_TREE_COMMANDS=new Set([
  'tree','archivedAgents','thread','messageBody','stations','changes','list','findMessages','steps','stepDetail','story','shownImages',
  'piece','pieceData','piecePreview','pieceThumb','receipt','inbox','questions','subagents','agentDiscussions','models','directory','types',
  'folders','advisors','overview','diagnostics','readCode','diff','gitCheckpoints','codeReceipt','publication','publicationInfo',
  'resultCatalogue','preview','previewAsset','markPicture','archiveList','profileWakeInfo','migrationPreview','limitInfo',
  'profileMailbox','browser','browserAccess','subscription','view','layouts','deviceCode','speak','voices'
])
const MAX_STREAMS_PER_DEVICE=6

// Ces lectures touchent au même fichier. Pendant une recopie, la connexion,
// le statut et les notifications restent disponibles, sans différer un envoi.
const readsJournal=new Set(['profileWake','profileWakeInfo','migrationPreview','limitInfo','profileMailbox','tree','thread','list','findMessages','steps','publication','resultCatalogue','stepDetail','story','shownImages','piece','receipt','inbox','questions','subagents','agentDiscussions'])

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
export async function startStation({dir,presence=systemPresence(),voiceKit,config=configOf(dir),binary,cli,env,network,measure,accountRequest=localAccounts,cacheRoot}){
  const {id,label,portal}=config
  requireThat(stationId(id)&&typeof label==='string','Nom de poste invalide.')
  const effectiveCacheRoot=cacheRoot??config.cacheRoot??(isStandardProfileDir(dir)?defaultSystemCacheRoot():join(dir,'cache'))
  const release=exclusive(dir)
  const tracer=new Tracer({dir,station:id})
  const streams=new Set(),localListeners=new Set(),portalClosers=new Set(),deviceClosers=new Map(),servers=[]
  const treeHistory=new Map()
  let treeSqlReads=0
  const rememberTreeSnapshot=(rev,data)=>{
    if(!rev||!data)return
    const {view:_view,remote:_remote,...shared}=data
    treeHistory.delete(rev)
    treeHistory.set(rev,shared)
    while(treeHistory.size>24)treeHistory.delete(treeHistory.keys().next().value)
  }
  const local=new AsyncLocalStorage()
  let vault,vaultIssue=false,navigation,driver,service,closing=false,revision=randomUUID(),timer,retentionTimer,retentionInterval,vacuumInterval,stallInterval,mesh,sync,active=0
  let advance,early
  const stop=async()=>{
    if(closing)return
    closing=true
    clearTimeout(timer)
    clearTimeout(early)
    clearTimeout(retentionTimer)
    clearInterval(retentionInterval)
    clearInterval(vacuumInterval)
    clearInterval(stallInterval)
    presence?.close?.()
    await vault?.close()
    await sync?.close()
    for(const close of Array.from(portalClosers))close(true)
    for(const res of streams){try{res.end();res.destroy()}catch{/* fermé */}}
    await driver?.close()
    await navigation?.close()
    await mesh?.close()
    await Promise.all(servers.map(server=>new Promise(resolve=>{
      if(!server.listening){resolve();return}
      server.closeIdleConnections?.()
      const killTimer=setTimeout(()=>server.closeAllConnections?.(),1500)
      killTimer.unref?.()
      server.close(()=>{clearTimeout(killTimer);resolve()})
    })))
    await service?.close()
    release()
  }
  function broadcastPortal(payload){
    if(!PEER_SAFE_EVENTS.has(payload?.type))return
    if(localListeners.size){
      for(const fn of localListeners){
        try{fn(payload)}catch{/* Isoler chaque abonné SSE. */}
      }
    }
    mesh?.notify?.(payload)
  }
  function changed(definiteThread){
    revision=randomUUID()
    broadcastPortal({type:'changed',station:id,revision,...(definiteThread?{thread:definiteThread}:{})})
  }
  function emit(data){
    if(data.type==='job'&&service?.actions.running.has(data.key)&&
      ['accepted','unknown','delivered'].includes(data.phase))advance?.(data.key)
    if(['job','incoming','text','confirmed','issue','changed'].includes(data.type))revision=data.revision||randomUUID()
    const payload={...data,station:data.station||id,...(data.revision?{}:{revision})}
    if(streams.size){
      const event=JSON.stringify(data)+'\n'
      for(const stream of streams){
        if(stream.writableLength>4*1024*1024)stream.destroy()
        else stream.write(event)
      }
    }
    broadcastPortal(payload)
  }
  try{
    let transfer
    service=desktopService({dir,binary,voiceKit,cli,env,emit,stationLabel:label,tracer,cacheRoot:effectiveCacheRoot,
      isTransferActive:()=>Boolean(transfer?.pending?.size),isClosing:()=>closing,checkpoint:()=>sync?.checkpoint,
      pick:async()=>local.getStore()?.files||(local.getStore()?.folder?[await service.browse(local.getStore().folder)]:[]),
      confirm:async()=>local.getStore()?.confirmed===true})
    navigation=new BrowserHub({id,roots:()=>service.store.all('SELECT root,name FROM projects'),
      banned:[portal?.origin,...(config.peers||[]).map(p=>p.origin)].filter(Boolean).map(s=>new URL(s).hostname)})
    const devices=new Devices(service.store)
    const controls=browserControls(service.store,config,manage,presence)
    devices.onRevoke=device=>{
      mesh?.forget(device)
      vault?.forget(device)
      navigation.forget(device).catch(()=>{})
      for(const to of [...mesh?.list()||[],...mesh?.presenters?.()||[]])
        mesh.call(to.id,{name:'browser',params:{_expectedStation:to.id,action:'disconnect'}},device).catch(()=>{})
      const closers=deviceClosers.get(device)
      if(closers){
        deviceClosers.delete(device)
        for(const close of Array.from(closers))close(true)
      }
    }
    const list=()=>[{id,label,local:true,origin:portal?.origin},...mesh?.list()||[]]
    const version=JSON.parse(readFileSync(new URL('../package.json',import.meta.url),'utf8')).version
    const info=()=>({id,label,version,stations:list(),vault:vault?.info,vaultIssue,presenters:mesh?.presenters?.()||[],initial:config.initial,incoming:mesh?.incoming?.(),
      measurements:!!config.measurements,tools:config.tools===true&&portal?.requireSSO===true,
      toolsOrigin:list().find(p=>p.id===config.measurements)?.origin})
    const knownRpcNames=new Set(['stations','subscription','overview'])
    const rpc=async (q,remote,device)=>{
      checkRequest(q)
      if(q.name==='browser'){
        requireThat(!q.station,'Une seule liaison par demande.')
        return navigation.handle(q.params,device||'desktop')
      }
      // Le dernier poste contrôle lui-même la destination, y compris derrière le portail.
      if(modifying.has(q.name)||(q.name==='folders'&&q.params.finder===true)||['profileWakeInfo','migrationPreview','limitInfo','profileMailbox','seen','upload','uploadPart','view','decision','voiceFollow','layouts'].includes(q.name))
        requireThat(q.params._expectedStation===id,'Poste non confirmé. Actualisez le Bureau avant de continuer.')
      if(Object.hasOwn(q.params,'_expectedStation')){
        const {_expectedStation,...params}=q.params
        requireThat(_expectedStation===id,'Le poste demandé ne correspond plus au destinataire. Action annulée, rouvrez le fil.')
        q={...q,params}
      }
      active++
      const started=performance.now()
      let checkpointWaitMs=0,rpcError=null
      try{
        const {name,params}=q
        const copy=readsJournal.has(name)&&sync?.checkpoint
        if(copy){
          const cw=performance.now()
          await waitForCheckpoint(copy)
          requireThat(!closing,'Ce poste se ferme. Rouvrez le Bureau pour reprendre la lecture.')
          checkpointWaitMs=performance.now()-cw
        }
        const shapeTree=(row,excludeArchived)=>{
          if(!excludeArchived||!Array.isArray(row?.agents))return row
          const activeAgents=row.agents.filter(a=>a.latest||!a.hasArchived)
          return {...row,agents:activeAgents,archivedAgentsCount:row.agents.length-activeAgents.length,archivedExcluded:true}
        }
        if(name==='tree'&&treeHistory.has(revision)){
          if(typeof params?.sinceRevision==='string'&&params.sinceRevision===revision){
            return {unchanged:true,revision}
          }
          const cached=shapeTree(treeHistory.get(revision),params?.excludeArchived===true)
          if(typeof params?.sinceRevision==='string'&&params.sinceRevision&&params.sinceRevision!==revision){
            const prevRaw=treeHistory.get(params.sinceRevision)
            if(prevRaw){
              const prev=shapeTree(prevRaw,params?.excludeArchived===true)
              const diff=diffTree(prev,cached)
              if(diff?.empty)return {unchanged:true,revision}
              if(diff&&!diff.empty)return {delta:true,baseRevision:params.sinceRevision,revision,patch:diff.patch}
            }
          }
          const viewKey=remote?'view:'+device:'view'
          return {...cached,view:service.store?.pref(viewKey)||{},...(remote?{remote:true}:{})}
        }
        if(name==='tree')treeSqlReads++
        const startedAtRevision=revision
        const result=await guardCommand(service.store,q,()=>{
          if(remote)return local.run({confirmed:params.confirmed===true,folder:name==='project'?params.path:undefined},()=>handleRemote(service,q,device))
          requireThat(Object.hasOwn(service.commands,name),'Action inconnue sur ce poste.')
          return local.run(q.meta,()=>service.commands[name](params))
        })
        if(modifying.has(name)||name==='storageMaintenance'&&['run','optimizeFts','cleanWorktree'].includes(params?.action)){
          const threadKey=threadFieldByCommand.get(name)
          const definiteThread=threadKey&&typeof params?.[threadKey]==='string'?params[threadKey]:undefined
          changed(definiteThread)
          if(remote&&streams.size){
            const event=JSON.stringify({type:'remote-change',...(definiteThread?{thread:definiteThread}:{})})+'\n'
            for(const stream of streams){
              if(stream.writableLength>4*1024*1024)stream.destroy()
              else stream.write(event)
            }
          }
        }else if(!READ_ONLY_TREE_COMMANDS.has(name)){
          revision=randomUUID()
        }
        if(name==='diagnostics')return {...result,desktop:{id,version}}
        if(name==='tree'){
          const full={...result,station:{id,label,version},revision}
          rememberTreeSnapshot(revision,full)
          const shaped=shapeTree(full,params?.excludeArchived===true)
          if(typeof params?.sinceRevision==='string'&&params.sinceRevision&&params.sinceRevision!==revision){
            const prevRaw=treeHistory.get(params.sinceRevision)
            if(prevRaw){
              const prev=shapeTree(prevRaw,params?.excludeArchived===true)
              const diff=diffTree(prev,shaped)
              if(diff?.empty)return {unchanged:true,revision}
              if(diff&&!diff.empty)return {delta:true,baseRevision:params.sinceRevision,revision,patch:diff.patch}
            }
          }
          return shaped
        }
        if(name==='thread'&&result.origin&&result.messages.some(m=>['running','queued','pending'].includes(m.meta?.status)))sync?.follow()
        if(name==='send'&&result?.thread)sync?.follow(45000)
        if(name==='thread'){
          if(result.missing||params?.forRemoval)return result
          const full={...result,hostStation:id,...(revision===startedAtRevision?{treeRevision:revision}:{}),...(sync?.opening(result)?{recovering:true}:{})}
          if(params?.deltaFrom&&!params.before&&!params.around){
            const delta=buildThreadDelta(full,params.deltaFrom)
            if(delta)return delta
          }
          return {...full,deltaDigests:threadDigests(full)}
        }
        return result
      }catch(e){
        rpcError=e
        throw e
      }finally{
        active--
        for(const k of Object.keys(service.commands))knownRpcNames.add(k)
        tracer.recordRpc({name:q?.name,allowedNames:knownRpcNames,remote,durationMs:performance.now()-started,checkpointWaitMs,error:rpcError})
      }
    }
    const reports=new Map()
    const changeLimit=limitChanges()
    const subscription=accountManager(accountRequest)
    const resolving=new Map()
    const journalMemo={} // Local à ce profil, jamais transmis au poste demandeur.
    const canLink=peer=>peer?.control===true||peer?.id===config.measurements&&peer?.readLinks===true
    function administration(from,q){
      requireThat(q&&typeof q==='object','Opération inconnue.')
      const sender=config.peers?.find(p=>p.id===from)
      const control=from===id||sender?.control===true
      if(q.action==='browserProof'){
        requireThat(control&&sender,'Seul un poste de contrôle peut autoriser le navigateur.')
        return controls.proof(from,q.device,true)
      }
      if(q.action==='browserCommand'){
        requireThat(sender,'Poste non associé.')
        return controls.accept(from,q,control,{rpc,devices,transfer:(name,params)=>{
          requireThat(transferCommands.includes(name),'Commande inconnue.')
          return transfer.command(name,params)
        }})
      }
      if(q.action==='vault'||q.action==='vaultDeliver'){
        requireThat(vault,'Le coffre est indisponible sur ce poste.')
        return vault.admin(from,q)
      }
      if(q.action==='limitChange'){
        requireThat(!closing&&control&&id===config.measurements&&config.tools===true&&portal?.requireSSO===true&&
          (from===id||!q.device),'Gestion réservée au poste de contrôle.')
        active++
        return administerLimit(accountRequest,q.params).finally(()=>{active--})
      }
      if(q.action==='subscription'){
        requireThat(control&&id===config.measurements&&config.tools===true&&portal?.requireSSO===true&&
          (from===id||!q.device),'Gestion réservée au poste de contrôle.')
        active++
        return subscription(JSON.stringify([from,q.device||null]),q.params).finally(()=>{
          active--
          if(['save','switch','refresh','connect','replace','add','cancel','poll','keychain','removeApply'].includes(q.params?.op)){
            for(const key of reports.keys())if(String(key).startsWith('limits'))reports.delete(key)
          }
        })
      }
      if(q.action==='measures'){
        requireThat(control&&id===config.measurements,'Lecture réservée au poste de contrôle.')
        checkOverview(q.params)
        const e=q.params.efficiency
        if(e&&q.params.simulation)return measure?measure(q.params):readIsolated('efficiency',q.params)
        const kind=e?'efficiency':q.params.fleet?'fleet':q.params.limits?'limits':'measures'
        const withAccountEmail=kind==='limits'&&q.withAccountEmail===true
        requireThat(!q.params.connections||withAccountEmail,'Connexions réservées au bureau de gestion.')
        const key=e?JSON.stringify([q.params.days,e.step,e.machine,e.provider,e.project,e.offset]):q.params.connections?'limits-connections':kind==='limits'&&withAccountEmail?'limits-management':kind==='measures'?q.params.days:kind
        // Les filtres libres ne doivent pas accumuler indéfiniment des rapports.
        if(e&&!reports.has(key)){
          const keys=[...reports.keys()].filter(k=>typeof k==='string'&&k.startsWith('['))
          if(keys.length>=12){
            const victim=keys.find(k=>reports.get(k).done)
            requireThat(victim,'Plusieurs lectures sont en cours. Actualisez dans un instant.')
            reports.delete(victim)
          }
        }
        const saved=reports.get(key)
        if(saved&&(!saved.done||!q.params.refresh&&Date.now()-saved.at<45000))return saved.promise
        const entry={at:Date.now(),done:false}
        entry.promise=Promise.resolve().then(()=>measure?measure(q.params):
          readIsolated(kind,q.params,undefined,undefined,withAccountEmail)).then(data=>{
          if(kind==='limits'&&!withAccountEmail&&Array.isArray(data?.accounts)){
            data={...data,accounts:data.accounts.map(({email:_email,placements:_placements,...account})=>account)}
            delete data.placementsAvailable
          }
          entry.done=true
          return data
        },e=>{reports.delete(key);throw e})
        reports.set(key,entry)
        return entry.promise
      }
      if(q.action==='anchors'||q.action==='anchorScope'){
        requireThat(from===id||canLink(sender),'Ce poste ne peut pas consulter les rattachements.')
        if(q.action==='anchorScope'){
          const scope=()=>anchorScope(service.store.db,q.nonce)
          return sync?.checkpoint?waitForCheckpoint(sync.checkpoint).then(scope):scope()
        }
        checkAnchors(q.refs)
        if(!q.refs.length)return []
        const selection=JSON.stringify(q.refs)
        if(resolving.has(selection))return resolving.get(selection)
        // Les quatre périodes se partagent le lecteur. Une même consultation
        // reste commune aux fenêtres et la suivante survit à un échec.
        requireThat(resolving.size<4,'Plusieurs lectures sont en cours. Actualisez le relevé dans un instant.')
        const previous=[...resolving.values()].at(-1)
        const promise=(async()=>{
          if(previous)await previous.catch(()=>{})
          if(sync?.checkpoint)await waitForCheckpoint(sync.checkpoint)
          const links=await readIsolated('anchors',q.refs,dir,journalMemo)
          return links.map((link,i)=>({id:q.refs[i].id,link}))
        })().finally(()=>resolving.delete(selection))
        resolving.set(selection,promise)
        return promise
      }
      if(['issue','revoke','list','control','policy'].includes(q.action))
        requireThat(control,'Action réservée au poste de contrôle.')
      // Accepter les profils de ce poste ne lui permet ni de saisir une
      // commande au nom du propriétaire ni d'associer un nouveau navigateur.
      else if(q.action!=='retirement'&&q.action!=='discard')
        requireThat(control||sender?.receiveTransfers===true,'Ce poste n’est pas autorisé pour le transfert. Vérifiez le contrôle sur la machine d’arrivée.')
      if(q.action==='receivePiece'){
        requireThat(q.to===id&&sender,'Mauvais poste de destination pour cette pièce.')
        return service.workspace.delivery.receive(from,q)
      }
      if(q.action==='control'){
        requireThat(transferCommands.includes(q.name),'Commande inconnue.')
        return transfer.command(q.name,q.params)
      }
      if(q.action==='policy'){
        requireThat(portal,'L’accès par navigateur n’est pas configuré sur ce poste.')
        return q.value===undefined?devices.policy():devices.configure(q.value)
      }
      if(q.action==='list')return devices.list().map(row=>({...row,canGrant:config.tools===true&&portal?.requireSSO===true}))
      if(q.action==='revoke')return devices.revoke(q.id)
      if(q.action==='issue'){
        requireThat(portal,'L’accès par navigateur n’est pas configuré sur ce poste.')
        return {...devices.issue(),url:portal.origin+'/bureau/'}
      }
      return transfer.receive(from,q)
    }
    if(network||config.peers?.length||lstatSync(dir+'.applications/postes.json',{throwIfNoEntry:false}))mesh=await (network||connectPeers)({config,dir,service,receive:(q,d)=>rpc(q,true,d),
      admin:administration,pilot:(actor,q)=>navigation.pilot(actor,q),changed,emit,tracer})
    if(isStandardProfileDir(dir)||resolve(dir)===join(homedir(),'.local/share/bridget-desktop/profil')){
      driver=await allowPilots({id,navigation,mesh})
    }
    try{vault=await vaultHost({dir,config,manage,presence,notify:()=>emit({type:'vault-request'})})}
    catch{vaultIssue=true}
    const paired=to=>Boolean(mesh&&to!==id&&config.peers?.some(p=>p.id===to&&!p.browserOnly&&(p.control||p.receiveTransfers)))
    service.workspace.delivery.paired=paired
    service.workspace.delivery.send=(to,q)=>{
      if(!paired(to))throw Object.assign(Error('Ce poste n’est pas associé pour le transfert de pièces.'),{code:'piece_peer_unpaired'})
      return mesh.manage(to,{...q,to,action:'receivePiece'})
    }
    transfer=new Transfer({service,dir,config,mesh,changed})
    for(const name of transferCommands)service.commands[name]=params=>transfer.command(name,params)
    function manage(station,q,allowed){
      if(!station||station===id)return administration(id,q)
      requireThat(mesh,'Poste non associé.')
      return mesh.manage(station,q,allowed)
    }
    // Seule l'entrée utilisateur orchestre les deux consultations. Le pair
    // sollicité ne redirige jamais l'appel vers un autre poste.
    async function overview(station,params,device){
      checkOverview(params)
      requireThat(stationId(config.measurements),'Mesures indisponibles. Ce bureau ne possède pas de source de mesure.')
      requireThat(!station||list().some(p=>p.id===station),'Poste inconnu.')
      active++
      try{
        let report
        // Le portail de gestion exige à la fois l’identité du site et un
        // appareil associé. Un navigateur pairé en accès simple n’y accède pas.
        requireThat(!params.efficiency||!device||config.tools===true&&portal?.requireSSO===true,
          'Efficacité est réservée au bureau de gestion.')
        const withAccountEmail=params.limits===true&&(!device||config.tools===true&&portal?.requireSSO===true)
        requireThat(!params.connections||withAccountEmail,'Connexions réservées au bureau de gestion.')
        try{report=await manage(config.measurements,{action:'measures',params,withAccountEmail})}
        catch{throw Error('Mesures indisponibles. Vérifiez la connexion et les droits sur le poste de mesure.')}
        const outdated='Mettez à jour le service de mesures de Bridget pour consulter cette vue.'
        requireThat(Number.isFinite(report?.now),outdated)
        if(params.limits&&!withAccountEmail&&Array.isArray(report.accounts)){
          const {placementsAvailable:_available,...rest}=report
          return {...rest,accounts:report.accounts.map(({email:_email,placements:_placements,...account})=>account)}
        }
        if(params.efficiency){
          requireThat(params.simulation?Number.isFinite(report.simulation?.simulated_api_usd):
            report.step===params.efficiency.step&&report.window_days===params.days&&Array.isArray(report.series)&&
            Number.isSafeInteger(report.kpis?.total_tasks),outdated)
          return report
        }
        if(params.fleet||params.limits)return report
        requireThat(Array.isArray(report.missions)&&Array.isArray(report.samples)&&
          report.missions.every(m=>typeof m?.id==='string')&&new Set(report.missions.map(m=>m.id)).size===report.missions.length,outdated)
        let links=null
        let refs=report.missions.map(({id,owner,child,parent,request,group})=>({id,owner,child,parent,request,group}))
        try{
          checkAnchors(refs)
          if(refs.length&&station&&station!==id){
            requireThat(canLink(config.peers?.find(p=>p.id===station)),'Ce poste ne peut pas recevoir les références.')
            const nonce=randomUUID()
            const names=await manage(station,{action:'anchorScope',nonce})
            refs=localReferences(nonce,names,refs)
          }
          links=refs.length?verifiedLinks(refs,await manage(station||id,{action:'anchors',refs})):new Map()
        }catch{/* Les mesures restent consultables sans le poste des échanges. */}
        const missions=report.missions.map(({owner:_owner,child:_child,request:_request,...m})=>({...m,link:links?.get(m.id)||null}))
        return {...report,missions,linksAvailable:links!==null}
      }finally{active--}
    }
    function invoke(q,device){
      checkRequest(q)
      if(q.name==='stations')return {...info(),...(device?{vault:config.tools===true&&portal?.requireSSO===true&&vault?{...vault.info,local:false}:undefined}:{}),...(device?{outboxOwner:device}:{})}
      if(q.name==='vault'){
        requireThat(vault,'Le coffre du Bureau est indisponible sur ce poste.')
        return vault.invoke(q,device)
      }
      if(q.name==='subscription'){
        requireThat(stationId(config.measurements)&&(!device||config.tools===true&&portal?.requireSSO===true&&id===config.measurements),
          'Ouvrez le bureau de gestion avec un appareil associé.')
        return manage(config.measurements,{action:'subscription',params:q.params,device:device||''})
      }
      if(q.name==='overview')return overview(q.station,q.params,device)
      // Les clients antérieurs désignent la destination par la route du portail.
      // Fixer cette valeur avant même la consultation d'une copie hors ligne.
      const target=q.station||id
      requireThat(!Object.hasOwn(q.params,'_expectedStation')||q.params._expectedStation===target,
        'Le poste demandé ne correspond plus au destinataire. Action annulée, rouvrez le fil.')
      if(q.name==='limitChange'){
        const {_expectedStation,...params}=q.params
        requireThat(!closing&&_expectedStation===target&&stationId(config.measurements)&&
          (!device||config.tools===true&&portal?.requireSSO===true&&id===config.measurements),
          'Ouvrez le bureau de gestion et vérifiez le poste choisi.')
        active++
        const manager=config.measurements
        return changeLimit({actor:JSON.stringify([id,device||null]),station:target,manager,params,
          inspect:selection=>invoke({name:'limitInfo',station:target,params:{...selection,_expectedStation:target}},device),
          manage:command=>{
            requireThat(!closing&&manager===config.measurements,'Vérifiez le poste de gestion avant de continuer.')
            return manage(manager,{action:'limitChange',params:command,device:device||''})
          }
        }).finally(()=>{active--})
      }
      if(q.name==='browserControl'){
        requireThat(!device&&!q.station,'Autorisez le navigateur sur le Mac.')
        return controls.set(q.params)
      }
      if(device&&deviceCommands.has(q.name)&&(!q.station||q.station===id)){
        const dest=q.params.station
        if(q.name==='devices')return service.commands.devices(device)
        if(dest&&dest!==id&&controls.proof(dest,device))
          return controls.request(dest,device,q.name,{...q.params,_expectedStation:dest})
        return service.commands[q.name](q.params)
      }
      if(q.name==='browserAccess'&&target===id)return {enabled:false,silenio:true}
      if(device&&target!==id&&(q.name==='browserAccess'||transferCommands.includes(q.name)||
        ['silenioSetKey','silenioClearKey'].includes(q.name)&&controls.proof(target,device))){
        return controls.request(target,device,q.name,{...q.params,_expectedStation:target})
      }
      q={...q,params:{...q.params,_expectedStation:target}}
      if(q.station&&q.station!==id){
        requireThat(mesh,'Poste inaccessible.')
        if(!device&&transferCommands.includes(q.name))return mesh.manage(q.station,{action:'control',name:q.name,params:q.params})
        return mesh.call(q.station,{name:q.name,params:q.params},device||'desktop',
          ()=>!closing&&(!device||Boolean(service.store.one('SELECT 1 FROM devices WHERE id=? AND expires>?',device,Date.now()))))
      }
      return rpc({...q,station:undefined},!!device,device)
    }
    sync=new ArchiveSync({archive:service.archive,dir,notify:()=>{
      emit({type:'incoming'})
      if(service.store.db.isOpen)service.actions.resumeWaiting(true)
    }})
    Object.assign(service.commands,{
      syncStatus:()=>sync.status(),
      syncControl:({action})=>sync.control(action),
      changes:()=>({revision}),
      hasTerminal:service.hasTerminal,
      devices:async(input)=>{
        const device=typeof input==='string'?input:null
        const stations=list()
        const entries=await Promise.all(stations.map(async row=>{
          try{
            if(device&&row.id!==id&&controls.proof(row.id,device)){
              const data=await controls.request(row.id,device,'devices',{_expectedStation:row.id})
              row.policy=data.policy
              return data.entries.map(item=>({...item,station:row.id,stationLabel:row.label}))
            }
            const entries=await manage(row.id,{action:'list'})
            if(row.origin)row.policy=await Promise.resolve().then(()=>manage(row.id,{action:'policy'})).catch(()=>null)
            return entries.map(item=>({...item,station:row.id,stationLabel:row.label,
              ...(!device&&row.id!==id&&item.canGrant?{control:controls.enabled(row.id,item.id)}:{})}))
          }catch{row.unavailable=true;return []}
        }))
        return {stations,devices:entries.flat(),incoming:mesh?.incoming?.(),unavailable:stations.filter(row=>row.unavailable).map(row=>row.label)}
      },
      devicePolicy:({station,value})=>manage(station,{action:'policy',value}),
      deviceCode:({station})=>manage(station,{action:'issue'}),
      deviceRevoke:({station,id})=>manage(station,{action:'revoke',id}),
      health:()=>({...info(),pilotReady:!!driver,busy:!!vault?.busy||!!navigation.sessions.size||!!service.busy()||!!transfer.pending.size||active>1}),
      windowClosed:()=>{vault?.forget();return service.closeTerminals()},
      vaultClosed:()=>{vault?.forget();return true}
    })
    function observePosts(requested,primary,send){
      // Une zone secondaire ne transporte ni contenu ni autorisation. Le client
      // relit le fil visible avec les droits de son appareil.
      const releases=[]
      for(const post of new Set(requested.slice(0,4))){
        if(post===primary||!list().some(p=>p.id===post))continue
        const update=event=>{
          if(!PEER_SAFE_EVENTS.has(event.type))return
          if(event.type==='terminal-change')return send({type:event.type,station:post})
          send({type:event.type==='peer-stream-down'?'peer-stream-down':'pane-change',station:post,
            ...(typeof event.thread==='string'?{thread:event.thread}:{})})
        }
        if(post===id){
          localListeners.add(update)
          releases.push(()=>localListeners.delete(update))
        }else if(mesh?.subscribeEvents){
          try{releases.push(mesh.subscribeEvents(post,update))}
          catch{update({type:'peer-stream-down'})}
        }
      }
      return ()=>{for(const stop of releases)stop()}
    }
    function subscribePortal({deviceId,station:target='',zones=[],send,close}){
      const wanted=target||id
      const isLocal=wanted===id
      if(!isLocal){
        requireThat(list().some(p=>p.id===wanted&&!p.local),'Poste inconnu.')
        requireThat(typeof mesh?.subscribeEvents==='function','Flux du poste distant indisponible.')
      }
      portalClosers.add(close)
      if(deviceId){
        let set=deviceClosers.get(deviceId)
        if(!set){set=new Set();deviceClosers.set(deviceId,set)}
        while(set.size>=MAX_STREAMS_PER_DEVICE){
          const oldest=set.values().next().value
          set.delete(oldest)
          oldest(false)
        }
        set.add(close)
      }
      const coalescer=createEventCoalescer(send,{delayMs:55})
      const deliver=ev=>coalescer.push(ev)
      let unsubInner
      if(isLocal){
        localListeners.add(deliver)
        send({type:'service-ready',station:id,revision})
        unsubInner=()=>localListeners.delete(deliver)
      }else{
        unsubInner=mesh.subscribeEvents(wanted,deliver)
      }
      const stopOthers=observePosts(zones,wanted,deliver)
      return ()=>{
        coalescer.close()
        stopOthers()
        portalClosers.delete(close)
        if(deviceId){
          const set=deviceClosers.get(deviceId)
          set?.delete(close)
          if(set&&!set.size)deviceClosers.delete(deviceId)
        }
        unsubInner?.()
      }
    }
    async function readPiece({project:projectId,file,station:target='',thumb=false,maxDim=384,device=''}){
      const wanted=target||id
      if(wanted===id){
        const p=service.store.must('projects',projectId)
        return service.workspace.pieceBinary(p,file,{thumb,maxDim})
      }
      requireThat(mesh&&list().some(p=>p.id===wanted&&!p.local),'Poste inaccessible.')
      if(thumb){
        // L'ancien appel pouvait renvoyer l'original. Un pair qui ne
        // connaît pas cette lecture stricte ne reçoit aucune autre demande.
        const row=await mesh.call(wanted,{name:'piecePreview',params:{id:projectId,file,maxDim,_expectedStation:wanted}},device||'desktop')
        requireThat(typeof row?.data==='string'&&row.data.length<48*1024,'Aperçu indisponible.')
        const bytes=Buffer.from(row.data,'base64')
        requireThat(bytes.length===row.size&&bytes.length<35*1024,'Aperçu incomplet.')
        return {name:row.name,mime:row.mime,size:bytes.length,digest:row.digest,thumb:Boolean(row.thumb),width:row.width||0,bytes}
      }
      const parts=[],hash=createHash('sha256')
      const changed='Original incomplet ou modifié. Vérifiez la pièce sur le poste du fil.'
      let offset=0,size=null,meta=null
      do{
        const row=await mesh.call(wanted,{name:'pieceData',params:{id:projectId,file,offset,_expectedStation:wanted}},device||'desktop')
        requireThat(typeof row?.data==='string'&&typeof row.name==='string'&&typeof row.mime==='string',changed)
        if(!meta){
          meta=row
          size=row.size??Buffer.byteLength(row.data,'base64')
          checkPieceSize(row.name,size,row.mime)
          requireThat(!row.mime.startsWith('image/')||/^[a-f0-9]{64}$/.test(row.digest),changed)
        }
        const length=row.offset===undefined?size:Math.min(size-offset,downloadSize)
        requireThat((row.offset??0)===offset&&(row.size??size)===size&&row.name===meta.name&&
          row.mime===meta.mime&&row.digest===meta.digest&&row.data.length===4*Math.ceil(length/3),changed)
        const chunk=Buffer.from(row.data,'base64')
        requireThat(chunk.length===length&&chunk.toString('base64')===row.data,changed)
        hash.update(chunk)
        parts.push(chunk)
        offset+=chunk.length
      }while(offset<size)
      requireThat(offset===size&&(meta.digest==null||hash.digest('hex')===meta.digest),changed)
      const bytes=Buffer.concat(parts)
      return {name:meta.name,mime:meta.mime,size:bytes.length,digest:meta.digest||'',thumb:false,width:0,bytes}
    }
    if(portal){
      const web=createPortal({...portal,label,devices,invoke,subscribe:subscribePortal,readPiece,tools:config.tools===true&&portal.requireSSO===true})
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
      if(req.method==='GET'&&(req.url==='/events'||req.url.startsWith('/events?zones='))){
        res.writeHead(200,{'Content-Type':'application/x-ndjson'})
        res.write(JSON.stringify({type:'service-ready'})+'\n')
        streams.add(res)
        const zones=new URL(req.url,'http://localhost').searchParams.get('zones')?.split(',')||[]
        const releaseZones=observePosts(zones,id,event=>{
          if(res.writableLength>4*1024*1024)res.destroy()
          else if(!res.destroyed)res.write(JSON.stringify(event)+'\n')
        })
        res.on('close',()=>{releaseZones();streams.delete(res)})
        return
      }
      if(req.method!=='POST'||req.url!=='/call')return json(res,404,{ok:false})
      readRequest(req,18*1024*1024).then(q=>invoke(q)).then(value=>json(res,200,{ok:true,value})).catch(e=>replyFailure(res,e))
    }))
    servers.push(server)
    await listen(server,socket)
    chmodSync(socket,0o600)
    const readReceipts=createReceiptReader()
    const recent=recentReceipts()
    function read(jobs,options){
      // Une lecture du registre par projet pour ce passage seulement.
      const pass=new Map()
      readReceipts(jobs,async j=>{
        if(closing||sync.checkpoint)return false
        const current=service.store.one('SELECT * FROM projects WHERE id=?',j.project)
        if(!current||!enabled(service.store,current,'bridget'))return false
        try{await service.actions.inspect(j.key,pass)}
        catch{return false}
      },options).catch(()=>{})
    }
    function checkRecent(){
      early=null
      if(closing)return
      const jobs=recent.take(performance.now(),sync.checkpoint?null:key=>service.store.one(
        'SELECT key,kind,phase,project,started,task FROM jobs WHERE key=?',key))
      if(jobs.length)read(jobs,{early:true})
      if(recent.size)early=setTimeout(checkRecent,75)
    }
    advance=key=>{
      if(closing)return
      recent.add(key,performance.now())
      if(!early)early=setTimeout(checkRecent,75)
      schedule(1500)
    }
    let due=Infinity
    function schedule(delay){
      const next=performance.now()+delay
      if(next>=due||closing)return
      clearTimeout(timer)
      due=next
      timer=setTimeout(inspect,delay)
    }
    function inspect(){
      due=Infinity
      if(closing)return
      if(sync.checkpoint){sync.checkpoint.then(inspect);return}
      const {store,bridge}=service
      const projects=store.all('SELECT * FROM projects').filter(p=>enabled(store,p,'bridget'))
      bridge.resumeInboxes(projects)
      service.actions.checkNoticeReceipts(projects).catch(()=>{})
      const available=new Set(projects.map(p=>p.id))
      const pending=store.receiptProjects().filter(j=>available.has(j.project))
      read(pending,{page:(...args)=>store.receiptPage(...args)})
      // Reprendre seulement les profils dont le dernier changement reste sans preuve.
      const dirty=store.all('SELECT DISTINCT project FROM profile_address_changes WHERE retry<=? OR attempt IS NOT ?',Date.now(),bridge.addressSession)
      for(const row of dirty){
        const p=projects.find(p=>p.id===row.project)
        if(p)bridge.syncAddresses(p).catch(()=>{})
      }
      schedule(pending.some(j=>j.fast)?1500:pending.length?4500:16000)
    }
    inspect()
    if(config.autoRetention!==false){
      const runIdle=()=>{
        if(closing||active>0||sync?.checkpoint||transfer?.pending?.size||!service?.store?.db?.isOpen)return
        const protectedPaths=new Set()
        try{
          for(const row of service.store.all("SELECT payload FROM jobs WHERE phase NOT IN ('finished','cancelled','refused','failed')")){
            for(const m of String(row.payload||'').matchAll(/piece-[a-f0-9]{64}-[a-f0-9-]{36}\.[a-z0-9]{1,6}/g))
              protectedPaths.add(m[0])
          }
        }catch{/* Conservation par défaut. */}
        service.workspace.delivery.clean(Date.now(),{protectedPaths}).catch(()=>{})
        runRetention(service.store,{reportOnly:true,cacheRoot:effectiveCacheRoot,isClosing:()=>closing,checkpoint:()=>sync?.checkpoint,
          isTransferActive:()=>Boolean(transfer?.pending?.size),tracer})
          .catch(()=>{/* Une interruption conserve la position du passage précédent. */})
      }
      retentionTimer=setTimeout(runIdle,25000)
      retentionTimer.unref?.()
      retentionInterval=setInterval(runIdle,6*3600*1000)
      retentionInterval.unref?.()
      // Restitution progressive des pages libres SQLite toutes les 2 minutes au repos (garde-fou WAL < 256 Mio).
      vacuumInterval=setInterval(()=>{
        if(closing||active>0||sync?.checkpoint||transfer?.pending?.size||!service?.store?.db?.isOpen)return
        try{
          const pageSize=service.store.db.prepare('PRAGMA page_size').get()?.page_size||4096
          const free=service.store.db.prepare('PRAGMA freelist_count').get()?.freelist_count||0
          if(free*pageSize>=16*1024*1024)reclaimFreePages(service.store,{maxPages:1024})
        }catch{/* Ignore si occupé. */}
      },120000)
      vacuumInterval.unref?.()
    }
    // Surveillant leger de boucle d'evenements : signale un gel court (> 750 ms) au plus une fois par minute.
    let stallLastTick=Date.now(),stallLastNotice=0
    stallInterval=setInterval(()=>{
      const now=Date.now()
      const lagMs=now-stallLastTick-1000
      stallLastTick=now
      if(closing||lagMs<750)return
      tracer.recordStall({lagMs,detectedAt:now})
      if(now-stallLastNotice>=60000){
        stallLastNotice=now
        emit({type:'host-stall',station:id,lagMs:Math.round(lagMs),detectedAt:now})
      }
    },1000)
    stallInterval.unref?.()
    return {service,sync,stop,invoke,emit,tracer,portal:servers.length>1?servers[0]:null,get treeSqlReads(){return treeSqlReads}}
  }catch(error){await stop();throw error}
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  process.umask(0o077)
  const dir=resolve(process.argv[2])
  const binary=join(dirnameOfServer(),'../../bridget-desktop-link')
  const resources=resolve(dirnameOfServer(),'../..')
  const voiceKit=resources.endsWith('/Contents/Resources')?macKit(resources):null
  const station=await startStation({dir,binary,voiceKit})
  for(const signal of ['SIGTERM','SIGINT'])process.once(signal,()=>station.stop().catch(()=>{process.exitCode=1}))
}
function dirnameOfServer(){return fileURLToPath(new URL('.',import.meta.url))}
