import {terminalFor,selectedRuntime} from './navigation.mjs'
import {formDialog,select,options} from './ui.mjs'
import {checkFileCount} from './piece-limits.mjs'
import {checkDraft,checkHandoff,referencePreview,referenceLimit} from './text-size.mjs'
import {keyboardAction,shortcutHint} from './shortcuts.mjs'
import {measureFrame} from './timings.mjs'
import {scanSecrets,guardText} from './secret-text.mjs'
import {preceding} from './passage.mjs'
import { $,api,state as s,pendingSends,agent,target,enabled,defaults,runtime,icon,esc,button,go,doAction,register,toast,
  area,actForm,submit,dialog,closeDialog,note,check,fail,clamp,popup,dismiss,waiting,errorHtml } from './ui.mjs'
import { browser,stations,current,uploadSelection,remote } from './client.mjs'
import { atBottom } from './feed.mjs'
import { fit } from './layout.mjs'
import { displayMachine } from './subscriptions.mjs'
import { engineName,effortName,provider,modelLabel,modelChoice,launchNote,prepareQuota,finishChoice } from './picker.mjs'
import { hydrateImageThumbs,openImageLightbox,stopVoice } from './conversation.mjs'
import { attachRichComposer,renderAttachmentStrip } from './rich-composer.mjs'
import { heldList,refChips,confirmTreeSend } from './branches.mjs'
import { outboxReady,outboxDraft,draftRecovery,sameDraftRecipient,combineReferences,keepOutboxDraft,clearOutboxDraft,stageOutbox } from './outbox.mjs'
import { changeFollow,defaultFollowMode,followBlocked,follows,resumeFollow } from './follow-voice.mjs'
import { canTransfer } from './transfer.mjs'
import { composerSilenioMarkup, resolveThreadSilenio, directModel, protectedModels } from './silenio-ui.mjs'

import { childrenOf,waitingChildren,dictation,dictationModule,registerDictation } from './composer-tools.mjs'

