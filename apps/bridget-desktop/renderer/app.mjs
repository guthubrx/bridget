import {refreshBatch,measureFrame} from './timings.mjs'
import { visibleThread,rememberThread,anticipated } from './tiles.mjs'
import { adoptThread,rememberTree } from './client.mjs'
import {activeTurn} from './turn-states.mjs'
import { startTypography } from './typography.mjs'
import {startDiffusion,sharing} from './diffusion.mjs'
import {startVault,vaultNotice} from './vault-ui.mjs'
import { finishSubmissions,$,api,state as s,project,agent,enabled,events,go,saveForView,doAction,register,registerLazy,fail,toast,closeDialog,dismiss,done,askDialog,dismissInterruptedRead } from './ui.mjs'
import {destinationOf,rememberPage} from './passage.mjs'
import { initialize,beginView,interruptedRead,lostPeer,viewEpoch,reloadWindow,limitedUntil,browser,current,stations,changeStation,firstThread,setReadOnly,setAsker,streamLive,beginWebBootstrap,takeBootTree,takeBootThread } from './client.mjs'
import { mount,saveView,fit } from './layout.mjs'
import { navigation,patchNavigationAgents,header,homeScreen,startNavigation,reveal,openingAgent,updateLinks } from './navigation.mjs'
import { latestDraft,mountComposer,clearEditor,controls,startComposer,reconcileDraft } from './composer.mjs'
import { startPicker } from './picker.mjs'
import { startConversation,renderConversation,refreshBranches,chunk,stopVoice } from './conversation.mjs'
import { startPanels,changeProject,leaveThread,renderPanel,restorePanels } from './panels.mjs'
import { startTransfers } from './transfer.mjs'
import { startHistory } from './history.mjs'
import { startSilenio } from './silenio-ui.mjs'
import { prepareWork,startMissions } from './mission.mjs'
import { startBranches } from './branches.mjs'
import { checkConnection,createReceiptReader } from './checks.mjs'
import { openOutbox,drainOutbox,resumeOutbox } from './outbox.mjs'
import { keepEdits } from './documents.mjs'
import { startMosaic,syncPanes,leavingPane,restorePosition,markVisible,panePage,tileEvent } from './mosaic.mjs'
import { startFollowVoice } from './follow-voice.mjs'
import { startCommandPalette } from './command-palette.mjs'
import { startThreadFind,closeThreadFind } from './thread-find.mjs'
import { applyTreeResponse,applyThreadResponse,readCachedTree,writeCachedTree,readCachedThread,writeCachedThread,terminalResume } from './read-cache.mjs'

let settingsMod=null,settingsLoading=null
function loadSettings(){
  if(settingsMod)return Promise.resolve(settingsMod)
  if(!settingsLoading)settingsLoading=import('./settings.mjs').then(m=>{
    settingsMod=m
    m.startSettings()
    return m
  }).finally(()=>{settingsLoading=null})
  return settingsLoading
}
let overviewMod=null,overviewLoading=null
function loadOverview(){
  if(overviewMod)return Promise.resolve(overviewMod)
  if(!overviewLoading)overviewLoading=import('./overview.mjs').then(m=>{
    overviewMod=m
    m.startOverview()
    return m
  }).finally(()=>{overviewLoading=null})
  return overviewLoading
}
const leaveOverview=()=>overviewMod?.leaveOverview?.()
const clearReports=()=>overviewMod?.clearReports?.()
const invalidateThreadReports=id=>overviewMod?.invalidateThreadReports?.(id)
function restoreDestination(){
  if(browser&&(location.search||window.bridgetAccountTarget))void loadOverview().then(m=>m.restoreDestination())
}
function registerLazyActions(){
  s.period=7
  s.usage={tab:'tokens',group:'model',filters:{},day:'',limit:12}
  s.activity={tab:'missions',filters:{},limit:40}
  registerLazy(loadSettings,['settings','projectMarks','settingsOverview','serviceView'])
  registerLazy(loadOverview,[
    'mountUsage','destination','returnToWork','readReport','visit','paintOverview','openFavorite','drawTools','manage',
    'backToSource','returnScreen','refreshOverview','retryStation','agentUsage',
    'drawUsage','usageFilters','clearUsage','usageTab','period',
    'drawLimits','adjustAccount','profileQuota','poolLimits',
    'drawActivity','drawAttention','activityFilters','jobSource','fixDraft','readQuestions','activityTab','activityHistory','moreMissions'
  ])
}

