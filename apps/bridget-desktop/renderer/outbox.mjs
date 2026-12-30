import {checkDraft,referenceLimit} from './text-size.mjs'
import {guardText} from './secret-text.mjs'
// Seul le navigateur associé qui a préparé un message conserve sa copie.
// Le poste décide de sa remise avec les règles ordinaires du fil.
let prefix=null
let running=false
const retryAt=new Map()

export function openOutbox(owner,station){
  switching.clear()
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
  try{
    if(state.rows.length||state.draft)localStorage.setItem(key,JSON.stringify(state))
    else localStorage.removeItem(key)
  }catch(error){
    if(error?.name!=='QuotaExceededError')throw error
    throw Error('Espace insuffisant dans ce navigateur. La modification locale n’a pas été enregistrée. Conservez votre saisie et vérifiez les messages en attente avant tout nouvel envoi.')
  }
}
export const outboxRows=thread=>prefix?read(scope(thread)).rows:[]
// Seule la page visible est mise en forme. En cas de coupure, montrer
// d’abord le message dont le reçu manque ou le destinataire est à vérifier.
export function outboxPage(f,requested){
  const size=20,all=outboxRows(f.id)
  if(!all.length)return {rows:[],offset:0,size,total:0}
  const known=new Set(f.messages.map(m=>m.job))
  for(const row of f.waiting||[])known.add(row.id)
  const rows=all.filter(row=>!known.has(row.key))
  const total=rows.length,last=Math.floor(Math.max(total-1,0)/size)*size
  const offset=Number.isSafeInteger(requested)&&requested>=0&&requested%size===0?Math.min(requested,last):
    rows[0]?.attempted||rows[0]?.review||rows[0]?.queueFull?0:last
  return {rows:rows.slice(offset,offset+size),offset,size,total}
}
// Une première frappe peut précéder la fin de la sauvegarde du volet voisin.
// La garder en mémoire dans cette fenêtre, sans la mettre en file d'envoi.
const switching=new Map()
const replaced=new WeakMap()
export const outboxDraft=thread=>switching.get(thread)??(prefix?read(scope(thread)).draft:null)
export function holdPaneDraft(f,text){
  guardText(text)
  checkDraft(text)
  const prior=outboxDraft(f.id)
  const held=prior?{...prior,text}:localDraft(f,text)
  // Ne retirer du disque que la copie de départ, jamais une édition
  // intervenue dans une autre fenêtre pendant le changement de volet.
  if(prior)replaced.set(held,replaced.get(prior)??prior)
  switching.set(f.id,held)
}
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
  if(unique.size>referenceLimit)throw Error(`La fusion dépasse ${referenceLimit} références. Les deux brouillons sont conservés. Choisissez la version à garder.`)
  return [...unique.values()]
}
export function keepOutboxDraft(f,text){
  guardText(text)
  if(text!==null)checkDraft(text)
  const key=scope(f.id),state=read(key)
  state.draft=localDraft(f,text)
  write(key,state)
  switching.delete(f.id)
}
export function clearOutboxDraft(thread,expected){
  const held=switching.get(thread)
  if(held&&(!expected||expected===held))switching.delete(thread)
  if(!prefix)return
  const key=scope(thread),state=read(key)
  if(expected&&JSON.stringify(state.draft)!==JSON.stringify(replaced.get(expected)??expected))return
  state.draft=null
  write(key,state)
}
export async function stageOutbox(f,text){
  guardText(text)
  if(text!==null)checkDraft(text)
  return lock(()=>{
    const key=scope(f.id),state=read(key)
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
  if(text!==null)checkDraft(text)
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
            delete row.queueFull
            row.attempted=true
            write(key,state)
            return {key:id,thread,target,generation,recipient,text,businessProject,attempted}
          },owner)
          if(!request||!active())break
          onChange()
          let reply
          try{
            if(!active())return
            reply=await send(request)
            if(prefix!==owner)return
            if(reply?.key!==request.key||reply?.thread!==request.thread)throw Error('Reçu différent')
            if(!reply.requiresReview&&reply.accepted===false&&Number.isSafeInteger(reply.queueFull)&&reply.queueFull>0){
              await lock(()=>{
                const state=read(key),row=state.rows[0]
                if(row?.key!==request.key)return
                row.queueFull=reply.queueFull
                row.attempted=false
                write(key,state)
              },owner)
              retryAt.set(key,Date.now()+15000)
              onChange()
              break
            }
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
          onChange(true,reply.queueWarning)
        }
      }
    })
  }finally{running=false}
}
