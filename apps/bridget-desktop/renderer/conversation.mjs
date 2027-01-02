import {mountContactHistory as mountTimeline,mountBranches} from './contact-history.mjs'

export function contactSection(a){
  return '<section class="contactHistory" data-contact="'+esc(a.id)+'"><div class="contactBody"></div></section>'
}
// Les messages du Bureau gardent leurs propres nœuds, actions et reçus.
// Intercaler les événements publiés sans réécrire ces messages au suivi.
export function terminalSlot(m){
  return '<div class="terminalTurn terminalSlot" data-terminal-after="'+Number(m.time)+'"></div>'
}

const openedPages=new WeakSet()
export function mountContactHistory(panel,a,empty,valid,thread,retained=false){
  if(!panel?.isConnected||!valid())return
  const page=thread.terminalPage
  const fresh=page&&typeof page==='object'&&!openedPages.has(page)&&!thread.offline&&!thread.archived&&
    !thread.silenioProtected&&!thread.silenioActiveHandle&&(!thread.hostStation||thread.hostStation===post?.id)
  if(fresh)openedPages.add(page)
  mountTimeline(panel,a,empty,valid,{
    threadId:thread.id,generation:thread.generation,terminalPage:fresh?page:undefined,
    retained:retained&&!thread.offline&&!thread.archived&&thread.custody==='active'&&
      !thread.silenioProtected&&!thread.silenioActiveHandle&&thread.generation===(a.generation??0),
    terminalCache:terminalCache(browser?stations?.outboxOwner:'local',post?.id,thread),
    post:()=>post,api,esc,button,avatar,note,userProse,messageTime,displayMachine,wirePublic,publishedSteps,liveDuration})
}
import {secondsLabel} from './limit-values.mjs'
import {queuedMessage,directActivity,watchLabel,waitingLabel,pendingStart,messageCaption,messageLabel,storedOnly,localCaption} from './message-state.mjs'
import { turnDuration } from './timings.mjs'
import {attendreSegments as runway} from './vendor/voice-kit.mjs'
import {address} from './passage.mjs'
import { browser,stations,current as post,picture,pdfBytes,limitedUntil,sentRequests,takeSentRequest } from './client.mjs'
import { mountResults,publications,startResults } from './results.mjs'
import { atBottom,updateFeed } from './feed.mjs'
import { $,all,state as s,api,agent,target,esc,icon,button,go,register,avatar,time,messageTime,duration,
  done,note,toast,enabled,formDialog,area,clamp,fail } from './ui.mjs'
import { otherMessage,priorActivity,sourceNotice,rememberSteps,wiredSteps,ensureVisibleInFeed } from './history.mjs'
import { displayMachine } from './subscriptions.mjs'
import { markWork } from './mission.mjs'
import { prose,userProse } from './prose.mjs'
import { pinQuestion } from './question-pin.mjs'
import { mountMinimap } from './minimap.mjs'
import { publishedSteps,wirePublic } from './story.mjs'
import { openLightbox } from './lightbox.mjs'
import { readEnvelope,relayTarget,withoutRelay } from './envelope.mjs'
import { echoes } from './echoes.mjs'
import { forkMark,messageGestures,refChips,refreshAside,queuePages,mailSender,requestBody } from './branches.mjs'
import { startSelection } from './selection.mjs'
import { newPhrases,wholeNotes } from './narration.mjs'
import { outboxRows,outboxPage,changeOutbox } from './outbox.mjs'
import { takeSpeaker,hasSpeaker,freeSpeaker } from './speaker.mjs'
import { stopFollowPlayback,connectVoice,followBusy } from './follow-voice.mjs'
import { assistantSilenioBadge, assistantSilenioWarning, userSilenioBadge } from './silenio-ui.mjs'
import { applyChunkDelta,splitStableMarkdownBlocks,terminalCache } from './read-cache.mjs'

export { prose }

const versions=new Map()
const streamTimers=new Map()
const audioNotices=new Map()
const preparedBriefs=new Set()
const seenLastAssistant=new Map()
const BRIEF_LABELS={essentiel:'Essentiel',court:'Court',detaille:'Détaillé',complet:'Texte complet'}
let player=null,preparing=null
// Lectures automatiques en attente, les phrases du travail puis la réponse.
let queue=[]
const toldPhrases=new Set(),muted=new Set()
const MAX_WAITING=3
const openStates=new Set()
const message=id=>s.f?.messages.find(m=>m.id===Number(id))
const job=id=>s.f?.jobs.find(j=>j.key===id)
function activeBriefLevel(){
  if(s.p?.settings?.spokenBriefDisabled)return 'complet'
  const level=s.prefs?.briefLevel
  return ['essentiel','court','detaille','complet'].includes(level)?level:'court'
}
function takeSpokenReply(f){
  let latest=null
  for(let i=f.messages.length-1;i>=0;i--){
    const m=f.messages[i]
    if(m.role!=='assistant'||m.meta?.partial||echo.hidden.has(m.id))continue
    // Une réponse synchronisée peut remplacer celle du reçu sans porter sa clé.
    const key=echo.answers.get(m.id)?.key||m.job
    if(takeSentRequest(f.id,key))latest??=m
  }
  return latest
}
function finished(p){
  return p.kind==='webaudio'?p.ended:p.audio.ended&&p.segment+1>=p.total
}
function collectPhrases(f){
  const keys=sentRequests(f.id)
  if(!keys.length)return
  const found=newPhrases(f,keys,echo,toldPhrases)
  while(toldPhrases.size>4000)toldPhrases.delete(toldPhrases.values().next().value)
  if(f.voiceManaged||!agent(f.agent)?.auto_speak||s.settingsOpen)return
  for(const p of found)if(!muted.has(p.request))queue.push({id:p.message,thread:f.id,phrase:p})
  // Si la voix a pris du retard, rester près de ce que fait l'agent.
  while(queue.filter(item=>item.phrase).length>MAX_WAITING)queue.splice(queue.findIndex(item=>item.phrase),1)
  playNext()
}
function queueReply(m){
  // Une ancienne lecture laissée en pause ne retient pas la nouvelle réponse.
  if(player&&!player.phrase&&!finished(player)&&isPlayerPaused(player)){queue=[];releaseVoice()}
  // Le suivi du travail se replie : la phrase en cours se commande depuis la réponse.
  for(const item of [player,preparing,...queue])if(item?.phrase)item.id=m.id
  queue.push({id:m.id,thread:m.thread})
  if((player||preparing)?.phrase)renderConversation()
  playNext()
}
function playNext(){
  if(document.documentElement.hasAttribute('data-diffusion')){queue=[];return}
  if(followBusy()||preparing||player&&!finished(player))return
  const next=queue.shift()
  if(!next){
    if(player?.phrase){releaseVoice();renderConversation()}
    return
  }
  if(s.f?.id!==next.thread){queue=[];return}
  speakMessage(next.id,{auto:true,phrase:next.phrase||null}).catch(error=>{
    if(/autoris|autoplay|notallowed/i.test(String(error?.message||'')))toast('Cliquez dans la page pour autoriser la lecture automatique.')
    if(next.phrase){
      // Ne pas répéter la même panne à chaque phrase. La réponse sera tentée.
      muted.add(next.phrase.request)
      queue=queue.filter(item=>!item.phrase)
    }
    playNext()
  })
}
function maybePrepareBrief(){
  const f=s.f
  if(!f||s.offline||f.hasNewer||!api.prepareBrief)return
  if(f.voiceManaged&&(preparing?.auto||player?.auto||queue.length))stopVoice()
  collectPhrases(f)
  let last=null
  for(let i=f.messages.length-1;i>=0;i--){
    const m=f.messages[i]
    if(m.role==='assistant'&&!m.agentMail&&!m.meta?.partial){last=m;break}
  }
  const prev=seenLastAssistant.get(f.id)
  if(!last){
    if(prev==null)seenLastAssistant.set(f.id,0)
    return
  }
  const arrived=prev!=null&&last.id>prev
  seenLastAssistant.set(f.id,Math.max(prev||0,last.id))
  const owner=agent(f.agent)
  const reply=takeSpokenReply(f)
  if(reply&&!f.voiceManaged&&owner?.auto_speak&&!s.settingsOpen){
    queueReply(reply)
    return
  }
  const level=activeBriefLevel()
  if(last.meta?.protectedReply||level==='complet')return
  const recent=Date.now()-Number(last.time||0)<5*60*1000
  if(!arrived&&!recent)return
  const key=[last.id,level,s.prefs?.briefModel||'auto',last.body?.length||0].join('|')
  if(preparedBriefs.has(key))return
  if(preparedBriefs.size>200)preparedBriefs.clear()
  preparedBriefs.add(key)
  api.prepareBrief({id:last.id}).catch(()=>{})
}
const botName=j=>j?.kind==='delegate'?'Sous-agent':j?.payload?.name||''

const pendingImages=new Map()
export async function loadImageSrc(projectId,fileId,{thumb=false}={}){
  const key=JSON.stringify([post?.id,projectId,fileId,thumb?1:0])
  if(pendingImages.has(key))return pendingImages.get(key)
  const pending=picture(projectId,fileId,{directUrl:true,thumb}).catch(()=>null).finally(()=>pendingImages.delete(key))
  pendingImages.set(key,pending)
  return pending
}

export const openImageLightbox=(projectId,file,name='Image')=>
  openLightbox({file,name,load:id=>loadImageSrc(projectId,id,{thumb:false})})

