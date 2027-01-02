import {startLinks} from './link-menu.mjs'
import { all,state as s,register,go,toast,fail,agent } from './ui.mjs'
import { stations,documentAction } from './client.mjs'
import { here,opened,checkTile,destination,caption } from './tiles.mjs'
import { same,token,leaves,selection,lookup } from './board.mjs'
import { citedDocument,safeRelative,visualPath,reportTarget,isVisual,formatted } from './code-text.mjs'
import { createBrowser } from './browser-tile.mjs'
import { createDiscussion,discussionTileRef } from './agent-discussions.mjs'
import { createReader } from './code-reader.mjs'
import { createPreview,watchFiles } from './code-preview.mjs'

const usageRef={post:'',id:'usage',kind:'usage'}
const items=new Map()
const allRefs=b=>b?leaves(b).flatMap(cell=>cell.tabs):[]
const isBusy=entry=>entry.saving||entry.dirty
const unsafe='Enregistrez le fichier ou annulez les modifications avant de fermer sa zone.'
export function keepEdits(next){
  for(const entry of items.values())if(isBusy(entry)&&(!next||!lookup(next,entry.ref)))throw Error(unsafe)
}
function updated(){
  if(Array.from(items.values()).some(isBusy))document.body.dataset.codeBusy='true'
  else delete document.body.dataset.codeBusy
  for(const cap of all('[data-caption]'))cap.classList.toggle('hasEdit',!!items.get(cap.dataset.caption)?.dirty)
}
export function attachDocuments(root,b){
  const keep=new Set(allRefs(b).filter(r=>r.kind).map(token))
  for(const [key,entry] of items)if(!keep.has(key)){
    entry.close?.()
    entry.node.remove()
    items.delete(key)
  }
  const mounted=new Set()
  for(const host of all('[data-document]',root)){
    const ref=selection(leaves(b)[Number(host.dataset.document)])
    const key=token(ref)
    if(!items.has(key)){
      const node=document.createElement('section')
      node.className='codeReader'
      node.setAttribute('aria-label',caption(ref).label)
      node.textContent='Ouverture…'
      const station=stations?.stations.find(p=>p.id===ref.post)?.label||ref.post||'Poste local'
      const entry={ref,station,node}
      items.set(key,entry)
      if(['file','diff'].includes(ref.kind))createReader(entry,updated)
      else if(ref.kind==='browser')createBrowser(entry)
      else if(ref.kind==='usage'){
        node.className='usagePane'
        go('mountUsage',entry).then(()=>{
          if(node.isConnected&&items.get(key)===entry)entry.resume()
        }).catch(fail)
      }
      else if(ref.kind==='discussion')createDiscussion(entry)
      else createPreview(entry)
    }
    const entry=items.get(key)
    mounted.add(entry)
    if(entry.node.parentElement===host)continue
    host.replaceChildren()
    if(host.moveBefore&&entry.node.isConnected)host.moveBefore(entry.node,null)
    else{
      if(entry.node.isConnected)entry.suspend?.()
      host.append(entry.node)
    }
    entry.resume?.()
  }
  for(const entry of items.values())if(!mounted.has(entry))entry.suspend?.()
  updated()
}
export function documentRef(el){
  const action=el.dataset.act
  if(action==='destination'&&el.dataset.id==='usage')return usageRef
  if(['seeDiscussion','openPinnedDiscussion','activeDiscussion'].includes(action)){
    const dref=discussionTileRef(el,here())
    if(!dref)throw Error('Ce fil entre agents n’est plus disponible.')
    return dref
  }
  if(!s.f||!s.p)throw Error('Ouvrez une conversation pour placer ce document à côté.')
  const base={post:here(),id:s.p.id,thread:s.f.id}
  if(el.dataset.heldImage){
    const row=s.f.waiting?.find(r=>r.id===el.closest('[data-held]')?.dataset.held)
    const file=row?.files.find(f=>f.id===el.dataset.heldImage)
    if(!file||file.missing||!file.mime?.startsWith('image/'))throw Error('Cette image n’est plus en attente.')
    return {...base,kind:'heldImage',file:file.id,name:file.name}
  }
  if(action==='showBrowser'||action==='link')return {...opened(),kind:'browser'}
  if(action==='showDiff')return {...base,kind:'diff'}
  if(action==='showRender'){
    const message=Number(el.closest('[data-message]')?.dataset.message)
    const event=Number(el.closest('[data-result]')?.dataset.result)
    const kind=el.dataset.render
    if(!message)throw Error('Ouvrez ce rendu depuis le message d’origine.')
    const block=all('[data-render]:not([data-publication])',el.closest('[data-message]')).indexOf(el)
    return {...opened(),message,kind,...(event?{event}:{block})}
  }
  if(action==='file'||action==='showFile'){
    if(!safeRelative(el.dataset.id))throw Error('Ce chemin n’est pas accessible dans le projet.')
    return visualPath(el.dataset.id,s.p.root)?{post:base.post,id:base.id,kind:'visual',path:el.dataset.id}:{...base,kind:'file',path:el.dataset.id,line:1}
  }
  const report=docEntry(el)?.ref
  if(report?.kind==='report'){
    const relative=!report.path.startsWith('/')
    const path=reportTarget(relative?'/'+report.path:report.path,el.dataset.id)
    if(!path)throw Error('Ce lien ne désigne pas un fichier du bilan.')
    if(relative){
      if(/^(?:file:|\/)/i.test(el.dataset.id))throw Error('Ouvrez ce lien absolu depuis le message d’origine.')
      const local=path.slice(1)
      return {...report,kind:isVisual(local)?'visual':formatted(local)?'report':'file',path:local,line:1}
    }
    return {...report,kind:isVisual(path)?'visual':'report',parent:report.path,path}
  }
  const doc=citedDocument(el.dataset.id,s.p,s.projects,s.f.id)
  if(!doc)throw Error('Chemin non reconnu. Vérifiez le lien dans le message.')
  return {post:base.post,...doc,...(doc.kind==='visual'?{thread:base.thread}:{})}
}
export const docSelector='[data-act=destination][data-id=usage][draggable=true],[data-act=showBrowser],[data-act=sourcePath],[data-act=showFile],[data-act=showRender],[data-act=showDiff],[data-act=file][draggable=true],[data-act=seeDiscussion][draggable=true],[data-act=openPinnedDiscussion][draggable=true]'
function docEntry(el){return [...items.values()].find(d=>d.node.contains(el))}
export function startDocuments(root,layout,display,open){
  watchFiles(root,documentRef)
  const show=async(_,el,reload=false)=>{
    const ref=documentRef(el),b=layout()
    if(!b)return
    if(s.panel&&['file','showFile','showDiff'].includes(el.dataset.act))await go('closePanel')
    if(layout()!==b)return
    const slot=lookup(b,ref)
    const cells=leaves(b)
    const preview=r=>['visual','textCopy','report','html'].includes(r.kind)||r.kind==='file'&&!r.thread
    const reuse=(preview(ref)||ref.event)?cells.findIndex(cell=>preview(selection(cell))):-1
    await open(ref,slot?.index??(reuse>=0?reuse:b.focus),slot||reuse>=0||cells.length>=4?'center':'right')
    if(reload===true&&slot)await items.get(token(ref))?.reload?.()
    if(ref.event&&el.dataset.publication||ref.kind==='visual'&&ref.thread&&s.p.linkedFiles&&/\.html?$/i.test(ref.path))
      items.get(token(ref))?.activate?.()
    if(el.dataset.act==='link')return items.get(token(ref))?.visit(el.dataset.id)
    if(ref.kind==='browser'&&el.dataset.id)items.get(token(ref))?.suggest?.(el.dataset.id)
    if(ref.line)items.get(token(ref))?.reveal?.(ref.line)
  }
  const cite=async(text,r)=>{
    if(!r||r.kind||!text||s.offline)throw Error('Déposez la sélection sur une conversation en ligne.')
    if(same(r,opened())){
      const f=s.f
      if(!f||f.archived||f.custody!=='active'||s.sending)throw Error('Le brouillon de ce fil n’est pas disponible.')
      const to=lookup(layout(),r)
      if(!to)throw Error('Le fil de destination a été fermé.')
      await display(to)
      if(s.f!==f||!same(r,opened()))throw Error('Le fil a changé. Vérifiez le destinataire.')
      await go('insert',text)
      toast('Sélection ajoutée au brouillon de '+(agent(f.target)?.name||f.title)+'.')
    }else{
      const data=destination(r)
      if(!data)throw Error('Ouvrez d’abord la conversation de destination dans sa zone.')
      const label=caption(r).label
      const result=await documentAction(r.post,'appendExcerpt',{...data,text})
      if(result?.id!==data.id||result.target!==data.target||result.version!==data.version+1)
        throw Error('Ajout non confirmé. Relisez le brouillon de destination.')
      checkTile(token(r))
      toast('Sélection ajoutée au brouillon de '+label+'.')
    }
  }
  const click=startLinks(documentRef,show)
  register({
    async openUsageTab(){
      const b=layout()
      if(!b)return false
      const slot=lookup(b,usageRef)
      if(slot)await display(slot)
      else await open(usageRef,b.focus,'center')
      return true
    },
    openLinkedFile:click,
    link:(url,el)=>el?click(url,el):go('webPanel',url),
    showBrowser:(id,el)=>el.dataset.url?click(id,el):show(id,el),sourcePath:click,showFile:click,showDiff:show,showRender:show,
    seeDiscussion:show,openPinnedDiscussion:show,activeDiscussion:show,
    codeAction:(id,el)=>docEntry(el)?.action?.(id),
    citeHere:text=>cite(text,opened())
  })
  let drag
  const clear=()=>{drag?.host?.classList.remove('quoteHere');drag=null}
  root.addEventListener('dragstart',e=>{
    clear()
    if(!e.target.closest('[data-excerpt]'))return
    try{
      const text=docEntry(e.target)?.quote?.(e.target)
      if(!text)return e.preventDefault()
      drag={text,b:layout()}
      e.dataTransfer.effectAllowed='copy'
      e.dataTransfer.setData('application/x-bridget-excerpt','1')
    }catch(error){e.preventDefault();fail(error)}
  })
  document.addEventListener('dragend',clear)
  const over=e=>{
    if(!drag)return
    e.preventDefault();e.stopImmediatePropagation()
    const cell=e.target.closest('.tile')
    const r=cell&&layout()===drag.b?selection(leaves(drag.b)[Number(cell.dataset.cell)]):null
    const accept=r&&!r.kind&&(same(r,opened())||destination(r))
    drag.host?.classList.remove('quoteHere')
    e.dataTransfer.dropEffect=accept?'copy':'none'
    if(accept){
      drag.host=cell
      cell.classList.add('quoteHere')
      return r
    }
  }
  root.addEventListener('dragover',over,true)
  root.addEventListener('drop',e=>{
    const ref=over(e)
    if(ref)cite(drag.text,ref).catch(fail)
    clear()
  },true)
  window.addEventListener('beforeunload',event=>{
    if(document.body.dataset.codeBusy){event.preventDefault();event.returnValue=true}
  })
}
