import {guardText} from './secret-text.mjs'
// Seul le navigateur associé qui a préparé un message conserve sa copie.
// Le poste décide de sa remise avec les règles ordinaires du fil.
let prefix=null
let running=false
const retryAt=new Map()

export function openOutbox(owner,station){
  if(owner&&station&&navigator.locks){
    try{
      if(localStorage)prefix='bridget.envois.'+owner+'.'+station+'.'
    }catch{prefix=null}
  }
}
export const outboxReady=()=>prefix!==null
const lock=fn=>navigator.locks.request(prefix,fn)
const scope=id=>prefix+id
const read=key=>JSON.parse(localStorage.getItem(key)||'{"rows":[],"draft":null}')
function write(key,state){
  if(state.rows.length||state.draft)localStorage.setItem(key,JSON.stringify(state))
  else localStorage.removeItem(key)
}
export const outboxRows=thread=>prefix?read(scope(thread)).rows:[]
export const outboxDraft=thread=>prefix?read(scope(thread)).draft:null
export function keepOutboxDraft(f,text){
  guardText(text)
  const key=scope(f.id),state=read(key)
  state.draft={text,version:f.version,generation:f.generation,target:f.target}
  write(key,state)
}
export function clearOutboxDraft(thread,expected){
  if(!prefix)return
  const key=scope(thread),state=read(key)
  if(expected&&JSON.stringify(state.draft)!==JSON.stringify(expected))return
  state.draft=null
  write(key,state)
}
export async function stageOutbox(f,text){
  guardText(text)
  return lock(()=>{
    const key=scope(f.id),state=read(key)
    if(state.rows.length>=20)throw Error('Vingt messages sont déjà sur cet appareil.')
    const row={key:crypto.randomUUID(),thread:f.id,target:f.target,generation:f.generation,text,attempted:false}
    if(f.businessProject)row.businessProject=f.businessProject
    state.rows.push(row)
    state.draft={text:'',version:f.version,generation:f.generation,target:f.target}
    write(key,state)
    return row
  })
}
export async function changeOutbox(thread,id,text){
  guardText(text)
  return lock(()=>{
    const key=scope(thread),state=read(key)
    const row=state.rows.find(item=>item.key===id)
    if(!row||row.attempted)throw Error('La remise de ce message est en cours de vérification.')
    if(text===null)state.rows=state.rows.filter(item=>item!==row)
    else row.text=text
    write(key,state)
  })
}
export async function drainOutbox(send,onChange,canSend){
  if(!prefix||running||!canSend())return
  running=true
  try{
    await navigator.locks.request(prefix+'remise',async()=>{
      const keys=Object.keys(localStorage).filter(key=>key.startsWith(prefix))
      for(const key of keys){
        if((retryAt.get(key)||0)>Date.now())continue
        while(canSend()){
          const request=await lock(()=>{
            const state=read(key),row=state.rows[0]
            if(!row||row.review)return null
            row.attempted=true
            write(key,state)
            const {key:id,thread,target,generation,text,businessProject}=row
            return {key:id,thread,target,generation,text,businessProject}
          })
          if(!request)break
          onChange()
          try{
            const reply=await send(request)
            if(reply?.key!==request.key||reply?.thread!==request.thread)throw Error('Reçu différent')
            if(reply.requiresReview&&!reply.accepted){
              await lock(()=>{
                const state=read(key),row=state.rows.find(item=>item.key===request.key)
                row.review=true
                row.attempted=false
                write(key,state)
              })
              onChange()
              break
            }
            if(!reply.accepted)throw Error('Remise sans confirmation')
          }catch{
            retryAt.set(key,Date.now()+15000)
            break
          }
          await lock(()=>{
            const state=read(key)
            state.rows=state.rows.filter(item=>item.key!==request.key)
            write(key,state)
          })
          onChange(true)
        }
      }
    })
  }finally{running=false}
}
