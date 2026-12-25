import {runway} from './buffer.mjs'
import { api,state as s,go,toast } from './ui.mjs'
import { limitedUntil } from './client.mjs'

const key='bridget.ecoute.appareil'
const interval=3500
let device,active=new Set(),timer,running=null,reading=null,blocked=false
let revision=0,failures=0,retryVoiceAt=0

function identity(){
  if(!device){
    try{
      device=localStorage.getItem(key)||crypto.randomUUID()
      localStorage.setItem(key,device)
    }catch{device=crypto.randomUUID()}
  }
  return device
}
const request=params=>api.voiceFollow({device:identity(),...params})
export const follows=thread=>active.has(thread)
export const followBlocked=()=>blocked
export const defaultFollowMode=value=>value==='also'?'also':'transfer'

function receive({threads}){
  const next=new Set(threads)
  if(next.size!==active.size||[...active].some(thread=>!next.has(thread))){
    active=next
    if(reading&&!follows(reading.thread))stopFollowPlayback()
    go('composerControls').catch(()=>{})
  }
}
function schedule(){
  clearTimeout(timer)
  if(active.size)timer=setTimeout(poll,Math.max(interval,limitedUntil-Date.now()))
}
function release(item){
  item.audio?.pause()
  if(item.audio){
    item.audio.onended=item.audio.onerror=null
    item.audio.removeAttribute('src')
  }
  if(item.url)URL.revokeObjectURL(item.url)
  item.audio=null
  item.url=null
}
export function stopFollowPlayback(){
  if(reading)release(reading)
  reading=null
  blocked=false
}
function finish(item){
  if(reading!==item)return
  stopFollowPlayback()
  schedule()
}
async function load(item,segment){
  const started=performance.now()
  const voice=await (item.pending||api.speak({id:item.id,segment,...(item.source?{source:item.source}:{})}))
  item.pending=null
  if(reading!==item)return
  if(!segment){
    item.source=voice.actualSource||null
    item.total=Number(voice.total)||1
  }
  const bytes=typeof voice.audio==='string'?Uint8Array.from(atob(voice.audio),c=>c.charCodeAt(0)):
    new Uint8Array(voice.audio?.data??voice.audio)
  const url=URL.createObjectURL(new Blob([bytes],{type:'audio/wav'}))
  if(item.url)URL.revokeObjectURL(item.url)
  item.url=url
  item.audio??=new Audio()
  item.audio.onended=()=>{
    if(segment+1>=item.total)finish(item)
    else load(item,segment+1).then(()=>{anticipate(item,segment+1);return play(item)}).catch(()=>finish(item))
  }
  item.audio.onerror=()=>finish(item)
  item.audio.src=url
  item.audio.playbackRate=voice.speedApplied===true?1:(Number(s.prefs?.speed)||175)/175
  item.audio.preservesPitch=true
  item.started=started
}
function anticipate(item,segment){
  if(reading!==item||segment+1>=item.total)return
  item.pending=api.speak({id:item.id,segment:segment+1,...(item.source?{source:item.source}:{})})
  item.pending.catch(()=>{})
}
async function play(item){
  if(reading!==item||!follows(item.thread))return
  try{
    await item.audio.play()
    blocked=false
  }catch(error){
    if(reading!==item)return
    if(error.name!=='NotAllowedError'){finish(item);return}
    blocked=true
    go('composerControls').catch(()=>{})
    toast('Touchez la page pour reprendre l’écoute de vos conversations.')
  }
}
export function resumeFollow(){
  if(reading&&blocked)return play(reading)
}
async function prepare(next){
  const item=reading={...next}
  try{
    await load(item,0)
    if(reading!==item)return
    const reply=await request({action:'claim',thread:item.thread,id:item.id})
    receive(reply)
    if(reply.claimed){
      retryVoiceAt=0
      anticipate(item,0)
      await runway((item.audio?.duration||0)/(item.audio?.playbackRate||1),item.started,[item.pending])
      await play(item)
    }
    else finish(item)
  }catch{
    retryVoiceAt=Date.now()+30000
    finish(item)
  }
}
async function check(){
  const stamp=revision
  try{
    const reply=await request({action:'poll'})
    if(revision!==stamp)return
    failures=0
    receive(reply)
    if(!reading&&reply.next&&Date.now()>=retryVoiceAt&&follows(reply.next.thread))await prepare(reply.next)
  }catch{
    if(++failures>=3)stopFollowPlayback()
  }finally{schedule()}
}
function poll(){
  if(!running)running=check().finally(()=>{running=null})
  return running
}
export async function changeFollow(thread,mode){
  const stamp=++revision
  const reply=await request({action:'set',thread,mode})
  if(stamp!==revision)return follows(thread)
  receive(reply)
  const f=s.f
  if(f?.id===thread&&mode!=='stop')f.voiceManaged=true
  await go('composerControls')
  if(active.size)schedule()
  return follows(thread)
}
export function startFollowVoice(){
  // Un geste explicite peut débloquer le navigateur après un retour sur la page.
  document.addEventListener('pointerdown',resumeFollow)
  document.addEventListener('visibilitychange',()=>{
    if(!document.hidden&&active.size)poll()
  })
  window.addEventListener('pagehide',stopFollowPlayback)
  poll()
}
