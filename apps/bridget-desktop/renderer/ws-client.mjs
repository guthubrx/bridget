// Client WebSocket multiplexé v1 pour le Bureau navigateur.
// Porte événements + commandes RPC + mise à jour des zones sur un seul canal compressé,
// avec découpage 48 Ko, battements au repos uniquement (25 s) et repli transparent HTTP+SSE.

export const WS_PART_BYTES=49152
export const WS_ACK_WINDOW=4
const IDLE_PING_MS=25000
const PONG_TIMEOUT_MS=12000
const RETRY_WS_AFTER_FALLBACK_MS=60000

export function createWsTransport({
  urlFor,
  onEvent,
  onBoot,
  onStateChange,
  onUnauthorized,
  idlePingMs=IDLE_PING_MS,
  pongTimeoutMs=PONG_TIMEOUT_MS,
  partBytes=WS_PART_BYTES,
  WebSocketImpl=globalThis.WebSocket
}={}){
  let ws=null,closed=false,connected=false,everOpened=false
  let lastActivity=Date.now(),pingTimer=null,pongTimer=null,reconnectTimer=null
  let backoff=1200,fallbackUntil=0,reqSeq=0,partSeq=0,lastSeq=0
  const pending=new Map()
  const assembled=new Map()
  const outStreams=new Map()
  let currentStation='',currentZones=[],initialBootParams=null

  const notifyState=live=>{
    if(connected===live)return
    connected=live
    onStateChange?.(live)
  }

  const clearTimers=()=>{
    clearTimeout(pingTimer);pingTimer=null
    clearTimeout(pongTimer);pongTimer=null
  }

  const failPending=reason=>{
    for(const [id,entry] of pending){
      clearTimeout(entry.timer)
      entry.reject(reason)
      pending.delete(id)
    }
  }

  const scheduleIdlePing=()=>{
    clearTimeout(pingTimer)
    pingTimer=null
    if(closed||!ws||ws.readyState!==1)return
    if(typeof document!=='undefined'&&document.hidden)return
    const elapsed=Date.now()-lastActivity
    const wait=Math.max(1000,idlePingMs-elapsed)
    pingTimer=setTimeout(()=>{
      pingTimer=null
      if(closed||!ws||ws.readyState!==1)return
      if(typeof document!=='undefined'&&document.hidden)return
      if(Date.now()-lastActivity<idlePingMs-250){scheduleIdlePing();return}
      sendDirect({t:'ping',ts:Date.now()})
      clearTimeout(pongTimer)
      pongTimer=setTimeout(()=>{
        pongTimer=null
        try{ws?.close(4002,'Timeout pong')}catch{/* fermé */}
      },pongTimeoutMs)
    },wait)
  }

  const markActivity=()=>{
    lastActivity=Date.now()
    clearTimeout(pongTimer)
    pongTimer=null
    scheduleIdlePing()
  }

  const sendDirect=obj=>{
    if(!ws||ws.readyState!==1)return false
    try{
      ws.send(JSON.stringify(obj))
      lastActivity=Date.now()
      scheduleIdlePing()
      return true
    }catch{return false}
  }

  const pumpStream=st=>{
    if(!ws||ws.readyState!==1){outStreams.delete(st.mid);return}
    let sentNow=0
    while(st.nextIdx<st.total&&st.nextIdx-st.ackedIdx<=WS_ACK_WINDOW&&sentNow<WS_ACK_WINDOW){
      const idx=st.nextIdx++
      sendDirect({t:'part',mid:st.mid,idx,total:st.total,data:st.text.slice(idx*partBytes,(idx+1)*partBytes)})
      sentNow++
    }
    if(st.nextIdx>=st.total){
      clearTimeout(st.ackTimer)
      outStreams.delete(st.mid)
      return
    }
    clearTimeout(st.ackTimer)
    st.ackTimer=setTimeout(()=>{
      st.ackedIdx=Math.max(st.ackedIdx,st.nextIdx-1)
      pumpStream(st)
    },2500)
  }

  const sendFrame=obj=>{
    const text=JSON.stringify(obj)
    if(text.length<=partBytes)return sendDirect(obj)
    const mid='c'+(++partSeq)
    const total=Math.ceil(text.length/partBytes)
    const st={mid,text,total,nextIdx:0,ackedIdx:-1,ackTimer:null}
    outStreams.set(mid,st)
    pumpStream(st)
    return true
  }

  const handleParsed=msg=>{
    if(!msg||typeof msg!=='object')return
    markActivity()
    if(msg.t==='pong')return
    if(msg.t==='ack'&&typeof msg.mid==='string'&&Number.isSafeInteger(msg.idx)){
      const st=outStreams.get(msg.mid)
      if(st){
        st.ackedIdx=Math.max(st.ackedIdx,msg.idx)
        clearTimeout(st.ackTimer)
        pumpStream(st)
      }
      return
    }
    if(msg.t==='part'){
      if(typeof msg.mid!=='string'||!Number.isSafeInteger(msg.idx)||!Number.isSafeInteger(msg.total)||
        msg.total<1||msg.total>1024||msg.idx<0||msg.idx>=msg.total||typeof msg.data!=='string')return
      let entry=assembled.get(msg.mid)
      if(!entry){
        if(assembled.size>=16)assembled.delete(assembled.keys().next().value)
        entry={total:msg.total,parts:Array.from({length:msg.total}),received:0}
        assembled.set(msg.mid,entry)
      }
      if(entry.total!==msg.total)return
      if(entry.parts[msg.idx]===undefined){
        entry.parts[msg.idx]=msg.data
        entry.received++
      }
      if((msg.idx+1)%WS_ACK_WINDOW===0||entry.received===entry.total){
        sendDirect({t:'ack',mid:msg.mid,idx:msg.idx})
      }
      if(entry.received===entry.total){
        assembled.delete(msg.mid)
        let inner
        try{inner=JSON.parse(entry.parts.join(''))}catch{return}
        handleParsed(inner)
      }
      return
    }
    if(msg.t==='boot'){
      if(Number.isSafeInteger(msg.seq)&&msg.seq>0)lastSeq=msg.seq
      onBoot?.(msg)
      return
    }
    if(msg.t==='replay'){
      if(Number.isSafeInteger(msg.seq)&&msg.seq>lastSeq)lastSeq=msg.seq
      const missed=Array.isArray(msg.events)?msg.events:[]
      for(const item of missed){
        if(Number.isSafeInteger(item?.seq)&&item.seq>lastSeq)lastSeq=item.seq
        if(item?.data)onEvent?.(item.data)
      }
      onEvent?.({type:'stream-resumed',gap:Boolean(msg.gap),count:missed.length,seq:lastSeq})
      return
    }
    if(msg.t==='ev'){
      if(Number.isSafeInteger(msg.seq)&&msg.seq>lastSeq)lastSeq=msg.seq
      onEvent?.(msg.data)
      return
    }
    if(msg.t==='res'&&typeof msg.id==='string'){
      const entry=pending.get(msg.id)
      if(!entry)return
      pending.delete(msg.id)
      clearTimeout(entry.timer)
      if(msg.status===401){
        entry.reject(Object.assign(Error(msg.error||'Cet appareil n’est plus autorisé.'),{status:401}))
        onUnauthorized?.()
        return
      }
      if(msg.ok)entry.resolve(msg.value)
      else entry.reject(Object.assign(Error(msg.error||'Demande refusée par le poste.'),{status:msg.status||400}))
    }
  }

  const cleanupSocket=()=>{
    clearTimers()
    for(const st of outStreams.values())clearTimeout(st.ackTimer)
    outStreams.clear()
    assembled.clear()
    if(ws){
      ws.onopen=ws.onmessage=ws.onerror=ws.onclose=null
      try{if(ws.readyState===0||ws.readyState===1)ws.close()}catch{/* fermé */}
      ws=null
    }
  }

  const scheduleReconnect=()=>{
    if(closed)return
    clearTimeout(reconnectTimer)
    const waitMs=Math.max(backoff,fallbackUntil>Date.now()?fallbackUntil-Date.now():0)
    backoff=Math.min(20000,Math.round(backoff*1.8))
    reconnectTimer=setTimeout(()=>{
      reconnectTimer=null
      if(!closed&&(typeof document==='undefined'||!document.hidden))connect()
    },waitMs)
  }

  const connect=()=>{
    if(closed||typeof WebSocketImpl!=='function')return false
    if(fallbackUntil>Date.now())return false
    cleanupSocket()
    let target
    const bootParams=initialBootParams
    initialBootParams=null
    const resumeSeq=!bootParams&&everOpened&&lastSeq>0?lastSeq:0
    try{target=urlFor(currentStation,currentZones,bootParams,resumeSeq)}catch{return false}
    let openedThisTry=false
    try{ws=new WebSocketImpl(target)}
    catch{
      fallbackUntil=Date.now()+RETRY_WS_AFTER_FALLBACK_MS
      notifyState(false)
      scheduleReconnect()
      return false
    }
    ws.onopen=()=>{
      openedThisTry=true
      everOpened=true
      backoff=1200
      fallbackUntil=0
      lastActivity=Date.now()
      notifyState(true)
      scheduleIdlePing()
    }
    ws.onmessage=ev=>{
      if(typeof ev.data!=='string')return
      let parsed
      try{parsed=JSON.parse(ev.data)}catch{return}
      handleParsed(parsed)
    }
    ws.onerror=()=>{}
    ws.onclose=ev=>{
      const wasConnected=connected
      cleanupSocket()
      notifyState(false)
      failPending(Object.assign(Error('Réponse interrompue. Vérifiez le résultat dans le Bureau avant de répéter cette action.'),{transportInterrupted:true,wsClosed:true}))
      if(ev?.code===4001){onUnauthorized?.();return}
      if(!openedThisTry&&!everOpened){
        // Proxy ou réseau sans support WebSocket : repli HTTP+SSE pendant 60 s.
        fallbackUntil=Date.now()+RETRY_WS_AFTER_FALLBACK_MS
      }
      if(wasConnected)onEvent?.({type:'stream-disconnected'})
      scheduleReconnect()
    }
    return true
  }

  return {
    isConnected:()=>connected&&ws?.readyState===1,
    isFallbackActive:()=>fallbackUntil>Date.now(),
    start(station='',zones=[],bootParams=null){
      if((station||'')!==currentStation)lastSeq=0
      currentStation=station||''
      currentZones=Array.isArray(zones)?zones.slice(0,4):[]
      initialBootParams=bootParams
      connect()
    },
    setZones(station='',zones=[]){
      if((station||'')!==currentStation)lastSeq=0
      currentStation=station||''
      currentZones=Array.isArray(zones)?zones.slice(0,4):[]
      if(connected&&ws?.readyState===1){
        sendDirect({t:'zones',station:currentStation,zones:currentZones})
      }
    },
    lastSeq:()=>lastSeq,
    request(name,params={},station='',timeoutMs=0){
      if(!connected||ws?.readyState!==1)return Promise.reject(Object.assign(Error('WebSocket indisponible'),{wsUnavailable:true}))
      const id='r'+(++reqSeq)
      return new Promise((resolve,reject)=>{
        const timer=timeoutMs>0?setTimeout(()=>{
          if(!pending.delete(id))return
          reject(Object.assign(Error('Réponse interrompue. Vérifiez le résultat dans le Bureau avant de répéter cette action.'),{transportInterrupted:true,wsTimeout:true}))
        },timeoutMs):null
        pending.set(id,{resolve,reject,timer})
        if(!sendFrame({t:'req',id,name,params,station})){
          pending.delete(id)
          clearTimeout(timer)
          reject(Object.assign(Error('WebSocket indisponible'),{wsUnavailable:true}))
        }
      })
    },
    onVisible(){
      if(closed)return
      if(connected&&ws?.readyState===1)scheduleIdlePing()
      else if(!ws)connect()
    },
    onOnline(){
      if(closed)return
      backoff=1200
      if(!ws)connect()
    },
    stop(){
      closed=true
      clearTimeout(reconnectTimer);reconnectTimer=null
      cleanupSocket()
      notifyState(false)
      failPending(Object.assign(Error('Connexion fermée.'),{wsClosed:true}))
    }
  }
}