let editor=null
let cachedVoices=null
function shortVoiceName(id){
  if(!id)return ''
  const hit=cachedVoices?.find(v=>v.id===id)
  if(hit?.label)return hit.label.split(' (')[0].trim()
  const clean=String(id).replace(/^kyutai:(?:custom:)?/,'').trim()
  return clean?clean.charAt(0).toUpperCase()+clean.slice(1):''
}
function voiceControlsMarkup(){
  const owner=agent(s.f?.agent)
  if(!owner)return ''
  const following=follows(s.f.id),legacy=!s.f.voiceManaged&&Boolean(owner.auto_speak)
  const autoOn=following||legacy
  const autoTip=following?'Arrêter le suivi vocal sur cet appareil.':
    legacy?'Lecture des réponses à vos messages. Cliquer pour suivre toutes les nouvelles réponses sur cet appareil.':
    'Suivre cette conversation à la voix sur cet appareil.'
  const voiceId=owner.voice||''
  const voiceShort=shortVoiceName(voiceId)
  const globalShort=shortVoiceName(s.p?.settings?.voice||s.prefs?.voice)||'Estelle'
  const voiceTip=voiceId?'Voix de « '+owner.name+' » : '+voiceShort+'. Cliquer pour choisir une autre voix pour cette discussion.':
    'Voix de « '+owner.name+' » : par défaut ('+globalShort+'). Cliquer pour attribuer une voix propre à cet agent.'
  return '<span class="voiceSplit">'+
    '<button class="bt voiceToggle'+(autoOn?' isActive':'')+'" type="button" data-act="toggleAutoSpeak" aria-pressed="'+following+'" aria-label="'+esc(autoTip)+'" data-tip="'+esc(autoTip)+'">'+
    icon(autoOn?'Volume2':'VolumeX',15)+'<span class="voiceLbl">'+(following?'Suivi':legacy?'Auto':'Écoute')+'</span></button>'+
    '<button class="bt voiceRouteMenu" type="button" aria-haspopup="true" aria-expanded="false" data-act="voiceRouteMenu" data-popup="true" aria-label="Appareils pour cette écoute" data-tip="Choisir les appareils qui lisent cette conversation.">'+icon('ChevronDown',13)+'</button></span>'+
    '<button class="bt voicePick'+(voiceId?' hasVoice':'')+'" type="button" aria-haspopup="true" data-act="voiceMenu" data-popup="true" aria-label="Choisir la voix pour cette discussion" data-tip="'+esc(voiceTip)+'">'+
    icon('AudioLines',15)+'<span class="voiceName">'+esc(voiceShort||'Voix')+'</span>'+icon('ChevronDown',13)+'</button>'
}
export function clearEditor(){
  editor?.speech?.stop()
  editor?.rich?.destroy()
  editor?.resize?.disconnect()
  editor?.controller.detruire()
  editor=null
}
// Mesurer avant la hauteur provisoire du champ et avant l'ajout d'une attente.
// Ne jamais garder cette décision pendant une requête : la lecture peut reprendre.
function resizeComposer(change){
  const feed=$('.feed')
  if(!feed?.clientHeight)return change()
  const top=feed.scrollTop,follow=!s.f?.hasNewer&&atBottom(feed)
  change()
  const next=follow?Math.max(0,feed.scrollHeight-feed.clientHeight):top
  if(Math.abs(feed.scrollTop-next)>.5)feed.scrollTop=next
}
function size(){resizeComposer(sizeField)}
function sizeField(){
  const m=$('#msg')
  if(!m)return
  if(!m.value){m.style.height='54px';return}
  m.style.height='0'
  m.style.height=clamp(m.scrollHeight,54,Math.max(80,innerHeight*.3))+'px'
}
function label(compact=false){
  const f=s.f,a=target(),opts=runtime()
  if(a.kind==='local')return [a.id===f.agent?'':a.name,opts.localModel||(compact?'Modèle local':'Choisir un modèle local')].filter(Boolean).join(' · ')
  if(a.kind==='contact')return a.name
  if(compact||a.id===f.agent){
    const now=modelChoice(opts)
    return opts.model?[modelLabel(now.name),effortName(now.effort)].filter(Boolean).join(' · '):opts.engine?engineName(opts.engine):'Choisir un modèle'
  }
  return [a.id===f.agent?'':a.name,opts.engine?engineName(opts.engine):'',opts.model&&modelLabel(opts.model),effortName(opts.effort),
    opts.machine&&displayMachine(opts.machine),opts.access==='edit'?'Modification':'',!opts.engine&&!opts.model?'Automatique':''].filter(Boolean).join(' · ')
}
// La sélection porte sur le fil natif, sans remplacer le compte ni le moteur.
async function terminalPicker(){
  const f=s.f
  const context={thread:f.id,generation:f.generation}
  const current=()=>s.f?.id===f.id&&s.f?.generation===f.generation&&s.f?.target===f.agent&&!s.offline
  const info=await api.terminalOptions(context)
  if(!current())return
  const models=info.models
  const initial=models.find(m=>m.model===info.model)
  const choices=models.map(m=>[m.model,modelLabel(m.model)])
  if(!initial)choices.unshift(['','Choisir un modèle',true])
  const form=formDialog('Modèle de la session',
    select('model','Modèle',choices,initial?.model||'','required')+
    select('effort','Effort',[],'','required')+
    note('Ce choix s’applique aux prochains messages du Bureau et du terminal.'),
    'Appliquer',async({model,effort})=>{
      if(!current())throw Error('Le fil a changé. Rouvrez le choix du modèle.')
      const result=await api.terminalModel({...context,stamp:info.stamp,model,effort})
      if(!current())return
      selectedRuntime(target(),result)
      controls()
      toast('Modèle réglé pour les prochains messages.')
    })
  const update=()=>{
    const item=models.find(m=>m.model===form.elements.model.value)
    const level=item===initial?info.effort:item?.preferred
    form.elements.effort.innerHTML=options((item?.efforts||[]).map(e=>[e,effortName(e)||e]),level)
  }
  form.elements.model.onchange=update
  update()
}
const promoting=new Set()
async function promoteMessage(key,el){
  if(promoting.has(key)||locked()||!s.f?.jobs?.some(j=>j.key===key))return
  const {id:thread,generation}=s.f
  promoting.add(key)
  el.disabled=true
  try{
    const result=await api.promoteMessage({thread,key,generation})
    if(s.f?.id!==thread)return
    if(!result.applied)toast(result.notice)
    await go('reload')
  }finally{
    promoting.delete(key)
    el.disabled=false
  }
}
function fixedRoute(a){
  const t=a.id===s.f.agent&&!s.f.origin&&!s.f.archived&&!locked()&&terminalFor(a)
  if(t?.runtimeControl){
    const text=[t.model&&modelLabel(t.model),effortName(t.effort)].filter(Boolean).join(' · ')||'Choisir le modèle'
    return '<button class="bt route" type="button" aria-haspopup="dialog" data-act="terminalPicker" data-tip="Régler le modèle et l’effort du terminal et du Bureau.">'+
      provider('codex',16)+'<span>'+esc(text)+'</span>'+icon('ChevronDown',13)+'</button>'
  }
  const where=a.id===s.f.agent&&s.f.origin?'T3':'sa session'
  return '<span class="routeFixed" data-tip="Le modèle et le compte de cet agent se changent dans '+(where==='T3'?'T3':'sa propre session')+'.">'+
    (a.id===s.f.agent?'':esc(a.name)+' · ')+'Modèle géré par '+where+'</span>'
}
function route(){
  const a=target()
  if(needsPreview(s.f))return '<span class="routeFixed">Claude sans outils</span>'
  if(a.kind==='contact')return fixedRoute(a)
  const opts=runtime()
  const help=a.kind==='local'?'Choisir un modèle installé sur ce poste.':
    'Choisir le modèle, l’effort, le compte et les droits de cette conversation.'
  const full=label(),short=label(true)
  const name=short===full?'<span>'+esc(full)+'</span>':'<span class="routeFull">'+esc(full)+'</span><span class="routeShort">'+esc(short)+'</span>'
  return '<button class="bt route" type="button" aria-haspopup="true" data-act="picker" data-popup="true" data-tip="'+esc(a.kind==='auto'?full+'\n'+help:help)+'" aria-label="Choisir le modèle. '+esc(full)+'">'+
    provider(a.kind==='local'?'ollama':opts.engine,16)+name+
    (a.kind==='auto'?'<span class="routeQuota" hidden></span>':'')+icon('ChevronDown',13)+'</button>'+
    (a.kind==='auto'&&!s.f.archived?'<span class="routeSpeed"></span>':'')
}
function attachment(f){
  return '<div class="line chip">'+button('attachment','File',f.name,'Voir la copie locale jointe au prochain message.','small',f.id)+button('detach','X','','Retirer '+f.name+' du brouillon. Le fichier d’origine est conservé.','small',f.id)+'</div>'
}
const edConflict=()=>!!editor?.conflict
const moved=()=>['retired','frozen'].includes(agent(s.f?.agent)?.custody)
const locked=()=>!!s.offline||moved()
const localDraft=()=>!!s.offline&&!moved()&&outboxReady()
const stopping=new Set()
async function stopTurn(id,el){
  const {f}=s
  if(locked()||s.sending||f?.control?.id!==id||f.control.requested||stopping.has(id))return
  stopping.add(id)
  if(el)el.disabled=true
  try{
    const result=await api.intervene({operation:'cancel',control:id,thread:f.id,generation:f.generation,args:{stopTree:!!f.control.waiting}})
    if(result?.requested&&s.f?.id===f.id)toast((f.waitingPage?f.waitingPage.after:f.waiting?.[0]?.next_choice?.after)===id?
      'Arrêt demandé. Le message partira après confirmation de l’arrêt.':'Arrêt demandé. Le brouillon et les messages en attente sont conservés.')
  }finally{
    stopping.delete(id)
    if(s.f?.id===f.id)await go('reload')
  }
}
function supplementFor(f){
  return !s.offline&&!f.handoff&&!editor.files.length&&!f.waiting?.length&&!f.control?.requested&&!f.control?.queueOnly&&f.control?.supplement||null
}
function updateButtons(){
  if(!editor)return
  const {f}=s
  const offlineText=localDraft()&&!editor.files.length&&!editor.refs.length&&!f.handoff
  const disabled=editor.attaching>0||locked()&&!offlineText||s.sending||edConflict()||target()?.kind!=='local'&&!enabled('bridget')||(!$('#msg').value.trim()&&!editor.files.length)
  const send=$('#send'),work=!locked()&&f.control
  send.disabled=disabled
  send.hidden=!!work&&!work.dialogue&&!$('#msg').value.trim()&&!editor.files.length
  const queued=(work&&!work.dialogue||f.waiting?.length)&&(!f.handoff||work?.modelChange)&&!s.offline
  const review=needsPreview(f)
  const keys=s.prefs?.shortcuts
  const hint=shortcutHint('send',keys)
  const supplement=supplementFor(f)
  const label=review?'Vérifier le texte avec Silenio avant envoi':supplement?'Compléter la consigne en cours':
    queued?'Mettre le message en attente':'Envoyer le message et les pièces au destinataire choisi'
  const now=work&&!work.dialogue&&!review&&!work.requested&&f.immediateSend&&(work.mission||work.local||work.followed)&&shortcutHint('sendNow',keys)
  send.dataset.tip=label+'.'+hint+(now?' Interrompre et envoyer.'+now:'')
  send.setAttribute('aria-label',label)
  const pending=work&&(work.requested||stopping.has(work.id))
  const waiting=work?.waiting&&!pending
  paintBlock($('.turnStop'),work?button('stopTurn',pending||waiting?'Clock3':'Square','',
    pending?'Arrêt demandé. La fin de la réponse reste à confirmer.':
      waiting?'Arrêter la mission et ses sous-agents. Vous pouvez aussi écrire à l’agent sans les interrompre.':
      (f.waitingPage?f.waitingPage.after:f.waiting?.[0]?.next_choice?.after)===work.id?'Arrêter cette réponse puis envoyer le message au nouveau modèle.':
      'Arrêter cette réponse. La suite restera en attente et votre brouillon sera conservé.',
    'stopTurn'+(pending?' stopping':waiting?' waitingChildren':''),work.id,'',
    pending?'Arrêt demandé':waiting?'Arrêter la mission et ses sous-agents':'Arrêter la réponse en cours'):'')
  $('#msg').readOnly=locked()&&!localDraft()||!!s.sending||edConflict()
  for(const el of document.querySelectorAll('.foot [data-act]:not(#send)')){
    const act=el.dataset.act
    if(act==='stopTurn')el.disabled=!!s.sending||!!pending
    else if(['toggleAutoSpeak','voiceMenu','voiceRouteMenu'].includes(act))el.disabled=!!s.offline||!!s.sending
    else el.disabled=!!s.sending||locked()&&!['transfer','follow'].includes(act)
  }
  $('.composer').classList.toggle('writing',Boolean($('#msg').value||editor.files.length))
  const a=agent(f.agent)
  a.hasDraft=$('#msg').value.length>0||editor.files.length>0
}
function paintHeld(force=false){
  const host=$('.heldHost')
  if(!host||!force&&host.querySelector('form'))return
  const html=heldList(s.f)
  if(force||editor.held!==html)host.innerHTML=html
  editor.held=html
  hydrateImageThumbs(host)
}
// Ne pas enlever le bouton sous le pointeur entre l’appui et le clic.
// Comparer au rendu demandé, les vignettes se chargent ensuite dans le bloc.
const renders=new WeakMap()
function paintBlock(host,html){
  if(!host||renders.get(host)===html&&(!html||host.firstChild))return
  host.innerHTML=html
  renders.set(host,html)
}
function dictationControl(){
  const slot=$('.dictationSlot')
  if(!slot)return
  const html=dictationModule()?button('dictate',editor?.recording?'Square':'Mic','',
    editor?.recording?'Annuler la dictée. Le texte en cours sera ignoré.':'Dicter une phrase avec Voix. Le texte sera ajouté ici sans envoi.',
    'dictationButton',null,'aria-pressed="'+!!editor?.recording+'"'):''
  paintBlock(slot,html)
}
function dictate(){
  const ed=editor,request=dictationModule(),field=$('#msg')
  if(!ed||!request||!field||field.readOnly||s.sending)return
  if(ed.recording)return ed.speech.stop()
  checkWritableDraft()
  const original=field.value,a=field.selectionStart,b=field.selectionEnd
  const count=ed.count,to=target().id,generation=ed.generation
  ed.speech=dictation({request,
    valid:()=>request===dictationModule()&&editor===ed&&ed.count===count&&generation===ed.generation&&
      s.f?.id===ed.id&&field.isConnected&&!field.readOnly&&field.value===original&&!s.sending&&
      target()?.id===to&&!ed.conflict&&!locked()&&!s.stopping,
    changed:value=>{ed.recording=value;if(ed===editor)dictationControl()},
    accept:text=>{
      const left=a&&/\S/.test(original[a-1])&&!/^[.,?!]/.test(text)?' ':''
      const right=b<original.length&&/[\p{Letter}\p{Number}]/u.test(original[b])?' ':''
      const insertion=left+text+right
      checkDraft(original.slice(0,a)+insertion+original.slice(b))
      field.setRangeText(insertion,a,b,'end')
      field.dispatchEvent(new Event('input',{bubbles:true}))
      if(!s.settingsOpen&&!$('#modal'))field.focus()
    }
  })
  return ed.speech.toggle()
}
function drawChildRequests(ed){
  if(ed!==editor||ed.id!==s.f?.id)return
  const host=$('.childRequests')
  if(!host)return
  const rows=s.offline||!enabled('bridget')?[]:waitingChildren(s.f,s.jobs,ed.questions)
  const html=rows.map(j=>{
    const permission=j.phase==='decision'
    const detail=j.summary||(permission?'Autorisation demandée':'Question en attente')
    const title=j.question||'Sous-agent'
    return '<label class="childAsk">'+icon('MessageCircleQuestion',16)+
      '<span><b>'+esc(title)+'</b><small>'+esc(detail)+'</small></span>'+
      button('childRequest','ChevronRight','Examiner','Examiner le reçu et la demande de ce sous-agent avant de décider.',
        'outlined',j.key,'','Examiner la demande de '+title)+'</label>'
  }).join('')
  paintBlock(host,html)
}
function childRequests(ed){
  const list=childrenOf(s.f,s.jobs)
  ed.questions??=new Map()
  drawChildRequests(ed)
  if(ed.checking||s.offline||s.stopping||document.hidden||!list.length||!enabled('bridget')||Date.now()<ed.retryAt)return
  const pending=list.filter(j=>j.phase!=='decision')
  if(!pending.length)return
  const job=pending[(ed.questionIndex||0)%pending.length]
  ed.questionIndex=(ed.questionIndex||0)+1
  ed.retryAt=Date.now()+6000
  ed.checking=true
  // Une seule lecture à la fois sur le fil actif. L'ouverture du reçu relit
  // la demande et le service en contrôle à nouveau le propriétaire et la version.
  api.questions({key:job.key}).then(rows=>{
    if(ed!==editor||s.stopping)return
    if(rows.some(q=>q.owner===job.child&&q.state==='pending'&&q.can_respond))ed.questions.set(job.key,job.child)
    else ed.questions.delete(job.key)
    drawChildRequests(ed)
  }).catch(()=>{}).finally(()=>{ed.checking=false})
}
async function childRequest(key){
  const ed=editor
  const before=ed&&waitingChildren(s.f,s.jobs,ed.questions).find(j=>j.key===key)
  if(!before||locked())throw Error('La demande a changé. Vérifiez le reçu du sous-agent.')
  const j=await api.receipt({key})
  if(ed!==editor)return
  ed.retryAt=0
  if(!j||j.thread!==ed.id||j.project!==before.project||j.child!==before.child||j.task!==before.task||j.kind!=='delegate'){
    await go('reload')
    throw Error('Le sous-agent a changé. Son reçu est à vérifier.')
  }
  await go('receipt',key)
}
export function controls(){resizeComposer(paintControls)}
function paintControls(skipFit=false){
  if(!editor||editor.id!==s.f?.id)return
  const f=s.f
  dictationControl()
  childRequests(editor)
  paintBlock($('.routebox'),route())
  paintBlock($('.voiceBar'),voiceControlsMarkup())
  paintBlock($('.silenioBar'),composerSilenioMarkup())
  prepareQuota()
  const delegate=$('#delegate')
  delegate.hidden=!enabled('bridget')||Boolean(s.p?.settings?.terminalSpace)
  const att=$('.attachments')
  paintBlock(att,renderAttachmentStrip(editor.files,attachment))
  hydrateImageThumbs(att,f.project)
  paintBlock($('.composerRefs'),refChips(editor.refs,true))
  paintHeld()
  const change=f.handoff!=null||f.target!==f.agent
  paintBlock($('.handoff'),change?'<div class="line wrap">'+button('reviewHandoff','ArrowRightLeft','La suite va à '+target().name,
    'Revoir l’agent choisi et le texte qui lui sera transmis.','small',f.id)+
    (f.history.length?button('backTarget','Undo2','Annuler','Revenir à l’agent de cette conversation. Rien n’est envoyé.','small'):'')+'</div>':'')
  const disconnected=target().kind!=='local'&&!enabled('bridget')
  const unlaunched=!disconnected&&target().kind==='auto'&&!s.launch
  const owner=agent(s.f.agent)
  const peer=stations?.stations.find(p=>p.id===owner?.peer)
  const moved=owner?.custody==='retired'
  paintBlock($('.connectionNote'),s.offline?'<span class="offlineStatus" role="status">'+icon('WifiOff')+
    (localDraft()?'Hors ligne. Les messages texte restent sur cet appareil.':
      'Hors ligne · Lecture seule au '+new Date(s.offline).toLocaleString('fr-FR'))+'</span>':
    locked()?'<div class="line wrap">'+icon('LockKeyhole')+'<span>Lecture seule · '+(moved?'Transfert vers ':'Préparation pour ')+esc(peer?.label||'l’autre poste')+'</span>'+
      (canTransfer()?button('transfer','ArrowRightLeft','Voir le transfert','Vérifier le poste responsable et reprendre la même passation.','small outlined',owner.id):
        moved&&peer?button('follow','ArrowRight','Ouvrir','Retrouver le fil sur son nouveau poste.','small outlined',owner.id):'')+'</div>':
    disconnected?button('settings','Unplug','Envoi à cet agent désactivé · Régler la liaison','Ouvrir Paramètres > Projets pour activer la messagerie. La lecture de l’historique reste disponible.','textlink','project'):
    unlaunched?'<span>Bridget Desktop n’a pas encore le droit de lancer des agents.</span>'+launchNote():'')
  updateButtons()
  if(!skipFit)fit()
}
function changed(){
  const ed=editor
  if(ed?.issue)showIssue(ed,null)
  ed?.speech?.stop()
  const msg=$('#msg')
  const value=scanSecrets(msg.value)
  if(value.text!==msg.value){
    msg.value=value.text
    ed?.rich?.refreshTokens()
    toast('Valeur masquée. Pour l’utiliser, ouvrez le coffre avec /secret.')
  }else if(/(?:^|\s)\/secret[ \t]*$/u.test(msg.value)){
    msg.value=msg.value.replace(/\/secret[ \t]*$/u,'')
    queueMicrotask(()=>{if(ed===editor&&msg.isConnected)doAction('vault')})
  }
  if(localDraft()){
    try{
      keepOutboxDraft({...s.f,version:ed.version,generation:ed.generation},$('#msg').value)
      ed.local=outboxDraft(ed.id)
      ed.localError=null
    }catch(error){ed.localError=error;fail(error)}
    updateButtons()
    size()
    return
  }
  ed.count++
  ed.controller.notifierChangement({text:$('#msg').value,files:[...ed.files],refs:[...ed.refs],count:ed.count})
  updateButtons()
  size()
}
// Le lien vers un passage du fil actif peut avoir été lu avant la dernière
// sauvegarde. Conserver alors la copie que le poste vient de confirmer.
export function latestDraft(f){
  const ed=editor
  if(!ed||f?.id!==ed.id||f.version>=ed.version)return
  if(ed.generation!==f.generation||f.target!==s.f?.target||f.archived!==s.f.archived)
    throw Error('Le destinataire ou l’état du fil a changé. Vérifiez le brouillon avant de le rouvrir.')
  f.version=ed.version
  f.draft={text:$('#msg').value,files:ed.files.slice(),refs:ed.refs.slice()}
}
export function checkWritableDraft(){
  if(editor?.attaching)throw Error('Ajout de la pièce en cours. Le fil reste ouvert.')
  if(editor?.localError)throw Error('Copiez votre saisie avant de quitter. Cet appareil n’a pas pu garder le texte hors ligne.')
  if(editor?.conflict)throw Error('Choisissez le brouillon à conserver avant de changer de fil.')
}
async function save(){
  await finishChoice()
  checkWritableDraft()
  await persist()
  checkWritableDraft()
  if(editor&&s.offline&&editor.local){
    const row=outboxDraft(editor.id)
    if(!row||row.text!==$('#msg').value||JSON.stringify(editor.local)!==JSON.stringify(row))
      throw Error('Le brouillon hors ligne a changé sur cet appareil. Vérifiez le texte avant de quitter ce fil.')
  }
}
async function persist(){
  const ed=editor
  if(!ed||ed.saved===ed.count||pendingSends.get(ed.id)?.dispatched)return
  if(s.offline)throw Error('Le brouillon ou une pièce attend encore sa sauvegarde. Gardez ce fil ouvert jusqu’au retour du poste.')
  // Une écriture antérieure peut être en cours. On attend aussi celle de la
  // dernière frappe avant toute navigation, fermeture ou émission.
  while(ed===editor&&ed.saved!==ed.count){
    const previous=ed.saved
    await ed.controller.forcerEnregistrement()
    await ed.writing
    if(ed.error)throw ed.error
    if(previous===ed.saved&&ed.saved!==ed.count)throw Error('Le brouillon est toujours en cours d’enregistrement.')
  }
}
export function mountComposer({initial=false}={}){
  if(initial)buildComposer(true)
  else resizeComposer(()=>buildComposer(false))
}
const returned=new Map()
function restoreSubmission(ed,f){
  const item=returned.get(f.id)
  if(!item)return
  if(item.target!==f.target||item.generation!==ed.generation||item.version!==ed.version){
    if(f.version>item.version)returned.delete(f.id)
    return
  }
  returned.delete(f.id)
  const field=$('#msg')
  if(field.value!==item.text){
    field.value=item.text
    ed.rich?.refreshTokens()
    changed()
  }
  showIssue(ed,item.issue)
}
function buildComposer(initial=false){
  clearEditor()
  const f=s.f,host=$('.foot')
  if(f.archived){
    host.innerHTML='<div class="closed">'+icon('Archive')+'Ce fil est archivé.'+button('archive','ArchiveRestore','Rouvrir','Réactiver cet échange. Le brouillon et les pièces sont conservés.','outlined',f.id)+'</div>'
    return
  }
  host.innerHTML='<div class="draftConflict" role="status"></div><div class="sendProblem"></div><div class="connectionNote"></div><div class="childRequests" aria-live="polite"></div><div class="heldHost"></div><div class="handoff"></div><div class="composer"><div class="composerRefs"></div><div class="attachments"></div><div class="composerTokens"></div>'+
    '<textarea id="msg" rows="2" enterkeyhint="send" placeholder="Écrire un message… ($ compétence, @ fichier)" aria-label="Écrire un message" data-tip="Votre brouillon reste dans ce fil. Vous pouvez aussi coller une image. Maj + Entrée pour une nouvelle ligne."></textarea>'+
    '<div class="line footbar">'+button('attach','Paperclip','',remote()?'Joindre une image de 32 Mio ou un autre fichier de 50 Mio au maximum. Le poste du fil en conserve une copie.':'Joindre une image de 32 Mio ou un fichier de 50 Mio au maximum. Jusqu’à 2 Gio en transfert direct entre postes compatibles.')+
    button('delegate','Workflow','Déléguer','Donner un travail distinct à un sous-agent via Bridget. Le brouillon du fil n’est pas inclus.').replace('<button','<button id="delegate"')+
    '<span class="dictationSlot"></span><span class="voiceBar"></span><span class="silenioBar"></span><span id="draftLamp" aria-live="polite"></span><div class="routebox"></div>'+
    '<span class="turnStop"></span>'+
    button('send','ArrowUp','','Envoyer le message et les pièces au destinataire choisi. Entrée.','send').replace('<button','<button id="send"')+'</div></div>'
  const field=$('#msg')
  field.value=f.draft.text
  const ed={id:f.id,attaching:0,files:f.draft.files.slice(),refs:(f.draft.refs||[]).slice(),version:f.version,generation:f.generation,saved:0,count:0,writing:Promise.resolve()}
  ed.local=outboxDraft(f.id)
  if(ed.local)field.value=ed.local.text
  if(pendingSends.get(f.id)?.dispatched)field.value=''
  const lamp=window.DraftKit.creerIndicateurBrouillon(document)
  $('#draftLamp').append(lamp.element)
  ed.controller=window.DraftKit.creerControleurSauvegardeAuto({delaiMs:240,
    enregistrer(v){
      if(ed.saved>=v.count||ed.sendingInline)return
      if(s.offline)throw Error('Hors ligne. Le texte reste dans cette fenêtre.')
      if(ed.conflict)throw Error('Choisissez le brouillon à conserver avant toute modification.')
      const savedLocally=ed.local
      const previous=ed.version
      const source=savedLocally?{target:savedLocally.target,recipient:savedLocally.recipient}:{}
      ed.writing=api.draft({id:f.id,generation:ed.generation,version:previous,text:v.text,files:v.files,refs:v.refs,...source}).catch(async e=>{
        // Après une réponse perdue, relire la version exacte avant de proposer un arbitrage.
        const row=await api.thread({id:ed.id}).catch(()=>null)
        const sameSource=row?.id===ed.id&&(!current?.id||row.hostStation===current.id)&&row.agent===f.agent&&
          row.generation===ed.generation&&row.target===f.target&&row.version===previous+1&&
          (!savedLocally||row.target===source.target&&
            (source.recipient===undefined||row.offlineRecipient===source.recipient))
        const ids=files=>JSON.stringify((files||[]).map(x=>x.id))
        const refs=list=>JSON.stringify((list||[]).map(x=>[x.message,x.quote||'']))
        if(sameSource&&row.draft.text===v.text&&ids(row.draft.files)===ids(v.files)&&refs(row.draft.refs)===refs(v.refs))return row
        if(ed===editor&&row?.id===ed.id&&(!current?.id||row.hostStation===current.id)){ed.error=e;reconcileDraft(row)}
        throw e
      }).then(({version})=>{
        ed.version=version
        if(s.f?.id===ed.id){s.f.version=version;s.f.draft={text:v.text,files:v.files,refs:v.refs}}
        ed.saved=v.count
        ed.localError=null
        if(savedLocally){
          clearOutboxDraft(ed.id,savedLocally)
          if(ed.local===savedLocally)ed.local=null
        }
        ed.error=null
      }).catch(e=>{ed.error=e;throw e})
      return ed.writing
    },
    surEtat:(value,detail)=>{
      lamp.definirEtat(value,detail)
      if(ed===editor&&!ed.conflict&&(value==='erreur'||value==='conflit'))toast(detail||'Le brouillon reste dans la saisie.',true)
    }})
  editor=ed
  let width
  ed.resize=new ResizeObserver(([entry])=>{
    if(ed===editor&&width!==entry.contentRect.width){
      width=entry.contentRect.width
      if(width)size()
    }
  })
  ed.resize.observe(field)
  field.oninput=changed
  ed.rich=attachRichComposer({
    field,
    composerEl:$('.composer',host),
    tokenHost:$('.composerTokens',host),
    projectId:f.project,
    api,
    onFiles:blobs=>attachBatch(ed,progress=>uploadSelection(f.project,blobs,ed.files.length,progress)),
    onTextMutated:changed,
    onSecret:values=>doAction('vault',values),
    onOpenImage:(fileId,name)=>openImageLightbox(f.project,fileId,name),
    onError:fail,
  })
  let recalled=null,original=''
  field.addEventListener('input',()=>{recalled=null})
  field.onkeydown=e=>{
    if(e.isComposing||e.keyCode===229||field.readOnly||ed.rich?.handleKeydown(e))return
    if(e.key==='Escape'&&recalled!=null){
      e.preventDefault();field.value=original;recalled=null;updateButtons();size();return
    }
    if(e.key==='ArrowUp'&&!e.altKey&&!e.shiftKey&&field.selectionStart===field.selectionEnd){
      const own=e.metaKey||e.ctrlKey
      if(field.selectionStart&&own){e.preventDefault();field.setSelectionRange(0,0);field.scrollTop=0;return}
      if(field.selectionStart===0){
        const prior=preceding(s.f.messages,own,recalled)
        if(!prior)return
        e.preventDefault()
        if(recalled==null)original=field.value
        recalled=prior.id
        field.value=scanSecrets(prior.body).text
        field.setSelectionRange(0,0);updateButtons();size()
        return
      }
    }
    const action=keyboardAction(e,s.prefs?.shortcuts)
    if(action){
      e.preventDefault()
      if(!e.repeat&&!s.sending&&(action==='sendNow'||!$('#send').disabled))doAction(action)
    }
  }
  paintControls(initial)
  sizeField()
  if(!s.sending)restoreSubmission(ed,f)
  if(ed.local&&!s.offline)reconcileDraft(f)
}
export function reconcileDraft(f){
  const ed=editor
  if(!f||!ed||ed.id!==f.id||ed.sendingInline||pendingSends.get(f.id)?.dispatched)return
  if(ed.localError){
    if(f.offline||s.offline)return
    if(f.version!==ed.version||f.generation!==ed.generation||f.target!==s.f?.target)return conflict(ed,f)
    if(ed.count===ed.saved)changed()
    return
  }
  if(ed.local){
    if(f.offline||s.offline)return
    if(!sameDraftRecipient(ed.local,f))return conflict(ed,f)
    const recovery=draftRecovery(ed.local,f)
    if(recovery==='same'&&ed.count===ed.saved&&!ed.error&&!ed.conflict&&
      !ed.files.length&&!ed.refs.length&&$('#msg').value===ed.local.text){
      clearOutboxDraft(ed.id,ed.local)
      ed.local=null
      ed.version=f.version
      return
    }
    if(ed.count===ed.saved){
      if(recovery!=='save')return conflict(ed,f)
      changed()
      return
    }
    // Une mise à jour en direct peut annoncer notre écriture avant sa réponse.
    // Laisser la vérification ci-dessous attendre le résultat de cette écriture.
  }
  // L'archivage ne change pas la version du brouillon. Une tuile réutilisée
  // doit quand même fermer la saisie après confirmation du poste.
  if(!f.archived&&f.version<=ed.version&&ed.generation===f.generation)return
  if(ed.saved===ed.count&&!ed.error){
    const field=$('#msg')
    if(!field||f.archived){mountComposer();return}
    // Garder le même champ pour que le clavier mobile reste ouvert.
    if(ed.issue)showIssue(ed,null)
    ed.version=f.version
    ed.generation=f.generation
    ed.files=f.draft.files.slice()
    ed.refs=(f.draft.refs||[]).slice()
    if(field.value!==f.draft.text){
      const {selectionStart,selectionEnd,selectionDirection}=field
      field.value=f.draft.text
      field.setSelectionRange(selectionStart,selectionEnd,selectionDirection)
      ed.rich.refreshTokens()
    }
    controls()
    size()
    return
  }
  if(ed.saved!==ed.count&&!ed.error&&!ed.conflict){
    ed.writing.then(()=>{if(ed===editor&&(ed.version<f.version||ed.generation!==f.generation))conflict(ed,f)}).catch(()=>{})
    return
  }
  conflict(ed,f)
}
function conflict(ed,f){
  ed.conflict=f
  $('#msg').readOnly=true
  $('.draftConflict').innerHTML=button('resolveDraft','MessageCircleQuestion','Deux brouillons à comparer',
    'Un autre appareil a modifié ce fil. Votre texte est conservé ici. Choisissez la version à garder.','outlined')
  updateButtons()
}
async function resolveDraft(){
  const ed=editor
  if(!ed?.conflict)return
  const local=$('#msg').value
  const f=await api.thread({id:ed.id})
  if(ed!==editor)return
  const d=dialog('Quel brouillon conserver ?',note('Un autre appareil a modifié la saisie. Aucun message ne sera envoyé.')+
    '<div class="stack">'+area('here','Sur cet appareil',local,'readonly')+note(ed.files.map(f=>f.name).join(' · '))+
    area('there','Enregistré sur le poste',f.draft.text,'readonly')+note(f.draft.files.map(f=>f.name).join(' · '))+
    '<div class="line wrap end"><button class="bt outlined" id="keepTheirs">Utiliser le texte enregistré</button>'+
    '<button class="bt outlined" id="combine">Réunir les deux</button><button class="bt primary" id="keepMine">Garder ma saisie</button></div></div>','wide')
  async function apply(choice){
    if(ed!==editor)return
    if(choice!=='theirs'){
      const both=choice==='both'
      const text=both?[f.draft.text,local].filter(Boolean).join('\n\n'):local
      const files=both?[...new Map([...f.draft.files,...ed.files].map(file=>[file.id,file])).values()]:ed.files
      const refs=both?combineReferences(f.draft.refs,ed.refs):ed.refs
      await api.draft({id:f.id,text,files,refs,version:f.version,generation:f.generation,
        target:f.target,recipient:f.offlineRecipient??undefined})
    }
    if(ed.local)clearOutboxDraft(ed.id,ed.local)
    await go('reload',{resetDraft:true})
    if(d.isConnected)closeDialog()
    $('#msg')?.focus()
  }
  for(const [id,choice] of [['keepTheirs','theirs'],['combine','both'],['keepMine','mine']])
    $('#'+id,d).onclick=()=>apply(choice).catch(fail)
}
async function attachBatch(ed,load){
  if(!ed||ed!==editor||s.sending||s.offline||ed.conflict)throw Error('Ouvrez un fil actif pour joindre une pièce.')
  const attached=$('.attachments'),progress=document.createElement('div')
  progress.className='pieceProgress'
  progress.setAttribute('role','status')
  ed.attaching++
  updateButtons()
  try{
    const files=await load((name,percent)=>{
      if(ed!==editor)return
      if(!progress.isConnected)attached.after(progress)
      progress.textContent='Ajout de '+name+' · '+percent+' %'
    })
    if(files.length)await addFiles(files,ed)
  }finally{progress.remove();ed.attaching--;if(ed===editor)updateButtons()}
}
async function addFiles(files,ed=editor){
  if(!ed||ed!==editor||s.sending)throw Error('Ouvrez un fil actif avant de joindre les pièces.')
  const added=files.filter(f=>!ed.files.some(old=>old.id===f.id))
  checkFileCount(added,ed.files.length)
  ed.files.push(...added)
  changed()
  controls()
  await persist()
  $('#msg').focus()
}
const nearby=new Map()
async function contactScope(a,project,fresh=false){
  if(a.kind!=='contact')return
  // Déjà vérifié dans ce projet : ne pas faire attendre chaque envoi.
  const thread=s.f?.id,cacheKey=project+thread+a.address
  if(!fresh&&Date.now()-(nearby.get(cacheKey)||0)<10*60000)return
  const to=(await api.directory({id:project,all:true,thread})).find(v=>v.address===a.address)
  if(!to)throw Error('Cet agent n’est plus annoncé. Le brouillon reste ici. Vérifiez le répertoire Bridget.')
  if(!to.external){nearby.set(cacheKey,Date.now());return}
  return new Promise(resolve=>{
    const d=dialog('Écrire dans un autre projet',
      '<form class="stack"><strong>'+esc(a.name)+'</strong>'+note(to.projectHost+' · '+to.root)+
      note('Seuls votre message, vos consignes et les pièces de la saisie seront transmis. Le motif accompagne cet envoi.')+
      area('reason','Pourquoi cet agent doit-il intervenir ?','','required maxlength="512"')+
      '<div class="line end formEnd">'+button('dismissDialog','','Annuler','Conserver le brouillon.','outlined')+submit('Envoyer')+'</div></form>')
    d.addEventListener('close',()=>resolve(null),{once:true})
    actForm($('form',d),({reason})=>{
      if(!reason.trim())throw Error('Indiquez le motif de cet envoi.')
      resolve({address:a.address,projectHost:to.projectHost,root:to.root,reason})
      closeDialog()
    })
    $('textarea',d).focus()
  })
}
function needsPreview(f){
  return target()?.kind!=='local'&&resolveThreadSilenio(f)?.effective.enabled
}
function approveProtected(preview){
  const count=Object.values(preview.counts).reduce((sum,n)=>sum+Number(n),0)
  const detail=count>0?(count===1?'Un remplacement.':count+' remplacements.'):'Aucun remplacement détecté. Vérifiez les données sensibles.'
  return new Promise(resolve=>{
    const d=dialog('Vérifier le texte destiné à Claude','<div class="stack">'+
      note('Vérifiez que Silenio a bien masqué les informations sensibles. Claude reçoit ce texte sans l’historique et sans accès à vos fichiers.')+
      '<label class="field">Abonnement Claude sur '+esc(preview.station)+' <select id="protectedModel">'+protectedModels.map(([id,label])=>'<option value="'+id+'">'+label+'</option>').join('')+'</select></label>'+
      '<pre class="silenioPre" tabindex="0" dir="auto">'+esc(preview.text)+'</pre>'+
      note(detail+(preview.reversible?' Les noms masqués seront rétablis sur ce poste.':' Les biffures sont définitives.'))+
      '<div class="line end formEnd">'+button('dismissDialog','','Revoir le brouillon','Revenir sans envoyer.','outlined')+
      '<button class="bt primary" type="button" id="approveProtected">Envoyer à Claude</button></div></div>',
      'wide',()=>resolve(false))
    $('#approveProtected',d).addEventListener('click',()=>{resolve($('#protectedModel',d).value);closeDialog()},{once:true})
  })
}
function showIssue(ed,issue){
  if(ed!==editor||s.f?.id!==ed.id)return
  ed.issue=issue
  const destination=issue?.choice
  const content=ed.files.length?'le résumé et les pièces':'le résumé du fil'
  const html=destination?'<div class="problem" role="alert"><div>'+
    'Aucun message envoyé. Le poste « '+esc(displayMachine(destination.original))+' » '+
    (destination.modelUnavailable?'ne peut pas confirmer le modèle pour cette reprise. ':'ne reçoit pas les pièces. ')+
    'Une nouvelle session sur « '+esc(displayMachine(destination.host))+' » recevra '+content+'. Les fichiers de la session précédente resteront sur place.'+
    '<div class="line">'+button('sendWithPieces',ed.files.length?'Paperclip':'BookOpenText','Envoyer avec le résumé','Ouvrir une nouvelle session dans ce fil et envoyer le message avec '+content+'.','small outlined')+'</div></div></div>':
    issue?errorHtml(issue.error):''
  resizeComposer(()=>paintBlock($('.sendProblem'),html))
}
async function sendNow(){
  if(!editor||s.sending||edConflict())return
  const f=s.f
  if(locked())throw Error('Envoi immédiat indisponible hors connexion. Le brouillon reste ici.')
  if(!f?.immediateSend)throw Error('Mettez à jour le Bureau du poste pour envoyer immédiatement.')
  if(!$('#msg').value.trim()&&!editor.files.length&&!editor.refs.length){
    if((f.waitingPage?.total??f.waiting?.length)>1)
      throw Error('Plusieurs messages attendent. Utilisez le chevron du message à envoyer.')
    const first=f.waiting?.[0]
    const button=$('.heldRow [data-act=heldNow]')
    if(first&&(!f.waitingPage||first.id===f.waitingPage.first)&&!first.note&&first.target===f.target&&button?.dataset.id===first.id&&!button.disabled)return go('heldNow',first.id,button)
    if(first)throw Error('Le premier message ne peut pas partir maintenant. Vérifiez la file.')
    return
  }
  if($('#send').disabled)return
  if(needsPreview(f))throw Error('Vérifiez le texte protégé avant l’envoi. Votre brouillon est conservé.')
  const c=f.control
  if(c&&(c.requested||!(c.mission||c.followed||c.local)))
    throw Error('Interruption indisponible pour ce travail. Votre brouillon est conservé.')
  if(c?.dialogue&&!f.waiting?.length)return send()
  if(c?.waiting&&!await confirmTreeSend(f))return
  return send(null,{control:c?.id??null,stopMission:!!c?.mission,recipient:f.offlineRecipient,...(c?.waiting?{stopTree:true}:{})})
}
async function send(pieceChoice=null,immediate=null){
  const clicked=performance.now()
  editor?.speech?.stop()
  if(!editor||s.sending||$('#send').disabled)return
  guardText($('#msg').value)
  const ed=editor,f=s.f
  const supplement=!immediate&&!pieceChoice&&supplementFor(f)
  if(s.offline&&needsPreview(f))throw Error('Reconnectez ce poste pour vérifier le texte avec Silenio. Le brouillon reste ici.')
  const pending={}
  pending.ready=new Promise(resolve=>{pending.release=resolve})
  pending.done=new Promise(resolve=>{pending.finish=resolve})
  pendingSends.set(f.id,pending)
  const here=()=>s.f?.id===f.id&&s.f.target===f.target&&s.f.generation===f.generation
  try{
    if(ed.issue)showIssue(ed,null)
    updateButtons()
    measureFrame('reaction',clicked,()=>editor===ed&&s.f?.id===f.id)
    if(localDraft()){
      const field=$('#msg')
      await stageOutbox({...f,version:ed.version,generation:ed.generation,
        businessProject:agent(f.target)?.business_project||null},field.value.trim())
      ed.local=outboxDraft(ed.id)
      field.value=''
      ed.rich?.refreshTokens()
      updateButtons()
      size()
      await go('paintOutbox')
      return
    }
    await finishChoice()
    checkWritableDraft()
    // Bloquer toute sauvegarde auto en attente (salePendantVol) avant d'attendre ed.writing.
    ed.sendingInline=true
    await ed.writing.catch(()=>{})
    if(s.f?.id!==ed.id)throw Error('La conversation a changé avant l’envoi.')
    const sameFiles=JSON.stringify((s.f?.draft?.files||[]).map(x=>x.id))===JSON.stringify(ed.files.map(x=>x.id))
    const sameRefs=JSON.stringify((s.f?.draft?.refs||[]).map(x=>[x.message,x.quote||'']))===JSON.stringify(ed.refs.map(x=>[x.message,x.quote||'']))
    const inlineDraft=!needsPreview(s.f)&&!ed.local&&!ed.conflict&&!ed.error&&ed.attaching===0&&sameFiles&&sameRefs
    if(!inlineDraft){
      ed.sendingInline=false
      await save()
      if(s.f?.id!==ed.id)throw Error('La conversation a changé avant l’envoi.')
    }
    const key=crypto.randomUUID(),field=$('#msg'),text=field.value
    guardText(text)
    if(immediate&&(s.f.offlineRecipient!==immediate.recipient||(s.f.control?.id??null)!==immediate.control))
      throw Error('Le travail ou la destination a changé. Vérifiez votre message.')
    const expectedChoice=s.f.choice
    if(needsPreview(s.f)){
      const q={key,thread:f.id,target:f.target,expectedChoice,generation:ed.generation,version:ed.version}
      const direct=directModel()
      const preview=await api.previewProtected(q)
      if(s.f?.id!==ed.id||ed!==editor||field.value!==text)throw Error('Le brouillon a changé. Relisez le texte.')
      const model=direct&&direct===directModel()?direct:await approveProtected(preview)
      if(!model)return
      if(s.f?.id!==ed.id||ed!==editor||field.value!==text)throw Error('Le brouillon a changé. Rien n’a été envoyé.')
      const sent=api.sendProtected({...q,model,ticket:preview.ticket})
      pending.dispatched=true
      pending.release()
      await sent
      if(here())await go('reload',{resetDraft:true})
      return
    }
    const post=scope=>api.send({key,thread:f.id,target:f.target,expectedChoice,generation:ed.generation,version:ed.version,text,scope,
      editorMs:performance.now()-clicked,reviewRoute:true,pieceChoice,...(inlineDraft?{inlineDraft:true}:{}),...(immediate?{immediate}:{}),...(supplement&&!scope?{supplement}:{}),...(ed.files.length?{reviewPieces:true}:{})})
    // Montrer le message tout de suite. Il revient dans la saisie si l'envoi échoue.
    await go('showSending',{key,thread:f.id,text,files:ed.files.slice(),refs:ed.refs.slice()})
    field.value=''
    ed.rich?.refreshTokens()
    size()
    const giveBack=async(issue)=>{
      if(issue){
        returned.set(f.id,{target:f.target,generation:ed.generation,version:ed.version,text,issue})
        // Si le compositeur a disparu, conserver la frappe non sauvegardée
        // sur ce poste, sans créer de demande ni remplacer une édition concurrente.
        if(!here()&&inlineDraft&&ed.saved!==ed.count&&outboxReady()&&!outboxDraft(f.id)){
          try{keepOutboxDraft({...f,version:ed.version,generation:ed.generation},text)}catch{/* copie en mémoire */}
        }
      }
      ed.sendingInline=false
      if(here()&&editor){
        if(issue)restoreSubmission(editor,s.f)
        else if(field.isConnected&&!field.value){
          field.value=text
          ed.rich?.refreshTokens()
          size()
          if(inlineDraft&&ed.saved!==ed.count)changed()
        }
      }
      await go('hideSending',{thread:f.id,key})
    }
    try{
      const scope=await contactScope(agent(f.target),f.project)
      if(scope===null)return giveBack()
      if(s.f?.id!==ed.id||s.f.target!==f.target)throw Error('Le destinataire a changé. Vérifiez le brouillon.')
      let result
      try{
        const sent=post(scope)
        pending.dispatched=true
        pending.release()
        result=await sent
      }
      catch(error){
        if(!here()||ed!==editor||scope||!/autre projet/.test(error.message))throw error
        nearby.clear()
        const chosen=await contactScope(agent(f.target),f.project,true)
        if(!here()||ed!==editor)throw error
        if(!chosen)return giveBack()
        result=await post(chosen)
      }
      if(result?.pieceChoice)return await giveBack({choice:result.pieceChoice,version:ed.version,expectedChoice})
      if(!here()){
        await go('hideSending',{thread:f.id,key})
        return
      }
      if(result?.problem)toast(result.problem,true)
      else if(result?.requested)toast('Arrêt demandé. Envoi dès l’arrêt effectif.')
      else if(result?.paused)toast('Cette précision reste en pause. Vérifiez le message en attente.',true)
      else if(result?.sent===false)toast('Remise à vérifier. Aucun renvoi automatique.',true)
      else if(result?.queueWarning)toast('Seuil de la file dépassé. Message enregistré en attente.')
    }catch(error){
      return await giveBack({error})
    }
    if(here())await go('reload',{resetDraft:true})
  }finally{
    const wasInline=ed.sendingInline
    ed.sendingInline=false
    if(wasInline&&ed===editor&&s.f?.id===ed.id&&ed.saved!==ed.count&&$('#msg')?.value)changed()
    pendingSends.delete(f.id)
    pending.release()
    pending.finish()
    if(here()){
      updateButtons()
      if(ed===editor)$('#msg')?.focus()
    }
  }
}
async function delegate(){
  if(!s.f||s.f.archived)throw Error('Ouvrez une conversation pour déléguer.')
  if(!enabled('bridget'))return go('settings','project')
  const f=s.f,p=s.p
  const link=f.kairn?.share&&enabled('kairn',p)?f.kairn:null
  let opts={}
  const d=dialog('Déléguer une mission','<form class="stack">'+area('task','Travail à confier au sous-agent','','required placeholder="Décrivez le résultat attendu et les vérifications à faire."')+
    check('share','Joindre un extrait de cette conversation',false,'Prévisualiser et modifier les derniers échanges avant l’envoi. Aucune pièce du brouillon ne sera jointe.')+
    '<div id="excerpt" hidden>'+area('context','Extrait transmis')+'</div>'+
    (link?check('taskLink','Joindre la référence Kairn · '+link.title,true,
      'Partager la référence '+link.project+' / '+link.item+' choisie dans ce fil. Décocher pour cette mission uniquement. Les pièces ne sont pas jointes.'):'')+
    '<div class="stack" id="delegationDefaults"></div>'+
    note('Votre brouillon et ses pièces restent ici.')+
    '<div class="line end formEnd">'+button('dismissDialog','','Annuler','Fermer sans confier de travail.','outlined')+submit('Déléguer')+'</div></form>','wide')
  const form=$('form',d)
  const update=()=>go('defaultsEditor',{host:$('#delegationDefaults'),project:p,options:opts,base:defaults(null,p),
    onChange:next=>{opts=next;update().catch(fail)}})
  form.elements.share.onchange=async e=>{
    $('#excerpt',form).hidden=!e.target.checked
    if(e.target.checked&&!form.elements.context.value)form.elements.context.value=await api.context({id:f.id})
  }
  form.elements.task.focus()
  await update()
  const key=crypto.randomUUID()
  actForm(form,async v=>{
    await save()
    if(f.id!==s.f?.id)throw Error('La conversation a changé.')
    checkDraft(v.task)
    if(v.share)checkHandoff(v.context)
    const reference=link&&v.taskLink?{project_id:link.project,item_id:link.item}:null
    await api.send({key,thread:f.id,target:f.target,generation:editor.generation,version:editor.version,text:v.task,options:opts,delegate:true,reference,context:v.share?v.context:''})
    closeDialog()
    await go('reload',{end:true})
  })
}