// Ne demander que les images proches de la lecture. Le chargement différé
// de la balise img seule arrive trop tard, après le transfert de la pièce.
const watching=new Map(),visible=new Set()
let loading=0
const observer=new IntersectionObserver(entries=>{
  for(const {target:el,isIntersecting} of entries){
    if(isIntersecting&&watching.has(el))visible.add(el)
    else visible.delete(el)
  }
  loadVisible()
},{rootMargin:'320px'})
function forget(el){
  observer.unobserve(el)
  watching.delete(el)
  visible.delete(el)
}
function loadVisible(){
  for(const el of visible){
    if(loading>=3||s.offline||limitedUntil>Date.now())return
    const project=watching.get(el)
    forget(el)
    if(!el.isConnected)continue
    el.dataset.loaded='1'
    loading++
    loadImageSrc(project,el.dataset.imgFile,{thumb:true}).then(src=>{
      if(!src){
        delete el.dataset.loaded
        el.retryAt=Math.max(Date.now()+15000,limitedUntil)
        return
      }
      if(!el.isConnected)return
      const img=document.createElement('img')
      img.decoding='async'
      img.loading='lazy'
      img.src=src
      img.alt=el.dataset.imgName||'Image'
      img.onerror=()=>{
        if(!el.isConnected)return
        img.remove()
        delete el.dataset.loaded
        el.retryAt=Math.max(Date.now()+15000,limitedUntil)
      }
      img.onload=()=>el.querySelector('.thumbFallback')?.remove()
      el.prepend(img)
    }).finally(()=>{loading--;loadVisible()})
  }
}
export function hydrateImageThumbs(root,projectId=s.f?.project){
  if(!root||!projectId)return
  for(const el of watching.keys())if(!el.isConnected)forget(el)
  for(const el of all('[data-img-file]',root)){
    if(!el.dataset.imgFile||el.dataset.loaded||watching.has(el)||el.retryAt>Date.now())continue
    watching.set(el,projectId)
    observer.observe(el)
  }
  loadVisible()
}

