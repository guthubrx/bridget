// Le résultat reste dans son fil. Seuls des repères sont épinglés sur cet appareil.
import { $,all,api,state as s,dialog,closeDialog,go,register,stamp,storage,fail,toast,esc,popup,dismiss } from './ui.mjs'
import { current,stations } from './client.mjs'
import { atBottom } from './feed.mjs'
import { prose } from './prose.mjs'

const pins=()=>storage('resultats.'+JSON.stringify([stations?.outboxOwner,current?.id]))
const saved=()=>{
  const rows=pins().lire()
  return Array.isArray(rows)?rows.filter(r=>typeof r?.id==='string'&&Number.isSafeInteger(r.message)):[]
}
const same=(a,b)=>a.id===b.id&&a.message===b.message
function action(host,label,run){
  const b=document.createElement('button')
  b.type='button'
  b.className='bt small'
  b.textContent=label
  b.onclick=async()=>{try{await run(b)}catch(e){fail(e)}}
  host.append(b)
  return b
}
function pin(host,ref){
  const title=()=>saved().some(p=>same(p,ref))?'Désépingler':'Épingler'
  const b=action(host,title(),()=>{
    const rows=saved(),next=rows.filter(p=>!same(p,ref))
    if(next.length===rows.length)next.unshift({id:ref.id,message:ref.message})
    pins().ecrire(next)
    for(const node of all('[data-pin-result]'))if(node.dataset.pinResult===b.dataset.pinResult)node.textContent=title()
  })
  b.dataset.pinResult=JSON.stringify([ref.id,ref.message])
}
function line(host){
  const bar=document.createElement('div')
  bar.className='line wrap resultTools'
  host.append(bar)
  return bar
}
function download(text,name,mime){
  const a=document.createElement('a')
  a.href=URL.createObjectURL(new Blob([text],{type:mime}))
  a.download=name
  a.click()
  setTimeout(()=>URL.revokeObjectURL(a.href),30000)
}
function values(table){
  return [...table.rows].map(row=>[...row.cells].map(cell=>cell.textContent.trim()))
}
function csv(rows){
  return '\uFEFF'+rows.map(row=>row.map(v=>{
    const safe=/^[\s\p{Cc}]*[=+@-]/u.test(v)?"'"+v:v
    return '"'+safe.replaceAll('"','""')+'"'
  }).join(';')).join('\r\n')
}
function tools(host,ref,selection,speak,sourceHtml){
  const bar=line(host)
  pin(bar,ref)
  const more=action(bar,'Plus…',b=>{
    const menu=popup(b,'','resultMenu')
    const entry=(label,fn)=>action(menu,label,()=>{dismiss();return fn()})
    entry('Résultats du fil',()=>library(ref.id))
    if(selection){
      entry('Écouter',()=>speak(ref.message,{selection:selection()}))
      entry('Préparer une question',()=>{
        if(s.f?.id!==ref.id)throw Error('Rouvrez le fil de cette réponse.')
        const text=selection()
        return go('insert','À propos de « '+text.slice(0,800)+(text.length>800?'…':'')+' »\n')
      })
    }
    if(sourceHtml)entry('Télécharger la source',()=>download(sourceHtml,'publication.html.txt','text/plain;charset=utf-8'))
    const rect=b.getBoundingClientRect()
    menu.style.top=Math.max(8,Math.min(rect.bottom+4,innerHeight-menu.offsetHeight-8))+'px'
    menu.style.left=Math.max(8,Math.min(rect.left,innerWidth-menu.offsetWidth-8))+'px'
    menu.firstChild.focus()
  })
  more.setAttribute('aria-haspopup','true')
  more.setAttribute('data-popup','true')
  return bar
}
function tableControls(table,ref,speak){
  const wrap=table.parentElement
  const headers=[...table.rows[0].cells]
  const bar=tools(wrap.parentElement,ref,()=>values(table).map(r=>r.join(', ')).join('. '),speak)
  wrap.after(bar)
  action(bar,'CSV',()=>download(csv(values(table)),'tableau.csv','text/csv;charset=utf-8'))
  if(!table.tBodies[0]?.rows.length)return
  const order=document.createElement('select')
  order.setAttribute('aria-label','Trier le tableau')
  order.add(new Option('Ordre initial',''))
  const body=table.tBodies[0],initial=[...body.rows]
  headers.forEach((cell,i)=>{
    order.add(new Option(cell.textContent+' ↑',String(i+1)))
    order.add(new Option(cell.textContent+' ↓',String(-i-1)))
  })
  order.onchange=()=>{
    const col=Number(order.value),i=Math.abs(col)-1
    const sorted=initial.slice()
    if(col)sorted.sort((a,b)=>Math.sign(col)*a.cells[i].textContent.localeCompare(b.cells[i].textContent,'fr',{numeric:true}))
    body.replaceChildren(...sorted)
  }
  bar.prepend(order)
}

