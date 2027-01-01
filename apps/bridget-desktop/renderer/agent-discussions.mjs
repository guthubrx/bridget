import {api,state as s,esc,stamp,icon,waiting,register,fail,toast} from './ui.mjs'
import {viewEpoch} from './client.mjs'
import {prose} from './prose.mjs'

let list
let navRefresh=()=>{}
const pinnedRows=()=>Array.isArray(s.prefs?.pinnedDiscussions)?s.prefs.pinnedDiscussions:[]
const isPinned=channel=>pinnedRows().some(r=>r.channel===channel)

function selection(){
  const job=s.f?.jobs?.findLast(j=>j.kind==='mission')
  if(job?.child&&s.f.id&&!s.f.archived&&!s.offline)return {thread:s.f.id,key:job.key,project:s.f.project||''}
}
function valid(page){
  const current=selection()
  return page===list&&viewEpoch===page.epoch&&current?.thread===page.query.thread&&current?.key===page.query.key
}

async function togglePin(item){
  const current=pinnedRows()
  const exists=current.some(r=>r.channel===item.channel)
  const next=exists
    ?current.filter(r=>r.channel!==item.channel)
    :[{channel:item.channel,thread:item.thread,title:item.title||'Fil de groupe',project:item.project||s.p?.id||''},...current].slice(0,32)
  const saved=await api.settings({...s.prefs,pinnedDiscussions:next})
  s.prefs=saved
  navRefresh()
  toast(exists?'Fil de groupe retiré de la barre de gauche.':'Fil de groupe épinglé dans la barre de gauche.')
  return !exists
}

export function pinnedDiscussionsList(){
  const rows=pinnedRows()
  if(!rows.length||s.offline)return ''
  const items=rows.map(r=>'<div class="channelRow">'+
    '<button type="button" class="channelItem" data-act="openPinnedDiscussion" data-channel="'+esc(r.channel)+
      '" data-thread="'+esc(r.thread)+'" data-title="'+esc(r.title)+'" draggable="true" data-tip="Ouvrir ce fil de groupe ou le glisser dans la mosaïque.">'+
      '<span title="'+esc(r.title)+'">'+icon('MessagesSquare',13)+' '+esc(r.title)+'</span>'+
      '<small>'+icon('Pin',11)+'</small></button>'+
    '<button type="button" class="bt ico miniClose" data-act="unpinDiscussion" data-id="'+esc(r.channel)+'" aria-label="Retirer l’épingle" data-tip="Retirer ce fil de la barre de gauche.">'+icon('X',12)+'</button>'+
    '</div>').join('')
  return '<div class="pinnedDiscussions"><div class="gRow"><span class="fold staticFold">'+
    icon('Pin',13)+'<span class="nm">Fils de groupe épinglés</span></span><span class="folderCount">'+rows.length+'</span></div>'+
    '<div class="treeBranch">'+items+'</div></div>'
}

export function discussionList(){
  const query=selection()
  if(!query)return ''
  if(list&&!valid(list))list=undefined
  const head='<div class="gRow"><button class="fold" data-act="toggleDiscussions" aria-expanded="'+!!list+'">'+
    '<i class="arrow"></i>'+icon('MessagesSquare',14)+'<span class="nm">Fils entre agents</span></button></div>'
  if(!list)return head
  const items=list.rows.map((r,i)=>{
    const pinned=isPinned(r.channel)
    return '<div class="channelRow">'+
      '<button type="button" class="channelItem" data-act="seeDiscussion" data-id="'+i+'" data-channel="'+esc(r.channel)+
        '" data-thread="'+esc(query.thread)+'" data-title="'+esc(r.title)+'" draggable="true" data-tip="Ouvrir dans une tuile ou glisser à côté d’un agent.">'+
        '<span title="'+esc(r.title)+'">'+esc(r.title)+'</span><small title="'+esc(stamp(r.at))+'">'+r.count+' agents</small></button>'+
      '<button type="button" class="bt ico pinMini'+(pinned?' isPinned':'')+'" data-act="pinDiscussion" data-id="'+i+'" aria-pressed="'+pinned+'" aria-label="'+(pinned?'Retirer l’épingle':'Épingler à gauche')+'" data-tip="'+(pinned?'Retirer de la barre de gauche.':'Épingler dans la barre de gauche.')+'">'+icon('Pin',12)+'</button>'+
      '</div>'
  }).join('')
  const tail=list.busy?'Chargement…':list.error?'Lecture indisponible':items?'':'Aucun fil partagé'
  return head+'<div class="treeBranch">'+items+(tail?'<div class="channelMeta">'+tail+'</div>':'')+
    (!list.busy&&(list.error||list.next)?'<button class="bt small textlink" data-act="moreDiscussions">'+(list.error?'Réessayer':'Voir la suite')+'</button>':'')+'</div>'
}

