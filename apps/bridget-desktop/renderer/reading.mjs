// Une page active peut contenir des actions et des travaux dépliés. Dans la
// zone de lecture, ancrer le texte du message plutôt qu'un nombre de pixels.
const positions=new Map()

function visibleText(el){
  return el.querySelector(':scope > .answer > .responseText,:scope > .responseText,:scope > .mineText')||el
}
const selector='.transcript > [data-message],.tileLine[data-line]'
const messageId=el=>Number(el.dataset.message||el.dataset.line)

export function rememberReading(key,host,earlier=false){
  if(!host?.clientHeight)return
  const y=host.scrollTop
  const end=!earlier&&host.scrollHeight-host.clientHeight-y<=2
  const pos={y,end}
  if(!end){
    const top=host.getBoundingClientRect().top
    const rows=host.querySelectorAll(selector)
    for(let i=0;i<rows.length;i++){
      const el=rows[i]
      if(el.getBoundingClientRect().bottom<=top||!messageId(el))continue
      pos.id=messageId(el)
      pos.dy=visibleText(el).getBoundingClientRect().top-top
      pos.earlier=earlier||rows.length-i>60
      break
    }
  }
  positions.delete(key)
  positions.set(key,pos)
  if(positions.size>64)positions.delete(positions.keys().next().value)
}

export function readingPage(key){
  const pos=positions.get(key)
  return pos?.earlier&&pos.id?{around:pos.id}:{}
}

export function restoreReading(key,host){
  const pos=positions.get(key)
  if(!host?.clientHeight)return
  if(!pos||pos.end){host.scrollTop=host.scrollHeight;return}
  const el=pos.id&&[...host.querySelectorAll(selector)].find(row=>messageId(row)===pos.id)
  host.scrollTop=el?host.scrollTop+visibleText(el).getBoundingClientRect().top-host.getBoundingClientRect().top-pos.dy:pos.y
}

// Le navigateur ancre normalement le haut du passage visible. Quand on lit
// la dernière ligne, c'est elle qui doit rester visible après un changement
// de largeur. Ne pas prendre le déplacement dû à la mise en page pour un geste.
export function followEndOnResize(host){
  let width,height,end=false
  const remember=()=>{end=host.scrollHeight-host.clientHeight-host.scrollTop<=2}
  host.addEventListener('scroll',()=>{
    if(width===host.clientWidth&&height===host.clientHeight)remember()
  },{passive:true})
  new ResizeObserver(()=>{
    if(!host.clientHeight)return
    if(end&&host.clientWidth&&(width!==host.clientWidth||height!==host.clientHeight)){
      host.scrollTop=host.scrollHeight
    }
    width=host.clientWidth
    height=host.clientHeight
    remember()
  }).observe(host)
}