function disclosure(key,summary,body,cls='',tip=''){
  return '<details class="'+cls+'" data-collapse="'+esc(key)+'" '+(openStates.has(key)?'open':'')+'><summary data-tip="'+esc(tip)+'">'+
    icon('ChevronRight',14)+summary+'</summary>'+body+'</details>'
}
function liveDuration(ms){
  const seconds=Math.max(0,Math.floor(ms/1000))
  const minutes=Math.floor(seconds%3600/60)
  return (seconds>=3600?Math.floor(seconds/3600)+' h ':'')+
    (seconds>=60?minutes+' min ':'')+seconds%60+'s'
}
function sourceLabel(job,text){
  if(!job?.details?.collective?.channel)return esc(text)
  return '<button type="button" class="channelOpen" data-act="activeDiscussion" data-id="'+esc(job.key)+
    '" data-tip="Voir les participants et leurs messages.">'+esc(text)+' '+icon('ChevronRight',12)+'</button>'
}
export function collectiveLine(f){
  const j=f.jobs?.findLast(job=>job.kind==='mission')
  const signal=(j?.ended||j?.details?.waiting)&&j.details?.collective
  if(!signal||f.hasNewer)return ''
  const active=signal.state==='active'
  const label=active?'Échange entre agents en cours':signal.state==='ended'?'Échange entre agents terminé':'Échange entre agents interrompu'
  const status=signal.name?((active?'Travaille pour ':signal.state==='ended'?'Travail terminé pour ':'Travail interrompu pour ')+signal.name+(signal.collective?' · Fil collectif':'')):label
  return '<div class="storyNow'+(active?' isThinking':' isQuiet')+'" role="status"><i></i><span>'+sourceLabel(j,status)+'</span><time>'+hour(signal.at)+'</time></div>'
}
export function liveStatus(j,count=0){
  const machine=j.details.machine
  const station=machine==='monordinateur'?'Mac':machine&&displayMachine(machine)
  const info=[station,count&&count+(count===1?' opération':' opérations')].filter(Boolean).join(' - ')
  const watch=j.details?.collective?.state==='active'&&j.details.watch?.kind==='start'?'':watchLabel(j)
  const state=watch==='Sans nouvelle'?'Dernière activité à '+hour(j.details.watch.at):
    watch||(count?'':pendingStart(j))
  const first=j.details.turnObserved&&!j.details.steps&&!count&&!j.events?.length
  const step=!j.details.journalUnavailable&&!j.details.journalPending&&j.details.planStep?.title
  const text=(state||(j.details.waiting?waitingLabel(j):step||(first?'Demande reçue':'Réflexion en cours')))+(info?' ('+info+')':'')
  const background=j.details.receipt==='waiting_for_children'
  const clock=!background&&!watch&&!pendingStart(j)&&Number.isFinite(j.started)?'<time data-since="'+j.started+'" data-compact>'+liveDuration(Date.now()-j.started)+'</time>':''
  const tag=count?'summary':'div'
  return '<'+tag+' class="storyNow '+(background?'isBackground ':watch?'isQuiet ':state?'':'isThinking ')+'liveStatus"'+(count?' data-tip="Afficher ou replier les opérations de ce passage."':'')+'>'+
    '<i></i><span>'+sourceLabel(j,text)+'</span>'+clock+(count?icon('ChevronRight',13):'')+'</'+tag+'>'
}
// Les phrases coupent le journal en groupes. Les bornes sont les numéros
// publiés par Bridget, y compris si plusieurs événements ont la même heure.
function recordedSteps(j,events,{key=j.key,live=false,header='',overview=false}={}){
  const count=Number(j.details.steps)
  const say=part=>publishedSteps(part,{key:key+'-'+(part[0]?.seq??'now'),openStates,voice:phraseControls,turn:j.key})
  const status=()=>live?liveStatus(j):header
  if(!count)return say(events)+status()
  const list=(total,current,first,last)=>{
    const range=first==null?'':' data-from="'+first+'" data-to="'+last+'"'
    const summary=current?liveStatus(j,total):'<summary data-tip="Faire défiler les opérations enregistrées. Rien ne sera relancé.">'+
      icon('ChevronRight',14)+'Opérations · '+total+'</summary>'
    return '<details class="activity ops" data-record="'+esc(j.key)+'" data-total="'+total+'"'+range+(current?' open':'')+'>'+summary+'<div class="activityBody"></div></details>'
  }
  // Certains anciens reçus ne portent que des notes et un compteur.
  if(!events.some(e=>e.type!=='note'&&Number.isSafeInteger(e.seq)))
    return say(events)+(overview?(live?'':header)+list(count,live):status())
  let html=''
  for(let i=0;i<events.length;){
    const first=events[i++]
    if(first.type==='note'||!Number.isSafeInteger(first.seq)){
      html+=say([first])
      continue
    }
    const start=i-1
    while(i<events.length&&events[i].type!=='note'&&Number.isSafeInteger(events[i].seq))i++
    const last=i===events.length
    if(last&&!live)html+=header
    html+=list(i-start,last&&live,first.seq,events[i-1].seq)
    if(last)return html
  }
  return html+status()
}
function activityNotes(j,events){
  // Conserver le reçu brut et les paroles de l’agent. Seul l’avis provisoire
  // du Bureau est périmé quand la fin du travail est connue.
  return wholeNotes(j?.ended?events?.filter(e=>e.type!=='note'||e.seq!=null||
    e.text!=='Arrêt demandé. Vérification du reçu en cours.'):events)
}
function publicActivity(j){
  if(!j)return ''
  const split=echo.activity.get(j.key)
  if(split)j=split.displayJob
  const events=activityNotes(j,split?.tail??j.events)
  const {reported:reportedDuration,milliseconds}=turnDuration(j)
  const dt=duration(milliseconds)
  const times=j.ended?'<time>'+time(j.started)+' à '+time(j.ended)+'</time>':''
  const lines=j.details.lines||[]
  const diagnostics=/^(?:Exécution|Dépôt|Commits|Clôture)\s*:/u
  const notices=lines.filter(line=>!diagnostics.test(line)).map(line=>note(line.replace(
    /(?:^Alertes : )?HEAD n’est plus sur la branche attendue du worktree/u,
    'Le dossier de travail a changé de branche. Le travail précédent est conservé.'))).join('')
  const live=!j.ended&&(j.phase==='working'||directActivity(j))
  if(!(live&&Number.isFinite(j.started))&&!events.length&&!j.details.machine&&!j.details.engine&&!j.details.model&&!lines.length&&!j.details.steps&&!j.ended)return ''
  if(live)return '<div class="liveActivity">'+notices+recordedSteps(j,events,{live,overview:!echo.activity.has(j.key)})+'</div>'
  const prefix='Depuis la demande · '
  const elapsed=reportedDuration?'Travail effectué en '+dt:j.ended?'Durée observée · '+dt:prefix+dt
  const help=(reportedDuration?'Durée communiquée par Bridget. Les heures indiquent l’envoi et la réception sur le poste du fil.':'Durée entre l’envoi et le dernier état observé sur le poste du fil.')+
    ' Déplier pour lire les messages d’avancement et les outils publiés pour cette demande.'
  const clock=!j.ended?' data-since="'+Number(j.started)+'" data-since-prefix="'+prefix+'"':''
  const machine=j.details.machine
  const station=machine==='monordinateur'?'le Mac':machine&&displayMachine(machine)
  const name=botName(j)
  const who=name&&station?name+' sur '+station:name||station
  const summary=(who?'<span class="workAgent">'+esc(who)+'</span>':'')+'<span'+clock+'>'+esc(elapsed)+'</span><i></i>'+times
  const header=j.ended?'':'<div class="liveHead">'+summary+'</div>'
  const body=recordedSteps(j,events,{live,header,overview:!echo.activity.has(j.key)})
  if(!j.ended)return '<div class="liveActivity">'+notices+body+'</div>'
  return notices+(body?disclosure(j.key,summary,'<div class="activityBody">'+body+'</div>','activity',help):'<div class="elapsed" data-tip="'+help+'">'+summary+'</div>')
}
function files(list=[]){
  if(!list.length)return ''
  const images=list.filter(f=>!f.missing&&String(f.mime||'').startsWith('image/'))
  const others=list.filter(f=>f.missing||!String(f.mime||'').startsWith('image/'))
  const thumbs=images.length?'<div class="msgThumbs">'+images.map(f=>
    '<div class="msgThumb" role="button" tabindex="0" data-img-file="'+esc(f.id)+'" data-img-name="'+esc(f.name)+
    '" data-tip="Aperçu. Ouvrir l’original de '+esc(f.name)+'" aria-label="Ouvrir l’original de '+esc(f.name)+'"><span class="thumbFallback">'+icon('Image',18)+'</span></div>'
  ).join('')+'</div>':''
  const rest=others.length?'<div class="line wrap filesInMessage">'+others.map(file=>file.missing?'<small class="sourceStatus">'+esc(file.name)+' · pièce indisponible</small>':button('attachment','FileText',file.name,'Copie conservée avec ce message. Consulter dans le volet droit.','small outlined',file.id)).join('')+'</div>':''
  return thumbs+rest
}
const activeVersion=m=>m.summary&&(versions.get(m.id)??s.prefs.brief)
function audioModeLabel(current,briefActive){
  if(current.phrase)return 'Pendant le travail'
  if(current.mode==='brief')return 'Résumé · '+(BRIEF_LABELS[current.briefLevel]||'Court')
  if(current.mode==='short')return 'Texte court'
  if(current.mode==='selection')return 'Sélection'
  if(current.mode==='fallback'||current.mode==='full'&&briefActive)return 'Texte complet'
  return ''
}
function playerControls(m){
  if(m.meta.partial)return ''
  const level=activeBriefLevel()
  const briefActive=level!=='complet'&&!activeVersion(m)
  if(preparing?.id===m.id){
    const label=preparing.mode==='brief'?'Résumé vocal…':'Préparation…'
    return button('stop','X',label,'Annuler la lecture avant le début du son.','audioBtn small',m.id)
  }
  if(player?.id===m.id){
    const part=player.total>1?'<span class="audioPart">'+(player.segment+1)+'/'+player.total+'</span>':''
    const modeLabel=audioModeLabel(player,briefActive)
    const modeTag=modeLabel?'<span class="audioMode">'+esc(modeLabel)+'</span>':''
    const next=player.total>1&&player.segment+1<player.total?button('nextSegment','SkipForward','','Passer au passage suivant.','small',m.id):''
    const fullBtn=briefActive&&player.mode==='brief'?button('listenFull','BookOpen','Tout lire','Lire la réponse complète à voix haute, sans résumé.','small',m.id):''
    return '<div class="audioPlayer">'+button('play',isPlayerPaused(player)?'Play':'Pause','','Lire ou suspendre la lecture vocale.','small',m.id)+
      '<input type="range" min="0" max="1000" value="0" aria-label="Position de lecture" data-tip="Se déplacer dans le passage en cours.">'+
      modeTag+part+'<time></time>'+next+button('stop','X','',player.phrase&&!queue.some(item=>!item.phrase)&&message(m.id)?.role!=='assistant'?
        'Ne plus lire les phrases de ce travail. La réponse sera lue à la fin.':'Arrêter la lecture et libérer le son temporaire.','small')+'</div>'+fullBtn
  }
  const tip=briefActive?'Lire le résumé vocal ('+BRIEF_LABELS[level]+') à voix haute.':
    activeVersion(m)?'Lire la version courte à voix haute.':'Lire cette réponse à voix haute (lecture progressive).'
  const fullBtn=briefActive?button('listenFull','BookOpen','Tout lire','Lire toute la réponse à voix haute, sans résumé.','small',m.id):''
  return button('listen','Play','Écouter',tip,'audioBtn small',m.id)+fullBtn
}
function assistant(m,j,receipt=j){
  const a=agent(m.meta.target)||{name:s.agents.find(a=>a.address===m.meta.sender)?.name||'Correspondant Bridget'}
  const name=m.meta.protectedReply?'Claude '+m.meta.protectedModel+' · Réponse protégée':botName(j)||a.name
  const otherSpeaker=m.meta.protectedReply||j?.kind==='delegate'||Boolean(m.meta.target&&s.f?.agent&&m.meta.target!==s.f.agent)
  const header=otherSpeaker?'<div class="by">'+avatar({...a,name})+'<b>'+esc(name)+'</b></div>':''
  const brief=activeVersion(m)
  const canWrite=!m.meta.protectedReply&&!!(s.prefs.writer||j?.kind==='local')
  const text=brief?m.summary:m.body
  const remainingKb=!brief&&m.bodyTruncated&&m.bodyLength>m.body.length?Math.max(1,Math.round((m.bodyLength-m.body.length)/1024)):0
  const expandBtn=remainingKb?'<div class="line wrap">'+button('expandMessageBody','ChevronDown','Lire la suite (+'+remainingKb+' Ko)','Charger le texte intégral de ce message depuis le poste.','outlined small',m.id)+'</div>':''
  const scope=m.meta.partial?note('Extrait reçu. La réponse intégrale manque.'):''
  const fallbackNotice=activeBriefLevel()==='complet'?'':audioNotices.get(m.id)
  return '<article data-message="'+m.id+'">'+header+
    '<div class="answer">'+publicActivity(j)+priorActivity(m,openStates)+sourceNotice(m)+scope+(m.reader?'<div class="replyTo"><img class="cardLogo" src="vendor/bridget-logo.svg" alt=""><span>Réponse à '+esc(m.reader)+'</span></div>':'')+publications(m)+'<div class="responseText gk-prose" data-gk-prose="true">'+ (m.meta.protectedReply?'<div class="protectedText">'+esc(text)+'</div>':prose(text,{hasFiles:Boolean(m.files?.length)}))+'</div>'+expandBtn+files(m.files)+
    '<div class="line wrap answerActions gk-actions-discretes">'+playerControls(m)+
    (m.summary?button('version',brief?'BookOpen':'AlignLeft',brief?'Réponse complète':'Version courte',brief?'Afficher le message original reçu, sans réécriture.':'Afficher le résumé déjà produit sur le poste du fil.','small',m.id):
      !m.meta.partial&&canWrite?button('shorten','AlignLeft','Résumer','Demander au modèle local Ollama une version écrite courte.','small',m.id):'')+
    (receipt?.phase==='finished'&&!m.meta.partial&&!s.f.messages.some(row=>row.role==='user'&&row.job===receipt.key&&!row.meta?.during)?'<span class="msgTime">Terminé</span>':'')+
    (receipt?button('receipt','ListChecks','Détails','Consulter le déroulement, la machine et la preuve de fin de cette demande.','small',receipt.key):'')+
    '<span class="gap"></span>'+assistantSilenioBadge(m)+linkButton(m)+button('copy','Copy','','Copier le texte affiché.','small',m.id)+
    messageGestures(m)+
    messageTime(m.time)+
    '</div>'+(fallbackNotice?'<div class="audioFallback" role="status">'+icon('Info',14)+'<span>'+esc(fallbackNotice)+'</span></div>':'')+
    assistantSilenioWarning(m)+
    '</div></article>'
}
function active(j){
  const quota=j.phase==='paused'&&j.details.quotaWait
  const reason=quota?'Il garde son travail et sa mémoire.'+(j.details.resumesAt?' Reprise automatique vers '+hour(j.details.resumesAt*1000)+'.':' Il reprendra dès la recharge.'):
    j.details.reason||j.details.error||j.details.quota||''
  const intervention=j.phase==='decision'
  const canCancel=!done(j)&&(j.kind==='local'||j.task)&&!j.details.actionPending&&s.f?.control?.id!==j.key
  return '<article class="job" data-job="'+esc(j.key)+'">'+
    (reason?'<p class="reason">'+esc(reason)+'</p>':'')+
    (j.phase==='working'&&j.details.durationWarning?'<p class="note" role="status">Le seuil de '+esc(secondsLabel(j.details.durationWarning))+' est atteint. Le travail continue.</p>':'')+
    publicActivity(j)+'<div class="partial">'+esc(s.streams.get(j.key)||j.partialText||'')+'</div>'+
    (j.details.pending||[]).map(p=>'<div class="need">'+icon('MessageCircleQuestion',15)+esc(p.summary||'Autorisation demandée')+'</div>').join('')+
    '<div class="line wrap jobActions">'+
    (intervention?button('receipt','MessageCircleQuestion','Examiner la demande','Ouvrir les décisions demandées.','small ask',j.key):'')+
    (quota&&canCancel&&!j.details.replaced&&j.kind==='mission'?button('switchAccount','Shuffle','Changer de compte','Refaire cette demande tout de suite sur un autre compte. Le nouvel agent reçoit un résumé de la conversation. Le travail déjà écrit reste dans son dossier.','small outlined',j.key):'')+
    (canCancel?button('cancelWork','Square','Arrêter','Demander l’arrêt de cette réponse. Les messages et les reçus restent conservés.','small',j.key):'')+
    (['failed','refused','cancelled'].includes(j.phase)&&!s.f.archived?button('recover','Undo2','Récupérer le texte','Recopier la demande dans le brouillon. Aucune nouvelle émission.','small',j.key):'')+
    '</div></article>'
}
const hour=ts=>new Date(ts).toLocaleTimeString('fr-FR',{hour:'2-digit',minute:'2-digit'})
let echo=echoes({messages:[],jobs:[]})
// Le statut suit la demande. Les motifs et les actions restent sous la bulle.
export function deferredStatus(){
  return '<span class="jobLine" role="status" data-tip="Consigne enregistrée pour le prochain tour. Inutile de la renvoyer.">'+icon('Clock3',13)+'<strong>En file</strong></span>'
}
export function bubbleStatus(j){
  if(!j)return ''
  const problem=messageLabel(j)==='Bloqué'
  const symbol=problem?'CircleAlert':j.phase==='cancelled'?'CircleStop':storedOnly(j)?'Archive':
    done(j)?'CircleCheck':j.details?.receipt==='waiting_for_children'?'Users':j.phase==='working'||directActivity(j)?'CircleDashed':j.phase==='delivered'?'CheckCheck':'Clock3'
  const label=(j.kind==='delegate'?'Sous-agent · ':'')+messageCaption(j)
  return '<span class="jobLine'+(problem?' issue':j.phase==='finished'?' complete':'')+'" role="status">'+
    icon(symbol,13)+'<strong>'+esc(label)+'</strong></span>'+
    (queuedMessage(j)&&j.thread===s.f?.id&&!s.offline&&!s.f?.archived&&!s.f?.origin?
      button('promoteMessage','ArrowUp','Maintenant','Présenter ce message pendant le tour en cours, sans arrêter le travail.','small',j.key):'')
}
function jobDetails(j){
  if(j.kind==='message'&&['prepared','emitted','accepted','delivered'].includes(j.phase)&&!j.details.notWritten&&
    !directActivity(j)&&!j.details.steps)return ''
  return active(j)
}
// Dire en clair à qui s'adresse une réponse, avec le nom connu dans ce fil.
function readerName(id){
  if(!id)return 'un autre agent'
  for(const m of s.f.messages)if(m.role!=='assistant'&&m.body.slice(0,600).toLowerCase().includes('('+id+')')){
    const name=readEnvelope(m.body)?.title
    if(name&&name!=='Bridget')return name
  }
  return s.agents.find(a=>a.address?.toLowerCase()===id)?.name||'un autre agent'
}
// Une reprise de session ne garantit pas la restitution de tout le contexte.
function wakeNote(j){
  const note=j?.payload?.recap==='route'?['BookOpenText','Résumé du fil joint à la demande']:
    j?.payload?.recap==='piece'?['Paperclip','Résumé et pièces joints à la demande']:
    j?.payload?.recap==='memory'?['BookOpenText','Reprise indisponible. Résumé du fil joint à la demande']:
    j?.payload?.recap==='account'?['Shuffle','Changement de compte demandé avec un résumé']:null
  return note?'<div class="sentState">'+icon(note[0],13)+'<span>'+note[1]+'</span></div>':''
}
function userTime(m){
  const received=echo.readAt.get(m.id)
  if(!received&&(!echo.waiting.has(m.id)||m.meta?.during==='next'))return messageTime(m.time)
  return '<div class="line wrap"><span class="msgTime">Envoyé à '+messageTime(m.time)+'</span>'+
    (received?'<span class="msgTime">Reçu dans le fil à '+messageTime(received)+'</span>':'')+'</div>'
}
function display(m){
  const key=echo.mailTurns.get(m.id)??m.job
  const j=job(key)
  if(echo.silent.has(m.id))return priorActivity(m,openStates)
  // La réponse synchronisée porte aussi le récit. Le reçu et l'ancre du double
  // masqué restent joignables depuis elle.
  if(echo.hidden.has(m.id))return ''
  // Les informations reçues sont conservées sans lancer de mission.
  // Dans le fil, elles occupent la même bulle que les demandes reçues.
  const answer=m.role==='assistant'&&!m.agentMail
  const reader=answer?relayTarget(m.body):null
  if(reader!=null){
    const own=echo.answers.get(m.id),mine=echo.byTurn.has(m.meta?.turn)||j?.kind==='message'
    return (own?'<span data-message="'+own.result+'"></span>':'')+assistant({...m,body:withoutRelay(m.body),...(mine?{}:{reader:readerName(reader)})},j,own)
  }
  if(answer)return assistant(m,j)
  if(m.role!=='user'&&!m.agentMail)return otherMessage(m,files(m.files)+selectionControls(m),openStates)
  const split=echo.activity.get(key)
  const prior=split?.before.get(m.id)
  const steps=prior?.length?recordedSteps(j,activityNotes(j,prior),{key:j.key+'-before-'+m.id}):''
  const showJob=j&&(split?split.last===m.id:!m.meta?.during)
  const uncertain=echo.unconfirmed.has(m.id)
  const status=showJob?bubbleStatus(j):uncertain?
    '<span class="jobLine" role="status" data-tip="Le travail précédent est terminé. Aucun reçu de lecture pour cette précision dans le fil.">'+
      icon('Clock3',13)+'<strong>Lecture non confirmée</strong></span>':
    m.meta?.during==='next'&&echo.waiting.has(m.id)?deferredStatus():''
  const showTail=split?split.tailAt===m.id:showJob
  const queueTitle=m.meta?.during!=='next'&&echo.waiting.values().next().value===m.id
    ?'<div class="day">'+icon('Clock3',14)+'Envoi · En file</div>':''
  const body=userProse(requestBody(m,m.body),m.files)
  const toggle=body?button('foldMessage','ChevronUp','','Réduire le message','small foldMessage',m.id,
    'hidden aria-expanded="true" aria-controls="bubble-'+m.id+'"'):''
  return steps+queueTitle+'<div class="mine"'+(uncertain?' data-unconfirmed':'')+' data-message="'+m.id+'">'+mailSender(m)+
    (j?.kind==='delegate'?'<small>Mission déléguée</small>':'')+sourceNotice(m)+
    refChips(m.meta?.refs)+(body?'<div class="mineText" id="bubble-'+m.id+'">'+body+'</div>':'')+files(m.files)+selectionControls(m)+
    (m.meta?.confirmedCopy&&!m.meta.copied?'<div class="sentState">'+icon('Check',13)+'<span>Reçu par le poste de l’agent. Copie retirée de la file.</span></div>':'')+
    '<div class="bubbleMeta">'+toggle+status+userTime(m)+'</div><div class="mineActions">'+
    userSilenioBadge(m)+linkButton(m)+button('copy','Copy','',m.agentMail?'Copier le message reçu.':'Copier votre message.','small',m.id)+messageGestures(m)+'</div></div>'+
    (m.meta?.during||m.agentMail?'':wakeNote(j))+priorActivity(m,openStates)+
    (showTail&&!j.result?jobDetails(j):'')
}
// La largeur réelle décide si la bulle dépasse trois lignes, y compris au zoom.
const folded=new Set(),expanded=new Set(),measured=new WeakSet()
let foldObserver,foldThread
function sizeBubbles(list){
  const items=[]
  let lineHeight=0
  for(const text of list){
    const row=text.parentElement,control=row?.querySelector('.foldMessage')
    if(!control||!row.isConnected)continue
    if(!lineHeight)lineHeight=parseFloat(getComputedStyle(text).lineHeight)||20
    items.push({row,control,long:text.scrollHeight>3*lineHeight+1})
  }
  for(const {row,control,long} of items){
    const compact=long&&folded.has(row.dataset.message)
    row.classList.toggle('compactMessage',compact)
    control.hidden=!long
    control.setAttribute('aria-expanded',String(!compact))
    control.dataset.tip=compact?'Déplier le message':'Réduire le message'
    control.setAttribute('aria-label',control.dataset.tip)
  }
}
function sizeBubble(text){sizeBubbles([text])}
function mountBubbles(host,thread){
  if(foldThread!==thread){folded.clear();expanded.clear();foldThread=thread}
  foldObserver??=new ResizeObserver(entries=>sizeBubbles(entries.map(e=>e.target)))
  const immediate=[]
  for(const text of all('.mine[data-message]>.mineText',host)){
    if(measured.has(text))continue
    measured.add(text)
    const row=text.parentElement,id=row.dataset.message
    if(row.hasAttribute('data-unconfirmed')&&!expanded.has(id))folded.add(id)
    if(folded.has(id))immediate.push(text)
    foldObserver.observe(text)
  }
  if(immediate.length)sizeBubbles(immediate)
}
// Le message partant reste affiché jusqu'à ce que le fil enregistré le contienne.
const sendingByThread=new Map()
function outgoing(f){
  const sending=sendingByThread.get(f.id)
  if(!sending)return ''
  const {key,text,refs}=sending
  // Une précision garde la mission d'origine. Le reçu ou la clé de dépôt
  // identifie cet envoi, même si deux précisions ont le même texte.
  const saved=f.messages.some(m=>m.job===key||m.role==='user'&&m.meta?.during&&
    (m.meta.receipt===key||m.meta.submission===key))
  if(saved||f.waiting?.some(w=>w.id===key)){sendingByThread.delete(f.id);return ''}
  return '<div class="mine isSending">'+refChips(refs)+(text.trim()?'<div class="mineText">'+userProse(text,sending.files)+'</div>':'')+files(sending.files)+'<div class="sentState" role="status">'+icon('Clock3',13)+'En cours d’acheminement…</div></div>'
}
let localSelection=null
function localMessages(f){
  const page=outboxPage(f,localSelection?.thread===f.id?localSelection.offset:undefined)
  if(page.total<=page.size||localSelection?.thread!==f.id)localSelection=null
  const messages=page.rows.map(r=>['local-'+r.key,'<div class="mine localMessage"><div class="mineText">'+esc(r.text)+'</div>'+
      '<div class="outboxActions"><span class="localReceipt" role="status">'+
      icon(r.attempted||r.review||r.queueFull?'CircleAlert':'Clock3',15)+localCaption(r)+'</span>'+
      (r.attempted?'':(r.review?button('outboxCopy','Copy','','Copier le texte pour le reprendre dans la saisie.','small',r.key):
        button('outboxEdit','Pencil','','Modifier avant l’envoi.','small',r.key))+
        button('outboxRemove','X','','Retirer avant l’envoi.','small',r.key))+'</div></div>'])
  if(page.total>page.size)messages.push(['outbox-pager',queuePages(page,'outboxPage')])
  return messages
}
export function refreshBranches(){
  const a=target(),host=$('.feed .turnBranches')
  if(!host||!a||!s.f||a.id!==s.f.agent)return
  const rows=enabled('bridget',s.p)?[...s.jobs,...(s.recent||[])].filter(r=>r.kind==='delegate'&&r.owner===a.id&&r.thread===s.f.id)
    .concat((s.children.get(a.project)||[]).filter(r=>r.agent===a.id)):[]
  if(!rows.length){host.replaceChildren();return}
  try{
    mountBranches(host,a,rows,{api,esc,button,userProse,duration,wirePublic,publishedSteps,post:()=>post})
  }catch{if(host.isConnected)host.textContent='Missions indisponibles.'}
}
export function renderConversation({end=false,earlier=false,keepScroll=false,retained=false}={}){
  const host=$('.feed'),f=s.f
  if(!f)return
  const near=!keepScroll&&atBottom(host),previous=keepScroll?0:host.scrollTop,old=keepScroll?0:host.scrollHeight
  const reading=rememberSteps(host)
  // Si les premières étapes quittent la fenêtre d'historique, suivre le
  // passage lu même quand sa position dans le document change.
  const top=!keepScroll&&!near&&!end&&!earlier?host.getBoundingClientRect().top:0
  const anchor=!keepScroll&&!near&&!end&&!earlier&&all('.story > *,[data-message] > .answer > .responseText,.mine',host)
    .find(el=>el.getBoundingClientRect().bottom>top)
  const offset=anchor&&anchor.getBoundingClientRect().top
  const a=target()
  echo=echoes(f)
  const leaving=outgoing(f)
  const local=f.hasNewer?[]:localMessages(f)
  const contact=!f.origin&&!f.recovering&&a.kind==='contact'&&a.address&&a.id===f.agent&&enabled('bridget',s.p)
  const empty=!f.messages.length&&!leaving&&!local.length
  if(contact||!empty){
    for(const mark of all('.transcript > .workMark',host))mark.remove()
    updateFeed(host,f.id,[
      ['contact-history',contact?contactSection(a):''],
      ['older',(f.hasOlder?'<div class="day">'+button('earlier','History','Messages précédents','Charger les messages plus anciens de ce fil depuis le poste du fil.','textlink')+'</div>':'')],
      ...echo.order.map(m=>{
        const html=display(m)+(m.id===f.forkedFrom?.last?forkMark(f):'')
        return [m.id,contact&&html?html+terminalSlot(m):html]
      }),
      ['collective',collectiveLine(f)],
      ['branches','<div class="turnBranches"></div>'],
      ['sending',leaving],
      ...local,
      ['newer',(f.hasNewer?'<div class="day">'+button('latestMessages','ArrowDown','Messages récents','Revenir à la fin de la conversation.','outlined')+'</div>':'')]
    ])
  }else host.innerHTML=
    f.recovering?'<div class="emptyHome"><p role="status">Récupération des messages de cette conversation…</p></div>':
    '<div class="emptyHome">'+avatar(a)+'<h1>'+esc(a.name)+'</h1><p>'+esc(f.origin?'Aucun message disponible pour le moment. Consultez le suivi dans Paramètres puis Synchronisation.':a.mandate||(a.kind==='contact'?'Vous pouvez écrire directement à cet agent. Seuls vos échanges directs apparaissent ici.':'Écrivez votre premier message dans la zone en bas de la fenêtre.'))+'</p>'+
      button('profile','Contact','Modifier la fiche','Régler les consignes, le rôle et l’exécution de cet agent.','outlined',a.id)+'</div>'
  if(contact)mountContactHistory($('.contactHistory',host),a,empty,
    ()=>s.f?.id===f.id&&target()?.address===a.address&&s.p?.id===a.project&&enabled('bridget',s.p),f,retained)
  refreshBranches()
  mountResults(host,f,speakMessage)
  markWork()
  wiredSteps(host,f,{reading,openStates,voice:phraseControls,afterStory:part=>{hydrateImageThumbs(part,f.project);keepOpen(part)}})
  hydrateImageThumbs(host,f.project)
  wireInteractiveProse(host,f.project)
  mountBubbles(host,f.id)
  mountMinimap($('.chat'),host)
  keepOpen(host)
  if(player)wirePlayer()
  // Réaffecter scrollTop, même à valeur identique, peut casser un geste en cours.
  if(!keepScroll){
    const next=earlier?host.scrollHeight-old+previous:end||near?Math.max(0,host.scrollHeight-host.clientHeight):
      anchor?.isConnected?host.scrollTop+anchor.getBoundingClientRect().top-offset:previous
    if(Math.abs(host.scrollTop-next)>.5)host.scrollTop=next
  }
  pinQuestion(host)
  maybePrepareBrief()
  refreshAside().catch(()=>{})
}
const wiredDetails=new WeakSet()
function keepOpen(host){
  for(const d of all('details[data-collapse]',host)){
    if(wiredDetails.has(d))continue
    wiredDetails.add(d)
    d.addEventListener('toggle',()=>{
      if(!d.isConnected)return
      if(d.open){
        if(d.dataset.stepTurn&&d.dataset.stepSeq&&!d.dataset.stepLoaded&&s.f?.id){
          d.dataset.stepLoaded='1'
          const box=$('.stepLazy',d)
          if(box){
            box.innerHTML='<p class="note">Chargement du détail…</p>'
            const threadId=s.f.id,turn=d.dataset.stepTurn,seq=Number(d.dataset.stepSeq)
            import('./step-reader.mjs').then(({readStep})=>readStep(d,box,offset=>api.stepDetail({id:threadId,turn,seq,offset})))
          }
        }
        if(openStates.has(d.dataset.collapse))return
        openStates.add(d.dataset.collapse)
        ensureVisibleInFeed(d)
      }else{
        openStates.delete(d.dataset.collapse)
        if(d.dataset.stepLoaded){delete d.dataset.stepLoaded;d.querySelector('.stepLazy')?.replaceChildren()}
      }
    })
  }
}
function wireInteractiveProse(host,projectId){
  if(host._proseWired)return
  host._proseWired=true
  host.addEventListener('click',e=>{
    const wrapBtn=e.target.closest('[data-code-wrap]')
    if(wrapBtn){
      const box=wrapBtn.closest('.gk-codeblock')
      if(box){
        const next=box.dataset.wrap!=='true'
        box.dataset.wrap=String(next)
        wrapBtn.textContent=next?'Ligne unique':'Retour ligne'
      }
      return
    }
    const copyBtn=e.target.closest('[data-code-copy]')
    if(copyBtn){
      const text=copyBtn.closest('.gk-codeblock')?.querySelector('pre')?.textContent||''
      api.copy({text}).then(()=>{
        copyBtn.textContent='Copié'
        setTimeout(()=>{if(copyBtn.isConnected)copyBtn.textContent='Copier'},1200)
      }).catch(()=>{})
      return
    }
    const thumb=e.target.closest('.msgThumb[data-img-file]')
    if(thumb){
      openImageLightbox(s.f?.project||projectId,thumb.dataset.imgFile,thumb.dataset.imgName||'Image')
    }
  })
  host.addEventListener('keydown',e=>{
    if(e.key!=='Enter'&&e.key!==' ')return
    const thumb=e.target.closest('.msgThumb[data-img-file]')
    if(!thumb)return
    e.preventDefault()
    openImageLightbox(s.f?.project||projectId,thumb.dataset.imgFile,thumb.dataset.imgName||'Image')
  })
}
const streamBlockCache=new WeakMap()
function patchStreamingNode(targetNode,fullText){
  targetNode.classList.add('gk-prose')
  const blocks=splitStableMarkdownBlocks(fullText)
  if(!blocks.length){
    streamBlockCache.delete(targetNode)
    targetNode.textContent=''
    return
  }
  const prev=streamBlockCache.get(targetNode)
  if(!prev||targetNode.childElementCount!==prev.length){
    targetNode.innerHTML=blocks.map(b=>'<div class="streamBlk">'+prose(b)+'</div>').join('')
    streamBlockCache.set(targetNode,blocks)
    return
  }
  const children=targetNode.children
  let i=0
  // Conserver les blocs prefixes deja stables sans re-parser leur Markdown.
  while(i<prev.length&&i<blocks.length&&prev[i]===blocks[i])i++
  while(targetNode.childElementCount>blocks.length)targetNode.lastElementChild.remove()
  for(let k=i;k<blocks.length;k++){
    if(k<children.length){
      children[k].innerHTML=prose(blocks[k])
    }else{
      const div=document.createElement('div')
      div.className='streamBlk'
      div.innerHTML=prose(blocks[k])
      targetNode.append(div)
    }
  }
  streamBlockCache.set(targetNode,blocks)
}
export function chunk(e){
  const applied=applyChunkDelta(s.streams.get(e.key)||'',e)
  if(applied.gap){
    go('reload',{background:true}).catch(()=>{})
    return
  }
  s.streams.set(e.key,applied.text)
  if(streamTimers.has(e.key))return
  streamTimers.set(e.key,setTimeout(()=>{
    streamTimers.delete(e.key)
    const host=$('.feed')
    if(!host)return
    const near=atBottom(host)
    const node=all('[data-job]',host).find(el=>el.dataset.job===e.key)
    const targetNode=node&&$('.partial',node)
    if(targetNode)patchStreamingNode(targetNode,s.streams.get(e.key)||'')
    if(near)host.scrollTop=host.scrollHeight
  },60))
}

