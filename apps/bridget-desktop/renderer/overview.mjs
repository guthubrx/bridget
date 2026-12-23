// Une seule fenêtre. L'espace de travail reste monté, y compris le terminal,
// la position du fil et la sélection du texte. Seule la destination est remplacée.
import { $,state as s,esc,theme,api,register,go,doAction,button,waiting,empty,errorHtml,dismiss,closeDialog } from './ui.mjs'
import { stations,browser } from './client.mjs'
import { machineNames } from './subscriptions.mjs'
import { markWork } from './mission.mjs'
import { startActivity } from './activity.mjs'
import { startLimits } from './limits.mjs'
import { startUsage } from './usage.mjs'
import { favorite,toolPath } from './routes.mjs'
import { fit } from './layout.mjs'
import { navigation,header } from './navigation.mjs'

const titles={usage:'Consommation',activity:'Activité',attention:'À traiter',tools:'Outils'}
const loading=new Map()
const periods=new Map()
const revisitDelay=90000
let generation=0
let revision=0,work
const viewport=()=>$('#overview')
function locate(){
  const feed=$('.feed'),msg=$('#msg')
  return {top:feed.scrollTop,end:feed.scrollHeight-feed.clientHeight-feed.scrollTop<35,
    start:msg?.selectionStart,stop:msg?.selectionEnd,focus:document.activeElement}
}
export function leaveOverview(){
  revision++
  const area=viewport()
  area.hidden=true
  area.replaceChildren()
  s.screen=null
  s.pickerReturn=null
  s.limitSelection=null
  $('.as-workspace-split').hidden=false
  $('#appShell').classList.remove('inOverview')
  fit()
  markWork()
  const feed=$('.feed')
  if(work)feed.scrollTop=work.end?feed.scrollHeight:work.top
}
async function returnToWork(){
  if(!s.screen)return
  const picker=s.pickerReturn
  leaveOverview()
  navigation()
  header()
  const msg=$('#msg')
  if(msg&&work?.start!=null)msg.setSelectionRange(work.start,work.stop)
  const focus=work?.focus?.isConnected&&!work.focus.closest('[hidden],#appSidebar')?work.focus:msg||$('#find')
  focus?.focus({preventScroll:true})
  if(picker)await picker()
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
async function paint({refresh=false,top=0,focus}={}){
  const screen=s.screen,area=viewport(),ticket=++revision
  if(!screen)return
  const active=()=>ticket===revision&&s.screen===screen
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
  const draw={usage:'drawUsage',activity:'drawActivity',attention:'drawAttention',tools:'drawTools'}
  try{
    await go(draw[screen],{data,problem,put,active,area,refresh})
  }catch(e){put(failure(e))}
  if(!active())return
  area.removeAttribute('aria-busy')
  area.scrollTop=top
  if(focus)$(focus,area)?.focus({preventScroll:true})
}
async function destination(id,{top=0,picker=null}={}){
  if(!Object.hasOwn(titles,id))return
  if(s.sending)throw Error('Enregistrement de la demande en cours. Le fil reste ouvert.')
  await go('save')
  if(!s.screen)work=locate()
  closeDialog()
  dismiss()
  s.rail.basculerMobile(false)
  s.returnScreen=null
  s.screen=id
  s.screenTitle=id==='tools'?s.toolTitle||titles.tools:titles[id]
  if(picker)s.pickerReturn=picker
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
  if(!receipt&&choose)await go('picker')
}
const toolLabels={fleet:'Gestion des machines',settings:'Réglages du service',activity:'Détail des missions',
  actions:'Vérifications du service',incidents:'Suivi des incidents',energy:'Routage et abonnements'}
async function manage(input){
  const q=input instanceof URLSearchParams?input:new URLSearchParams(typeof input==='string'?{view:input}:input)
  if(input==='energy'&&s.usage.tab==='limits')q.set('tab','limits')
  q.set('theme',theme.etat().estSombre?'dark':'light')
  const path=toolPath(q)
  if(browser&&stations?.tools){
    s.toolTitle=toolLabels[new URL(path,location.origin).searchParams.get('view')]||'Outils de gestion'
    s.toolPath=path
    s.toolBack=s.screen&&s.screen!=='tools'?{id:s.screen,title:s.screenTitle,top:viewport().scrollTop}:null
    return destination('tools')
  }
  if(!stations?.toolsOrigin)throw Error('Le poste de gestion n’est pas raccordé à ce bureau.')
  const url=new URL(path,stations.toolsOrigin)
  if(url.protocol!=='https:'||url.origin!==stations.toolsOrigin)throw Error('Adresse de gestion indisponible.')
  if(browser||s.settingsOpen||s.prefs.externalLinks)return api.external({url:url.href})
  return go('link',url.href)
}
function drawTools({area,put}){
  const back=s.toolBack
  put('<div class="ovTools"><div class="ovTop">'+
    (back?button('backToSource','ArrowLeft',back.title,'Retrouver la sélection et les filtres.','small'):'')+
    '<a class="ovQuiet" target="_blank" rel="noopener noreferrer" href="'+esc(s.toolPath)+'">Ouvrir séparément ou se reconnecter</a></div>'+
    '<iframe title="'+esc(s.toolTitle)+'" referrerpolicy="same-origin"></iframe></div>')
  const frame=$('iframe',area)
  frame.onload=()=>{
    // Garder les contrôles et boîtes de confirmation du service. Dans le
    // bureau, une seule navigation principale accompagne l'outil spécialisé.
    const doc=frame.contentDocument
    if(!doc||!doc.getElementById('mainPane'))return
    const style=doc.createElement('style')
    style.textContent='#appShell{grid-template-columns: minmax(0,1fr)!important}#mainSidebar,#sidebarResizer,#mobileMenuBtn,#mobileNavBackdrop,#mainTopbar .hist-btns{display:none!important}#mainPane{grid-column:1!important;min-width:0!important}'
    doc.head.append(style)
  }
  frame.src=s.toolPath
}
function openFavorite(){
  if(!browser)return
  const p=new URLSearchParams(location.search)
  const dest=favorite(p)
  if(!dest)return
  if(dest.screen==='tools')return manage(p)
  if(dest.days)s.period=dest.days
  if(dest.tab)s[dest.screen].tab=dest.tab
  if(dest.screen==='usage'&&dest.tab==='limits'&&stations?.measurements)s.usage.scope='all'
  return destination(dest.screen)
}
export function restoreDestination(){
  doAction('openFavorite')
}
export function startOverview(){
  machineNames(stations?.stations)
  document.addEventListener('appearance',()=>{
    if(s.screen==='usage'&&s.usage.tab==='efficiency')doAction('paintOverview',{top:viewport().scrollTop})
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
    refreshOverview:()=>paint({refresh:true,top:viewport().scrollTop}),
    retryStation:()=>location.reload(),
    agentUsage(){
      if(!s.f)return
      Object.assign(s.usage,{tab:'tokens',filters:{agent:s.f.agent},day:'',limit:12})
      return destination('usage')
    }
  })
}
