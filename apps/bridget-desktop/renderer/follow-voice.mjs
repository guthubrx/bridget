import { takeSpeaker,freeSpeaker,canFollow } from './speaker.mjs'
import {attendreSegments as runway} from './vendor/voice-kit.mjs'
import { api,state as s,go,toast } from './ui.mjs'
import { limitedUntil,current,followOnStation } from './client.mjs'

const key='bridget.ecoute.appareil'
const interval=3500
let device,active=new Set(),timer,running=null,reading=null,blocked=false
let revision=0,retryVoiceAt=0,lastSpeaker=''
const panes=new Map(),tracked=new Map(),failures=new Map()
const home=()=>current?.id||''
let busy=()=>false,advance=()=>{}
export const followBusy=()=>!!reading
export function connectVoice(occupied,next){busy=occupied;advance=next}
const allowed=item=>item.post===home()?follows(item.thread):
  panes.get(item.post)?.includes(item.thread)&&tracked.get(item.post)?.has(item.thread)
export function voicePanes(rows){
  const next=new Map()
  for(const {post,id} of rows){
    if(post&&post!==home()){
      if(!next.has(post))next.set(post,[])
      next.get(post).push(id)
    }
  }
  if(JSON.stringify([...panes])===JSON.stringify([...next]))return
  revision++
  panes.clear()
  for(const [post,ids] of next)panes.set(post,ids)
  for(const post of tracked.keys())if(!panes.has(post)){tracked.delete(post);failures.delete(post)}
  if(reading&&!allowed(reading))stopFollowPlayback()
  schedule()
}

function identity(){
  if(!device){
    try{
      device=localStorage.getItem(key)||crypto.randomUUID()
      localStorage.setItem(key,device)
    }catch{device=crypto.randomUUID()}
  }
  return device
}
const request=(params,post=home())=>post===home()?api.voiceFollow({device:identity(),...params}):
  followOnStation(post,'voiceFollow',{device:identity(),...params})
const spoken=(item,segment)=>followOnStation(item.post,'speak',{id:item.id,segment,
  ...(segment===0&&item.announce?{announce:true}:{}),...(item.source?{source:item.source}:{})})
export const follows=thread=>active.has(thread)
export const followBlocked=()=>blocked
export const defaultFollowMode=value=>value==='also'?'also':'transfer'

function receive({threads}){
  const next=new Set(threads)
  if(next.size!==active.size||[...active].some(thread=>!next.has(thread))){
    active=next
    if(reading&&reading.post===home()&&!follows(reading.thread))stopFollowPlayback()
    go('composerControls').catch(()=>{})
  }
}
function schedule(){
  clearTimeout(timer)
  if(active.size||panes.size||failures.size)timer=setTimeout(poll,Math.max(active.size||panes.size?interval:30000,limitedUntil-Date.now()))
}
function release(item){
  item.bufferWait?.abort()
  freeSpeaker(item)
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
  advance()
  schedule()
}
async function load(item,segment){
  const started=performance.now()
  const voice=await (item.pending||spoken(item,segment))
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
  item.pending=spoken(item,segment+1)
  item.pending.catch(()=>{})
}
async function play(item){
  if(reading!==item)return
  if(!allowed(item)||busy()||s.offline||s.stopping)return finish(item)
  try{
    await item.audio.play()
    if(reading!==item)return
    lastSpeaker=item.speaker
    blocked=false
  }catch(error){
    if(reading!==item)return
    if(error.name!=='NotAllowedError'){finish(item);return}
    freeSpeaker(item)
    blocked=true
    go('composerControls').catch(()=>{})
    toast('Touchez la page pour reprendre l’écoute de vos conversations.')
  }
}
export function resumeFollow(){
  if(reading&&blocked&&!reading.resuming){
    const item=reading
    item.resuming=true
    return takeSpeaker(item,true).then(ok=>{if(ok&&reading===item)return play(item)})
      .catch(()=>finish(item)).finally(()=>{item.resuming=false})
  }
}
async function prepare(next){
  const speaker=JSON.stringify([next.post,next.agent||next.thread])
  const item=reading={...next,bufferWait:new AbortController(),speaker,announce:speaker!==lastSpeaker&&(!!lastSpeaker||active.size>1||panes.size>0)}
  try{
    if(!await takeSpeaker(item,true)||reading!==item||busy()||!allowed(item))return finish(item)
    await load(item,0)
    if(reading!==item)return
    if(!allowed(item)||busy()||s.offline||s.stopping)return finish(item)
    const reply=await request({action:'claim',thread:item.thread,id:item.id},item.post)
    if(reading!==item)return
    if(item.post===home())receive(reply)
    if(reply.claimed&&reading===item&&allowed(item)){
      retryVoiceAt=0
      anticipate(item,0)
      await runway((item.audio?.duration||0)/(item.audio?.playbackRate||1),item.started,[item.pending],item.bufferWait.signal)
      await play(item)
    }
    else finish(item)
  }catch{
    retryVoiceAt=Date.now()+30000
    finish(item)
  }
}
async function checkPost(post,scope,stamp){
  try{
    const reply=await request({action:'poll',detail:true,...(scope?{scope}:{})},post)
    if(revision!==stamp||!Array.isArray(reply.threads))return
    if(!scope)receive(reply)
    else{
      const eligible=new Set(reply.threads.filter(t=>scope.includes(t)))
      tracked.set(post,eligible)
      if(reading?.post===post&&!eligible.has(reading.thread))stopFollowPlayback()
    }
    failures.delete(post)
    const next=reply.next
    if(next&&allowed({...next,post})&&Number.isSafeInteger(next.id))return {...next,post}
  }catch{
    const n=(failures.get(post)||0)+1
    failures.set(post,n)
    if(reading?.post===post)stopFollowPlayback()
  }
}
async function check(){
  const stamp=revision
  try{
    if(s.offline||s.stopping||!canFollow()){stopFollowPlayback();return}
    const found=await Promise.all([checkPost(home(),null,stamp),...[...panes].map(([post,scope])=>checkPost(post,scope,stamp))])
    if(stamp!==revision||reading||busy()||Date.now()<retryVoiceAt)return
    const next=found.filter(Boolean).sort((a,b)=>(a.time||0)-(b.time||0)||a.post.localeCompare(b.post)||a.id-b.id)[0]
    if(next&&allowed(next))await prepare(next)
  }finally{schedule()}
}
function poll(){
  if(!running)running=check().finally(()=>{running=null})
  return running
}
export async function changeFollow(thread,mode){
  if(mode!=='stop'&&!canFollow())throw Error('Ce navigateur ne peut pas coordonner les lectures. Ouvrez le Bureau en HTTPS ou choisissez Écouter sous une réponse.')
  const stamp=++revision
  const reply=await request({action:'set',thread,mode})
  if(stamp!==revision)return follows(thread)
  receive(reply)
  const f=s.f
  if(f?.id===thread&&mode!=='stop')f.voiceManaged=true
  await go('composerControls')
  schedule()
  return follows(thread)
}
export function startFollowVoice(){
  // Un geste explicite peut débloquer le navigateur après un retour sur la page.
  document.addEventListener('pointerdown',resumeFollow)
  document.addEventListener('visibilitychange',()=>{
    if(!document.hidden)poll()
  })
  window.addEventListener('pagehide',stopFollowPlayback)
  window.addEventListener('offline',stopFollowPlayback)
  poll()
}
