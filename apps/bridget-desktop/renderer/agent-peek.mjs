import { $,all,state as s,esc,icon,button,hideHint,fail } from './ui.mjs'
import { current,readOnStation,stations } from './client.mjs'
import {displayMachine} from './subscriptions.mjs'
import { engineName,effortName,provider,modelLabel } from './picker.mjs'
import { projectOf } from './identity.mjs'
import { threadActivity } from './sidebar-state.mjs'

const cache=new Map()
const line=(symbol,title,value)=>value?'<div>'+icon(symbol,15)+'<span>'+esc(title)+'</span><strong>'+esc(value)+'</strong></div>':''
const safe=r=>Number.isSafeInteger(r?.number)&&r.number>0&&['Iris','GitHub'].includes(r.via)&&
  typeof r.url==='string'&&/^https:\/\/github\.com\/[\w-]+\/[\w.-]+\/pull\/[1-9]\d*$/.test(r.url)&&r.url.endsWith('/'+r.number)
function currentMission(tree,a){
  if(tree!==s||s.offline||!s.f||s.f.id!==a.latest||s.f.target!==a.id||a.custody&&a.custody!=='active')return
  return s.f.jobs?.findLast(j=>j.payload?.target===a.id&&j.kind==='mission'&&!j.ended&&j.phase==='working')
}
function runtime(tree,a){
  if(a.terminal)return a.terminal
  const p=tree.projects.find(x=>x.id===a.project)
  const selected=tree===s&&s.f?.id===a.latest&&s.f?.target===a.id?s.f.options:null
  const live=currentMission(tree,a)
  if(live?.details?.model)return {...live.details,observed:true}
  return {...tree.prefs?.runtime,...p?.settings?.runtime,...a.options,...a.lastChoice,...selected}
}
const waits={
  waiting_approval:['CircleHelp','Attend une autorisation','warn'],
  waiting_user_input:['CircleHelp','Attend une réponse','warn'],
  waiting_for_children:['Clock3','Attend ses sous-agents','idle']
}
export function agentState(tree,a){
  if(s.offline||tree.offline||a.custody&&a.custody!=='active')return null
  const state=threadActivity(a,tree.jobs)
  if(a.terminal?.waiting&&Object.hasOwn(waits,a.terminal.waiting)&&state?.[2]!=='work')return waits[a.terminal.waiting]
  if(!state&&tree.jobs?.some(j=>j.owner===a.id&&j.thread===a.latest&&j.kind==='mission'&&j.waitingForChildren))
    return waits.waiting_for_children
  return state
}
function missionFacts(tree,a){
  if(s.offline||tree.offline||a.custody&&a.custody!=='active')return ''
  const active=(tree===s&&s.p?.id===a.project?tree.children?.get(a.project)||[]:[]).filter(r=>!r.ended)
  const requests=new Set()
  const supervised=new Set()
  for(const row of active){
    if(row.agent===a.id)supervised.add(row.id)
    if(row.by===undefined&&(row.linked===a.id||a.address&&row.address===a.address))requests.add(row.agent)
  }
  for(const j of tree.jobs||[]){
    if(j.project!==a.project||j.kind!=='delegate')continue
    if(j.owner===a.id)supervised.add(j.task||j.key)
    if(a.address&&j.child===a.address)requests.add(j.owner)
  }
  const [owner]=requests
  const requester=requests.size===1&&owner!==a.id&&tree.agents.find(r=>r.id===owner&&r.project===a.project)
  const n=supervised.size
  const available=a.terminal?.confirmed&&a.terminal.project===a.project&&!a.terminal.busy&&
    (!a.terminal.waiting||a.terminal.waiting==='waiting_for_children')
  const when=ms=>ms>0&&Number.isSafeInteger(ms)?new Date(ms).toLocaleString('fr-FR',{day:'numeric',month:'short',hour:'2-digit',minute:'2-digit',second:'2-digit'}):''
  return line('UserRound','Demandeur',requester?.name)+
    line('Network','Supervision',n?n+(n===1?' mission':' missions'):'')+
    line('Send','Disponibilité',available?'Joignable':'')+
    line('Clock3','Progression',when(a.terminal?.progressAt??currentMission(tree,a)?.details?.lastActivity))+
    line('Activity','État relevé',when(a.terminal?.observedAt))
}
function linked(tree,p){
  return p&&!s.offline&&(p.settings?.iris??tree.prefs?.iris)===true
}
const key=(post,project)=>JSON.stringify([post,project])
function active(post,id){
  const record=cache.get(key(post,id))
  return record&&record.until>Date.now()?record:null
}
function meta(v){
  const bits=[v.model||v.localModel,v.engine&&engineName(v.engine),effortName(v.effort)].filter(Boolean)
  return bits.length?'<span class="modelSymbol" aria-label="'+esc(bits.join(' · '))+'">'+provider(v.engine,15)+'</span>':''
}
const chip=r=>'<span class="prSymbol">'+icon('GitPullRequest',12)+'#'+r.number+'</span>'
export function agentBody(tree,post,a,flags,when=''){
  const p=tree.projects.find(r=>r.id===a.project)
  const pub=linked(tree,p)&&active(post?.id,p.id)?.value?.links[0]
  const machine=a.terminal?.host?displayMachine(a.terminal.host):post?.label||'Ce poste'
  const opts=runtime(tree,a)
  const caption=(a.terminal||opts.observed)&&opts.model?machine+' · '+modelLabel(opts.model):machine
  const state=agentState(tree,a)
  const activity=state?'<span class="threadState '+state[2]+'" role="img" aria-label="'+esc(state[1])+'" data-tip="'+esc(state[1])+'">'+icon(state[0],16)+'</span>':''
  return '<span class="agentLines"><span class="agentFirst"><span class="nm">'+esc(a.name)+'</span><span class="agentFlags">'+flags+'</span>'+activity+'</span>'+
    '<span class="agentLast"><span class="machine">'+icon(post?.local?'Laptop':'Monitor',12)+'<span>'+esc(caption)+esc(when)+'</span></span>'+
    '<span class="prPlace">'+(pub?chip(pub):'')+'</span>'+meta(opts)+'</span></span>'
}
export function rowData(post,a){
  return ' data-actor="'+esc(a.id)+'" data-origin="'+esc(post?.id||'')+'" data-directory="'+esc(a.project)+'"'+
    (a.latest?' data-last="'+esc(a.latest)+'" draggable="true"':'')
}
function incoming(record){
  const links=Array.isArray(record?.links)?record.links.filter(safe).slice(0,8):[]
  const text=v=>typeof v==='string'?v.slice(0,255):''
  return {links,branch:text(record?.branch),task:text(record?.task),at:Number(record?.at)}
}
function publications(el,r){
  const where=$('.prPlace',el)
  if(where)where.innerHTML=r?.links.length?chip(r.links[0]):''
}
const queue=[]
let pending=0
function next(){
  while(pending<2&&queue.length){
    const {id,post,record}=queue.shift()
    if(active(post,id)!==record){record.accept(null);continue}
    pending++
    readOnStation(post,'publicationInfo',{id}).then(incoming).catch(()=>null).then(value=>{
      record.until=Date.now()+(value?60000:30000)
      record.value=value
      record.accept(value)
    }).finally(()=>{pending--;next()})
  }
}
function fetchRef(post,id,urgent=false){
  const known=active(post,id)
  if(known)return known.ready
  const record={until:Date.now()+60000}
  record.ready=new Promise(done=>{record.accept=done})
  if(cache.size>=100)cache.delete(cache.keys().next().value)
  cache.set(key(post,id),record)
  if(urgent)queue.unshift({id,post,record})
  else queue.push({id,post,record})
  next()
  return record.ready
}

