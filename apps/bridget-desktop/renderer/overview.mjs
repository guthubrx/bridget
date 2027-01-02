// Une seule fenêtre. L'espace de travail reste monté, y compris le terminal,
// la position du fil et la sélection du texte. Seule la destination est remplacée.
import { $,state as s,target,theme,api,register,go,saveForView,doAction,button,waiting,empty,errorHtml,dismiss,closeDialog } from './ui.mjs'
import {rememberPage} from './passage.mjs'
import { stations,browser,current,beginView,viewEpoch } from './client.mjs'
import { machineNames } from './subscriptions.mjs'
import { markWork } from './mission.mjs'
import { startActivity } from './activity.mjs'
import { startLimits } from './limits.mjs'
import { startUsage } from './usage.mjs'
import { favorite,returnPath } from './routes.mjs'
import { fit } from './layout.mjs'
import { navigation,header } from './navigation.mjs'

const titles={mission:'Mission',usage:'Consommation',activity:'Activité',attention:'À traiter',tools:'Outils'}
const loading=new Map()
const periods=new Map()
const revisitDelay=90000
let generation=0
let revision=0,work
let usageArea
const viewport=()=>!s.screen&&usageArea||$('#overview')
function mountUsage(entry){
  const area=entry.node
  area.className='usagePane'
  area.tabIndex=0
  let top=0
  entry.resume=()=>{
    if(usageArea===area)return
    usageArea=area
    if(!s.screen)doAction('paintOverview',{top})
  }
  entry.suspend=entry.close=()=>{
    if(usageArea!==area)return
    top=area.scrollTop
    usageArea=null
    if(!s.screen)revision++
  }
}
function locate(){
  const feed=$('.feed'),msg=$('#msg')
  return {top:feed.scrollTop,end:feed.scrollHeight-feed.clientHeight-feed.scrollTop<35,
    start:msg?.selectionStart,stop:msg?.selectionEnd,focus:document.activeElement}
}
let detachService
function unmount(){
  detachService?.()
  detachService=null
}
export function leaveOverview(){
  unmount()
  revision++
  const area=$('#overview')
  area.hidden=true
  area.replaceChildren()
  s.screen=null
  if(usageArea)doAction('paintOverview',{top:usageArea.scrollTop})
  s.mission=null
  $('.as-workspace-split').hidden=false
  $('#appShell').classList.remove('inOverview')
  fit()
  markWork()
  const feed=$('.feed')
  if(work)feed.scrollTop=work.end?feed.scrollHeight:work.top
}
async function returnToWork(){
  if(!s.screen)return
  leaveOverview()
  if(browser)rememberPage(s.f?.id,current?.id)
  navigation()
  header()
  const msg=$('#msg')
  if(msg&&work?.start!=null)msg.setSelectionRange(work.start,work.stop)
  const focus=work?.focus?.isConnected&&!work.focus.closest('[hidden],#appSidebar')?work.focus:msg||$('#find')
  focus?.focus({preventScroll:true})
}
function indexReport(report){
  const byId=new Map(),byThread=new Map(),byGroup=new Map()
  function add(map,key,m){
    if(!key)return
    if(!map.has(key))map.set(key,[])
    map.get(key).push(m)
  }
  for(const m of report.missions){
    byId.set(m.id,m)
    add(byThread,m.link?.thread,m)
    add(byGroup,m.group,m)
  }
  for(const sample of report.samples){
    const job=byId.get(sample.task)
    if(job)(job.samples??=[]).push(sample)
  }
  return {...report,byId,byThread,byGroup}
}
export function clearReports(){
  generation++
  loading.clear()
  periods.clear()
  s.report=s.fleet=s.quotas=s.quotaConnections=null
}

export function invalidateThreadReports(id){
  if([s.report,...periods.values()].some(report=>report?.byThread.has(id)))clearReports()
}

