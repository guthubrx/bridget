// Le rappel n'occupe aucune place dans l'historique. Ainsi les ancres de lecture,
// les commandes du message et la position de fin de fil restent inchangées.
const pins=new WeakMap()

export function pinQuestion(feed){
  const root=feed.querySelector('.transcript')
  let pin=pins.get(feed)
  if(pin?.root!==root){
    pin?.release()
    pins.delete(feed)
    if(!root)return
    pin=createPin(feed,root)
    pins.set(feed,pin)
  }
  pin.refresh()
}

function createPin(feed,root){
  const slot=document.createElement('div')
  slot.className='questionPin'
  slot.innerHTML='<div class="questionDock"><div class="questionPreview">'+
    '<div class="questionText"></div><div class="bubbleMeta">'+
    '<button type="button" class="bt small" aria-expanded="false">Déplier</button>'+
    '</div></div></div>'
  const dock=slot.firstElementChild
  const text=slot.querySelector('.questionText')
  const toggle=slot.querySelector('button')
  root.prepend(slot)
  let questions=[],current,compactHeight=0,raf=0,needMeasure=false

  function expand(open){
    const wasOpen=dock.classList.contains('expanded')
    if(wasOpen===open)return
    dock.classList.toggle('expanded',open)
    toggle.setAttribute('aria-expanded',String(open))
    toggle.textContent=open?'Réduire':'Déplier'
    if(!open&&text.scrollTop)text.scrollTop=0
  }
  toggle.addEventListener('click',()=>expand(!dock.classList.contains('expanded')))

  function measure(){
    const open=dock.classList.contains('expanded')
    if(open)dock.classList.remove('expanded')
    const fits=text.scrollHeight<=text.clientHeight+1
    compactHeight=dock.offsetHeight
    toggle.hidden=fits
    if(open&&!fits)dock.classList.add('expanded')
    else if(open){
      toggle.setAttribute('aria-expanded','false')
      toggle.textContent='Déplier'
      if(text.scrollTop)text.scrollTop=0
    }
  }

  function show(source){
    if(source.dataset.message!==current?.dataset.message)expand(false)
    current=source
    text.parentElement.querySelector('.mailSender')?.remove()
    const sender=source.querySelector('.mailSender')
    if(sender)text.before(sender.cloneNode(true))
    // Reprendre uniquement le contenu lisible. Ne pas dupliquer les images,
    // les liens interactifs ou les identifiants des commandes du message.
    text.textContent=source.querySelector('.mineText')?.textContent||
      [...source.querySelectorAll('[data-img-name],.filesInMessage>*,.refOpen')].map(el=>el.dataset.imgName||el.textContent).join(' · ')
    const meta=source.querySelectorAll('.jobLine,time.msgTime')
    toggle.parentElement.replaceChildren(toggle,...Array.from(meta,el=>el.cloneNode(true)))
    toggle.parentElement.querySelector('[role="status"]')?.removeAttribute('role')
    measure()
  }

  function sync(){
    raf=0
    if(!root.isConnected)return
    if(needMeasure){
      needMeasure=false
      if(current)measure()
    }
    if(!questions.length){
      slot.classList.remove('pinned')
      expand(false)
      return
    }
    const top=feed.getBoundingClientRect().top
    // Dernière demande passée au-dessus de la zone de lecture, même après
    // un saut dans l'historique ou un défilement en sens inverse.
    let lo=0,hi=questions.length
    while(lo<hi){
      const mid=(lo+hi)>>1
      if(questions[mid].getBoundingClientRect().top<=top)lo=mid+1
      else hi=mid
    }
    const source=questions[lo-1]
    if(source&&source!==current)show(source)
    const visible=source&&text.textContent&&source.getBoundingClientRect().bottom<=top+compactHeight&&
      (!questions[lo]||questions[lo].getBoundingClientRect().top>top+dock.offsetHeight)
    slot.classList.toggle('pinned',Boolean(visible))
    if(!visible)expand(false)
  }
  function schedule(remeasure=false){
    if(remeasure)needMeasure=true
    if(!raf)raf=requestAnimationFrame(sync)
  }
  const resize=new ResizeObserver(entries=>{
    schedule(Boolean(current&&entries.some(entry=>entry.target===feed)))
  })
  resize.observe(feed)
  resize.observe(root)
  const onScroll=()=>schedule(false)
  feed.addEventListener('scroll',onScroll,{passive:true})
  return {
    root,
    refresh(){
      questions=root.querySelectorAll(':scope > .mine[data-message]')
      schedule(false)
    },
    release(){
      if(raf){cancelAnimationFrame(raf);raf=0}
      resize.disconnect()
      feed.removeEventListener('scroll',onScroll)
      slot.remove()
    }
  }
}