// Le contenu non fiable reste dans un modèle inerte puis dans un cadre à origine
// opaque, sans script, réseau, navigation du parent, formulaire ni accès natif.
function visual(data){
  const t=document.createElement('template')
  t.innerHTML=data.html
  const root=t.content
  const theme=root.querySelector('style#t3-theme')
  if(theme)theme.textContent=theme.textContent.replace(/@media\s*\(prefers-color-scheme:\s*light\)/g,
    document.documentElement.dataset.mode==='light'?'@media all':'@media not all')
  const scripted=[...root.querySelectorAll('script')].some(node=>!node.textContent.includes('ui/notifications/host-context-changed'))
  for(const node of root.querySelectorAll('script,base,meta,link,iframe,frame,object,embed,portal,form,template,noscript,foreignObject,animate,set,animateTransform'))node.remove()
  for(const node of root.querySelectorAll('*')){
    for(const a of Array.from(node.attributes).reverse()){
      if(/^on|^(?:href|src|srcset|action|formaction|target|ping|autofocus|poster|background|nonce|is)$/i.test(a.localName)){
        if(a.name==='src'&&node.localName==='img'&&/^data:image\/(?:png|jpeg|gif|webp);base64,/i.test(a.value))continue
        node.removeAttributeNode(a)
      }
    }
  }
  const doc=`<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'"><style>
    :root{color-scheme:light dark;--font-sans:system-ui;--chart-1:#517df0;--chart-2:#22b69d;--secondary:#80808022;--foreground:CanvasText;--muted-foreground:GrayText;--border:#80808044}
    body{margin:0;font:14px system-ui;overflow-wrap:anywhere}img,svg{max-width:100%}
    </style>`+t.innerHTML
  for(const el of root.querySelectorAll('style,[hidden],svg,canvas'))el.remove()
  for(const node of root.querySelectorAll('section,div,p,tr,td,th,li,span,strong'))node.append(' ')
  const text=root.textContent.replace(/\s+/g,' ').trim()
  return {doc,scripted,text}
}
function frame(host,data,doc,large=false){
  const el=document.createElement('iframe')
  el.title=data.title
  el.setAttribute('sandbox','')
  el.referrerPolicy='no-referrer'
  el.style.colorScheme=document.documentElement.dataset.mode==='light'?'light':'dark'
  el.srcdoc=doc
  const width=host.clientWidth||390
  const sizes=(data.heights||[]).filter(pair=>Array.isArray(pair)&&pair.every(Number.isFinite))
  const height=sizes.filter(pair=>pair[0]<=width).at(-1)?.[1]??sizes[0]?.[1]??data.height
  el.style.height=large?'72dvh':Math.min(620,Math.max(120,Number(height)||320)+10)+'px'
  host.append(el)
}
function show(host,data,ref,speak){
  const {doc,text,scripted}=visual(data)
  host.replaceChildren()
  frame(host,data,doc)
  if(scripted){
    const note=document.createElement('small')
    note.textContent='Aperçu protégé. Les scripts du document sont désactivés.'
    host.append(note)
  }
  const bar=tools(host,ref,text?()=>text:null,speak,data.html)
  if(scripted&&host.closest('[data-message]')){
    const control=document.createElement('button')
    control.type='button'
    control.className='bt small'
    control.textContent='Aperçu interactif'
    control.draggable=true
    Object.assign(control.dataset,{act:'showRender',render:'html',publication:'true',tip:'Voir la source dans une zone et choisir si elle doit s’exécuter.'})
    bar.append(control)
  }
  const expand=action(bar,'Agrandir',()=>{
    const d=dialog(data.title,'','resultWindow')
    const area=$('.modalBody',d)
    const zoom=action(line(area),'Largeur originale',b=>{
      const el=$('iframe',area)
      b.textContent=el.classList.toggle('originalSize')?'Adapter à l’écran':'Largeur originale'
    })
    frame(area,data,doc,true)
    zoom.focus()
  })
  bar.prepend(expand)

}
export const publications=m=>(m.results||[]).map(event=>
  '<section class="publishedResult" data-result="'+esc(event)+'" aria-label="Résultat publié">Chargement du visuel…</section>').join('')

