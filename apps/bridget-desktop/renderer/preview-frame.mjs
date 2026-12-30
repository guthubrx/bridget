export function playFrame(area,source,status,chart,dark,onImage){
  let channel,timeout
  function close(){
    clearTimeout(timeout)
    channel?.close()
    channel=null
    frame.remove()
  }
  status.textContent='Ouverture…'
  const frame=document.createElement('iframe')
  frame.title=chart?'Diagramme':'Aperçu HTML'
  if(!chart){frame.style.colorScheme='light';frame.style.background='#fff'}
  frame.referrerPolicy='no-referrer'
  frame.setAttribute('sandbox','allow-scripts')
  frame.setAttribute('allow',"camera 'none'; microphone 'none'; geolocation 'none'; clipboard-read 'none'; clipboard-write 'none'")
  frame.addEventListener('load',()=>{
    if(!frame.isConnected||!frame.contentWindow||channel)return
    const {port1,port2}=new MessageChannel()
    channel=port1
    let sent=false
    port1.onmessage=e=>{
      if(channel!==port1||!frame.isConnected)return
      if(!sent){
        if(e.data!=='document-ready')return
        sent=true
        port1.postMessage({source,dark,exportImage:!!onImage})
        return
      }
      if(chart&&onImage&&typeof e.data?.image==='string'){
        onImage(e.data.image)
        return
      }
      clearTimeout(timeout)
      status.textContent=e.data==='ready'?'':'Vérifiez la syntaxe du diagramme dans la source.'
      if(e.data!=='ready')onImage?.(null)
      port1.close()
    }
    frame.contentWindow.postMessage('start-preview','*',[port2])
  },{once:true})
  frame.src=new URL(chart?'./vendor/diagram.html':'./render.html',import.meta.url).href
  area.append(frame)
  timeout=setTimeout(()=>{
    close()
    status.textContent='Aperçu indisponible. La source reste accessible.'
    onImage?.(null)
  },10000)
  return close
}
