import { $,state as s,icon,esc,register,dismiss,closeDialog,webVisibility,api,done,statusNames } from './ui.mjs'
import {browser,stations} from './client.mjs'
import {stopVoice} from './conversation.mjs'
import {stopFollowPlayback} from './follow-voice.mjs'
import {lockVault} from './vault-ui.mjs'
import {publicText} from './public-text.mjs'

let surface,clock,details=false,busy=false,previous,thread
const key='bridget.diffusion'
export const sharing=()=>document.documentElement.hasAttribute('data-diffusion')
const visible=()=>surface?.isConnected
function refresh(){
  if(!visible())return
  const f=s.f
  if(f?.id!==thread){
    thread=f?.id
    details=false
  }
  const messages=(f?.messages||[]).filter(m=>['user','assistant'].includes(m.role)&&m.body).slice(-8)
  const running=(f?.jobs||[]).find(job=>!done(job))
  const names=[s.p?.name,f?.title,...(stations?.stations||[]).flatMap(p=>[p.id,p.label]),...s.agents.map(a=>a.name)]
  const list=$('.broadcastLog',surface)
  const change=$('[data-share=text]',surface)
  change.hidden=!messages.length
  change.textContent=details?'Masquer le texte':'Afficher le texte filtré'
  change.setAttribute('aria-pressed',String(details))
  const status=running&&Object.hasOwn(statusNames,running.phase)?statusNames[running.phase]:''
  const html='<div class="broadcastKicker">'+icon('ShieldCheck',18)+'<span>'+(f?'Conversation':'Bureau')+'</span>'+
    (status?'<span class="broadcastPhase">'+esc(status)+'</span>':'')+'</div>'+
    (messages.length?messages.map(m=>{
      const human=m.role==='user'
      const body=details?publicText(m.body,names):''
      return '<article class="'+(human?'fromMe':'fromAgent')+'"><strong>'+(human?'Vous':'Agent')+'</strong>'+
        (body&&body!=='Contenu masqué'?'<p>'+esc(body)+'</p>':'<div class="abstractText" aria-label="Contenu masqué"><i></i><i></i>'+(human?'':'<i></i>')+'</div>')+'</article>'
    }).join(''):'<div class="broadcastBlank">'+icon('ShieldCheck',44)+'<strong>Informations privées masquées</strong><p>La vue du Bureau est conservée.</p></div>')
  if(list.snapshot!==html){
    const pinned=!list.snapshot||list.scrollHeight-list.clientHeight-list.scrollTop<35
    list.innerHTML=html
    list.snapshot=html
    if(pinned)list.scrollTop=list.scrollHeight
  }
}
function action(key,text,symbol=''){
  return '<button type="button" class="bt outlined" data-share="'+key+'">'+icon(symbol)+'<span>'+esc(text)+'</span></button>'
}
function draw(){
  if(visible())return
  details=false
  previous=document.activeElement
  getSelection()?.removeAllRanges()
  previous?.blur?.()
  dismiss()
  if($('#modal'))closeDialog()
  stopVoice()
  stopFollowPlayback()
  const d=document.createElement('dialog')
  d.className='broadcast'
  d.id='diffusion'
  d.setAttribute('aria-labelledby','shareTitle')
  d.innerHTML='<header><strong id="shareTitle">'+icon('ScreenShare',19)+'Diffusion</strong>'+
    (stations?.vault?action('lock',stations.vault.local?'Verrouiller le coffre':'Fermer l’accès au coffre','LockKeyhole'):'')+action('leave','Quitter la diffusion','ScreenShareOff')+'</header>'+
    '<main class="broadcastLog"></main><footer><div><p role="status">Annuaire, fichiers, outils et quotas masqués.</p>'+
    '<small>Le filtre ne reconnaît pas tous les noms ou détails privés.</small></div>'+action('text','Afficher le texte filtré')+'</footer>'
  d.oncancel=e=>e.preventDefault()
  d.onclick=async e=>{
    const button=e.target.closest('button[data-share]')
    if(!button||busy)return
    if(button.dataset.share==='text'){
      details=!details
      refresh()
      return
    }
    busy=true
    const info=$('[role=status]',d)
    try{
      if(button.dataset.share==='lock'){
        try{info.textContent=await lockVault()}
        catch{info.textContent='Verrouillage non confirmé. Vérifiez le Mac.'}
        return
      }
      if(!browser)await api.diffusion({enabled:false})
      sessionStorage.removeItem(key)
      clearInterval(clock)
      delete document.documentElement.dataset.diffusion
      d.close()
      d.remove()
      surface=null
      details=false
      if(previous?.isConnected)previous.focus({preventScroll:true})
      previous=null
      webVisibility()
    }catch{info.textContent='Impossible de quitter la diffusion. Rechargez la fenêtre.'}
    finally{busy=false}
  }
  $('#desktop').append(d)
  surface=d
  d.showModal()
  refresh()
  clock=setInterval(refresh,1100)
}
async function protect(){
  if(visible())return
  try{
    sessionStorage.setItem(key,'1')
    if(sessionStorage.getItem(key)!=='1')throw Error()
  }catch{throw Error('Diffusion indisponible. Autorisez le stockage de session avant de partager cet écran.')}
  document.documentElement.dataset.diffusion=''
  webVisibility()
  draw()
  if(!browser){
    try{await api.diffusion({enabled:true})}
    catch{$('[role=status]',surface).textContent='Masquage du navigateur non confirmé. Ne partagez pas encore la fenêtre.'}
  }
}
export function startDiffusion(){
  register({diffusion:protect})
  window.addEventListener('keydown',e=>{
    if(!sharing())return
    e.stopImmediatePropagation()
    if(e.key==='Escape'||(!e.metaKey&&!e.ctrlKey&&!['Tab','Enter',' ','Home','End','ArrowDown','ArrowUp','PageDown','PageUp'].includes(e.key)))e.preventDefault()
  },true)
  window.addEventListener('pagehide',()=>{details=false;refresh()})
  if(sharing())return protect()
}