const mounted=new WeakSet()
export function mountResults(host,f,speak){
  for(const table of all('.answer .responseText .gk-table-wrap > table',host)){
    if(mounted.has(table))continue
    mounted.add(table)
    tableControls(table,{id:f.id,message:Number(table.closest('[data-message]').dataset.message)},speak)
  }
  const nodes=all('[data-result]',host).filter(el=>!mounted.has(el))
  if(!nodes.length)return
  const observer=new IntersectionObserver(entries=>{
    for(const entry of entries){
      const el=entry.target
      if(!entry.isIntersecting)continue
      observer.unobserve(el)
      const ref={id:f.id,message:Number(el.closest('[data-message]').dataset.message),event:Number(el.dataset.result)}
      const load=async()=>{
        try{
          const data=await api.publication(ref)
          if(!el.isConnected||s.f?.id!==ref.id)return
          const end=atBottom(host),height=el.offsetHeight,above=el.getBoundingClientRect().bottom<=host.getBoundingClientRect().top
          show(el,data,ref,speak)
          if(end)host.scrollTop=host.scrollHeight
          else if(above)host.scrollTop+=el.offsetHeight-height
        }catch{
          el.textContent='Visuel indisponible sur ce poste. '
          action(el,'Réessayer',load)
        }
      }
      load()
    }
  },{root:host,rootMargin:'250px'})
  for(const el of nodes){mounted.add(el);observer.observe(el)}
}

