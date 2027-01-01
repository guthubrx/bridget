export function playFrame(area,source,status,chart,dark,onImage,onAsset){
  let channel,assetChannel,timeout,closed=false
  const hasAssets=!chart&&typeof onAsset==='function'
  const inflight=new Map(),queue=[]
  let active=0
  function runQueue(){
    while(!closed&&active<4&&queue.length){
      const next=queue.shift()
      active++
      Promise.resolve().then(()=>onAsset(next.ref))
        .then(next.resolve,()=>next.resolve(null))
        .finally(()=>{active--;runQueue()})
    }
  }
  function fetchAsset(ref){
    if(inflight.has(ref))return inflight.get(ref)
    const promise=new Promise(resolve=>{
      queue.push({ref,resolve})
      runQueue()
    })
    inflight.set(ref,promise)
    return promise
  }
  function onAssetReady(e){
    if(closed||e.source!==frame.contentWindow||e.data!=='bridget-assets-ready')return
    window.removeEventListener('message',onAssetReady)
    if(assetChannel)assetChannel.close()
    const {port1,port2}=new MessageChannel()
    assetChannel=port1
    port1.onmessage=async msg=>{
      if(closed||assetChannel!==port1)return
      const {id,ref}=msg.data||{}
      if(typeof id!=='number'||typeof ref!=='string'||!ref||ref.length>4096)return
      const result=await fetchAsset(ref)
      if(closed||assetChannel!==port1)return
      if(result&&typeof result.mime==='string'&&typeof result.data==='string'){
        port1.postMessage({id,mime:result.mime,data:result.data})
      }else{
        port1.postMessage({id,error:true})
      }
    }
    frame.contentWindow.postMessage('bridget-assets-port','*',[port2])
  }
  function close(){
    closed=true
    clearTimeout(timeout)
    window.removeEventListener('message',onAssetReady)
    channel?.close()
    channel=null
    assetChannel?.close()
    assetChannel=null
    queue.length=0
    inflight.clear()
    frame.remove()
  }
  status.textContent='Ouverture…'
  const frame=document.createElement('iframe')
  frame.title=chart?'Diagramme':'Aperçu HTML'
  if(!chart){frame.style.colorScheme='light';frame.style.background='#fff'}
  frame.referrerPolicy='no-referrer'
  frame.setAttribute('sandbox','allow-scripts')
  frame.setAttribute('allow',"camera 'none'; microphone 'none'; geolocation 'none'; clipboard-read 'none'; clipboard-write 'none'")
  if(hasAssets)window.addEventListener('message',onAssetReady)
  frame.addEventListener('load',()=>{
    if(closed||!frame.isConnected||!frame.contentWindow||channel)return
    const {port1,port2}=new MessageChannel()
    channel=port1
    let sent=false
    port1.onmessage=e=>{
      if(closed||channel!==port1||!frame.isConnected)return
      if(!sent){
        if(e.data!=='document-ready')return
        sent=true
        port1.postMessage({source,dark,exportImage:!!onImage,hasAssets})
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
