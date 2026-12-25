import {readEnvelope} from './envelope.mjs'

const valid=v=>typeof v==='string'&&/^[a-zA-Z0-9._:-]{1,160}$/.test(v)
export function destinationOf(hash){
  const q=new URLSearchParams(hash.slice(1))
  const id=q.get('fil'),post=q.get('poste'),message=Number(q.get('message')),screen=q.get('vue')
  if(!valid(id)||post&&!valid(post)||q.has('message')&&(!Number.isSafeInteger(message)||message<=0))return null
  return {id,post,message:message||null,screen:valid(screen)?screen:null}
}
export function address(id,post,message,screen){
  const url=new URL(location.href)
  url.search=''
  const q=new URLSearchParams({fil:id})
  if(post)q.set('poste',post)
  if(message)q.set('message',message)
  if(screen)q.set('vue',screen)
  url.hash=q.toString()
  return url.href
}
export function rememberPage(id,post,message,screen,replace=false){
  if(!id||location.protocol==='file:')return
  const url=address(id,post,message,screen)
  if(url!==location.href)history[replace?'replaceState':'pushState'](null,'',url)
}
export function preceding(messages,own,before){
  return messages.findLast(m=>(before==null||m.id<before)&&
    (own?m.role==='user'&&!readEnvelope(m.body)&&!m.meta?.inherited:['user','agent','integration'].includes(m.role)))
}
