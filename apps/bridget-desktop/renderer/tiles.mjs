// Chaque zone garde son brouillon. Seule la saisie active peut émettre.
// La lecture d'une zone voisine n'acquitte aucun message.
import { $,all,state as s,esc,icon,button,agent,time,done,enabled,project } from './ui.mjs'
import { current,stations,browser,readOnStation,observePosts,streamLive } from './client.mjs'
import { applyChunkDelta,applyThreadResponse,terminalResume } from './read-cache.mjs'
import { voicePanes } from './follow-voice.mjs'
import { leaves,token,same,selection } from './board.mjs'
import { updateRows,carryText,keepReadingText } from './feed.mjs'
import { echoes } from './echoes.mjs'
import { readEnvelope,withoutRelay } from './envelope.mjs'
import { prose,userProse } from './prose.mjs'
import { readingPage,rememberReading,restoreReading,followEndOnResize } from './reading.mjs'
import { showPaneDraft } from './pane-draft.mjs'
import { bubbleStatus,liveStatus,deferredStatus,contactSection,terminalSlot,mountContactHistory } from './conversation.mjs'
import { mailSender,requestBody } from './branches.mjs'
import { publishedSteps,storyParts } from './story.mjs'
import { wholeNotes } from './narration.mjs'
import { activeTurn,working } from './turn-states.mjs'