function speedRate(){
  return clamp((Number(s.prefs.speed)||175)/175,0.7,1.5)
}
function isPlayerPaused(p){
  if(!p)return true
  if(p.kind==='webaudio')return p.ended||p.paused||p.ctx.state!=='running'
  return p.audio.paused
}
function decodeVoiceBytes(voice){
  // Une autre machine peut encore transmettre l'ancien Buffer sérialisé.
  return typeof voice.audio==='string'?Uint8Array.from(atob(voice.audio),c=>c.charCodeAt(0)):
    new Uint8Array(voice.audio?.data??voice.audio)
}
function buildHtmlAudio(voice){
  const bytes=decodeVoiceBytes(voice)
  const url=URL.createObjectURL(new Blob([bytes],{type:'audio/wav'}))
  const audio=new Audio(url)
  audio.preload='auto'
  audio.playbackRate=voice.speedApplied===true?1:speedRate()
  audio.preservesPitch=true
  audio.load()
  return {audio,url}
}
function linkButton(m){
  return browser?button('copyPassage','Link','','Copier le lien vers ce message.','small',m.id):''
}
function updatePlayerChrome(current){
  const rail=$('.audioPlayer')
  if(!rail||player!==current)return
  const part=$('.audioPart',rail)
  if(part)part.textContent=(current.segment+1)+'/'+current.total
  const nextBtn=$('[data-act="nextSegment"]',rail)
  if(nextBtn)nextBtn.hidden=current.segment+1>=current.total
}
function prefetchAhead(current,fromIndex){
  if(!current||player!==current)return
  for(let i=fromIndex;i<Math.min(current.total,fromIndex+2);i++){
    if(current.kind==='webaudio')prefetchGapless(current,i)
    else prefetchHtmlSegment(current,i)
  }
}
function prefetchHtmlSegment(current,index){
  if(!current||player!==current||index>=current.total||current.cache.has(index))return
  const promise=api.speak({id:current.id,segment:index,source:current.source,...(current.from?{from:current.from}:{}),...(current.selection?{text:current.selection}:{})}).then(voice=>{
    if(player!==current)return null
    return buildHtmlAudio(voice)
  })
  promise.catch(()=>{})
  current.cache.set(index,promise)
}
async function advanceHtmlSegment(current){
  if(!current||player!==current||current.advancing||current.segment+1>=current.total)return
  current.advancing=true
  const nextIndex=current.segment+1
  if(!current.cache.has(nextIndex))prefetchHtmlSegment(current,nextIndex)
  const pending=current.cache.get(nextIndex)
  current.cache.delete(nextIndex)
  try{
    const next=await pending
    if(!next||player!==current){
      if(next)URL.revokeObjectURL(next.url)
      return
    }
    const oldAudio=current.audio,oldUrl=current.url
    oldAudio.onended=oldAudio.ontimeupdate=oldAudio.onloadedmetadata=oldAudio.onpause=oldAudio.onplay=null
    oldAudio.pause()
    oldAudio.removeAttribute('src')
    URL.revokeObjectURL(oldUrl)
    current.audio=next.audio
    current.url=next.url
    current.segment=nextIndex
    current.advancing=false
    if(s.f?.id!==current.thread){stopVoice();return}
    updatePlayerChrome(current)
    wirePlayer()
    prefetchAhead(current,nextIndex+1)
    await playVoice(current)
  }catch(error){
    if(player===current){
      releaseVoice()
      renderConversation()
      toast(error?.message||'La suite de la lecture audio a été interrompue.',true)
      playNext()
    }
  }
}
function prefetchGapless(current,index){
  if(!current||player!==current||index>=current.total||current.buffers.has(index)||current.loading.has(index))return
  const promise=api.speak({id:current.id,segment:index,source:current.source,...(current.from?{from:current.from}:{}),...(current.selection?{text:current.selection}:{})}).then(async voice=>{
    if(player!==current)return null
    const bytes=decodeVoiceBytes(voice)
    const buf=await current.ctx.decodeAudioData(bytes.buffer.slice(bytes.byteOffset,bytes.byteOffset+bytes.byteLength))
    if(player!==current)return null
    current.buffers.set(index,buf)
    return buf
  }).finally(()=>{
    current.loading.delete(index)
  })
  current.loading.set(index,promise)
  promise.then(()=>{
    if(player===current&&!current.ended&&!current.buffering)scheduleGapless(current)
  }).catch(error=>{
    if(player===current&&index===current.nextToSchedule){
      releaseVoice()
      renderConversation()
      toast(error?.message||'La suite de la lecture audio a été interrompue.',true)
      playNext()
    }
  })
}
function stopGaplessSources(current){
  for(const item of current.scheduled.values()){
    try{item.source.onended=null;item.source.stop();item.source.disconnect()}catch{ /* Déjà arrêté. */ }
  }
  current.scheduled.clear()
}
function scheduleGapless(current){
  if(!current||player!==current||current.kind!=='webaudio'||current.ended||!hasSpeaker(current))return
  while(current.nextToSchedule<current.total){
    const idx=current.nextToSchedule
    const buf=current.buffers.get(idx)
    if(!buf){
      prefetchAhead(current,idx)
      return
    }
    const startAt=Math.max(current.ctx.currentTime+0.004,current.cursorTime)
    const src=current.ctx.createBufferSource()
    src.buffer=buf
    src.connect(current.ctx.destination)
    const offset=idx===current.seekSegment?clamp(current.seekOffset,0,Math.max(0,buf.duration-0.01)):0
    if(idx===current.seekSegment){current.seekSegment=-1;current.seekOffset=0}
    const playDuration=Math.max(0,buf.duration-offset)
    src.start(startAt,offset)
    current.scheduled.set(idx,{source:src,startAt,offset,duration:buf.duration,endAt:startAt+playDuration})
    current.cursorTime=startAt+playDuration
    current.nextToSchedule++
    src.onended=()=>{
      if(player!==current||current.scheduled.get(idx)?.source!==src)return
      if(idx===current.total-1){
        current.ended=true
        freeSpeaker(current)
        current.paused=true
        updateGaplessRail(current)
        playNext()
      }else{
        prefetchAhead(current,idx+1)
        scheduleGapless(current)
      }
    }
    prefetchAhead(current,current.nextToSchedule)
  }
}
function restartGaplessFrom(current,index,offsetSec=0){
  if(!current||player!==current||current.kind!=='webaudio')return
  stopGaplessSources(current)
  current.ended=false
  current.paused=false
  current.segment=clamp(index,0,current.total-1)
  current.nextToSchedule=current.segment
  current.seekSegment=current.segment
  current.seekOffset=Math.max(0,offsetSec)
  current.cursorTime=current.ctx.currentTime+0.008
  updatePlayerChrome(current)
  if(!current.resuming&&(!hasSpeaker(current)||current.ctx.state==='suspended'))playVoice(current).catch(fail)
  prefetchAhead(current,current.segment)
  scheduleGapless(current)
  updateGaplessRail(current)
}
function updateGaplessRail(current){
  const rail=$('.audioPlayer')
  if(!rail||player!==current||current.kind!=='webaudio')return
  const now=current.ctx.currentTime
  let activeIdx=current.segment
  let activeItem=current.scheduled.get(activeIdx)
  for(const [idx,item] of current.scheduled.entries()){
    if(now>=item.startAt-0.01&&now<=item.endAt+0.05){activeIdx=idx;activeItem=item;break}
    if(now>item.endAt&&idx>=activeIdx){activeIdx=idx;activeItem=item}
  }
  if(activeIdx!==current.segment){
    current.segment=activeIdx
    updatePlayerChrome(current)
  }
  const dur=activeItem?.duration||current.buffers.get(activeIdx)?.duration||0
  const elapsed=current.ended?dur:activeItem?clamp(activeItem.offset+Math.max(0,now-activeItem.startAt),0,dur):0
  const remaining=Math.max(0,Math.round(dur-elapsed))
  $('time',rail).textContent=Math.floor(remaining/60)+':'+String(remaining%60).padStart(2,'0')
  const slider=$('input',rail)
  if(document.activeElement!==slider)slider.value=dur?clamp(elapsed/dur*1000,0,1000):0
  const b=$('button',rail)
  const paused=isPlayerPaused(current)
  const sym=paused?'Play':'Pause'
  if(b.dataset.state!==sym){
    b.dataset.state=sym
    b.innerHTML=icon(sym,14)
    b.setAttribute('aria-label',paused?'Reprendre la lecture':'Mettre en pause')
  }
}
function wirePlayer(){
  const rail=$('.audioPlayer')
  if(!rail||!player)return
  const current=player
  const slider=$('input',rail)
  if(current.kind==='webaudio'){
    slider.oninput=()=>{
      const buf=current.buffers.get(current.segment)
      if(buf?.duration)restartGaplessFrom(current,current.segment,buf.duration*Number(slider.value)/1000)
    }
    if(!current.timer)current.timer=setInterval(()=>{if(player===current)updateGaplessRail(current)},120)
    updateGaplessRail(current)
    return
  }
  const {audio}=current
  slider.oninput=()=>{if(audio.duration)audio.currentTime=audio.duration*Number(slider.value)/1000}
  const tick=()=>{
    if(!rail.isConnected||player!==current||current.audio!==audio)return
    const elapsed=audio.currentTime||0
    const n=Math.max(0,Math.round((audio.duration||0)-elapsed))
    $('time',rail).textContent=Math.floor(n/60)+':'+String(n%60).padStart(2,'0')
    slider.value=audio.duration?clamp(elapsed/audio.duration*1000,0,1000):0
    const b=$('button',rail)
    const sym=audio.paused?'Play':'Pause'
    if(b.dataset.state!==sym){
      b.dataset.state=sym
      b.innerHTML=icon(sym,14)
      b.setAttribute('aria-label',audio.paused?'Reprendre la lecture':'Mettre en pause')
    }
  }
  audio.ontimeupdate=audio.onloadedmetadata=audio.onpause=audio.onplay=tick
  audio.onended=()=>{
    tick()
    if(player!==current)return
    if(current.segment+1<current.total)advanceHtmlSegment(current)
    else {freeSpeaker(current);playNext()}
  }
  tick()
}
// play() peut rester en attente pendant que la personne suspend déjà le son.
// Seul le démarrage encore demandé peut annoncer un échec au fil.
async function playVoice(current,{auto=false}={}){
  const attempt=Symbol()
  current.attempt=attempt
  current.resuming=true
  if(current.suspending)await current.suspending
  const acquired=await takeSpeaker(current,auto||current.auto).catch(()=>false)
  if(player!==current||current.attempt!==attempt){
    if(player!==current||!current.attempt)freeSpeaker(current)
    return
  }
  if(!acquired){
    releaseVoice()
    renderConversation()
    if(!auto)toast('Une autre fenêtre du Bureau utilise le son. Suspendez sa lecture puis réessayez.')
    return
  }
  if(current.kind==='webaudio'){
    try{
      if(current.ctx.state==='suspended')await current.ctx.resume()
      if(player!==current||current.attempt!==attempt){
        if(player===current&&current.paused&&!current.attempt)await suspendVoice(current)
        return
      }
      current.paused=false
      if(current.ended){
        restartGaplessFrom(current,0,0)
      }else{
        scheduleGapless(current)
        updateGaplessRail(current)
      }
    }catch(cause){
      if(player!==current||current.attempt!==attempt)return
      releaseVoice()
      renderConversation()
      if(auto&&cause?.name==='NotAllowedError')throw Error('Lecture automatique bloquée sans autorisation du navigateur.',{cause})
      throw Error('Le Mac ne peut pas lire ce son. Vérifiez la sortie audio ou choisissez une autre voix. Le texte reste disponible.',{cause})
    }finally{
      if(current.attempt===attempt)current.resuming=false
    }
    return
  }
  current.resuming=false
  try{await current.audio.play()}
  catch(cause){
    if(player!==current||current.attempt!==attempt)return
    releaseVoice()
    renderConversation()
    if(auto&&cause?.name==='NotAllowedError')throw Error('Lecture automatique bloquée sans autorisation du navigateur.',{cause})
    throw Error('Le Mac ne peut pas lire ce son. Vérifiez la sortie audio ou choisissez une autre voix. Le texte reste disponible.',{cause})
  }
}
function suspendVoice(current){
  if(current.suspending)return current.suspending
  current.suspending=current.ctx.suspend().then(()=>{freeSpeaker(current);updateGaplessRail(current)})
    .catch(()=>{}).finally(()=>{current.suspending=null})
  return current.suspending
}
function toggleVoice(){
  if(!player)return
  if(player.kind==='webaudio'){
    // Une seconde frappe pendant resume() est une pause. Ne jamais démarrer
    // deux reprises avec deux promesses en concurrence sur la même piste.
    if(!player.resuming&&(player.ended||player.paused||player.ctx.state!=='running')){
      stopFollowPlayback()
      return playVoice(player)
    }
    const current=player
    // Le moteur audio peut laisser resume() en attente si suspend() arrive
    // avant sa résolution. Laisser le démarrage constater son annulation.
    const defer=current.resuming
    current.attempt=null
    current.resuming=false
    current.paused=true
    if(!defer)suspendVoice(current)
    updateGaplessRail(current)
    return
  }
  if(player.audio.paused){stopFollowPlayback();return playVoice(player)}
  player.attempt=null
  player.audio.pause()
  freeSpeaker(player)
}
export function stopVoice(){
  queue=[]
  releaseVoice()
}
function releaseVoice(){
  preparing=null
  if(!player)return
  const current=player
  player=null
  current.bufferWait?.abort()
  freeSpeaker(current)
  current.attempt=null
  if(current.kind==='webaudio'){
    if(current.timer)clearInterval(current.timer)
    stopGaplessSources(current)
    current.buffers.clear()
    current.loading.clear()
    current.ctx.close().catch(()=>{})
    return
  }
  current.audio.onended=current.audio.ontimeupdate=current.audio.onloadedmetadata=current.audio.onpause=current.audio.onplay=null
  current.audio.pause()
  current.audio.removeAttribute('src')
  URL.revokeObjectURL(current.url)
  for(const promise of current.cache.values()){
    promise.then(item=>{if(item?.url)URL.revokeObjectURL(item.url)}).catch(()=>{})
  }
  current.cache.clear()
}
// Un message reçu ou le vôtre n'a pas de barre d'actions : elle n'y apparaît que
// pendant la lecture d'un passage surligné.
function selectionControls(m){
  if((preparing||player)?.phrase)return ''
  return preparing?.id===m.id||player?.id===m.id?'<div class="line wrap answerActions">'+playerControls(m)+'</div>':''
}
// La phrase lue pendant le travail porte ses commandes, là où elle est écrite.
function phraseControls(b){
  const current=preparing||player,phrase=current?.phrase
  // Une fois la réponse arrivée, c'est elle qui les porte.
  return phrase&&message(current.id)?.role!=='assistant'&&phrase.id===(b.seq??b.id)&&phrase.raw===b.text?
    '<div class="line wrap answerActions storyVoice">'+playerControls({id:current.id,meta:{}})+'</div>':''
}
function textOf(id){
  const m=message(id)
  if(!m)throw Error('Message absent de la page actuelle.')
  if(m.agentMail)return requestBody(m,m.body)
  return activeVersion(m)?m.summary:withoutRelay(m.body)
}
export async function speakMessage(id,{full=false,auto=false,from=null,selection='',phrase=null}={}){
  const m=message(id)
  if(!m)return
  // Une lecture demandée à la main remplace celles qui attendaient.
  if(auto)releaseVoice()
  else {stopVoice();stopFollowPlayback()}
  if(phrase)selection=phrase.text.slice(0,20000)
  audioNotices.delete(m.id)
  const level=activeBriefLevel()
  const requestedSource=selection?'selection':full?'body':activeVersion(m)?'summary':undefined
  const started=performance.now()
  const request={id:m.id,auto,mode:!selection&&!full&&level!=='complet'&&!activeVersion(m)?'brief':'full',phrase}
  preparing=request
  renderConversation()
  let voice
  try{
    voice=await api.speak({id:m.id,segment:0,...(requestedSource?{source:requestedSource}:{}),...(from?{from}:{}),...(selection?{text:selection}:{})})
  }catch(error){
    if(preparing!==request)return
    preparing=null
    renderConversation()
    throw error
  }
  if(preparing!==request||s.f?.id!==m.thread)return
  const actualSource=voice.actualSource||requestedSource||'body'
  const mode=voice.mode||(actualSource==='brief'?'brief':actualSource==='summary'?'summary':'full')
  if(voice.fallbackReason){
    const cleanReason=String(voice.fallbackReason).replace(/\.+$/,'')
    const notice='Résumé indisponible ('+cleanReason+') : lecture du texte complet.'
    if(audioNotices.size>30)audioNotices.clear()
    audioNotices.set(m.id,notice)
    toast(notice)
  }
  const total=Math.max(1,Number(voice.total)||1)
  const segment=Math.max(0,Number(voice.segment)||0)
  const AudioCtx=window.AudioContext||window.webkitAudioContext
  const wantGapless=total>1&&Boolean(AudioCtx)&&(voice.speedApplied===true||Math.abs(speedRate()-1)<0.02)
  if(wantGapless){
    let ctx=null
    try{
      ctx=new AudioCtx()
      const bytes=decodeVoiceBytes(voice)
      const firstBuf=await ctx.decodeAudioData(bytes.buffer.slice(bytes.byteOffset,bytes.byteOffset+bytes.byteLength))
      if(preparing!==request||s.f?.id!==m.thread){ctx.close().catch(()=>{});return}
      const current={
        kind:'webaudio',bufferWait:new AbortController(),id:request.id,auto,phrase,thread:m.thread,source:actualSource,from:voice.from??null,selection,mode,briefLevel:voice.briefLevel||'',
        segment,total,ctx,buffers:new Map([[segment,firstBuf]]),loading:new Map(),scheduled:new Map(),
        nextToSchedule:segment,cursorTime:ctx.currentTime+0.01,seekSegment:-1,seekOffset:0,
        paused:false,ended:false,timer:null,attempt:null
      }
      preparing=null
      player=current
      renderConversation()
      current.buffering=true
      prefetchAhead(current,segment+1)
      await runway(firstBuf.duration,started,[current.loading.get(segment+1),current.loading.get(segment+2)],current.bufferWait.signal)
      current.buffering=false
      if(player===current&&!current.paused&&!current.attempt)await playVoice(current,{auto})
      return
    }catch{
      ctx?.close().catch(()=>{})
    }
  }
  if(player||preparing&&preparing!==request)return
  const {audio,url}=buildHtmlAudio(voice)
  preparing=null
  player={kind:'html',bufferWait:new AbortController(),id:request.id,auto,phrase,thread:m.thread,source:actualSource,from:voice.from??null,selection,mode,briefLevel:voice.briefLevel||'',segment,total,audio,url,cache:new Map(),advancing:false,attempt:null}
  renderConversation()
  if(segment+1<total)prefetchAhead(player,segment+1)
  const pending=player
  await runway(audio.duration||0,started,[pending.cache.get(segment+1)],pending.bufferWait.signal)
  if(player===pending&&!pending.attempt)await playVoice(pending,{auto})
}
async function withWriter(id,b,listen,{full=false}={}){
  const m=message(id)
  const owner=job(m.job)
  if(!listen&&!m.summary&&!s.prefs.writer&&owner?.kind!=='local')return go('settings','responses')
  const before=b.innerHTML
  b.disabled=true
  b.innerHTML='<i class="spinning">'+icon('LoaderCircle',14)+'</i>'+(listen?'Préparation':'Résumé en cours')
  try{
    if(!listen){
      await api.transform({id:m.id,kind:'summary'})
      versions.set(m.id,true)
      if(s.f?.id===m.thread)await go('reload')
    }else{
      await speakMessage(m.id,{full})
    }
  }finally{if(b.isConnected){b.innerHTML=before;b.disabled=false}}
}
async function intervene(key,operation,args){
  if(operation==='cancel'&&(s.f?.control?.id===key&&s.f.control.waiting||s.f?.jobs?.find(j=>j.key===key)?.details?.receipt==='waiting_for_children'))args={stopTree:true}
  const j=await api.intervene({key,operation,args})
  if(j?.details.actionReceipt?.text)toast(j.details.actionReceipt.text)
  await go('reload')
}
export function startConversation(){
  connectVoice(()=>Boolean(document.documentElement.hasAttribute("data-diffusion")||preparing||player&&(player.resuming||player.suspending||!finished(player)&&!isPlayerPaused(player))),playNext)
  startResults()
  startSelection(speakMessage)
  // Ne pas reconstruire le fil ni replier un outil pour actualiser la durée.
  setInterval(()=>{
    if(!document.hidden)for(const el of all('.feed [data-since],.tileHistory [data-since]')){
      const prefix=el.dataset.sincePrefix||'Depuis '
      const elapsed=Math.max(0,Date.now()-Number(el.dataset.since))
      el.textContent=el.hasAttribute('data-compact')?liveDuration(elapsed):prefix+duration(elapsed)
    }
  },1000)
  register({
    async expandMessageBody(id,el){
      const msg=message(Number(id))
      if(!msg||!s.f?.id)return
      if(el)el.disabled=true
      try{
        const full=await api.messageBody({thread:s.f.id,id:msg.id})
        if(full&&typeof full.body==='string'){
          msg.body=full.body
          delete msg.bodyTruncated
          delete msg.bodyLength
          renderConversation({keepScroll:true})
        }
      }finally{if(el?.isConnected)el.disabled=false}
    },
    foldMessage(id,el){
      const row=el.closest('.mine'),feed=row.closest('.feed')
      const top=row.getBoundingClientRect().top-feed.getBoundingClientRect().top
      if(folded.has(id)){folded.delete(id);expanded.add(id)}
      else folded.add(id)
      sizeBubble(row.querySelector('.mineText'))
      // Si le début était déjà hors champ, ramener les trois lignes en vue.
      if(top<0||row.getBoundingClientRect().bottom>feed.getBoundingClientRect().bottom)
        row.scrollIntoView({block:'nearest'})
    },
    showSending(message){
      if(s.f?.hasNewer)return
      sendingByThread.set(message.thread,message)
      renderConversation()
    },
    hideSending({thread,key}){
      if(sendingByThread.get(thread)?.key!==key)return
      sendingByThread.delete(thread)
      if(s.f?.id===thread)renderConversation()
    },
    paintOutbox(){localSelection=null;renderConversation({end:true})},
    outboxPage(offset,el){
      if(!s.f||el?.disabled)return
      localSelection={thread:s.f.id,offset:Number(offset)}
      renderConversation({end:true})
    },
    outboxEdit(key){
      const id=s.f?.id,row=outboxRows(id).find(item=>item.key===key)
      if(!row||row.attempted)return
      formDialog('Modifier le message',area('text','Message',row.text,'required'),
        'Enregistrer',async data=>{
          const text=data.text.trim()
          if(!text)throw Error('Écrivez un message ou retirez-le.')
          await changeOutbox(id,key,text)
          renderConversation()
        })
    },
    async outboxCopy(key){
      const row=outboxRows(s.f?.id).find(item=>item.key===key)
      if(row)await api.copy({text:row.text})
    },
    async outboxRemove(key){
      const id=s.f?.id
      await changeOutbox(id,key,null)
      renderConversation()
    },
    showPassage(id,focus){
      renderConversation()
      const m=$('[data-message="'+id+'"]')
      if(!m)return
      const collapsed=$('.autoMessage[data-message="'+id+'"]>details')
      const journal=focus==='work'&&$('[data-journal="'+id+'"]')
      if(journal)journal.open=true
      else if(collapsed)collapsed.open=true
      const passage=journal||m
      passage.classList.add('foundMessage')
      passage.scrollIntoView({block:'center'})
    },
    async earlier(){
      const f=s.f
      const page=await api.thread({id:f.id,before:f.messages[0].id})
      if(f.id!==s.f?.id)return
      s.f.messages=[...page.messages,...s.f.messages]
      s.f.jobs=[...s.f.jobs,...page.jobs.filter(j=>!s.f.jobs.some(v=>v.key===j.key))]
      s.f.hasOlder=page.hasOlder
      renderConversation({earlier:true})
    },
    version(id){const m=message(id);versions.set(m.id,!activeVersion(m));renderConversation()},
    async copyPassage(id){
      await api.copy({text:address(s.f.id,post?.id,id)})
      toast('Lien copié. L’accès au poste reste nécessaire.')
    },
    async copy(id){await api.copy({text:textOf(id)});toast('Texte copié.')},
    listenFrom:({id,text,prefix})=>speakMessage(id,{full:true,from:{text,prefix}}),
    recover:key=>go('insert',job(key).payload.question),
    shorten:(id,b)=>withWriter(id,b,false),
    listen:(id,b)=>withWriter(id,b,true),
    listenFull:(id,b)=>withWriter(id,b,true,{full:true}),
    play:toggleVoice,
    nextSegment(){
      if(!player||player.segment+1>=player.total)return
      if(player.kind==='webaudio')restartGaplessFrom(player,player.segment+1,0)
      else advanceHtmlSegment(player)
    },
    stop(){
      const phrase=(player||preparing)?.phrase
      if(phrase)muted.add(phrase.request)
      stopVoice()
      renderConversation()
    },
    heldPiece(id,el){
      const f=s.f
      const row=f?.waiting?.find(r=>r.id===el.closest('[data-held]')?.dataset.held)
      const file=row?.files.find(item=>item.id===id)
      if(!file||file.missing)throw Error('Cette pièce n’est plus en attente.')
      if(file.mime?.startsWith('image/'))return openImageLightbox(f.project,id,file.name)
      if(file.mime==='application/pdf'||/\.pdf$/i.test(file.name))
        return openLightbox({file:id,name:file.name,pdf:true,load:key=>pdfBytes(f.project,key)})
      return go('panel',{type:'piece',id,label:file.name})
    },
    receipt:key=>go('panel',{type:'receipts',id:key,label:'Reçu'}),
    async job(key){
      const j=s.jobs.find(j=>j.key===key)||s.recent.find(j=>j.key===key)||job(key)
      if(!j)return
      if(j.thread!==s.f?.id)await go('open',j.thread)
      await go('receipt',key)
    },
    async inspect(key,b){
      if(b)b.disabled=true
      try{
        const j=await api.inspect({key})
        if(j.phase==='unknown')toast('Aucune preuve de fin. Aucun renvoi effectué.')
        await go('reload')
      }finally{if(b)b.disabled=false}
    },
    cancelWork:key=>intervene(key,'cancel'),switchAccount:key=>intervene(key,'switch'),
    guide:key=>formDialog('Préciser la consigne',area('text','Précision à transmettre (64 Kio maximum)','','required')+
      note('Seul l’agent chargé de cette mission recevra le message. Votre brouillon principal reste indépendant.'),
      'Transmettre',v=>intervene(key,'guide',{text:v.text})),
    intervene:({key,operation,args})=>intervene(key,operation,args)
  })
}
