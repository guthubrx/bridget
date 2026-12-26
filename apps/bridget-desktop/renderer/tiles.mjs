// Une seule saisie et une seule lecture à voix haute. Ces aperçus n'acquittent
// rien et ne modifient jamais la génération du compositeur.
import { $,all,state as s,esc,icon,button,agent,time,done } from './ui.mjs'
import { current,stations,readOnStation,observePosts } from './client.mjs'
import { voicePanes } from './follow-voice.mjs'
import { leaves,token,same,selection } from './board.mjs'

const panels=new Map()
const pageSize=8
export const here=()=>current?.id||''
export const opened=()=>s.f?{post:here(),id:s.f.id}:null
const source=id=>stations?.stations.find(p=>p.id===id)?.label||id
export function caption(r){
  if(r.kind)return {label:r.kind==='browser'?'Navigateur':r.kind==='file'?r.path.split('/').pop():r.kind==='diff'?'Changements Git':r.kind==='mermaid'?'Diagramme':'Aperçu HTML',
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
function summary(row,name){
  const hasOpen=row.jobs?.some(j=>!done(j))
  const alert=row.jobs?.find(j=>j.phase==='decision')
  const flag=row.archived?'Archivé':row.offline?'Hors ligne':alert?'Décision attendue':hasOpen?'Travail en cours':row.unread?.length?'Nouveaux messages':''
  const entries=(row.messages||[]).slice(-pageSize)
  const html=entries.map(m=>{
    const mine=m.role==='user'
    const body=String(m.body||m.summary||'').trim()
    const preview=body.length>2000?body.slice(0,2000)+'…':body
    const attachments=(m.files||[]).slice(0,3).map(file=>'<span class="tileAttachment">'+icon('Paperclip',14)+esc(file.name)+'</span>').join('')
    return '<div class="tileLine '+(mine?'fromMe':'')+'"><small>'+esc(mine?'Vous':m.name||name)+(m.time?' · '+esc(time(m.time)):'')+'</small><p>'+esc(preview)+'</p>'+attachments+'</div>'
  }).join('')
  return '<header><b>'+esc(row.title)+'</b>'+(flag?'<span class="'+(alert?'tileQuestion':'')+'">'+flag+'</span>':'')+'</header>'+
    '<div class="tileHistory">'+(html||'<p class="note">Aucun message dans ce fil.</p>')+'</div>'
}
function paint(entry,html){
  const host=entry.host
  if(!host?.isConnected||entry.html===html)return
  const old=$('.tileHistory',host)
  const bottom=!old||old.scrollHeight-old.scrollTop-old.clientHeight<48
  const offset=old?.scrollTop||0
  host.innerHTML=html
  entry.html=html
  const list=$('.tileHistory',host)
  if(list)list.scrollTop=bottom?list.scrollHeight:offset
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
    const row=await readOnStation(r.post,'thread',{id:r.id})
    // Un événement en cours de lecture programme la lecture suivante. Seule
    // la perte du poste invalide la réponse déjà en route.
    if(panels.get(key)!==entry||epoch!==entry.epoch)return
    if(row?.id!==r.id||r.post&&row.hostStation!==r.post)throw Error('Origine non confirmée.')
    entry.label=nameFor(row,r)
    entry.title=row.title
    labelViews(entry.root,key,entry.label,entry.title)
    paint(entry,summary(row,entry.label))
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
export function mountTiles(root,board){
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
    if(item.html)host.innerHTML=item.html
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