async function read(ref){
  const f=await api.thread({id:ref.id,around:ref.message})
  const m=f.messages.find(row=>row.id===ref.message&&row.role==='assistant')
  if(!m||f.offline||f.id!==ref.id||f.archived||f.custody!=='active')throw Error('Résultat indisponible sur ce poste.')
  return {f,m,ref}
}
function source(host,{f,m}){
  action(host,f.title+' · '+stamp(m.time),()=>{
    closeDialog()
    return go('open',{id:f.id,link:{thread:f.id,agent:f.agent,generation:f.generation,message:m.id}})
  })
}
function tables(m){
  const t=document.createElement('template')
  t.innerHTML=prose(m.body)
  return all('table',t.content).map(values)
}
// Seuls les libellés, dimensions et unités rigoureusement identiques se suivent.
// Les colonnes restent les valeurs publiées, sans interpolation ni conversion.
function evolution(host,items){
  if(items.length<2)return
  const matrices=items.map(({m})=>tables(m))
  if(matrices.some(t=>t.length!==1))return
  const rows=matrices.map(t=>t[0])
  const first=rows[0]
  if(first.length<2||first[0].length<2||new Set(first.map(r=>r[0])).size!==first.length)return
  const signature=table=>JSON.stringify([table[0],table.slice(1).map(r=>r[0])])
  if(rows.some(t=>signature(t)!==signature(first)))return
  const series=document.createElement('section')
  series.className='resultSeries'
  for(let i=1;i<first.length;i++)for(let j=1;j<first[i].length;j++){
    const cells=rows.map(t=>t[i][j].match(/^(-?\d+(?:[.,]\d+)?)\s*(%|ms|s|€|\$|Go|Mo|Gio|Mio|km|m|px|fps)?$/u))
    if(!cells.every(c=>c&&c[2]===cells[0][2]))continue
    const values=cells.map(c=>Number(c[1].replace(',','.')))
    if(!values.every(Number.isFinite))continue
    const label=document.createElement('strong')
    label.textContent=first[i][0]+' · '+first[0][j]
    series.append(label)
    const max=Math.max(...values,0)
    cells.forEach((c,k)=>{
      const row=line(series)
      row.append(stamp(items[k].m.time)+' · '+c[0])
      if(max>0&&values.every(v=>v>=0)){
        const bar=document.createElement('progress')
        bar.max=max
        bar.value=values[k]
        bar.setAttribute('aria-label',label.textContent+' '+c[0])
        row.append(bar)
      }
    })
  }
  if(series.childElementCount)host.prepend(series)
}
async function library(id){
  const d=dialog('Résultats','<div class="stack"></div>','resultWindow')
  const host=$('.stack',d)
  const tabs=line(host)
  const body=document.createElement('div')
  host.append(body)
  let epoch=0
  async function catalogue(before){
    const token=++epoch
    const rows=await api.resultCatalogue({id,before})
    if(!d.isConnected||token!==epoch)return
    if(!before)body.replaceChildren()
    if(!before&&!rows.length)body.textContent='Aucun résultat publié dans ce fil.'
    for(const row of rows){
      const bar=line(body),ref={id,message:row.message}
      action(bar,stamp(row.time)+' · '+(row.excerpt||'Pièce jointe'),async()=>{
        const item=await read(ref)
        if(!d.isConnected||token!==epoch)return
        closeDialog()
        await go('open',{id,link:{thread:id,agent:item.f.agent,generation:item.f.generation,message:ref.message}})
      })
      pin(bar,ref)
    }
    if(rows.length===50)action(body,'Résultats précédents',async b=>{await catalogue(rows.at(-1).message);b.remove()})
  }
  async function board(){
    const token=++epoch,items=[]
    body.replaceChildren()
    const refs=saved()
    if(!refs.length)body.textContent='Épinglez un résultat pour le retrouver ici.'
    for(const ref of refs){
      if(!d.isConnected||token!==epoch)return
      try{
        const {f,m}=await read(ref)
        items.push({f:{id:f.id,title:f.title,agent:f.agent,generation:f.generation},m,ref})
      }catch{
        const row=line(body)
        row.append('Résultat indisponible')
        pin(row,ref)
      }
    }
    if(!d.isConnected||token!==epoch)return
    items.sort((a,b)=>a.m.time-b.m.time)
    const compare=[]
    const bar=line(body)
    const compareBtn=action(bar,'Comparer les tableaux',()=>{
      $('.resultSeries',body)?.remove()
      evolution(body,items.filter(r=>compare.includes(r)))
      if(!$('.resultSeries',body))toast('Sélectionnez des tableaux de même structure avec des valeurs et unités comparables.')
    })
    compareBtn.hidden=items.length<2
    const grid=document.createElement('div')
    grid.className='resultGrid'
    body.append(grid)
    for(const item of items){
      if(!d.isConnected||token!==epoch)return
      const {m,ref}=item
      const card=document.createElement('section')
      grid.append(card)
      const row=line(card)
      if(items.length>1&&tables(m).length===1){
        const check=document.createElement('input')
        check.type='checkbox'
        check.setAttribute('aria-label','Comparer '+item.f.title+' '+stamp(m.time))
        check.onchange=()=>{
          $('.resultSeries',body)?.remove()
          if(check.checked)compare.push(item)
          else compare.splice(compare.indexOf(item),1)
        }
        row.append(check)
      }
      source(row,item)
      pin(row,ref)
      const content=document.createElement('div')
      content.className='gk-prose'
      for(const event of m.results||[]){
        try{
          const data=await api.publication({...ref,event})
          frame(card,data,visual(data).doc)
        }catch{card.append('Visuel indisponible.')}
      }
      content.innerHTML=prose(m.body)
      card.append(content)
      for(const file of m.files||[])card.append(document.createTextNode(file.name+' '))
    }
  }
  action(tabs,'Ce fil',()=>catalogue())
  action(tabs,'Épinglés sur cet appareil',board)
  await catalogue()
}
export function startResults(){
  register({resultLibrary:library})
}
