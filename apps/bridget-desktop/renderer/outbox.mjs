import {guardText} from './secret-text.mjs'
// Seul le navigateur associé qui a préparé un message conserve sa copie.
// Le poste décide de sa remise avec les règles ordinaires du fil.
let prefix=null
let running=false
const retryAt=new Map()

export function openOutbox(owner,station){
  prefix=null
  if(owner&&station&&navigator.locks){
    try{
      if(localStorage)prefix='bridget.envois.'+owner+'.'+station+'.'
    }catch{prefix=null}
  }
}
export const outboxReady=()=>prefix!==null
export const resumeOutbox=()=>retryAt.clear()
const lock=(fn,owner=prefix)=>navigator.locks.request(owner,()=>{
  if(!owner||owner!==prefix)throw Error('Le poste actif a changé. La remise est suspendue.')
  return fn()
})
const scope=id=>prefix+id
const read=key=>JSON.parse(localStorage.getItem(key)||'{"rows":[],"draft":null}')
function write(key,state){
  if(state.rows.length||state.draft)localStorage.setItem(key,JSON.stringify(state))
  else localStorage.removeItem(key)
}
export const outboxRows=thread=>prefix?read(scope(thread)).rows:[]
export const outboxDraft=thread=>prefix?read(scope(thread)).draft:null
function localDraft(f,text){
  return {text,version:f.version,generation:f.generation,target:f.target,recipient:f.offlineRecipient,
    plain:!f.draft?.files?.length&&!f.draft?.refs?.length}
}
// La fermeture d’une page peut interrompre la réponse à une sauvegarde.
// Une copie de texte identique suffit seulement dans le même fil sans pièces.
export function sameDraftRecipient(local,f){
  return !f.archived&&f.generation===local.generation&&f.target===local.target&&
    (local.recipient===undefined||f.offlineRecipient===local.recipient)
}
export function draftRecovery(local,f){
  if(!sameDraftRecipient(local,f)||!Number.isSafeInteger(local.version)||f.version<local.version)return 'conflict'
  if(local.plain!==false&&local.text===f.draft.text&&!f.draft.files?.length&&!f.draft.refs?.length)return 'same'
  return f.version===local.version?'save':'conflict'
}
export function combineReferences(remote=[],local=[]){
  const unique=new Map()
  for(const ref of [...remote,...local]){
    const key=ref.message+'\n'+(ref.quote||'').trim()
    if(!unique.has(key))unique.set(key,ref)
  }
  if(unique.size>8)throw Error('La fusion dépasse huit références. Les deux brouillons sont conservés. Choisissez la version à garder.')
  return [...unique.values()]
}
export function keepOutboxDraft(f,text){
  guardText(text)
  const key=scope(f.id),state=read(key)
  state.draft=localDraft(f,text)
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
    const row={key:crypto.randomUUID(),thread:f.id,target:f.target,generation:f.generation,recipient:f.offlineRecipient,text,attempted:false}
    if(f.businessProject)row.businessProject=f.businessProject
    state.rows.push(row)
    state.draft=localDraft(f,'')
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
    const owner=prefix
    const active=()=>owner===prefix&&canSend()
    await navigator.locks.request(owner+'remise',async()=>{
      if(!active())return
      const keys=Object.keys(localStorage).filter(key=>key.startsWith(owner)&&!key.slice(owner.length).includes('.'))
      for(const key of keys){
        if((retryAt.get(key)||0)>Date.now())continue
        while(active()){
          const request=await lock(()=>{
            const state=read(key),row=state.rows[0]
            if(!row||row.review||key!==scope(row.thread)||!active())return null
            const {key:id,thread,target,generation,recipient,text,businessProject,attempted}=row
            row.attempted=true
            write(key,state)
            return {key:id,thread,target,generation,recipient,text,businessProject,attempted}
          },owner)
          if(!request||!active())break
          onChange()
          try{
            if(!active())return
            const reply=await send(request)
            if(prefix!==owner)return
            if(reply?.key!==request.key||reply?.thread!==request.thread)throw Error('Reçu différent')
            if(reply.requiresReview&&!reply.accepted){
              await lock(()=>{
                const state=read(key),row=state.rows.find(item=>item.key===request.key)
                if(!row)return
                row.review=true
                row.attempted=false
                write(key,state)
              },owner)
              onChange()
              break
            }
            if(reply.accepted!==true||reply.requiresReview)throw Error('Remise sans confirmation')
          }catch{
            retryAt.set(key,Date.now()+15000)
            break
          }
          await lock(()=>{
            const state=read(key)
            state.rows=state.rows.filter(item=>item.key!==request.key)
            write(key,state)
          },owner)
          retryAt.delete(key)
          onChange(true)
        }
      }
    })
  }finally{running=false}
}