let refreshEpoch=0, reloadEpoch=0
let lastContact=Date.now()
function availability(time){
  // Une lecture commencée avant la coupure peut finir après le signal hors ligne.
  if(browser&&navigator.onLine===false)time||=lastContact
  if(!!time!==!!s.offline){
    s.online.clear()
    clearReports()
    s.pendingIssues=null
    s.quota=null
  }
  s.offline=time||null
  setReadOnly(s.offline)
  if(s.offline)dismissInterruptedRead()
  else lastContact=Date.now()
}
function markOffline(){
  availability(lastContact)
  controls()
  navigation()
  header()
}
async function refresh({keepRevision=false,forceFull=false}={}){
  const rev=++refreshEpoch
  const prevRevision=s.revision
  const sinceRevision=!forceFull&&s.revision&&Array.isArray(s.agents)&&s.agents.length?s.revision:undefined
  const treeBase=browser?{excludeArchived:true}:{}
  let resp=await api.tree(sinceRevision?{...treeBase,sinceRevision}:treeBase)
  if(rev!==refreshEpoch)return
  let applied=applyTreeResponse(s,resp)
  if(applied.applied==='mismatch'){
    resp=await api.tree(treeBase)
    if(rev!==refreshEpoch)return
    applied=applyTreeResponse(s,resp)
  }
  if(applied.applied==='unchanged'){
    if(!keepRevision&&applied.data?.revision)s.revision=applied.data.revision
    availability(s.f?.offline||null)
    if(!$('.as-nav-stack')?.childElementCount)navigation()
    header()
    controls()
    fit()
    return
  }
  const {view:_view,...tree}=applied.data
  Object.assign(s,tree)
  if(keepRevision&&prevRevision)s.revision=prevRevision
  if(browser&&stations?.outboxOwner&&current?.id&&!s.offline){
    void writeCachedTree(stations.outboxOwner,current.id,s)
  }
  availability(s.f?.offline||tree.offline)
  s.p=project(s.p?.id)||null
  for(const p of s.projects)if(!enabled('bridget',p)){s.children.delete(p.id);observed.delete(p.id);s.online.delete(p.id)}
  refreshChildren()
  const surgical=applied.applied==='delta'&&applied.meta&&
    applied.meta.changedFields.length===0&&
    applied.meta.changedCollections.length===1&&
    applied.meta.changedCollections[0]==='agents'&&
    !applied.meta.agentsStructural&&
    applied.meta.changedAgentIds.length>0&&
    applied.meta.changedAgentIds.length<=12
  if(!surgical||!patchNavigationAgents(applied.meta.changedAgentIds))navigation()
  header()
  controls()
  if(!s.f)homeScreen()
  fit()
}
// Une actualisation du même fil peut finir avant la lecture demandée au clic.
// Tant que le fil affiché ne change pas, elle doit demander la même page.
const pendingPages=new WeakMap()
async function reload({resetDraft=false,end=false,background=false,observed,waitingOffset,switching=false,projectChanged=false}={}){
  const before=s.f,epoch=viewEpoch,token=++reloadEpoch
  if(!before)return refresh()
  // Une actualisation peut commencer après le clic mais avant le changement
  // du fil à l'écran. Elle partage alors le même numéro de navigation.
  if(waitingOffset!==undefined)pendingPages.set(before,waitingOffset)
  const requestedPage=()=>pendingPages.get(before)??before.waitingPage?.offset??0
  const offset=requestedPage()
  const stale=()=>before!==s.f||epoch!==viewEpoch||token!==reloadEpoch&&(!resetDraft||offset!==requestedPage())
  const canDelta=!end&&!before.hasNewer&&!before.offline&&before.deltaDigests&&offset===(before.waitingPage?.offset??0)
  let raw,f
  try{
    raw=await api.thread({id:before.id,waitingOffset:offset,compactEvents:true,...(canDelta?{deltaFrom:before.deltaDigests}:{})})
    f=applyThreadResponse(before,raw)
    if(!f)f=await api.thread({id:before.id,waitingOffset:offset,compactEvents:true})
  }
  catch(error){
    if(stale())return
    pendingPages.delete(before)
    throw error
  }
  if(stale())return
  if(f?.id!==before.id||current?.id&&current.id!==f.hostStation)throw Error('Impossible de confirmer le poste de cette conversation.')
  if(raw?.unchanged===true&&!resetDraft){
    s.f=f
    const wasOffline=!!s.offline
    // Le poste a également confirmé la génération et les droits du fil.
    // Ne pas perdre cette confirmation quand il n’y a rien à redessiner.
    if(!wasOffline&&!document.hidden)rememberThread(f)
    availability(f.offline)
    if(sameTree(f)){
      // Le contenu peut être inchangé alors que le poste vient de revenir.
      const connectionChanged=wasOffline!==!!s.offline
      if(connectionChanged)navigation()
      if(switching||connectionChanged){
        if(projectChanged){updateLinks();refreshChildren()}
        header();controls();fit()
      }
      return
    }
    await refresh()
    return
  }
  if(before.generation!==f.generation){
    s.streams.clear()
  }else if(before.hasNewer&&!end){
    f.messages=before.messages
    f.jobs=before.jobs
    f.hasOlder=before.hasOlder
    f.hasNewer=true
  }else if(!end&&before.messages.length>60&&f.messages[0]){
    const first=f.messages[0]
    const older=before.messages.filter(m=>m.time<first.time||m.time===first.time&&m.id<first.id)
    const keys=new Set(older.map(m=>m.job))
    f.messages=older.concat(f.messages)
    f.jobs=f.jobs.concat(before.jobs.filter(j=>keys.has(j.key)&&!f.jobs.some(other=>other.key===j.key)))
    f.hasOlder=before.hasOlder
  }
  const changed=before.origin&&
    (before.messages.length!==f.messages.length||before.messages.some((m,i)=>{
      const next=f.messages[i]
      return m.id!==next.id||m.role!==next.role||m.meta?.turn!==next.meta?.turn||m.meta?.steps!==next.meta?.steps
    }))
  if(changed)invalidateThreadReports(f.id)
  if(before.openedMark===f.unread_mark&&before.openedMark)f.openedMark=before.openedMark
  s.f=f
  rememberThread(f)
  if(browser&&stations?.outboxOwner&&current?.id)void writeCachedThread(stations.outboxOwner,current.id,f)
  availability(f.offline)
  if(resetDraft)mountComposer()
  else reconcileDraft(f)
  // Le poste confirme si la liste déjà affichée reste à jour. Ne pas
  // reconstruire la colonne et les messages identiques après une bascule.
  const stable=switching&&sameTree(f)
  if(stable){
    if(projectChanged){updateLinks();refreshChildren()}
    header();controls();fit()
  }else await refresh()
  if(epoch!==viewEpoch||s.f!==f)return
  if(!stable||!sameThreadView(before,f))renderConversation({end})
  if(observed!==undefined&&!s.offline){
    const same=()=>s.f===f&&epoch===viewEpoch
    measureFrame('visual',observed,same)
    if(reconnected!==null){
      measureFrame('online',reconnected,same)
      reconnected=null
    }
  }
  markVisible()
  if(!background||changed||f.jobs.some(j=>j.task&&done(j)&&!before.jobs.some(k=>k.key===j.key&&done(k))))prepareWork()
  if(s.panel?.type==='receipts'){
    const current=j=>j.key===s.panel.id
    if(!background||JSON.stringify(before.jobs.find(current))!==JSON.stringify(f.jobs.find(current)))await renderPanel()
  }
}
function sameThreadView(a,b){
  if(!a||!b)return false
  if(a.id!==b.id)return false
  if(a.deltaDigests&&b.deltaDigests){
    return a.deltaDigests.lastMessageId===b.deltaDigests.lastMessageId&&
      a.deltaDigests.messageCount===b.deltaDigests.messageCount&&
      a.deltaDigests.prefixDigest===b.deltaDigests.prefixDigest&&
      a.deltaDigests.jobsDigest===b.deltaDigests.jobsDigest&&
      a.deltaDigests.metaDigest===b.deltaDigests.metaDigest
  }
  const strip=row=>{
    const {treeRevision:_tr,waitingPage:_wp,deltaDigests:_dd,...rest}=row
    return rest
  }
  return JSON.stringify(strip(a))===JSON.stringify(strip(b))
}
function sameTree(f){
  return !!f?.treeRevision&&f.treeRevision===s.revision&&!s.offline&&!f.offline&&
    !f.unread?.length&&!f.unseenReply&&!f.unread_mark&&agent(f.agent)?.latest===f.id
}
async function selectView(request){
  const opened=performance.now()
  if(!request.id)keepEdits(null)
  // Réserver le choix dès le clic, avant la sauvegarde du brouillon.
  const ticket=beginView()
  const finish=openingAgent(request.fromAgent,ticket)
  try{await showView(request,ticket,finish,opened)}
  finally{finish()}
}
async function showView({id,index,home,link,fromHistory,keepReturn,receipt,passage,restoring=false,layout,fromAgent,ready},ticket,finish,opened){
  reconnected=null
  await saveForView(ticket)
  if(ticket!==viewEpoch)return
  const visible=id&&(layout||fromAgent||fromHistory)&&id!==s.f?.id&&!link&&!passage&&!restoring&&!receipt&&visibleThread(id)
  const early=!visible&&id&&(fromAgent||layout)&&!link&&!passage&&!restoring&&!receipt&&anticipated(id)
  const prepared=early&&await early
  if(ticket!==viewEpoch)return
  let f=visible||prepared?adoptThread(visible||prepared):null
  let fromIdbCache=false,fromBoot=false
  if(!f&&id&&!link&&!passage){
    const bootedThread=takeBootThread(id)
    if(bootedThread&&(!fromAgent||bootedThread.agent===fromAgent)){
      f=adoptThread(bootedThread)
      fromBoot=true
    }
  }
  if(!f&&id&&browser&&!link&&!passage&&!restoring&&!receipt&&stations?.outboxOwner&&current?.id){
    const cached=await readCachedThread(stations.outboxOwner,current.id,id)
    if(ticket!==viewEpoch)return
    if(cached&&cached.id===id&&(!fromAgent||cached.agent===fromAgent)&&(!current?.id||cached.hostStation===current.id)&&
      !cached.archived&&agent(cached.agent)?.generation===cached.generation){
      f=adoptThread(cached)
      fromIdbCache=true
    }
  }
  if(!f&&id){
    const reqParams={id,restoring,compactEvents:true,terminal:true,...(link||passage?{around:link?.message||passage||null}:panePage(id))}
    if(!reqParams.around&&!reqParams.before){
      const target=agent(fromAgent)||s.agents.find(a=>a.latest===id)
      if(target?.kind==='contact'){
        reqParams.terminalResume=await terminalResume(browser?stations?.outboxOwner:'local',current?.id,id,target)
        if(ticket!==viewEpoch)return
      }
    }
    try{f=await api.thread(reqParams)}
    catch(err){
      if(browser&&!link&&!passage&&stations?.outboxOwner&&current?.id){
        const cached=await readCachedThread(stations.outboxOwner,current.id,id)
        if(cached)f={...cached,offline:Date.now()}
      }
      if(!f)throw err
    }
  }
  if(ticket!==viewEpoch)return
  if(restoring&&f?.missing&&f.id===id){
    if(browser)history.replaceState(null,'',location.pathname+location.search)
    await selectView({home:s.view.project||s.projects[0]?.id})
    return
  }
  if(id&&(!f||f.id!==id||fromAgent&&f.agent!==fromAgent||current?.id&&current.id!==f.hostStation))throw Error('Ce fil ne correspond plus au poste choisi.')
  if(link&&(!f||f.offline||f.id!==link.thread||f.agent!==link.agent||f.archived||f.custody!=='active'||
    f.generation!==link.generation||link.target&&f.target!==link.target||
    link.version!=null&&f.version!==link.version||link.turn&&link.focus!==f.passage||link.message&&!f.messages.some(m=>m.id===link.message&&
      (!link.turn||m.meta?.turn===link.turn&&!m.meta?.inherited)&&(!link.job||m.job===link.job)&&
      (link.focus!=='work'||m.meta?.steps>0)&&(link.focus!=='question'||m.role==='user'))))
    throw Error('Ce passage n’est plus disponible sur ce poste. Actualisez les mesures.')
  // Le deuxième clic peut déjà avoir lancé le renommage dans la colonne
  // quand la sauvegarde du brouillon ou la relecture du poste se termine.
  const focusDraft=()=>{
    if(!document.activeElement?.matches('.inlineName'))$('#msg')?.focus({preventScroll:true})
  }
  const next=project(f?.project||home)
  // Un passage retrouvé dans les messages peut appartenir à un agent caché
  // dans plusieurs groupes repliés. Ouvrir seulement son chemin.
  const found=f&&(fromAgent||link||fromHistory||$('#find').value.trim())&&agent(f.agent)
  if(found&&next)await reveal(next,found.groupId,found.id)
  // Une frappe ou un dépôt peut arriver pendant la lecture du fil suivant.
  await saveForView(ticket)
  if(ticket!==viewEpoch)return
  if(layout||!id)keepEdits(layout||null)
  const priorId=s.f?.id
  const projectChanged=s.p?.id!==next?.id
  const switching=!!(fromAgent||layout)&&!!next&&!s.screen&&!s.panel&&
    !restoring&&!passage&&!link&&!receipt&&!$('#find').value&&!s.offline
  latestDraft(f)
  leavingPane()
  // Un lien ouvre le passage vérifié. Retirer le reçu précédent avant de
  // réafficher le fil, même si les deux demandes partagent un onglet.
  if(receipt||link&&['receipts','measure'].includes(s.panel?.type)){
    s.panel=null
    $('#page').replaceChildren()
  }
  if(s.screen)leaveOverview()
  if(!keepReturn)s.returnScreen=null
  if(projectChanged)changeProject()
  if(s.f?.id!==f?.id){
    leaveThread()
    $('.feed').replaceChildren()
    stopVoice()
  }
  closeDialog()
  dismiss()
  if($('#appSidebar')?.classList.contains('is-mobile-open'))s.rail.basculerMobile(false)
  clearEditor()
  s.p=next||null
  s.f=f
  if(!visible&&!passage&&!link)rememberThread(f)
  if(f&&browser&&stations?.outboxOwner&&current?.id&&!passage&&!link)void writeCachedThread(stations.outboxOwner,current.id,f)
  // Une restauration ou un rafraîchissement ne consomme pas le rappel manuel.
  if(f&&!restoring&&f.unread_mark)f.openedMark=f.unread_mark
  syncPanes(layout,restoring,priorId)
  availability(f?.offline||s.offline)
  s.termFull=false
  s.wide=false
  $('#find').value=''
  finish()
  if(f){
    if(index!=null)s.index=index
    else if(s.trail[s.index]!==id){
      s.trail=s.trail.slice(0,s.index+1).concat(id).slice(-100)
      s.index=s.trail.length-1
    }
    // Le fil vérifié, le titre et la ligne changent dans le même rendu,
    // avant la lecture de l'ensemble des agents et l'enregistrement de la vue.
    header()
    mountComposer({initial:true})
    if(!restoring&&!receipt&&!link&&!passage){
      focusDraft()
      if(layout)ready?.()
    }
    if(link?.message||passage)await go('showPassage',link?.message||passage,link?.focus)
    else {
      renderConversation({end:true,keepScroll:true,retained:!!visible})
      restorePosition()
      if(!restoring&&!f.offline)measureFrame('open',opened,()=>s.f===f&&ticket===viewEpoch)
    }
    prepareWork()
  }else homeScreen()
  // Le fil vient d'être lu et affiché. Une coupure pendant la relecture
  // de la colonne ou l'enregistrement de la vue ne doit plus le fermer.
  try{
    if(visible||fromIdbCache)await reload({background:true,switching,projectChanged})
    else if((switching&&!prepared||fromBoot)&&sameTree(f)){
      if(projectChanged||fromBoot){updateLinks();refreshChildren()}
      if(fromBoot||!$('.as-nav-stack')?.childElementCount)navigation()
      controls();fit()
    }
    else await refresh()
  }
  catch(error){
    if(ticket!==viewEpoch)return
    if(!browser||!f||s.f!==f||error.code!==interruptedRead||
      error.status&&![502,503,504].includes(error.status))throw error
    markOffline()
    fit()
  }
  if(ticket!==viewEpoch)return
  if(f&&!$('#find').value){
    const list=$('.as-nav-stack'),row=$('[aria-current="true"]',list)?.getBoundingClientRect()
    const area=list.getBoundingClientRect()
    if(row&&(row.top<area.top||row.bottom>area.bottom))list.scrollTop+=row.top-area.top-(area.height-row.height)/2
  }
  // Le volet demandé enregistre déjà la vue et relit le reçu. Rafraîchir
  // aussi l’onglet précédent remplacerait brièvement le reçu déjà affiché.
  if(receipt&&!s.screen)await go('panel',receipt)
  else{
    if(s.panel&&['kairn','files','receipts','alerts'].includes(s.panel.type))renderPanel().catch(fail)
    try{await saveView()}
    catch(error){
      if(ticket!==viewEpoch)return
      if(!browser||!f||s.f!==f||!error.transportInterrupted)throw error
      markOffline()
    }
  }
  if(ticket!==viewEpoch||s.screen)return
  if(browser&&f&&!restoring)rememberPage(f.id,current?.id,passage||link?.message)
  if(!layout||restoring)focusDraft()
  if(enabled('bridget')&&s.p)checkConnection(s,api,s.p.id)
}

