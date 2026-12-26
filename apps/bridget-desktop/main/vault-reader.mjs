import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline'
import { lstatSync, realpathSync } from 'node:fs'

const worker=fileURLToPath(new URL('./vault-reader.py',import.meta.url))
const reasons={
  file:'Choisissez un fichier KDBX personnel, sans lien, accessible sur ce Mac.',
  password:'Déverrouillage refusé. Vérifiez le mot de passe et que le fichier ne demande ni fichier-clé ni clé physique.',
  entry:'Cette entrée n’est pas utilisable sur une ligne. Vérifiez-la dans KeePassXC.',
  changed:'Le fichier a changé. Vérifiez la dernière version dans KeePassXC puis rouvrez le coffre.',
  closed:'Le lecteur du coffre s’est arrêté. Vérifiez KeePassXC puis rouvrez le fichier.'
}
const failure=code=>Error(Object.hasOwn(reasons,code)?reasons[code]:reasons.closed)
export function lineOK(value){
  return typeof value==='string'&&value.length>0&&Buffer.byteLength(value)<=4096&&!/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)&&value.isWellFormed()
}
export function newTitle(name){
  return lineOK(name)&&name===name.trim()&&Buffer.byteLength(name)<=150&&!/^(-|\.{1,2}$)|["'\\/]/u.test(name)
}

export class Keeper {
  names=[]
  reserved=new Set()
  skipped=0
  dead=false
  constructor(home,closed=()=>{}){
    this.home=home
    this.closed=closed
  }
  async open(file,password){
    if(this.child||this.dead||!lineOK(password))throw failure('password')
    const st=lstatSync(this.home,{throwIfNoEntry:false})
    if(!st?.isDirectory()||st.uid!==process.getuid()||(st.mode&0o077)||realpathSync(this.home)!==this.home)throw failure('file')
    const p=this.child=spawn('/usr/bin/python3',['-I','-B',worker],{
      cwd:this.home,env:{PATH:'/usr/bin:/bin',HOME:this.home,LANG:'en_US.UTF-8'},stdio:['pipe','pipe','ignore']
    })
    this.done=new Promise(resolve=>{
      p.once('close',()=>{this.finish();resolve()})
    })
    p.on('error',()=>this.finish())
    p.stdin.on('error',()=>this.finish())
    p.stdout.on('error',()=>this.finish())
    const reader=createInterface({input:p.stdout,crlfDelay:Infinity})
    reader.on('error',()=>this.finish())
    reader.on('line',line=>{
      const op=this.operation
      if(!op||this.dead){this.finish();return}
      try{
        const data=JSON.parse(line)
        if(data.error){this.finish(data.error);return}
        if(data.ready===true){
          if(!op.allowed||!op.allowed()){this.finish();return}
          op.allowed=null
          p.stdin.write('{"op":"publish"}\n')
          return
        }
        if(op.read&&!lineOK(data.value)||!op.read&&!Array.isArray(data.names)){this.finish();return}
        this.operation=null
        clearTimeout(op.timer)
        if(op.read)op.resolve(Buffer.from(data.value))
        else{
          this.reserved=new Set(data.roots.map(n=>n.normalize().toLowerCase()))
          this.names=data.names
          this.skipped=data.skipped||0
          op.resolve()
        }
      }catch{this.finish()}
    })
    return this.request({op:'open',file,password})
  }
  request(data,allowed){
    if(this.dead||!this.child||this.operation)return Promise.reject(failure('closed'))
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>this.finish(),30000)
      timer.unref()
      this.operation={resolve,reject,timer,allowed,read:data.op==='read'}
      this.child.stdin.write(JSON.stringify(data)+'\n')
    })
  }
  async read(name){
    if(!this.names.includes(name))throw failure('entry')
    return this.request({op:'read',name})
  }
  available(name){
    return newTitle(name)&&!this.reserved.has(name.normalize().toLowerCase())
  }
  async add(name,value,allowed=()=>true){
    if(!this.available(name)||!lineOK(value)||name.includes(value))throw failure('entry')
    return this.request({op:'add',name,value},allowed)
  }
  finish(code='closed'){
    if(this.dead)return
    this.dead=true
    const op=this.operation
    this.operation=null
    if(op){
      clearTimeout(op.timer)
      op.reject(failure(code))
    }
    this.names=[]
    this.reserved.clear()
    this.child?.stdin.end()
    this.closed()
  }
  async close(){
    this.finish()
    await this.done
  }
}