const panels=new Map()
export const here=()=>current?.id||''
export const opened=()=>s.f?{post:here(),id:s.f.id}:null
const source=id=>stations?.stations.find(p=>p.id===id)?.label||id
export function caption(r){
  if(r.kind==='usage')return {label:'Consommation',title:'Consommation de tous les projets'}
  if(r.kind==='discussion')return {label:r.title||'Fil de groupe',post:source(r.post),title:r.title||'Fil entre agents'}
  if(r.kind==='textCopy')return {label:r.path.split('/').pop()+' · Copie',post:source(r.post),title:r.path}
  if(r.kind)return {label:r.kind==='browser'?'Navigateur':['visual','file','report'].includes(r.kind)?r.path.split('/').pop():r.kind==='diff'?'Changements Git':r.kind==='mermaid'?'Diagramme':'Aperçu HTML',
    post:source(r.post),title:r.path||''}
  const f=same(opened(),r)?s.f:null
  const known=r.post===here()&&(agent(f?.agent)||s.agents.find(a=>a.latest===r.id))
  const previous=panels.get(token(r))
  return {label:known?.name||previous?.label||f?.title||'Conversation',post:source(r.post),title:f?.title||previous?.title||''}
}
function nameFor(row,r){
  const latest=row.messages?.findLast(m=>m.role==='assistant'&&m.name)
  return (r.post===here()&&agent(row.agent)?.name)||latest?.name||row.title||'Conversation'
}
function labelViews(root,key,name,title){
  for(const node of all('[data-caption]',root))if(node.dataset.caption===key){
    node.textContent=name
    node.title=title
    const btn=node.closest('button[data-tip]')
    if(btn&&title){
      const post=btn.querySelector('small')?.textContent||''
      btn.dataset.tip=[post,title,name].filter(Boolean).join(' · ')
    }
  }
}
function conversation(row,name,key){
  const {order,silent,hidden,activity,mailTurns,waiting}=echoes(row)
  const jobs=new Map(row.jobs.map(j=>[j.key,j]))
  const lines=[]
  const a=agent(row.agent)
  const contact=a?.kind==='contact'&&a.address&&!row.origin&&row.project===a.project&&enabled('bridget',project(a.project))&&panels.get(key)?.r.post===here()
  if(contact)lines.push(['contact-history',contactSection(a)])
  const steps=(j,events,part,tail)=>publishedSteps(wholeNotes(events),{key:key+'-'+j.key+'-'+part,tail,passive:true})
  for(const m of order){
    if(silent.has(m.id)||hidden.has(m.id))continue
    const mine=m.role==='user'||m.agentMail
    const turn=mailTurns.get(m.id)??m.job
    const split=activity.get(turn),job=split?.displayJob??jobs.get(turn)
    const prior=split?.before.get(m.id)
    if(prior?.length)lines.push(['before-'+m.id,'<div class="tileProgress transcript">'+steps(job,prior,m.id)+'</div>'])
    const current=mine&&job&&(split?split.last===m.id:!m.meta?.during)
    const notice=!mine&&m.role!=='assistant'
    const envelope=notice&&readEnvelope(m.body)
    const body=envelope?envelope.text:mine?requestBody(m,m.body):withoutRelay(m.body||m.summary)
    const by=mine?'Vous':envelope?.title||m.name||(notice?'Activité':name)
    const copy=mine?'<div class="mineText">'+userProse(body,m.files)+'</div>':
      notice?'<p class="tileNotice">'+esc(String(body||'').replace(/\s+/gu,' ').slice(0,150))+'</p>':
      '<div class="responseText gk-prose" data-gk-prose="true">'+prose(body,{hasFiles:Boolean(m.files?.length)})+'</div>'
    const attachments=(m.files||[]).map(file=>'<span class="tileAttachment">'+icon('Paperclip',14)+esc(file.name)+'</span>').join('')
    const liveStory=m.meta?.story?.length&&!m.meta?.ended&&activeTurn(m.meta?.status)
    if(body||attachments||m.meta?.partial){
      const clock=m.time?esc(time(m.time)):''
      const header=mine?mailSender(m):'<small>'+esc(by)+(clock?' · '+clock:'')+(m.meta?.partial?' · Réponse partielle':'')+'</small>'
      const footer=mine?'<div class="bubbleMeta">'+(current?bubbleStatus(job):m.meta?.during==='next'&&waiting.has(m.id)?deferredStatus():'')+'<small>'+clock+'</small></div>':''
      lines.push([m.id,'<div class="tileLine'+(mine?' fromMe':'')+'" data-line="'+esc(m.id)+'">'+header+copy+attachments+footer+'</div>'])
    }
    if(liveStory){
      const storyHtml=storyParts(m.meta.story,{key:key+'-t'+m.id,live:!m.meta.continues&&working(m.meta.status)}).map(([,h])=>h).join('')
      if(storyHtml)lines.push(['story-'+m.id,'<div class="tileProgress transcript"><div class="story">'+storyHtml+'</div></div>'])
    }
    if((split?split.tailAt===m.id:current)&&!job.result&&!done(job)){
      const events=split?.tail??job.events??[]
      const live=job.phase==='working'
      const detail=steps(job,events,'tail',live?(count,items,start)=>count?
        '<details class="activity ops" data-live-ops="1" data-collapse="'+esc(key+'-'+job.key+'-tail-'+start)+'" open>'+liveStatus(job,count)+
          '<div class="storyDetail">'+items+'</div></details>':liveStatus(job):null)
      const partial=job.partialText||(row.hostStation===here()&&s.streams.get(job.key))||''
      const reason=job.details.reason||job.details.error
      lines.push(['progress-'+job.key,'<div class="tileProgress transcript" data-progress="'+esc(job.key)+'">'+
        (reason?'<p class="note">'+esc(reason)+'</p>':'')+detail+'</div>'])
      if(partial)lines.push(['partial-'+job.key,'<div class="partial gk-prose">'+prose(partial)+'</div>'])
    }
    if(contact)lines.push(['terminal-'+m.id,terminalSlot(m)])
  }
  if(!lines.length)lines.push(['empty','<p class="note">Aucun message dans ce fil.</p>'])
  return {lines,terminalPage:contact?row.terminalPage:undefined}
}
function passive(content){
  // Ne jamais laisser une commande du texte d'un autre poste atteindre le
  // gestionnaire du fil actif. Le premier clic sélectionne la zone.
  for(const node of content.querySelectorAll('button,[data-act]')){
    if(node.classList.contains('gk-codeblock-btn')){node.remove();continue}
    const span=document.createElement('span')
    span.className=node.className
    span.append(...node.childNodes)
    node.replaceWith(span)
  }
}
// Mesurer les listes avant de détacher la tuile. En la remontant, attendre
// que les deux fils soient en place avant de relire leurs dimensions.
function stepPositions(history){
  const open=new Map()
  for(const el of all('details[open][data-collapse]',history)){
    const list=$('.storyDetail',el)
    const atEnd=!list||list.scrollHeight-list.clientHeight-list.scrollTop<=4
    open.set(el.dataset.collapse,{top:list?.scrollTop||0,atEnd})
  }
  return open
}
function install(host,view,body,cached){
  if(typeof view==='string'){host.innerHTML=view;return}
  let history=cached?.history||$('.tileHistory',host)
  if(!history){
    history=document.createElement('div')
    history.className='tileHistory'
    followEndOnResize(history)
  }
  const open=cached?.positions||stepPositions(history)
  updateRows(history,view.lines,passive)
  if(body)carryText(body,history)
  if(history.parentElement!==host)host.replaceChildren(history)
  for(const el of all('details[data-collapse]',history)){
    const saved=open.get(el.dataset.collapse)
    const list=$('.storyDetail',el)
    if(saved){
      el.open=true
      if(list)list.scrollTop=saved.atEnd?list.scrollHeight:saved.top
    }else if(el.hasAttribute('data-live-ops')&&el.open&&list){
      list.scrollTop=list.scrollHeight
    }
  }
}
export function rememberTiles(){
  for(const entry of panels.values()){
    const history=$('.tileHistory',entry.host)
    rememberReading(entry.key,history,entry.earlier)
    entry.positions=history&&stepPositions(history)
  }
}
function mountTileHistory(entry){
  const panel=$('.contactHistory',entry.host),a=agent(entry.row?.agent)
  if(panel&&a)mountContactHistory(panel,a,!entry.row.messages.length,()=>panels.get(entry.key)===entry&&
    entry.r.post===here()&&entry.row.agent===a.id&&agent(a.id)?.address===a.address&&enabled('bridget',project(a.project)),entry.row)
}
function paint(entry,html){
  const host=entry.host
  if(!host?.isConnected||entry.html===html)return
  const previous=entry.html
  if(html.lines&&previous?.lines&&previous.terminalPage===html.terminalPage&&previous.lines.length===html.lines.length&&
    html.lines.every(([id,text],i)=>previous.lines[i][0]===id&&previous.lines[i][1]===text))return
  rememberReading(entry.key,$('.tileHistory',host),entry.earlier)
  install(host,html)
  mountTileHistory(entry)
  entry.html=html
  restoreReading(entry.key,$('.tileHistory',host))
}
function schedule(entry,delay=160){
  entry.seq++
  if(entry.running||entry.timer||document.hidden)return
  entry.timer=setTimeout(()=>{entry.timer=null;read(entry)},delay)
}
const recipient=row=>row.archived||row.offline||row.custody!=='active'?null:{id:row.id,target:row.target,version:row.version,generation:row.generation,choice:row.choice}
async function read(entry){
  if(entry.running||entry.host?.isConnected!==true||document.hidden)return
  const {r,key,seq,epoch,lastChunk}=entry
  entry.running=true
  try{
    const paging=readingPage(key)
    const canDelta=entry.ok&&entry.row?.deltaDigests&&!paging.around&&!paging.before
    const target=agent(entry.row?.agent)||s.agents.find(a=>a.latest===r.id)
    const terminal=r.post===here()&&!paging.around&&!paging.before&&target?.kind==='contact'
    const request={id:r.id,waitingOffset:0,compactEvents:true,...paging}
    const full=terminal?{...request,terminal:true}:request
    if(terminal&&!canDelta){
      full.terminalResume=await terminalResume(browser?stations?.outboxOwner:'local',r.post,r.id,target)
      if(panels.get(key)!==entry||epoch!==entry.epoch)return
    }
    const rawRow=await readOnStation(r.post,'thread',canDelta?{...request,deltaFrom:entry.row.deltaDigests}:full)
    const row=applyThreadResponse(entry.row,rawRow)||await readOnStation(r.post,'thread',full)
    // Un événement en cours de lecture programme la lecture suivante. Seule
    // la perte du poste invalide la réponse déjà en route.
    if(panels.get(key)!==entry||epoch!==entry.epoch)return
    if(row?.id!==r.id||r.post&&row.hostStation!==r.post)throw Error('Origine non confirmée.')
    if(rawRow?.unchanged===true&&entry.ok){
      entry.readAt=performance.now()
      return
    }
    entry.label=nameFor(row,r)
    entry.title=row.title
    labelViews(entry.root,key,entry.label,entry.title)
    if(entry.lastChunk!==lastChunk){
      const {key,text}=entry.lastChunk
      const current=row.jobs.find(j=>j.key===key&&j.phase==='working')
      if(current)current.partialText=text
    }
    entry.row=row
    entry.readAt=performance.now()
    paint(entry,conversation(row,entry.label,key))
    entry.earlier=row.hasNewer
    entry.dest=recipient(row)
    entry.ok=true
    showPaneDraft(entry.host,row,entry.label,r.post===here())
  }catch{
    if(panels.get(key)!==entry||seq!==entry.seq)return
    entry.ok=false
    showPaneDraft(entry.host,null)
    entry.label=''
    entry.title=''
    labelViews(entry.root,key,'Fil indisponible','')
    paint(entry,'<div class="tileEmpty">'+icon('CloudOff',22)+'<strong>Fil indisponible</strong><small>Vérifiez la liaison avec '+esc(source(r.post)||'ce poste')+'.</small>'+
      button('tileRetry','RefreshCw','Réessayer','Relire ce fil sur son poste, sans rien envoyer.','small outlined',key)+'</div>')
  }finally{
    entry.running=false
    if(panels.get(key)===entry&&entry.seq!==seq)schedule(entry)
  }
}
// Une page récente peut revenir de la colonne, d'un onglet masqué ou
// d'une zone voisine. Sa durée de vie part de la dernière lecture confirmée.
const recent=new Map()
// Une seule anticipation à la fois, sans accusé de lecture ni référence
// d'écriture. La lecture normale reprend si le poste a signalé un changement.
let pending
export function anticipate(id){
  if(!id||s.offline||s.stopping||document.hidden||id===s.f?.id||visibleThread(id))return
  const post=here(),key=token({post,id})
  if(readingPage(key).around||pending?.running||pending?.key===key&&performance.now()-pending.at<1500)return
  const item=pending={key,at:performance.now(),running:true}
  item.promise=readOnStation(post,'thread',{id,waitingOffset:0,compactEvents:true}).then(row=>{
    if(row?.id===id&&!row.offline&&(!post||post===row.hostStation))return row
  }).catch(()=>null).finally(()=>{item.running=false})
}
export function anticipated(id){
  const item=pending
  if(!item||item.key!==token({post:here(),id})||performance.now()-item.at>2000||readingPage(item.key).around)return
  return item.promise.then(row=>{
    if(pending!==item||s.offline)return
    pending=null
    if(row&&!row.archived&&row.custody==='active'&&agent(row.agent)?.generation===row.generation)return row
  })
}
export function rememberThread(row){
  if(!row)return
  const key=token({post:here(),id:row.id})
  recent.delete(key)
  if(row.offline||row.archived||row.hasNewer||row.messages.length>120||row.waitingPage?.offset)return
  recent.set(key,{row:row.terminalPage?{...row,terminalPage:undefined}:row,readAt:performance.now()})
  if(recent.size>12)recent.delete(recent.keys().next().value)
}
export function visibleThread(id){
  const post=here(),key=token({post,id}),panel=panels.get(key)
  if(panel&&(!panel.ok||!panel.host?.isConnected))return null
  const entry=panel||recent.get(key),row=entry?.row
  if(!row||row.id!==id||post&&row.hostStation!==post||
    s.offline||row.offline||row.archived||row.custody!=='active'||performance.now()-entry.readAt>180000||
    !s.projects.some(p=>p.id===row.project)||!agent(row.agent)||!agent(row.target)||
    (agent(row.agent).generation??0)!==row.generation||agent(row.agent).custody!=='active'||
    !panel&&(readingPage(key).around||row.hasNewer||row.messages.length>120||row.waitingPage?.offset))return null
  return row
}
export function destination(r){
  const panel=panels.get(token(r))
  return panel?.ok?panel.dest:null
}
export function checkTile(key){const entry=panels.get(key);if(entry)schedule(entry,0)}
export function tileEvent(e){
  const post=e.station??(stations?.id||here())
  if(!['pane-change','peer-stream-down','remote-change','changed','service-ready','job','incoming','chunk','text','stream-disconnected'].includes(e.type))return
  if(!e.thread||pending?.key===token({post,id:e.thread}))pending=null
  if(e.thread)recent.delete(token({post,id:e.thread}))
  else if(post===here()||e.type==='stream-disconnected')recent.clear()
  for(const item of panels.values()){
    if(item.r.post!==post||e.thread&&e.thread!==item.r.id)continue
    if(e.type==='chunk'&&(typeof e.text==='string'||typeof e.delta==='string')){
      const job=item.row?.jobs.find(j=>j.key===e.key&&j.phase==='working')
      if(job){
        const applied=applyChunkDelta(job.partialText||'',e)
        if(applied.gap){schedule(item,0);continue}
        job.partialText=applied.text
        item.lastChunk={key:e.key,text:applied.text}
        if(!document.hidden&&!item.frame)item.frame=requestAnimationFrame(()=>{
          item.frame=null
          if(item.ok&&panels.get(item.key)===item)paint(item,conversation(item.row,item.label,item.key))
        })
        continue
      }
    }
    if(e.type==='peer-stream-down'||e.type==='stream-disconnected'){
      item.epoch++
      item.ok=false
      showPaneDraft(item.host,null)
      paint(item,'<div class="tileEmpty">'+icon('CloudOff',22)+'<strong>Connexion interrompue</strong>'+
        button('tileRetry','RefreshCw','Réessayer','Relire le fil sur son poste, sans renvoyer de demande.','small outlined',item.key)+'</div>')
    }
    schedule(item)
  }
}
// Les éléments de lecture sont privés à ce poste et à ce fil. Ils sont
// détachés pendant la saisie et réconciliés avant tout nouvel affichage.
const histories=new Map()
export function mountTiles(root,board,previous){
  const shown=board?leaves(board).map(selection).filter(r=>!r.kind&&!same(r,opened())):[]
  const wanted=new Set(shown.map(token))
  for(const [key,item] of panels)if(!wanted.has(key)){
    clearTimeout(item.timer)
    const history=$('.tileHistory',item.host)
    if(item.ok&&history&&history.childElementCount<=300&&opened()&&token(opened())===key){
      histories.set(key,{history,positions:item.positions})
      if(histories.size>6)histories.delete(histories.keys().next().value)
      keepReadingText(item.r.id,history)
    }
    panels.delete(key)
  }
  observePosts(shown.map(r=>r.post))
  voicePanes(shown)
  for(const r of shown){
    const key=token(r)
    const host=all('.tileRead',root).find(n=>n.dataset.ref===key)
    const item=panels.get(key)||{r,key,seq:0,epoch:0}
    // Une zone inchangée conserve ses messages, sa position et sa requête
    // en cours, même lorsque la grille ou le document actif change.
    if(item.host===host)continue
    if(item.host){
      const draft=item.host.parentElement&&$('.paneDraft',item.host.parentElement)
      item.host.setAttribute('aria-label',host.getAttribute('aria-label'))
      host.replaceWith(item.host)
      if(draft)item.host.after(draft)
      if(!item.ok&&!item.running)schedule(item,0)
      continue
    }
    item.root=root
    item.host=host
    let fromPrevious=false
    if(!item.html&&previous?.key===key){
      fromPrevious=true
      item.earlier=previous.row.hasNewer
      item.row=previous.row
      item.dest=recipient(previous.row)
      item.readAt=performance.now()
      item.ok=true
      item.label=nameFor(previous.row,r)
    }
    // Donner le focus au nouveau brouillon avant de reconstruire la tuile
    // quittée. Les deux vues sont prêtes avant la même mise en peinture.
    if(fromPrevious)queueMicrotask(()=>{
      if(panels.get(key)!==item||!host.isConnected||!item.ok)return
      const cached=histories.get(key)
      histories.delete(key)
      item.html=conversation(item.row,item.label,key)
      showPaneDraft(host,item.row,item.label,r.post===here())
      install(host,item.html,previous.body,cached)
      mountTileHistory(item)
      restoreReading(key,$('.tileHistory',host))
    })
    panels.set(key,item)
    if(!item.ok||(!fromPrevious&&!recent.has(key)))schedule(item,0)
  }
}
export function startTiles(){
  const refresh=()=>{
    if(!document.hidden&&!s.stopping)for(const item of panels.values())schedule(item,0)
  }
  document.addEventListener('visibilitychange',refresh)
  window.addEventListener('online',refresh)
  // Filet de sécurité uniquement si le flux temps réel est inactif (anciens postes).
  setInterval(()=>{
    if(!document.hidden&&!s.stopping&&!streamLive()){
      for(const item of panels.values())schedule(item,0)
    }
  },90000)
}
