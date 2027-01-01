import { $,state as s,api,storage,menuAction,popup,register,toast,go,fail,hideHint } from './ui.mjs'
import {browser,remote,current} from './client.mjs'
import {families,linkType,preferred,rememberLink,documentLimit} from './link-choice.mjs'
import {fileFor,chooseCopy,hasCopy,assetFetcherFor} from './linked-file.mjs'
import {formatted,isOffice} from './code-text.mjs'
import {externalReport} from './report-view.mjs'

const selector='[data-act=sourcePath],[data-act=link],[data-act=showBrowser][data-url],[data-act=file][draggable=true],[data-act=showFile]'
// Réserver l'onglet pendant le clic. Aucun chemin privé dans l'URL.
// En cas de refus du poste, rendre la main au fil avec la cause.
function tab(){
  const target=window.open('about:blank','_blank')
  if(!target)throw Error('Autorisez les nouveaux onglets pour Bridget.')
  target.opener=null
  const doc=target.document
  doc.title='Ouverture…'
  doc.body.textContent=doc.title
  return {
    close(){if(!target.closed&&target.document===doc)target.close()},
    async show(data){
      if(target.closed||target.document!==doc)throw Error('Rouvrez le lien depuis le fil.')
      doc.title=data.name
      if(data.type==='html'){
        // Le lecteur isolé vérifie que le message vient de sa propre fenêtre.
        // Lancer le module du Bureau dans ce nouvel onglet. Le rapport reste
        // du texte jusqu'à sa remise au cadre sans accès à la fenêtre parente.
        const area=doc.createElement('main'),status=doc.createElement('p')
        status.setAttribute('role','status')
        area.hidden=true
        area.textContent=data.text
        if(data.assetFetcher&&typeof BroadcastChannel==='function'){
          const channelId=crypto.randomUUID()
          area.dataset.assets=channelId
          const bc=new BroadcastChannel('doc-assets-'+channelId)
          bc.onmessage=async({data:req})=>{
            if(!req||req.kind==='close'){bc.close();return}
            if(req.kind!=='get'||typeof req.id!=='number'||typeof req.ref!=='string')return
            const res=await data.assetFetcher(req.ref)
            if(target.closed){bc.close();return}
            bc.postMessage({kind:'res',id:req.id,...(res?.mime&&res?.data?{mime:res.mime,data:res.data}:{error:true})})
          }
          target.addEventListener('pagehide',()=>bc.close(),{once:true})
        }
        doc.body.style.margin='0'
        doc.body.replaceChildren(area,status)
        await new Promise((resolve,reject)=>{
          const script=doc.createElement('script')
          script.type='module'
          script.src=new URL('./document-tab.mjs',import.meta.url).href
          script.onload=resolve
          script.onerror=()=>reject(Error('Le lecteur HTML est indisponible. Rouvrez le lien.'))
          doc.head.append(script)
        })
        return
      }
      const bytes=data.src||data.pdf?Uint8Array.from(atob(data.pdf||data.src.split(',')[1]),c=>c.charCodeAt(0)):data.text
      const type=data.pdf?'application/pdf':data.src?data.src.slice(5,data.src.indexOf(';')):'text/plain;charset=utf-8'
      const url=URL.createObjectURL(new Blob([bytes],{type}))
      target.location.replace(url)
      setTimeout(()=>URL.revokeObjectURL(url),3600000)
    }
  }
}
async function system({type,url,ref}){
  if(type==='web')return api.external({url})
  const viewer=browser?tab():null
  try{
    const data=await fileFor(ref)
    if(type==='image'?!data.src:type==='pdf'?!data.pdf:typeof data.text!=='string')throw Error('Ce document est illisible. Vérifiez le format du fichier.')
    if(type==='html'&&new TextEncoder().encode(data.text).length>documentLimit(type))throw Error('Cette page dépasse 12 Mio.')
    const content=ref.kind==='report'&&formatted(ref.path)?
      {type:'html',name:data.name,text:await externalReport(ref.path,data.text)}:
      {type,name:data.name,text:data.text,src:data.src,pdf:data.pdf}
    if(viewer)return await viewer.show(type==='html'?{...content,assetFetcher:assetFetcherFor(ref)}:content)
    return api.openDocument(content)
  }catch(error){
    viewer?.close()
    throw error
  }
}
export function startLinks(reference,show){
  function target(el){
    const url=el.dataset.url||el.dataset.id
    if(el.dataset.act==='link'||el.dataset.url)return {type:'web',url,el}
    const ref=reference(el)
    const root=ref.id===s.p.id?s.p.root:s.projects.find(p=>p.id===ref.id)?.root
    if(!root)throw Error('Le projet du document n’est plus disponible sur ce poste.')
    return {type:linkType(ref.path),url:ref.path.startsWith('/')?ref.path:root+'/'+ref.path,ref,el}
  }
  async function open(item,choice){
    if(choice==='system'){
      if(item.ref?.kind==='textCopy'&&!hasCopy(item.ref)){
        if(!await chooseCopy(item.ref))return false
      }
      return system(item)
    }
    if(item.el.dataset.act==='link'&&(!browser||!s.f))return go('webPanel',item.url)
    return show(item.url,item.el)
  }
  const normal=type=>preferred(storage,type,s.prefs.externalLinks)
  const click=(_,el)=>{
    const item=target(el)
    return open(item,normal(item.type))
  }
  let pending
  register({
    async linkChoice(choice,button,event){
      const item=pending
      if(!item||item.menu!==button.parentElement)return
      pending=null
      if(choice==='copy'){
        await api.copy({text:item.url})
        return toast('Lien copié.')
      }
      if(item.post!==current?.id||item.thread!==s.f?.id||item.project!==s.p?.id)throw Error('Le fil a changé. Rouvrez le menu du lien.')
      if(choice==='finder')return api.revealDocument({id:item.ref.id,path:item.ref.path})
      if(choice==='choose'){
        if(await chooseCopy(item.ref)&&item.thread===s.f?.id&&item.post===current?.id)return show(item.url,item.el,true)
        return
      }
      const remember=event.shiftKey||item.shift
      if(await open(item,choice)===false)return
      if(remember){
        rememberLink(storage,item.type,choice)
        toast(families[item.type]+(choice==='pane'?' dans le volet de droite.':' dans le navigateur système.'))
      }
    }
  })
  function update(shift){
    if(!pending?.menu.isConnected)return
    pending.shift=shift
    hideHint()
    for(const button of pending.menu.querySelectorAll('[data-id=system],[data-id=pane]')){
      const label=(shift?'Toujours ouvrir':'Ouvrir')+(button.dataset.id==='system'?' dans le navigateur système':' dans le volet de droite')
      $('span',button).textContent=label
      button.setAttribute('aria-label',label)
    }
  }
  for(const name of ['keydown','keyup'])window.addEventListener(name,e=>{
    if(e.key==='Shift')update(e.shiftKey)
    if(!pending?.menu.isConnected||name!=='keydown'||!['ArrowDown','ArrowUp'].includes(e.key))return
    const buttons=[...pending.menu.querySelectorAll('button')]
    e.preventDefault();e.stopImmediatePropagation()
    buttons[(buttons.indexOf(document.activeElement)+(e.key==='ArrowDown'?1:-1)+buttons.length)%buttons.length].focus()
  },true)
  window.addEventListener('blur',()=>update(false))
  document.addEventListener('contextmenu',event=>{
    const el=event.target.closest(selector)
    if(!el||el.disabled||event.defaultPrevented||event.pointerType==='touch'||!window.getSelection().isCollapsed&&window.getSelection().containsNode(el,true))return
    event.preventDefault()
    try{
      const item=target(el)
      const normalChoice=normal(item.type)
      const row=(id,icon,label,tip)=>menuAction('linkChoice',normalChoice===id?'Check':icon,label,tip,id)
      const outside=item.ref?.path.startsWith('/')
      const r=el.getBoundingClientRect()
      const menu=popup(el,'<div class="linkFamily"><span>'+families[item.type]+'</span><span>Maj pour mémoriser</span></div>'+
        row('system','ExternalLink','Ouvrir dans le navigateur système',browser?'Ouvrir dans un nouvel onglet.':'Utiliser le navigateur par défaut du Mac.')+
        row('pane','PanelRight','Ouvrir dans le volet de droite','Garder la conversation visible.')+'<hr>'+
        row('copy','Copy','Copier le lien','Copier l’adresse complète.')+
        (outside?(item.ref?.kind==='report'||isOffice(item.ref?.path)?'':row('choose','FolderOpen','Choisir une copie sur cet appareil','Lire localement un fichier du même nom jusqu’au prochain rechargement.')):
          item.ref&&!remote()?row('finder','Folder','Afficher dans le Finder','Sélectionner le fichier du projet sur ce Mac.'):''),
        'linkMenu',event.clientX||event.clientY?{x:event.clientX,y:event.clientY}:{x:r.left,y:r.bottom})
      pending={...item,menu,thread:s.f?.id,project:s.p?.id,post:current?.id}
      update(event.shiftKey)
      $('button',menu).focus({preventScroll:true})
    }catch(error){fail(error)}
  },true)
  return click
}
