// Selon la taille du fil et le zoom, le navigateur peut atteindre le bas
// en laissant un pixel entre les hauteurs arrondies et la position réelle.
export const atBottom=host=>host.scrollHeight-host.clientHeight-host.scrollTop<=1

// Conserver les nœuds en place, y compris les sélections, images et journaux
// chargés après le rendu. Comparer le HTML demandé, pas le DOM enrichi.
const views=new WeakMap()
export function updateFeed(host,thread,parts){
  let view=views.get(host)
  if(!view||view.thread!==thread||view.root.parentNode!==host){
    const recent=view?.recent||new Map()
    const saved=recent.get(thread)
    recent.delete(thread)
    if(view&&view.thread!==thread&&view.root.childElementCount<=100){
      recent.set(view.thread,view.root)
      if(recent.size>3)recent.delete(recent.keys().next().value)
    }
    const root=saved||document.createElement('div')
    root.className='transcript'
    host.replaceChildren(root)
    view={thread,root,recent}
    views.set(host,view)
  }
  updateRows(view.root,parts)
}

const contents=new WeakMap()
export function resetRows(root){
  contents.delete(root)
}
export function updateRows(root,parts,prepare){
  const rows=contents.get(root)||new Map()
  const next=new Map()
  for(const [key,html] of parts){
    if(!html)continue
    const row=rows.get(key)
    // L'ouverture est déjà appliquée par le navigateur lors du clic.
    const signature=html.replace(/(<details [^>]*data-collapse="[^"]*")\s+(?:open)?(?=[ >])/g,'$1')
      .replace(/class="(storySay responseText gk-prose|storyWork) fresh/g,'class="$1')
    if(row?.signature===signature){
      next.set(key,row)
      continue
    }
    const template=document.createElement('template')
    template.innerHTML=html
    prepare?.(template.content)
    const nodes=[...template.content.childNodes]
    // Un message envoyé peut porter ensuite une activité qui évolue seule.
    const mine=nodes[0]
    if(row?.mineHTML&&mine?.outerHTML===row.mineHTML)nodes[0]=row.nodes[0]
    if(row&&mine?.matches?.('.storyWork')){
      const previous=row.nodes[0].querySelectorAll('[data-img-file]')
      mine.querySelectorAll('[data-img-file]').forEach((thumb,i)=>{
        const old=previous[i]
        if(old&&old.dataset.imgFile===thumb.dataset.imgFile&&old.dataset.imgName===thumb.dataset.imgName)
          thumb.replaceWith(old)
      })
    }
    next.set(key,{signature,nodes,mineHTML:mine?.matches?.('.mine')?mine.outerHTML:null})
  }
  for(const [key,row] of rows){
    const replacement=next.get(key)
    if(replacement!==row)for(const node of row.nodes){
      if(node!==replacement?.nodes[0])node.remove()
    }
  }
  let after=null
  for(const row of [...next.values()].reverse()){
    for(let i=row.nodes.length-1;i>=0;i--){
      const node=row.nodes[i]
      if(node.nextSibling!==after||node.parentNode!==root)root.insertBefore(node,after)
      after=node
    }
  }
  contents.set(root,next)
}
