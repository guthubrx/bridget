import { $,state as s,api,esc,theme,icon,button,go,register,note,input,dialog,actForm,submit,fail,empty,errorHtml,webVisibility,toast } from './ui.mjs'
import {isVisual} from './code-text.mjs'
import { terminalFonts } from './typography.mjs'
import { fit,saveView } from './layout.mjs'
import { header } from './navigation.mjs'
import { current,remote } from './client.mjs'

const terminals=new Map()
const nameOf=path=>path.split('/').pop()
const controls=(title,refresh,tip)=>'<div class="bar"><h2>'+esc(title)+'</h2>'+button('renderPanel','RefreshCw','',tip||'Actualiser '+refresh+' sur ce Mac.')+'</div>'
const fileIcon=name=>/\.(png|jpe?g|gif|webp)$/i.test(name)?'Image':'FileText'
const fileButton=(type,path,name,dir=false)=>button(type,dir?'Folder':fileIcon(name),name,
  dir?'Afficher le contenu de '+name+' sur ce Mac.':type==='attachment'?'Ouvrir la copie jointe au fil.':'Lire ce fichier sur le poste du projet ou le glisser à côté de la conversation.','fill fileRow',path,type==='file'?'draggable="true"':'')

async function files({host,t,p,f}){
  const path=t.path||''
  const rows=await api.folder({id:p.id,path})
  const attachments=new Map()
  for(const entry of f?.messages||[])for(const file of entry.files)if(file.id&&!file.missing)attachments.set(file.id,file)
  const copies=!path&&attachments.size?'<h3>Pièces de la conversation</h3><div class="fileList">'+
    [...attachments.values()].map(v=>fileButton('attachment',v.id,v.name)).join('')+'</div>':''
  host.innerHTML=controls('Fichiers','la liste des fichiers')+copies+
    '<div><h3>'+esc(path||p.name)+'</h3>'+note(p.root)+'</div><div class="fileList">'+
    (path?button('folder','CornerLeftUp','Dossier parent','Remonter d’un niveau dans ce projet.','fill fileRow',path.split('/').slice(0,-1).join('/')):'')+
    (rows.length?rows.map(r=>fileButton(r.directory?'folder':'file',r.path,r.name,r.directory)).join(''):empty('Ce dossier est vide'))+'</div>'
}
async function file({host,t,p}){
  const copy=t.type==='piece'
  const f=await (copy?api.piece({id:p.id,file:t.id}):api.preview({id:p.id,path:t.id}))
  const filename=copy?'Copie conservée sur le poste « '+(current?.label||'Mac')+' ».':p.root+'/'+t.id
  const content=f.src?'<button type="button" class="pic" data-act="zoom" data-tip="Agrandir cette image."><img alt="'+esc(f.name)+'" src="'+esc(f.src)+'"></button>':
    f.text!=null?'<pre class="fileText">'+esc(f.text)+'</pre>':note('Aperçu indisponible pour ce format de fichier.')
  host.innerHTML='<div><h2>'+esc(f.name)+'</h2>'+note(filename)+'</div>'+
    (!copy&&s.f&&f.text!=null?button('showFile','PanelsTopLeft','Ouvrir à côté','Afficher les lignes et les outils de modification dans une zone.','outlined',t.id,'draggable="true"'):'')+
    (copy?(button('savePiece','Download','Enregistrer une copie','Choisir où conserver une copie du fichier original.','outlined',t.id)):'')+
    (f.large&&f.text!=null?note('Aperçu du début du fichier. L’original complet est conservé.'):'')+
    (s.f&&!s.f.archived&&(copy||f.src||f.text!=null)?button('attachCopy','Paperclip','Joindre au brouillon','Conserver une copie avec le brouillon. Rien ne sera envoyé.','outlined',t.id):'')+content
}
async function diff({host,p}){
  const data=await api.diff({id:p.id})
  host.innerHTML=controls('Changements Git','l’état et les changements Git')+note(p.root)+
    (s.f?button('showDiff','PanelsTopLeft','Ouvrir à côté','Glisser ou cliquer pour citer les différences dans le brouillon.','outlined','','draggable="true"'):'')+
    '<pre>'+esc(data.status)+'</pre>'+
    (data.text?'<pre class="patch">'+data.text.split('\n').map(l=>'<span class="'+(l.startsWith('+')?'plus':l.startsWith('-')?'minus':l.startsWith('@@')?'range':'')+'">'+esc(l)+'</span>').join('\n')+'</pre>':note('Aucune différence sur les fichiers suivis.'))+
    (s.f?button('insertDiff','CornerDownLeft','Ajouter au message','Copier les différences affichées dans la saisie. Relire le contenu avant envoi.','outlined'):'')
}

