import { eventReport } from './browser-info.mjs'
import { relayRequest } from './browser-link.mjs'

const noPicture='Capture impossible dans ce mode. Utilisez le mode partagé pour capturer cette application.'
const pageFailed='Affichage direct indisponible. Essayez le mode partagé pour cette application.'
export function directPage({root,link,first,path,current,issues,ready,problem,navigate}){
  const frame=document.createElement('iframe')
  frame.setAttribute('sandbox','allow-scripts')
  frame.setAttribute('allow',"camera 'none'; microphone 'none'; geolocation 'none'; clipboard-read 'none'; clipboard-write 'none'; display-capture 'none'")
  frame.referrerPolicy='no-referrer'
  frame.title='Application du projet en direct'
  const {port1:port,port2}=new MessageChannel()
  const notes=[]
  let started=false,closed=false,capture,attempts=0,pending=0,timeout
  const live=()=>!closed&&current()
  const readyTimer=setTimeout(()=>{if(live())problem(Error(pageFailed))},25000)
  const poll=async()=>{
    while(live()){
      try{
        const {events}=await link.call('events')
        if(!live())return
        for(const update of events)port.postMessage({event:'socket',update})
        attempts=0
      }catch(error){
        if(!live())return
        // Une coupure peut avoir consommé une réponse en attente.
        // Ne pas reconstituer la connexion ou rejouer une écriture.
        if(++attempts>1){problem(error);return}
        await new Promise(resolve=>{timeout=setTimeout(resolve,2400)})
      }
    }
  }
  port.onmessage=async({data:m})=>{
    if(!live()||!m||typeof m!=='object')return
    if(m.event==='ready'){clearTimeout(readyTimer);ready();return}
    if(m.event==='fault'){problem(Error(pageFailed));return}
    if(m.event==='issue'){
      const line=eventReport(m.kind,m.value)
      if(!line||notes.at(-1)===line)return
      notes.push(line)
      if(notes.length>12)notes.shift()
      issues(notes)
      return
    }
    if(m.event==='image'){
      if(capture){
        if(typeof m.src==='string'&&m.src.length<=16000000&&/^data:image\/png;base64,[A-Za-z0-9+/]+=*$/.test(m.src))capture.ok(m.src)
        else capture.fail(Error(noPicture))
      }
      return
    }
    if(m.event==='navigate'){
      if(typeof m.path==='string'&&/^\/(?![\\/])/.test(m.path)&&m.path.length<=4096)navigate(m.path)
      return
    }
    const n=m.n
    if(!Number.isSafeInteger(n)||n<1)return
    if(pending>=12){port.postMessage({n,error:'Trop de requêtes simultanées.'});return}
    pending++
    try{
      const {status,type,data,location}=await link.call(m.action,relayRequest(m))
      if(live())port.postMessage({n,value:{status,type,data,location}})
    }catch{
      if(live())port.postMessage({n,error:'Ressource indisponible dans cette application.'})
    }finally{pending--}
  }
  frame.onload=()=>{
    if(!live())return
    if(started){problem(Error(pageFailed));return}
    started=true
    frame.contentWindow.postMessage({type:'application',base:first.port,path},'*',[port2])
    poll()
  }
  frame.src='./vendor/direct.html'
  root.replaceChildren(frame)
  return {
    picture(){
      if(!live()||capture)throw Error(noPicture)
      return new Promise((ok,fail)=>{
        const id=setTimeout(()=>fail(Error(noPicture)),7500)
        capture={ok,fail,id}
        port.postMessage({event:'capture'})
      }).finally(()=>{clearTimeout(capture.id);capture=null})
    },
    destroy(){
      closed=true
      clearTimeout(readyTimer)
      clearTimeout(timeout)
      port.close()
      frame.remove()
      capture?.fail(Error(noPicture))
    }
  }
}
