// Logique pure et câblage du glisser-déposer d'arborescence et de la multi-sélection.

const KNOWN_REPOS={
  '73.parix':{badge:'73',tone:'blue'},
  '74.parix-recherche-voirie':{badge:'74',tone:'emerald'},
  '64.bridget':{badge:'64',tone:'indigo'},
  '80.iris':{badge:'IR',tone:'violet'},
  '75.roadmap':{badge:'KR',tone:'teal'},
  '78.publishr':{badge:'PB',tone:'amber'},
  't3code':{badge:'T3',tone:'sky'},
  'sncf':{badge:'SN',tone:'rose'},
  '29.mails':{badge:'ML',tone:'orange'},
  'moi':{badge:'~',tone:'gray'}
}
const TONES=['blue','emerald','indigo','violet','teal','amber','sky','rose','orange']

export function repoBadge(project){
  const raw=String(project?.name||'').trim()
  const key=raw.toLowerCase()
  if(KNOWN_REPOS[key])return KNOWN_REPOS[key]
  const num=raw.match(/^(\d{1,3})[.\s_-]/)
  const letters=raw.replace(/^\d+[.\s_-]*/,'').replace(/[^a-zA-Z0-9]/g,'')
  const badge=num?num[1]:(letters.slice(0,2).toUpperCase()||'RP')
  let hash=0
  for(let i=0;i<raw.length;i++)hash=(hash*31+raw.charCodeAt(i))>>>0
  return {badge,tone:TONES[hash%TONES.length]}
}

export function labelPath(labels,id){
  if(!id)return ''
  const byId=new Map(labels.map(l=>[l.id,l]))
  const parts=[],seen=new Set()
  for(let cur=byId.get(id);cur&&!seen.has(cur.id);cur=cur.parent?byId.get(cur.parent):null){
    seen.add(cur.id)
    parts.unshift(cur.name)
  }
  return parts.join(' / ')
}

export function descendantsOf(labels,rootId){
  const set=new Set([rootId])
  let added=true
  while(added){
    added=false
    for(const l of labels){
      if(l.parent&&set.has(l.parent)&&!set.has(l.id)){
        set.add(l.id)
        added=true
      }
    }
  }
  return set
}

// Liste ordonnée unifiée (dossiers + agents) d'un conteneur (parentId=null pour racine).
export function containerItems({labels=[],agents=[],agentLabels=[]},parentId=null){
  const items=[]
  for(const l of labels){
    if((l.parent||null)===parentId)items.push({kind:'label',id:l.id,order:l.sort_order??0,item:l})
  }
  if(parentId===null){
    for(const a of agents){
      if(a.root_order!=null)items.push({kind:'agent',id:a.id,order:a.root_order,item:a})
    }
  }else{
    const byId=new Map(agents.map(a=>[a.id,a]))
    for(const link of agentLabels){
      if(link.label!==parentId)continue
      const a=byId.get(link.agent)
      if(a)items.push({kind:'agent',id:a.id,order:link.sort_order??500,source:link.source,item:a})
    }
  }
  items.sort((a,b)=>(a.order-b.order)||(a.kind===b.kind?0:a.kind==='agent'?-1:1)||a.id.localeCompare(b.id))
  return items
}

export function computeInsertList(existing,movingRefs,anchorRef,pos){
  const movingKeys=new Set(movingRefs.map(r=>r.kind+':'+r.id))
  const rest=existing.filter(x=>!movingKeys.has(x.kind+':'+x.id)).map(x=>({kind:x.kind,id:x.id}))
  let at=rest.length
  if(pos==='start')at=0
  else if(pos==='end'||!anchorRef)at=rest.length
  else{
    const idx=rest.findIndex(x=>x.kind===anchorRef.kind&&x.id===anchorRef.id)
    if(idx>=0)at=pos==='before'?idx:idx+1
  }
  rest.splice(at,0,...movingRefs.map(r=>r.fromLabel!==undefined?{kind:r.kind,id:r.id,fromLabel:r.fromLabel}:{kind:r.kind,id:r.id}))
  return rest
}

export function dropZoneForFolder(relY,isOpen,kind='agent'){
  if(relY<0.26)return {mode:'before',intoFolder:false}
  if(relY>0.74)return isOpen&&kind==='agent'?{mode:'after',intoFolder:true,pos:'start'}:{mode:'after',intoFolder:false}
  return {mode:'inside',intoFolder:true,pos:'end'}
}

