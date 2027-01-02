import { finishSubmissions,$,all,state as s,api,agent,icon,esc,button,dialog,register,go,doAction,fail,closeDialog,toast,fold,select,input,submit } from './ui.mjs'
import { startDocuments,attachDocuments,docSelector,documentRef,keepEdits } from './documents.mjs'
import { stations,changeStation,readOnStation,beginView,viewEpoch } from './client.mjs'
import { activeRef,activate,leaves,neighbour,parseBoard,place,remove,openThread,resize,same,selection,serializeBoard,single,token } from './board.mjs'
import { anticipate,caption,here,opened,checkTile,mountTiles,rememberTiles,startTiles,tileEvent } from './tiles.mjs'
import { readingPage,rememberReading,restoreReading,followEndOnResize } from './reading.mjs'
import { startPaneDraft } from './pane-draft.mjs'

let board,root,chat,zoom=false,drag,painted='',pendingSeen=''
let previousPane
const scopes=()=>[
  ...(s.p?[[JSON.stringify([here(),'project',s.p.business_project||s.p.id]),s.businessProjects.find(p=>p.id===s.p.business_project)?.name||s.p.name]]:[]),
  ...s.labels.map(l=>[JSON.stringify([here(),'label',l.id]),'Libellé · '+l.name])
]
const storageKey=()=>JSON.stringify(['bridget.disposition',stations?.outboxOwner||stations?.id||'local'])
function remember(next){
  try{
    if(!next||!many(next))sessionStorage.removeItem(storageKey())
    else sessionStorage.setItem(storageKey(),serializeBoard(next))
  }catch{if(next&&many(next))throw Error('La fenêtre ne peut pas conserver la disposition.')}
}
function restore(){
  try{return parseBoard(sessionStorage.getItem(storageKey()))}catch{return null}
}
function legacyViews(){
  try{
    const rows=JSON.parse(localStorage.getItem(storageKey())||'[]')
    return Array.isArray(rows)?rows.filter(r=>typeof r?.label==='string'&&r.label.length<=60&&typeof r.scope==='string'&&parseBoard(r.content)).slice(0,40):[]
  }catch{return []}
}
function keepLocal(rows){
  try{localStorage.setItem(storageKey(),JSON.stringify(rows))}catch{throw Error('Cet appareil ne peut pas enregistrer la disposition.')}
}
const many=b=>!!b&&(!b.root.tabs||b.root.tabs.length>1)
const tabId=(i,t)=>i+':'+t
const pathParts=value=>value.split(':').map(Number)
function tabs(leaf,i,compact=false){
  return leaf.tabs.map((r,t)=>{
    if(compact&&t!==leaf.index)return ''
    const {label:name,post,title}=caption(r)
    // Deux vues d’un comparatif ont souvent le même nom de fichier.
    const homonym=['visual','report'].includes(r.kind)&&leaf.tabs.some(other=>other.kind===r.kind&&
      other.path!==r.path&&other.path.split('/').pop()===name)
    const label=homonym?r.path.split('/').slice(-2).join('/'):name
    const active=leaf.index===t
    const id=tabId(i,t)
    const hint=[post,title,label].filter(Boolean).join(' · ')
    return '<div class="tileTab'+(active?' selected':'')+'">'+
      '<button data-act="tileFocus" data-id="'+id+'" data-tip="'+esc(hint)+'" aria-pressed="'+(active&&board.focus===i)+'" draggable="true">'+
      (compact?'<kbd>'+(i+1)+'</kbd>':'')+'<span data-caption="'+esc(token(r))+'">'+esc(label)+'</span>'+
      (!compact&&post&&r.post!==here()?'<small>'+esc(post)+'</small>':'')+'</button>'+
      (compact&&(!r.kind||board.focus!==i||leaf.tabs.length>1)?'':button('tileClose','X','',r.kind?'Fermer le document.':'Fermer cet onglet sans archiver le fil.','tileDropTab',id,'','Fermer '+label))+'</div>'
  }).join('')
}
function tree(node,cells,path=''){
  if(!node.tabs){
    const x=node.axis==='x'
    return '<div class="tileSplit split'+node.axis+'" style="--cut:'+node.ratio+'%">'+tree(node.first,cells,path+'0')+
      '<div class="tileGrip" role="separator" aria-orientation="'+(x?'vertical':'horizontal')+'" tabindex="0" aria-valuenow="'+node.ratio+
      '" aria-valuemin="25" aria-valuemax="75" data-path="'+path+'" aria-label="'+(x?'Largeur':'Hauteur')+' de la zone. Flèches pour régler."></div>'+
      tree(node.second,cells,path+'1')+'</div>'
  }
  const i=cells.indexOf(node),active=board.focus===i
  const r=selection(node)
  return '<section class="tile'+(active?' focused':'')+'" data-cell="'+i+'" aria-label="Zone '+(i+1)+'">'+
    '<div class="tileHead"><nav aria-label="Onglets de la zone '+(i+1)+'">'+tabs(node,i)+'</nav>'+
    button('tileChoose','Plus','','Ajouter une conversation à la zone '+(i+1)+'.','',i)+
    button('tileZoom',zoom?'Minimize2':'Maximize2','',zoom?'Revoir toute la mosaïque.':'Agrandir cette zone.','',i)+'</div>'+
    (r.kind?'<div class="tileDocument" data-document="'+i+'"></div>':same(r,opened())?'':'<div class="tileRead" data-ref="'+esc(token(r))+'" role="button" tabindex="0" aria-label="Activer la zone '+(i+1)+'"><p class="note">Ouverture du fil…</p></div>')+'</section>'
}
export function leavingPane(){
  rememberTiles()
  const item=opened(),feed=$('.feed',chat)
  previousPane=item?{key:token(item),row:s.f,body:$('.transcript',feed)}:null
  if(item)rememberReading(token(item),feed,s.f.hasNewer)
}
export function panePage(id){
  const key=token({post:here(),id})
  const reader=all('.tileRead',root).find(el=>el.dataset.ref===key)
  if(reader)rememberTiles()
  return readingPage(key)
}
export function restorePosition(){
  if(opened())restoreReading(token(opened()),$('.feed',chat))
  markVisible()
}
export function markVisible(){
  const f=s.f,host=$('.feed',chat)
  if(!f||(!f.unread?.length&&!f.unseenReply&&!f.openedMark)||f.hasNewer||s.stopping||s.settingsOpen||s.screen||s.offline||document.hidden||$('#modal')||
     !host?.clientHeight||host.scrollHeight-host.scrollTop-host.clientHeight>42||!same(opened(),board&&activeRef(board)))return
  const alerts=f.unread?.slice()||[],reply=f.unseenReply,mark=f.openedMark
  const key=JSON.stringify([here(),f.id,alerts,reply,mark])
  if(pendingSeen===key)return
  pendingSeen=key
  api.seen({id:f.id,alerts,reply,mark}).then(()=>{
    if(s.f!==f)return
    const read=new Set(alerts)
    f.unread=(f.unread||[]).filter(id=>!read.has(id))
    if(reply||mark){
      delete f.openedMark
      delete f.unseenReply
      doAction('refresh',{keepRevision:true})
    }
    s.alerts=s.alerts.filter(a=>!read.has(a.id))
    doAction('header')
  }).catch(fail).finally(()=>{if(pendingSeen===key)pendingSeen=''})
}
// Changer d'onglet ne déplace ni les lecteurs ni les autres fils de la grille.
let geometry=''
const shape=node=>node.tabs?'t':node.axis+node.ratio+'('+shape(node.first)+shape(node.second)+')'
function updateGrid(html){
  const template=document.createElement('template')
  template.innerHTML=html
  const grid=template.content
  const strip=$('.tileStrip',root),nextStrip=$('.tileStrip',grid)
  if(strip.innerHTML!==nextStrip.innerHTML)strip.replaceWith(nextStrip)
  for(const cell of all('.tile',grid)){
    const host=$('[data-cell="'+cell.dataset.cell+'"]',root)
    if(host.className!==cell.className)host.className=cell.className
    const head=$('.tileHead',host),nextHead=$('.tileHead',cell)
    if(head.innerHTML!==nextHead.innerHTML)head.replaceWith(nextHead)
    const reader=$('.tileRead',host),next=$('.tileRead',cell)
    if(reader&&reader.dataset.ref!==next?.dataset.ref){
      $('.paneDraft',host)?.remove()
      reader.remove()
    }
    if(next&&!reader?.isConnected)host.append(next)
    const doc=$('.tileDocument',host),wanted=$('.tileDocument',cell)
    if(doc&&!wanted)doc.remove()
    if(wanted&&!doc)host.append(wanted)
  }
}
function paint(){
  const split=many(board),signature=split?serializeBoard(board)+'/'+zoom:'simple'
  const previous=previousPane
  previousPane=null
  if(signature===painted)return
  if(!previous)rememberTiles()
  const msg=$('#msg')
  const focused=msg&&document.activeElement===msg
  const feed=$('.feed',chat)
  const scroll=previous?0:feed.scrollTop
  const start=msg?.selectionStart,end=msg?.selectionEnd
  const list=split?leaves(board):[]
  root.classList.toggle('hasTiles',split)
  root.classList.toggle('tileZoomed',split&&zoom)
  const html=split?'<nav class="tileStrip" aria-label="Zones ouvertes">'+list.map((leaf,i)=>tabs(leaf,i,true)).join('')+'</nav>'+
    '<div class="tileBody">'+tree(board.root,list)+'</div>':''
  // La saisie riche et le lecteur appartiennent toujours au même élément.
  const layout=split?shape(board.root):''
  const reuse=split&&geometry===layout
  geometry=layout
  const old=reuse?[]:Array.from(root.children)
  if(reuse)updateGrid(html)
  else root.insertAdjacentHTML('beforeend',html)
  // Quand la conversation est masquée par un onglet, elle est rangée
  // après la grille. Au retour, retrouver la grille elle-même.
  const next=split?(reuse?$(':scope > .tileBody',root):root.lastElementChild):null
  const writer=list.findIndex(leaf=>same(selection(leaf),opened()))
  const host=split&&writer>=0?$('[data-cell="'+writer+'"]',next):root
  chat.classList.toggle('dockedAway',split&&writer<0)
  if(chat.parentElement!==host){
    if(host.moveBefore&&chat.isConnected)host.moveBefore(chat,null)
    else host.append(chat)
  }
  if(next)attachDocuments(next,board)
  for(const previous of old)if(previous!==chat)previous.remove()
  if(!next)attachDocuments(root,null)
  if(focused&&msg.isConnected&&(!split||writer===board.focus)){msg.focus({preventScroll:true});msg.setSelectionRange(start,end)}
  if(!previous)feed.scrollTop=scroll
  if(!reuse)for(const handle of all('.tileGrip',root))resizer(handle)
  mountTiles(root,board,previous)
  painted=signature
}
export function syncPanes(requested,restoring=false,priorId){
  const item=opened()
  const layout=requested||board||(restoring?restore():null)
  const next=item?openThread(layout,item,priorId&&{post:here(),id:priorId},!!requested||restoring):null
  if(!many(next))zoom=false
  board=next
  try{remember(next)}catch(e){fail(e)}
  paint()
}
function resizer(grip){
  const parent=grip.parentElement,horizontal=parent.classList.contains('splitx')
  const path=grip.dataset.path
  const set=n=>{
    if(!grip.isConnected||!Number.isFinite(n))return
    const updated=resize(board,path,n)
    const value=[...path].reduce((v,i)=>v[i==='0'?'first':'second'],updated.root).ratio
    parent.style.setProperty('--cut',value+'%')
    grip.setAttribute('aria-valuenow',value)
    board=updated
    geometry=shape(board.root)
    painted=serializeBoard(updated)+'/'+zoom
  }
  const store=()=>{try{remember(board)}catch(e){fail(e)}}
  grip.ondblclick=()=>{set(50);store()}
  grip.onkeydown=e=>{
    const keys=horizontal?['ArrowLeft','ArrowRight']:['ArrowUp','ArrowDown']
    const index=keys.indexOf(e.key)
    if(index<0)return
    e.preventDefault();e.stopPropagation()
    set(+grip.getAttribute('aria-valuenow')+(index?5:-5));store()
  }
  grip.onpointerdown=e=>{
    if(e.button)return
    e.preventDefault()
    const bounds=parent.getBoundingClientRect()
    grip.setPointerCapture(e.pointerId)
    grip.onpointermove=ev=>set(100*(horizontal?(ev.clientX-bounds.left)/bounds.width:(ev.clientY-bounds.top)/bounds.height))
    grip.onlostpointercapture=()=>{grip.onpointermove=null;store()}
  }
}
async function display(next,ready){
  const turn=beginView()
  keepEdits(next)
  const to=activeRef(next)
  closeDialog()
  if(to.kind||same(to,opened())){
    remember(next);board=next;paint()
    if(to.kind)return
    $('#msg')?.focus({preventScroll:true})
    return
  }
  if(to.post===here())return go('open',{id:to.id,layout:next,ready})
  keepEdits(null)
  if(!stations?.stations.some(p=>p.id===to.post))throw Error('Ce poste n’est plus associé. Aucun message transmis.')
  // Ne pas quitter un poste sain au profit d'une référence disparue.
  const row=await readOnStation(to.post,'thread',{id:to.id})
  if(turn!==viewEpoch)return
  if(row?.id!==to.id||row.hostStation!==to.post||row.offline)throw Error('Impossible de joindre ce fil sur son poste. Votre saisie reste ici.')
  await finishSubmissions()
  if(turn!==viewEpoch)return
  await go('save')
  if(turn!==viewEpoch||s.sending)return
  keepEdits(null)
  changeStation(to.post,to.id,[storageKey(),many(next)?serializeBoard(next):null])
}
async function split(r,zone,side){
  if(!board){if(r.post===here())return go('open',r.id);return display(single(r))}
  const next=place(board,r,zone,side)
  zoom=false
  return display(next)
}
function choose(index=board?.focus,side='right',initial){
  if(!s.f||!board)return
  const context=board
  const choices=[['right','À droite'],['bottom','En dessous'],['left','À gauche'],['top','Au-dessus'],['center','Nouvel onglet']]
  const list=leaves(board)
  const within=scopes(),post=here()
  const saved=legacyViews().map(r=>({...r,local:true}))
  let revision,storing=false
  const modal=dialog('Mosaïque','<div class="stack">'+
    '<div class="chooseSplit">'+select('position','Ouvrir',choices,side)+
    (list.length>1?select('zone','Dans la zone',list.map((leaf,i)=>[i,(i+1)+' · '+caption(selection(leaf)).label]),index):'')+'</div>'+
    '<label class="field"><span>Conversation</span><input autofocus type="search" placeholder="Chercher un agent ou un fil" autocomplete="off"></label>'+
    '<div class="tileChoices" role="group" aria-label="Conversations"></div>'+
    '<details class="layouts"'+(saved.length?' open':'')+'><summary>'+icon('PanelsTopLeft')+'Dispositions enregistrées</summary>'+
    '<div class="savedTiles"></div>'+
    (within.length?'<form class="saveBoard">'+select('scope','Classer sous',within,within[0][0])+input('label','Nom de la disposition','','maxlength="60" required placeholder="Par exemple, suivi du projet"')+submit('Enregistrer')+'</form>':'')+'</details>'+
    (many(board)?button('tileSingle','Square','Garder ce fil à l’écran','Fermer les autres zones et conserver leurs conversations.','outlined'):'')+
    '</div>','tilePicker')
  const search=$('input[type=search]',modal)
  const group=$('.tileChoices',modal)
  const position=$('[name=position]',modal),target=$('[name=zone]',modal)
  const zone=()=>target?Number(target.value):index
  const check=()=>{if(context!==board||post!==here()||!modal.isConnected)throw Error('Le bureau a changé. Rouvrez la mosaïque.')}
  const chooseRow=(r,label,detail)=>{
    const row=document.createElement('button')
    row.type='button'
    row.className='tileChoice'
    const existing=list.findIndex(l=>l.tabs.some(t=>same(t,r)))
    row.innerHTML=icon(existing>=0?'Check':'MessagesSquare')+'<span><b>'+esc(label)+'</b><small>'+esc(detail)+'</small></span>'+
      (existing>=0?'<small>Zone '+(existing+1)+'</small>':icon('Plus'))
    row.onclick=()=>{check();split(r,zone(),position.value).catch(fail)}
    group.append(row)
  }
  const sources=new Map([[here(),s]])
  let round=0
  async function draw(){
    const n=++round
    const term=fold(search.value.trim())
    const matches=new Map()
    const add=(r,label,detail)=>{
      if(matches.size>=40||matches.has(token(r))||term&&!fold(label+' '+detail).includes(term))return
      if(same(opened(),r)&&!many(board))return
      matches.set(token(r),[r,label,detail])
    }
    if(initial)add(initial,caption(initial).label,caption(initial).title)
    for(const [post,source] of sources){
      const name=stations?.stations.find(p=>p.id===post)?.label
      const projects=new Map(source.projects.map(p=>[p.id,p.name]))
      for(const a of source.agents)if(a.latest)add({post,id:a.latest},a.name,[projects.get(a.project),name].filter(Boolean).join(' · '))
    }
    const paintRows=()=>{
      if(n!==round||!modal.isConnected)return
      group.replaceChildren()
      for(const row of matches.values())chooseRow(...row)
      if(!matches.size)group.innerHTML='<p class="note">Aucun autre fil disponible. Ouvrez une conversation dans la colonne de gauche.</p>'
    }
    paintRows()
    if(s.offline)return
    const recent=await api.list({query:search.value.trim(),archived:false,offset:0}).catch(()=>null)
    if(n!==round||!modal.isConnected)return
    for(const f of recent?.rows||[])add({post:here(),id:f.id},agent(f.agent)?.name||f.title,f.title)
    paintRows()
  }
  let timer
  search.oninput=()=>{clearTimeout(timer);timer=setTimeout(()=>draw().catch(fail),120)}
  draw().catch(fail)
  for(const p of stations?.stations||[])if(p.id!==here()&&!s.offline){
    readOnStation(p.id,'tree').then(tree=>{
      if(!modal.isConnected||tree.offline||!Array.isArray(tree.agents))return
      sources.set(p.id,tree);return draw()
    }).catch(()=>{})
  }
  if(list.length===4)position.value='center'
  const savedHost=$('.savedTiles',modal)
  const renderSaved=()=>{
    savedHost.replaceChildren()
    const allowed=new Map(within)
    for(const item of saved){
      const scope=allowed.get(item.scope)
      if(!scope)continue
      const row=document.createElement('div')
      row.className='line'
      row.innerHTML='<button class="tileChoice">'+icon('PanelsTopLeft')+'<span><b>'+esc(item.label)+'</b><small>'+esc(scope)+(item.local?' · Sur cet appareil':'')+'</small></span></button>'+
        '<button class="bt ico" aria-label="Retirer '+esc(item.label)+'" data-tip="Retirer la disposition, garder les fils.">'+icon('Trash2')+'</button>'
      $('button',row).onclick=()=>{check();zoom=false;display(parseBoard(item.content)).catch(fail)}
      $('button:last-child',row).onclick=async()=>{
        if(storing)return
        storing=true
        try{
          check()
          if(item.local)keepLocal(legacyViews().filter(r=>r.scope!==item.scope||r.label!==item.label||r.content!==item.content))
          else{
            const next=await api.layouts({action:'remove',revision,...item})
            check()
            revision=next.revision
          }
          saved.splice(saved.indexOf(item),1);renderSaved()
        }catch(e){fail(e)}finally{storing=false}
      }
      savedHost.append(row)
    }
  }
  renderSaved()
  const form=$('form',modal)
  const loaded=api.layouts().then(data=>{
    if(!modal.isConnected||context!==board||here()!==post)return
    revision=data.revision
    saved.unshift(...data.rows.filter(r=>parseBoard(r.content)))
    renderSaved()
    if(saved.some(r=>within.some(([id])=>id===r.scope)))$('.layouts',modal).open=true
  }).catch(()=>{
    if(modal.isConnected)savedHost.insertAdjacentHTML('beforeend','<small>Dispositions du poste indisponibles. Vérifiez sa connexion.</small>')
  })
  if(form)form.onsubmit=async e=>{
    e.preventDefault()
    if(storing)return
    storing=true
    try{
      await loaded
      check()
      if(revision===undefined)throw Error('Vérifiez la liaison avec le poste avant d’enregistrer.')
      const fields=new FormData(form),scope=fields.get('scope'),label=String(fields.get('label')).trim()
      if(!label||!within.some(([id])=>id===scope))throw Error('Choisissez le projet et donnez un nom à cette disposition.')
      if(saved.some(r=>!r.local&&r.scope===scope&&fold(r.label)===fold(label)))throw Error('Ce nom existe déjà. Choisissez un autre nom.')
      await api.layouts({action:'add',revision,scope,label,content:serializeBoard(board)})
      if(modal.isConnected){closeDialog();toast('Disposition enregistrée sur le poste du projet.')}
    }catch(error){fail(error)}finally{storing=false}
  }
}
function setDrop(e){
  const host=e.target.closest('.tile')||(!many(board)?root:null)
  if(!host||!drag||drag.base!==board)return
  const bounds=host.getBoundingClientRect()
  const x=(e.clientX-bounds.left)/bounds.width,y=(e.clientY-bounds.top)/bounds.height
  const [side,distance]=Object.entries({left:x,right:1-x,top:y,bottom:1-y}).sort((a,b)=>a[1]-b[1])[0]
  const position=distance<.28?side:'center'
  e.preventDefault()
  e.stopPropagation()
  e.dataTransfer.dropEffect='move'
  if(drag.host!==host){clearDrop();drag.host=host}
  drag.position=position
  host.dataset.dropZone=position
  return {index:Number(host.dataset.cell||0),position}
}
function clearDrop(){if(drag?.host)delete drag.host.dataset.dropZone}
function dragging(){
  document.addEventListener('dragstart',e=>{
    drag=null
    if(!board||s.screen||s.settingsOpen||$('#modal')||e.defaultPrevented)return
    const documentSource=e.target.closest(docSelector)
    const source=documentSource||e.target.closest('[data-last],[data-act=tileFocus],[data-child-tile]')
    if(!source||source.closest('.multiSelected'))return
    const {last,origin,childTile,id}=source.dataset
    const [i,t]=pathParts(id||'')
    let r
    try{r=documentSource?documentRef(source):last?{post:origin||here(),id:last}:leaves(board)[i]?.tabs[t]}
    catch(error){e.preventDefault();return fail(error)}
    if(!childTile&&!r)return
    drag={r,childTile,base:board}
    e.dataTransfer.effectAllowed='copyMove'
    e.dataTransfer.setData('application/x-bridget-tile','1')
  })
  document.addEventListener('dragend',()=>{clearDrop();drag=null})
  root.addEventListener('dragover',e=>setDrop(e),true)
  root.addEventListener('dragleave',e=>{if(!root.contains(e.relatedTarget))clearDrop()})
  root.addEventListener('drop',e=>{
    const target=setDrop(e)
    const source=drag
    clearDrop();drag=null
    if(!target||!source)return
    if(source.childTile)doAction('tileChild',{key:source.childTile,...target})
    else split(source.r,target.index,target.position).catch(fail)
  },true)
}
export function startMosaic(){
  chat=$('.chat')
  root=document.createElement('div')
  root.className='mosaic'
  chat.before(root)
  root.append(chat)
  // Seul le franchissement d'un seuil change la disposition. Une requête
  // de taille sur toute la mosaïque recalculait les deux historiques.
  new ResizeObserver(([{contentRect:{width,height}}])=>{
    root.classList.toggle('tileCompact',width<=625||height<=400)
    root.classList.toggle('tileMedium',width>=626&&width<=995)
  }).observe(root)
  startTiles()
  // Anticiper seulement le bouton sur lequel le pointeur s'arrête.
  let timer
  document.addEventListener('pointerover',event=>{
    clearTimeout(timer)
    const el=event.target.closest('[data-act=agent],[data-act=tileFocus]')
    if(!el||event.pointerType!=='mouse')return
    timer=setTimeout(()=>{
      if(!el.isConnected||!el.matches(':hover'))return
      if(el.dataset.act==='agent')return anticipate(agent(el.dataset.id)?.latest)
      const [index,tab]=pathParts(el.dataset.id)
      const ref=board&&leaves(board)[index]?.tabs[tab]
      if(ref&&!ref.kind&&ref.post===here())anticipate(ref.id)
    },65)
  })
  startPaneDraft(root,(index,ready)=>display(activate(board,index),ready))
  startDocuments(root,()=>board,slot=>display(activate(board,slot.index,slot.tab)),split)
  dragging()
  register({
    mosaic:()=>choose(),
    tileChoose:id=>choose(Number(id),'center'),
    tileRetry:checkTile,
    placeAside:id=>split({post:here(),id},board?.focus||0,'right'),
    tileSingle:()=>display(single(opened())),
    tileFocus:id=>display(activate(board,...pathParts(id))),
    tileClose:id=>display(remove(board,...pathParts(id))),
    async tileZoom(id){
      const before=zoom
      const next=activate(board,Number(id))
      zoom=!zoom
      try{await display(next)}catch(e){zoom=before;throw e}
    },
    async tileChild(q){
      const snapshot=board
      const {key,index,position}=typeof q==='string'?{key:q,index:board?.focus||0,position:'right'}:q
      if(board&&leaves(board).length>=4&&position!=='center')throw Error('Ajoutez un onglet au centre de la zone.')
      const r=await go('childThread',key)
      if(snapshot!==board)return
      if(!r)throw Error('Aucun fil direct disponible. Consultez les détails de la mission.')
      await split({post:here(),id:r},index,position)
    }
  })
  const markFocused=host=>{
    const index=Number(host.dataset.cell)
    const leaf=leaves(board)[index]
    if(!leaf)return
    // Mettre le focus à jour sur place, sans reconstruire le champ en cours de frappe.
    board=activate(board,index)
    $('.tile.focused',root)?.classList.remove('focused')
    host.classList.add('focused')
    for(const t of all('[data-act=tileFocus]',root)){
      const [i,tab]=pathParts(t.dataset.id)
      t.setAttribute('aria-pressed',String(i===index&&tab===leaf.index))
    }
    try{remember(board)}catch(error){fail(error)}
    painted=serializeBoard(board)+'/'+zoom
    markVisible()
  }
  const focusTile=e=>{
    if(!board||!many(board))return
    if(e.type==='keydown'){
      const host=e.target.closest('.tileRead')
      if(!host||e.target.closest('button,[data-act]')||!['Enter',' '].includes(e.key))return
      e.preventDefault()
      const index=Number(host.closest('.tile').dataset.cell)
      doAction('tileFocus',tabId(index,leaves(board)[index].index))
      return
    }
    const tile=e.target.closest('.tile')
    if(!tile||e.target.closest('.paneDraft'))return
    if(tile.classList.contains('focused')&&!e.target.closest('.tileRead'))return
    const index=Number(tile.dataset.cell)
    const leaf=leaves(board)[index]
    if(!leaf)return
    if(e.target.closest('.tileHead')){
      if(!e.target.closest('button,[data-act]'))doAction('tileFocus',tabId(index,leaf.index))
      return
    }
    const sel=window.getSelection()
    if(sel&&!sel.isCollapsed&&tile.contains(sel.anchorNode))return
    if(e.target.closest('.tileRead')||e.target===tile){
      if(e.target.closest('button,[data-act]'))return
      if(e.target.closest('summary'))e.preventDefault()
      doAction('tileFocus',tabId(index,leaf.index))
      return
    }
    if(e.target.closest('.chat,.codeReader')){
      if(!same(selection(leaf),opened())&&!e.target.closest('.codeReader'))return
      markFocused(tile)
    }
  }
  root.addEventListener('focusin',event=>{
    const host=event.target.closest('.tile:not(.focused)')
    if(!host||!board||!event.target.closest('.chat,.codeReader'))return
    const index=Number(host.dataset.cell)
    if(!same(selection(leaves(board)[index]),opened())&&!event.target.closest('.codeReader'))return
    markFocused(host)
  })
  window.addEventListener('blur',()=>{
    if(!board||!many(board))return
    const frame=document.activeElement
    const host=frame?.tagName==='IFRAME'&&frame.closest('.tile:not(.focused)')
    if(host&&frame.closest('.codeReader'))markFocused(host)
  })
  root.addEventListener('click',focusTile)
  root.addEventListener('keydown',focusTile)
  document.addEventListener('keydown',e=>{
    if(e.defaultPrevented||e.isComposing||s.settingsOpen||s.screen||$('#modal')||$('#popup')||!many(board))return
    const list=leaves(board)
    const direction={ArrowUp:'up',ArrowDown:'down',ArrowLeft:'left',ArrowRight:'right'}[e.key]
    const key=(e.metaKey||e.ctrlKey)&&!e.altKey&&!e.shiftKey&&/^[1-4]$/.test(e.key)
    if(!key&&!(direction&&e.altKey&&!e.ctrlKey&&!e.metaKey&&!e.shiftKey))return
    // Option + flèche garde son rôle d'édition dans les champs non vides.
    if(!key&&e.target.closest('input,textarea,[contenteditable=true]')&&(e.target.value||e.target.textContent))return
    const index=key?Number(e.key)-1:neighbour(board,direction)
    if(!list[index])return
    e.preventDefault()
    doAction('tileFocus',tabId(index,list[index].index))
  })
  $('.feed',chat).addEventListener('scroll',markVisible,{passive:true})
  window.addEventListener('focus',markVisible)
  document.addEventListener('visibilitychange',markVisible)
  followEndOnResize($('.feed',chat))
  new ResizeObserver(markVisible).observe($('.feed',chat))
}
export function currentBoardSnapshot(){
  return board&&many(board)?serializeBoard(board):''
}
export async function applyBoardSnapshot(raw){
  if(!raw)return false
  const parsed=parseBoard(raw)
  if(!parsed)return false
  zoom=false
  await display(parsed)
  return true
}
export { tileEvent }
