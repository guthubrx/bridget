import {displayMachine} from './subscriptions.mjs'
import {api,avatar,button,esc,icon,messageTime,note} from './ui.mjs'
import {userProse} from './prose.mjs'
import {publishedSteps} from './story.mjs'

const question=(text,time)=>'<div class="mine"><div class="mineText" dir="auto">'+userProse(text)+'</div>'+messageTime(time)+'</div>'
export function contactSection(a,empty){
  return '<details class="contactHistory" data-contact="'+esc(a.id)+'"'+(empty?' open':'')+'>'+
    '<summary>'+icon('ChevronRight',15)+'Historique de l’agent</summary><div class="contactBody"></div></details>'
}

function append(target,entries,terminal){
  for(const e of entries){
    const last=target.at(-1)
    if(e.kind==='text'&&last?.kind==='text'||terminal&&e.type==='note'&&last?.type==='note')last.text+=e.text
    else target.push({...e})
  }
}
// Le Bureau garde le nœud en mémoire entre deux visites du fil.
// Relancer son suivi au retour sans créer de seconde boucle.
const mounted=new WeakMap()
export function mountContactHistory(panel,a,empty,valid){
  if(!panel)return
  const resume=mounted.get(panel)
  if(resume)return resume()
  const body=panel.querySelector('.contactBody')
  let pending=false,loaded=false,failures=0
  const current=()=>panel.isConnected&&valid()&&panel.dataset.contact===a.id
  const again=()=>{
    const b=document.createElement('button')
    b.type='button'
    b.className='bt outlined small'
    b.textContent='Actualiser l’historique'
    b.onclick=()=>load()
    body.append(b)
  }
  let timer,follow,activity,events=[],partial=false,latest,previous,readingPast=false
  const earlier=document.createElement('button')
  earlier.type='button'
  earlier.className='bt outlined small contactEarlier'
  earlier.onclick=()=>loadEarlier()
  function previousButton(failed=false){
    earlier.disabled=readingPast
    earlier.textContent=failed?'Réessayer les échanges précédents':readingPast?'Lecture des échanges précédents…':'Échanges précédents'
    if(!previous)earlier.remove()
    else if(!earlier.isConnected)body.querySelector('.historyOrigin')?.after(earlier)
  }
  function schedule(){
    clearTimeout(timer)
    if(current()&&panel.open&&follow&&!pending)timer=setTimeout(()=>{timer=null;load('follow')},2500)
  }
  function render(page){
    const feed=panel.closest('.feed')
    const height=feed?.scrollHeight,atEnd=feed&&height-feed.clientHeight-feed.scrollTop<48
    const origin=page.closed===true?'Mission terminée':page.closed===false?'Mission en cours':'Échanges du terminal'
    const header='<div class="historyOrigin">'+esc(origin+(page.machine?' · '+displayMachine(page.machine):'')+' · Lecture seule')+'</div>'
    if(page.live&&!latest){
      latest=document.createElement('div')
      latest.className='terminalTurn'
      body.innerHTML=header
      body.append(latest)
      previous=page.earlier
      previousButton()
    }
    const blocks=page.live?[]:[header]
    if(page.question)blocks.push(question(page.question,page.questionTime))
    const host=page.live?latest:body
    const story=transcript(host,events,a.id+'-history',page.live)
    activity=page.activity
    const now=activity?'<div class="storyNow" role="status"><i></i><span>'+esc(activity)+'</span></div>':''
    host.innerHTML=blocks.join('')+story+now+(!story&&!now&&!page.question?note('Aucun échange publié pour le moment.'):'')+
      (partial?note('Certaines étapes du journal ne sont pas disponibles.'):'')
    if(atEnd&&page.live&&!readingPast)feed.scrollTop=feed.scrollHeight
    loaded=true
    if(!follow)again()
  }
  function transcript(host,rows,key,terminal=true){
    const openStates=new Set(Array.from(host.querySelectorAll('details[open][data-collapse]'),e=>e.dataset.collapse))
    const blocks=[]
    let group=[]
    function flush(){
      if(group.length)blocks.push(publishedSteps(group,{key:key+'-'+blocks.length,openStates,terminal}))
      group=[]
    }
    for(const event of rows){
      if(event.type==='question'){flush();blocks.push(question(event.text,event.time))}
      else group.push(event)
    }
    flush()
    return blocks.join('')
  }
  // Une seule question antérieure à la fois. Montrer sa première page
  // immédiatement, sans suspendre le suivi du tour en cours.
  async function loadEarlier(){
    if(!previous||readingPast||!current())return
    const host=document.createElement('div'),rows=[],key=previous
    let cursor=previous,from=1,prior,missing=false,failed=false
    host.className='terminalTurn'
    readingPast=true
    previousButton()
    earlier.after(host)
    try{
      for(;;){
        const page=await api.subagents({id:a.project,contact:a.id,cursor,from})
        if(!current()||!panel.open||!host.isConnected){host.remove();return}
        if(page.unavailable||page.live||!Array.isArray(page.events)||
          page.more&&(!page.cursor||!Number.isSafeInteger(page.next)||page.next<=from))throw Error()
        if(from===1)prior=page.earlier
        append(rows,page.events,true)
        missing||=page.partial
        if(page.events.length||!page.more)host.innerHTML=transcript(host,rows,key)+
          (missing?note('Certaines étapes du journal ne sont pas disponibles.'):'')
        if(!page.more)break
        cursor=page.cursor
        from=page.next
      }
      previous=prior
    }catch{
      host.remove()
      failed=true
    }finally{
      readingPast=false
      if(current())previousButton(failed)
    }
  }
  async function load(mode='initial'){
    if(pending||!current()||!panel.open)return
    if(mode==='follow'&&document.hidden)return schedule()
    pending=true
    clearTimeout(timer)
    timer=null
    let cursor=mode==='follow'?follow:null
    const reconnect=mode==='follow'&&failures>=2
    if(reconnect)cursor=null
    if(!cursor&&!reconnect){
      body.innerHTML='<p role="status">Lecture de l’historique…</p>'
      events=[];partial=false;follow=previous=latest=null;failures=0
    }
    let page
    try{
      do{
        page=await api.subagents({id:a.project,contact:a.id,...cursor})
        if(!current())return
        if(page.unavailable){
          follow=null
          body.innerHTML=empty?'<div class="emptyHome">'+avatar(a)+'<h1>'+esc(a.name)+'</h1>'+
            '<p>Aucun échange accessible dans ce projet. Vérifiez le dossier de la session.</p>'+
            button('findTerminal','Search','Retrouver cet agent','Vérifier le poste et le projet.','outlined',a.address)+'</div>':
            note('Aucun historique accessible pour cette fiche dans ce projet.')
          loaded=true
          again()
          return
        }
        if(reconnect&&!cursor){
          events=[];partial=false;follow=previous=latest=null;loaded=false
        }
        if(!Array.isArray(page.events)||(page.live||page.more)&&(!page.cursor||!Number.isSafeInteger(page.next)))throw Error()
        failures=0
        cursor={cursor:page.cursor,from:page.next}
        append(events,page.events,page.live)
        partial||=page.partial||page.events.some(e=>e.partial)
        if(page.live){
          follow=cursor
          if(!loaded||mode==='initial'||page.events.length||page.activity!==activity)render(page)
        }else if(page.more&&!body.querySelector('.contactProgress')){
          body.innerHTML=(page.question?question(page.question,page.questionTime):'')+
            '<p class="contactProgress" role="status">Lecture des étapes suivantes…</p>'+
            (page.answer?publishedSteps([{type:'note',text:page.answer,time:page.answerTime}],{key:a.id+'-final'}):'')
        }
        if(!panel.open){if(!page.live)loaded=false;return}
      }while(page.more)
      if(!page.live){
        if(page.answer&&events.at(-1)?.text?.trim()!==page.answer.trim())events.push({type:'note',text:page.answer,time:page.answerTime})
        render(page)
      }
    }catch{
      // Lors d'une bascule du service, réessayer la lecture seule puis
      // redemander une page autorisée si le repère précédent a expiré.
      if(follow&&!reconnect&&current()&&++failures<=2)return
      follow=null
      if(current()){
        const msg=note('Lecture interrompue. Les échanges directs restent disponibles.')
        const progress=body.querySelector('.contactProgress')
        if(progress)progress.outerHTML=msg
        else if(events.length)body.insertAdjacentHTML('beforeend',msg)
        else body.innerHTML=msg
        again()
      }
    }finally{
      pending=false
      schedule()
    }
  }
  function resumeReading(){
    if(!current()||!panel.open||pending)return
    if(previous&&!readingPast&&earlier.disabled)previousButton()
    if(!loaded)load()
    else if(follow&&!timer)load('follow')
  }
  mounted.set(panel,resumeReading)
  panel.ontoggle=()=>{
    if(panel.open)resumeReading()
    else{clearTimeout(timer);timer=null}
  }
  resumeReading()
}
