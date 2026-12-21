// Seules les lectures de la source occupent ce fil de travail. Une lecture
// lente doit laisser disponibles les messages, brouillons et reçus du bureau.
import { Worker,workerData,parentPort } from 'node:worker_threads'
import { Reader } from './archive.mjs'

const operations=['version','index','rows','heads','since','turns','current','stamp','stamps','items']
const error=e=>Object.assign(Error(e.message),{code:e.code,errcode:e.errcode})

export class SourceReader {
  constructor(source){
    this.verified=new Map()
    const worker=this.worker=new Worker(new URL(import.meta.url),{workerData:{source,kind:'bureau-lecture'},execArgv:[]})
    const failed=e=>{
      this.failure=error(e)
      this.pending?.reject(this.failure)
      this.pending=null
    }
    worker.on('error',failed)
    worker.on('exit',()=>failed(Error('La lecture de la source est fermée.')))
    worker.on('message',({value,problem})=>{
      const pending=this.pending
      this.pending=null
      if(problem)pending.reject(error(problem))
      else pending.resolve(value)
    })
    for(const name of operations)this[name]=(...args)=>new Promise((resolve,reject)=>{
      if(this.failure)return reject(this.failure)
      if(this.pending)return reject(Error('Une lecture est déjà en cours.'))
      this.pending={resolve,reject}
      try{worker.postMessage({name,args})}
      catch(e){this.pending=null;reject(e)}
    })
  }
  close(){
    this.worker.postMessage(null)
    this.worker.unref()
    this.verified.clear()
  }
}

// Ne transmettre ni les réglages du moteur, ni les informations internes des
// tours. Les textes et les détails sont chargés un tour à la fois.
function turn(r){
  if(!r||r.legacy)return r
  const {thread_id,run_id,ordinal,requested_at,completed_at,status,provider,payload_json}=r
  return {thread_id,run_id,ordinal,requested_at,completed_at,status,provider,
    payload_json:JSON.stringify({startedAt:JSON.parse(payload_json||'{}')?.startedAt})}
}
if(parentPort&&workerData?.kind==='bureau-lecture'){
  const reader=new Reader(workerData.source)
  parentPort.on('message',request=>{
    if(!request){reader.close();parentPort.close();return}
    const {name,args}=request
    try{
      if(!operations.includes(name))throw Error('Lecture inconnue.')
      const result=reader[name](...args)
      const value=name==='turns'||name==='since'?result.map(turn):name==='current'?turn(result):result
      parentPort.postMessage({value})
    }catch(e){
      parentPort.postMessage({problem:{message:e.message,code:e.code,errcode:e.errcode}})
    }
  })
}
