import {api,state as s,esc,stamp,icon,dialog,waiting,register} from './ui.mjs'
import {viewEpoch} from './client.mjs'

let list
function selection(){
  const job=s.f?.jobs?.findLast(j=>j.kind==='mission')
  if(job?.child&&s.f.id&&!s.f.archived&&!s.offline)return {thread:s.f.id,key:job.key}
}
function valid(page){
  const current=selection()
  return page===list&&viewEpoch===page.epoch&&current?.thread===page.query.thread&&current?.key===page.query.key
}
export function discussionList(){
  const query=selection()
  if(!query)return ''
  if(list&&!valid(list))list=undefined
  const head='<div class="gRow"><button class="fold" data-act="toggleDiscussions" aria-expanded="'+!!list+'">'+
    '<i class="arrow"></i>'+icon('MessagesSquare',14)+'<span class="nm">Fils entre agents</span></button></div>'
  if(!list)return head
  const items=list.rows.map((r,i)=>'<button type="button" class="channelItem" data-act="seeDiscussion" data-id="'+i+'">'+
    '<span title="'+esc(r.title)+'">'+esc(r.title)+'</span><small title="'+esc(stamp(r.at))+'">'+r.count+' agents</small></button>').join('')
  const tail=list.busy?'Chargement…':list.error?'Lecture indisponible':items?'':'Aucun fil partagé'
  return head+'<div class="treeBranch">'+items+(tail?'<div class="channelMeta">'+tail+'</div>':'')+
    (!list.busy&&(list.error||list.next)?'<button class="bt small textlink" data-act="moreDiscussions">'+(list.error?'Réessayer':'Voir la suite')+'</button>':'')+'</div>'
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
function show(query,channel){
  const d=dialog('Fil entre agents',waiting('Ouverture du fil'),'agentChannel')
  const body=d.querySelector('.modalBody'),epoch=viewEpoch
  let rows=[],busy=false
  async function load(before){
    if(busy||!d.isConnected)return
    busy=true
    try{
      const data=await api.agentDiscussions({...query,channel,before})
      if(!d.isConnected||viewEpoch!==epoch)return
      const old=body.scrollHeight,scroll=body.scrollTop
      rows=before?[...data.entries,...rows]:data.entries
      d.querySelector('h2').textContent=data.title
      body.innerHTML='<div class="channelMembers">'+icon('MessagesSquare',15)+'<span>'+esc(data.members.join(' · '))+'</span>'+
        '<button class="bt ico" aria-label="Actualiser le fil" data-reload>'+icon('RefreshCw',15)+'</button></div>'+
        (data.earlier?'<button class="bt small textlink" data-past>Messages précédents</button>':'')+
        (rows.map(e=>'<article><header><strong>'+esc(e.author)+'</strong><time>'+esc(stamp(e.at))+
          '</time></header><div dir="auto">'+esc(e.body)+'</div></article>').join('')||'<p>Aucun message dans ce fil.</p>')
      body.querySelector('[data-past]')?.addEventListener('click',()=>load(data.earlier))
      body.querySelector('[data-reload]').onclick=()=>load()
      body.scrollTop=before?scroll+body.scrollHeight-old:body.scrollHeight
    }catch{
      if(d.isConnected)body.textContent='Ce fil est indisponible. Rouvrez-le depuis la session active du projet.'
    }finally{busy=false}
  }
  load()
}
export function startDiscussions(refresh){
  register({
    toggleDiscussions(){
      if(list&&valid(list)){list=undefined;refresh();return}
      const query=selection()
      if(!query)return
      list={query,epoch:viewEpoch,rows:[]}
      return more(refresh)
    },
    moreDiscussions:()=>more(refresh),
    seeDiscussion(id){
      if(list&&valid(list)&&list.rows[id])show(list.query,list.rows[id].channel)
    },
    activeDiscussion(id){
      const job=s.f?.jobs?.find(j=>j.key===id)
      const channel=job?.details?.collective?.channel
      const query=selection()
      if(channel&&query?.key===id)show(query,channel)
    }
  })
}
