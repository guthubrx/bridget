import {createHash,randomUUID} from 'node:crypto'
import {scanSecrets} from '../renderer/secret-text.mjs'
import {requireThat} from './validation.mjs'

// Les références ne conservent ni commande, ni sortie. La relecture passe
// par la même source contrôlée et doit retrouver exactement la même version.
const refs=new WeakMap()
const fingerprint=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex')
export function reference(owner,scope,route,fields){
  let map=refs.get(owner)
  if(!map)refs.set(owner,map=new Map())
  if(map.size>=4096)map.delete(map.keys().next().value)
  const ref=randomUUID()
  map.set(ref,{scope,route,hash:fingerprint(fields)})
  return ref
}
export function lookup(owner,scope,ref){
  const found=refs.get(owner)?.get(ref)
  requireThat(found&&found.scope===scope,'Cette étape a expiré. Rouvrez le fil.')
  return found
}
export function portion(data,offset=0){
  requireThat(Number.isSafeInteger(offset)&&offset>=0,'Position de lecture invalide.')
  let left=131072,skip=offset,used=0
  const result={next:null}
  for(const [key,value] of Object.entries(data)){
    if(typeof value!=='string')continue
    if(skip>=value.length){skip-=value.length;continue}
    requireThat(!skip||!/[\uDC00-\uDFFF]/u.test(value[skip]),'Position de lecture invalide.')
    const bytes=Buffer.allocUnsafe(Math.min(left,(value.length-skip)*3))
    const {written}=new TextEncoder().encodeInto(value.slice(skip,skip+left+1),bytes)
    const text=bytes.subarray(0,written).toString()
    if(text)result[key]=text
    used+=text.length
    left-=Buffer.byteLength(text)
    if(skip+text.length<value.length){skip=0;result.next=offset+used;break}
    skip=0
  }
  requireThat(!skip,'Cette portion n’est plus disponible.')
  return result
}
export function readReference(found,fields,offset){
  if(!fields||found.hash!==fingerprint(fields))return {expired:true,notice:'Résultat expiré.',next:null}
  return portion(fields,offset)
}
const safe=(v,options)=>typeof v==='string'&&v?scanSecrets(v,options).text:undefined
export function publishedFields(step,options){
  if(!step||step.private||step.expired)return
  const input=safe(step.command??step.input,options),output=safe(step.output,options),diff=safe(step.diff,options)
  if(!input&&!output&&!diff)return
  const notice=step.partial?'Extrait publié.':output===undefined&&!diff?
    (step.output===''?'Sortie vide.':'Sortie non publiée.'):undefined
  return {input,output,diff,notice}
}
export function changeInfo(step){
  const path=step?.path
  if(typeof path!=='string'||!path||path.length>500||!step.revision||safe(path)!==path)return
  const info={path,version:fingerprint([path,step.revision]),change:['rename','delete','binary'].includes(step.change)?step.change:'edit'}
  if(typeof step.diff==='string'&&!step.partial&&info.change!=='binary'){
    let added=0,removed=0,hunk=false
    for(const line of step.diff.split('\n')){
      if(line.startsWith('@@ '))hunk=true
      else if(hunk&&line.startsWith('+'))added++
      else if(hunk&&line.startsWith('-'))removed++
    }
    if(hunk)Object.assign(info,{added,removed})
  }
  return info
}

// Pour les missions, l'adaptateur a déjà filtré les événements publics.
// Réutiliser la vérification parent/enfant y compris à chaque page de sortie.
export async function missionPage(owner,scope,query,read,route={}){
  const found=query.detail?lookup(owner,scope,query.detail):null
  const page=await read(found?.route||query)
  const fields=e=>publishedFields({input:e.input||(/command/.test(e.kind)?e.text:undefined),
    output:e.type==='file'?undefined:e.output,diff:e.type==='file'?e.output:undefined,partial:e.partial})
  if(found){
    const row=page.events?.find(e=>e.seq===found.route.from)
    return readReference(found,row&&fields(row),query.offset)
  }
  const compact=list=>list?.map(e=>{
    if(e.type==='question'||e.type==='note')return e
    const {input:_input,output:_output,...row}=e
    const data=fields(e)
    row.text=safe(e.text)?.slice(0,160)||'Outil'
    if(!Number.isSafeInteger(e.seq)&&data)row.unavailable=true
    if(data&&Number.isSafeInteger(e.seq)){
      row.detailRef=reference(owner,scope,{...route,id:query.id,parent:query.parent,mission:query.mission,job:query.job,from:e.seq},data)
      if(data.diff)row.file=changeInfo({path:e.text,revision:fingerprint(data),diff:data.diff,partial:e.partial,change:e.change})
    }
    return row
  })
  return {...page,events:compact(page.events),...(page.recent?{recent:{...page.recent,events:compact(page.recent.events)}}:{})}
}
