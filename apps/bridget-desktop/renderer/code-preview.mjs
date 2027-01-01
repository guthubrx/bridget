import {playFrame} from './preview-frame.mjs'
import {documentLimit} from './link-choice.mjs'
import {fileFor,chooseCopy,assetFetcherFor} from './linked-file.mjs'
import {pdfView} from './pdf-view.mjs'
import { $,all,esc,theme,button,api,toast } from './ui.mjs'
import { picture,readOnStation } from './client.mjs'
import { prose,highlightCode } from './prose.mjs'
import { isOffice } from './code-text.mjs'
import { readReport } from './report-view.mjs'

function isLocalAssetUrl(raw){
  if(typeof raw!=='string')return false
  const value=raw.trim()
  if(!value||value.startsWith('#')||value.startsWith('//'))return false
  if(/^file:\/\//i.test(value))return true
  return !/^[a-z][a-z0-9+.-]*:/i.test(value)
}

const action=(id,symbol,label,tip)=>button('codeAction',symbol,label,tip,'small',id)
async function sourceFor(r){
  if(['visual','textCopy','report'].includes(r.kind))return fileFor(r)
  const q={id:r.id,message:r.message}
  if(r.event){
    const row=await readOnStation(r.post,'publication',{...q,event:r.event})
    if(typeof row.html!=='string')throw Error('Publication introuvable.')
    return row.html
  }
  const thread=await readOnStation(r.post,'thread',{id:r.id,around:r.message})
  if(thread?.id!==r.id||r.post&&thread.hostStation!==r.post||thread.offline)
    throw Error('Rouvrez le message sur son poste pour retrouver la source.')
  const row=thread.messages.find(m=>m.id===r.message)
  const template=document.createElement('template')
  template.innerHTML=prose(row?.body||'')
  const link=all('[data-render]',template.content)[r.block]
  if(!link||link.dataset.render!==r.kind)throw Error('Le bloc a changé. Rouvrez l’aperçu depuis la réponse.')
  return $('code',link.closest('.gk-codeblock')).textContent
}
export function createPreview(entry){
  const {ref:r,node,station}=entry
  const chart=r.kind==='mermaid'
  const assetFetcher=assetFetcherFor(r)
  let source,stop,scale=1,suspended=false
  function close(){
    stop?.()
    stop=null
    $('iframe',node)?.remove()
  }
  function show(live=false){
    if(source?.src){
      node.innerHTML='<header class="codeHeader"><div><strong>'+esc(source.name)+'</strong><small>'+esc(station)+'</small></div></header><div class="renderArea imageView"></div>'
      const img=new Image()
      img.alt=source.name
      img.onerror=()=>{$('.renderArea',node).textContent='Cette image ne peut pas être lue.'}
      img.src=source.src
      const zoom=document.createElement('button')
      zoom.type='button'
      zoom.setAttribute('aria-label','Agrandir ou ajuster l’image')
      zoom.onclick=()=>zoom.classList.toggle('original')
      zoom.append(img)
      $('.renderArea',node).append(zoom)
      return
    }
    close()
    node.innerHTML='<header class="codeHeader"><div><strong>'+esc(station)+'</strong></div>'+
      (live?action('source','CodeXml',chart?'Source':'Arrêter',chart?'Voir le code du diagramme.':'Arrêter le contenu interactif.'):
        action('activate','Play',chart?'Afficher':'Activer','Exécuter le contenu intégré dans une vue isolée, sans accès au Bureau.'))+
      (live&&chart?action('zoomOut','ZoomOut','','Réduire.')+action('zoomIn','ZoomIn','','Agrandir.'):'')+
      action('copy','Copy','','Copier la source.')+'</header>'+
      (!chart&&!live?'<p class="codeHint">Activez la page pour utiliser ses commandes. Les ressources externes restent bloquées.</p>':'')+
      '<div class="renderArea"></div><small class="renderStatus" role="status"></small>'
    const area=$('.renderArea',node)
    if(!live){
      if(r.kind==='visual'||r.event){
        const {doc,dynamic,localImages}=visual({html:source,keepLocalImages:Boolean(assetFetcher)})
        if(dynamic)cover(area,source)
        else{
          const frame=passive(area,doc)
          if(localImages?.length&&assetFetcher){
            hydratePassiveImages(frame,doc,localImages,assetFetcher)
          }
        }
        return
      }
      area.innerHTML='<pre class="gk-prose">'+highlightCode(source,r.kind)+'</pre>'
      return
    }
    stop=play(area,source,$('.renderStatus',node),chart,assetFetcher)
  }
  // Un clic explicite peut activer une publication. Une disposition restaurée reste passive.
  let requested=false
  entry.activate=()=>{
    if(!node.isConnected||stop)return
    if(source===undefined)requested=true
    else show(true)
  }
  entry.suspend=()=>{
    requested=false
    if($('iframe',node)){close();suspended=true}
  }
  entry.resume=()=>{
    if(suspended&&source!==undefined)show(chart)
    suspended=false
  }
  entry.action=async id=>{
    if(id==='copyPath'){
      await api.copy({text:r.path});toast('Chemin copié.')
    }else if(id==='copy'){
      await api.copy({text:source});toast('Source copiée.')
    }else if(id==='zoomIn'||id==='zoomOut'){
      scale=Math.max(1,Math.min(scale+(id==='zoomIn'?.25:-.25),3))
      $('.renderArea',node).style.setProperty('--diagram-size',scale*100+'%')
    }else if(id==='source'||id==='activate')show(id==='activate')
  }
  let closed=false,generation=0,closePdf
  entry.close=()=>{closed=true;closePdf?.();close()}
  function load(){
    const attempt=++generation
    closePdf?.()
    close()
    return sourceFor(r).then(data=>{
      if(closed||attempt!==generation)return
      if(r.kind==='report'){
        if(typeof data.text!=='string')throw Error('Ce rapport est illisible.')
        source=data.text
        node.innerHTML='<header class="codeHeader"><div><strong>'+esc(data.name)+'</strong><small>Lecture seule</small></div>'+
          action('copy','Copy','','Copier le texte.')+'</header><div class="renderArea"></div>'
        const area=$('.renderArea',node)
        return readReport(area,r.path,source,theme.etat().estSombre)
      }
      if(r.kind==='textCopy'){
        source=data.text
        node.innerHTML='<header class="codeHeader"><div><strong>'+esc(data.name)+'</strong><small>Copie locale · Lecture seule</small></div>'+
          action('copy','Copy','','Copier le texte.')+'</header><div class="renderArea"><pre></pre></div>'
        $('pre',node).textContent=source
        return
      }
      if(data.pdf){closePdf=pdfView(node,data);return}
      const text=r.kind==='visual'?data.text:data
      if(r.kind==='visual'&&data.src){
        source=data
        if(node.isConnected)show()
        else suspended=true
        return
      }
      if(typeof text!=='string')throw Error('Format indisponible pour cet aperçu.')
      if(chart&&text.length>32000)throw Error('Diagramme trop long pour un aperçu.')
      if(!chart&&new TextEncoder().encode(text).length>documentLimit('html'))throw Error('Cette page dépasse 12 Mio.')
      source=text
      if(!node.isConnected){suspended=true;return}
      show(chart||requested)
    }).catch(e=>{
      if(closed||attempt!==generation)return
      if(!['visual','textCopy'].includes(r.kind)||!r.path.startsWith('/')||isOffice(r.path)){
        node.innerHTML='<p class="codeWarn">'+esc(e.message)+'</p>'
        return
      }
      node.innerHTML='<div class="selectCopy"><strong>'+esc(r.path.split('/').pop())+'</strong><p role="status">'+esc(e.message)+'</p><small>La copie reste sur cet appareil jusqu’au rechargement du Bureau.</small></div>'
      const pick=document.createElement('button')
      pick.type='button';pick.className='bt outlined';pick.textContent='Choisir le fichier'
      pick.onclick=async()=>{
        try{if(await chooseCopy(r)&&!closed)await load()}
        catch(error){$('.selectCopy p',node).textContent=error.message}
      }
      const box=$('.selectCopy',node)
      box.append(pick)
      if(r.kind==='textCopy')box.insertAdjacentHTML('beforeend',action('copyPath','Copy','Copier le chemin','Copier le chemin complet indiqué dans le message.'))
    })
  }
  entry.reload=load
  load()
}

// Images incorporées uniquement. Ne pas évaluer le code pour produire une vignette.
export function cover(host,html){
  const strip=document.createElement('div')
  strip.className='pageImages'
  for(const [src] of html.matchAll(/data:image\/(?:png|jpeg|webp);base64,[a-zA-Z0-9+/]{64,}={0,2}/gi)){
    const img=new Image()
    img.alt=''
    img.onerror=()=>img.remove()
    img.src=src
    strip.append(img)
    if(strip.childElementCount===3)break
  }
  if(strip.childElementCount)host.append(strip)
  else{
    const note=document.createElement('p')
    note.className='codeHint'
    note.textContent='Activez la page pour voir son contenu.'
    host.append(note)
  }
}
function passive(area,doc){
  const frame=document.createElement('iframe')
  frame.title='Aperçu protégé'
  frame.setAttribute('sandbox','')
  frame.referrerPolicy='no-referrer'
  frame.srcdoc=doc
  area.append(frame)
  return frame
}
async function hydratePassiveImages(frame,doc,refs,fetchAsset){
  const resolved=new Map()
  const list=refs.slice(0,16)
  for(let i=0;i<list.length;i+=4){
    if(!frame.isConnected)return
    const batch=await Promise.all(list.slice(i,i+4).map(async ref=>{
      const result=await fetchAsset(ref,1200)
      return result?.mime&&result?.data?[ref,'data:'+result.mime+';base64,'+result.data]:null
    }))
    for(const entry of batch)if(entry)resolved.set(entry[0],entry[1])
  }
  if(!frame.isConnected||!resolved.size)return
  const t=document.createElement('template')
  t.innerHTML=doc
  for(const img of t.content.querySelectorAll('img[data-bridget-src]')){
    const raw=img.getAttribute('data-bridget-src')
    const dataUrl=resolved.get(raw)
    img.removeAttribute('data-bridget-src')
    if(dataUrl)img.setAttribute('src',dataUrl)
  }
  frame.srcdoc='<!doctype html>'+t.innerHTML
}
export const play=(area,source,status,chart,onAsset)=>playFrame(area,source,status,chart,theme.etat().estSombre,undefined,onAsset)
// Le contenu non fiable reste dans un modèle inerte puis dans un cadre à origine
// opaque, sans script, réseau, navigation du parent, formulaire ni accès natif.
export function visual(data){
  const t=document.createElement('template')
  t.innerHTML=data.html
  const root=t.content
  const theme=root.querySelector('style#t3-theme')
  if(theme)theme.textContent=theme.textContent.replace(/@media\s*\(prefers-color-scheme:\s*light\)/g,
    document.documentElement.dataset.mode==='light'?'@media all':'@media not all')
  const scripted=[...root.querySelectorAll('script')].some(node=>!node.textContent.includes('ui/notifications/host-context-changed'))
  for(const node of root.querySelectorAll('script,base,meta,link,iframe,frame,object,embed,portal,form,template,noscript,foreignObject,animate,set,animateTransform'))node.remove()
  const localImages=[]
  const seenLocal=new Set()
  for(const node of root.querySelectorAll('*')){
    for(const a of Array.from(node.attributes).reverse()){
      if(/^on|^(?:href|src|srcset|action|formaction|target|ping|autofocus|poster|background|nonce|is)$/i.test(a.localName)){
        if(a.name==='src'&&node.localName==='img'&&/^data:image\/(?:png|jpeg|gif|webp);base64,/i.test(a.value))continue
        if(data.keepLocalImages&&a.name==='src'&&node.localName==='img'&&isLocalAssetUrl(a.value)){
          const raw=a.value.trim()
          node.setAttribute('data-bridget-src',raw)
          if(!seenLocal.has(raw)){seenLocal.add(raw);localImages.push(raw)}
        }
        node.removeAttributeNode(a)
      }
    }
  }
  const dynamic=scripted&&!root.querySelector('img[src],img[data-bridget-src],svg,table')&&!!root.querySelector('section:empty,main:empty,canvas,div:empty')
  const doc=`<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'"><style>
    :root{color-scheme:light dark;background:Canvas;color:CanvasText;--font-sans:system-ui;--chart-1:#517df0;--chart-2:#22b69d;--secondary:#80808022;--foreground:CanvasText;--muted-foreground:GrayText;--border:#80808044}
    body{margin:0;font:14px system-ui;overflow-wrap:anywhere}img,svg{max-width:100%}
    </style>`+t.innerHTML
  for(const el of root.querySelectorAll('style,[hidden],svg,canvas'))el.remove()
  for(const node of root.querySelectorAll('section,div,p,tr,td,th,li,span,strong'))node.append(' ')
  const text=root.textContent.replace(/\s+/g,' ').trim()
  return {doc,scripted,text,dynamic,localImages}
}

// Une lecture passive et éphémère. Le survol ne crée ni onglet ni exécution.
export function watchFiles(root,reference){
  let anchor,timer,card
  const detached=new MutationObserver(()=>{if(anchor&&!anchor.isConnected)clear()})
  function clear(){
    detached.disconnect()
    clearTimeout(timer)
    anchor=null
    card?.remove()
    card=null
  }
  async function peek(el){
    if(!el.isConnected||anchor!==el||!el.matches(':hover,:focus-visible')||$('#popup'))return
    if(el.dataset.id&&$('.selectCopy strong')?.textContent===el.dataset.id.split('/').pop())return
    const box=document.createElement('aside')
    box.className='filePeek'
    box.setAttribute('role','tooltip')
    const label=document.createElement('strong')
    label.textContent=el.dataset.heldImage?el.dataset.imgName:el.dataset.id.split('/').pop()
    const content=document.createElement('div')
    content.textContent='Ouverture…'
    box.append(label,content)
    card=box
    detached.observe(root,{childList:true,subtree:true})
    const place=()=>{
      const r=el.getBoundingClientRect()
      const left=Math.max(10,Math.min(innerWidth-box.offsetWidth-10,r.left+r.width/2-box.offsetWidth/2))
      box.style.left=left+'px'
      const top=el.closest('.heldBox')?.getBoundingClientRect().top
      const above=top-box.offsetHeight-8
      box.style.top=(top!==undefined&&above>=8?above:r.top>innerHeight-r.bottom?Math.max(8,r.top-box.offsetHeight-8):r.bottom+8)+'px'
    }
    document.body.append(box)
    place()
    try{
      const ref=reference(el)
      const held=ref.kind==='heldImage'
      if(isOffice(ref.path)||ref.thread&&ref.path?.startsWith('/'))return clear()
      if(!held&&!['file','visual','textCopy','report'].includes(ref.kind))return clear()
      const data=held?{name:ref.name,src:await picture(ref.id,ref.file)}:await fileFor(ref)
      if(card!==box)return
      if(!el.isConnected)return clear()
      const current=reference(el)
      if(current.id!==ref.id||current.post!==ref.post||current.path!==ref.path||current.file!==ref.file||current.thread!==ref.thread)return clear()
      content.replaceChildren()
      if(data.src){
        const img=new Image()
        img.alt=data.name
        img.onload=()=>{if(card===box)place()}
        img.onerror=()=>{if(card===box){content.textContent='Image illisible.';place()}}
        img.src=data.src
        content.append(img)
      }else if(data.pdf)content.textContent='Ouvrir pour parcourir le PDF.'
      else if(typeof data.text!=='string')content.textContent='Aperçu indisponible.'
      else if(ref.kind==='visual'){
        const {doc,dynamic}=visual({html:data.text})
        if(dynamic)cover(content,data.text)
        else passive(content,doc)
      }else{
        const pre=document.createElement('pre'),line=ref.line||1
        pre.textContent=data.text.slice(0,128*1024).split('\n',line+10).slice(Math.max(0,line-3)).join('\n').slice(0,3000)||'Ouvrir pour lire cette ligne.'
        content.append(pre)
      }
    }catch(error){content.textContent=error.message}
    if(card===box)place()
  }
  const enter=e=>{
    const el=e.target.closest('button.sourcePath,[data-held-image]')
    if(el===anchor||e.pointerType==='touch'||e.type==='focusin'&&!el?.matches(':focus-visible'))return
    clear()
    if(!el)return
    anchor=el
    timer=setTimeout(()=>peek(el),300)
  }
  for(const name of ['pointerover','focusin'])root.addEventListener(name,enter)
  for(const name of ['pointerout','focusout'])root.addEventListener(name,e=>{
    if(anchor&&!anchor.contains(e.relatedTarget))clear()
  })
  document.addEventListener('scroll',e=>{
    if(anchor&&(e.target===document||e.target.contains?.(anchor))&&!anchor.matches(':hover,:focus-visible'))clear()
    else if(card&&anchor&&e.target.contains?.(anchor))clear()
  },true)
  document.addEventListener('keydown',e=>{
    if(e.key==='Escape'&&card&&anchor===e.target)e.preventDefault()
    clear()
  },true)
  for(const name of ['pointerdown','click','dragstart'])document.addEventListener(name,clear,true)
  window.addEventListener('blur',clear)
  window.addEventListener('resize',clear)
}
