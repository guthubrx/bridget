import {discussionList,pinnedDiscussionsList,startDiscussions} from './agent-discussions.mjs'
import {projectDialog} from './project-dialog.mjs'
import {checkInstructions} from './text-size.mjs'
import {messageLabel} from './message-state.mjs'
import {inlineNames} from './inline-name.mjs'
import {destination,anticipate} from './tiles.mjs'
import {vaultButtons} from './vault-ui.mjs'
import { agentBody,rowData,previewAgents,agentState } from './agent-peek.mjs'
import { ancestry, projectOf } from './identity.mjs'
import { emblem,loadMarks } from './project-marks.mjs'
import { follows } from './follow-voice.mjs'
import { projectAt,peerTree,changeStation,beginView,viewEpoch } from './client.mjs'
import { attentionJobs } from './worklist.mjs'
import { $, all, api, state as s, storage, project, businessProject, group, label, agent, enabled, fold, esc, stamp, avatar, icon, button, menuAction as item, register, go, saveForView, finishSubmissions, doAction,
  popup,dismiss, askDialog,dialog, closeDialog, formDialog, select, input, area, check, submit, actForm, toast, note, errorHtml, waiting, empty, theme, fail, done } from './ui.mjs'
import { fit,saveView } from './layout.mjs'
import { browser,stations,current as stationNow,remote,streamLive } from './client.mjs'
import { writeCachedThread } from './read-cache.mjs'
import { moving,canTransfer,transferText } from './transfer.mjs'
import { mark } from './mark.mjs'
import { labelPath,descendantsOf,containerItems,computeInsertList,computeRangeSelection,attachSidebarDnd } from './sidebar-dnd.mjs'
import { silenioDetected } from './silenio-ui.mjs'
import { updateRows,resetRows,invalidateRowContaining } from './feed.mjs'
import { missionGroups,headingLists,primaryGroups,threadActivity,readingScopes,matchesActivity } from './sidebar-state.mjs'

const nav=()=>$('.as-nav-stack')
// Un rafraîchissement entre l’appui et le relâchement annulerait le clic
// en remplaçant le bouton. Conserver chaque zone tant qu’elle reste identique.
const rendered=new WeakMap()
let navDirectDraw=false
let lastNavPartsSig=''
let lastVisibleAgent
function draw(host,html){
  if(rendered.get(host)===html){
    if(host===nav())syncSelection()
    return false
  }
  resetRows(host)
  host.innerHTML=html
  rendered.set(host,html)
  if(host===nav()){
    navDirectDraw=true
    lastNavPartsSig=''
    refreshCards()
  }
  return true
}
let navViewPref=null // 'labels' | 'projects' | null (auto)
let onlyPinned=false
let quickOpen=true
let snoozedOpen=false,snoozeTimer
let settledOpen=false
let archivedOpen=false,archivedRows=[],archivedNext=null,archivedLoading=false,archivedStation=''
let ungroupedOpen=null // null = auto (replié dès qu'au moins un agent est classé)
let undoArchiveState=null // { threadId, title, timer }
const selectedIds=new Set()
const selectedFrom=new Map()
let selectionAnchor=null

const hasLabels=()=>Array.isArray(s.labels)&&s.labels.length>0
const activeNavMode=()=>navViewPref||(hasLabels()?'labels':'projects')
const sidebarMemory=()=>storage('classement.'+(stations?.outboxOwner||'local')+'.'+(stationNow?.id||'ici'))
// Les replis d'un navigateur ne modifient pas les préférences du poste consulté.
let expanded={},folded=[]
function readFolds(){
  const saved=sidebarMemory().lire()
  if(!saved||typeof saved!=='object')return
  if(['labels','projects'].includes(saved.mode))navViewPref=saved.mode
  if(typeof saved.quick==='boolean')quickOpen=saved.quick
  if(typeof saved.snoozed==='boolean')snoozedOpen=saved.snoozed
  if(typeof saved.ungrouped==='boolean')ungroupedOpen=saved.ungrouped
  if(saved.expanded&&typeof saved.expanded==='object')expanded=Object.fromEntries(
    Object.entries(saved.expanded).filter(([,v])=>typeof v==='boolean'))
  if(Array.isArray(saved.folded))folded=saved.folded.filter(id=>typeof id==='string')
}
function saveFolds(){
  try{
    sidebarMemory().ecrire({mode:navViewPref,quick:quickOpen,snoozed:snoozedOpen,ungrouped:ungroupedOpen,
      ...(remote()?{expanded,folded}:{})})
  }catch{toast('Le navigateur ne peut pas conserver le classement après fermeture.',true)}
}
function showFolds(){saveFolds();navigation()}
const agentLabelLinks=agentId=>(s.agentLabels||[]).filter(x=>x.agent===agentId)
const agents=p=>s.agents.filter(a=>a.project===p.id)
const labels={local:'Modèle sur ce Mac',auto:'Exécution par Bridget',contact:'Agent du répertoire Bridget'}
const contextButton=(type,id,name,extra='')=>button('context','Ellipsis','','Actions de '+name+'. Également par clic droit.','ctx',type+':'+id+(extra?':'+extra:''))
const rightMenu=(type,id,extra='')=>' data-context="'+type+':'+esc(id)+(extra?':'+esc(extra):'')+'"'
const path=g=>g?(g.parent?path(group(g.parent))+' / ':'')+g.name:''
const groups=(p,exclude)=>[['','À la racine du projet'],...s.groups.filter(g=>g.project===p.id&&g.id!==exclude).map(g=>[g.id,path(g)])]
const labelOptions=(exclude=null)=>{
  const blocked=exclude?descendantsOf(s.labels,exclude):new Set()
  return [['','À la racine'],...s.labels.filter(l=>!blocked.has(l.id))
    .sort((a,b)=>labelPath(s.labels,a.id).localeCompare(labelPath(s.labels,b.id),'fr'))
    .map(l=>[l.id,labelPath(s.labels,l.id)])]
}
const openHistories=new Set()
const historyKey=id=>JSON.stringify([stationNow?.id,id])
const taskTime=new Intl.DateTimeFormat('fr-FR',{hour:'2-digit',minute:'2-digit',second:'2-digit'})
const taskDay=new Intl.DateTimeFormat('fr-FR',{day:'numeric',month:'short',year:'numeric'})
function missionRow(a,j){
  const child=j.key?'job:'+j.key:'child:'+a.id+':'+j.id
  const created=j.created||j.started
  const known=Number.isFinite(created)&&created>0
  const title=j.key?j.question:j.name
  const generic=!title||title==='Mission de l’agent'
  const name=generic&&known?'Mission de '+taskTime.format(created):title||'Mission'
  const label=({cancelled:'Annulé',failed:'Échec',refused:'Refusé'})[j.phase]||messageLabel(j)
  const date=known?'<span class="missionDate">'+esc(generic?taskDay.format(created):stamp(created))+'</span>':''
  const state='<span class="status '+esc(j.phase)+'">'+esc(label)+date+'</span>'
  const link=button('openChildThread','',name,'Lire la mission du sous-agent. '+name,'person',child)
  const info=button(j.key?'job':'subagent','Info','','Détails de la mission. Voir la demande et son état.','childTile',j.key||child.slice(6))
  return '<div class="aRow childRow'+(done(j)?' ended':'')+'" data-child-tile="'+esc(child)+'" draggable="true">'+
    link.replace('</button>',state+'</button>')+info+(s.f?button('tileChild','PanelsTopLeft','','Ouvrir le sous-agent à côté. Une session existante est rattachée sans envoi.', 'childTile',child):'')+'</div>'
}
function missionList(a,tasks){
  const {visible,older}=missionGroups(tasks)
  let html=visible.map(j=>missionRow(a,j)).join('')
  if(!older.length)return html
  const open=openHistories.has(historyKey(a.id))
  html+='<div class="gRow"><button class="fold" aria-expanded="'+open+'" data-act="foldOlderTasks" data-id="'+esc(a.id)+'">'+
    '<i class="arrow"></i>Historique · '+older.length+'</button></div>'
  if(open){
    let previous
    for(const j of older){
      const day=j.created||j.started
      const heading=Number.isFinite(day)&&day>0?taskDay.format(day):'Date inconnue'
      if(heading!==previous)html+='<div class="menuTitle">'+esc(heading)+'</div>'
      previous=heading
      html+=missionRow(a,j)
    }
  }
  return html
}
const peers=new Map()
let selectedStation='',selectedProject='',listening=false
const posts=()=>stations?.stations?.length?stations.stations:[{id:stationNow?.id,label:'Ce poste'}]
const allowed=(tree,post,a)=>(!selectedStation||selectedStation===post?.id)&&(!selectedProject||selectedProject===projectOf(tree,a))&&(!listening||post===stationNow&&follows(a.latest))&&(!onlyPinned||a.favorite)&&matchesState(tree,a)
function matchesState(tree,a){
  if(!states.size)return true
  const current=withTerminal(tree,a)
  const activity=agentState(tree,current)
  if(states.has('decision')&&['waiting_approval','waiting_user_input'].includes(current.terminal?.waiting))
    return !states.has('working')&&(!states.has('unread')||a.markedUnread)
  return matchesActivity(states,activity,a.markedUnread)
}
let preview
function agentTools(a,label){
  const pin=button('pinAgent','Pin','',a.favorite?'Retirer l’épingle':'Épingler dans ce dossier','pinToggle',a.id,'aria-pressed="'+!!a.favorite+'"')
  const snooze=isSnoozed(a)?button('wakeSnooze','BellRing','','Sortir ce fil de veille','',a.latest):
    button('snoozeMenu','Clock3','','Mettre le dernier fil en veille','',a.latest)
  const archive=button('archiveAndFreeze','Archive','','Archiver le dernier fil. Après ses travaux, l’agent sera mis en sommeil sauf s’il est titulaire ou suppléant.','',a.latest)
  return '<span class="agentTools">'+(!s.offline&&!moving(a)?pin+(a.latest?snooze+archive:''):'')+contextButton('agent',a.id,a.name,label||'')+'</span>'
}
function describeState(tree,a){
  const state=agentState(tree,a)
  return state?' aria-description="'+esc(state[1])+'"':''
}
function federated(query,others=false,terminals=new Map()){
  const q=fold(query),rows=[]
  const primary=hasLabels()&&activeNavMode()==='labels'?primaryGroups(s.labels,s.agentLabels):null
  for(const post of posts()){
    if(others&&post.id===stationNow?.id)continue
    if(selectedStation&&selectedStation!==post.id)continue
    const here=post.id===stationNow?.id
    if(!here&&s.offline)continue
    const tree=here?s:peers.get(post.id)
    if(!tree){
      if(!q&&!here&&!s.offline)rows.push(button('reloadPeer','RefreshCw',post.label+(tree===null?' · Réessayer':' · Lecture…'),'Actualiser les agents de ce poste.','fill',post.id))
      continue
    }
    const matches=tree.agents.filter(a=>{
      if(shelved(a)||!allowed(tree,here?stationNow:post,a))return false
      if(!q||here&&terminals.has(a.address))return true
      const labels=(tree.agentLabels||[]).filter(l=>l.agent===a.id).map(l=>tree.labels?.find(x=>x.id===l.label)?.name)
      return fold([a.name,a.mandate,post.label,projectOf(tree,a),...labels,...ancestry(tree,'agent',a.id).map(x=>x.name)].join(' ')).includes(q)
    })
    const grouped=!q&&activeNavMode()==='labels'&&tree.labels?.length
    const links=grouped?(here?primary:primaryGroups(tree.labels,tree.agentLabels||[])):null
    const heading=a=>links?tree.labels.find(l=>l.id===links.get(a.id)?.label)?.name||'Non classés':projectOf(tree,a)
    for(const [name,list] of Map.groupBy(matches,heading)){
      if(!q)rows.push('<div class="menuTitle">'+esc(name)+' · '+esc(post.label)+'</div>')
      for(const a of list){
        if(here){
          const terminal=terminals.get(a.address)
          const parentLabel=a.root_order==null?primary?.get(a.id)?.label:null
          rows.push(person(terminal?{...a,name:terminal.name,terminal}:a,true,{parentLabel,useBadge:hasLabels()}))
        }
        else rows.push('<div class="aRow actorRow"'+rowData(post,a)+'><button class="person" data-act="visitPeer"'+describeState(tree,a)+' aria-label="'+esc(a.name+' · '+post.label)+'" data-id="'+esc(JSON.stringify([post.id,a.id]))+'">'+emblem(tree,post,'agent',a.id,'UserRound')+agentBody(tree,post,a,(a.pilot?icon('Crown',15):'')+(a.hasDraft?icon('PencilLine',15):'')+(a.favorite?icon('Pin',15):''))+'</button></div>')
      }
    }
  }
  if(!selectedProject&&!listening&&!onlyPinned&&!states.size&&(!selectedStation||stationNow?.id===selectedStation))for(const r of terminals.values()){
    if(!s.agents.some(a=>a.address===r.address))rows.push(person({id:r.address,name:r.name,terminal:r},true))
  }
  return rows.join('')
}
const pendingPosts=new Set()
async function readPeer(id){
  if(pendingPosts.has(id)||s.offline)return
  pendingPosts.add(id)
  try{peers.set(id,await peerTree(id))}catch{peers.set(id,null)}
  finally{pendingPosts.delete(id)}
  if($('#find').value.trim())cancelSearch()
  navigation()
}
const states=new Set()
const options=[
  ['pin','Pin','Épinglés'],['voice','Headphones','En écoute'],['working','CircleDot','En cours'],
  ['unread','MessagesSquare','Réponses non lues'],['decision','Clock3','En attente de ma réponse']
]
function chosen(key){
  return key==='pin'?onlyPinned:key==='voice'?listening:states.has(key)
}
function changeFilter(key){
  if(key==='project')selectedProject=''
  else if(key==='post')selectedStation=''
  else if(key==='pin')onlyPinned=!onlyPinned
  else if(key==='voice')listening=!listening
  else if(key==='reset'){
    selectedStation=''
    listening=onlyPinned=false
    states.clear()
  }else if(states.has(key))states.delete(key)
  else states.add(key)
  cancelSearch()
  navigation()
}
function filters(){
  const chip=(key,name)=>name?button('removeFilter','X',name,'Retirer le filtre '+name,'small',key,'','Retirer '+name):''
  draw($('#navChips'),chip('project',selectedProject)+chip('post',posts().find(p=>selectedStation&&p.id===selectedStation)?.label)+
    options.map(([key,,label])=>chosen(key)?chip(key,label):'').join(''))
  for(const el of all('.navBar [data-act=scope]')){
    const applied=el.dataset.id==='projects'?selectedProject:onlyPinned||selectedStation||listening||states.size
    el.classList.toggle('applied',!!applied)
  }
}
function filterMenu(el){
  const row=(key,name,glyph,active,post=false)=>'<button type="button" class="bt fill" aria-pressed="'+active+'" data-'+(post?'station':'filter')+'="'+esc(key)+'">'+
    icon(glyph)+'<span class="grow">'+esc(name)+'</span>'+(active?icon('Check'):'')+'</button>'
  const menu=popup(el,'','scopeMenu')
  function render(){
    menu.innerHTML='<div class="menuTitle">Poste</div>'+row('','Tous les postes','LayoutGrid',!selectedStation,true)+
      posts().filter(p=>p.id).map(p=>row(p.id,p.label,'Monitor',selectedStation===p.id,true)).join('')+
      '<hr><div class="menuTitle">Afficher uniquement</div>'+options.map(([key,glyph,label])=>row(key,label,glyph,chosen(key))).join('')+
      '<hr>'+button('removeFilter','Undo2','Réinitialiser les filtres','Garder le projet sélectionné.','fill','reset')+
      (stations?item('stations','Laptop','Ouvrir un poste','Voir les postes associés.'):'')
    for(const b of all('[data-filter],[data-station]',menu))b.onclick=()=>{
      if(b.hasAttribute('data-filter'))changeFilter(b.dataset.filter)
      else{selectedStation=b.dataset.station;cancelSearch();navigation()}
      const i=all('button',menu).indexOf(b)
      render()
      all('button',menu)[i]?.focus({preventScroll:true})
    }
  }
  render()
}
function scope(key,el){
  if(key!=='projects')return filterMenu(el)
  const memory=storage('projets.epingles.'+(stations?.outboxOwner||'local')),saved=memory.lire()
  const pins=new Set(Array.isArray(saved)?saved:[]),entries=new Map()
  for(const post of posts()){
    const tree=post.id===stationNow?.id?s:peers.get(post.id)
    if(!tree)continue
    for(const p of tree.projects){
      const name=projectOf(tree,{project:p.id})
      if(!entries.has(name))entries.set(name,emblem(tree,post,'project',p.id,'Folder'))
    }
    for(const a of tree.agents){
      const name=projectOf(tree,a)
      if(!entries.has(name))entries.set(name,icon('Layers'))
    }
  }
  const menu=popup(el,'<div class="find">'+icon('Search')+'<input type="search" aria-label="Rechercher un projet" placeholder="Rechercher un projet" autocomplete="off"></div>'+
    (s.offline?'':item('addProject','FolderPlus','Ajouter un projet','Créer, ouvrir ou cloner un projet.')+'<hr>')+
    item('filterProject',selectedProject?'Folders':'Check','Tous les projets','Voir les conversations de tous les projets.','')+
    '<div class="projectResults"></div>','scopeMenu projectMenu')
  const field=$('input',menu),results=$('.projectResults',menu)
  const render=()=>{
    const names=[...entries.keys()].filter(name=>fold(name).includes(fold(field.value.trim())))
    results.innerHTML=[true,false].map(pin=>{
      const list=names.filter(name=>pins.has(name)===pin)
      if(!list.length)return ''
      return '<div class="menuTitle">'+(pin?'Épinglés':'Autres projets')+'</div>'+list.map(name=>
        '<div class="line"><button class="bt grow" type="button" data-act="filterProject" data-id="'+esc(name)+'">'+entries.get(name)+
        '<span class="grow">'+esc(name)+'</span>'+(selectedProject===name?icon('Check'):'')+'</button>'+
        '<button type="button" class="bt ico" data-pin="'+esc(name)+'" aria-label="'+esc((pin?'Désépingler ':'Épingler ')+name)+'" aria-pressed="'+pin+'">'+icon('Pin',15)+'</button></div>').join('')
    }).join('')||note('Aucun projet trouvé.')
    loadMarks(results)
    for(const b of all('[data-pin]',results))b.onclick=()=>{
      const name=b.dataset.pin
      if(pins.has(name))pins.delete(name)
      else pins.add(name)
      memory.ecrire([...pins])
      render()
      all('[data-pin]',results).find(btn=>btn.dataset.pin===name)?.focus()
    }
  }
  field.oninput=render
  menu.onkeydown=e=>{
    const rows=all('[data-act=filterProject],[data-act=addProject]',menu)
    if(e.key==='Enter'&&e.target===field){
      e.preventDefault()
      if(field.value.trim())$('[data-act=filterProject]',results)?.click()
      else rows[0]?.click()
    }else if(['ArrowDown','ArrowUp'].includes(e.key)){
      e.preventDefault()
      const i=rows.indexOf(e.target)
      ;(rows[i+(e.key==='ArrowDown'?1:-1)]||field).focus()
    }
  }
  render()
  field.focus()
}

