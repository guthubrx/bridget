import { randomUUID } from 'node:crypto'
import { BrowserPorts,Forward,localPath } from './browser-ports.mjs'
import { SharedPage } from './browser-shared.mjs'
import { requireThat as check,uuid } from './validation.mjs'

const inactive='Cette page est fermée ou appartient à un autre appareil. Ouvrez-la à nouveau sur le poste voulu.'
const unknown='Commande de navigation indisponible.'
const limit='Trop de demandes simultanées dans le navigateur. Fermez une page avant de continuer.'

class Direct{
  slots=new Map()
  events=[]
  size=0
  ended=false
  constructor(forward){this.forward=forward}
  push(event){
    const len=Buffer.byteLength(JSON.stringify(event))
    if(this.ended)return
    if(len>800000||this.events.length>=128||this.size+len>2*1024*1024){this.close();return}
    this.events.push(event)
    this.size+=len
    this.wake?.()
  }
  async poll(){
    check(!this.wake,limit)
    if(!this.events.length)await new Promise(resolve=>{
      const timer=setTimeout(()=>this.wake?.(),2400)
      this.wake=()=>{clearTimeout(timer);this.wake=null;resolve()}
    })
    if(this.ended)return {events:[]}
    this.size=0
    return {events:this.events.splice(0)}
  }
  async start(q){
    const {socket}=q
    check(uuid(socket)&&this.slots.size<6&&!this.slots.has(socket),limit)
    this.slots.set(socket,null)
    try{
      const ws=await this.forward.socket(q)
      if(this.ended||!this.slots.has(socket)){ws.terminate();throw Error(inactive)}
      this.slots.set(socket,ws)
      ws.on('open',()=>this.push({socket,event:'open',protocol:ws.protocol}))
      ws.on('message',(data,binary)=>this.push({socket,event:'message',binary,data:data.toString(binary?'base64':'utf8')}))
      ws.on('close',code=>{
        this.slots.delete(socket)
        this.push({socket,event:'close',code})
      })
    }catch(error){this.slots.delete(socket);throw error}
  }
  async run(q){
    check(!this.ended,inactive)
    if(q.action==='resource')return this.forward.fetch(q)
    if(q.action==='events')return this.poll()
    if(q.action==='socket'){await this.start(q);return {}}
    const ws=this.slots.get(q.socket)
    check(ws,unknown)
    if(q.action==='end')ws.close()
    else if(q.action==='write'){
      check(ws.readyState===1&&ws.bufferedAmount<524288&&typeof q.data==='string'&&Buffer.byteLength(q.data)<=524288,limit)
      ws.send(q.binary?Buffer.from(q.data,'base64'):q.data)
    }else throw Error(unknown)
    return {}
  }
  close(){
    this.ended=true
    for(const ws of this.slots.values())ws?.terminate()
    this.slots.clear()
    this.wake?.()
  }
}

