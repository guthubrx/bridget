import {playFrame} from './preview-frame.mjs'
const status=document.querySelector('[role=status]'),area=document.querySelector('main')
const id=location.hash.slice(1)
function channelAssets(channelId){
  if(!channelId||!/^[a-f0-9-]{36}$/.test(channelId)||typeof BroadcastChannel!=='function')return {onAsset:undefined,close:()=>{}}
  const bc=new BroadcastChannel('doc-assets-'+channelId)
  const pending=new Map()
  let seq=0
  bc.onmessage=({data})=>{
    if(!data||data.kind!=='res')return
    const resolve=pending.get(data.id)
    if(!resolve)return
    pending.delete(data.id)
    resolve(data.error?null:{mime:data.mime,data:data.data})
  }
  const onAsset=ref=>new Promise(resolve=>{
    const reqId=++seq
    const timer=setTimeout(()=>{if(pending.delete(reqId))resolve(null)},20000)
    pending.set(reqId,val=>{clearTimeout(timer);resolve(val)})
    bc.postMessage({kind:'get',id:reqId,ref})
  })
  const close=()=>{
    for(const resolve of pending.values())resolve(null)
    pending.clear()
    try{bc.postMessage({kind:'close'})}catch{}
    bc.close()
  }
  return {onAsset,close}
}
if(location.href==='about:blank'&&area?.hidden){
  const source=area.textContent
  const {onAsset,close:closeAssets}=channelAssets(area.dataset.assets)
  area.replaceChildren()
  area.hidden=false
  const close=playFrame(area,source,status,false,false,undefined,onAsset)
  area.firstChild.style.cssText='display:block;width:100%;height:100vh;border:0;background:white'
  window.addEventListener('pagehide',()=>{close();closeAssets()},{once:true})
}else if(/^[a-f0-9-]{36}$/.test(id)){
  history.replaceState(null,'',location.pathname)
  const channel=new BroadcastChannel('document-'+id)
  const timer=setTimeout(()=>{channel.close();status.textContent='Rouvrez le document depuis le fil.'},30000)
  channel.onmessage=({data})=>{
    clearTimeout(timer);channel.close()
    status.textContent=''
    if(data.error){status.textContent=data.error;return}
    document.title=data.name
    if(data.type==='html')playFrame(area,data.text,status,false,false)
    else if(data.type==='image'){
      const img=new Image()
      img.alt=data.name;img.src=data.src
      area.append(img)
    }else if(data.type==='pdf'){
      const bytes=Uint8Array.from(atob(data.pdf),c=>c.charCodeAt(0))
      location.replace(URL.createObjectURL(new Blob([bytes],{type:'application/pdf'})))
    }else{
      const pre=document.createElement('pre');pre.textContent=data.text;area.append(pre)
    }
  }
  channel.postMessage('ready')
}else status.textContent='Ouvrez ce document depuis le fil.'
