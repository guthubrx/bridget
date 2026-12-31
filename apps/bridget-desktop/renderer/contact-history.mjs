import {displayMachine} from './subscriptions.mjs'
import {api,avatar,button,esc,icon,messageTime,note} from './ui.mjs'
import {userProse} from './prose.mjs'
import {publishedSteps} from './story.mjs'

const question=(text,time)=>'<div class="mine"><div class="mineText" dir="auto">'+userProse(text)+'</div>'+messageTime(time)+'</div>'
export function contactSection(a,empty){
  return '<details class="contactHistory" data-contact="'+esc(a.id)+'"'+(empty?' open':'')+'>'+
    '<summary>'+icon('ChevronRight',15)+'Historique de l’agent</summary><div class="contactBody"></div></details>'
}

// La lecture reste attachée au nœud du fil. Une réponse tardive ne peut
// modifier ni le nouveau fil, ni son brouillon, ni le contexte du modèle.
const mounted=new WeakSet()
export function mountContactHistory(panel,a,empty,valid){
  if(!panel||mounted.has(panel))return
  mounted.add(panel)
  const body=panel.querySelector('.contactBody')
  let pending=false,loaded=false
  const current=()=>panel.isConnected&&valid()&&panel.dataset.contact===a.id
  const again=()=>{
    const b=document.createElement('button')
    b.type='button'
    b.className='bt outlined small'
    b.textContent='Actualiser l’historique'
    b.onclick=()=>load()
    body.append(b)
  }
  let timer,follow,earlier,events=[],partial=false
  function schedule(){
    clearTimeout(timer)
    if(current()&&panel.open&&follow&&!pending)timer=setTimeout(()=>load('follow'),2500)
  }
  function render(page,older=false){
    const feed=panel.closest('.feed')
    const height=feed?.scrollHeight,atEnd=feed&&height-feed.clientHeight-feed.scrollTop<48
    const origin=page.closed===true?'Mission terminée':page.closed===false?'Mission en cours':'Échanges du terminal'
    const blocks=['<div class="historyOrigin">'+esc(origin+(page.machine?' · '+displayMachine(page.machine):'')+' · Lecture seule')+'</div>']
    if(page.question)blocks.push(question(page.question,page.questionTime))
    let group=[]
    function flush(){
      if(group.length)blocks.push(publishedSteps(group,{key:a.id+'-history-'+blocks.length}))
      group=[]
    }
    for(const event of events){
      if(event.type==='question'){flush();blocks.push(question(event.text,event.time))}
      else group.push(event)
    }
    flush()
    body.innerHTML=blocks.join('')+(blocks.length===1?note('Aucun échange publié pour le moment.'):'')+
      (partial?note('Certaines étapes du journal ne sont pas disponibles.'):'')
    if(earlier){
      const b=document.createElement('button')
      b.type='button'
      b.className='bt outlined small contactEarlier'
      b.textContent='Échanges précédents'
      b.disabled=!!page.more
      b.onclick=()=>load('older')
      body.prepend(b)
    }
    if(older&&feed)feed.scrollTop+=feed.scrollHeight-height
    else if(atEnd&&page.live)feed.scrollTop=feed.scrollHeight
    loaded=true
    if(!follow)again()
  }
  async function load(mode='initial'){
    if(pending||!current()||!panel.open)return
    if(mode==='follow'&&document.hidden)return schedule()
    pending=true
    clearTimeout(timer)
    const older=mode==='older'
    const batch=[]
    let cursor=older?{cursor:earlier,from:1}:mode==='follow'?follow:null
    if(!cursor){
      body.innerHTML='<p role="status">Lecture de l’historique…</p>'
      events=[];partial=false;follow=earlier=null
    }
    const previous=body.querySelector('.contactEarlier')
    if(previous)previous.disabled=true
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
        if(!Array.isArray(page.events)||(page.live||page.more)&&(!page.cursor||!Number.isSafeInteger(page.next)))throw Error()
        if(!cursor||older&&!batch.length&&cursor.cursor===earlier)earlier=page.earlier
        cursor={cursor:page.cursor,from:page.next}
        const target=older?batch:events
        for(const e of page.events){
          const last=target.at(-1)
          if(e.kind==='text'&&last?.kind==='text'||(page.live||older)&&e.type==='note'&&last?.type==='note')last.text+=e.text
          else target.push({...e})
        }
        partial||=page.partial||page.events.some(e=>e.partial)
        if(page.live){
          follow=cursor
          if(!loaded||mode==='initial'||page.events.length)render(page)
        }else if(!older&&page.more&&!body.querySelector('.contactProgress')){
          body.innerHTML=(page.question?question(page.question,page.questionTime):'')+
            '<p class="contactProgress" role="status">Lecture des étapes suivantes…</p>'+
            (page.answer?publishedSteps([{type:'note',text:page.answer,time:page.answerTime}],{key:a.id+'-final'}):'')
        }
        if(!panel.open){loaded=false;return}
      }while(page.more)
      if(!page.live){
        if(older)events=batch.concat(events)
        if(page.answer&&events.at(-1)?.text?.trim()!==page.answer.trim())events.push({type:'note',text:page.answer,time:page.answerTime})
        render(page,older)
      }
    }catch{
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
      if(current()&&panel.open&&previous?.isConnected)previous.disabled=false
      schedule()
    }
  }
  panel.ontoggle=()=>{if(panel.open&&!loaded)load();else schedule()}
  if(panel.open)load()
}