async function setFollow(mode){
  const f=s.f
  if(!f||s.offline)return
  dismiss()
  await changeFollow(f.id,mode)
  if(mode!=='stop')stopVoice()
  toast(mode==='stop'?'Écoute arrêtée sur cet appareil.':
    mode==='also'?'Cette conversation sera aussi lue sur cet appareil.':'Écoute transférée sur cet appareil.')
}
function toggleAutoSpeak(){
  return setFollow(follows(s.f?.id)?'stop':defaultFollowMode(s.prefs?.voiceFollowDefault))
}
function openVoiceRouteMenu(_id,el){
  if(!el||!s.f)return
  if($('#popup')?.trigger===el){dismiss();return}
  const action=(mode,sign,label,tip)=>button('setFollow',sign,label,tip,'fill',mode)
  const menu=popup(el,
    action('transfer','ArrowRightLeft','Transférer l’écoute ici','Lire les nouvelles réponses sur cet appareil et arrêter l’écoute sur les autres.')+
    action('also','Volume2','Écouter aussi sur cet appareil','Lire les nouvelles réponses ici et sur les appareils qui suivent déjà cette conversation.')+
    (follows(s.f.id)?action('stop','VolumeX','Arrêter l’écoute ici','Garder les autres appareils comme ils sont.'):'')+
    (followBlocked()?button('resumeFollow','Play','Reprendre l’écoute','Autoriser le navigateur à lire le rapport en attente.','fill'):''),
    'voiceMenu')
  el.setAttribute('aria-expanded','true')
  menu.reposition=()=>placeAbove(menu,el)
  placeAbove(menu,el)
}
function placeAbove(menu,anchor){
  const r=anchor.getBoundingClientRect()
  const h=menu.offsetHeight
  const top=r.top-h-6>=8?r.top-h-6:clamp(r.bottom+6,8,Math.max(8,innerHeight-h-8))
  menu.style.left=clamp(r.left,8,Math.max(8,innerWidth-menu.offsetWidth-8))+'px'
  menu.style.top=top+'px'
}
async function openVoiceMenu(_id,el){
  const owner=agent(s.f?.agent)
  if(!owner||!el)return
  if($('#popup')?.trigger===el){dismiss();return}
  const menu=popup(el,'<div class="voiceMenuHead">Voix de « '+esc(owner.name)+' »</div>'+waiting('Lecture des voix disponibles'),'voiceMenu')
  menu.reposition=()=>placeAbove(menu,el)
  placeAbove(menu,el)
  try{
    const raw=await api.voices()
    if(!menu.isConnected)return
    const list=Array.isArray(raw)?raw.map(v=>typeof v==='string'?{id:v,label:v}:v):
      Array.isArray(raw?.voices)?raw.voices:[]
    cachedVoices=list
    const currentVoice=owner.voice||''
    const globalLabel=shortVoiceName(s.p?.settings?.voice||s.prefs?.voice)||(raw?.engine==='kyutai'?'Estelle':'système')
    const item=(id,label,selected)=>'<button type="button" class="bt fill voiceOpt'+(selected?' isSelected':'')+'" data-voice-pick="'+esc(id)+'">'+
      '<span class="voiceCheck">'+(selected?icon('Check',14):'')+'</span><span class="voiceOptLbl">'+esc(label)+'</span></button>'
    const rows=[item('','Par défaut ('+globalLabel+')',!currentVoice)]
    if(currentVoice&&!list.some(v=>v.id===currentVoice))rows.push(item(currentVoice,shortVoiceName(currentVoice)+' · indisponible',true))
    for(const v of list)rows.push(item(v.id,v.label||v.id,v.id===currentVoice))
    menu.innerHTML='<div class="voiceMenuHead">Voix de « '+esc(owner.name)+' »</div>'+
      '<div class="voiceMenuList">'+rows.join('')+'</div>'+
      '<div class="voiceMenuFoot">'+button('settings','SlidersHorizontal','Réglages de lecture vocale…','Régler la jauge du résumé, le modèle et la vitesse de lecture.','fill','responses')+'</div>'
    placeAbove(menu,el)
    for(const btn of menu.querySelectorAll('[data-voice-pick]')){
      btn.onclick=async()=>{
        const chosen=btn.dataset.voicePick||''
        dismiss()
        try{
          const saved=await api.agentVoice({id:owner.id,voice:chosen})
          owner.voice=saved?.voice??chosen
          stopVoice()
          controls()
          toast(chosen?'Voix de '+owner.name+' : '+(shortVoiceName(chosen)||chosen)+'.':'Voix par défaut rétablie pour '+owner.name+'.')
        }catch(e){fail(e)}
      }
    }
  }catch(error){
    if(menu.isConnected){
      menu.innerHTML='<div class="voiceMenuHead">Voix de « '+esc(owner.name)+' »</div>'+errorHtml(error)
      placeAbove(menu,el)
    }
  }
}

