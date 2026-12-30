// Une seule saisie et une seule lecture à voix haute. Ces aperçus n'acquittent
// rien et ne modifient jamais la génération du compositeur.
import { $,all,state as s,esc,icon,button,agent,time,done } from './ui.mjs'
import { current,stations,readOnStation,observePosts } from './client.mjs'
import { voicePanes } from './follow-voice.mjs'
import { leaves,token,same,selection } from './board.mjs'
import { updateRows } from './feed.mjs'
import { echoes } from './echoes.mjs'
import { readEnvelope,withoutRelay } from './envelope.mjs'
import { prose,userProse } from './prose.mjs'
import { readingPage,rememberReading,restoreReading,followEndOnResize } from './reading.mjs'

const panels=new Map()
export const here=()=>current?.id||''
export const opened=()=>s.f?{post:here(),id:s.f.id}:null
const source=id=>stations?.stations.find(p=>p.id===id)?.label||id
export function caption(r){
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
  }
}
function conversation(row,name){
  const hasOpen=row.jobs?.some(j=>!done(j))
  const alert=row.jobs?.find(j=>j.phase==='decision')
  const flag=row.archived?'Archivé':row.offline?'Hors ligne':alert?'Décision attendue':hasOpen?'Travail en cours':row.unread?.length?'Nouveaux messages':''
  const {order,silent,hidden}=echoes(row)
  const lines=[]
  for(const m of order){
    if(silent.has(m.id)||hidden.has(m.id))continue
    const mine=m.role==='user'
    const notice=!mine&&m.role!=='assistant'
    const envelope=notice&&readEnvelope(m.body)
    const body=envelope?envelope.text:mine?m.body:withoutRelay(m.body||m.summary)
    const by=mine?'Vous':envelope?.title||m.name||(notice?'Activité':name)
    const copy=mine?'<div class="mineText">'+userProse(body,m.files)+'</div>':
      notice?'<p class="tileNotice">'+esc(String(body||'').replace(/\s+/gu,' ').slice(0,150))+'</p>':
      '<div class="responseText gk-prose" data-gk-prose="true">'+prose(body,{hasFiles:Boolean(m.files?.length)})+'</div>'
    const attachments=(m.files||[]).map(file=>'<span class="tileAttachment">'+icon('Paperclip',14)+esc(file.name)+'</span>').join('')
    if(!body&&!attachments&&!m.meta?.partial)continue
    lines.push([m.id,'<div class="tileLine'+(mine?' fromMe':'')+'" data-line="'+esc(m.id)+'"><small>'+esc(by)+(m.time?' · '+esc(time(m.time)):'')+
      (m.meta?.partial?' · Réponse partielle':'')+'</small>'+copy+attachments+'</div>'])
  }
  if(!lines.length)lines.push(['empty','<p class="note">Aucun message dans ce fil.</p>'])
  const header='<b>'+esc(row.title)+'</b>'+(flag?'<span class="'+(alert?'tileQuestion':'')+'">'+flag+'</span>':'')
  return {header,lines}
}
function passive(content){
  // Ne jamais laisser une commande du texte d'un autre poste atteindre le
  // gestionnaire du fil actif. Le premier clic sélectionne la zone.
  for(const node of content.querySelectorAll('.tileLine button,.tileLine [data-act]')){
    if(node.classList.contains('gk-codeblock-btn')){node.remove();continue}
    const span=document.createElement('span')
    span.className=node.className
    span.append(...node.childNodes)
    node.replaceWith(span)
  }
}
function install(host,view,previous){
  if(typeof view==='string'){host.innerHTML=view;return}
  let history=$('.tileHistory',host)
  if(!history){
    host.innerHTML='<header></header><div class="tileHistory"></div>'
    history=$('.tileHistory',host)
    followEndOnResize(history)
  }
  if(previous?.header!==view.header)$('header',host).innerHTML=view.header
  updateRows(history,view.lines,passive)
}
export function rememberTiles(){
  for(const entry of panels.values())rememberReading(entry.key,$('.tileHistory',entry.host),entry.earlier)
}
function paint(entry,html){
  const host=entry.host
  if(!host?.isConnected||entry.html===html)return
  const previous=entry.html
  if(html.lines&&previous?.header===html.header&&previous.lines.length===html.lines.length&&
    html.lines.every(([id,text],i)=>previous.lines[i][0]===id&&previous.lines[i][1]===text))return
  rememberReading(entry.key,$('.tileHistory',host),entry.earlier)
  install(host,html,previous)
  entry.html=html
  restoreReading(entry.key,$('.tileHistory',host))
}
function schedule(entry,delay=160){
  entry.seq++
  if(entry.running||entry.timer||document.hidden)return
  entry.timer=setTimeout(()=>{entry.timer=null;read(entry)},delay)
}
async function read(entry){
  if(entry.running||entry.host?.isConnected!==true||document.hidden)return
  const {r,key,seq,epoch}=entry
  entry.running=true
  try{
    const row=await readOnStation(r.post,'thread',{id:r.id,...readingPage(key)})
    // Un événement en cours de lecture programme la lecture suivante. Seule
    // la perte du poste invalide la réponse déjà en route.
    if(panels.get(key)!==entry||epoch!==entry.epoch)return
    if(row?.id!==r.id||r.post&&row.hostStation!==r.post)throw Error('Origine non confirmée.')
    entry.label=nameFor(row,r)
    entry.title=row.title
    labelViews(entry.root,key,entry.label,entry.title)
    paint(entry,conversation(row,entry.label))
    entry.earlier=row.hasNewer
    entry.dest=row.archived||row.offline||row.custody!=='active'?null:{id:row.id,target:row.target,version:row.version,generation:row.generation,choice:row.choice}
    entry.ok=true
  }catch{
    if(panels.get(key)!==entry||seq!==entry.seq)return
    entry.ok=false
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
export function destination(r){
  const panel=panels.get(token(r))
  return panel?.ok?panel.dest:null
}
export function checkTile(key){const entry=panels.get(key);if(entry)schedule(entry,0)}
export function tileEvent(e){
  const post=e.station??(stations?.id||here())
  if(!['pane-change','peer-stream-down','remote-change','changed','service-ready','job','incoming','chunk','text','stream-disconnected'].includes(e.type))return
  for(const item of panels.values()){
    if(item.r.post!==post||e.thread&&e.thread!==item.r.id)continue
    if(e.type==='peer-stream-down'||e.type==='stream-disconnected'){
      item.epoch++
      item.ok=false
      paint(item,'<div class="tileEmpty">'+icon('CloudOff',22)+'<strong>Connexion interrompue</strong>'+
        button('tileRetry','RefreshCw','Réessayer','Relire le fil sur son poste, sans renvoyer de demande.','small outlined',item.key)+'</div>')
    }
    schedule(item)
  }
}
export function mountTiles(root,board,previous){
  const shown=board?leaves(board).map(selection).filter(r=>!r.kind&&!same(r,opened())):[]
  const wanted=new Set(shown.map(token))
  for(const [key,item] of panels)if(!wanted.has(key)){
    clearTimeout(item.timer)
    panels.delete(key)
  }
  observePosts(shown.map(r=>r.post))
  voicePanes(shown)
  for(const r of shown){
    const key=token(r)
    const host=all('.tileRead',root).find(n=>n.dataset.ref===key)
    const item=panels.get(key)||{r,key,seq:0,epoch:0}
    item.root=root
    item.host=host
    if(!item.html&&previous?.key===key){
      item.earlier=previous.row.hasNewer
      item.html=conversation(previous.row,nameFor(previous.row,r))
    }
    if(item.html){
      install(host,item.html)
      restoreReading(key,$('.tileHistory',host))
    }
    panels.set(key,item)
    schedule(item,0)
  }
}
export function startTiles(){
  const refresh=()=>{
    if(!document.hidden&&!s.stopping)for(const item of panels.values())schedule(item,0)
  }
  document.addEventListener('visibilitychange',refresh)
  window.addEventListener('online',refresh)
  // Les postes plus anciens ne savent pas annoncer les changements d'une zone.
  setInterval(refresh,20000)
}
