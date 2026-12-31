// Barre de recherche instantanee dans le fil ouvert (Cmd+F / Ctrl+F) avec compteur et navigation.
// Surligne uniquement les noeuds texte du fil et restaure le DOM exact a la fermeture.
import { $, all, state as s, icon, register } from './ui.mjs'

let bar=null,hits=[],currentIdx=-1

function clearHighlights(){
  const root=$('.feed .transcript')||$('.feed')
  if(root){
    for(const mark of all('mark.tfHit',root)){
      const parent=mark.parentNode
      if(!parent)continue
      parent.replaceChild(document.createTextNode(mark.textContent||''),mark)
      parent.normalize()
    }
  }
  hits=[]
  currentIdx=-1
}

function collectHighlights(query){
  clearHighlights()
  const q=String(query||'').trim()
  if(!q)return 0
  const root=$('.feed .transcript')||$('.feed')
  if(!root)return 0
  const needle=q.toLocaleLowerCase()
  const walker=document.createTreeWalker(root,NodeFilter.SHOW_TEXT,{
    acceptNode(node){
      if(!node.nodeValue||!node.nodeValue.trim())return NodeFilter.FILTER_REJECT
      const p=node.parentElement
      if(!p||p.closest('button,script,style,textarea,input,.threadFindBar'))return NodeFilter.FILTER_REJECT
      return node.nodeValue.toLocaleLowerCase().includes(needle)?NodeFilter.FILTER_ACCEPT:NodeFilter.FILTER_SKIP
    }
  })
  const nodes=[]
  let n
  while((n=walker.nextNode())&&nodes.length<400)nodes.push(n)
  for(const textNode of nodes){
    const raw=textNode.nodeValue
    const low=raw.toLocaleLowerCase()
    let pos=0,idx=low.indexOf(needle,pos)
    if(idx<0)continue
    const frag=document.createDocumentFragment()
    while(idx>=0&&hits.length<500){
      if(idx>pos)frag.append(document.createTextNode(raw.slice(pos,idx)))
      const mark=document.createElement('mark')
      mark.className='tfHit'
      mark.textContent=raw.slice(idx,idx+needle.length)
      frag.append(mark)
      hits.push(mark)
      pos=idx+needle.length
      idx=low.indexOf(needle,pos)
    }
    if(pos<raw.length)frag.append(document.createTextNode(raw.slice(pos)))
    textNode.parentNode?.replaceChild(frag,textNode)
  }
  return hits.length
}

function updateCounter(){
  if(!bar)return
  const countEl=$('.tfCount',bar)
  const q=$('.tfInput',bar)?.value.trim()||''
  if(!q){countEl.textContent='';return}
  countEl.textContent=hits.length?(currentIdx+1)+' / '+hits.length:'Aucun résultat'
}

function focusHit(nextIdx){
  if(!hits.length){currentIdx=-1;updateCounter();return}
  if(currentIdx>=0&&hits[currentIdx])hits[currentIdx].classList.remove('isCurrent')
  currentIdx=((nextIdx%hits.length)+hits.length)%hits.length
  const el=hits[currentIdx]
  el.classList.add('isCurrent')
  el.scrollIntoView({block:'center',behavior:'smooth'})
  updateCounter()
}

export function closeThreadFind(){
  clearHighlights()
  if(bar){bar.remove();bar=null}
}

export function openThreadFind(){
  if(s.settingsOpen||s.screen||$('#modal'))return
  const host=$('.chat')
  if(!host||!s.f)return
  if(!bar||!bar.isConnected){
    bar=document.createElement('div')
    bar.className='threadFindBar'
    bar.setAttribute('role','search')
    bar.setAttribute('aria-label','Rechercher dans ce fil')
    bar.innerHTML=icon('Search',14)+
      '<input type="search" class="tfInput" placeholder="Chercher dans ce fil…" autocomplete="off" aria-label="Texte à chercher dans ce fil">'+
      '<span class="tfCount" aria-live="polite"></span>'+
      '<button type="button" class="bt ico small" data-tf="prev" aria-label="Occurrence précédente" data-tip="Précédent (Maj + Entrée)">'+icon('ChevronUp',14)+'</button>'+
      '<button type="button" class="bt ico small" data-tf="next" aria-label="Occurrence suivante" data-tip="Suivant (Entrée)">'+icon('ChevronDown',14)+'</button>'+
      '<button type="button" class="bt ico small" data-tf="close" aria-label="Fermer la recherche" data-tip="Fermer (Échap)">'+icon('X',14)+'</button>'
    host.prepend(bar)
    const field=$('.tfInput',bar)
    field.oninput=()=>{
      collectHighlights(field.value)
      if(hits.length)focusHit(0)
      else updateCounter()
    }
    field.onkeydown=e=>{
      if(e.key==='Escape'){e.preventDefault();closeThreadFind();$('#msg')?.focus();return}
      if(e.key==='Enter'){e.preventDefault();if(hits.length)focusHit(currentIdx+(e.shiftKey?-1:1))}
    }
    bar.onclick=e=>{
      const btn=e.target.closest('[data-tf]')
      if(!btn)return
      const act=btn.dataset.tf
      if(act==='close'){closeThreadFind();$('#msg')?.focus()}
      else if(act==='prev'&&hits.length)focusHit(currentIdx-1)
      else if(act==='next'&&hits.length)focusHit(currentIdx+1)
    }
  }
  const field=$('.tfInput',bar)
  field.focus()
  field.select()
}

export function startThreadFind(){
  register({threadFind:openThreadFind,closeThreadFind})
  document.addEventListener('keydown',e=>{
    if(e.defaultPrevented||e.isComposing)return
    if((e.metaKey||e.ctrlKey)&&!e.altKey&&!e.shiftKey&&e.key.toLowerCase()==='f'){
      if(s.settingsOpen||s.screen||$('#modal')||!s.f)return
      if(e.target?.closest?.('#terminal,.xterm'))return
      e.preventDefault()
      openThreadFind()
    }
  })
}