function mobileComposerTools(_id,el){
  if(!s.f||s.f.archived||locked()||s.sending)return
  const model=target().kind==='contact'?fixedRoute(target()):
    button('mobilePicker','Cpu','Choisir le modèle','Régler le modèle de cette conversation.','fill')
  const voice=button('mobileVoice','AudioLines','Choisir la voix','Régler la voix de lecture pour cette conversation.','fill')
  const mission=enabled('bridget')&&!s.p?.settings?.terminalSpace?button('delegate','Workflow','Déléguer une mission','Confier un travail distinct à un sous-agent.','fill'):''
  popup(el,model+voice+mission)
}
export function startComposer(){
  if(!browser&&window.desktop.dictateNative)registerDictation(async({signal})=>{
    const cancel=()=>window.desktop.cancelDictation().catch(()=>{})
    signal.addEventListener('abort',cancel,{once:true})
    try{return await window.desktop.dictateNative()}finally{signal.removeEventListener('abort',cancel)}
  })
  document.addEventListener('typography',size)
  document.addEventListener('dictation-change',()=>{editor?.speech?.stop();dictationControl()})
  register({terminalPicker,promoteMessage,dictate,childRequest,stopTurn})
  window.addEventListener('resize',size)
  register({
    save,sendNow,send:()=>send(),sendWithPieces:()=>{
      const issue=editor?.issue
      if(!issue?.choice||issue.version!==editor.version||issue.expectedChoice!==s.f?.choice)
        throw Error('La conversation a changé. Vérifiez le brouillon avant d’envoyer.')
      return send(issue.choice)
    },delegate,composerControls:controls,resolveDraft,toggleAutoSpeak,voiceRouteMenu:openVoiceRouteMenu,setFollow,resumeFollow,voiceMenu:openVoiceMenu,mobileComposerTools,
    mobilePicker:()=>go('picker','',$('#mobileComposerTools')),
    mobileVoice:()=>openVoiceMenu('',$('#mobileComposerTools')),
    async attach(){
      if(!editor)throw Error('Ouvrez une conversation pour joindre une pièce.')
      const selection={id:s.p.id,existing:editor.files.length}
      await attachBatch(editor,progress=>remote()?api.openFiles(selection,progress):api.openFiles(selection))
    },
    attachPiece:load=>attachBatch(editor,load),
    addFiles,
    async addRef({message,quote=''}){
      const ed=editor,m=s.f?.messages.find(v=>v.id===message)
      if(!ed||!m||s.sending)throw Error('Ouvrez une conversation pour répondre à un message.')
      if(ed.refs.some(r=>r.message===message&&(r.quote||'')===quote)){$('#msg').focus();return}
      if(ed.refs.length>=referenceLimit)throw Error(`Votre message contient déjà ${referenceLimit} références.`)
      const name=m.role==='user'?'Vous':agent(m.meta?.target)?.name||agent(s.f.agent)?.name||'Agent'
      ed.refs.push({message,quote,role:m.role,name,time:m.time,...referencePreview(quote||m.body)})
      changed()
      controls()
      $('#msg').focus()
      await save()
    },
    dropRef(index){editor.refs.splice(Number(index),1);changed();controls();$('#msg').focus();return save()},
    refreshHeld:()=>resizeComposer(()=>paintHeld(true)),
    detach(id){editor.files=editor.files.filter(f=>f.id!==id);changed();controls();return save()},
    async insert(text){
      const f=$('#msg')
      if(!f||s.sending)throw Error('Ouvrez une conversation pour ajouter du texte au brouillon.')
      const content=(f.value&&!f.value.endsWith('\n')?'\n':'')+String(text)
      checkDraft(f.value+content)
      f.value+=content
      changed()
      f.focus()
      await save()
      toast('Ajouté au brouillon.')
    }
  })
}
