// Une visite publique et une application du poste vivent dans des contextes
// séparés. Le navigateur n'atteint jamais lui-même le réseau du projet.
import { createServer } from 'node:http'
import { connect } from 'node:net'
import { lookup } from 'node:dns/promises'
import { once } from 'node:events'
import { randomBytes } from 'node:crypto'
import ipaddr from './vendor/ipaddr.js/lib/ipaddr.js'

const denied='Destination refusée. Choisissez une application détectée ou un site Internet public en HTTPS.'
const ensure=ok=>{if(!ok)throw Error(denied)}
export function publicUrl(raw,banned=[]){
  let url
  try{url=new URL(raw)}catch{throw Error(denied)}
  const host=url.hostname.toLowerCase().replace(/\.$/,'')
  ensure(typeof raw==='string'&&raw.length<=4096&&url.protocol==='https:'&&!url.username&&!url.password&&!url.port&&
    /^[a-z0-9.-]+\.[a-z][a-z0-9-]*$/.test(host)&&!/\.(?:localhost|local|internal|onion|lan|home|invalid|ts\.net)$/.test(host)&&
    !banned.some(h=>host===h||host.endsWith('.'+h)))
  return url
}
export async function destination(host,resolve=lookup){
  const list=await resolve(host,{all:true,verbatim:true})
  // En cas de mélange d'adresses, refuser le site en entier. Ne pas refaire
  // de résolution entre le contrôle et l'ouverture de la connexion.
  ensure(list.length>0&&list.every(row=>ipaddr.process(row.address).range()==='unicast'))
  return (list.find(r=>r.family===4)||list[0]).address
}
export async function exitFilter(external,banned=[]){
  const sockets=new Set()
  let finished=false
  const secret=randomBytes(32).toString('hex')
  const authorization='Basic '+Buffer.from('bureau:'+secret).toString('base64')
  const deny=socket=>socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
  const track=socket=>{
    sockets.add(socket)
    socket.once('close',()=>sockets.delete(socket))
    socket.on('error',()=>socket.destroy())
    socket.setTimeout(30000,()=>socket.destroy())
  }
  const proxy=createServer({requestTimeout:3000,headersTimeout:3000},(req,res)=>{res.writeHead(403);res.end()})
  proxy.on('connection',client=>{
    if(finished||sockets.size>=100)client.destroy()
    else track(client)
  })
  proxy.on('connect',async(req,client,head)=>{
    if(!external||finished)return deny(client)
    if(req.headers['proxy-authorization']!==authorization){
      return client.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="Bureau"\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
    }
    try{
      ensure(/^[a-z0-9.-]+:443$/i.test(req.url))
      const {hostname}=publicUrl('https://'+req.url,banned)
      const address=await destination(hostname)
      ensure(!finished&&!client.destroyed&&sockets.size<100)
      const upstream=connect({host:address,port:443})
      track(upstream)
      client.once('close',()=>upstream.destroy())
      upstream.once('close',()=>client.destroy())
      await once(upstream,'connect',{signal:AbortSignal.timeout(6000)})
      if(finished||client.destroyed){upstream.destroy();return}
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if(head.length)upstream.write(head)
      client.pipe(upstream).pipe(client)
    }catch{deny(client)}
  })
  proxy.listen(0,'127.0.0.1')
  await once(proxy,'listening')
  return {
    settings:{server:'http://127.0.0.1:'+proxy.address().port,username:'bureau',password:secret},
    close(){
      finished=true
      for(const s of sockets)s.destroy()
      proxy.close()
    }
  }
}

export function asLocal(raw,origin){
  const url=new URL(raw)
  if(url.hostname==='127.0.0.1'||url.hostname==='[::1]')url.hostname='localhost'
  ensure(url.origin===origin&&!url.username&&!url.password)
  return url.pathname+url.search
}

export async function restrict(context,local,banned){
  const gate=url=>publicUrl(url.replace(/^wss:/,'https:'),banned)
  await context.route('**/*',async route=>{
    const req=route.request()
    try{
      const url=req.url()
      if(!local){
        gate(url)
        // Le filtre de sortie valide aussi les redirections, les sous-ressources
        // et leurs adresses réelles avant chaque connexion.
        return await route.continue()
      }
      const path=asLocal(url,local.origin)
      const headers=req.headers()
      const result=await local.fetch({path,method:req.method(),type:headers['content-type'],accept:headers.accept,
        data:req.postDataBuffer()?.toString('base64')||''})
      const out={'content-type':result.type}
      if(result.location)out.location=result.location
      await route.fulfill({status:result.status,headers:out,body:Buffer.from(result.data,'base64')})
    }catch{await route.abort('blockedbyclient').catch(()=>{})}
  })
  if(local)await context.routeWebSocket('**/*',async route=>{
    let ws
    const queue=[]
    let open=false,length=0,ended=false
    const stop=()=>{
      if(ended)return
      ended=true
      ws?.terminate()
      route.close().catch(()=>{})
    }
    route.onClose(stop)
    route.onMessage(data=>{
      length+=Buffer.byteLength(data)
      if(length>524288||queue.length>=64||ws?.bufferedAmount>524288)return stop()
      if(!open)queue.push(data)
      else {length=0;ws.send(data)}
    })
    try{
      const path=asLocal(route.url(),local.origin.replace(/^http/,'ws'))
      ws=await local.socket({path,protocols:path.includes('token=')?['vite-hmr']:[]})
      if(ended)return ws.terminate()
      ws.on('open',()=>{open=true;length=0;for(const data of queue.splice(0))ws.send(data)})
      ws.on('message',(data,binary)=>{if(!ended)route.send(binary?data:data.toString())})
      ws.on('error',stop)
      ws.on('close',stop)
    }catch{stop()}
  })
}