export function previewAgents(nav,peer,withTerminal){
  let hover,origin,closeTimer,card
  const here=()=>current?.id||''
  const find=el=>{
    if(!el?.isConnected)return null
    const {actor,origin:id,directory}=el.dataset
    const tree=id===here()?s:peer(id)
    const a=tree?.agents?.find(x=>x.id===actor&&x.project===directory)
    if(!a)return null
    const p=tree.projects.find(p=>p.id===directory)
    const post=stations?.stations?.find(v=>v.id===id)||current
    return {tree,a:withTerminal(tree,a),p,post,id}
  }
  const visible=new IntersectionObserver(entries=>{
    for(const entry of entries){
      const el=entry.target
      if(!entry.isIntersecting)continue
      visible.unobserve(el)
      const row=find(el)
      if(!row||!linked(row.tree,row.p))continue
      fetchRef(row.id,row.p.id).then(result=>{
        const current=find(el)
        if(current&&linked(current.tree,current.p))publications(el,result)
      })
    }
  },{root:nav})
  function refresh(){
    visible.disconnect()
    if(origin&&!origin.isConnected)hide()
    for(const row of all('[data-actor]',nav))if(!active(row.dataset.origin,row.dataset.directory)?.value)visible.observe(row)
  }
  function hide(){
    clearTimeout(hover)
    clearTimeout(closeTimer)
    card?.remove()
    origin?.querySelector('.person')?.removeAttribute('aria-describedby')
    card=origin=null
  }
  const later=()=>{clearTimeout(closeTimer);closeTimer=setTimeout(hide,210)}
  function show(el,explicit){
    const row=find(el)
    if(!row||origin!==el||!explicit&&s.prefs.hints===false)return
    hideHint()
    const {tree,a,p,id,post}=row
    const runtimeOpts=runtime(tree,a)
    const model=[runtimeOpts.engine&&engineName(runtimeOpts.engine),runtimeOpts.model?modelLabel(runtimeOpts.model):runtimeOpts.localModel,effortName(runtimeOpts.effort)].filter(Boolean).join(' · ')
    const task=a.lastItem||(tree===s&&s.f?.id===a.latest?s.f.kairn?.item:'')
    const box=document.createElement('section')
    box.className='agentPreview'
    box.id='agentPreview'
    box.setAttribute('aria-label','Aperçu de '+a.name)
    box.innerHTML='<header><strong>'+esc(a.name)+'</strong>'+button('closeAgentPreview','X','','Fermer l’aperçu')+'</header>'+
      line('Layers','Projet',projectOf(tree,a))+line('Folder','Dossier',p?.root||p?.name)+
      line('Activity','Activité',agentState(tree,a)?.[1])+missionFacts(tree,a)+
      line('Monitor','Poste du fil',post?.label||'Ce poste')+
      line('Cpu',a.terminal?.model||runtimeOpts.observed?'Modèle observé':a.terminal?'Moteur':'Modèle choisi',model)+
      line('Cpu','Modèle choisi',a.terminal?.chosenModel&&modelLabel(a.terminal.chosenModel))+
      line('ListChecks','Kairn',task)+'<div class="pubDetails"></div>'
    el.querySelector('.person')?.setAttribute('aria-describedby',box.id)
    box.onpointerenter=()=>clearTimeout(closeTimer)
    box.onpointerleave=later
    box.onfocusin=()=>clearTimeout(closeTimer)
    box.onfocusout=e=>{if(!box.contains(e.relatedTarget))later()}
    $('#desktop').append(box)
    card=box
    const position=()=>{
      const r=el.getBoundingClientRect()
      const left=r.right+box.offsetWidth+6<=innerWidth?r.right+2:Math.min(Math.max(8,r.left),innerWidth-box.offsetWidth-8)
      box.style.left=left+'px'
      const top=left<=r.left+8&&r.bottom+box.offsetHeight<=innerHeight?r.bottom:r.top
      box.style.top=Math.max(8,Math.min(top,innerHeight-box.offsetHeight-8))+'px'
    }
    position()
    if(explicit)box.querySelector('button').focus()
    if(linked(tree,p))fetchRef(id,p.id,true).then(r=>{
      if(!r||origin!==el||!find(el)||box!==card||!linked(tree,p))return
      publications(el,r)
      const when=Number.isFinite(r.at)?new Date(r.at).toLocaleTimeString('fr-FR',{hour:'2-digit',minute:'2-digit'}):''
      $('.pubDetails',box).innerHTML=line('GitBranch','Branche',r.branch)+line('ListChecks','Iris',r.task)+
        r.links.map(l=>button('link','GitPullRequest','Publication #'+l.number,'Ouvrir la demande d’intégration de cette branche. '+l.via+' · '+when,'outlined',l.url)).join('')
      position()
    }).catch(fail)
  }
  function stage(el,explicit=false){
    if(!el)return
    clearTimeout(closeTimer)
    if(el===origin&&!explicit)return
    hide()
    origin=el
    if(explicit)show(el,true)
    else hover=setTimeout(()=>show(el,false),500)
  }
  nav.addEventListener('pointerover',e=>{
    if(e.pointerType!=='touch'&&!e.buttons&&!e.target.closest('.agentTools'))stage(e.target.closest('[data-actor]'))
  })
  nav.addEventListener('pointerout',e=>{if(origin&&!origin.contains(e.relatedTarget)){clearTimeout(hover);later()}})
  nav.addEventListener('focusin',e=>{if(e.target.matches('.person:focus-visible'))stage(e.target.closest('[data-actor]'))})
  nav.addEventListener('focusout',e=>{if(origin&&!origin.contains(e.relatedTarget))later()})
  nav.addEventListener('keydown',e=>{
    if(e.key==='F2'&&e.target.closest('[data-actor]')){e.preventDefault();stage(e.target.closest('[data-actor]'),true)}
  })
  document.addEventListener('keydown',e=>{
    if(e.key==='Escape'&&origin){
      const target=card?.contains(document.activeElement)?origin.querySelector('.person'):null
      if(card)e.stopPropagation()
      target?.focus()
      hide()
    }
  },true)
  document.addEventListener('pointerdown',e=>{if(!card?.contains(e.target))hide()},true)
  document.addEventListener('click',e=>{if(card?.contains(e.target)&&e.target.closest('[data-act]'))hide()})
  nav.addEventListener('dragstart',hide)
  document.addEventListener('scroll',e=>{if(!card?.contains(e.target))hide()},true)
  window.addEventListener('resize',hide)
  return {refresh,hide,open:el=>stage(el,true)}
}