export class BrowserHub{
  sessions=new Map()
  pictures=new Map()
  closed=false
  constructor({id,roots,banned=[]}){
    this.id=id
    this.ports=new BrowserPorts(roots)
    this.banned=banned
    this.timer=setInterval(()=>this.tick(),7000)
    this.timer.unref?.()
  }
  tick(){
    for(const [key,p] of this.pictures)if(Date.now()>p.until)this.pictures.delete(key)
    for(const s of this.sessions.values()){
      if(s.shared?.controller.driver&&Date.now()>=s.attendedUntil)this.withdraw(s).catch(()=>this.end(s))
      if(s.checking)continue
      if(Date.now()>s.until||s.shared?.offline||s.shared?.closed||s.direct?.ended){this.end(s);continue}
      if(s.forward){
        s.checking=true
        s.forward.verify().catch(()=>this.end(s)).finally(()=>{s.checking=false})
      }
    }
  }
  async withdraw(s){
    const control=s.shared.controller
    if(control.driver)await s.shared.change({epoch:control.epoch,agent:null})
  }
  async end(s){
    if(!s||s.closed)return
    s.closed=true
    s.direct?.close()
    s.forward?.close()
    await s.shared?.close()
    this.sessions.delete(s.id)
  }
  forget(owner){
    for(const [key,p] of this.pictures)if(p.owner===owner)this.pictures.delete(key)
    return Promise.all([...this.sessions.values()].filter(s=>s.owner===owner).map(s=>this.end(s)))
  }
  async close(){
    this.closed=true
    this.pictures.clear()
    clearInterval(this.timer)
    await Promise.all([...this.sessions.values()].map(s=>this.end(s)))
  }
  async handle(q,owner){
    const {action,view,_expectedStation}=q
    check(!this.closed&&_expectedStation===this.id&&typeof owner==='string'&&owner,'Poste de navigation non confirmé.')
    if(action==='disconnect'){await this.forget(owner);return {}}
    check(uuid(view),inactive)
    const result=data=>({...data,post:this.id,view})
    if(action==='list')return result({apps:await this.ports.list()})
    if(action==='open'){
      check(['direct','shared'].includes(q.mode)&&this.sessions.size<8,limit)
      const others=[...this.sessions.values()].filter(s=>s.owner===owner)
      check(others.length<4&&!others.some(s=>s.view===view),limit)
      const s={id:randomUUID(),view,owner,pending:0,until:Date.now()+60000}
      this.sessions.set(s.id,s)
      try{
        let first={}
        const external=!q.app&&q.mode==='shared'
        if(!external){
          const row=await this.ports.resolve(q.app)
          check(!s.closed,inactive)
          s.forward=new Forward(row)
          first={port:row.port}
        }
        const path=external?q.url:localPath(q.path||'/')
        if(q.mode==='shared'){
          s.shared=new SharedPage({local:s.forward,banned:this.banned,viewport:q.viewport})
          first={...first,...await s.shared.open(path)}
        }else s.direct=new Direct(s.forward)
        check(!s.closed,inactive)
        s.ready=true
        return result({...first,session:s.id})
      }catch(error){await this.end(s);throw error}
    }
    const s=this.sessions.get(q.session)
    check(s&&s.owner===owner&&view===s.view&&s.ready&&!s.closed&&Date.now()<s.until,inactive)
    if(action==='close'){await this.end(s);return result({session:s.id})}
    if(action==='capture'){
      check(uuid(q.agent)&&this.pictures.size<24&&typeof q.jpeg==='string'&&q.jpeg.length<=950000&&
        /^\/9j\/[a-zA-Z0-9+/]+=*$/.test(q.jpeg),'Image indisponible. Réduisez la sélection ou copiez-la.')
      const command=randomUUID()
      this.pictures.set(command,{owner,actor:q.agent,jpeg:q.jpeg,until:Date.now()+900000})
      return result({session:s.id,command})
    }
    check(s.pending<20,limit)
    s.pending++
    s.until=Date.now()+60000
    try{
      let data
      if(s.direct)data=await s.direct.run(q)
      else if(action==='state'){
        // Une page cachée ou un appareil sans nouvelles perd son droit de
        // pilotage. Une reconnexion n'accorde jamais la main de nouveau.
        if(s.shared.controller.driver){
          if(q.observing!==true||Date.now()>=s.attendedUntil)await this.withdraw(s)
          else s.attendedUntil=Date.now()+6000
        }
        data=s.shared.state(q.since)
      }
      else if(action==='control'){
        check(q.agent===null||uuid(q.agent),unknown)
        data=await s.shared.change(q)
        s.attendedUntil=q.agent?Date.now()+6000:0
      }else if(action==='step'){
        await s.shared.perform(null,q)
        data=s.shared.state(q.since)
      }else throw Error(unknown)
      if(s.closed&&action==='events')return result({events:[],session:s.id})
      check(!s.closed,inactive)
      return result({...data,session:s.id})
    }finally{s.pending--}
  }
  async pilot(actor,q){
    check(uuid(actor)&&uuid(q?.command),inactive)
    if(q.kind==='capture'){
      const p=this.pictures.get(q.command)
      check(p&&p.actor===actor&&p.until>Date.now(),inactive)
      return {jpeg:p.jpeg}
    }
    const s=Array.from(this.sessions.values()).find(item=>item.shared?.command===q.command)
    if(s&&Date.now()>=s.attendedUntil)await this.withdraw(s)
    const present=()=>!s.closed&&Date.now()<s.attendedUntil&&s.shared.controller.driver===actor
    check(s?.ready&&present(),
      'Le titulaire de la page doit garder le navigateur ouvert et vous confier la main.')
    const {epoch,serial}=s.shared.controller
    const read=q.kind==='read'
    const value=await s.shared.perform(actor,{...q,epoch,serial:read?serial+1:q.serial},present)
    check(present(),inactive)
    return {next:s.shared.controller.serial+1,...(read?{controls:value}:{done:true})}
  }
}
