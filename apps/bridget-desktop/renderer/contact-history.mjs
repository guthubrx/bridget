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
  async function load(){
    if(pending||!current()||!panel.open)return
    pending=true
    body.innerHTML='<p role="status">Lecture de l’historique…</p>'
    const events=[]
    let page,partial=false
    try{
      do{
        page=await api.subagents({id:a.project,contact:a.id,...(page?{cursor:page.cursor,from:page.next}:{})})
        if(!current()||!panel.open)return
        if(page.unavailable){
          body.innerHTML=empty?'<div class="emptyHome">'+avatar(a)+'<h1>'+esc(a.name)+'</h1>'+
            '<p>Bridget ne trouve aucun journal accessible pour cette fiche dans ce projet. Les messages directs restent dans ce fil.</p>'+
            button('profile','Contact','Modifier la fiche','Consulter le profil de cet agent.','outlined',a.id)+'</div>':
            note('Aucun historique accessible pour cette fiche dans ce projet.')
          loaded=true
          again()
          return
        }
        if(!Array.isArray(page.events)||page.more&&(!page.cursor||!Number.isSafeInteger(page.next)))throw Error()
        for(const e of page.events){
          const last=events.at(-1)
          if(e.kind==='text'&&last?.kind==='text')last.text+=e.text
          else events.push({...e})
        }
        partial||=page.partial||page.events.some(e=>e.partial)
        if(page.more&&!body.querySelector('.contactProgress')){
          body.innerHTML=(page.question?question(page.question,page.questionTime):'')+
            '<p class="contactProgress" role="status">Lecture des étapes suivantes…</p>'+
            (page.answer?publishedSteps([{type:'note',text:page.answer,time:page.answerTime}],{key:a.id+'-final'}):'')
        }
      }while(page.more)
      const origin=page.closed===true?'Mission terminée':page.closed===false?'Mission en cours':'Échanges du terminal'
      const blocks=['<div class="historyOrigin">'+esc(origin+(page.machine?' · '+displayMachine(page.machine):'')+' · Lecture seule')+'</div>']
      if(page.question)blocks.push(question(page.question,page.questionTime))
      if(page.answer&&events.at(-1)?.text?.trim()!==page.answer.trim())events.push({type:'note',text:page.answer,time:page.answerTime})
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
      loaded=true
      again()
    }catch{
      if(current()){
        const msg=note('Lecture interrompue. Les échanges directs restent disponibles.')
        const progress=body.querySelector('.contactProgress')
        if(progress)progress.outerHTML=msg
        else body.innerHTML=msg
        again()
      }
    }finally{pending=false}
  }
  panel.ontoggle=()=>{if(panel.open&&!loaded)load()}
  if(panel.open)load()
}
