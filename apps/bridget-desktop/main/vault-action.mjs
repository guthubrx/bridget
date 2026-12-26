// Exécution uniquement depuis le Mac propriétaire. Aucune sortie brute ne
// remonte vers le portail, le modèle, le terminal ou les journaux du Bureau.
import { createHash, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { request } from 'node:https'
import { isIP } from 'node:net'
import { join,isAbsolute } from 'node:path'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { publicUrl,destination } from './browser-network.mjs'
import { newTitle,lineOK } from './vault-reader.mjs'
import { guardText } from '../renderer/secret-text.mjs'

const deny='Action refusée. Vérifiez le poste, le service et la confirmation dans le coffre.'
function check(ok){if(!ok)throw Error(deny)}
export const uuidValue=s=>typeof s==='string'&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(s)
const only=(obj,keys)=>Object.keys(obj).every(k=>keys.includes(k))
export function actionRequest(spec,banned=[]){
  check(spec&&Object.getPrototypeOf(spec)===Object.prototype)
  if(spec.kind==='get'){
    check(only(spec,['kind','url','header'])&&['bearer','x-api-key'].includes(spec.header))
    const {url,header}=spec
    check(typeof url==='string'&&url.length<=600&&/^https:\/\/[a-z0-9.-]+(\/[a-zA-Z0-9._~/-]*)?$/.test(url))
    guardText(url)
    const parsed=publicUrl(url,banned)
    check(!parsed.hostname.endsWith('.')&&(parsed.href===url||parsed.href===url+'/'))
    return {kind:'get',url:parsed.href,header}
  }
  check(spec.kind==='program'&&only(spec,['kind','id'])&&typeof spec.id==='string'&&/^[a-z][a-z0-9-]{0,40}$/.test(spec.id))
  return {kind:'program',id:spec.id}
}
export function actionFor(spec,programs,banned=[]){
  const wanted=actionRequest(spec,banned)
  if(wanted.kind==='get')return wanted
  const p=programs.find(v=>v.id===spec.id)
  check(p&&newTitle(p.name)&&isAbsolute(p.program))
  const st=lstatSync(p.program,{throwIfNoEntry:false})
  check(st?.isFile()&&[0,process.getuid()].includes(st.uid)&&st.mode&0o100&&!(st.mode&0o022)&&
    st.size<=32*1024*1024&&realpathSync(p.program)===p.program&&
    createHash('sha256').update(readFileSync(p.program)).digest('hex')===p.sha256)
  return {kind:'program',id:p.id,name:p.name,program:p.program}
}

export function hideOutput(parts,bytes){
  const value=bytes.toString()
  check(lineOK(value))
  const forms=[value,encodeURIComponent(value),JSON.stringify(value).slice(1,-1),bytes.toString('base64'),bytes.toString('base64url')]
  let s=Buffer.concat(parts).toString()
  for(const item of new Set(forms.sort((a,b)=>b.length-a.length)))s=s.replaceAll(item,'[masqué]')
  return s
}

function runProgram(action,secret){
  return new Promise((resolve,reject)=>{
    const failed=()=>reject(Error('L’application n’a pas confirmé le résultat. Vérifiez sur ce poste avant de recommencer.'))
    const child=execFile(action.program,[],{encoding:'buffer',shell:false,cwd:'/',env:{PATH:'/usr/bin:/bin',LANG:'en_US.UTF-8'},
      timeout:12000,maxBuffer:16384},(err,out,other)=>{
      try{
        if(err&&!Number.isSafeInteger(err.code))return failed()
        // execFile assemble les fragments d'un même flux. Aucune ligne partielle.
        const combined=hideOutput([out,other],secret)
        const hidden=combined.includes('[masqué]')||[out,other].some(part=>hideOutput([part],secret).includes('[masqué]'))
        resolve({kind:'program',status:err?.code||0,hidden})
      }catch{failed()}finally{out?.fill(0);other?.fill(0)}
    })
    child.stdin.on('error',()=>{})
    child.stdin.write(secret)
    child.stdin.end('\n')
  })
}

async function get(action,secret,allowed){
  const url=new URL(action.url)
  const address=await destination(url.hostname)
  check(allowed()&&/^[\x21-\x7e]+$/.test(secret.toString()))
  return new Promise((resolve,reject)=>{
    // Aucune redirection, aucun proxy implicite ou agent de réessai.
    const options={method:'GET',host:address,family:isIP(address),servername:url.hostname,path:url.pathname,agent:false,
      rejectUnauthorized:true,minVersion:'TLSv1.2',signal:AbortSignal.timeout(12000),
      headers:{host:url.hostname,...(action.header==='bearer'?{Authorization:'Bearer '+secret}:{'X-API-Key':secret.toString()})}}
    const req=request(options,res=>{
      const status=res.statusCode
      res.destroy()
      resolve({kind:'get',status})
    })
    req.on('error',()=>reject(Error('Réponse indisponible. Vérifiez le service destinataire avant une nouvelle utilisation.')))
    req.on('socket',socket=>socket.once('secureConnect',()=>{
      if(socket.authorized&&allowed()&&!req.destroyed)req.end()
      else req.destroy(Error('Autorisation expirée.'))
    }))
  })
}

// Seuls les identifiants opaques et le fait que la demande a quitté le poste
// survivent à une coupure. Un ticket manquant n'est jamais recréé par un rejeu.
export class UseLog {
  constructor(home,name){
    const path=join(home,name+'.sqlite')
    const st=lstatSync(path,{throwIfNoEntry:false})
    check(!st||st.isFile()&&st.uid===process.getuid()&&st.nlink===1)
    this.db=new DatabaseSync(path)
    this.db.exec('PRAGMA synchronous=FULL;CREATE TABLE IF NOT EXISTS uses(id TEXT PRIMARY KEY,started INTEGER NOT NULL,confirmed INTEGER NOT NULL DEFAULT 0)')
    if(!this.db.prepare('PRAGMA table_info(uses)').all().some(c=>c.name==='origin'))
      this.db.exec("ALTER TABLE uses ADD COLUMN origin TEXT NOT NULL DEFAULT ''")
    this.db.prepare('DELETE FROM uses WHERE confirmed=1 AND started<?').run(Date.now()-30*86400000)
  }
  has(id){return !!this.db.prepare('SELECT 1 FROM uses WHERE id=?').get(id)}
  start(id,route=''){
    const owner=route?createHash('sha256').update(route).digest('hex'):''
    check(uuidValue(id)&&this.db.prepare('INSERT OR IGNORE INTO uses(id,started,origin) VALUES(?,?,?)').run(id,Date.now(),owner).changes===1)
  }
  finish(id){this.db.prepare('UPDATE uses SET confirmed=1 WHERE id=?').run(id)}
  unknown(route=''){
    const owner=route?createHash('sha256').update(route).digest('hex'):''
    return this.db.prepare("SELECT id,started FROM uses WHERE confirmed=0 AND (?='' OR origin=?) ORDER BY started DESC LIMIT 80").all(owner,owner)
  }
  close(){this.db.close()}
}

export class VaultTarget {
  constructor({id,owner,home,programs=[],banned=[]}){
    this.id=id
    this.owner=owner
    this.programs=programs
    this.banned=banned
    this.pending=new Map()
    this.log=new UseLog(home,'remises')
    this.active=0
  }
  close(){this.pending.clear();this.log.close()}
  async accept(from,q,allowed=()=>true){
    check(from===this.owner&&q?.target===this.id)
    if(q.op==='actions')return this.programs.map(({id,name})=>({id,name}))
    const {id}=q
    check(uuidValue(id)&&!this.log.has(id))
    for(const [key,p] of this.pending)if(p.expires<=Date.now())this.pending.delete(key)
    if(q.op==='prepare'){
      check(!this.pending.has(id)&&this.pending.size<40)
      const action=actionFor(q.action,this.programs,this.banned)
      const ticket=randomUUID(),expires=Date.now()+120000
      this.pending.set(id,{ticket,expires,action,spec:q.action})
      return {id,ticket,action,expires,target:this.id}
    }
    const p=this.pending.get(id)
    check(q.op==='apply'&&p&&p.ticket===q.ticket)
    this.pending.delete(id)
    check(typeof q.data==='string'&&q.data.length<=5500&&this.active<4)
    const value=Buffer.from(q.data,'base64')
    try{
      check(value.toString('base64')===q.data&&lineOK(value.toString())&&Buffer.from(value.toString()).equals(value))
      const action=actionFor(p.spec,this.programs,this.banned)
      check(allowed()&&p.expires>Date.now()&&JSON.stringify(action)===JSON.stringify(p.action))
      this.log.start(id)
      this.active++
      try{
        const result=action.kind==='get'?await get(action,value,()=>p.expires>Date.now()&&allowed()):await runProgram(action,value)
        this.log.finish(id)
        return result
      }finally{this.active--}
    }finally{value.fill(0)}
  }
}