let webAddress='',webSize,webConnected=false
function bounds(){
  const target=$('.webMount')
  const visible=!document.documentElement.hasAttribute('data-diffusion')&&!!target&&!s.screen&&s.panel?.type==='web'&&!$('#modal')&&!$('#popup')&&!s.settingsOpen
  if(!webConnected&&!visible)return
  const r=target?.getBoundingClientRect()
  if(visible)webConnected=true
  api.pageBounds({visible,x:r?.x,y:r?.y,width:r?.width,height:r?.height}).catch(fail)
}
function web({host,t}){
  host.innerHTML='<form class="line webControls">'+button('webBack','ArrowLeft','','Revenir à la page précédente.')+
    button('webRefresh','RotateCw','','Actualiser la page.')+input('url','Adresse',t.url||webAddress,'type="url" required placeholder="https://" autocomplete="off"')+
    submit('Ouvrir')+button('webExternal','ExternalLink','','Ouvrir cette adresse dans le navigateur habituel.')+'</form>'+
    '<div class="webMount">'+empty('Ouvrir une page','Saisissez une adresse HTTPS ou une page du poste local. Les commandes du bureau restent inaccessibles à la page.')+'</div>'
  webSize?.disconnect()
  webSize=new ResizeObserver(bounds)
  webSize.observe($('.webMount',host))
  const form=$('form',host)
  const visit=async url=>{
    const mount=$('.webMount',host)
    mount.innerHTML=''
    try{
      webConnected=true
      bounds()
      await api.page({url})
    }catch(e){mount.innerHTML=errorHtml(e);webConnected=false;await api.page({action:'close'})}
  }
  actForm(form,v=>visit(v.url))
  if(t.url&&t.url!==webAddress)return visit(t.url)
  if(webAddress)$('.webMount',host).innerHTML=''
  bounds()
}
async function webLink(url){
  if(!s.f&&remote())return api.external({url})
  const existing=s.tabs.find(v=>v.type==='web')
  if(existing)existing.url=url
  return go('panel',{type:'web',url})
}
export async function closeWeb(){
  webSize?.disconnect()
  const closing=webConnected||webAddress
  webConnected=false
  webAddress=''
  if(closing)await api.page({action:'close'})
}