const observed=new Map()
let rolesAt=0
function refreshRoles(){
  if(s.stopping||s.offline||Date.now()-rolesAt<60000)return
  rolesAt=Date.now()
  go('loadAdvisors').catch(()=>{})
}
async function refreshChildren({force=false}={}){
  refreshRoles()
  const p=s.p
  if(!enabled('bridget',p)||!p||s.stopping||s.offline||document.hidden)return
  const time=Date.now()
  const minInterval=browser&&streamLive()?90000:20000
  if(!force&&time-(observed.get(p.id)||0)<minInterval)return
  observed.set(p.id,time)
  const rows=await api.subagents({id:p.id}).catch(()=>[])
  if(observed.get(p.id)!==time||s.stopping||!enabled('bridget',project(p.id)))return
  const before=s.children.get(p.id)||[]
  s.children.set(p.id,rows)
  refreshBranches()
  const labels=values=>values.map(({id,agent,address,linked,name,phase,waitingForChildren})=>[id,agent,address,linked,name,phase,waitingForChildren])
  if(JSON.stringify(labels(before))!==JSON.stringify(labels(rows))&&!$('#find').value)navigation()
}
const readReceipts=createReceiptReader()
function flushOutbox(){
  if(!browser)return
  drainOutbox(row=>api.queueOffline(row),(accepted,warning)=>{
    if(warning)toast('Seuil de la file dépassé. Message enregistré en attente.')
    if(accepted)changed({type:'remote-change'})
    else renderConversation()
  },()=>!document.hidden&&!s.sending&&!s.offline&&!s.stopping&&limitedUntil<=Date.now()).catch(fail)
}
let pollTimer=null
function schedulePoll(ms){
  clearTimeout(pollTimer)
  if(!s.stopping)pollTimer=setTimeout(poll,Math.max(50,ms))
}
function poll(){
  clearTimeout(pollTimer)
  if(s.stopping)return
  if(limitedUntil>Date.now()){
    schedulePoll(limitedUntil-Date.now())
    return
  }
  if(document.hidden){
    if(browser&&streamLive()&&!s.offline)return
    schedulePoll(15000)
    return
  }
  if(stations){
    // Quand le flux temps réel (WS ou SSE) est sain en navigateur, supprimer le polling périodique
    // toutes les 15-20 s ; garder un filet de sécurité discret à 120 s.
    if(browser&&streamLive()&&!s.offline){
      flushOutbox()
      schedulePoll(120000)
      return
    }
    refreshChildren()
    if(!s.sending)api.changes().then(v=>{
      if(s.noTree){location.reload();return}
      if(v.revision!==s.revision||s.offline||limitedUntil>lastContact)changed({type:'remote-change'})
      else lastContact=Date.now()
      flushOutbox()
    }).catch(error=>{
      if(error.status===429)return fail(error)
      if(s.offline)return
      markOffline()
      if(s.screen&&s.screen!=='tools')doAction('paintOverview',{top:$('#overview').scrollTop})
    })
    const live=s.f?.messages.some(m=>activeTurn(m.meta?.status))||s.f?.jobs.some(j=>!done(j)&&Date.now()-j.started<10*60000)
    schedulePoll(live?700:2500)
    return
  }
  refreshChildren()
  const jobs=s.jobs.filter(j=>j.kind!=='local'&&enabled('bridget',project(j.project))&&j.phase!=='emitted')
  readReceipts(jobs,async j=>{
    if(s.stopping||!enabled('bridget',project(j.project)))return false
    // Un reçu peut être lu sur disque sans avoir ouvert la liaison.
    try{await api.inspect({key:j.key})}
    catch{return false}
  }).catch(fail)
  schedulePoll(jobs.length?5500:11000)
}
let reconnected=null
const requestUpdate=refreshBatch(async({thread,start})=>{
  try{
    if(s.sending)await s.sending
    if(s.stopping)return
    const pending=JSON.stringify(s.jobs),wasOffline=!!s.offline
    if(thread||!s.f)await reload({background:true,observed:start})
    else await refresh({keepRevision:true})
    if(wasOffline&&!s.offline){resumeOutbox();flushOutbox()}
    const retry=wasOffline&&!s.offline&&s.screen&&s.screen!=='tools'
    const live=s.screen==='attention'||s.screen==='activity'&&s.activity.tab==='missions'
    if(!s.settingsOpen&&!$('#modal')&&!$('#popup')&&(retry||live&&pending!==JSON.stringify(s.jobs)))
      await go('paintOverview',{top:$('#overview').scrollTop})
  }catch(error){
    if(error.code!==interruptedRead&&!lostPeer(error))return fail(error)
    markOffline()
    schedulePoll(700)
  }
})
function changed(e){
  if(s.stopping)return
  if(e?.type==='job'&&done(e))s.streams.delete(e.key)
  requestUpdate(!s.f||!e?.thread||s.f.id===e.thread)
}
let lastStallToastAt=0
async function incoming(e){
  if(e?.type==='terminal-change'){
    for(const panel of document.querySelectorAll('.contactHistory')){
      if(panel.dataset.contact===e.contact||!e.contact&&e.station)panel.dispatchEvent(new Event('terminal-refresh'))
    }
    return
  }
  if(e?.type==='vault-request')return vaultNotice()
  if(sharing()&&['shortcut','open-thread'].includes(e?.type))return
  tileEvent(e)
  if(e?.type==='stream-disconnected'){schedulePoll(120);return}
  if(e?.type==='stream-resumed'){
    if(!e.gap&&!s.offline&&streamLive()){
      lastContact=Date.now()
      schedulePoll(browser&&streamLive()?120000:1200)
      return
    }
    changed({type:'remote-change'})
    return
  }
  if(e?.type==='host-stall'){
    if(Date.now()-lastStallToastAt>=60000){
      lastStallToastAt=Date.now()
      const sec=Math.max(1,Math.round((Number(e.lagMs)||1000)/100)/10)
      const label=current?.label||e.station||'Ce poste'
      toast(label+' a été brièvement ralenti ('+sec.toLocaleString('fr-FR')+' s).')
    }
    return
  }
  if(e?.station&&current?.id&&e.station!==current.id)return
  if(!browser&&current&&!current.local&&!e?.station&&!['closing','shortcut','service-ready','confirmed','terminal','terminal-exit','url'].includes(e.type))return
  if(e.type==='service-ready')s.online.clear()
  if(e.type==='closing'){
    s.stopping=true
    try{
      keepEdits(null)
      await finishSubmissions()
      await go('save')
      await saveView()
      await api.closeReady()
    }catch(error){s.stopping=false;fail(error);await api.closeReady({error:true})}
  }else if(e.type==='shortcut'){
    if($('#modal')||s.settingsOpen)return
    if(['files','diff'].includes(e.action))doAction('panel',e.action)
    else doAction(e.action)
  }else if(e.type==='chunk')chunk(e)
  else if(['job','incoming','text','remote-change','changed','service-ready','pane-change'].includes(e.type))changed(e)
  else if(e.type==='open-thread')await go('open',e.id)
  else if(e.type==='issue'){
    if(lostPeer(e.message)){markOffline();schedulePoll(700)}
    else fail(e.message)
  }
  else document.dispatchEvent(new CustomEvent('native',{detail:e}))
}
async function start(){
  startTypography()
  setAsker(askDialog,()=>s.prefs?.confirmStop===true)
  if(browser){
    const earlyRoute=destinationOf(location.hash)
    const earlyStation=earlyRoute?.post||sessionStorage.getItem('bridget.poste')||''
    const earlyThread=earlyRoute?.id||''
    beginWebBootstrap({station:earlyStation,thread:earlyThread,excludeArchived:true})
  }
  await initialize()
  if(browser)openOutbox(stations?.outboxOwner,current?.id)
  let hydratedTree=false
  if(browser&&stations?.outboxOwner&&current?.id){
    const cachedTree=await readCachedTree(stations.outboxOwner,current.id)
    if(cachedTree&&Array.isArray(cachedTree.agents)){
      Object.assign(s,cachedTree)
      rememberTree(cachedTree)
      hydratedTree=true
    }
  }
  try{
    const bootedTree=takeBootTree()
    const treeBase=browser?{excludeArchived:true}:{}
    const resp=bootedTree||await api.tree(hydratedTree&&s.revision?{...treeBase,sinceRevision:s.revision}:treeBase)
    const applied=applyTreeResponse(s,resp)
    if(applied.applied==='mismatch'){
      Object.assign(s,await api.tree(treeBase))
    }else if(applied.applied==='delta'||applied.applied==='full'){
      Object.assign(s,applied.data)
    }else if(applied.applied==='unchanged'&&applied.data?.revision){
      s.revision=applied.data.revision
    }
    if(browser&&stations?.outboxOwner&&current?.id&&!s.offline){
      void writeCachedTree(stations.outboxOwner,current.id,s)
    }
  }
  catch(e){
    if(hydratedTree){
      s.offline=Date.now()
    }else{
      if(!stations?.measurements||current?.local)throw e
      s.noTree=true
      s.offline=Date.now()
    }
  }
  availability(s.offline)
  const initial={...s.view}
  events()
  register({header,refresh,reload,async station(id){
    const turn=beginView()
    await finishSubmissions()
    if(turn!==viewEpoch)return
    if(current?.id===id){closeDialog();return}
    if(!s.offline)await saveView()
    await go('save')
    if(turn===viewEpoch&&!s.sending)changeStation(id)
  },open:(q,el)=>selectView(typeof q==='string'?{id:q,fromHistory:Boolean(el?.closest?.('#modal .results')&&!el.hasAttribute('data-archived'))}:q),home:home=>selectView({home})})
  startVault()
  await startDiffusion()
  startPicker()
  startComposer()
  startConversation()
  startBranches()
  mount()
  startMosaic()
  startNavigation()
  startCommandPalette()
  startThreadFind()
  startPanels()
  registerLazyActions()
  startSilenio()
  startHistory()
  startTransfers()
  startMissions()
  if(browser)window.addEventListener('offline',markOffline)
  api.listen(e=>incoming(e).catch(fail))
  const route=browser&&destinationOf(location.hash)
  const id=route?.id||firstThread()||initial.thread
  if(s.noTree){navigation();header();homeScreen();fit()}
  else{
    navigation()
    if(id){
      await selectView({id,passage:route?.message,restoring:true})
      if(browser&&s.f?.id===id&&!route&&!location.search)rememberPage(id,current?.id,null,null,true)
    }
    else await selectView({home:initial.project||s.projects[0]?.id})
    await restorePanels(initial)
  }
  if(route?.screen)await go('destination',route.screen)
  else if(!route)restoreDestination()
  if(browser)window.addEventListener('popstate',()=>{
    const page=destinationOf(location.hash)
    if(!page||page.post&&page.post!==current?.id){
      const turn=beginView()
      finishSubmissions().then(()=>saveForView(turn)).then(()=>{
        if(turn===viewEpoch&&!s.sending)reloadWindow()
      }).catch(e=>{if(turn===viewEpoch)rememberPage(s.f?.id,current?.id,null,s.screen,true);fail(e)})
      return
    }
    selectView({...page,passage:page.message,restoring:true}).then(()=>{
      if(page.screen&&s.f?.id===page.id)return go('destination',page.screen)
    }).catch(fail)
  })
  document.addEventListener('keydown',e=>{
    if(!e.defaultPrevented&&e.key==='Escape'&&!s.settingsOpen&&!$('#modal')&&!$('#popup')){
      if($('.threadFindBar')){closeThreadFind();$('#msg')?.focus();return}
      if(s.screen)doAction('returnToWork')
      else if(s.returnScreen)doAction('returnScreen')
      else if(s.termFull)doAction('expandTerminal')
      else if(s.panel)doAction('closePanel')
      else $('#msg')?.focus()
    }
  })
  document.addEventListener('visibilitychange',()=>{
    if(!document.hidden){
      if(!s.screen&&!s.offline){
        if(s.f)reload({background:true}).catch(fail)
        else refresh().catch(fail)
      }
      schedulePoll(browser&&streamLive()?120000:1200)
    }
  })
  if(browser){
    window.addEventListener('storage',e=>{if(e.key?.startsWith('bridget.envois.'))renderConversation()})
    window.addEventListener('pagehide',()=>go('save').catch(fail))
    window.addEventListener('online',()=>{
      reconnected=s.f&&!document.hidden?performance.now():null
      schedulePoll(100)
      changed({type:'remote-change'})
    })
  }
  await api.ready()
  flushOutbox()
  startFollowVoice()
  schedulePoll(1200)
}
start().catch(e=>{
  console.error(e)
  const root=$('#app')
  root.className='lockedScreen'
  const title=document.createElement('h1'),message=document.createElement('p'),reload=document.createElement('button')
  title.textContent='Bureau inaccessible'
  message.textContent=e.message
  if(browser&&e.status===429){
    title.textContent='Reprise de la lecture dans un instant'
    message.setAttribute('role','status')
    root.replaceChildren(title,message)
    setTimeout(()=>location.reload(),Math.max(0,limitedUntil-Date.now()))
    return
  }
  reload.textContent='Actualiser'
  reload.onclick=()=>location.reload()
  root.replaceChildren(title,message,reload)
  if(browser&&destinationOf(location.hash)){
    const home=document.createElement('button')
    home.textContent='Revenir aux conversations'
    home.onclick=()=>{history.replaceState(null,'',location.pathname);location.reload()}
    root.append(home)
  }
  for(const item of stations?.stations||[])if(current?.id!==item.id){
    const button=document.createElement('button')
    button.textContent='Ouvrir '+item.label
    button.onclick=()=>changeStation(item.id)
    root.append(button)
  }
})
