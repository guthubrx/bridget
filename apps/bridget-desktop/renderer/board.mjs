import { safeRelative,isVisual,isTextCopy,isMarkdown,isReportText,formatted } from './code-text.mjs'

// Une référence ne contient que les clés pour rouvrir une vue. Aucun texte ni
// donnée de saisie n'entre dans une disposition, même à la restauration.
export function token(r){
  if(!r.kind)return JSON.stringify([r.post,r.id])
  if(r.kind==='discussion')return JSON.stringify([r.post,r.id,r.kind,r.channel])
  const keys=[r.post,r.id,r.kind,r.path,r.message,r.block,r.event]
  if(r.thread&&['textCopy','file','visual','report'].includes(r.kind))keys.push(r.thread)
  if(r.parent)keys.push(r.parent)
  return JSON.stringify(keys)
}
export const same=(a,b)=>a&&b&&token(a)===token(b)
export const selection=leaf=>leaf.tabs[leaf.index]
export const activeRef=b=>selection(leaves(b)[b.focus])
export const positions=['left','right','top','bottom','center']
const check=(condition,text='Disposition non reconnue.')=>{if(!condition)throw Error(text)}
const ref=r=>{
  check(r&&typeof r.id==='string'&&r.id.length>0&&r.id.length<=200&&typeof r.post==='string'&&r.post.length<=160&&
    !/[\p{Cc}]/u.test(r.id+r.post))
  const item={post:r.post,id:r.id}
  if(r.kind===undefined)return item
  const kind=r.kind
  if(kind==='usage'){
    check(!item.post&&item.id==='usage')
    return {...item,kind}
  }
  if(kind==='visual'||kind==='report'){
    check(typeof r.path==='string'&&safeRelative(r.path.replace(/^\//,'')))
    check(kind==='visual'?isVisual(r.path):formatted(r.path)||r.path.startsWith('/')&&isReportText(r.path))
    if(r.thread!==undefined||kind==='report'||r.parent!==undefined)
      check(typeof r.thread==='string'&&r.thread.length>0&&r.thread.length<=200&&!/\p{Cc}/u.test(r.thread))
    if(r.parent!==undefined)check(typeof r.parent==='string'&&r.parent.startsWith('/')&&isMarkdown(r.parent)&&
      safeRelative(r.parent.slice(1))&&r.path.startsWith('/')&&!isMarkdown(r.path))
    return {...item,kind,path:r.path,...(r.thread?{thread:r.thread}:{}),...(r.parent?{parent:r.parent}:{})}
  }
  if(kind==='textCopy'){
    check(isTextCopy(r.path)&&typeof r.thread==='string'&&r.thread.length>0&&r.thread.length<=200&&!/\p{Cc}/u.test(r.thread))
    return {...item,kind,path:r.path,thread:r.thread}
  }
  if(kind==='file'){
    check(safeRelative(r.path)&&Number.isSafeInteger(r.line)&&r.line>0)
    if(r.thread!==undefined)check(typeof r.thread==='string'&&r.thread.length>0&&r.thread.length<=200&&!/\p{Cc}/u.test(r.thread))
    return {...item,kind,path:r.path,line:r.line,...(r.thread?{thread:r.thread}:{})}
  }
  if(kind==='diff'||kind==='browser')return {...item,kind}
  if(kind==='discussion'){
    check(typeof r.channel==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(r.channel))
    const title=typeof r.title==='string'?r.title.trim().replace(/[\p{Cc}\p{Cf}]/gu,' ').slice(0,120):''
    return {...item,kind,channel:r.channel,...(title?{title}:{})}
  }
  check(['html','mermaid'].includes(kind)&&Number.isSafeInteger(r.message)&&r.message>0)
  if(kind==='html'&&Number.isSafeInteger(r.event)&&r.event>0)return {...item,kind,message:r.message,event:r.event}
  check(Number.isSafeInteger(r.block)&&r.block>=0&&r.block<1000)
  return {...item,kind,message:r.message,block:r.block}
}
const pane=r=>({tabs:[ref(r)],index:0})
export const single=r=>({root:pane(r),focus:0})
function collect(node,out){
  if(node.tabs)out.push(node)
  else {collect(node.first,out);collect(node.second,out)}
  return out
}
export const leaves=b=>collect(b.root,[])
const validIndex=(i,array)=>Number.isInteger(i)&&i>=0&&i<array.length
const checked=b=>{
  const seen=new Set()
  let count=0
  function clean(n,depth=0){
    check(n&&depth<=3)
    if(Array.isArray(n.tabs)){
      check(++count<=4,'On peut ouvrir quatre zones. Déposez ce fil au centre pour en faire un onglet.')
      check(validIndex(n.index,n.tabs)&&n.tabs.length<=12,'Cette zone garde jusqu’à douze onglets.')
      const tabs=n.tabs.map(row=>{
        const item=ref(row),key=token(item)
        check(!seen.has(key))
        seen.add(key)
        return item
      })
      return {tabs,index:n.index}
    }
    check(['x','y'].includes(n.axis)&&Number.isFinite(n.ratio)&&n.ratio>=25&&n.ratio<=75)
    return {axis:n.axis,ratio:n.ratio,first:clean(n.first,depth+1),second:clean(n.second,depth+1)}
  }
  const cleanBoard={root:clean(b.root),focus:b.focus}
  check(validIndex(b.focus,leaves(cleanBoard)))
  check(leaves(cleanBoard).some(p=>p.tabs.some(t=>!t.kind)),'Gardez une conversation ouverte pour le brouillon.')
  return cleanBoard
}
export const serializeBoard=b=>{
  const data=JSON.stringify(checked(b))
  check(data.length<=64000,'La disposition contient trop de chemins. Fermez un onglet.')
  return data
}
export function parseBoard(raw){
  if(typeof raw!=='string'||raw.length>64000)return null
  try{return checked(JSON.parse(raw))}catch{return null}
}
function rewrite(node,target,value){
  if(node===target)return value
  if(node.tabs)return node
  const first=rewrite(node.first,target,value)
  const second=rewrite(node.second,target,value)
  return first&&second?{...node,first,second}:first||second
}
export function lookup(b,r){
  const areas=leaves(b)
  for(const [index,leaf] of areas.entries()){
    const tab=leaf.tabs.findIndex(t=>same(t,r))
    if(tab!==-1)return {index,tab}
  }
  return null
}
export function activate(b,index,tab){
  const next=checked(b)
  const leaf=leaves(next)[index]
  check(leaf)
  if(tab!=null){check(validIndex(tab,leaf.tabs));leaf.index=tab}
  next.focus=index
  return next
}
function pop(b,leaf,tab){
  check(leaf&&validIndex(tab,leaf.tabs))
  if(leaf.tabs.length>1){
    leaf.tabs.splice(tab,1)
    if(leaf.index>tab||leaf.index===leaf.tabs.length)leaf.index--
  }else{
    check(b.root!==leaf,'Gardez le dernier fil ouvert.')
    b.root=rewrite(b.root,leaf,null)
  }
}
export function remove(b,index,tab){
  const next=checked(b),list=leaves(next)
  const active=list[next.focus]
  pop(next,list[index],tab)
  const rest=leaves(next)
  next.focus=rest.includes(active)?rest.indexOf(active):Math.min(index,rest.length-1)
  return checked(next)
}
export function replaceCurrent(b,r){
  const slot=lookup(b,r)
  if(slot)return activate(b,slot.index,slot.tab)
  const next=checked(b)
  const leaf=leaves(next)[b.focus]
  leaf.tabs[leaf.index]=ref(r)
  return next
}
// Un clic dans la colonne de gauche choisit toujours un fil. Garder le
// document au premier plan uniquement lors de la restauration de la grille.
export function openThread(b,r,previous,preserve=false){
  if(!b)return single(r)
  if(!activeRef(b).kind)return replaceCurrent(b,r)
  if(lookup(b,r))return preserve?b:replaceCurrent(b,r)
  let writer=previous&&lookup(b,previous)
  if(!writer){
    const chats=leaves(b).flatMap((leaf,index)=>leaf.tabs.map((tab,t)=>({ref:tab,index,tab:t}))).filter(v=>!v.ref.kind)
    writer=chats.find(v=>v.ref.post===r.post)||chats[0]
  }
  return replaceCurrent(activate(b,writer.index,writer.tab),r)
}
export function place(b,r,index,side){
  const next=checked(b)
  const list=leaves(next),dest=list[index]
  check(dest&&positions.includes(side))
  const previous=lookup(next,r)
  if(previous){
    if(previous.index===index&&(side==='center'||dest.tabs.length===1))return activate(b,index,previous.tab)
    pop(next,list[previous.index],previous.tab)
  }
  let created=dest
  if(side==='center'){
    dest.tabs.push(ref(r))
    dest.index=dest.tabs.length-1
  }else{
    created=pane(r)
    const [first,second]=['left','top'].includes(side)?[created,dest]:[dest,created]
    next.root=rewrite(next.root,dest,{axis:['left','right'].includes(side)?'x':'y',ratio:50,first,second})
  }
  next.focus=leaves(next).indexOf(created)
  check(leaves(next).length<=4,'La mosaïque accepte quatre zones. Ajoutez un onglet au centre.')
  return checked(next)
}
export function resize(b,path,ratio){
  const next=checked(b)
  check(/^[01]{0,2}$/.test(path)&&Number.isFinite(ratio))
  const split=[...path].reduce((n,i)=>n?.[i==='0'?'first':'second'],next.root)
  check(split?.axis)
  split.ratio=Math.min(75,Math.max(25,Math.round(ratio*10)/10))
  return next
}
export function neighbour(b,side){
  const cells=[]
  function visit(n,x,y,w,h){
    if(n.tabs){cells.push({x:x+w/2,y:y+h/2,w,h});return}
    const u=n.axis==='x',r=n.ratio/100
    visit(n.first,x,y,u?w*r:w,u?h:h*r)
    visit(n.second,x+(u?w*r:0),y+(u?0:h*r),u?w*(1-r):w,u?h:h*(1-r))
  }
  visit(b.root,0,0,1,1)
  const src=cells[b.focus],horizontal=['left','right'].includes(side)
  const sign=['left','up'].includes(side)?-1:1
  let best=b.focus,score=Infinity
  for(const [i,p] of cells.entries()){
    const distance=sign*(horizontal?p.x-src.x:p.y-src.y)
    const length=horizontal?p.w+src.w:p.h+src.h
    const offset=Math.abs(horizontal?p.y-src.y:p.x-src.x)
    if(distance<length/2-.0001)continue
    const cost=distance-length/2+offset
    if(cost<score){score=cost;best=i}
  }
  return best
}
