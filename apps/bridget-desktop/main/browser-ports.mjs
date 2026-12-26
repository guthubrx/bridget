import { homedir } from 'node:os'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { connect } from 'node:net'
import { request } from 'node:http'
import { once } from 'node:events'
import WebSocket from './vendor/ws/wrapper.mjs'

const reader=fileURLToPath(new URL('./browser-owner.py',import.meta.url))
const missing='Cette application s’est arrêtée ou a changé. Actualisez la liste et vérifiez le poste avant de la rouvrir.'
const check=(ok,message=missing)=>{if(!ok)throw Error(message)}
const reserved='Ce chemin sort de l’application ou désigne une ressource privée.'
function inspect(q,client){
  return new Promise((resolve,reject)=>{
    const child=spawn('/usr/bin/python3',['-I','-B','-S',reader],{timeout:5500,env:{HOME:homedir(),LC_ALL:'C',PYTHONUTF8:'1'},
      stdio:['pipe','pipe','ignore',...(client?[client]:[])]})
    let data=''
    const fail=()=>reject(Error('Impossible de vérifier le processus sur ce poste. Vérifiez la présence de Python et de lsof.'))
    child.once('error',fail)
    child.stdout.on('data',part=>{if(data.length<65536)data+=part})
    child.stdin.on('error',fail)
    child.once('close',code=>{
      try{
        const result=JSON.parse(data)
        if(code||result===null&&!client)fail()
        else resolve(result)
      }catch{fail()}
    })
    child.stdin.end(JSON.stringify(q))
  })
}
export const identifyCaller=client=>inspect({caller:true},client)
export const ownsConversationSocket=(pid,port,local)=>inspect({conversation:true,pid,port,local})
export class BrowserPorts{
  constructor(roots){this.roots=roots;this.items=new Map()}
  list(){
    if(!this.scan)this.scan=this.refresh().finally(()=>{this.scan=null})
    return this.scan
  }
  async refresh(){
    const roots=this.roots()
    const rows=await inspect({roots:roots.map(p=>p.root)})
    const fresh=new Map()
    for(const row of rows){
      const identity=JSON.stringify(row)
      const id=this.items.get(identity)?.id||randomUUID()
      const label=roots[row.project]?.name||'Application de l’agent'
      fresh.set(identity,{row,id,label})
    }
    this.items=fresh
    return Array.from(fresh.values(),({id,label,row})=>({id,label,port:row.port})).sort((a,b)=>a.port-b.port)
  }
  async resolve(id){
    const find=()=>Array.from(this.items.values()).find(r=>r.id===id)
    const old=find()
    check(old)
    await this.list()
    check(find())
    return old.row
  }
}
export function localPath(value){
  check(typeof value==='string'&&value.length<=8192&&value.startsWith('/')&&!/[#\\\p{Cc}]/u.test(value),reserved)
  let path=value.split('?')[0]
  for(let n=0;n<4;n++){
    check(!/^\/\/|[\\\p{Cc}]|(?:^|\/)(?:\.|@fs\/|json(?:\/|$)|devtools(?:\/|$)|bureau(?:\/|$))/iu.test(path),reserved)
    if(!/%[a-f0-9]{2}/i.test(path))return new URL(value,'http://localhost').pathname+(value.includes('?')?new URL(value,'http://localhost').search:'')
    try{path=decodeURIComponent(path)}catch{break}
  }
  throw Error(reserved)
}
export class Forward{
  constructor(row){
    this.row=row
    this.origin='http://localhost:'+row.port
    this.opened=new Set()
    this.closed=false
  }
  async verify(){
    check(!this.closed&&await inspect({row:this.row}))
  }
  async connect(){
    check(!this.closed)
    check(this.opened.size<20,'Trop de ressources en cours de chargement.')
    const {host,port}=this.row
    const socket=connect({host,port})
    this.opened.add(socket)
    socket.setTimeout(8000,()=>socket.destroy())
    socket.once('close',()=>this.opened.delete(socket))
    socket.on('error',()=>{})
    try{
      await once(socket,'connect',{signal:AbortSignal.timeout(3000)})
      check(socket.localPort&&await inspect({row:this.row,local:socket.localPort}))
      check(!socket.destroyed&&!this.closed)
      return socket
    }catch{
      socket.destroy()
      throw Error(missing)
    }
  }
  async fetch({path,method='GET',type,data='',accept}){
    path=localPath(path)
    check(['GET','HEAD','POST','PUT','PATCH','DELETE','OPTIONS'].includes(method),'Méthode refusée.')
    check(typeof data==='string'&&data.length<=1024*1024&&(!data||!['GET','HEAD'].includes(method)),'Corps trop volumineux ou invalide.')
    const body=Buffer.from(data,'base64')
    const headers={'accept-encoding':'identity','connection':'close'}
    if(type&&typeof type==='string'&&/^[\x20-\x7e]{1,250}$/.test(type))headers['content-type']=type
    if(accept&&typeof accept==='string'&&/^[\x20-\x7e]{1,200}$/.test(accept))headers.accept=accept
    if(body.length)headers['content-length']=body.length
    const socket=await this.connect()
    try{
      return await new Promise((resolve,reject)=>{
        const req=request(this.origin+path,{method,headers,createConnection:()=>socket,signal:AbortSignal.timeout(15000)})
        req.on('error',reject)
        req.on('response',async res=>{
          try{
            const parts=[]
            let size=0
            for await(const part of res){
              size+=part.length
              if(size>8*1024*1024)throw Error()
              parts.push(part)
            }
            const result={status:res.statusCode,type:String(res.headers['content-type']||'application/octet-stream').slice(0,200),
              data:Buffer.concat(parts,size).toString('base64')}
            if(res.headers.location){
              const url=new URL(res.headers.location,this.origin+path)
              if(url.origin!==this.origin||url.username||url.password)throw Error()
              result.location=localPath(url.pathname+url.search)
            }
            if(res.headers['content-encoding']&&!['identity',''].includes(res.headers['content-encoding']))throw Error()
            resolve(result)
          }catch{reject(Error())}
        })
        req.end(body)
      })
    }catch{throw Error('Ressource indisponible. Vérifiez la réponse locale, la redirection et la limite de 8 Mio.')}
    finally{socket.destroy()}
  }
  async socket({path,protocols=[]}){
    path=localPath(path)
    check(Array.isArray(protocols)&&protocols.length<=8&&protocols.every(w=>typeof w==='string'&&/^[\w.-]{1,120}$/.test(w)),reserved)
    const socket=await this.connect()
    try{
      const ws=new WebSocket(this.origin.replace(/^http/,'ws')+path,protocols,{
        createConnection:()=>socket,origin:this.origin,handshakeTimeout:6000,maxPayload:512*1024,
        perMessageDeflate:false,followRedirects:false})
      ws.on('error',()=>{})
      socket.setTimeout(0)
      return ws
    }catch{
      socket.destroy()
      throw Error('Connexion de l’application refusée.')
    }
  }
  close(){
    this.closed=true
    for(const socket of this.opened)socket.destroy()
    this.opened.clear()
  }
}
