// Une référence est toujours le couple poste et fil. Aucune conversation ni
// donnée de saisie n'entre dans une disposition, même à la restauration.
export const same=(a,b)=>a&&b&&a.id===b.id&&a.post===b.post
export const token=r=>JSON.stringify([r.post,r.id])
export const selection=leaf=>leaf.tabs[leaf.index]
export const activeRef=b=>selection(leaves(b)[b.focus])
export const positions=['left','right','top','bottom','center']
const check=(condition,text='Disposition non reconnue.')=>{if(!condition)throw Error(text)}
const ref=r=>{
  check(r&&typeof r.id==='string'&&r.id.length>0&&r.id.length<=200&&typeof r.post==='string'&&r.post.length<=160&&
    !/[\p{Cc}]/u.test(r.id+r.post))
  return {post:r.post,id:r.id}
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
  return cleanBoard
}
export const serializeBoard=b=>JSON.stringify(checked(b))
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
  return next
}
export function replaceCurrent(b,r){
  const slot=lookup(b,r)
  if(slot)return activate(b,slot.index,slot.tab)
  const next=checked(b)
  const leaf=leaves(next)[b.focus]
  leaf.tabs[leaf.index]=ref(r)
  return next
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
