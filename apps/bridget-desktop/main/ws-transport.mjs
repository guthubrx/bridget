import * as wsModule from './vendor/ws/wrapper.mjs'
import guard from './vendor/http-guard-kit.cjs'
import { uuid } from './validation.mjs'

const WebSocketServer=wsModule.WebSocketServer||wsModule.default?.WebSocketServer||null

export const WS_PART_BYTES=49152
export const WS_ACK_WINDOW=4
export const WS_REPLAY_BUFFER=200
const WS_IDLE_TIMEOUT_MS=95000
const WS_MAX_ASSEMBLED_BYTES=18*1024*1024

function rejectUpgrade(socket,status,reason){
  try{
    if(!socket.destroyed){
      socket.write(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
      socket.destroy()
    }
  }catch{try{socket.destroy()}catch{/* fermé */}}
}

function errorText(error){
  if(error?.code==='ERR_SQLITE_ERROR'||error?.syscall||error?.name==='TypeError'||error?.name==='SyntaxError')
    return 'Lecture ou enregistrement impossible sur ce poste. Vérifiez son état et le reçu avant de poursuivre.'
  return String(error?.message||'La commande a échoué.').slice(0,2000)
}

export function attachWebSocketPortal({server,origin,devices,invoke,subscribe,limit,requireSSO=true,base='/bureau/',idleTimeoutMs=WS_IDLE_TIMEOUT_MS,partBytes=WS_PART_BYTES}){
  if(typeof WebSocketServer!=='function')return null
  const wss=new WebSocketServer({
    noServer:true,
    maxPayload:WS_MAX_ASSEMBLED_BYTES,
    perMessageDeflate:{
      threshold:512,
      zlibDeflateOptions:{level:3,windowBits:12},
      zlibInflateOptions:{windowBits:12},
      clientNoContextTakeover:false,
      serverNoContextTakeover:false,
      clientMaxWindowBits:12,
      serverMaxWindowBits:12
    }
  })
  const sockets=new Set()
  // Tampon circulaire par poste pour rejouer sans trou les micro-coupures reseau (1 trame delta).
  const replayState=new Map()
  const scopeOf=stationParam=>{
    const key=stationParam||''
    let st=replayState.get(key)
    if(!st){st={seq:0,items:[]};replayState.set(key,st)}
    return st
  }
  const recordEvent=(stationParam,event)=>{
    const st=scopeOf(stationParam)
    const seq=++st.seq
    st.items.push({seq,data:event})
    if(st.items.length>WS_REPLAY_BUFFER)st.items.shift()
    return seq
  }
  const missedSince=(stationParam,sinceSeq)=>{
    const st=scopeOf(stationParam)
    if(!Number.isSafeInteger(sinceSeq)||sinceSeq<=0||sinceSeq>st.seq)return {gap:true,seq:st.seq,events:[]}
    if(sinceSeq===st.seq)return {gap:false,seq:st.seq,events:[]}
    const oldest=st.items.length?st.items[0].seq:st.seq+1
    if(sinceSeq<oldest-1)return {gap:true,seq:st.seq,events:[]}
    return {gap:false,seq:st.seq,events:st.items.filter(item=>item.seq>sinceSeq)}
  }

  server.on('close',()=>{
    for(const closeFn of Array.from(sockets))closeFn(true)
    sockets.clear()
    try{wss.close()}catch{/* fermé */}
  })

  server.on('upgrade',async(req,socket,head)=>{
    try{
      if(!server.listening){rejectUpgrade(socket,503,'Service Unavailable');return}
      const rawUrl=String(req.url||'')
      if(!rawUrl.startsWith(base+'ws'))return rejectUpgrade(socket,404,'Not Found')
      const suffix=rawUrl.slice((base+'ws').length)
      if(suffix&&!suffix.startsWith('?'))return rejectUpgrade(socket,404,'Not Found')
      if(typeof subscribe!=='function')return rejectUpgrade(socket,404,'Not Found')

      const principal=requireSSO?req.headers['x-authenticated-sub']:'private-device'
      if(!principal||typeof principal!=='string'||principal.length>512)return rejectUpgrade(socket,403,'Forbidden')

      const headers=req.headers
      if(headers.origin!==origin||headers['sec-fetch-site']&&headers['sec-fetch-site']!=='same-origin'||
        !guard.ecritureAutorisee({methode:'POST',origine:headers.origin,secFetchSite:headers['sec-fetch-site']},[origin],{exigerOrigine:true})){
        return rejectUpgrade(socket,403,'Forbidden')
      }

      const deviceId=devices.lookup(headers,principal,null,true)
      if(!deviceId)return rejectUpgrade(socket,401,'Unauthorized')

      try{await limit('flux',deviceId,40)}
      catch(error){
        const st=error?.status||error?.statutHttp||429
        return rejectUpgrade(socket,st===429?429:403,st===429?'Too Many Requests':'Forbidden')
      }

      const query=new URLSearchParams(suffix.startsWith('?')?suffix.slice(1):'')
      const initialStation=query.get('station')||''
      const initialZones=(query.get('zones')||'').split(',').filter(Boolean)
      const bootstrap=query.get('bootstrap')==='1'
      const sinceRevision=query.get('sinceRevision')||''
      const bootThread=query.get('thread')||''
      const excludeArchived=query.get('excludeArchived')==='1'
      const rawSinceSeq=Number(query.get('sinceSeq')||0)
      const sinceSeq=Number.isSafeInteger(rawSinceSeq)&&rawSinceSeq>0?rawSinceSeq:0

      wss.handleUpgrade(req,socket,head,ws=>{
        handleConnection({ws,req,headers,principal,deviceId,initialStation,initialZones,bootstrap,sinceRevision,bootThread,excludeArchived,sinceSeq})
      })
    }catch{
      rejectUpgrade(socket,400,'Bad Request')
    }
  })

  function handleConnection({ws,headers,principal,deviceId,initialStation,initialZones,bootstrap=false,sinceRevision='',bootThread='',excludeArchived=false,sinceSeq=0}){
    let closed=false,lastActivity=Date.now(),unsubscribe=null,partSeq=0
    const assembled=new Map()
    const outStreams=new Map()

    const closeConn=(destroy=false,code=1000,reason='')=>{
      if(closed)return
      closed=true
      sockets.delete(closeConn)
      clearInterval(watchdog)
      for(const st of outStreams.values())clearTimeout(st.ackTimer)
      outStreams.clear()
      assembled.clear()
      const unsub=unsubscribe
      unsubscribe=null
      unsub?.()
      try{
        if(destroy)ws.terminate()
        else if(ws.readyState===ws.OPEN||ws.readyState===ws.CONNECTING)ws.close(code,reason)
      }catch{/* fermé */}
    }
    sockets.add(closeConn)

    const sendDirect=obj=>{
      if(closed||ws.readyState!==ws.OPEN)return
      if(ws.bufferedAmount>6*1024*1024){closeConn(true);return}
      try{ws.send(JSON.stringify(obj))}catch{closeConn(true)}
    }

    const pumpStream=st=>{
      if(closed||ws.readyState!==ws.OPEN){outStreams.delete(st.mid);return}
      if(ws.bufferedAmount>4*1024*1024){
        clearTimeout(st.ackTimer)
        st.ackTimer=setTimeout(()=>pumpStream(st),80)
        st.ackTimer.unref?.()
        return
      }
      let sentNow=0
      while(st.nextIdx<st.total&&st.nextIdx-st.ackedIdx<=WS_ACK_WINDOW&&sentNow<WS_ACK_WINDOW){
        const idx=st.nextIdx++
        const slice=st.text.slice(idx*partBytes,(idx+1)*partBytes)
        sendDirect({t:'part',mid:st.mid,idx,total:st.total,data:slice})
        sentNow++
      }
      if(st.nextIdx>=st.total){
        clearTimeout(st.ackTimer)
        outStreams.delete(st.mid)
        return
      }
      clearTimeout(st.ackTimer)
      st.ackTimer=setTimeout(()=>{
        // Repli si le pair ne renvoie pas d'ack dans la fenêtre : avancer sans bloquer.
        st.ackedIdx=Math.max(st.ackedIdx,st.nextIdx-1)
        pumpStream(st)
      },2500)
      st.ackTimer.unref?.()
    }

    const sendFrame=obj=>{
      if(closed||ws.readyState!==ws.OPEN)return
      const text=JSON.stringify(obj)
      if(text.length<=partBytes){
        if(ws.bufferedAmount>6*1024*1024){closeConn(true);return}
        try{ws.send(text)}catch{closeConn(true)}
        return
      }
      const mid='s'+(++partSeq)
      const total=Math.ceil(text.length/partBytes)
      const st={mid,text,total,nextIdx:0,ackedIdx:-1,ackTimer:null}
      outStreams.set(mid,st)
      setImmediate(()=>pumpStream(st))
    }

    const subscribeTo=(stationParam,zonesList,resumeSeq=0)=>{
      const prev=unsubscribe
      unsubscribe=null
      prev?.()
      if(closed)return
      try{
        const replay=resumeSeq>0?missedSince(stationParam,resumeSeq):null
        unsubscribe=subscribe({
          deviceId,
          station:stationParam,
          zones:zonesList,
          send:event=>{
            const seq=recordEvent(stationParam,event)
            sendFrame({t:'ev',seq,data:event})
          },
          close:destroy=>closeConn(destroy,4001,'Session fermée')
        })
        if(replay)sendFrame({t:'replay',seq:replay.seq,gap:replay.gap,events:replay.events})
      }catch(error){
        sendDirect({t:'ev',data:{type:'issue',message:errorText(error)}})
        closeConn(false,4000,'Poste invalide')
      }
    }

    if(bootstrap&&!closed){
      Promise.resolve().then(async()=>{
        if(closed||deviceId!==devices.lookup(headers,principal,null,false))return
        const stationsVal=await invoke({name:'stations',params:{},station:''},deviceId)
        if(closed||deviceId!==devices.lookup(headers,principal,null,false))return
        const wantedStation=initialStation||stationsVal?.initial||stationsVal?.id||''
        const known=stationsVal?.stations?.find(p=>p.id===wantedStation)
        const effectiveStation=known&&!known.local?known.id:''
        subscribeTo(effectiveStation,initialZones)
        const currentSeq=scopeOf(effectiveStation).seq
        if(initialStation&&!known){
          sendFrame({t:'boot',seq:currentSeq,station:'',stations:stationsVal,tree:null,thread:null})
          return
        }
        const treeParams={...(sinceRevision?{sinceRevision}:{}),...(excludeArchived?{excludeArchived:true}:{})}
        const [treeVal,threadVal]=await Promise.all([
          invoke({name:'tree',params:treeParams,station:effectiveStation},deviceId).catch(()=>null),
          uuid(bootThread)?invoke({name:'thread',params:{id:bootThread,waitingOffset:0,compactEvents:true},station:effectiveStation},deviceId).catch(()=>null):Promise.resolve(null)
        ])
        if(closed||deviceId!==devices.lookup(headers,principal,null,false))return
        sendFrame({t:'boot',seq:scopeOf(effectiveStation).seq,station:effectiveStation||stationsVal?.id||'',stations:stationsVal,tree:treeVal,thread:threadVal})
      }).catch(()=>{if(!closed&&!unsubscribe)subscribeTo('',initialZones)})
    }else{
      subscribeTo(initialStation,initialZones,sinceSeq)
    }

    const handleParsed=async msg=>{
      if(closed||!msg||typeof msg!=='object')return
      lastActivity=Date.now()
      if(msg.t==='ack'&&typeof msg.mid==='string'&&Number.isSafeInteger(msg.idx)){
        const st=outStreams.get(msg.mid)
        if(st){
          st.ackedIdx=Math.max(st.ackedIdx,msg.idx)
          clearTimeout(st.ackTimer)
          pumpStream(st)
        }
        return
      }
      if(msg.t==='ping'){
        if(!devices.lookup(headers,principal,null,false)){closeConn(false,4001,'Révoqué');return}
        sendDirect({t:'pong',ts:msg.ts||Date.now()})
        return
      }
      if(msg.t==='zones'){
        const stationParam=typeof msg.station==='string'?msg.station:''
        const zonesList=Array.isArray(msg.zones)?msg.zones.filter(z=>typeof z==='string'&&z).slice(0,4):[]
        subscribeTo(stationParam,zonesList)
        return
      }
      if(msg.t==='part'){
        if(typeof msg.mid!=='string'||!Number.isSafeInteger(msg.idx)||!Number.isSafeInteger(msg.total)||
          msg.total<1||msg.total>1024||msg.idx<0||msg.idx>=msg.total||typeof msg.data!=='string')return
        let entry=assembled.get(msg.mid)
        if(!entry){
          if(assembled.size>=16){assembled.delete(assembled.keys().next().value)}
          entry={total:msg.total,parts:Array.from({length:msg.total}),received:0,bytes:0}
          assembled.set(msg.mid,entry)
        }
        if(entry.total!==msg.total)return
        if(entry.parts[msg.idx]===undefined){
          entry.bytes+=msg.data.length
          if(entry.bytes>WS_MAX_ASSEMBLED_BYTES){assembled.delete(msg.mid);closeConn(false,1009,'Message trop volumineux');return}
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
          await handleParsed(inner)
        }
        return
      }
      if(msg.t==='req'){
        const reqId=typeof msg.id==='string'&&msg.id.length<=80?msg.id:null
        if(!reqId)return
        try{
          const q={name:msg.name,params:msg.params||{},station:typeof msg.station==='string'?msg.station:''}
          if(q.name==='browser')await limit('navigation',deviceId,4800)
          else await limit('appels',deviceId,600)
          if(deviceId!==devices.lookup(headers,principal)){
            sendDirect({t:'res',id:reqId,ok:false,status:401,error:'Cet appareil n’est plus associé.'})
            closeConn(false,4001,'Révoqué')
            return
          }
          const value=await invoke(q,deviceId)
          if(deviceId!==devices.lookup(headers,principal)){
            sendDirect({t:'res',id:reqId,ok:false,status:401,error:'Cet appareil n’est plus associé.'})
            closeConn(false,4001,'Révoqué')
            return
          }
          sendFrame({t:'res',id:reqId,ok:true,value})
        }catch(error){
          const status=error?.status||error?.statutHttp||400
          sendDirect({t:'res',id:reqId,ok:false,status,error:errorText(error)})
        }
      }
    }

    ws.on('message',raw=>{
      let parsed
      try{parsed=JSON.parse(typeof raw==='string'?raw:raw.toString('utf8'))}catch{return}
      handleParsed(parsed).catch(()=>{})
    })
    ws.on('close',()=>closeConn(false))
    ws.on('error',()=>closeConn(true))

    const watchdog=setInterval(()=>{
      if(closed)return
      if(!devices.lookup(headers,principal,null,false)){closeConn(false,4001,'Révoqué');return}
      if(Date.now()-lastActivity>idleTimeoutMs)closeConn(true)
    },Math.min(30000,Math.max(5000,Math.floor(idleTimeoutMs/3))))
    watchdog.unref?.()
  }

  return wss
}