// Les quatre périodes restent en mémoire dans la fenêtre du poste courant.
// Une demande concurrente pour la même période partage la même réponse.
async function readReport({days=s.period,fleet=false,limits=false,connections=false,refresh=false}={}){
  const name=connections?'quotaConnections':fleet?'fleet':limits?'quotas':'report'
  const previous=fleet||limits?s[name]:periods.get(days)
  const deadline=fleet||limits?45000:revisitDelay
  if(!refresh&&previous?.loaded&&Date.now()-previous.loaded<deadline){
    if(name==='report'&&s.period===days)s.report=previous
    return previous
  }
  const epoch=generation
  const key=fleet||limits?name:days
  if(!loading.has(key)){
    const request=api.overview({days,fleet,refresh,...(limits?{limits:true}:{}),...(connections?{connections:true}:{})}).then(data=>{
      if(!data||!Number.isFinite(data.now)||limits&&!Array.isArray(data.accounts)||!fleet&&!limits&&(!Array.isArray(data.missions)||!Array.isArray(data.samples)))
        throw Error('Mettez à jour le service de mesures de Bridget pour consulter cette vue.')
      const result=fleet||limits?data:indexReport(data)
      result.loaded=result.linksAvailable===false?0:Date.now()
      if(epoch!==generation)throw Error('Le poste a changé d’état. Actualisez le relevé.')
      if(name==='report'){
        if(result.loaded)periods.set(days,result)
        else periods.delete(days)
      }
      if(name!=='report'||s.period===days)s[name]=result
      return result
    }).catch(error=>{
      if(epoch===generation){
        if(periods.get(days)===previous&&name==='report')periods.delete(days)
        if(s[name]===previous)s[name]=null
      }
      throw error
    }).finally(()=>{if(loading.get(key)===request)loading.delete(key)})
    loading.set(key,request)
  }
  return loading.get(key)
}
function failure(e){
  return '<div class="ovEmpty">'+errorHtml(e)+button('refreshOverview','RefreshCw','Réessayer',
    'Relire la source. Aucune commande ne sera répétée.','outlined')+'</div>'
}
async function paint({more=false,refresh=false,top=0,focus}={}){
  unmount()
  const screen=s.screen||(usageArea?'usage':null),area=viewport(),ticket=++revision
  if(!screen)return
  const active=()=>ticket===revision&&area===viewport()
  const put=html=>{if(active())area.innerHTML=html}
  const limits=screen==='usage'&&['limits','efficiency'].includes(s.usage.tab)
  const fleet=screen==='activity'&&['machines','incidents'].includes(s.activity.tab)
  const need=screen==='activity'||screen==='usage'&&!limits
  let data,problem
  if(screen==='attention'&&refresh&&!s.noTree&&!s.offline){
    await go('refresh')
    if(!active())return
  }
  if(need){
    if(!stations?.measurements){
      problem=empty('Mesures non configurées','Ce bureau reste utilisable. Ouvrez un poste relié au service de mesures pour consulter son activité.')
    }else{
      area.setAttribute('aria-busy','true')
      const timer=setTimeout(()=>put(waiting(fleet?'Lecture des machines et des incidents…':'Lecture des mesures et des reçus…')),100)
      try{data=await readReport({fleet,refresh})}
      catch(e){problem=failure(e)}
      finally{clearTimeout(timer)}
    }
  }
  if(!active())return
  const draw={mission:'drawMission',usage:'drawUsage',activity:'drawActivity',attention:'drawAttention',tools:'drawTools'}
  try{
    await go(draw[screen],{data,problem,put,active,area,refresh,more})
  }catch(e){put(failure(e))}
  if(!active())return
  area.removeAttribute('aria-busy')
  area.scrollTop=top
  if(focus)$(focus,area)?.focus({preventScroll:true})
}
async function destination(id,{top=0,mission=s.mission,standalone=false}={}){
  if(!Object.hasOwn(titles,id)||id==='mission'&&!mission)return
  if(!standalone&&id==='usage'&&s.f&&!s.compact&&!s.offline){
    closeDialog()
    dismiss()
    s.rail.basculerMobile(false)
    if(s.screen)await returnToWork()
    if(await go('openUsageTab'))return
  }
  const ticket=beginView()
  await saveForView(ticket)
  if(ticket!==viewEpoch)return
  if(!s.screen)work=locate()
  closeDialog()
  dismiss()
  s.rail.basculerMobile(false)
  s.returnScreen=null
  s.mission=id==='mission'?mission:null
  s.screen=id
  if(browser&&id!=='tools'&&id!=='mission')rememberPage(s.f?.id,current?.id,null,id)
  s.screenTitle=id==='mission'?s.mission.name:id==='tools'?s.toolTitle||titles.tools:titles[id]
  s.draftWarnings=null
  if(id!=='activity')s.activity.visible=null
  $('#appShell').classList.add('inOverview')
  $('.as-workspace-split').hidden=true
  const area=viewport()
  area.hidden=false
  area.replaceChildren()
  navigation()
  header()
  fit()
  area.focus({preventScroll:true})
  await paint({top})
}
async function visit({link,id,receipt,choose=false}){
  const last=s.screen&&{id:s.screen,title:s.screenTitle,top:viewport().scrollTop}
  const previous=s.returnScreen
  if(last)s.returnScreen=last
  try{
    await go('open',{id:link?.thread||id,link,keepReturn:true,receipt})
  }catch(e){s.returnScreen=previous;throw e}
  if(s.screen||s.f?.id!==(link?.thread||id))return
  if(!receipt&&choose&&target()?.kind!=='contact')await go('picker')
}
const toolLabels={fleet:'Gestion des machines',settings:'Réglages du service',activity:'Détail des missions',
  actions:'Vérifications du service',incidents:'Suivi des incidents',energy:'Prévisions et marges'}