const unreadDot='<span class="unreadDot" role="img" aria-label="Non lu" data-tip="Conversation à lire"></span>'
const unreadScopes=new Set()
const readingDot=(type,id)=>unreadScopes.has(type+':'+id)?unreadDot:''
function person(a,short=false,opts={}){
  a=withTerminal(s,a)
  const {parentLabel=null,inQuick=false,inUngrouped=false,useBadge=false,nested:inside=false}=opts
  const unfiled=a.terminal&&!a.project
  const isMulti=selectedIds.size>=2&&selectedIds.has(a.id)
  const links=agentLabelLinks(a.id)
  const badge=moving(a)?'<i class="crown" data-tip="Cette copie est en lecture seule. Consultez le transfert depuis la fiche.">'+icon(a.custody==='frozen'?'LockKeyhole':'ArrowRightLeft',14)+'</i>':a.pilot?'<i class="crown" data-tip="Pilote désigné dans la fiche de cet agent.">'+icon('Crown',15)+'</i>':''
  const multiDot=useBadge&&links.length>1?'<span class="multiCount" data-tip="Classé dans '+links.length+' dossiers">'+links.length+'</span>':''
  const role=advisorScope(a)
  const snoozed=isSnoozed(a)
  const flags=readingDot('agent',a.id)+multiDot+(role?'<span class="advisor" role="img" aria-label="'+esc(advisorTips[role])+'" data-tip="'+esc(advisorTips[role])+'">'+icon('ShieldCheck',13)+'</span>':'')+
    (snoozed?'<span class="snoozeFlag" role="img" aria-label="En veille jusqu’à '+esc(formatSnoozeUntil(a.snoozedUntil))+'" data-tip="En veille jusqu’à '+esc(formatSnoozeUntil(a.snoozedUntil))+'. Aucune notification sauf question bloquante ou échec.">'+icon('Clock3',12)+'</span>':'')+
    (a.favorite?'<span class="pin" aria-label="Épinglé">'+icon('Pin',11)+'</span>':'')+
    (a.hasDraft?'<span class="hasdraft" data-tip="Cette conversation contient un brouillon.">'+icon('PencilLine',12)+'</span>':'')
  const section=inQuick?'quick':inside?'branches':inUngrouped?'unclassified':opts.projectList?'project':''
  const scope=section==='quick'?'quick':JSON.stringify([section,a.project,inside?a.parent:opts.projectList?a.groupId:null])
  const dndAttrs=!short&&!s.offline&&!onlyPinned&&!moving(a)?(section?' data-order-section="'+section+'" data-order-scope="'+esc(scope)+'"':'')+' data-dnd-agent="'+esc(a.id)+'" data-parent-label="'+esc(parentLabel||'')+'" data-quick="'+(inQuick?'1':'0')+'"'+(inUngrouped?' data-ungrouped="1"':''):''
  const rowCls='aRow actorRow'+(isMulti?' multiSelected':'')
  const kind=unfiled?'terminalCard':'agent'
  const tools=unfiled?'<span class="agentTools">'+button('openTerminalAction','Pin','','Ouvrir et épingler','pinToggle','pinAgent:'+a.id)+contextButton(kind,a.id,a.name)+'</span>':agentTools(a,parentLabel)
  let result='<div class="'+rowCls+'"'+(unfiled?'':rowData(stationNow,a))+rightMenu(kind,a.id,parentLabel||'')+dndAttrs+'>'+
    '<button class="person" data-act="'+kind+'" data-id="'+esc(a.id)+'" aria-label="'+esc(a.name)+'"'+
    describeState(s,a)+' aria-keyshortcuts="F2">'+
    (isMulti?'<span class="multiCheck" aria-hidden="true">✓</span>':'')+
    (inside?'<span class="forkIcon">'+icon(a.relation==='side'?'MessageCircleQuestion':'GitFork',13)+'</span>':emblem(s,stationNow,'agent',a.id,'UserRound',parentLabel))+agentBody(s,stationNow,a,flags+badge,snoozed?' · '+formatSnoozeUntil(a.snoozedUntil):'')+'</button>'+tools+'</div>'
  if(short)return result
  const observed=enabled('bridget',project(a.project))?(s.children.get(a.project)||[]).filter(row=>row.agent===a.id):[]
  const tasks=s.jobs.filter(j=>j.owner===a.id&&j.kind==='delegate').concat(observed.filter(r=>!r.ended),
    (s.recent||[]).filter(j=>j.owner===a.id),observed.filter(r=>r.ended))
  if(tasks.length){
    const open=!(remote()?folded:s.view.folded||[]).includes(a.id)
    result+='<div class="sub"><div class="gRow"><button class="fold" aria-expanded="'+open+'" data-act="foldTasks" data-id="'+a.id+
      '" data-tip="Missions déléguées dans les conversations de cet agent. Cliquez sur le nom pour ouvrir la conversation ou sur les détails pour consulter la mission."><i class="arrow"></i>Sous-agents '+(tasks.filter(j=>j.phase==='working'&&!j.waitingForChildren).length||'')+'</button></div>'+
      (open?'<div class="branch">'+missionList(a,tasks)+'</div>':'')+'</div>'
  }
  result+=branchesOf(a).map(b=>'<div class="sub forked">'+person(b,false,{useBadge:false,nested:true})+'</div>').join('')
  return result
}
// Une branche suit son agent d'origine. Sans lui, ou avec le seul filtre des
// épinglés, elle reprend sa place ordinaire et ne disparaît jamais.
const nested=a=>!a.quick_access&&!onlyPinned&&!!a.parent&&agent(a.parent)?.project===a.project&&!shelved(agent(a.parent))&&!isSnoozed(agent(a.parent))
// Une conversation ouverte ici quitte la colonne une fois archivée. Elle reste
// dans Conversations, avec le filtre Archives, et revient si on la rouvre.
const isSnoozed=a=>Boolean(a?.latest&&Number(a?.snoozedUntil)>Date.now())
const byPosition=(a,b)=>(a.sidebar_order??Infinity)-(b.sidebar_order??Infinity)
const shelved=a=>!a.latest&&(a.hide_empty||Boolean(a.relation)||Boolean(a.hasArchived))
function isSettled(a){
  const days=Number(s.prefs?.autoSettleDays)
  if(!Number.isFinite(days)||days<=0)return false
  if(!a||!a.latest||a.id===s.f?.agent)return false
  if(a.lifetime==='persistent'||a.pilot||a.favorite||a.quick_access||a.hasDraft||a.markedUnread||isSnoozed(a)||shelved(a))return false
  if(agentState(s,withTerminal(s,a)))return false
  const ended=Math.max(Number(a.lastActivity?.ended||0),Number(a.latestUpdated||0))
  return ended>0&&Date.now()-ended>days*86400*1000
}
const branchesOf=a=>s.agents.filter(b=>b.parent===a.id&&nested(b)&&!shelved(b)&&!isSnoozed(b)&&!isSettled(b)).sort(byPosition)
const topAgents=()=>s.agents.filter(a=>!a.quick_access&&!nested(a)&&matchesPin(a))
function matchesPin(a){return !shelved(a)&&!isSnoozed(a)&&!isSettled(a)&&(!onlyPinned||a.favorite)}
function formatSnoozeUntil(ts){
  const d=new Date(Number(ts))
  const sameDay=new Date().toDateString()===d.toDateString()
  return d.toLocaleString('fr-FR',sameDay?{hour:'2-digit',minute:'2-digit'}:{weekday:'short',day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'})
}
function computeSnoozePreset(preset,nowMs=Date.now()){
  const d=new Date(nowMs)
  if(preset==='2h')return nowMs+2*3600*1000
  if(preset==='tonight'){
    const t=new Date(d);t.setHours(19,0,0,0)
    if(t.getTime()<=nowMs)return 0
    return t.getTime()
  }
  if(preset==='tomorrow'){
    const t=new Date(d);t.setDate(t.getDate()+1);t.setHours(8,0,0,0)
    return t.getTime()
  }
  if(preset==='monday'){
    const t=new Date(d);const day=t.getDay();const add=((8-day)%7)||7
    t.setDate(t.getDate()+add);t.setHours(8,0,0,0)
    return t.getTime()
  }
  return 0
}
function labelBranch(lbl,tree,depth=0){
  const items=containerItems(tree,lbl.id)
  const subIds=descendantsOf(s.labels,lbl.id)
  const allAgents=tree.agents.filter(a=>a.root_order==null&&subIds.has(tree.primary.get(a.id)?.label))
  const total=allAgents.length
  if(onlyPinned&&!total)return ''
  const open=remote()?(expanded['lbl:'+lbl.id]??!lbl.collapsed):!lbl.collapsed
  const hasActive=allAgents.some(a=>s.jobs.some(j=>j.owner===a.id&&j.kind!=='delegate'))
  const childrenHtml=open?items.map(entry=>{
    if(entry.kind==='agent'){
      if(!matchesPin(entry.item))return ''
      return '<div class="treeNode">'+person(entry.item,false,{parentLabel:lbl.id,useBadge:true})+'</div>'
    }
    const sub=labelBranch(entry.item,tree,depth+1)
    return sub?'<div class="treeNode">'+sub+'</div>':''
  }).join(''):''
  const dndAttrs=!s.offline?' data-dnd-label="'+esc(lbl.id)+'" data-parent-label="'+esc(lbl.parent||'')+'" data-open="'+(open?'1':'0')+'"':''
  const tip=(open?'Replier ':'Déplier ')+labelPath(s.labels,lbl.id)+'. Glissez un dossier sur le bord pour le réordonner, au centre pour l’imbriquer.'
  return '<div class="folder team'+(depth===0?' rootLabel':'')+'"><div class="gRow"'+rightMenu('label',lbl.id)+dndAttrs+'>'+
    '<button class="fold" aria-expanded="'+open+'" data-act="foldLabel" data-id="'+lbl.id+'" data-tip="'+esc(tip)+'">'+
    '<i class="arrow"></i>'+emblem(s,stationNow,'label',lbl.id,'Folder')+'<span class="nm">'+esc(lbl.name)+'</span>'+readingDot('label',lbl.id)+'</button>'+
    (hasActive&&!open?'<span class="folderWork" aria-hidden="true"></span>':'')+
    (total>0?'<span class="folderCount">'+total+'</span>':'')+
    (!s.offline?button('newLabel','Plus','','Créer un sous-dossier dans '+lbl.name+'.','ctx plusSmall',lbl.id):'')+
    '</div>'+
    (open&&childrenHtml?'<div class="treeBranch'+(depth>=3?' deep':'')+'">'+childrenHtml+'</div>':'')+'</div>'
}
function headingAttrs(scope,id){
  return s.offline?'':' data-dnd-heading="'+esc(id)+'" data-heading-scope="'+esc(scope)+'"'
}
function branch(p,lists,scope,id,g=null){
  const node=g||p
  const type=g?'group':'project'
  const open=remote()?(expanded[node.id]??!node.collapsed):!node.collapsed
  const name=g?path(g):p.name+' · '+p.root
  const childScope='groups:'+p.id+(g?':'+g.id:'')
  const children=lists.get(childScope)||[]
  const child=v=>branch(p,lists,childScope,v.id,v.node)
  const profiles=agents(p).filter(a=>!a.quick_access&&!nested(a)&&a.groupId===(g?.id||null)&&matchesPin(a))
  if(onlyPinned&&!profiles.length&&!children.some(child))return ''
  const childrenHtml=open?profiles.sort(byPosition).map(a=>'<div class="treeNode">'+person(a,false,{useBadge:hasLabels(),projectList:true})+'</div>').join('')+
    children.map(v=>{const h=child(v);return h?'<div class="treeNode">'+h+'</div>':''}).join(''):''
  const terminalSpace=Boolean(p.settings?.terminalSpace)
  const tip=(open?'Replier ':'Déplier ')+name+'. Glissez pour réordonner. Clic droit pour classer les agents ou créer un sous-groupe.'
  return '<div class="folder '+(g?'team':'project')+'"><div class="gRow"'+rightMenu(type,node.id)+headingAttrs(scope,id)+'>'+
    '<button class="fold" aria-expanded="'+open+'" data-act="'+(g?'foldGroup':'foldProject')+'" data-id="'+node.id+'" data-tip="'+esc(tip)+'">'+
    '<i class="arrow"></i>'+(emblem(s,stationNow,type,node.id,g?'Folder':terminalSpace?'Terminal':'Layers'))+
    '<span class="nm">'+esc(node.name)+'</span>'+readingDot(type,node.id)+'</button>'+
    (g?contextButton(type,node.id,node.name):terminalSpace?contextButton(type,node.id,node.name):button('context','Plus','','Ajouter un agent ou un groupe dans '+node.name+'. Choisir une action avant toute création.','plus',type+':'+p.id))+'</div>'+
    (open?'<div class="branch treeBranch">'+(childrenHtml||(terminalSpace?note('Sessions CLI ouvertes sans projet.'):button('newAgent','UserRoundPlus','Ajouter un agent','Créer un profil ou rattacher un agent à '+p.name+'.','fill navTool',p.id+':'+(g?.id||''))))+'</div>':'')+'</div>'
}
function businessProjectBranch(bp,lists){
  const scope='repos:'+bp.id
  const repos=lists.get(scope).map(row=>row.node)
  if(!repos.length)return ''
  // La création donne le même nom au dossier et à son projet métier.
  if(repos.length===1&&repos[0].name===bp.name)return branch(repos[0],lists,'root',bp.id)
  const open=remote()?(expanded['bp:'+bp.id]??!bp.collapsed):!bp.collapsed
  const inner=open?repos.map(p=>'<div class="treeNode">'+branch(p,lists,scope,p.id)+'</div>').join(''):''
  const total=repos.reduce((n,p)=>n+agents(p).filter(a=>!a.quick_access&&matchesPin(a)).length,0)
  if(onlyPinned&&!total)return ''
  return '<div class="folder project bpFolder"><div class="gRow"'+rightMenu('bp',bp.id)+headingAttrs('root',bp.id)+'>'+
    '<button class="fold" aria-expanded="'+open+'" data-act="foldBusinessProject" data-id="'+bp.id+'" data-tip="Projet métier regroupant '+repos.length+' répertoires. Glissez pour réordonner.">'+
    '<i class="arrow"></i><span class="entity-ico">'+emblem(s,stationNow,'bp',bp.id,'Layers')+'</span><span class="nm">'+esc(bp.name)+'</span>'+readingDot('bp',bp.id)+'</button>'+
    contextButton('bp',bp.id,bp.name)+(total>0?'<span class="folderCount">'+total+'</span>':'')+'</div>'+
    (open?'<div class="treeBranch">'+inner+'</div>':'')+'</div>'
}
function hit(f,quiet=false){
  return '<button class="hit '+(s.f?.id===f.id?'on':'')+'" data-act="open" data-id="'+f.id+'"'+(f.archived?' data-archived':'')+rightMenu('thread',f.id)+' data-tip="Ouvrir cette conversation. Clic droit pour la classer.">'+
    (f.markedUnread?unreadDot:'')+icon(f.archived?'Archive':f.favorite?'Star':'MessageSquareText')+'<span class="grow"><strong>'+esc(f.title)+'</strong><small>'+
    esc(quiet?f.name:[f.name,project(f.project)?.name,stamp(f.updated)].filter(Boolean).join(' · '))+'</small></span></button>'
}
// Une recherche ne crée aucune fiche. Seul un geste explicite classe
// une session sans fiche, après vérification de son identité par le service.
let terminalCards=new Map(),liveTerminals=new Map(),readingTerminals,lastScan=0
let terminalPost,presences=new Map(),readingPresence=false,observedAt=0
function withTerminal(tree,a){
  if(tree!==s||s.offline||terminalPost!==stationNow?.id||a.terminal||a.kind!=='contact'||
    a.custody&&a.custody!=='active'||!enabled('bridget',project(a.project)))return a
  const row=presences.get(a.address)
  const terminal=row&&{...row,observedAt,project:liveTerminals.get(a.address)?.project}
  return terminal?{...a,terminal}:a
}
function updatePresences(post,rows){
  terminalPost=post
  observedAt=Date.now()
  presences=new Map(rows.map(r=>[r.address,r]))
}
// Les agents classés ont déjà leur dossier. Ne pas redemander les chemins des
// processus pour actualiser seulement le voyant et le modèle.
async function refreshPresence(){
  if(s.offline||document.hidden||readingTerminals||readingPresence)return
  const p=terminalSource(),post=stationNow?.id
  if(!p)return
  if(post!==terminalPost||Date.now()-lastScan>20000){
    return scanTerminals().catch(()=>{})
  }
  if(!liveTerminals.size&&!s.agents.some(a=>a.kind==='contact'&&a.address))return
  const scan=lastScan
  readingPresence=true
  const rows=await api.directory({id:p.id,terminalList:'presence'}).catch(()=>[]).finally(()=>{readingPresence=false})
  if(post!==stationNow?.id||s.offline||!project(p.id)||!enabled('bridget',project(p.id))||scan!==lastScan)return
  const before=presences
  updatePresences(post,rows)
  // Le relevé léger ne recherche aucun dossier. Garder la correspondance
  // uniquement sur le même poste, sans figer le modèle ou le voyant.
  for(const [address,previous] of liveTerminals){
    const row=presences.get(address)
    if(row&&row.host===previous.host)liveTerminals.set(address,{...row,project:previous.project})
    else liveTerminals.delete(address)
  }
  // La date de progression n’apparaît que dans l’aperçu au survol.
  if(before.size!==presences.size||rows.some(row=>{
    const previous=before.get(row.address)
    return !previous||row.delegated!==previous.delegated||row.host!==previous.host||row.name!==previous.name||row.busy!==previous.busy||
      row.waiting!==previous.waiting||row.model!==previous.model||row.engine!==previous.engine||row.effort!==previous.effort
  }))navigation()
}
function terminalSource(){
  return s.projects.find(p=>p.id===s.p?.id&&enabled('bridget',p))||s.projects.find(p=>enabled('bridget',p))
}
async function scanTerminals(){
  if(readingTerminals)return readingTerminals
  const p=terminalSource(),post=stationNow?.id
  if(!p||s.offline)return []
  lastScan=Date.now()
  readingTerminals=api.directory({id:p.id,terminalList:true}).then(rows=>{
    if(post!==stationNow?.id||!project(p.id)||!enabled('bridget',project(p.id))||s.offline)return []
    updatePresences(post,rows)
    liveTerminals=new Map(rows.map(r=>[r.address,r]))
    navigation()
    return rows
  }).catch(error=>{
    if(post===stationNow?.id){
      liveTerminals.clear()
      updatePresences(post,[])
      navigation()
    }
    throw error
  }).finally(()=>{readingTerminals=null})
  return readingTerminals
}
function unfiledTerminals(afterQuick){
  if(!terminalSource()||s.offline)return ''
  if(!document.hidden&&Date.now()-lastScan>20000)scanTerminals().catch(()=>{})
  if(terminalPost!==stationNow?.id)return ''
  const rows=[...liveTerminals.values()].filter(r=>!r.delegated&&!s.agents.some(a=>a.address===r.address))
  return rows.length?'<div class="ungrSection'+(afterQuick?' afterQuick':'')+'"><div class="menuTitle">À classer</div>'+
    rows.map(r=>person({id:r.address,name:r.name,terminal:r},true)).join('')+'</div>':''
}
async function findTerminal(address){
  const p=terminalSource()
  if(!p){
    const first=s.p||s.projects[0]
    if(!first)return addProject()
    return dialog('Retrouver un agent',note('Activez la liaison Bridget dans un projet pour consulter les sessions du poste.')+
      button('projectSettings','Plug','Régler la liaison','Ouvrir les réglages du projet.','outlined',first.id))
  }
  const d=dialog('Retrouver un agent','<div class="stack">'+input('query','Nom de l’agent','')+
    '<div class="stack" id="sessions">'+waiting('Recherche des sessions')+'</div>'+
    button('directoryForAgent','Contact','Répertoire Bridget','Voir aussi les autres agents du projet.','outlined',p.id)+'</div>')
  const field=$('[name=query]',d),list=$('#sessions',d)
  field.focus()
  try{
    const rows=await scanTerminals()
    if(!d.isConnected)return
    if(address&&liveTerminals.has(address))return openTerminal(address)
    if(address){list.innerHTML=note('Cette session n’est plus visible sur ce poste.');return}
    const draw=()=>{
      const q=field.value.trim().toLowerCase()
      list.innerHTML=rows.filter(r=>r.name.toLowerCase().includes(q)).map(r=>{
        const same=rows.some(o=>o!==r&&o.name===r.name&&o.host===r.host&&o.project===r.project)
        const title=[r.name,r.host,project(r.project)?.name||'À classer',same?r.address.slice(0,8):''].filter(Boolean).join(' · ')
        return button('terminalCard','Terminal',title,'Ouvrir la fiche de cette session.','fill',r.address)
      }).join('')||note('Aucune session trouvée sur ce poste.')
    }
    field.oninput=draw
    draw()
  }catch(e){if(d.isConnected)list.innerHTML=errorHtml(e)}
}
async function attachTerminal(row,action,projectId,verifiedProject=false){
  await go('save')
  const a=await api.agent({project:projectId,data:{kind:'contact',address:row.address,name:row.name,terminalHost:row.host,
    terminalAttach:true,verifiedProject,activate:!verifiedProject&&!enabled('bridget',project(projectId))}})
  selectedProject=selectedStation=''
  cancelSearch()
  $('#find').value=''
  await go('refresh')
  closeDialog()
  if(action==='pinAgent'&&agent(a.id)?.favorite)return
  await go(action,a.id)
}
async function openTerminalNow(id,action='agent'){
  const row=liveTerminals.get(id)||terminalCards.get(id)
  if(!row||s.offline||!['agent','openLabelsMenu','profile','pinAgent','toggleQuickAccess','agentGroup'].includes(action))throw Error('Actualisez la recherche de cet agent.')
  await go('save')
  const a=await api.agent({project:null,data:{kind:'contact',address:id,name:row.name,terminalHost:row.host,
    terminalAttach:true,autoPlace:true}})
  selectedProject=selectedStation=''
  cancelSearch()
  $('#find').value=''
  await go('refresh')
  closeDialog()
  if(action==='pinAgent'&&agent(a.id)?.favorite)return
  await go(action,a.id)
}
async function openTerminal(id,action='agent'){
  // La recherche par nom peut arriver avant la liste qui vérifie les dossiers.
  const row=liveTerminals.get(id)||terminalCards.get(id)
  if(!row||s.offline||!['agent','openLabelsMenu','profile','pinAgent','toggleQuickAccess','agentGroup'].includes(action))throw Error('Actualisez la recherche de cet agent.')
  if(row.project===undefined){
    const rows=await scanTerminals()
    if(!rows.some(r=>r.address===id&&r.host===row.host&&r.name===row.name))
      throw Error('La session du terminal a changé. Relancez la recherche.')
  }
  const target=project(liveTerminals.get(id)?.project)
  if(target&&!target.settings?.terminalSpace&&enabled('bridget',target))return attachTerminal(row,action,target.id,true)
  return openTerminalNow(id,action)
}
function fileTerminal(id,action='agent',selected){
  const existingAgent=agent(id)
  const fromSpace=existingAgent&&Boolean(project(existingAgent.project)?.settings?.terminalSpace)&&existingAgent.kind==='contact'
  const row=fromSpace?{address:existingAgent.address,name:existingAgent.name,host:presences.get(existingAgent.address)?.host||''}:(liveTerminals.get(id)||terminalCards.get(id))
  if(!row||s.offline||!['agent','openLabelsMenu','profile','pinAgent','toggleQuickAccess','agentGroup'].includes(action))throw Error('Actualisez la recherche de cet agent.')
  const projects=s.projects.filter(p=>!p.settings?.terminalSpace).map(p=>[p.id,p.name])
  const form=formDialog(row.name,
    note(fromSpace?'Déplacez cette conversation dans un projet du Bureau. Tous ses messages sont conservés.':'La session reste ouverte sur '+row.host+'. Choisissez un projet pour la ranger dans la barre de gauche.')+
    select('project','Projet du Bureau',[['','Choisir un projet',true],...projects],selected||row.project||'','required')+
    '<div id="activation"></div>'+button('projectForTerminal','FolderPlus','Ajouter un projet','Créer ou ouvrir un projet sur ce poste.','outlined',action+':'+id),
    fromSpace?'Classer dans ce projet':action==='pinAgent'?'Rattacher et épingler':action==='agent'?'Rattacher et ouvrir':'Rattacher et continuer',async v=>{
      if(!fromSpace)return attachTerminal(row,action,v.project)
      await go('save')
      const a=await api.agent({project:v.project,data:{kind:'contact',address:existingAgent.address,name:existingAgent.name,
        moveFromTerminalSpace:true,activate:!enabled('bridget',project(v.project))}})
      selectedProject=selectedStation=''
      cancelSearch()
      $('#find').value=''
      await go('refresh')
      closeDialog()
      if(action==='pinAgent'&&agent(a.id)?.favorite)return
      await go(action,a.id)
    })
  const field=form.elements.project
  field.onchange=()=>{
    $('#activation',form).innerHTML=field.value&&!enabled('bridget',project(field.value))?
      note('Le rattachement activera la liaison Bridget dans ce projet.'):''
  }
  field.onchange()
}
let searchTask,shownQuery=''
const firstHit=()=>$('.person[data-act=visitPeer],.person[data-act=agent],.person[data-act=terminalCard]',nav())
function cancelSearch(){
  clearTimeout(searchTask?.timer)
  searchTask=null
}
function paintSearch(query,defer=false){
  if(searchTask?.query===query)return
  cancelSearch()
  const field=$('#find'),panel=nav()
  const task=searchTask={query}
  const current=()=>searchTask===task&&field.value.trim()===query
  if(query!==shownQuery){
    shownQuery=query
    terminalCards.clear()
    draw(panel,federated(query)||waiting('Recherche…'))
    panel.scrollTop=0
  }
  task.run=async()=>{
    if(task.started||!current())return
    task.started=true
    clearTimeout(task.timer)
    try{
      const p=query.length>=3&&!s.offline&&(!selectedStation||stationNow?.id===selectedStation)&&s.projects.find(row=>enabled('bridget',row))
      const rows=p?await api.directory({id:p.id,terminalQuery:query}).catch(()=>[]):[]
      if(!current())return
      terminalCards=new Map(rows.filter(r=>r.address).map(r=>[r.address,r]))
      const top=panel.scrollTop
      draw(panel,federated(query,false,terminalCards)||note('Aucun agent trouvé.'))
      panel.scrollTop=top
      if(task.open&&document.activeElement===field)firstHit()?.click()
    }catch(error){
      if(current())draw(panel,errorHtml(error))
    }finally{
      if(searchTask===task)searchTask=null
    }
  }
  if(defer)task.timer=setTimeout(task.run,180)
  else return task.run()
}
function historyPages({previous,next}){
  if(previous===null&&next===null)return ''
  return '<div class="bar">'+button('historyPage','ChevronLeft','Précédents','Revenir à la page précédente.','small',previous??0,previous===null?'disabled':'')+
    button('historyPage','ChevronRight','Suivants','Afficher la page suivante.','small',next??0,next===null?'disabled':'')+'</div>'
}
function visibleAgentOrder(){
  const seen=new Set(),order=[]
  for(const row of all('.aRow[data-dnd-agent]',nav())){
    if(row.dataset.quick==='1')continue
    const id=row.dataset.dndAgent
    if(!seen.has(id)){seen.add(id);order.push(id)}
  }
  return order
}
// La sélection appartient au fil affiché. La garder hors du HTML des groupes
// évite de remplacer leurs boutons au simple passage d'un fil à l'autre.
let opening
function syncSelection(){
  const panel=nav()
  if(!panel)return
  const mission=s.screen==='mission'
  const id=mission?s.mission?.key:s.f?.agent
  const action=mission?'openChildThread':'agent'
  const pending=opening?.ticket===viewEpoch?opening?.agent:null
  const selector=['.person[aria-current]','.person[aria-busy]']
  if(id)selector.push('.person[data-act="'+action+'"][data-id="'+CSS.escape(id)+'"]')
  if(pending)selector.push('.person[data-act=agent][data-id="'+CSS.escape(pending)+'"]')
  for(const el of panel.querySelectorAll(selector.join(','))){
    const row=el.closest('.aRow')
    const selected=el.dataset.act===action&&el.dataset.id===id
    row?.classList.toggle('on',selected&&!row.classList.contains('multiSelected'))
    if(selected)el.setAttribute('aria-current','true')
    else el.removeAttribute('aria-current')
    if(el.dataset.act==='agent'&&el.dataset.id===pending)el.setAttribute('aria-busy','true')
    else el.removeAttribute('aria-busy')
  }
}
export function openingAgent(agent,ticket){
  const previous=opening
  opening={agent,ticket}
  if(agent||previous?.agent)syncSelection()
  return ()=>{
    if(opening?.ticket!==ticket)return
    opening=null
    syncSelection()
  }
}
function refreshCards(){
  syncSelection()
  loadMarks(nav())
  preview?.refresh()
}
function recomputeUnreadScopes(){
  const prevParents=[...unreadScopes].filter(k=>!k.startsWith('agent:')).sort().join('|')
  const unread=new Set(s.agents.filter(a=>a.markedUnread||threadActivity(a,s.jobs)?.[0]==='CircleCheck').map(a=>a.id))
  unreadScopes.clear()
  if(unread.size)for(const [key,members] of readingScopes(s)){
    for(const id of members)if(unread.has(id)){unreadScopes.add(key);break}
  }
  const nextParents=[...unreadScopes].filter(k=>!k.startsWith('agent:')).sort().join('|')
  return prevParents!==nextParents
}
export function patchNavigationAgents(ids){
  const panel=nav()
  if(!panel||!Array.isArray(ids)||!ids.length)return false
  if(panel.querySelector('.inlineName:not([readonly])'))return false
  if($('#find')?.value.trim())return false
  if(selectedIds.size>=2||selectedProject||selectedStation||listening||states.size||onlyPinned)return false
  if(recomputeUnreadScopes())return false
  const uniqueIds=[...new Set(ids)]
  const updates=[]
  for(const id of uniqueIds){
    const a=agent(id)
    if(!a||isSnoozed(a))return false
    const observed=enabled('bridget',project(a.project))?(s.children.get(a.project)||[]).filter(row=>row.agent===a.id):[]
    const tasks=s.jobs.filter(j=>j.owner===a.id&&j.kind==='delegate').concat(observed.filter(r=>!r.ended),
      (s.recent||[]).filter(j=>j.owner===a.id),observed.filter(r=>r.ended))
    if(tasks.length)return false
    const rows=all('.aRow',panel).filter(row=>row.querySelector(':scope > button.person[data-act="agent"]')?.dataset.id===id)
    if(!rows.length)return false
    for(const row of rows){
      if(row.nextElementSibling?.classList.contains('sub'))return false
      updates.push({row,a})
    }
  }
  const useBadge=hasLabels()
  for(const {row,a} of updates){
    const opts={
      parentLabel:row.dataset.parentLabel||null,
      inQuick:row.dataset.quick==='1',
      inUngrouped:row.dataset.ungrouped==='1',
      useBadge,
      nested:Boolean(row.querySelector(':scope > button.person > .forkIcon')),
      projectList:row.dataset.orderSection==='project'
    }
    const tpl=document.createElement('template')
    tpl.innerHTML=person(a,false,opts)
    const fresh=tpl.content.firstElementChild
    if(!fresh)return false
    const keepOn=row.classList.contains('on')
    const keepOpening=row.classList.contains('opening')
    for(const name of row.getAttributeNames())if(!fresh.hasAttribute(name))row.removeAttribute(name)
    for(const attr of fresh.attributes)row.setAttribute(attr.name,attr.value)
    if(keepOn)row.classList.add('on')
    if(keepOpening)row.classList.add('opening')
    row.replaceChildren(...fresh.childNodes)
    invalidateRowContaining(panel,row)
  }
  if(s.panel?.type==='profile'){
    const a=agent(s.panel.id),title=$('.profile .profileProject')
    if(a&&title){
      const context=profileContext(a)
      if(title.textContent!==context)title.textContent=context
    }
  }
  rendered.delete(panel)
  lastNavPartsSig=''
  refreshCards()
  return true
}
export function navigation(){
  if(nav()?.querySelector('.inlineName:not([readonly])'))return
  recomputeUnreadScopes()
  if(s.panel?.type==='profile'){
    const a=agent(s.panel.id),title=$('.profile .profileProject')
    if(a&&title){
      const context=profileContext(a)
      if(title.textContent!==context)title.textContent=context
    }
  }
  clearTimeout(snoozeTimer)
  const now=Date.now()
  const snoozed=(s.snoozed??s.agents.filter(isSnoozed).map(a=>({
    id:a.latest,agent:a.id,title:a.name,project:a.project,snoozedUntil:a.snoozedUntil
  }))).filter(f=>f.snoozedUntil>now)
  if(snoozed.length){
    const due=snoozed.reduce((n,f)=>Math.min(n,f.snoozedUntil),Infinity)
    snoozeTimer=setTimeout(()=>go('refresh').catch(fail),Math.min(2147483647,due-now+10))
  }
  const q=$('#find').value.trim()
  if(q)paintSearch(q)
  else{
    cancelSearch()
    const scroll=shownQuery?0:nav().scrollTop
    shownQuery=''
    terminalCards.clear()
    const mode=activeNavMode()
    const showControls=hasLabels()||s.projects.length>0||mode==='labels'
    const controlsHtml=showControls?'<div class="navControls"><div class="navSeg" role="group" aria-label="Mode d’organisation">'+
      '<button type="button" data-act="navView" data-id="labels" aria-pressed="'+(mode==='labels')+'" data-tip="Une ligne par fil. Les accès rapides passent en premier, puis vos groupes.">Groupes</button>'+
      '<button type="button" data-act="navView" data-id="projects" aria-pressed="'+(mode==='projects')+'">Projets</button></div></div>':''
    const multiHtml=!s.offline&&selectedIds.size>=2?'<div class="multiBar"><div class="multiHead"><span>'+selectedIds.size+' fils sélectionnés</span>'+
      '<button type="button" class="bt ico miniClose" data-act="clearMulti" aria-label="Effacer la sélection">'+icon('X',13)+'</button></div>'+
      '<div class="multiActions"><button type="button" class="multiBtn" data-act="multiMove">Déplacer ▾</button>'+
      '<button type="button" class="multiBtn" data-act="multiAddLabel">+ Libellé ▾</button>'+
      '<button type="button" class="multiBtn" data-act="multiNewLabel">Créer un dossier</button></div></div>':''
    const quickAgents=s.agents.filter(a=>a.quick_access&&matchesPin(a)).sort((a,b)=>(a.quick_access_order||0)-(b.quick_access_order||0))
    const quickHtml=quickAgents.length?'<div class="quickSection"><div class="gRow quickHead"><button class="fold" aria-expanded="'+quickOpen+'" data-act="foldQuick">'+
      '<i class="arrow"></i><span class="nm">Accès rapides</span></button><span class="folderCount">'+quickAgents.length+'</span></div>'+
      (quickOpen?quickAgents.map(a=>person(a,false,{inQuick:true,useBadge:hasLabels()})).join(''):'')+'</div>':''
    const snoozedThreads=snoozed.filter(f=>agent(f.agent)&&allowed(s,stationNow,{...agent(f.agent),latest:f.id}))
    const snoozedHtml=snoozedThreads.length?'<div class="snoozeSection"><div class="gRow snoozeHead"><button class="fold" aria-expanded="'+snoozedOpen+'" data-act="foldSnoozed" data-tip="Fils mis en veille temporaire. Les retours non bloquants restent silencieux.">'+
      '<i class="arrow"></i>'+icon('Clock3',14)+'<span class="nm">En veille</span></button><span class="folderCount">'+snoozedThreads.length+'</span></div>'+
      (snoozedOpen?'<div class="treeBranch">'+snoozedThreads.map(f=>'<div class="snoozeRow">'+hit({...f,name:agent(f.agent).name},true)+
        '<div class="snoozeMeta"><span>Jusqu’à '+esc(formatSnoozeUntil(f.snoozedUntil))+'</span>'+
        (s.offline?'':button('wakeSnooze','BellRing','Réactiver','Sortir ce fil de veille immédiatement.','small textlink',f.id))+'</div></div>').join('')+'</div>':'')+'</div>':''
    const undoLabel=undoArchiveState?(
      undoArchiveState.serverFreeze?.synced&&undoArchiveState.serverFreeze?.dormant&&!undoArchiveState.serverFreeze?.externalFreeze?'Archivé et gelé':
      undoArchiveState.serverFreeze?.externalFreeze?'Archivé (déjà gelé)':
      undoArchiveState.serverFreeze?.reason==='job_in_flight'?'Archivé (vérification en fin de mission)':
      undoArchiveState.serverFreeze?.reason==='role_protected'?'Archivé sans mise en sommeil':
      undoArchiveState.serverFreeze?.reason==='shared_active_thread'?'Archivé (agent partagé actif)':
      'Archivé'
    ):''
    const undoHtml=undoArchiveState?'<div class="undoArchiveBar" role="status"><span><strong>'+esc(undoLabel)+'</strong><span>'+esc(undoArchiveState.title)+'</span></span>'+
      button('undoArchive','Undo2','Annuler','Rouvrir ce fil.', 'small outlined',undoArchiveState.threadId)+'</div>':''

    const bodyParts=[]
    const pinnedDisc=pinnedDiscussionsList()
    if(pinnedDisc)bodyParts.push(['pinned-discussions',pinnedDisc])
    const discussions=discussionList()
    if(discussions)bodyParts.push(['agent-discussions',discussions])
    if(mode==='labels'){
      const primary=primaryGroups(s.labels,s.agentLabels)
      const roots=topAgents()
      const tree={labels:s.labels,agents:roots,primary,agentLabels:roots.filter(a=>a.root_order==null&&primary.has(a.id)).map(a=>primary.get(a.id))}
      const rootItems=containerItems(tree,null)
      for(const entry of rootItems){
        if(entry.kind==='label')bodyParts.push(['lbl:'+entry.item.id,labelBranch(entry.item,tree)])
        else if(matchesPin(entry.item))bodyParts.push(['root-ag:'+entry.item.id,person(entry.item,false,{parentLabel:null,useBadge:true})])
      }
      if(!s.offline)bodyParts.push(['root-tail','<div class="rootTailDrop" data-root-tail="1"></div>'])
      const unclassified=roots.filter(a=>!primary.has(a.id)&&a.root_order==null)
      const isUngrOpen=ungroupedOpen??!primary.size
      if(unclassified.length){
        const byRepo=Map.groupBy(unclassified,a=>a.project)
        const ungrBody=isUngrOpen?[...byRepo.entries()].map(([pid,rows])=>{
          const p=project(pid)
          return '<div class="treeNode"><div class="ungrRepo"><strong>'+esc(p?.name||'Projet')+'</strong><span class="folderCount">'+rows.length+'</span></div>'+
            rows.sort(byPosition).map(a=>person(a,false,{useBadge:true,inUngrouped:true})).join('')+'</div>'
        }).join(''):''
        bodyParts.push(['unclassified','<div class="ungrSection"><div class="gRow"'+(!s.offline?' data-unclassify-drop="1"':'')+'><button class="fold" aria-expanded="'+isUngrOpen+'" data-act="foldUngrouped">'+
          '<i class="arrow"></i><span class="nm">Non classés</span></button><span class="folderCount">'+unclassified.length+'</span></div>'+
          (isUngrOpen?'<div class="treeBranch">'+ungrBody+'</div>':'')+'</div>'])
      }
      if(!s.offline)bodyParts.push(['new-label-btn',button('newLabel','FolderPlus','Nouveau dossier','Créer un dossier global à la racine.','fill navTool','')])
      bodyParts.push(['federated-others',federated('',true)])
    }else{
      const lists=headingLists(s)
      for(const {node,kind,id} of lists.get('root')||[]){
        const html=kind==='bp'?businessProjectBranch(node,lists):branch(node,lists,'root',id)
        bodyParts.push([kind+':'+id,html])
      }
      bodyParts.push(['federated-others',federated('',true)])
      if(s.projects.length>1)bodyParts.push(['manage-bp-btn',button('manageBusinessProjects','Layers','Gérer les projets métier','Regrouper plusieurs répertoires sous un même projet métier.','fill navTool')])
    }
    const settledAgents=s.agents.filter(a=>isSettled(a)).sort((a,b)=>(b.lastActivity?.ended||0)-(a.lastActivity?.ended||0))
    const settledHtml=settledAgents.length?'<div class="settledSection"><div class="gRow settledHead"><button class="fold" aria-expanded="'+settledOpen+'" data-act="foldSettled" data-tip="Fils temporaires inactifs rangés au calme. Les agents permanents, pilotes et épinglés restent toujours dans vos dossiers.">'+
      '<i class="arrow"></i>'+icon('Moon',14)+'<span class="nm">Au calme</span></button><span class="folderCount">'+settledAgents.length+'</span></div>'+
      (settledOpen?'<div class="treeBranch">'+settledAgents.map(a=>person(a,false,{useBadge:hasLabels()})).join('')+'</div>':'')+'</div>':''
    const localArchived=s.agents.filter(a=>!a.latest&&a.hasArchived)
    const archivedCount=s.archivedExcluded?Number(s.archivedAgentsCount||0):localArchived.length
    if(archivedStation!==(stationNow?.id||'')){archivedStation=stationNow?.id||'';archivedRows=[];archivedNext=null;archivedOpen=false}
    const shownArchived=s.archivedExcluded?archivedRows:localArchived
    const archivedHtml=archivedCount>0?'<div class="archivedSection"><div class="gRow archivedHead"><button class="fold" aria-expanded="'+archivedOpen+'" data-act="foldArchivedAgents" data-tip="Agents dont toutes les conversations sont archivées. Chargés à la demande.">'+
      '<i class="arrow"></i>'+icon('Archive',14)+'<span class="nm">Archivés</span></button><span class="folderCount">'+archivedCount+'</span></div>'+
      (archivedOpen?'<div class="treeBranch">'+(archivedLoading&&!shownArchived.length?waiting('Chargement des archivés'):shownArchived.map(a=>
        '<div class="aRow actorRow"'+rightMenu('agent',a.id,'')+'><button class="person" data-act="history" data-id="'+esc(a.id)+'" aria-label="'+esc(a.name)+'">'+
        emblem(s,stationNow,'agent',a.id,'Archive')+agentBody(s,stationNow,a,'',' · Archivé')+'</button></div>').join('')+
        (archivedNext!==null?'<div class="line wrap">'+button('moreArchivedAgents','ChevronDown','Voir plus…','Charger la page suivante des agents archivés.','small outlined')+'</div>':''))+'</div>':'')+'</div>':''
    const scoped=selectedProject||selectedStation||listening||states.size||onlyPinned
    let changed=false
    if(scoped){
      changed=draw(nav(),controlsHtml+(federated('')||note('Aucun agent pour ces filtres.')))
    }else{
      const panel=nav()
      if(navDirectDraw){
        panel.replaceChildren()
        resetRows(panel)
        rendered.delete(panel)
        navDirectDraw=false
      }
      const parts=[
        ['nav-undo',undoHtml],
        ['nav-controls',controlsHtml],
        ['nav-multi',multiHtml],
        ['nav-quick',quickHtml],
        ['nav-terminals',unfiledTerminals(quickHtml)],
        ['nav-snoozed',snoozedHtml],
        ...bodyParts,
        ['nav-settled',settledHtml],
        ['nav-archived',archivedHtml]
      ]
      const sig=parts.map(([k,v])=>k+'='+v).join('\n')
      if(sig!==lastNavPartsSig){
        lastNavPartsSig=sig
        rendered.delete(panel)
        updateRows(panel,parts)
        changed=true
      }
    }
    const active=s.f?.agent
    const checkEmpty=active!==lastVisibleAgent&&(agent(lastVisibleAgent)?.emptyCandidate||agent(active)?.emptyCandidate)
    if(!scoped&&(changed||checkEmpty)){
      // Une fiche directe vide créée par une ancienne version ne doit
      // masquer ni une vraie conversation ni une branche du collaborateur.
      const nested=new Set()
      for(const row of nav().querySelectorAll('[data-child-tile^="child:"]')){
        const [,parent,id]=row.dataset.childTile.split(':')
        const project=agent(parent)?.project
        const job=s.children.get(project)?.find(j=>j.agent===parent&&j.id===id)
        const address=job?.address||agent(job?.linked)?.address
        if(address)nested.add(project+':'+address)
      }
      for(const el of nav().querySelectorAll('.actorRow .person[data-act=agent]')){
        const a=agent(el.dataset.id)
        el.closest('.actorRow').hidden=!!(a?.emptyCandidate&&!a.lastActivity&&!a.hasDraft&&!a.favorite&&!a.quick_access&&
          !a.manual_name_override&&!a.manual_label_override&&!a.pilot&&a.id!==s.f?.agent&&!branchesOf(a).length&&
          !s.children.get(a.project)?.some(j=>j.agent===a.id)&&!s.jobs.some(j=>j.owner===a.id)&&nested.has(a.project+':'+a.address))
      }
    }
    lastVisibleAgent=active
    if(!navDirectDraw)refreshCards()
    if(nav().scrollTop!==scroll)nav().scrollTop=scroll
    if(changed&&!scoped&&!s.offline&&!onlyPinned){
      attachSidebarDnd(nav(),{
        state:s,selectedIds,selectedFrom,visibleOrder:visibleAgentOrder,
        onSort:async(section,ids,scope)=>{
          try{await api.reorderTree({section,ids,scope});await go('refresh')}
          catch(error){fail(error)}
        },
        onSpringOpen:async lid=>{
          const l=label(lid)
          if(remote()){expanded['lbl:'+lid]=true;showFolds();return}
          if(l&&l.collapsed){await api.label({data:{id:lid,collapsed:false}});await go('refresh')}
        },
        onUnclassify:async ids=>{
          await api.reorderTree({unclassify:true,moving:ids.map(id=>({kind:'agent',id}))})
          ungroupedOpen=true;saveFolds()
          selectedIds.clear();selectedFrom.clear()
          await go('refresh')
          toast(ids.length>1?ids.length+' fils déplacés dans Non classés.':'Fil déplacé dans Non classés.')
        },
        onReorder:async({parent,movingRefs,anchorRef,pos,removeFromLabel,copy})=>{
          const existing=containerItems({labels:s.labels,agents:s.agents,agentLabels:s.agentLabels},parent)
          const ordered=computeInsertList(existing,movingRefs,anchorRef,pos)
          await api.reorderTree({parent,moving:movingRefs,order:ordered,removeFromLabel,copy})
          if(parent){
            if(remote()){expanded['lbl:'+parent]=true;saveFolds()}
            else{const l=label(parent);if(l?.collapsed)await api.label({data:{id:parent,collapsed:false}})}
          }
          await go('refresh')
        }
      })
    }
  }
  updateLinks()
}
function navMore(_id,el){
  const unseen=s.alerts.filter(a=>!a.seen).length
  const link=(name,symbol,label)=>item('panel',symbol,label,label,name)
  popup(el,(s.p||s.screen?item(s.screen?'returnToWork':'history','MessagesSquare',s.screen?'Revenir au travail':'Conversations et archives','Retrouver les conversations et les archives.'):'')+
    item('destination','Network','Activité','Suivre les missions et les incidents.','activity')+
    (s.alerts.length?link('alerts','Bell','Notifications'+(unseen?' · '+unseen:'')):'')+
    (enabled('bridget')?link('directory','ContactRound','Répertoire Bridget'):'')+
    (enabled('kairn')?link('kairn','Compass','Kairn'):'')+
    (enabled('iris')?link('iris','GitPullRequest','Iris'):''),'navMore')
}
export function updateLinks(){
  const known=s.pendingIssues&&Date.now()-s.pendingIssues.at<45000&&!s.offline
  const pending=attentionJobs(s.jobs).length+(known?s.pendingIssues.count:0)
  const inbox=button('destination','Inbox','','À traiter. Demandes et blocages de ce poste.','destination','attention',
    s.screen==='attention'?'aria-current="page"':'','À traiter'+(pending?' ('+pending+')':''))
  const more=s.alerts.some(a=>!a.seen)?'Autres commandes, nouvelles notifications':'Autres commandes'
  draw($('#links'),button('scope','SlidersHorizontal','','Filtres','railFilter','posts','aria-haspopup="true"')+
    button('scope','Folder','','Projets. Filtrer ou ajouter un projet.','','projects','aria-haspopup="true"')+
    (pending?inbox.replace('</button>','<span aria-hidden="true" class="needCount">'+pending+'</span></button>'):inbox)+
    (s.offline?'':button('startConversation','SquarePen','','Nouvelle conversation.','','','aria-haspopup="true"'))+
    button('navMore','Ellipsis','',more,'','','aria-haspopup="true"'))
  filters()
  draw($('#usageLink'),button('destination','ChartNoAxesCombined','Consommation',
    'Consommation. Jetons, coût estimé et abonnements partagés de tous les projets.','destination','usage',
    s.screen==='usage'?'aria-current="page"':''))
}
function mobileWork(_id,el){
  if((!s.f&&!s.p)||s.screen)return
  const action=(act,glyph,name,id)=>item(act,glyph,name,name,id)
  popup(el,(s.f?action('agentUsage','ChartNoAxesCombined','Consommation de l’agent')+
    action('mosaic','PanelsTopLeft','Mosaïque'):'')+
    (vaultButtons()&&!$('#tools .vaultTool')?.offsetWidth?action('vault','KeyRound','Coffre'):'')+
    (s.p?(s.f?action('showBrowser','Globe','Navigateur'):'')+action('panel','Files','Fichiers du projet','files')+
      action('panel','GitCompare','Modifications du projet','diff')+
      action('togglePanel','PanelRight',s.panel?'Fermer le volet':'Afficher le volet'):'')+
    action('theme',theme.etat().estSombre?'Sun':'Moon',theme.etat().estSombre?'Thème clair':'Thème sombre'))
}
export function header(){
  const themeButton=vaultButtons()+button('diffusion','ScreenShare','','Diffusion. Masquer les conversations, les outils et les données privées avant de partager cet écran.','shareTool','','','Diffusion')+button('theme',theme.etat().estSombre?'Sun':'Moon','','Passer au thème '+(theme.etat().estSombre?'clair.':'sombre.'))
  if(s.screen){
    draw($('#heading'),'<strong class="screenTitle">'+esc(s.screenTitle)+'</strong>')
    draw($('#tools'),button('returnToWork','MessagesSquare',s.f?'Revenir au fil':'Revenir au bureau',
      'Retrouver la conversation, le brouillon et les outils ouverts.','workBack')+
      (s.screen==='tools'?'':button('refreshOverview','RefreshCw','',s.screen==='mission'?'Actualiser la conversation de la mission.':'Actualiser les mesures sans renvoyer de message.','updateOverview'))+themeButton)
    return
  }
  const f=s.f,a=agent(f?.agent)
  const skip=(next,off)=>button(next?'forward':'previous',next?'ArrowRight':'ArrowLeft','','Revenir à la conversation '+(next?'suivante':'précédente')+'.','',null,off?'disabled':'')
  draw($('#heading'),(s.returnScreen?button('returnScreen','ArrowLeft',s.returnScreen.title,
    'Revenir à la vue précédente avec les filtres et la date sélectionnée.','returnScreen'):'')+(s.trail.length>1&&!s.returnScreen?'<div class="line hist">'+skip(false,s.index<1)+skip(true,s.index>=s.trail.length-1)+'</div>':'')+
    (a?'<button class="name" data-act="profile" data-id="'+a.id+'" data-tip="Modifier le rôle, les consignes et les réglages de cet agent.">'+esc(a.name)+'</button>'+
      (f.title===a.name?
        button('context','Ellipsis','','Actions de cette conversation. Renommer, ajouter aux favoris ou retrouver un autre fil.','compactTopic','thread:'+f.id):
        button('context','',f.title,'Titre et actions de cette conversation. Renommer, ajouter aux favoris, classer ou retrouver un autre fil.','topic','thread:'+f.id)
        .replace('</button>',icon('ChevronDown',13)+'</button>')):
      (s.p?'<button class="name" data-act="settings" data-id="project" data-tip="Paramètres du dossier '+esc(s.p.root)+'">'+esc(s.p.name)+'</button>':'')))
  const tool=(id,i,tip)=>button('panel',i,'',tip,s.panel?.type===id?'isOn':'',id)
  const sep='<i class="split"></i>'
  draw($('#tools'),(f?button('mosaic','PanelsTopLeft','','Mosaïque. Ouvrir des conversations côte à côte ou rappeler une disposition.','mosaicTool','','','Mosaïque')+
    button('agentUsage','ChartNoAxesCombined','','Consommation liée à cet agent. Seules les mesures prouvées sur ce poste sont attribuées.')+
    button('findMessages','Search','','Rechercher dans cette conversation. Retrouver mes messages et ouvrir le passage correspondant.'):'')+(s.p?tool('files','Files','Fichiers du projet sur le Mac. Lire une pièce ou la joindre à la saisie.')+
    tool('diff','GitCompare','Changements Git dans le dossier du Mac. Aucun changement de branche.')+
    (f?button('showBrowser','Globe','','Ouvrir les applications détectées sur les postes et le navigateur partagé. Glisser pour placer sa fenêtre.','browserTool','','draggable="true"','Navigateur'):'')+
    (remote()?sep:tool('web','PanelRightOpen','Aperçu web local dans le volet du Mac.')+sep+
    button('terminal','SquareTerminal','Terminal','Terminal du dossier local, même avec une mission distante. Ctrl + accent grave.','tool '+(s.terminal?'isOn':'')))+
    button('togglePanel','PanelRight','','Afficher ou masquer le volet de travail.',s.panel?'isOn':'')+sep:'')+
    themeButton+((f||s.p)&&browser?button('mobileWork','Ellipsis','',f?'Fichiers, modifications, consommation et apparence.':'Fichiers, modifications et apparence.','moreWork',null,'aria-haspopup="true"','Autres outils'):'')+
    (f&&!f.archived?button('mobileComposerTools','SlidersHorizontal','','Options de ce fil. Modèle, voix et délégation.','mobileComposerTools',null,
      'id="mobileComposerTools" data-popup="true" aria-haspopup="true"'+(s.offline?' disabled':'')):''))
}
export function homeScreen(){
  const p=s.p
  $('.foot').replaceChildren()
  if(s.noTree){
    $('.feed').innerHTML='<div class="emptyHome">'+mark+'<h1>Poste des conversations indisponible</h1>'+
      note('Les mesures de Bridget restent accessibles. Vous pouvez aussi ouvrir un autre poste.')+
      button('retryStation','RefreshCw','Revoir la connexion','Relire le poste des conversations. Aucun envoi.','outlined')+
      button('stations','Monitor','Ouvrir un poste','Voir les postes associés.','outlined')+'</div>'
    return
  }
  $('.feed').innerHTML='<div class="emptyHome">'+mark+'<h1>'+esc(p?p.name:'Bridget Desktop')+'</h1>'+
    (p?'<p>'+(agents(p).length?'Choisissez un agent à gauche pour reprendre sa conversation.':'Ajoutez votre premier agent. Vous pourrez ensuite lui écrire dans ce projet.')+'</p>'+
      '<div class="line wrap">'+button('newAgent','UserRoundPlus','Ajouter un agent','Créer un profil local, confier des missions à Bridget ou rattacher un agent.','primary',p.id)+
      button('settings','Plug','Liaisons','Activer ou couper Bridget, Kairn ou Iris pour ce projet.','outlined','project')+'</div>':
    '<p>Créez un projet ou ouvrez le dossier dans lequel vous travaillez.</p>'+
    button('newProject','Plus','Nouveau projet','Créer un dossier et commencer une conversation.','primary')+
    button('project','FolderOpen','Ouvrir un dossier existant','Choisir un dossier sur ce poste.','outlined')+
    button('settings','Settings','Paramètres','Modèles locaux, liaisons et préférences du bureau.','textlink'))+'</div>'
}

// Rôle donné par l'utilisateur. Rien ne s'affiche si le service ne le connaît pas.
const advisorScope=a=>s.advisors?.[a.id]||null
const advisorTips={project:'Conseiller : peut réorienter et arrêter les agents de ce projet, en votre nom.',
  all:'Conseiller : peut réorienter et arrêter tous les agents, en votre nom.'}
function advisorItems(a){
  if(!s.advisors||!enabled('bridget',project(a.project))||a.kind==='local')return ''
  const scope=advisorScope(a)
  return '<hr>'+(scope?item('advisorAll','ShieldCheck',scope==='all'?'Limiter le conseiller à ce projet':'Étendre le conseiller à tous les projets','Changer la portée de ce rôle après confirmation.',a.id+':'+(scope==='all'?'project':'all'))+
      item('advisorEnd','ShieldOff','Retirer le rôle de conseiller','Cet agent ne pourra plus réorienter ni arrêter les autres.',a.id):
    item('advisor','ShieldCheck','Promouvoir conseiller','Lui permettre de réorienter et d’arrêter les autres agents, en votre nom.',a.id))
}
async function loadAdvisors(){
  if(s.offline)return
  const roles=await api.advisors()
  const before=JSON.stringify(s.advisors)
  s.advisors=roles
  if(before!==JSON.stringify(roles)&&!$('#find')?.value)navigation()
}
async function markReading(scope,read){
  const members=readingScopes(s).get(scope)
  const snapshot=[]
  if(members?.size){
    for(const id of members){
      const a=agent(id)
      if(!a)continue
      snapshot.push({a,markedUnread:a.markedUnread,lastRead:a.lastActivity?a.lastActivity.read:undefined})
      a.markedUnread=!read
      if(read&&a.lastActivity)a.lastActivity={...a.lastActivity,read:true}
    }
    if(snapshot.length)navigation()
  }
  try{
    const result=await api.seen({scope,read})
    if(!Number.isInteger(result?.count))throw Error('Actualisez le Bureau de ce poste pour modifier la lecture.')
    await go('refresh')
    if(!result.count)toast('Aucune conversation dans cette branche.')
  }catch(error){
    if(snapshot.length){
      for(const row of snapshot){
        row.a.markedUnread=row.markedUnread
        if(row.a.lastActivity&&row.lastRead!==undefined)row.a.lastActivity={...row.a.lastActivity,read:row.lastRead}
      }
      navigation()
    }
    throw error
  }
}

// Menu contextuel et fiche partagent les mêmes commandes.
async function context(value,el,event){
  const parts=value.split(':')
  const type=parts[0],id=parts[1],ctxLabel=parts[2]||''
  const pos=event?.type==='contextmenu'?{x:event.clientX,y:event.clientY}:null
  const p=project(id),a=agent(id),g=group(id),l=label(id)
  const key=type+':'+id
  const reading=!s.offline&&!(type==='agent'&&selectedIds.size>=2&&selectedIds.has(id))&&['agent','group','project','bp','label'].includes(type)&&!(type==='agent'&&(!a||moving(a)))?
    item('markRead','CheckCheck','Marquer comme lu','Marquer toutes les conversations de cette branche, archives comprises.',key)+
    item('markUnread','Mail','Marquer comme non lu','Garder un rappel sur chaque conversation de cette branche, archives comprises.',key)+'<hr>':''
  const head=title=>'<span class="menuTitle">'+esc(title)+'</span>'+reading
  let html
  if(type==='agent'&&a&&!s.offline&&selectedIds.size>=2&&selectedIds.has(id)){
    const n=selectedIds.size
    html=head(n+' fils sélectionnés')+
      item('openLabelsMenu','Tags','Libellés…','Ajouter ou retirer des dossiers sur ces '+n+' fils.',id+':'+ctxLabel)+
      item('multiNewLabel','FolderPlus','Créer un dossier avec ces '+n+' fils','Créer un nouveau dossier et y classer cette sélection.',id)+
      '<hr>'+item('batchPin','Pin','Épingler / Désépingler','Basculer l’épingle en tête de dossier pour ces '+n+' fils.',id)+
      item('batchQuick','Zap','Accès rapides','Ajouter ou retirer ces '+n+' fils des accès rapides.',id)+
      (ctxLabel?item('removeFromLabel','FolderMinus','Retirer de ce dossier','Retirer ces '+n+' fils de « '+esc(label(ctxLabel)?.name||'ce dossier')+' » sans supprimer les conversations.',id+':'+ctxLabel):'')
    return popup(el,html,'',pos)
  }
  if(type==='terminalCard'){
    const row=liveTerminals.get(id)||terminalCards.get(id)
    if(!row)return
    const choice=(action,symbol,title)=>item('classTerminal',symbol,title,'Classer cette session dans un projet du Bureau.',action+':'+id)
    html=head(row.name)+
      item('terminalCard','MessagesSquare','Ouvrir tout de suite','Ouvrir la conversation en lecture et écriture sans choisir de projet.',id)+
      choice('agent','FolderInput','Classer dans un projet…')+
      '<hr>'+item('openTerminalAction','Pin','Épingler dans le dossier','Ouvrir et épingler cette session.','pinAgent:'+id)+
      item('openTerminalAction','Zap','Placer dans les accès rapides','Placer cette session en haut de la colonne.','toggleQuickAccess:'+id)+
      choice('openLabelsMenu','Tags','Libellés…')+
      choice('profile','Contact','Modifier la fiche')
  }
  const move=a&&canTransfer()?item('transfer','ArrowRightLeft',transferText(a),'Déplacer les fils, les pièces et les brouillons. La session et le dossier restent sur leur machine.',id):''
  if(type==='agent'&&a&&moving(a))html=head(a.name)+
    (!moving(a)&&!s.offline?item('openLabelsMenu','Tags','Libellés…','Retrouver cet agent par un ou plusieurs noms de groupe.',id+':'+ctxLabel):'')+
    item('profile','Contact','Voir la fiche','Consulter le rôle et les consignes.',id)+move+
    item('history','History','Ses conversations','Retrouver ses fils et ses archives.',id)+
    (moving(a)?'':item('new','MessageSquarePlus','Nouveau fil','Conversation vide sans créer un autre agent.',id))+
    (!moving(a)&&!s.offline?'<hr>'+item('toggleQuickAccess','Zap',a.quick_access?'Retirer des accès rapides':'Placer dans les accès rapides','Déplacer la ligne entre son dossier et le haut de la colonne. Le projet reste le même.',id)+
      (ctxLabel?item('removeFromLabel','FolderMinus','Retirer de ce dossier','Enlever uniquement ce libellé sans supprimer la conversation.',id+':'+ctxLabel):''):'')
  else if(type==='agent'&&a)html=head(a.name)+move+
    (project(a.project)?.settings?.terminalSpace&&!s.offline?item('classTerminal','FolderInput','Classer dans un projet…','Déplacer cette conversation et son historique dans un projet du Bureau.','agent:'+id):'')+
    item('openLabelsMenu','Tags','Libellés…','Retrouver cet agent par un ou plusieurs noms de groupe.',id+':'+ctxLabel)+
    (a.latest&&s.f&&a.latest!==s.f.id?item('placeAside','PanelsTopLeft','Ouvrir à droite','Garder le fil actuel en vue et ouvrir cet agent à côté.',a.latest):'')+
    item('profile','Contact','Modifier la fiche','Nom, consignes, groupe et réglages par défaut de cet agent.',id)+
    (api.archiveList&&a.kind==='contact'?item('agentArchive','History','Retrouver son historique','Chercher l’identité exacte de ce contact dans les archives locales.',id):'')+
    item('history','History','Ses conversations','Retrouver les autres fils de cet agent. Les archives restent consultables.',id)+
    item('new','MessageSquarePlus','Nouveau fil','Conversation vide avec cet agent. Aucun agent supplémentaire ne sera lancé.',id)+
    (a.latest&&!s.offline?'<hr>'+(isSnoozed(a)?item('wakeSnooze','BellRing','Sortir de veille','Remettre ce fil dans ses dossiers actifs.',a.latest):
      item('snoozeMenu','Clock3','Mettre en veille…','Couper les notifications intermédiaires et la voix auto sauf blocage ou échec.',a.latest))+
      item('archiveAndFreeze','Archive','Archiver','Mettre l’agent en sommeil après ses travaux si tous ses fils sont archivés, sauf s’il est titulaire ou suppléant.',a.latest):'')+
    '<hr>'+item('pinAgent','Pin',a.favorite?'Retirer l’épingle':'Épingler dans le dossier','Garder cet agent en tête de son dossier.',id)+
    item('toggleQuickAccess','Zap',a.quick_access?'Retirer des accès rapides':'Placer dans les accès rapides','Déplacer la ligne entre son dossier et le haut de la colonne. Le projet reste le même.',id)+
    (ctxLabel?item('removeFromLabel','FolderMinus','Retirer de ce dossier','Enlever uniquement ce libellé sans supprimer la conversation.',id+':'+ctxLabel):item('agentGroup','FolderInput','Changer de groupe','Déplacer le profil et toutes ses conversations dans le même projet.',id))+advisorItems(a)+(!s.offline&&enabled('bridget',project(a.project))&&a.kind!=='local'?item('transferMaintainer','ShieldCheck','Transférer le rôle de mainteneur','Donner le mandat de maintenance Bridget à cet agent après confirmation.',id):'')
  if(type==='label'&&l&&!s.offline)html=head(l.name)+
    item('newLabel','FolderPlus','Créer un sous-dossier','Ajouter un dossier fils dans '+l.name+'.',id)+
    item('editLabel','Pencil','Renommer ou déplacer','Changer le nom ou le dossier parent.',id)+
    '<hr>'+item('unlabel','FolderMinus','Dissoudre le dossier','Remonter les sous-dossiers au niveau supérieur sans supprimer les conversations.',id)
  if(type==='project'&&p)html=head(p.name)+
    (p.settings?.terminalSpace?item('findTerminal','Terminal','Retrouver un terminal','Chercher une session CLI active à ouvrir dans le Bureau.',id):(
      item('newAgent','UserRoundPlus','Ajouter un agent','Créer un profil ou rattacher un agent du projet existant.',id)+
      item('newGroup','FolderPlus','Créer un groupe','Ranger vos agents. Vous pourrez imbriquer les groupes.',id)+
      (api.archiveList?item('archiveList','History','Récupérer des conversations','Choisir les échanges à importer depuis une archive locale.',id):'')+
      (enabled('bridget',p)?item('directory','ContactRound','Répertoire Bridget','Rattacher un agent déjà connu de Bridget.',id):'')+
      '<hr>'+item('projectSettings','Settings','Paramètres du projet','Changer les liaisons et les réglages de ce dossier.',id)))
  if(type==='group'&&g)html=head(g.name)+
    item('newAgent','UserRoundPlus','Ajouter un agent','Ajouter un profil dans ce groupe.',g.project+':'+id)+
    item('newGroup','FolderPlus','Créer un sous-groupe','Ajouter un groupe dans ce groupe.',g.project+':'+id)+
    item('editGroup','Pencil','Renommer ou déplacer','Changer le nom ou le groupe parent.',id)+
    item('ungroup','FolderMinus','Dissoudre le groupe','Conserver les agents et les sous-groupes au niveau supérieur.',id)
  let owner=a
  if(type==='thread'){
    const f=id===s.f?.id?s.f:await api.thread({id})
    owner=agent(f.agent)
    if(moving(agent(f.agent)))html=head(f.title)+item('history','History','Ses conversations','Consulter les autres fils de cet agent.',f.agent)
    else html=head(f.title)+item('resultLibrary','Library','Résultats','Retrouver les résultats du fil et les épingles de cet appareil.',id)+item('rename','Pencil','Renommer','Choisir le titre. Le renommage automatique ne le remplacera plus.',id)+
      item('pinThread','Star',f.favorite?'Retirer des favoris':'Ajouter aux favoris','Classer ce fil dans les conversations favorites.',id)+
      (!f.archived&&!s.offline?(Number(f.snoozedUntil)>Date.now()?item('wakeSnooze','BellRing','Sortir de veille','Remettre ce fil dans ses dossiers actifs.',id):
        item('snoozeMenu','Clock3','Mettre en veille…','Couper les notifications non bloquantes jusqu’à l’échéance choisie.',id)):'')+
      item('passOn','ArrowRightLeft','Transmettre à un autre agent…','Un autre agent répondra à la suite de cette conversation.',id)+
      item('archive',f.archived?'ArchiveRestore':'Archive',f.archived?'Rouvrir et réactiver':'Archiver',f.archived?'Réactiver l’agent si le Bureau l’a gelé.':'L’agent reste actif s’il a une fonction, un autre fil ou un travail en cours.',id)+
      '<hr>'+item('history','History','Autres conversations','Afficher les conversations de cet agent, archives comprises.',f.agent)+
      item('new','MessageSquarePlus','Nouveau fil','Nouvel échange avec cet agent, sans créer de sous-agent.',f.agent)
  }
  if(type==='bp'&&businessProject(id))html=head(businessProject(id).name)
  if(['agent','group','project','bp','label'].includes(type))html=(html||'')+item('projectMarks','Shapes','Paramètres du projet','Changer la marque, le groupe ou les liaisons dans Projets.',value)
  if(silenioDetected()&&['agent','group','project','bp','label','thread'].includes(type)&&!s.offline){
    html=(html||'')+item('silenioScope','ShieldCheck','Protection Silenio…','Régler ou hériter la protection Silenio pour cet élément.',type+':'+id)
  }
  const current=type==='thread'?id:type==='agent'&&a?(s.f?.agent===a.id?s.f.id:a.latest):null
  if(current&&!s.offline&&!moving(owner))
    html+='<hr>'+item('deleteConversation','Trash2','Supprimer le fil','Retirer cette conversation du Bureau uniquement.',current)
  if(html)popup(el,html,'',pos)
}
function openLabelDialog(parentId='',assignIds=[],existing=null){
  const heading=existing?'Modifier le dossier':assignIds.length?'Créer un dossier avec '+assignIds.length+(assignIds.length>1?' fils':' fil'):parentId?'Créer un sous-dossier':'Créer un dossier'
  formDialog(heading,
    input('name','Nom du dossier',existing?.name||'','required maxlength="180" autocapitalize="sentences"')+
    select('parent','Emplacement',labelOptions(existing?.id||null),existing?existing.parent||'':parentId)+
    (assignIds.length?check('moveMode','Déplacer '+(assignIds.length>1?'ces fils':'ce fil')+' dedans (décocher pour ajouter le libellé en plus)',true):''),
    existing?'Enregistrer':'Créer',async v=>{
      const row=await api.label({data:{id:existing?.id,name:v.name,parent:v.parent||null}})
      if(assignIds.length){
        await api.setAgentLabels(v.moveMode?{agents:assignIds,replace:[row.id],manual:true}:{agents:assignIds,add:[row.id],manual:true})
        selectedIds.clear()
      }
      navViewPref='labels';saveFolds()
      await go('refresh')
      toast(existing?'Dossier mis à jour.':'Dossier « '+row.name+' » créé.')
    })
}
function openLabelsDialog(agentIds){
  const list=agentIds.map(agent).filter(Boolean)
  if(!list.length)return
  const sorted=s.labels.slice().sort((a,b)=>labelPath(s.labels,a.id).localeCompare(labelPath(s.labels,b.id),'fr'))
  const d=dialog(list.length>1?'Libellés · '+list.length+' fils':'Libellés · '+list[0].name,
    '<div class="stack">'+
    (sorted.length?note('Un fil apparaît une seule fois dans la colonne. Ses autres groupes restent disponibles dans la recherche.'):empty('Aucun dossier global','Créez un premier dossier pour classer vos agents librement.'))+
    '<div class="historyHits">'+sorted.map(l=>{
      const cnt=list.filter(a=>agentLabelLinks(a.id).some(x=>x.label===l.id)).length
      const checked=cnt===list.length,indet=cnt>0&&cnt<list.length
      const src=list.length===1&&cnt===1?(agentLabelLinks(list[0].id).find(x=>x.label===l.id)?.source==='t3'?'T3':'Bridget'):(indet?cnt+'/'+list.length:'')
      return '<label class="hit archiveRow"><input type="checkbox" value="'+esc(l.id)+'" '+(checked?'checked':'')+' data-indet="'+(indet?'1':'0')+'">'+
        '<span class="grow"><strong>'+esc(labelPath(s.labels,l.id))+'</strong></span>'+(src?'<small>'+esc(src)+'</small>':'')+'</label>'
    }).join('')+'</div><div class="line wrap away">'+
    '<button type="button" class="bt outlined" id="newLblFromPick">Nouveau dossier…</button>'+
    button('dismissDialog','','Fermer','Fermer cette fenêtre.','primary')+'</div></div>')
  for(const box of all('input[data-indet="1"]',d))box.indeterminate=true
  for(const box of all('input[type=checkbox]',d))box.onchange=async()=>{
    try{
      await api.setAgentLabels(box.checked?{agents:agentIds,add:[box.value],manual:true}:{agents:agentIds,remove:[box.value],manual:true})
      await go('refresh')
    }catch(e){box.checked=!box.checked;fail(e)}
  }
  $('#newLblFromPick',d).onclick=()=>{closeDialog();openLabelDialog('',agentIds)}
}
function openBatchPicker(mode,el){
  const ids=[...selectedIds]
  if(ids.length<2)return
  const sorted=s.labels.slice().sort((a,b)=>labelPath(s.labels,a.id).localeCompare(labelPath(s.labels,b.id),'fr'))
  const html='<span class="menuTitle">'+(mode==='move'?'Déplacer '+ids.length+' fils vers':'Ajouter un libellé à '+ids.length+' fils')+'</span>'+
    sorted.map(l=>item(mode==='move'?'batchApplyMove':'batchApplyAdd','Folder',labelPath(s.labels,l.id),'',l.id)).join('')+
    (mode==='move'?'<hr>'+item('batchApplyUnclassify','FolderMinus','Déplacer dans Non classés','Retirer tous les libellés de ces '+ids.length+' fils.',''):'')
  popup(el,html)
}
export function openBusinessProjectsModal(){
  const bps=s.businessProjects||[]
  const d=dialog('Projets métier et répertoires',
    '<div class="stack">'+note('Chaque répertoire appartient à un seul projet métier (1 Projet → N Répertoires) pour partager le nom et la liaison Kairn. Git, le terminal et Iris restent propres à chaque répertoire.')+
    '<h3>Projets métier</h3><div class="historyHits">'+bps.map(b=>{
      const count=s.projects.filter(p=>p.business_project===b.id).length
      return '<div class="hit archiveRow"><span class="grow"><strong>'+esc(b.name)+'</strong><small>'+count+(count>1?' répertoires':' répertoire')+(b.kairn_project?' · Kairn : '+esc(b.kairn_project):'')+'</small></span>'+
        '<button type="button" class="bt outlined small" data-edit-bp="'+esc(b.id)+'">Modifier</button></div>'
    }).join('')+'</div>'+
    '<h3>Répertoires sur disque</h3><div class="historyHits">'+s.projects.map(p=>'<div class="hit archiveRow"><span class="grow"><strong>'+esc(p.name)+'</strong><small>'+esc(p.root)+'</small></span>'+
      '<select class="textBox" data-assign-repo="'+esc(p.id)+'" aria-label="Projet métier de '+esc(p.name)+'">'+
      bps.map(b=>'<option value="'+esc(b.id)+'" '+(b.id===p.business_project?'selected':'')+'>'+esc(b.name)+(b.kairn_project?' · Kairn: '+esc(b.kairn_project):'')+'</option>').join('')+
      '</select></div>').join('')+'</div>'+
    '<div class="line wrap away"><button type="button" class="bt outlined" id="newBpBtn">Nouveau projet métier</button>'+
    button('dismissDialog','','Fermer','Fermer cette fenêtre.','primary')+'</div></div>','wide')
  for(const btn of all('[data-edit-bp]',d))btn.onclick=()=>{
    const cur=businessProject(btn.dataset.editBp)
    if(!cur)return
    formDialog('Modifier le projet métier',
      input('name','Nom du projet métier',cur.name,'required maxlength="180"')+
      input('kairnProject','Projet Kairn partagé (laisser vide pour utiliser celui de chaque répertoire)',cur.kairn_project||'','maxlength="160"'),
      'Enregistrer',async v=>{
        await api.businessProject({data:{id:cur.id,name:v.name,kairnProject:v.kairnProject}})
        await go('refresh')
        openBusinessProjectsModal()
      })
  }
  for(const sel of all('[data-assign-repo]',d))sel.onchange=async()=>{
    try{
      await api.assignBusinessProject({project:sel.dataset.assignRepo,businessProject:sel.value})
      await go('refresh')
      toast('Répertoire rattaché au projet métier.')
    }catch(e){fail(e)}
  }
  $('#newBpBtn',d).onclick=()=>{
    formDialog('Nouveau projet métier',
      input('name','Nom du projet métier','','required maxlength="180" placeholder="ex. Twinz, Outils, SNCF"')+
      input('kairnProject','Projet Kairn partagé (facultatif)','','maxlength="160" placeholder="ex. parix"'),
      'Créer',async v=>{
        await api.businessProject({data:{name:v.name,kairnProject:v.kairnProject}})
        await go('refresh')
        openBusinessProjectsModal()
      })
  }
}

function groupForm(p,parent,g){
  formDialog(g?'Modifier le groupe':parent?'Créer un sous-groupe':'Créer un groupe',
    input('name','Nom du groupe',g?.name,'required maxlength="180" autocapitalize="sentences"')+
    select('parent','Dans '+p.name,groups(p,g?.id),g?.parent||parent),
    g?'Enregistrer':'Créer',async values=>{
      const row=await api.group({project:p.id,data:{id:g?.id,...values}})
      await reveal(p,row.parent)
      await go('refresh')
    })
}
export async function reveal(p,id,agentId=null,removedQuick=null){
  // La liste affichée précède le prochain rafraîchissement. Lors du retrait
  // d'un raccourci, retrouver la branche telle qu'elle sera après le geste.
  const after=key=>removedQuick?.has(key)?{...agent(key),quick_access:false}:agent(key)
  let a=agentId&&after(agentId)
  if(a&&isSnoozed(a)){snoozedOpen=true;saveFolds();return}
  const seen=new Set()
  while(a&&nested(a)&&!seen.has(a.id)){seen.add(a.id);a=after(a.parent)}
  if(a?.quick_access){quickOpen=true;saveFolds();return}
  if(a&&activeNavMode()==='labels'){
    const first=a.root_order==null&&primaryGroups(s.labels,s.agentLabels).get(a.id)
    if(!first&&a.root_order==null)ungroupedOpen=true
    for(let l=first&&label(first.label);l;l=label(l.parent)){
      if(remote())expanded['lbl:'+l.id]=true
      else if(l.collapsed)await api.label({data:{id:l.id,collapsed:false}})
    }
    saveFolds()
    return
  }
  const bp=p.business_project&&businessProject(p.business_project)
  if(remote()){
    if(bp)expanded['bp:'+bp.id]=true
    expanded[p.id]=true
    for(let g=group(a?a.groupId:id);g;g=group(g.parent))expanded[g.id]=true
    saveFolds()
    return
  }
  if(bp?.collapsed)await api.businessProject({data:{id:bp.id,collapsed:false}})
  if(p.collapsed)await api.editProject({id:p.id,collapsed:false})
  for(let parent=group(a?a.groupId:id);parent;parent=group(parent.parent)){
    if(parent.collapsed)await api.group({project:p.id,data:{id:parent.id,collapsed:false}})
  }
}
function basicFields(p,a){
  return input('name','Nom dans la colonne de gauche',a.name,'required maxlength="180"')+
    area('mandate',a.kind==='contact'?'Consignes jointes à mes messages':'Rôle et consignes',a.mandate,'placeholder="Ce que cet agent doit faire et les limites à respecter"')+
    select('groupId','Groupe',groups(p),a.groupId)+
    '<div class="checkedLine">'+check('pilot','Pilote',a.pilot,'Afficher la couronne et classer cet agent en premier dans son groupe.')+
    check('favorite','Épinglé',a.favorite,'Garder cet agent en tête de son dossier.')+'</div>'
}
function lifetime(a){
  return select('lifetime','Durée de vie',[['persistent','Permanent'],['temporary','Temporaire']],a.lifetime||'persistent')+
    note('Un agent permanent peut poursuivre une mission si Bridget confirme qu’elle est encore ouverte. Une mission temporaire s’arrête après sa réponse. Le fil reste sur le Mac.')
}
const fields=v=>({name:v.name,mandate:checkInstructions(v.mandate??''),groupId:v.groupId||null,pilot:!!v.pilot,favorite:!!v.favorite})
function describe(kind){
  return ({
    local:'Ce modèle répond sur le Mac avec Ollama. Il reçoit uniquement le contexte du fil et vos pièces, sans accès direct au dossier.',
    auto:'Bridget choisit un compte et une machine disponibles à chaque nouvelle mission, dans les limites de vos réglages. Le premier message lance le travail.',
    contact:'Le bureau réutilise un agent déjà présent. Son moteur, sa machine et ses droits restent ceux de sa session.',
    spawn:'Bridget lance un agent sur ce Mac, en lecture. Une confirmation sera demandée avant le lancement.'
  })[kind]
}
async function fillLocal(container,current='',onChange){
  container.innerHTML=waiting('Recherche des modèles sur ce Mac')
  try{
    const models=await api.models()
    if(!container.isConnected)return
    if(!models.length)throw Error('Aucun modèle conversationnel installé dans Ollama.')
    container.innerHTML=select('localModel','Modèle sur ce Mac',[['','Choisir un modèle'],...models],current,'required')
    $('select',container).onchange=e=>onChange?.(e.target.value)
  }catch(e){container.innerHTML=errorHtml(e)+note('Vous pouvez conserver le profil et choisir un modèle plus tard dans la saisie.')}
}
// Le projet courant d'abord. Le nom viendra de la première demande.
function startMenu(el){
  if(!s.projects.length)return addProject()
  if(s.projects.length===1&&!terminalSource())return startIn(s.projects[0].id)
  const others=s.projects.filter(p=>p.id!==s.p?.id).sort((a,b)=>a.name.localeCompare(b.name,'fr'))
  const entry=p=>button('startIn','Folder',p.name,p.root,'fill',p.id)
  popup(el?.isConnected?el:$('#links [data-act=startConversation]'),button('findTerminal','Search','Retrouver un agent existant','Voir les sessions ouvertes.','fill')+'<hr><div class="menuTitle">Nouvelle conversation</div>'+(s.p?entry(s.p)+(others.length?'<hr>':''):'')+others.map(entry).join(''),'startMenu')
}
async function startIn(id){
  dismiss()
  await go('save')
  const label=s.p?.id===id?primaryGroups(s.labels,s.agentLabels).get(s.f?.agent)?.label:null
  const f=await api.startConversation({project:id,label})
  await go('refresh')
  await go('open',{id:f.id})
  $('#msg')?.focus()
}
function addAgent(id){
  dialog('Ajouter un agent','<div class="stack">'+
    button('findTerminal','Search','Retrouver un agent existant','Voir les sessions déjà ouvertes.','outlined')+
    button('createAgent','UserRoundPlus','Créer un nouvel agent','Choisir un moteur et un profil.','primary',id)+'</div>')
}
async function createAgent(id){
  const [projectId,g]=id.split(':')
  const p=project(projectId||s.p?.id)
  if(!p)return go('project')
  const linked=enabled('bridget',p)
  const kinds=[['local','Modèle local avec Ollama'],['auto','Missions confiées à Bridget'],['spawn','Lancer un agent sur ce Mac']]
  const d=dialog('Créer un nouvel agent','<form class="stack">'+select('mode','Exécution',kinds,linked?'auto':'local')+
    '<div id="agentInfo"></div><div id="agentChoice"></div><div class="stack" id="agentFields">'+basicFields(p,{groupId:g})+'</div>'+
    '<div class="stack" id="agentLifetime"></div><div class="line end formEnd">'+button('dismissDialog','','Annuler','Fermer sans créer de profil.','outlined')+submit('Créer le profil')+'</div></form>')
  const form=$('form',d),mode=form.elements.mode,info=$('#agentInfo',form),choice=$('#agentChoice',form),life=$('#agentLifetime',form)
  const send=$('[type=submit]',form)
  let loading=0
  async function change(){
    const token=++loading
    const kind=mode.value
    const disconnected=kind!=='local'&&!linked
    info.innerHTML=note(describe(kind))
    life.innerHTML=['auto','spawn'].includes(kind)?lifetime({}):''
    choice.replaceChildren()
    choice.hidden=false
    send.textContent=kind==='spawn'?'Lancer…':'Créer le profil'
    send.disabled=disconnected
    if(disconnected){
      choice.innerHTML=note('La liaison Bridget est coupée pour '+p.name+'.')+
        button('projectSettings','Plug','Régler la liaison','Activer la liaison depuis les paramètres du projet.','outlined',p.id)
      return
    }
    if(kind==='local')return fillLocal(choice,p.settings.runtime?.localModel||s.prefs.runtime?.localModel)
    if(kind==='auto'){choice.hidden=true;return}
    send.disabled=true
    choice.innerHTML=waiting('Lecture du répertoire Bridget')
    try{
      const data=await api.types({id:p.id})
      if(token!==loading||!d.isConnected)return
      if(!data.length)throw Error('Aucun moteur géré observé sur ce Mac.')
      choice.innerHTML=select('type','Moteur',data,data[0],'required')
      send.disabled=false
    }catch(e){if(token===loading)choice.innerHTML=errorHtml(e)}
  }
  mode.onchange=()=>change().catch(fail)
  actForm(form,async v=>{
    const data={...fields(v),kind:v.mode,lifetime:v.lifetime||'persistent',
      options:v.localModel?{localModel:v.localModel}:{}}
    const a=await (v.mode==='spawn'?api.spawn({id:p.id,data:{...data,type:v.type,persistent:v.lifetime==='persistent'}}):
      api.agent({project:p.id,data}))
    if(!a)return
    if(agent(a.id))toast('Cet agent est déjà rattaché. Ouverture de son fil.')
    await reveal(p,a.groupId)
    closeDialog()
    await go('refresh')
    await go('agent',a.id)
  })
  form.elements.name.focus()
  await change()
}
function profileSelection(id,el){
  const a=agent(id),epoch=viewEpoch
  if(!a||s.offline)throw Error('Reconnectez le Bureau pour vérifier cette adresse.')
  const q={profile:id,name:a.name,project:a.project,generation:a.generation||0}
  const current=()=>{
    const row=agent(id)
    if(!el.isConnected||epoch!==viewEpoch||row?.name!==q.name||row.project!==q.project||
       (row.generation||0)!==q.generation)throw Error('La fiche a changé. Rouvrez ce profil.')
  }
  return {q,current}
}

async function copyProfileAddress(id,el){
  const {q,current}=profileSelection(id,el)
  const {address}=await api.profileMailbox(q)
  current()
  await api.copy({text:address})
  toast('Adresse du profil copiée. Les avis arrivent même au repos, sans lancer de travail.')
}

async function profileReminder(id,el){
  const {q,current}=profileSelection(id,el)
  const {rows,...proof}=await api.profileWakeInfo(q)
  current()
  const labels={withdrawing:'Annulation à vérifier',cancelled:'Annulé',unknown:'À vérifier',scheduled:'Programmé',queued:'Mis en file',revoked:'Autorisation retirée',expired:'Expiré'}
  const whenDue=due=>new Date(due*1000).toLocaleString('fr-FR',{dateStyle:'short',timeStyle:'short'})
  const history=rows.map(({due,state,schedule,ambiguous},i)=>'<div class="detail"><span>'+esc(whenDue(due))+'</span><strong>'+
    esc(labels[state]||labels.unknown)+'</strong>'+(schedule?'<button type="button" class="bt outlined" data-withdraw="'+i+'">'+
      (state==='withdrawing'?'Vérifier l’annulation':'Annuler le rappel')+'</button>':ambiguous?'<span>Plusieurs rappels à cette heure</span>':'')+'</div>').join('')
  const schedule=crypto.randomUUID()
  const form=formDialog('Rappel de '+q.name,history+
    note('Un seul déclenchement en lecture seule. La reprise reste possible pendant dix minutes si le poste est indisponible.')+
    input('when','Date et heure de ce poste','','type="datetime-local" required')+
    area('label','Consigne','','required maxlength="2048"'),
    'Programmer',async({when,label})=>{
      const due=new Date(when).getTime()/1000
      if(!Number.isSafeInteger(due)||due*1000<=Date.now())throw Error('Choisissez une date à venir.')
      current()
      const result=await api.profileWake({...q,...proof,schedule,due,label:label.trim()})
      if(!result)return false
      if(result.schedule!==schedule||result.due!==due)throw Error('Vérifiez la programmation dans la fiche avant tout nouvel envoi.')
      toast('Rappel programmé pour le '+whenDue(due)+'.')
    })
  for(const button of all('[data-withdraw]',form))button.onclick=async()=>{
    const {schedule,due}=rows[Number(button.dataset.withdraw)]
    button.disabled=true
    try{
      current()
      const result=await api.profileWake({...q,...proof,action:'withdraw',schedule,due})
      if(!result||!form.isConnected)return
      if(result.cancelled!==true||result.schedule!==schedule||result.due!==due)throw Error('Vérifiez le rappel dans la fiche du profil.')
      button.closest('.detail').querySelector('strong').textContent=labels.cancelled
      button.remove()
      toast('Rappel annulé. Les autres rappels sont conservés.')
    }catch(error){fail(error)}
    finally{button.disabled=false}
  }
}

function profileContext(a){
  const p=project(a.project),bp=businessProject(a.business_project)
  if(!p)return bp?.name??''
  return bp&&bp.name!==p.name?'Projet '+bp.name+' · Répertoire '+p.name:p.name
}
export async function profile(host,id){
  const a=agent(id)
  if(!a)throw Error('Ce profil ne figure plus dans le projet.')
  const p=project(a.project)
  const context='<span class="profileProject">'+esc(profileContext(a))+'</span> · '+esc(labels[a.kind])
  const transfer=canTransfer()?button('transfer','ArrowRightLeft',transferText(a),'Consulter la passation et les dossiers autorisés.','outlined',a.id):''
  if(moving(a)){
    host.innerHTML='<div class="stack profile"><h2>'+esc(a.name)+'</h2><p class="note">'+context+'</p>'+
      (a.mandate?'<h3>Rôle et consignes</h3><div class="copyable">'+esc(a.mandate)+'</div>':'')+
      (a.groupId?note(path(group(a.groupId))):'')+note('Cette copie est en lecture seule.')+transfer+'</div>'
    return
  }
  let opts={...a.options}
  host.innerHTML='<form class="stack profile"><div class="line">'+avatar(a)+'<div class="grow"><h2>'+esc(a.name)+'</h2><small>'+context+'</small></div></div>'+
    basicFields(p,a)+(a.kind==='auto'?lifetime(a):note(describe(a.kind)))+
    (a.kind==='auto'&&a.lifetime==='persistent'&&enabled('bridget',p)?
      '<div class="line wrap">'+button('copyProfileAddress','Copy','Copier l’adresse','Recevoir des avis sur ce profil même au repos. Une demande de réponse nécessite une session active.','outlined',a.id)+
      (remote()?'':button('profileReminder','Clock','Rappels','Consulter et programmer un rappel unique pour ce profil.','outlined',a.id))+'</div>':'')+
    (a.kind==='contact'?'':'<div id="agentDefaults" class="stack"></div>')+
    '<div class="line end formEnd">'+button('profileReset','','Annuler','Reprendre les valeurs enregistrées.','outlined',a.id)+submit('Enregistrer la fiche')+'</div></form>'+transfer
  const form=$('form',host)
  const area=$('#agentDefaults',form)
  if(a.kind==='local')await fillLocal(area,opts.localModel,v=>{opts.localModel=v})
  if(a.kind==='auto'){
    const update=()=>go('defaultsEditor',{host:area,options:opts,project:p,base:{...s.prefs.runtime,...p.settings.runtime},onChange:v=>{opts=v;update().catch(fail)}})
    await update()
  }
  actForm(form,async v=>{
    const data={id:a.id,...fields(v),lifetime:v.lifetime||a.lifetime,options:opts}
    await api.agent({project:p.id,data})
    await reveal(p,data.groupId)
    await go('refresh')
    toast('Fiche enregistrée. Les travaux en cours gardent leurs réglages.')
    if(s.panel?.id===a.id)await go('renderPanel')
  })
}

function history(id){
  const a=agent(id)
  const d=dialog(a?'Conversations de '+a.name:'Conversations',
    '<div class="stack"><div class="line"><input class="textBox" type="search" aria-label="Rechercher dans les conversations" placeholder="Titre, agent ou message">'+
    '<select aria-label="Classement" class="textBox" style="width:155px">'+(a?'<option value="all">Tous les fils</option>':'')+
    '<option value="active">En cours</option><option value="favorites">Favoris</option><option value="archives">Archives</option></select></div>'+
    '<div class="results"></div></div>','wide')
  const field=$('input',d),filter=$('select',d),result=$('.results',d)
  let epoch=0
  async function show(offset=0){
    const token=++epoch
    const page=await api.list({agent:a?.id,query:field.value,archived:filter.value==='all'||filter.value==='favorites'?null:filter.value==='archives',favorites:filter.value==='favorites',offset})
    if(token!==epoch||!d.isConnected)return
    result.innerHTML=page.rows.map(f=>'<div class="line">'+hit(f)+button('context','Ellipsis','','Actions de cette conversation.','', 'thread:'+f.id)+'</div>').join('')+
      (page.rows.length?'':empty('Aucun fil trouvé',offset?'Revenez à la page précédente.':'Essayez un autre mot ou changez le classement.'))+
      historyPages(page)
    for(const b of all('[data-act=historyPage]',d)){
      b.removeAttribute('data-act')
      b.onclick=()=>show(Number(b.dataset.id)).catch(fail)
    }
    $('.modalBody',d).scrollTop=0
  }
  field.oninput=filter.onchange=()=>show().catch(fail)
  field.focus()
  return show()
}
function setUndoArchive(threadId,title,serverFreeze=null){
  clearTimeout(undoArchiveState?.timer)
  const timer=setTimeout(()=>{
    if(undoArchiveState?.threadId===threadId){
      undoArchiveState=null
      navigation()
    }
  },5000)
  undoArchiveState={threadId,title,serverFreeze,timer}
  navigation()
}
function openSnoozeDialog(threadId){
  const d=dialog('Mettre ce fil en veille',
    '<div class="stack">'+note('La lecture vocale et les notifications sont suspendues. Une question, une demande d’autorisation ou un échec vous préviendra immédiatement.')+
    '<div class="historyHits">'+
      [['2h','Pendant 2 heures'],['tonight','Ce soir (19 h)'],['tomorrow','Demain matin (8 h)'],['monday','Lundi matin (8 h)']].map(([k,lbl])=>{
        const ts=computeSnoozePreset(k)
        if(!ts)return ''
        return '<button type="button" class="hit" data-snooze-preset="'+k+'">'+icon('Clock3')+'<span class="grow"><strong>'+esc(lbl)+'</strong><small>Jusqu’à '+esc(formatSnoozeUntil(ts))+'</small></span></button>'
      }).join('')+
    '</div>'+
    '<form class="stack snoozeCustomForm"><label class="stack"><span>Ou choisir une date et une heure</span><input type="datetime-local" name="until" class="textBox" required></label>'+
    '<div class="line end"><button type="submit" class="bt outlined">Choisir cette date</button></div></form></div>')
  for(const btn of all('[data-snooze-preset]',d))btn.onclick=async()=>{
    try{
      const ts=computeSnoozePreset(btn.dataset.snoozePreset)
      if(!ts)throw Error('Choisissez une date future.')
      closeDialog()
      await edit(threadId,{snoozedUntil:ts})
      toast('Fil mis en veille jusqu’à '+formatSnoozeUntil(ts)+'.')
    }catch(e){fail(e)}
  }
  const customForm=$('.snoozeCustomForm',d)
  if(customForm)customForm.onsubmit=async e=>{
    e.preventDefault()
    try{
      const ts=new Date(customForm.elements.until.value).getTime()
      if(!Number.isFinite(ts)||ts<=Date.now())throw Error('Choisissez une date future.')
      closeDialog()
      await edit(threadId,{snoozedUntil:Math.trunc(ts)})
      toast('Fil mis en veille jusqu’à '+formatSnoozeUntil(ts)+'.')
    }catch(err){fail(err)}
  }
}
async function edit(id,patch){
  await go('save')
  closeDialog()
  const before=id===s.f?.id?s.f:await api.thread({id}).catch(()=>null)
  const f=await api.editThread({id,patch})
  if(f?.serverFreeze?.notice)toast(f.serverFreeze.notice)
  if(patch.archived===true){
    setUndoArchive(id,before?.title||f.title||'Fil',f.serverFreeze||null)
  }else if(patch.archived===false&&undoArchiveState?.threadId===id){
    clearTimeout(undoArchiveState.timer)
    undoArchiveState=null
  }
  await go('refresh')
  if(patch.archived===true&&s.f?.id===id){
    const next=(await api.list({project:f.project,archived:false})).rows[0]
    if(next)await go('open',next.id)
    else await go('home',f.project)
    return f
  }
  if(id===s.f?.id||f.archived===false&&'archived' in patch)await go('open',id)
  return f
}
function addProject(source,terminal){
  const here=stationNow?.id||''
  projectDialog(terminal?posts().filter(p=>(p.id||'')===here):posts(),terminal?here:selectedStation||here,async(form,station,args)=>{
    const turn=beginView()
    if(station!==(stationNow?.id||''))await saveView()
    await saveForView(turn)
    if(!form.isConnected||turn!==viewEpoch||s.sending)return false
    if(args.directory&&station===(stationNow?.id||''))args.homeIfEmpty=true
    if(terminal){args.homeIfEmpty=true;args.terminalAttach=true}
    const result=await projectAt(station,args,true)
    if(!form.isConnected||turn!==viewEpoch)return false
    if(result.exists)return result
    if(station!==(stationNow?.id||'')){
      changeStation(station,result.thread)
      return
    }
    selectedStation=selectedProject=''
    listening=onlyPinned=false
    states.clear()
    $('#find').value=''
    cancelSearch()
    closeDialog()
    await go('refresh')
    if(terminal)return fileTerminal(terminal.id,terminal.action,result.project)
    if(!result.thread)return go('home',result.project)
    await go('open',{id:result.thread})
    $('#msg')?.focus()
  },source)
}
async function editScope(id,section){
  closeDialog()
  if(!s.p||s.p.id!==id)await go('home',id)
  return section==='directory'?go('panel','directory'):go('settings','project')
}
const creating=new Set()
async function openAgent(id,force){
  const a=agent(id||s.f?.target)
  if(!a)return addAgent(s.p?.id||'')
  // Les anciennes versions ont parfois créé une fiche directe vide.
  if(!force&&a.emptyCandidate&&!a.lastActivity&&!a.hasDraft&&a.address){
    const rows=s.children.get(a.project)?.filter(r=>r.address===a.address||r.linked===a.id)
    if(rows?.length===1)return go('openChildThread','child:'+rows[0].agent+':'+rows[0].id)
  }
  // La ligne désigne déjà son fil. Seule la création exige de relire
  // l’arbre et de protéger le bouton contre un double clic.
  if(!force&&a.latest)return go('open',{id:a.latest,fromAgent:a.id})
  if(creating.has(a.id))return
  const turn=beginView()
  creating.add(a.id)
  try{
    await saveForView(turn)
    if(turn!==viewEpoch)return
    $('#find').value=''
    await reveal(project(a.project),a.groupId,a.id)
    await go('refresh')
    if(turn!==viewEpoch)return
    const previous=force?null:agent(a.id)?.latest
    if(!previous&&moving(a))return history(a.id)
    const created=previous?null:await api.newThread({agent:a.id})
    if(turn!==viewEpoch)return
    await go('open',previous||created.id)
    if(created?.serverFreeze?.notice)toast(created.serverFreeze.notice)
  }finally{creating.delete(a.id)}
}

function foldHere(row,prefix=''){
  const key=prefix+row.id
  expanded[key]=!(expanded[key]??!row.collapsed)
  showFolds()
}
export function currentProjectFilter(){return selectedProject}
export function peerAgentsForPalette(){
  const out=[]
  for(const post of posts()){
    if(!post.id||post.id===stationNow?.id)continue
    const tree=peers.get(post.id)
    if(!tree?.agents)continue
    const projById=new Map((tree.projects||[]).map(p=>[p.id,p.name]))
    for(const a of tree.agents){
      if(!a.latest||a.archived)continue
      out.push({id:a.id,name:a.name,stationId:post.id,stationLabel:post.label||post.id,projectName:projById.get(a.project)||''})
    }
  }
  return out
}
export function startNavigation(){
  startDiscussions(navigation)
  readFolds()
  preview=previewAgents(nav(),id=>peers.get(id),withTerminal)
  inlineNames(nav(),{
    find:id=>{
      const a=agent(id)
      if(!a||s.offline||moving(a))return null
      const inTile=a.latest&&destination({post:stationNow?.id||'',id:a.latest})
      return {...a,thread:s.f?.agent===id?s.f.id:a.latest,station:stationNow?.id,view:viewEpoch,inTile:!!inTile}
    },
    fail,open:(id,button)=>doAction('agent',id,button),
    save:async(a,title)=>{
      if(stationNow?.id!==a.station)throw Error('Le poste a changé. Renommage annulé.')
      if(a.thread){
        const saved=await api.editThread({id:a.thread,generation:a.generation,patch:{renameCard:a.id,previous:a.name,title}})
        if(s.f?.id===saved.id)s.f.title=saved.title
      }else await api.agent({project:a.project,data:{id:a.id,name:title},renameCard:true,previous:a.name})
      await go('refresh')
    }
  })
  // Sonde presence adaptative : 30 s quand le flux temps reel est actif, 10 s en repli (jamais en arriere-plan).
  let presenceTimer=null
  const schedulePresence=()=>{
    clearTimeout(presenceTimer)
    const wait=browser&&streamLive()?30000:10000
    presenceTimer=setTimeout(()=>{
      if(!document.hidden&&!s.stopping)refreshPresence()
      schedulePresence()
    },wait)
  }
  schedulePresence()
  document.addEventListener('visibilitychange',()=>{if(!document.hidden)refreshPresence()})
  // Prechargement maitrise au survol (Desktop souris uniquement, 120 ms d'intention, jamais sur saveData/2g).
  let prefetchHoverTimer=null,prefetchBusy=false
  const prefetchedAt=new Map()
  const canPrefetch=()=>{
    if(s.offline||s.stopping||s.sending||prefetchBusy||document.hidden)return false
    const conn=globalThis.navigator?.connection
    if(conn?.saveData||['slow-2g','2g'].includes(conn?.effectiveType))return false
    return Boolean(stations?.outboxOwner&&stationNow?.id)
  }
  const navHost=nav()
  if(navHost){
    navHost.addEventListener('pointerover',ev=>{
      if(ev.pointerType!=='mouse'||!canPrefetch())return
      const btn=ev.target?.closest?.('button.person[data-act="agent"][data-id]')
      if(!btn)return
      const a=agent(btn.dataset.id)
      const tid=a?.latest
      if(!tid||tid===s.f?.id)return
      const last=prefetchedAt.get(tid)||0
      if(Date.now()-last<15000)return
      clearTimeout(prefetchHoverTimer)
      prefetchHoverTimer=setTimeout(async()=>{
        prefetchHoverTimer=null
        if(!canPrefetch()||tid===s.f?.id)return
        prefetchBusy=true
        const owner=stations.outboxOwner,stId=stationNow.id
        try{
          const row=await api.thread({id:tid,waitingOffset:0,...(browser?{compactEvents:true}:{})})
          if(row?.id===tid){
            prefetchedAt.set(tid,Date.now())
            while(prefetchedAt.size>64)prefetchedAt.delete(prefetchedAt.keys().next().value)
            await writeCachedThread(owner,stId,row)
          }
        }catch{/* Prechargement optionnel : silencieux en cas d'echec. */}
        finally{prefetchBusy=false}
      },120)
    })
    navHost.addEventListener('pointerout',ev=>{
      if(prefetchHoverTimer&&ev.target?.closest?.('button.person[data-act="agent"][data-id]')){
        clearTimeout(prefetchHoverTimer);prefetchHoverTimer=null
      }
    })
  }
  register({mobileWork,navMore,addProject:()=>addProject(),newProject:()=>addProject(0),closeAgentPreview:()=>preview.hide(),refreshNav:navigation,scope,reloadPeer:readPeer,
    filterProject(id){selectedProject=id;cancelSearch();navigation()},
    removeFilter:changeFilter,
    async visitPeer(value){
      const [id,aid]=JSON.parse(value)
      if(s.offline)throw Error('Changement de poste indisponible.')
      const turn=beginView()
      await finishSubmissions()
      if(turn!==viewEpoch)return
      await saveView()
      const a=(await peerTree(id)).agents.find(row=>row.id===aid)
      if(!a?.latest)throw Error('Ce poste ne propose aucun fil actif pour cet agent.')
      await go('save')
      if(turn===viewEpoch&&!s.sending)changeStation(id,a.latest)
    }
  })
  let loadedAt=0
  const loadPeers=()=>{
    if(s.offline||Date.now()-loadedAt<30000)return
    loadedAt=Date.now()
    for(const p of posts())if(p.id!==stationNow?.id)readPeer(p.id)
  }
  loadPeers()
  window.addEventListener('focus',loadPeers)
  register({
    async subagent(ref){
      const [parent,id]=ref.split(':')
      const owner=agent(parent)
      const record=s.children.get(owner?.project)?.find(r=>r.id===id&&r.agent===parent)
      if(!record)throw Error('Cette mission n’est plus annoncée par Bridget.')
      if(s.p?.id!==owner.project)await go('agent',owner.id)
      await go('panel',{type:'subagent',id,label:record.name})
    },
    stations(){
      if(!stations)return
      const d=dialog('Ouvrir un poste',note('Vous consultez ses agents et reprenez le travail sur place. Aucun fil ne change de machine.')+
        '<div class="historyHits">'+stations.stations.map(item=>button('station',item.id===stationNow.id?'Check':'Monitor',item.label,
          'Consulter les agents et les conversations de '+item.label+'.','fill',item.id)).join('')+'</div>'+
        (browser?'<form action="./logout" method="post"><button type="submit" class="bt outlined">Déconnecter cet appareil</button></form>':''))
      $('[data-act="station"]',d)?.focus()
    },
    markRead:key=>markReading(key,true),markUnread:key=>markReading(key,false),
    copyProfileAddress,profileReminder,loadAdvisors,context,project:()=>addProject(1),newAgent:id=>addAgent(id),startConversation:(_id,el)=>startMenu(el),startIn,history,profileReset:()=>go('renderPanel'),
    directory:id=>editScope(id,'directory'),projectSettings:id=>editScope(id,'project'),
    async profile(id){
      const a=agent(id||s.f?.target)
      if(!a)return
      if(a.project!==s.p?.id)await go('home',a.project)
      await go('panel',{type:'profile',id:a.id,label:a.name})
    },
    agent:(id,el,event)=>{
      if(!s.offline&&event&&(event.metaKey||event.ctrlKey||event.shiftKey)&&activeNavMode()==='labels'&&hasLabels()){
        const order=visibleAgentOrder()
        const rowParent=el?.closest?.('.aRow')?.dataset?.parentLabel||null
        if(event.shiftKey&&selectionAnchor){
          const next=computeRangeSelection(order,selectionAnchor,id,selectedIds,event.metaKey||event.ctrlKey)
          selectedIds.clear()
          for(const x of next){
            selectedIds.add(x)
            if(!selectedFrom.has(x)){
              const n=nav().querySelector(`.aRow[data-dnd-agent="${CSS.escape(x)}"]:not([data-quick="1"])`)
              selectedFrom.set(x,n?.dataset.parentLabel||null)
            }
          }
          selectedFrom.set(id,rowParent)
        }else{
          if(selectedIds.size===0&&s.f?.agent&&s.f.agent!==id){
            selectedIds.add(s.f.agent)
            const curNode=nav().querySelector(`.aRow.on[data-dnd-agent="${CSS.escape(s.f.agent)}"]`)
            selectedFrom.set(s.f.agent,curNode?.dataset.parentLabel||null)
          }
          if(selectedIds.has(id)){selectedIds.delete(id);selectedFrom.delete(id)}
          else{selectedIds.add(id);selectedFrom.set(id,rowParent)}
          selectionAnchor=id
        }
        navigation()
        return
      }
      selectedIds.clear();selectedFrom.clear()
      selectionAnchor=id
      return openAgent(id,false)
    },
    new:id=>openAgent(id,true),
    navView:mode=>{navViewPref=mode;selectedIds.clear();showFolds()},
    foldQuick:()=>{quickOpen=!quickOpen;showFolds()},
    foldSnoozed:()=>{snoozedOpen=!snoozedOpen;showFolds()},
    foldSettled:()=>{settledOpen=!settledOpen;navigation()},
    async foldArchivedAgents(){
      archivedOpen=!archivedOpen
      if(archivedOpen&&s.archivedExcluded&&!archivedRows.length&&!archivedLoading&&api.archivedAgents){
        archivedLoading=true
        navigation()
        try{
          const page=await api.archivedAgents({offset:0,limit:25})
          archivedRows=page.rows||[]
          archivedNext=page.next??null
        }finally{archivedLoading=false}
      }
      navigation()
    },
    async moreArchivedAgents(){
      if(archivedLoading||archivedNext===null||!api.archivedAgents)return
      archivedLoading=true
      navigation()
      try{
        const page=await api.archivedAgents({offset:archivedNext,limit:25})
        archivedRows=archivedRows.concat(page.rows||[])
        archivedNext=page.next??null
      }finally{archivedLoading=false}
      navigation()
    },
    snoozeMenu:id=>openSnoozeDialog(id),
    async wakeSnooze(id){
      await edit(id,{snoozedUntil:0})
      toast('Fil sorti de veille.')
    },
    async archiveAndFreeze(id){
      await edit(id,{archived:true})
    },
    async undoArchive(id){
      clearTimeout(undoArchiveState?.timer)
      undoArchiveState=null
      const f=await edit(id,{archived:false})
      if(!f?.serverFreeze?.notice)toast(f?.serverFreeze?.synced&&f?.serverFreeze?.dormant===false?'Fil rouvert et agent réactivé.':'Fil rouvert.')
    },
    foldUngrouped:()=>{
      ungroupedOpen=!(ungroupedOpen??!primaryGroups(s.labels,s.agentLabels).size)
      showFolds()
    },
    clearMulti:()=>{selectedIds.clear();selectedFrom.clear();navigation()},
    multiMove:(_id,el)=>openBatchPicker('move',el),
    multiAddLabel:(_id,el)=>openBatchPicker('add',el),
    multiNewLabel:()=>openLabelDialog('',[...selectedIds]),
    async batchApplyMove(labelId){
      await api.setAgentLabels({agents:[...selectedIds],replace:[labelId],manual:true})
      selectedIds.clear()
      await go('refresh')
    },
    async batchApplyAdd(labelId){
      await api.setAgentLabels({agents:[...selectedIds],add:[labelId],manual:true})
      await go('refresh')
    },
    async batchApplyUnclassify(){
      await api.reorderTree({unclassify:true,moving:[...selectedIds].map(id=>({kind:'agent',id}))})
      ungroupedOpen=true
      selectedIds.clear();selectedFrom.clear()
      await go('refresh')
    },
    async batchPin(){
      const list=[...selectedIds].map(agent).filter(Boolean)
      const next=!list.every(a=>a.favorite)
      for(const a of list)await api.agent({project:a.project,data:{id:a.id,name:a.name,favorite:next}})
      await go('refresh')
    },
    async batchQuick(){
      const list=[...selectedIds].map(agent).filter(Boolean)
      const value=!list.every(a=>a.quick_access)
      await api.setQuickAccess({agents:list.map(a=>a.id),value})
      if(value){quickOpen=true;saveFolds()}
      else{
        const removed=new Set(list.map(a=>a.id))
        for(const a of list)await reveal(project(a.project),a.groupId,a.id,removed)
      }
      selectedIds.clear();selectedFrom.clear()
      await go('refresh')
    },
    openLabelsMenu(val){
      const [id]=val.split(':')
      const ids=selectedIds.size>=2&&selectedIds.has(id)?[...selectedIds]:[id]
      openLabelsDialog(ids)
    },
    async removeFromLabel(val){
      const [id,lblId]=val.split(':')
      const ids=selectedIds.size>=2&&selectedIds.has(id)?[...selectedIds]:[id]
      await api.setAgentLabels({agents:ids,remove:[lblId],manual:true})
      selectedIds.clear()
      await go('refresh')
      toast('Retiré du dossier sans supprimer la conversation.')
    },
    async toggleQuickAccess(id){
      const a=agent(id)
      await api.setQuickAccess({agents:[id],value:!a.quick_access})
      if(a.quick_access)await reveal(project(a.project),a.groupId,a.id,new Set([id]))
      else{quickOpen=true;saveFolds()}
      await go('refresh')
      toast(a.quick_access?'Retiré des accès rapides.':'Ajouté aux accès rapides.')
    },
    async foldLabel(id){
      const l=label(id)
      if(!l)return
      if(remote())return foldHere(l,'lbl:')
      const prev=Boolean(l.collapsed)
      l.collapsed=!prev
      navigation()
      try{
        await api.label({data:{id,collapsed:!prev}})
        await go('refresh')
      }catch(error){
        l.collapsed=prev
        navigation()
        throw error
      }
    },
    newLabel:parentId=>openLabelDialog(parentId||''),
    editLabel:id=>openLabelDialog('',[],label(id)),
    unlabel(id){
      formDialog('Dissoudre '+label(id).name+' ?',note('Les sous-dossiers remontent au niveau supérieur. Les conversations sont conservées.'),'Dissoudre',async()=>{
        await api.unlabel({id});await go('refresh')
      })
    },
    async foldBusinessProject(id){
      const bp=businessProject(id)
      if(!bp)return
      if(remote())return foldHere(bp,'bp:')
      const prev=Boolean(bp.collapsed)
      bp.collapsed=!prev
      navigation()
      try{
        await api.businessProject({data:{id,collapsed:!prev}})
        await go('refresh')
      }catch(error){
        bp.collapsed=prev
        navigation()
        throw error
      }
    },
    manageBusinessProjects:()=>openBusinessProjectsModal(),
    previous:()=>s.index>0?go('open',{id:s.trail[s.index-1],index:s.index-1}):null,
    forward:()=>s.index<s.trail.length-1?go('open',{id:s.trail[s.index+1],index:s.index+1}):null,
    async pinAgent(id){const a=agent(id);await api.agent({project:a.project,data:{id,name:a.name,favorite:!a.favorite}});await go('refresh')},
    agentGroup(id){
      const a=agent(id),p=project(a.project)
      formDialog('Groupe de '+a.name,select('groupId','Groupe',groups(p),a.groupId),'Déplacer',async v=>{
        await api.agent({project:p.id,data:{id,name:a.name,groupId:v.groupId||null}})
        await reveal(p,v.groupId)
        await go('refresh')
      })
    },
    async foldGroup(id){
      const g=group(id)
      if(!g)return
      if(remote())return foldHere(g)
      const prev=Boolean(g.collapsed)
      g.collapsed=!prev
      navigation()
      try{
        await api.group({project:g.project,data:{id,collapsed:!prev}})
        await go('refresh')
      }catch(error){
        g.collapsed=prev
        navigation()
        throw error
      }
    },
    async foldProject(id){
      const p=project(id)
      if(!p)return
      if(remote())return foldHere(p)
      const prev=Boolean(p.collapsed)
      p.collapsed=!prev
      navigation()
      try{
        await api.editProject({id,collapsed:!prev})
        await go('refresh')
      }catch(error){
        p.collapsed=prev
        navigation()
        throw error
      }
    },
    foldOlderTasks(id){
      const key=historyKey(id)
      if(openHistories.has(key))openHistories.delete(key);else openHistories.add(key)
      navigation()
    },
    foldTasks(id){
      const ids=new Set(remote()?folded:s.view.folded||[])
      if(ids.has(id))ids.delete(id);else ids.add(id)
      if(remote()){folded=[...ids];return showFolds()}
      s.view.folded=[...ids];navigation();return saveView()
    },
    newGroup(id){const [p,g]=id.split(':');groupForm(project(p),g)},
    editGroup(id){const g=group(id);groupForm(project(g.project),g.parent,g)},
    ungroup(id){
      formDialog('Dissoudre '+group(id).name+' ?',note('Les agents et les sous-groupes remontent au niveau supérieur. Les conversations sont conservées.'),'Dissoudre',async()=>{
        await api.ungroup({id});await go('refresh')
      })
    },
    async archive(id){await edit(id,{archived:!(await api.thread({id})).archived})},
    async pinThread(id){await edit(id,{favorite:!(await api.thread({id})).favorite})},
    async deleteConversation(id){
      const post=stationNow?.id
      if(id===s.f?.id)await go('save')
      const {agent,title,project,version,updated}=await api.thread({id,forRemoval:true})
      if(!await askDialog('Supprimer ce fil ?', '« '+title+' » sera supprimé de Bridget avec ses messages, son brouillon et ses copies de pièces non partagées. L’agent, les autres fils et les fichiers du projet restent intacts. Cette suppression est définitive.', 'Supprimer le fil'))return
      if(post!==stationNow?.id)throw Error('Le poste a changé. Suppression annulée.')
      if(id===s.f?.id){
        await go('home',project)
        if(browser&&!s.f)window.history.replaceState(null,'',location.pathname+location.search)
      }
      if(post!==stationNow?.id||id===s.f?.id)throw Error('La vue a changé. Suppression annulée.')
      toast('Suppression du fil en cours…')
      const result=await api.removeThread({id,agent,title,version,updated})
      if(post!==stationNow?.id)return
      s.index-=s.trail.slice(0,s.index+1).filter(ref=>ref===id).length
      s.trail=s.trail.filter(ref=>ref!==id)
      if(id===s.f?.id)await go('home',project)
      await go('refresh')
      toast(result.kept?'Fil supprimé. Certaines copies locales n’ont pas pu être retirées.':'Fil supprimé.')
    },
    async rename(id){const f=await api.thread({id});formDialog('Renommer le fil',input('title','Titre',f.title,'required maxlength="180"'),'Renommer',v=>edit(id,v))},
    findTerminal,createAgent,
    directoryForAgent(id){closeDialog();return editScope(id,'directory')},
    projectForTerminal(value){
      const [action,id]=value.split(':')
      return addProject(undefined,{action,id})
    },
    terminalCard:id=>openTerminal(id),
    openTerminalAction(value){const [action,id]=value.split(':');return openTerminal(id,action)},
    classTerminal(value){const [action,id]=value.split(':');fileTerminal(id,action)},
    search(){if(s.compact){s.rail.basculerRail(false);if(s.panel&&innerWidth<1030)doAction('closePanel');fit()}$('#find').focus();$('#find').select()}
  })
  document.addEventListener('keydown',e=>{
    if(e.key==='Escape'&&selectedIds.size&&!$('#modal')&&!$('#popup')){
      e.preventDefault()
      selectedIds.clear()
      navigation()
    }
  })
  let press,opened
  function cancelPress(){clearTimeout(press?.timer);press=null}
  document.addEventListener('pointerdown',e=>{
    cancelPress()
    opened=null
    if(e.pointerType!=='touch'||!e.isPrimary)return
    const row=e.target.closest('[data-context]')
    if(!row)return
    press={x:e.clientX,y:e.clientY,timer:setTimeout(()=>{
      if(!row.isConnected)return
      opened=row
      doAction('context',row.dataset.context,row,e)
    },550)}
  })
  document.addEventListener('pointermove',e=>{
    if(press&&Math.hypot(e.clientX-press.x,e.clientY-press.y)>8)cancelPress()
  })
  for(const name of ['pointerup','pointercancel'])document.addEventListener(name,cancelPress)
  document.addEventListener('click',e=>{
    if(opened?.contains(e.target)){e.preventDefault();e.stopImmediatePropagation();opened=null}
  },true)
  document.addEventListener('contextmenu',e=>{
    cancelPress()
    if(opened?.contains(e.target)){e.preventDefault();return}
    const row=e.target.closest('[data-context]')
    if(!row)return
    e.preventDefault()
    doAction('context',row.dataset.context,row,e)
  })
  let hoverTimer=null,hoverAgentId=null
  const cancelHover=()=>{clearTimeout(hoverTimer);hoverTimer=null;hoverAgentId=null}
  document.addEventListener('pointerover',e=>{
    if(e.pointerType!=='mouse'||s.offline)return
    const btn=e.target?.closest?.('.as-nav-stack button.person[data-act="agent"]')
    if(!btn){cancelHover();return}
    const id=btn.dataset.id
    if(!id||id===hoverAgentId)return
    cancelHover()
    hoverAgentId=id
    hoverTimer=setTimeout(()=>{
      hoverTimer=null
      if(!btn.isConnected||s.offline)return
      const a=agent(id)
      if(a?.latest&&a.latest!==s.f?.id)anticipate(a.latest)
    },90)
  })
  document.addEventListener('pointerout',e=>{
    if(e.pointerType!=='mouse'||!hoverAgentId)return
    const from=e.target?.closest?.('.as-nav-stack button.person[data-act="agent"]')
    if(from&&!from.contains(e.relatedTarget))cancelHover()
  })
  $('#find').oninput=e=>{
    const query=e.target.value.trim()
    if(query)paintSearch(query,true)
    else navigation()
  }
  $('#find').onblur=()=>{if(searchTask)searchTask.open=false}
  $('#find').onkeydown=e=>{
    if(e.isComposing)return
    if(e.key==='Escape'){e.preventDefault();e.target.value='';navigation();$('#msg')?.focus()}
    if(e.key==='Enter'&&!e.repeat&&e.target.value.trim()){
      e.preventDefault()
      const hit=firstHit()
      if(hit)hit.click()
      else if(searchTask){
        searchTask.open=true
        searchTask.run()
      }
    }
  }
}