export function discussionTileRef(el,post){
  const act=el.dataset.act
  if(act==='openPinnedDiscussion'){
    const {channel,thread,title}=el.dataset
    if(channel&&thread)return {post,id:thread,kind:'discussion',channel,title:title||'Fil de groupe'}
    return null
  }
  if(act==='seeDiscussion'){
    const idx=Number(el.dataset.id)
    const row=list&&valid(list)?list.rows[idx]:null
    if(row)return {post,id:list.query.thread,kind:'discussion',channel:row.channel,title:row.title||'Fil de groupe'}
    if(el.dataset.channel&&el.dataset.thread)
      return {post,id:el.dataset.thread,kind:'discussion',channel:el.dataset.channel,title:el.dataset.title||'Fil de groupe'}
    return null
  }
  if(act==='activeDiscussion'){
    const job=s.f?.jobs?.find(j=>j.key===el.dataset.id)
    const channel=job?.details?.collective?.channel
    const query=selection()
    if(channel&&query?.key===el.dataset.id)
      return {post,id:query.thread,kind:'discussion',channel,title:job.details.collective.name?'Fil · '+job.details.collective.name:'Fil de groupe'}
  }
  return null
}

async function more(refresh){
  const page=list
  if(!page||!valid(page)||page.busy)return
  page.busy=true
  refresh()
  try{
    const result=await api.agentDiscussions({...page.query,after:page.next})
    if(!valid(page))return
    page.rows.push(...result.rows.filter(r=>!page.rows.some(x=>x.channel===r.channel)))
    page.next=result.next
    page.error=false
  }catch{page.error=true}
  finally{page.busy=false;if(valid(page))refresh()}
}

export function createDiscussion(entry){
  const {ref,node}=entry
  node.className='codeReader discussionPane agentChannel'
  node.innerHTML=waiting('Ouverture du fil de groupe')
  let rows=[],busy=false,closed=false,currentTitle=ref.title||'Fil de groupe'
  async function load(before){
    if(busy||closed)return
    busy=true
    try{
      const data=await api.agentDiscussions({thread:ref.id,channel:ref.channel,before})
      if(closed)return
      const scroller=node.querySelector('.discussionScroll')
      const old=scroller?.scrollHeight||0,scroll=scroller?.scrollTop||0
      rows=before?[...data.entries,...rows]:data.entries
      currentTitle=data.title||currentTitle
      ref.title=currentTitle
      const pinned=isPinned(ref.channel)
      node.setAttribute('aria-label',currentTitle)
      node.innerHTML='<header class="discussionHead"><div class="discussionTitle">'+icon('MessagesSquare',16)+'<strong>'+esc(currentTitle)+'</strong></div>'+
        '<div class="discussionActions">'+
        '<button type="button" class="bt small'+(pinned?' outlined':'')+'" data-pin-tile aria-pressed="'+pinned+'">'+icon('Pin',13)+' '+(pinned?'Épinglé':'Épingler à gauche')+'</button>'+
        '<button type="button" class="bt ico" aria-label="Actualiser le fil" data-reload>'+icon('RefreshCw',15)+'</button>'+
        '</div></header>'+
        '<div class="channelMembers">'+icon('Users',14)+'<span>'+esc(data.members.join(' · '))+'</span></div>'+
        '<div class="discussionScroll">'+
        (data.earlier?'<button type="button" class="bt small textlink" data-past>Messages précédents</button>':'')+
        (rows.map(e=>'<article><header><strong>'+esc(e.author)+'</strong><time>'+esc(stamp(e.at))+
          '</time></header><div class="gk-prose" dir="auto">'+prose(e.body)+'</div></article>').join('')||'<p class="note">Aucun message dans ce fil.</p>')+
        '</div>'
      node.querySelector('[data-past]')?.addEventListener('click',()=>load(data.earlier))
      node.querySelector('[data-reload]')?.addEventListener('click',()=>load())
      node.querySelector('[data-pin-tile]')?.addEventListener('click',async()=>{
        try{
          const nowPinned=await togglePin({channel:ref.channel,thread:ref.id,title:currentTitle,project:s.p?.id||''})
          const btn=node.querySelector('[data-pin-tile]')
          if(btn&&!closed){
            btn.classList.toggle('outlined',nowPinned)
            btn.setAttribute('aria-pressed',String(nowPinned))
            btn.innerHTML=icon('Pin',13)+' '+(nowPinned?'Épinglé':'Épingler à gauche')
          }
        }catch(err){fail(err)}
      })
      const nextScroller=node.querySelector('.discussionScroll')
      if(nextScroller)nextScroller.scrollTop=before?scroll+nextScroller.scrollHeight-old:nextScroller.scrollHeight
    }catch{
      if(!closed)node.innerHTML='<div class="discussionError"><p>Ce fil est indisponible. Rouvrez-le depuis la session active du projet.</p>'+
        '<button type="button" class="bt small outlined" data-reload>Réessayer</button></div>'
      node.querySelector('[data-reload]')?.addEventListener('click',()=>load())
    }finally{busy=false}
  }
  entry.reload=()=>load()
  entry.close=()=>{closed=true}
  load()
}

export function startDiscussions(refresh){
  navRefresh=refresh
  register({
    toggleDiscussions(){
      if(list&&valid(list)){list=undefined;refresh();return}
      const query=selection()
      if(!query)return
      list={query,epoch:viewEpoch,rows:[]}
      return more(refresh)
    },
    moreDiscussions:()=>more(refresh),
    async pinDiscussion(id){
      const row=list&&valid(list)?list.rows[Number(id)]:null
      if(!row)return
      try{await togglePin({channel:row.channel,thread:list.query.thread,title:row.title,project:list.query.project})}
      catch(err){fail(err)}
    },
    async unpinDiscussion(channel){
      if(!channel)return
      try{await togglePin({channel,thread:'',title:''})}
      catch(err){fail(err)}
    }
  })
}
