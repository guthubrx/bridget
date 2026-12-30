import {playFrame} from './preview-frame.mjs'
const status=document.querySelector('[role=status]'),area=document.querySelector('main')
const id=location.hash.slice(1)
if(location.href==='about:blank'&&area?.hidden){
  const source=area.textContent
  area.replaceChildren()
  area.hidden=false
  const close=playFrame(area,source,status,false,false)
  area.firstChild.style.cssText='display:block;width:100%;height:100vh;border:0;background:white'
  window.addEventListener('pagehide',close,{once:true})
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
