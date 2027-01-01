import {readOnStation,browser} from './client.mjs'
import {linkType,documentLimit} from './link-choice.mjs'

function preferredAssetDim(){
  if(!browser)return 0
  const conn=typeof navigator!=='undefined'?navigator.connection:null
  const slow=Boolean(conn?.saveData||['slow-2g','2g','3g'].includes(conn?.effectiveType))
  return slow||typeof window!=='undefined'&&window.innerWidth<=900?1600:0
}
export function assetFetcherFor(r){
  if(!r||r.kind!=='visual'||typeof r.path!=='string'||!/\.html?$/i.test(r.path))return null
  const cache=new Map()
  return (asset,maxDim=preferredAssetDim())=>{
    const key=String(maxDim||0)+'\0'+asset
    if(cache.has(key))return cache.get(key)
    const promise=readOnStation(r.post,'previewAsset',{
      id:r.id,path:r.path,
      ...(r.thread?{thread:r.thread}:{}),
      ...(r.parent?{parent:r.parent}:{}),
      asset,
      ...(maxDim?{maxDim}:{})
    }).catch(()=>null)
    cache.set(key,promise)
    return promise
  }
}

// Une copie choisie ici reste sur cet appareil jusqu'au rechargement du Bureau.
const selected=new Map()
const key=r=>JSON.stringify([r.post,r.id,r.path,r.thread??null,r.parent??null])
export const hasCopy=r=>selected.has(key(r))
export async function fileFor(r){
  const copy=selected.get(key(r))
  if(r.kind==='textCopy'){
    if(!copy)throw Error('Le message contient seulement le chemin du fichier. Pour le lire ici, choisissez une copie sur cet appareil.')
    return copy
  }
  const data=copy||await readOnStation(r.post,'preview',{id:r.id,path:r.path,...(r.thread?{thread:r.thread}:{}),...(r.parent?{parent:r.parent}:{})})
  if(data?.src&&!/^data:image\/(?:png|jpeg|gif|webp);base64,/i.test(data.src))throw Error('Image non reconnue.')
  if(!data||data.path!==r.path)throw Error('Le poste ne confirme pas ce fichier.')
  if(r.kind==='visual'&&data.text!==undefined&&!/\.html?$/i.test(r.path))throw Error('Image non reconnue.')
  if((data.pdf||linkType(r.path)==='pdf')&&(linkType(r.path)!=='pdf'||!data.pdf?.startsWith('JVBERi0')))throw Error('PDF non reconnu.')
  return data
}
export function chooseCopy(r){
  const name=r.path.split('/').pop()
  const input=document.createElement('input')
  input.type='file'
  input.accept='.'+name.split('.').pop()
  return new Promise((resolve,reject)=>{
    input.oncancel=()=>resolve(false)
    input.onchange=async()=>{
      try{
        const file=input.files[0]
        if(!file)return resolve(false)
        if(file.name.normalize()!==name.normalize())throw Error('Choisissez le fichier « '+name+' ».')
        const data={path:r.path,name}
        const type=linkType(name)
        const limit=documentLimit(type)
        if(file.size>limit)throw Error('Choisissez une copie de '+limit/1048576+' Mio au maximum.')
        if(r.kind==='textCopy'){
          try{data.text=new TextDecoder('utf-8',{fatal:true}).decode(await file.arrayBuffer())}
          catch{throw Error('Choisissez un fichier texte en UTF-8.')}
          if(data.text.includes('\0'))throw Error('Choisissez un fichier texte sans données binaires.')
        }else if(type==='html')data.text=await file.text()
        else{
          const base64=await new Promise((ok,fail)=>{
            const reader=new FileReader()
            reader.onerror=()=>fail(Error('Lecture impossible.'))
            reader.onload=()=>ok(reader.result.split(',')[1])
            reader.readAsDataURL(file)
          })
          if(type==='pdf'){
            if(!base64.startsWith('JVBERi0'))throw Error('PDF non reconnu.')
            data.pdf=base64
          }else if(type==='image')data.src='data:image/'+name.split('.').pop().toLowerCase().replace(/^jpg$/,'jpeg')+';base64,'+base64
          else throw Error('Format non reconnu.')
        }
        if(selected.size>=8)selected.delete(selected.keys().next().value)
        selected.set(key(r),data)
        resolve(true)
      }catch(e){reject(e)}
    }
    input.click()
  })
}