async function manage(input){
  const q=input instanceof URLSearchParams?input:new URLSearchParams(typeof input==='string'?{view:input}:input)
  if(q.get('view')==='energy'&&q.get('tab')==='limits')return go('poolLimits')
  if(input==='energy')q.set('sub','trajectoires')
  if(['activity','fleet'].includes(q.get('view')))q.set('section','gestion')
  const path=returnPath(q)
  if(browser&&stations?.tools){
    const params=new URL(path,location.origin).searchParams
    const view=params.get('view')
    if(!Object.hasOwn(toolLabels,view))throw Error('Rubrique de gestion inconnue.')
    s.toolTitle=toolLabels[view]
    s.serviceParams=params
    if(s.screen!=='tools')s.toolBack=s.screen?{id:s.screen,title:s.screenTitle,top:viewport().scrollTop}:null
    return destination('tools')
  }
  if(!stations?.toolsOrigin)throw Error('Le poste de gestion n’est pas raccordé à ce bureau.')
  const url=new URL(path,stations.toolsOrigin)
  if(url.protocol!=='https:'||url.origin!==stations.toolsOrigin)throw Error('Adresse de gestion indisponible.')
  return api.external({url:url.href})
}
async function drawTools({area,put,active}){
  const back=s.toolBack
  put('<div class="ovTools"><div class="ovTop">'+
    button('backToSource','ArrowLeft',back?.title||'Conversations','Retrouver la sélection et les filtres.','small')+
    '<div class="ovFlex"><button type="button" class="bt small serviceSearch">Rechercher une action</button>'+
    '<button type="button" class="bt small outlined" id="refreshBtn">Actualiser</button></div></div>'+
    '<section class="serviceRoot" data-theme="'+(theme.etat().estSombre?'dark':'light')+'">'+waiting('Chargement…')+'</section></div>')
  const {mount}=await import('./vendor/service-controls.mjs')
  if(!active())return
  const root=$('.serviceRoot',area)
  const sync=()=>{root.dataset.theme=theme.etat().estSombre?'dark':'light'}
  const release=mount(root,s.serviceParams,(view,opts)=>doAction('manage',{view,...opts}),conn=>{
    if(conn?.account_email&&conn.machine_id&&conn.engine)
      window.bridgetAccountTarget={email:conn.account_email,machine:conn.machine_id,engine:conn.engine,action:'connecter'}
    doAction('poolLimits')
  })
  document.addEventListener('appearance',sync)
  detachService=()=>{document.removeEventListener('appearance',sync);release()}
}
function openFavorite(){
  if(!browser)return
  const p=new URLSearchParams(location.search)
  if(window.bridgetAccountTarget&&stations?.tools)return go('poolLimits')
  const dest=favorite(p)
  if(!dest)return
  if(dest.screen==='tools')return manage(p)
  if(dest.days)s.period=dest.days
  if(dest.tab)s[dest.screen].tab=dest.tab
  if(dest.screen==='usage'&&dest.tab==='limits'&&stations?.measurements)s.usage.scope='all'
  return destination(dest.screen,{standalone:true})
}
export function restoreDestination(){
  doAction('openFavorite')
}
export function startOverview(){
  machineNames(stations?.stations)
  document.addEventListener('appearance',()=>{
    if((s.screen==='usage'||!s.screen&&usageArea)&&s.usage.tab==='efficiency')doAction('paintOverview',{top:viewport().scrollTop})
  })
  startUsage()
  startLimits()
  startActivity()
  s.period=7
  s.usage={tab:'tokens',group:'model',filters:{},day:'',limit:12}
  s.activity={tab:'missions',filters:{},limit:40}
  register({
    destination,returnToWork,readReport,visit,paintOverview:paint,openFavorite,drawTools,manage,
    backToSource:()=>s.toolBack?destination(s.toolBack.id,{top:s.toolBack.top}):returnToWork(),
    returnScreen:()=>s.returnScreen&&destination(s.returnScreen.id,{top:s.returnScreen.top}),
    mountUsage,
    refreshOverview:()=>paint({refresh:true,top:viewport().scrollTop}),
    retryStation:()=>location.reload(),
    agentUsage(){
      if(!s.f)return
      Object.assign(s.usage,{tab:'tokens',filters:{agent:s.f.agent},day:'',limit:12})
      return destination('usage')
    }
  })
}
