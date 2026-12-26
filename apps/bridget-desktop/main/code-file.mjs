import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { isAbsolute, relative, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { requireThat, uuid } from './store.mjs'

const worker=fileURLToPath(new URL('./code-file.py',import.meta.url))
const invalid='Choisissez un fichier du projet, en dehors des dossiers cachés.'
const limit=512*1024
function location(store,project,name){
  requireThat(typeof name==='string'&&name.length>0&&name.length<=4096&&!/[\p{Cc}\p{Cf}\\]/u.test(name)&&
    !name.split('/').includes('..')&&!name.startsWith('//'),invalid)
  const p=store.must('projects',project.id)
  requireThat(p.root===project.root&&isAbsolute(p.root)&&p.root!=='/',invalid)
  const path=relative(p.root,resolve(p.root,name))
  requireThat(path.split('/').every(part=>part&&!part.startsWith('.')),invalid)
  return {id:p.id,root:p.root,path}
}
function access(store,id){return !!store.pref('launch',null)&&store.must('projects',id).settings?.readOnly!==true}
async function perform(q,authorize){
  // Pas d'attente bloquante sur le service. Le lecteur ne peut publier
  // qu'après une nouvelle vérification des droits par le poste.
  const interrupted='Le lecteur du poste ne répond pas. Relisez le fichier et vérifiez les éventuelles copies .bridget- dans son dossier.'
  const response=await new Promise((resolve,reject)=>{
    const child=execFile('/usr/bin/python3',['-I','-B','-S',worker],{
      encoding:'utf8',timeout:8000,maxBuffer:4*1024*1024,env:{LC_ALL:'C',PYTHONUTF8:'1'}
    },(err,out)=>{
      try{
        if(err)throw err
        resolve(JSON.parse(out.replace(/^ready\n/,'')))
      }catch{reject(Error(interrupted))}
    })
    // En cas de refus précoce seul le résultat final du lecteur fait foi.
    child.stdin.on('error',()=>{})
    if(authorize){
      let start=''
      const ready=chunk=>{
        start+=chunk
        if(!start.includes('\n'))return
        child.stdout.off('data',ready)
        let accept=false
        try{accept=start==='ready\n'&&authorize()}catch{ /* refus */ }
        child.stdin.end(accept?'commit\n':'cancel\n')
      }
      child.stdout.on('data',ready)
      child.stdin.write(JSON.stringify(q)+'\n')
    }else child.stdin.end(JSON.stringify(q)+'\n')
  })
  requireThat(!response.error,response.error)
  return response
}
export async function readCode(store,p,name,variant){
  const q=location(store,p,name)
  if(variant!==undefined){
    requireThat(typeof variant==='string'&&/^\.bridget-[0-9a-f]{20}-[0-9a-f]{32}$/.test(variant),invalid)
    q.variant=variant
  }
  const value=await perform(q)
  return {...value,id:q.id,path:q.path,project:p.name,writable:value.writable&&access(store,q.id)}
}
export class FileWrites{
  #receipts=new Map()
  #busy=new Set()
  status(id,path,request){
    const row=this.#receipts.get(request)
    return row?.path===path&&row.id===id?row:{state:'unknown'}
  }
  async write(store,p,{path,text,revision,request=randomUUID()},permitted=()=>true){
    const q=location(store,p,path)
    requireThat(q.path===path&&uuid(request)&&typeof revision==='string'&&/^[a-f0-9]{64}$/.test(revision),invalid)
    requireThat(typeof text==='string'&&text.isWellFormed()&&!/[\0\r]/.test(text)&&Buffer.byteLength(text)<=limit&&
      Buffer.byteLength(JSON.stringify(text))<980000,'Utilisez un texte de 512 Kio maximum, sans caractère binaire.')
    requireThat(access(store,q.id),'Écriture refusée. Vérifiez le droit du Bureau sur le poste et le mode de lecture du projet.')
    requireThat(!this.#receipts.has(request),'Tentative déjà connue. Relisez le fichier et son reçu.')
    const key=resolve(q.root,path).normalize('NFC').toLowerCase()
    requireThat(!this.#busy.has(key),'Ce fichier est déjà en cours d’enregistrement. Relisez-le dans un instant.')
    this.#busy.add(key)
    const row={id:q.id,path,request,state:'pending'}
    this.#receipts.set(request,row)
    if(this.#receipts.size>256)this.#receipts.delete(this.#receipts.keys().next().value)
    try{
      const result=await perform({...q,revision,text},()=>permitted()&&location(store,p,path).root===q.root&&access(store,q.id))
      return Object.assign(row,{revision:result.revision,state:'saved'})
    }catch(error){
      row.state='unknown'
      row.detail=error.message
      throw error
    }finally{this.#busy.delete(key)}
  }
}
