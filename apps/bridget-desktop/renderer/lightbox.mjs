// Visionneuse : l'image, son nom, une croix. Les flèches parcourent toutes les
// images montrées depuis la question, même celles d'un travail replié.
import { $,state as s,api,esc,icon,hideHint,dismiss,webVisibility } from './ui.mjs'

import {pdfView} from './pdf-view.mjs'

let view=null
export function closeLightbox(){
  if(!view)return
  const {host,origin}=view
  view.closePdf?.()
  view=null
  host.close()
  host.remove()
  webVisibility()
  if(origin?.isConnected)origin.focus({preventScroll:true})
}
async function paint(load){
  const current=view,item=current.items[current.index],ticket=++current.ticket
  const count=current.items.length
  $('.lbName',current.host).textContent=item.name+(count>1?'  ('+(current.index+1)+'/'+count+')':'')
  for(const b of current.host.querySelectorAll('.lbNav'))b.hidden=count<2
  const src=await load(item.id).catch(()=>null)
  if(view!==current||current.ticket!==ticket)return
  const stage=$('.lbStage',current.host)
  stage.classList.remove('zoomed')
  stage.innerHTML=src?'<img src="'+esc(src)+'" alt="'+esc(item.name)+'" draggable="false">':'<p role="alert">Cette image n’est plus disponible.</p>'
  const compare=$('.lbPair',current.host)
  compare.hidden=!item.before
  compare.onclick=async()=>{
    const chosen=current.items[current.index]
    if(!chosen.before)return
    const {compareImages}=await import('./step-reader.mjs')
    if(view===current&&current.ticket===ticket)compareImages(stage,chosen,src,load,()=>view===current&&current.ticket===ticket,()=>paint(load))
  }
}
export async function openLightbox({file,name='Image',load,pdf=false,thread=s.f?.id}){
  closeLightbox()
  dismiss()
  hideHint()
  const host=document.createElement('dialog')
  host.className='lightbox'
  host.setAttribute('aria-label',pdf?'Aperçu du PDF':'Image originale')
  host.innerHTML='<div class="lbBar"><span class="lbName" aria-live="polite"></span><button type="button" class="bt small lbPair" hidden>Comparer</button><button type="button" class="bt ico lbClose" aria-label="Fermer">'+icon('X',18)+'</button></div>'+
    '<button type="button" class="bt ico lbNav prev" aria-label="Image précédente" hidden>'+icon('ChevronLeft',22)+'</button><div class="lbStage"></div>'+
    '<button type="button" class="bt ico lbNav next" aria-label="Image suivante" hidden>'+icon('ChevronRight',22)+'</button>'
  const mine=view={host,origin:document.activeElement,items:[{id:file,name}],index:0,ticket:0}
  $('#desktop').append(host)
  host.showModal()
  webVisibility()
  const move=step=>{if(mine.items.length<2)return;mine.index=(mine.index+step+mine.items.length)%mine.items.length;paint(load)}
  $('.prev',host).onclick=()=>move(-1)
  $('.next',host).onclick=()=>move(1)
  $('.lbClose',host).onclick=closeLightbox
  host.addEventListener('cancel',e=>{e.preventDefault();closeLightbox()})
  if(pdf){
    const stage=$('.lbStage',host)
    stage.classList.add('lbPdf')
    $('.lbName',host).textContent=name
    $('.lbClose',host).focus({preventScroll:true})
    stage.innerHTML='<p role="status">Ouverture…</p>'
    stage.onclick=e=>{if(e.target===stage)closeLightbox()}
    try{
      const bytes=await load(file)
      if(view!==mine)return
      const reader=document.createElement('div')
      reader.className='lbReader'
      stage.replaceChildren(reader)
      mine.closePdf=pdfView(reader,{bytes})
    }catch(error){
      if(view===mine)stage.querySelector('p').textContent=error.message||'Ce PDF n’est plus disponible.'
    }
    return
  }
  host.addEventListener('keydown',e=>{
    if(e.target.type==='range')return
    if(e.key==='ArrowLeft'||e.key==='ArrowRight'){e.preventDefault();e.stopPropagation();move(e.key==='ArrowLeft'?-1:1)}
  })
  // Un clic sur l'image montre sa taille réelle, un clic à côté ferme.
  $('.lbStage',host).onclick=e=>{
    if(e.target.tagName==='IMG')e.currentTarget.classList.toggle('zoomed')
    else closeLightbox()
  }
  let from=null
  host.addEventListener('touchstart',e=>{from=e.touches.length===1&&!$('.zoomed',host)?e.touches[0]:null},{passive:true})
  host.addEventListener('touchend',e=>{
    const to=e.changedTouches[0]
    if(from&&Math.abs(to.clientX-from.clientX)>48&&Math.abs(to.clientY-from.clientY)<60)move(to.clientX<from.clientX?1:-1)
    from=null
  })
  $('.lbClose',host).focus({preventScroll:true})
  await paint(load)
  const all=thread?await api.shownImages({id:thread,file}).catch(()=>[]):[]
  const at=all.findIndex(i=>i.id===file)
  if(view!==mine||at<0||all.length<2)return
  // Les flèches ont pu servir pendant la lecture de la liste : garder l'image affichée.
  mine.items=all
  mine.index=at
  $('.lbPair',host).hidden=!all[at].before
  if(all[at].before)mine.items[at].before=all[at].before
  for(const b of host.querySelectorAll('.lbNav'))b.hidden=false
  $('.lbName',host).textContent=name+'  ('+(at+1)+'/'+all.length+')'
}