function terminalTheme(){
  const dark=theme.etat().estSombre
  const css=getComputedStyle($('#desktop'))
  const color=key=>{
    const t=document.createElement('span')
    t.style.color=css.getPropertyValue(key)
    $('#desktop').append(t)
    const rgb=getComputedStyle(t).color
    t.remove()
    return rgb
  }
  return {background:color('--panel'),foreground:color('--text'),cursor:color('--accent'),selectionBackground:color('--tint'),
    black:dark?'#7e8194':'#343e54',brightBlack:dark?'#9b9fb0':'#616984',blue:dark?'#acb8ff':'#4357a8',
    green:dark?'#85dbc0':'#157862',yellow:dark?'#f8cb8c':'#95602c',cyan:dark?'#83d1ea':'#266c87',white:dark?'#eff0fa':'#565f74'}
}
function resizeTerminal(entry){
  if(!entry||!entry.mount.isConnected||!entry.mount.clientHeight||!entry.mount.clientWidth)return
  entry.fit.fit()
}
function placeTerminal(entry){
  const container=$('#terminal')
  container.replaceChildren()
  if(!entry)return
  const head=document.createElement('div')
  head.className='terminalBar line'
  head.innerHTML=icon('SquareTerminal',16)+'<strong>Terminal</strong><small>Ce Mac · '+esc(s.p.name)+'</small><span class="gap"></span>'+
    button('hideTerminal','Minus','','Masquer le terminal et conserver la session.')+
    button('expandTerminal',s.termFull?'Minimize2':'Maximize2','',s.termFull?'Retrouver la conversation.':'Agrandir le terminal.')+
    button('endTerminal','X','','Fermer le terminal local après confirmation.')
  container.append(head,entry.mount)
  resizeTerminal(entry)
}
function hideTerminal(){
  s.terminal=false
  s.termFull=false
  header()
  fit()
  $('#msg')?.focus()
  return saveView()
}
async function terminal(){
  if(!s.p)return go('project')
  if(s.terminal)return hideTerminal()
  const p=s.p
  s.wide=false
  s.terminal=true
  header()
  fit()
  let entry=terminals.get(p.id)
  if(!entry){
    const mount=document.createElement('div')
    mount.className='console'
    const term=new window.Terminal({...terminalFonts(),lineHeight:1.3,theme:terminalTheme(),
      allowProposedApi:false,allowTransparency:false,cursorBlink:true,scrollback:5000,convertEol:false})
    const addon=new window.FitAddon.FitAddon()
    term.loadAddon(addon)
    entry={mount,term,fit:addon}
    terminals.set(p.id,entry)
    $('#terminal').replaceChildren(mount)
    term.open(mount)
    resizeTerminal(entry)
    const send=data=>{if(entry.id)api.input({id:p.id,terminal:entry.id,...data}).catch(fail)}
    term.onResize(({cols,rows})=>send({cols,rows}))
    term.onData(data=>send({data}))
    entry.resize=new ResizeObserver(()=>resizeTerminal(entry))
    entry.resize.observe(mount)
    try{
      entry.id=await api.terminal({id:p.id,cols:term.cols,rows:term.rows})
    }catch(e){
      entry.resize.disconnect()
      term.dispose()
      terminals.delete(p.id)
      await hideTerminal()
      throw e
    }
  }
  if(p.id!==s.p?.id)return
  placeTerminal(entry)
  resizeTerminal(entry)
  entry.term.focus()
  await saveView()
}
function native(e){
  if(e.type==='url'){
    webAddress=e.url
    const input=$('.webControls input')
    if(s.panel?.type==='web'&&input){input.value=e.url;s.panel.url=e.url}
  }
  const entry=terminals.get(e.project)
  if(!entry||entry.id&&entry.id!==e.id)return
  if(e.type==='terminal')entry.term.write(e.data)
  else if(e.type==='terminal-exit'){
    entry.resize.disconnect()
    entry.term.dispose()
    terminals.delete(e.project)
    if(s.p?.id===e.project){
      placeTerminal(null)
      hideTerminal().catch(fail)
      toast('Terminal local fermé.')
    }
  }
}
export function startWorkspace(){
  document.addEventListener('native',event=>native(event.detail))
  document.addEventListener('appearance',()=>{for(const t of terminals.values())t.term.options.theme=terminalTheme()})
  document.addEventListener('typography',()=>{
    for(const entry of terminals.values()){
      const {fontSize,fontFamily}=terminalFonts()
      entry.term.options.fontFamily=fontFamily
      entry.term.options.fontSize=fontSize
      resizeTerminal(entry)
    }
    fit()
  })
  document.addEventListener('bounds',bounds)
  window.addEventListener('focus',bounds)
  register({
    'paint-files':files,'paint-diff':diff,'paint-file':file,'paint-piece':file,'paint-web':web,
    folder(path){s.panel.path=path;return go('renderPanel')},
    file:(id,el)=>el&&s.f&&isVisual(id)?go('openLinkedFile',id,el):go('panel',{type:'file',id,label:nameOf(id)}),
    async attachment(id){
      const f=await api.piece({id:s.p.id,file:id,infoOnly:true})
      return go('panel',{type:'piece',id,label:f.name})
    },
    async savePiece(file){
      if(await api.savePiece({id:s.p.id,file}))toast('Copie enregistrée.')
    },
    async attachCopy(id){
      await go('attachPiece',async()=>[s.panel.type==='piece'?{id,name:s.panel.label}:await api.attach({id:s.p.id,path:id})])
    },
    zoom(_id,b){dialog($('img',b).alt,$('img',b).outerHTML,'wide lightbox')},
    insertDiff:()=>go('insert',allText()),
    webPanel:webLink,webBack:()=>api.page({action:'back'}),webRefresh:()=>api.page({action:'reload'}),
    webExternal:()=>api.external({url:$('.webControls input').value}),
    terminal,hideTerminal,
    expandTerminal(){
      s.termFull=!s.termFull
      placeTerminal(terminals.get(s.p.id))
      fit()
      webVisibility()
    },
    endTerminal(){
      const entry=terminals.get(s.p.id)
      if(!entry)return hideTerminal()
      const d=dialog('Fermer le terminal ?',note('Les commandes lancées sur ce Mac peuvent être interrompues.')+
        '<div class="line end formEnd">'+button('dismissDialog','','Annuler','Conserver le terminal.','outlined')+
        button('closeShell','','Fermer le terminal','Terminer la session locale et ses commandes.','primary',entry.id)+'</div>')
      $('button',d).focus()
    },
    async closeShell(terminal){
      await api.input({id:s.p.id,terminal,close:true})
      await go('dismissDialog')
    }
  })
}
function allText(){
  const text=$('.patch')?.textContent||$('.diffPage pre')?.textContent
  if(!text)throw Error('Aucun changement à ajouter.')
  return text
}