export function computeRangeSelection(visibleIds,anchorId,targetId,currentSet,additive=false){
  const next=new Set(additive?currentSet:[])
  const a=visibleIds.indexOf(anchorId),b=visibleIds.indexOf(targetId)
  if(a<0||b<0){next.add(targetId);return next}
  const [lo,hi]=a<b?[a,b]:[b,a]
  for(let i=lo;i<=hi;i++)next.add(visibleIds[i])
  return next
}

function setDragGhost(e,text,count){
  const ghost=document.createElement('div')
  ghost.className='drag-ghost'
  if(count>1){
    const badge=document.createElement('span')
    badge.className='dg-count'
    badge.textContent=String(count)
    ghost.append(badge)
  }
  const span=document.createElement('span')
  span.textContent=text
  ghost.append(span)
  document.body.append(ghost)
  e.dataTransfer?.setDragImage?.(ghost,14,14)
  setTimeout(()=>ghost.remove(),0)
}

let activeDrag=null,springTimer=null,springTarget=null
function clearSpring(){clearTimeout(springTimer);springTimer=null;springTarget=null}

export function attachSidebarDnd(host,{state,selectedIds,selectedFrom,visibleOrder,onSort,onReorder,onUnclassify,onSpringOpen}){
  let lastDrop=null
  const clearDrop=()=>{
    host.querySelectorAll('.drop-before,.drop-after,.drop-inside,.drop-invalid').forEach(el=>
      el.classList.remove('drop-before','drop-after','drop-inside','drop-invalid'))
    lastDrop=null
  }
  const cleanup=()=>{
    activeDrag=null
    clearSpring()
    clearDrop()
    host.querySelectorAll('.dragging').forEach(el=>el.classList.remove('dragging'))
  }

  // Le titre démarre le geste. Toute la branche ouverte reçoit le dépôt
  // pour permettre de passer après son dernier enfant sans la refermer.
  for(const row of host.querySelectorAll('[data-dnd-heading]')){
    const {dndHeading:id,headingScope:scope}=row.dataset
    const folder=row.parentElement
    const accepts=()=>activeDrag?.kind==='heading'&&activeDrag.scope===scope&&activeDrag.id!==id
    const position=e=>{
      const rect=row.getBoundingClientRect()
      return e.clientY<rect.top+rect.height/2?'before':'after'
    }
    row.draggable=true
    row.ondragstart=e=>{
      activeDrag={kind:'heading',scope,id}
      e.dataTransfer.effectAllowed='move'
      e.dataTransfer.setData('text/plain',row.querySelector('.nm').textContent)
      setDragGhost(e,row.querySelector('.nm').textContent,1)
      requestAnimationFrame(()=>row.classList.add('dragging'))
    }
    row.ondragend=cleanup
    folder.ondragover=e=>{
      if(!accepts())return
      e.preventDefault()
      e.stopPropagation()
      e.dataTransfer.dropEffect='move'
      const pos=position(e)
      const marker=pos==='before'?row:folder
      if(lastDrop!==marker||!marker.classList.contains('drop-'+pos)){
        clearDrop()
        marker.classList.add('drop-'+pos)
        lastDrop=marker
      }
    }
    folder.ondragleave=e=>{
      if((lastDrop===folder||lastDrop===row)&&!folder.contains(e.relatedTarget))clearDrop()
    }
    folder.ondrop=e=>{
      if(!accepts())return
      e.preventDefault()
      e.stopPropagation()
      const current=activeDrag
      const rows=[...host.querySelectorAll('[data-dnd-heading]')].filter(n=>n.dataset.headingScope===scope)
      const list=rows.map(n=>({kind:'heading',id:n.dataset.dndHeading}))
      const pos=position(e)
      cleanup()
      if(!list.some(ref=>ref.id===current.id))return
      const ids=computeInsertList(list,[current],{kind:'heading',id},pos).map(ref=>ref.id)
      if(ids.some((key,i)=>list[i].id!==key))onSort('headings',ids,scope)
    }
  }

  for(const row of host.querySelectorAll('.aRow[data-dnd-agent]')){
    const aid=row.dataset.dndAgent
    const parentLabel=row.dataset.parentLabel||null
    const isUngrouped=row.dataset.ungrouped==='1'
    const {orderSection,orderScope}=row.dataset
    const sameList=()=>orderScope&&activeDrag?.scope===orderScope
    const accepts=()=>activeDrag&&activeDrag.kind!=='heading'&&(!orderScope||sameList()||isUngrouped&&activeDrag.kind==='agent'&&!activeDrag.scope)
      &&!(activeDrag.kind==='agent'&&activeDrag.ids.includes(aid))
    row.draggable=true
    row.ondragstart=e=>{
      const order=visibleOrder()
      const ids=selectedIds.size>=2&&selectedIds.has(aid)?order.filter(id=>selectedIds.has(id)):[aid]
      const fromById={}
      for(const id of ids){
        if(id===aid)fromById[id]=parentLabel
        else if(selectedFrom?.has(id))fromById[id]=selectedFrom.get(id)||null
        else{
          const node=host.querySelector(`.aRow[data-dnd-agent="${CSS.escape(id)}"]:not([data-quick="1"])`)
          fromById[id]=node?.dataset.parentLabel||null
        }
      }
      activeDrag={kind:'agent',ids,fromLabel:parentLabel,fromById,scope:row.dataset.orderScope}
      if(e.dataTransfer){
        e.dataTransfer.effectAllowed='copyMove'
        e.dataTransfer.setData('text/plain',JSON.stringify(activeDrag))
      }
      const label=ids.length>1?'fils sélectionnés':(state.agents.find(a=>a.id===aid)?.name||'Fil')
      setDragGhost(e,label,ids.length)
      requestAnimationFrame(()=>{
        for(const id of ids)host.querySelectorAll(`.aRow[data-dnd-agent="${CSS.escape(id)}"]`).forEach(n=>n.classList.add('dragging'))
      })
    }
    row.ondragend=cleanup
    row.ondragover=e=>{
      if(!accepts())return
      if(isUngrouped&&!sameList()){
        if(activeDrag.kind!=='agent')return
        e.preventDefault()
        if(lastDrop!==row){clearDrop();clearSpring();row.classList.add('drop-inside');lastDrop=row}
        return
      }
      if(activeDrag.kind==='label'&&parentLabel&&descendantsOf(state.labels,activeDrag.labelId).has(parentLabel))return
      e.preventDefault()
      if(e.dataTransfer)e.dataTransfer.dropEffect=activeDrag.kind==='agent'&&e.altKey?'copy':'move'
      const rect=row.getBoundingClientRect()
      const pos=(e.clientY-rect.top)<rect.height/2?'before':'after'
      if(lastDrop!==row||!row.classList.contains('drop-'+pos)){
        clearDrop();clearSpring()
        row.classList.add('drop-'+pos)
        lastDrop=row
      }
    }
    row.ondrop=e=>{
      if(!accepts())return
      e.preventDefault()
      const current=activeDrag
      if(sameList()){
        const rows=[...host.querySelectorAll('.aRow[data-order-scope]')].filter(n=>n.dataset.orderScope===orderScope)
        const existing=rows.map(n=>({kind:'agent',id:n.dataset.dndAgent}))
        const refs=existing.filter(r=>current.ids.includes(r.id))
        const rect=row.getBoundingClientRect()
        const pos=e.clientY-rect.top<rect.height/2?'before':'after'
        cleanup()
        if(refs.length===current.ids.length)onSort(orderSection,computeInsertList(existing,refs,{kind:'agent',id:aid},pos).map(r=>r.id))
        return
      }
      if(isUngrouped){
        cleanup()
        if(current.kind==='agent')onUnclassify(current.ids)
        return
      }
      const rect=row.getBoundingClientRect()
      const pos=(e.clientY-rect.top)<rect.height/2?'before':'after'
      const copy=Boolean(e.altKey)
      cleanup()
      if(current.kind==='agent'&&current.ids.includes(aid))return
      const movingRefs=current.kind==='agent'?current.ids.map(id=>({kind:'agent',id,fromLabel:current.fromById?.[id]??current.fromLabel??null})):[{kind:'label',id:current.labelId}]
      onReorder({parent:parentLabel,movingRefs,anchorRef:{kind:'agent',id:aid},pos,removeFromLabel:current.fromLabel||null,copy})
    }
  }

  for(const row of host.querySelectorAll('.gRow[data-dnd-label]')){
    const lid=row.dataset.dndLabel
    const parentLabel=row.dataset.parentLabel||null
    const isOpen=row.dataset.open==='1'
    row.draggable=true
    row.ondragstart=e=>{
      activeDrag={kind:'label',labelId:lid}
      if(e.dataTransfer){
        e.dataTransfer.effectAllowed='move'
        e.dataTransfer.setData('text/plain',JSON.stringify(activeDrag))
      }
      setDragGhost(e,'Dossier : '+(state.labels.find(l=>l.id===lid)?.name||''),1)
      requestAnimationFrame(()=>row.classList.add('dragging'))
    }
    row.ondragend=cleanup
    row.ondragover=e=>{
      if(!activeDrag||activeDrag.kind==='heading')return
      if(activeDrag.kind==='label'&&descendantsOf(state.labels,activeDrag.labelId).has(lid)){
        clearDrop();row.classList.add('drop-invalid');return
      }
      e.preventDefault()
      if(e.dataTransfer)e.dataTransfer.dropEffect=activeDrag.kind==='agent'&&e.altKey?'copy':'move'
      const rect=row.getBoundingClientRect()
      const rel=(e.clientY-rect.top)/Math.max(1,rect.height)
      const {mode}=dropZoneForFolder(rel,isOpen,activeDrag.kind)
      const marker=mode==='after'&&activeDrag.kind==='label'?row.parentElement:row
      if(lastDrop!==marker||!marker.classList.contains('drop-'+mode)){
        clearDrop()
        marker.classList.add('drop-'+mode)
        lastDrop=marker
      }
      if(mode==='inside'&&!isOpen){
        if(springTarget!==lid){
          clearSpring()
          springTarget=lid
          springTimer=setTimeout(()=>{if(activeDrag)onSpringOpen(lid)},450)
        }
      }else clearSpring()
    }
    row.ondrop=e=>{
      if(!activeDrag||activeDrag.kind==='heading')return
      e.preventDefault()
      const rect=row.getBoundingClientRect()
      const rel=(e.clientY-rect.top)/Math.max(1,rect.height)
      const zone=dropZoneForFolder(rel,isOpen,activeDrag.kind)
      const copy=Boolean(e.altKey)
      const current=activeDrag
      cleanup()
      if(current.kind==='label'&&descendantsOf(state.labels,current.labelId).has(lid))return
      const movingRefs=current.kind==='agent'?current.ids.map(id=>({kind:'agent',id,fromLabel:current.fromById?.[id]??current.fromLabel??null})):[{kind:'label',id:current.labelId}]
      if(zone.intoFolder){
        onReorder({parent:lid,movingRefs,anchorRef:null,pos:zone.pos,removeFromLabel:current.fromLabel||null,copy})
      }else{
        onReorder({parent:parentLabel,movingRefs,anchorRef:{kind:'label',id:lid},pos:zone.mode,removeFromLabel:current.fromLabel||null,copy})
      }
    }
  }

  const tail=host.querySelector('[data-root-tail]')
  if(tail){
    tail.ondragover=e=>{
      if(!activeDrag||activeDrag.kind==='heading')return
      e.preventDefault()
      if(lastDrop!==tail){clearDrop();clearSpring();tail.classList.add('drop-after');lastDrop=tail}
    }
    tail.ondrop=e=>{
      if(!activeDrag||activeDrag.kind==='heading')return
      e.preventDefault()
      const current=activeDrag
      cleanup()
      const movingRefs=current.kind==='agent'?current.ids.map(id=>({kind:'agent',id,fromLabel:current.fromById?.[id]??current.fromLabel??null})):[{kind:'label',id:current.labelId}]
      onReorder({parent:null,movingRefs,anchorRef:null,pos:'end',removeFromLabel:current.fromLabel||null,copy:false})
    }
  }

  const ungr=host.querySelector('[data-unclassify-drop]')
  if(ungr){
    ungr.ondragover=e=>{
      if(!activeDrag||activeDrag.kind!=='agent')return
      e.preventDefault()
      if(lastDrop!==ungr){clearDrop();clearSpring();ungr.classList.add('drop-inside');lastDrop=ungr}
    }
    ungr.ondrop=e=>{
      if(!activeDrag||activeDrag.kind!=='agent')return
      e.preventDefault()
      const ids=activeDrag.ids
      cleanup()
      onUnclassify(ids)
    }
  }
}
