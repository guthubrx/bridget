import {limitControls} from './limit-controls.mjs'
import {checkConnection,versionsFor} from './checks.mjs'
import {frameSummary} from './timings.mjs'
import {families,preferred,rememberLink} from './link-choice.mjs'
import {storage} from './ui.mjs'
import { fontSettings } from './typography.mjs'
import { projectsPane } from './project-marks.mjs'
import { $,all,state as s,api,esc,theme,enabled,icon,button,go,register,toast,webVisibility,dismiss,hideHint,
  input,area,actForm,select,check,submit,options,note,waiting,errorHtml,fail,stamp,unique,askDialog } from './ui.mjs'
import {bindings,defaults as defaultKeys,shortcuts} from './shortcuts.mjs'
import { reserveInfo } from './limits.mjs'
import { allowance,connections,engineName,launchNote,provider } from './picker.mjs'
import { accountName,displayMachine,subscriptionSummary } from './subscriptions.mjs'
import { stopVoice } from './conversation.mjs'
import { browser,current,stations } from './client.mjs'
import { fit } from './layout.mjs'
import { pronunciationList } from './pronunciation.mjs'
import { renderSilenioSettings, silenioDetected } from './silenio-ui.mjs'

const names={bridget:'Bridget',kairn:'Kairn',iris:'Iris'}
const captions={bridget:'Agents, messages, abonnements et missions. La connexion présente le bureau sous sa propre identité.',
  kairn:'Tâches, décisions, connaissances et livrables. Chaque partage de référence se règle dans le fil.',
  iris:'État du dossier de travail et de sa livraison. La consultation ne publie rien.'}
const categories=[{cle:'permission',libelle:'Décisions',description:'Un agent a besoin de votre accord.'},
  {cle:'incident',libelle:'Incidents',description:'Une opération a échoué ou s’est interrompue.'},
  {cle:'resultat',libelle:'Réponses',description:'Un résultat est disponible dans une conversation.'}]
const footer=label=>'<div class="line end formEnd">'+submit(label)+'</div>'
const head=(name,body)=>'<div class="prefBlock"><h3>'+esc(name)+'</h3>'+note(body)+'</div>'
const section=(id,titre,groupe,icone,ordre,motsCles,render,visible)=>({id,titre,groupe,icone,ordre,motsCles,visible,
  monter(host,ctx){
    const stack=document.createElement('div')
    stack.className='preferences stack'
    host.append(stack)
    Promise.resolve().then(()=>render(stack,ctx)).catch(e=>{if(stack.isConnected)stack.innerHTML=errorHtml(e)})
  }})
let pending=Promise.resolve()
function write(patch){
  const next=pending.then(async()=>{
    s.prefs=await api.settings({prefs:{...s.prefs,...patch}})
    await go('refresh')
  })
  pending=next.catch(()=>{})
  return next
}
function switcher(host,label,help,checked,onChange){
  const block=document.createElement('label')
  block.className='switchRow'
  block.innerHTML='<span>'+esc(label)+'<small>'+esc(help)+'</small></span><input type="checkbox" role="switch" aria-label="'+esc(label)+'" '+(checked?'checked':'')+'>'
  const field=$('input',block)
  field.onchange=async()=>{
    field.disabled=true
    try{await onChange(field.checked)}catch(e){field.checked=!field.checked;fail(e)}
    finally{field.disabled=false}
  }
  host.append(block)
}
function clearOffline(){
  s.online.clear()
  const linked={directory:'bridget',subagent:'bridget',kairn:'kairn',iris:'iris'}
  s.tabs=s.tabs.filter(t=>!linked[t.type]||enabled(linked[t.type]))
  if(s.panel&&!s.tabs.includes(s.panel))go('closePanel').catch(fail)
  if(enabled('bridget'))checkConnection(s,api,s.p.id,e=>toast(e.message,true))
}
function keyboardSettings(host){
  const actions=[['send','Envoyer','Complète la consigne en cours si possible. Sinon, le message attend son tour.'],
    ['sendNow','Envoyer maintenant','Interrompt le travail en cours et envoie le message en premier, sans confirmation. Si la saisie est vide, ce raccourci agit uniquement si un seul message attend.']]
  host.innerHTML=head('Saisie des messages','Maj + Entrée insère toujours une nouvelle ligne.')+
    actions.map(([id,label,help])=>'<label class="prefBlock"><span class="line wrap"><strong>'+label+
      '</strong><select aria-label="'+label+'" name="'+id+'"></select></span>'+note(help)+'</label>').join('')+
    '<div class="line"><button type="button" class="bt outlined">Rétablir les raccourcis par défaut</button></div>'
  const reset=host.querySelector('button')
  const controls=[...host.querySelectorAll('select')]
  function paint(){
    const keys=shortcuts(s.prefs.shortcuts)
    for(const select of controls){
      const other=keys[select.name==='send'?'sendNow':'send']
      select.innerHTML=options(bindings.filter(([key])=>key==='off'||key!==other),keys[select.name])
      select.disabled=false
    }
    reset.disabled=actions.every(([id])=>keys[id]===defaultKeys[id])
  }
  async function change(keys){
    for(const select of controls)select.disabled=true
    reset.disabled=true
    try{await write({shortcuts:keys})}catch(error){fail(error)}finally{paint()}
  }
  for(const select of controls)select.onchange=()=>change({...shortcuts(s.prefs.shortcuts),[select.name]:select.value})
  reset.onclick=()=>change(defaultKeys)
  paint()
}
function general(host){
  switcher(host,'Confirmer l’arrêt d’une réponse','Demander confirmation quand vous cliquez sur le bouton Arrêter dans la zone de saisie.',s.prefs.confirmStop===true,v=>write({confirmStop:v}))
  switcher(host,'Relais en cas de quota épuisé','Autoriser un autre compte disponible, en priorité chez le même fournisseur, puis un fournisseur compatible. Les choix imposés restent prioritaires.',s.prefs.quotaRelay===true,v=>write({quotaRelay:v}))
  host.insertAdjacentHTML('beforeend','<label class="prefBlock"><span class="line wrap"><strong>Rappel des demandes entre agents</strong><select name="contactDelay">'+
    options([['0','Désactivé'],...[10,20,30,40,50].map(n=>[String(n),'Après '+n+' min'])],String(s.prefs.contactDelay||0))+
    '</select></span>'+note('Une seule invitation à répondre pour la demande en tête de file. Si une autorisation est attendue ou si la remise est incertaine, le rappel reste suspendu. Les moteurs sans interruption sûre attendent la fin du tour.')+'</label>')
  const delay=$('select[name=contactDelay]',host)
  delay.onchange=async()=>{
    delay.disabled=true
    try{await write({contactDelay:Number(delay.value)})}catch(e){delay.value=String(s.prefs.contactDelay||0);fail(e)}
    finally{delay.disabled=false}
  }
  switcher(host,'Aide au survol','Afficher la source et l’effet des commandes lorsque la souris s’arrête dessus.',s.prefs.hints!==false,v=>write({hints:v}))
  host.insertAdjacentHTML('beforeend',head('Ouvrir dans le navigateur système','Sur cet appareil, les catégories désactivées restent dans le volet de droite. Maj et clic droit permettent de modifier ce choix depuis un lien.'))
  for(const [type,label] of Object.entries(families))switcher(host,label,'',preferred(storage,type,s.prefs.externalLinks)==='system',v=>rememberLink(storage,type,v?'system':'pane'))
  host.insertAdjacentHTML('beforeend',head('Liaisons par défaut','Les projets qui ont leur propre réglage le conservent. Le modèle local reste disponible indépendamment des liaisons.'))
  for(const [key,name] of Object.entries(names))switcher(host,name,captions[key],!!s.prefs[key],async v=>{
    await write({[key]:v})
    clearOffline()
  })
  host.append(window.GrammaireKit.creerBoutonAction(document,{libelle:'Rétablir les dimensions des volets',famille:'modifier',portee:'page',onAction:()=>go('resetLayout').then(()=>toast('Dimensions initiales rétablies.')).catch(fail)}))
}
async function project(host,ctx,p){
  if(!p)return
  const forms=Object.entries(names).map(([key,label])=>'<div class="linkSetting"><div><strong>'+esc(label)+'</strong><small>'+esc(captions[key])+'</small></div>'+
    '<select aria-label="'+esc(label)+' pour ce projet" name="'+key+'">'+options([
      ['','Par défaut · '+(s.prefs[key]?'actif':'inactif')],['on','Activer'],['off','Désactiver']],p.settings[key]==null?'':p.settings[key]?'on':'off')+'</select></div>').join('')
  const bps=s.businessProjects||[]
  const bpSelect=bps.length?select('businessProject','Projet métier (regroupement de répertoires)',
    bps.map(b=>[b.id,b.name+(b.kairn_project?' · Kairn: '+b.kairn_project:'')]),p.business_project||''):''
  host.innerHTML='<form class="stack">'+input('name','Nom du répertoire',p.name,'required maxlength="180"')+note(p.root)+bpSelect+
    '<div class="linkRows">'+forms+'</div><div class="stack" id="kairnPrefs">'+
    input('kairnProject','Projet Kairn',p.settings.kairnProject,'placeholder="Détecté dans le dossier ou hérité du projet métier" maxlength="160"')+
    input('kairnUrl','Adresse web de Kairn',p.settings.kairnUrl,'type="url" placeholder="Facultatif, sans identifiant ni mot de passe"')+
    '</div>'+select('readOnly','Droits des agents',[['','Comme les réglages généraux'],['on','Lecture seule']],p.settings.readOnly?'on':'','data-tip="Pour les agents lancés depuis Bridget Desktop. Les agents de T3 gardent leurs propres droits."')+
    '<div>'+select('projectVoice','Voix par défaut du projet',[['','Voix du Bureau'],...(p.settings.voice?[[p.settings.voice,humanVoiceFallback(p.settings.voice)]]:[])],p.settings.voice)+
    '<div class="sources" aria-busy="true"></div></div>'+
    check('spokenBriefDisabled','Désactiver le résumé vocal pour ce projet',Boolean(p.settings.spokenBriefDisabled),'Les réponses de ce projet seront toujours lues en texte complet, sans envoi au fournisseur du modèle de résumé.')+
    footer('Enregistrer le projet')+'</form>'+
    button('manageBusinessProjects','Layers','Gérer les projets métier','Regrouper plusieurs répertoires sous un même projet métier et partager Kairn.','outlined')+
    (api.archiveList?button('archiveList','History','Récupérer des conversations','Lire une archive locale et choisir les agents à reprendre. Aucune commande ne sera envoyée.','outlined',p.id):'')
  const form=$('form',host)
  refreshVoices(form.elements.projectVoice)
  const more=()=>{$('#kairnPrefs',host).hidden=!(form.elements.kairn.value==='on'||!form.elements.kairn.value&&s.prefs.kairn)}
  form.elements.kairn.onchange=more
  more()
  actForm(form,async v=>{
    const settings={...p.settings,voice:v.projectVoice||"",kairnProject:v.kairnProject,kairnUrl:v.kairnUrl,readOnly:!!v.readOnly,spokenBriefDisabled:!!v.spokenBriefDisabled}
    for(const k of Object.keys(names)){
      if(v[k])settings[k]=v[k]==='on'
      else delete settings[k]
    }
    await api.editProject({id:p.id,name:v.name,settings})
    if(v.businessProject&&v.businessProject!==p.business_project){
      await api.assignBusinessProject({project:p.id,businessProject:v.businessProject})
    }
    await go('refresh')
    ctx.rafraichirNavigation()
    clearOffline()
    toast('Projet enregistré.')
  })
}

function choiceField(name,label,automatic,current,loading){
  const preserved=current?[[current,current]]:[]
  return select(name,label,[['',automatic],...preserved],current)+'<div class="sources" aria-live="polite" aria-busy="true">'+waiting(loading)+'</div>'
}

async function refreshChoices(control,read,empty){
  const info=$('.sources',control.closest('label').parentElement)
  try{
    const rows=await read()
    if(!control.isConnected)return
    const value=control.value
    const choices=unique([value,...rows]).map(m=>[m,m+(rows.includes(m)?'':' · indisponible')])
    control.innerHTML=options([['',control.options[0].text],...choices],value)
    info.innerHTML=rows.length?'':note(empty)
  }catch(error){
    if(control.isConnected)info.innerHTML=errorHtml(error)
  }finally{info.setAttribute('aria-busy','false')}
}

const voiceLabelCache=new Map()
const briefModelLabelCache=new Map()

function humanVoiceFallback(id){
  if(!id)return 'Par défaut'
  if(voiceLabelCache.has(id))return voiceLabelCache.get(id)
  const clean=String(id).replace(/^kyutai:(?:custom:)?/,'').trim()
  return clean?clean.charAt(0).toUpperCase()+clean.slice(1):'Voix enregistrée'
}

function humanBriefModelFallback(id){
  if(!id||id==='auto')return 'Automatique'
  if(briefModelLabelCache.has(id))return briefModelLabelCache.get(id)
  if(id.startsWith('ollama:'))return id.slice('ollama:'.length)+' · Ollama local'
  return 'Modèle sélectionné…'
}

async function refreshVoices(control){
  const info=$('.sources',control.closest('label').parentElement)
  try{
    const raw=await api.voices()
    if(!control.isConnected)return
    const list=Array.isArray(raw)?raw.map(v=>typeof v==='string'?{id:v,label:v}:v):
      Array.isArray(raw?.voices)?raw.voices:[]
    const value=control.value
    const defaultLabel=control.name==='projectVoice'?'Voix du Bureau':raw?.engine==='kyutai'?'Par défaut · Estelle (Kyutai, FR)':'Par défaut'
    const map=new Map(list.map(v=>[v.id,v.label||v.id]))
    for(const [k,v] of map)voiceLabelCache.set(k,v)
    const rows=[['',defaultLabel]]
    if(value&&!map.has(value))rows.push([value,humanVoiceFallback(value)+' · indisponible'])
    for(const v of list)rows.push([v.id,v.label||v.id])
    control.innerHTML=options(rows,value)
    if(!list.length){
      info.innerHTML=note('Aucune voix locale disponible sur ce poste.')
    }else if(raw?.pendingCustomVoices?.length){
      info.innerHTML=note('Voix personnelles prêtes ('+raw.pendingCustomVoices.join(', ')+') : acceptez les conditions sur huggingface.co/kyutai/pocket-tts puis rouvrez cet écran pour les activer.')
    }else if(raw?.engine==='kyutai'){
      info.innerHTML=note('Moteur actif : Kyutai Pocket TTS.')
    }else{
      info.innerHTML=note('Moteur actif : voix système macOS.')
    }
  }catch(error){
    if(control.isConnected)info.innerHTML=errorHtml(error)
  }finally{info.setAttribute('aria-busy','false')}
}

const BRIEF_STOPS=[
  {id:'essentiel',label:'Essentiel',detail:'≤ 30 mots'},
  {id:'court',label:'Court',detail:'~80 mots'},
  {id:'detaille',label:'Détaillé',detail:'~180 mots'},
  {id:'complet',label:'Texte complet',detail:'Intégral'}
]

async function refreshBriefModels(control,{all:showAll=false,allToggle=null,onReady}={}){
  const info=$('.sources',control.closest('.briefModelWrap'))
  info.setAttribute('aria-busy','true')
  try{
    const data=await api.briefModels({all:showAll})
    if(!control.isConnected)return
    const list=Array.isArray(data?.options)?data.options:[]
    const value=control.value||'auto'
    if(!showAll&&value&&value!=='auto'&&!value.startsWith('ollama:')&&data?.engineReady&&!list.some(i=>i?.id===value)){
      if(allToggle)allToggle.checked=true
      return refreshBriefModels(control,{all:true,allToggle,onReady})
    }
    const rows=[]
    const seen=new Set()
    for(const item of list){
      if(!item?.id||seen.has(item.id))continue
      seen.add(item.id)
      const label=item.displayLabel||item.label||item.id
      briefModelLabelCache.set(item.id,label)
      rows.push([item.id,label,item.available===false&&item.id!==value])
    }
    if(!seen.has('auto'))rows.unshift(['auto','Automatique',false])
    if(value&&!seen.has(value))rows.push([value,humanBriefModelFallback(value)+' · indisponible',false])
    control.innerHTML=options(rows,value)
    info.innerHTML=data?.reason?note(data.reason):''
    onReady?.()
  }catch(error){
    if(control.isConnected)info.innerHTML=errorHtml(error)
  }finally{info.setAttribute('aria-busy','false')}
}

function generation(host){
  const prefs=s.prefs
  const activeProject=s.p
  const currentLevel=['essentiel','court','detaille','complet'].includes(prefs.briefLevel)?prefs.briefLevel:'court'
  const currentModel=prefs.briefModel||'auto'
  const gauge='<fieldset class="briefField"><legend>Niveau du résumé lu</legend><div class="briefGauge" role="radiogroup" aria-label="Niveau du résumé lu">'+
    BRIEF_STOPS.map(stop=>'<label class="briefStop"><input type="radio" name="briefLevel" value="'+stop.id+'" '+(currentLevel===stop.id?'checked':'')+'><span><strong>'+stop.label+'</strong><small>'+stop.detail+'</small></span></label>').join('')+
    '</div></fieldset>'
  const modelField='<div class="briefModelWrap">'+select('briefModel','Modèle du résumé',[['auto','Automatique'],...(currentModel&&currentModel!=='auto'?[[currentModel,humanBriefModelFallback(currentModel)]]:[])],currentModel)+
    check('showAllBriefModels','Afficher tous les modèles (choix avancé)',false,'Par défaut, seuls les cinq modèles rapides sont proposés.')+
    '<div class="sources" aria-live="polite" aria-busy="true">'+waiting('Lecture des modèles de résumé')+'</div>'+
    '<p class="note briefPrivacy"></p></div>'
  const projectToggle=activeProject?check('projectBriefDisabled','Désactiver le résumé vocal pour le projet « '+activeProject.name+' »',
    Boolean(activeProject.settings?.spokenBriefDisabled),'Les réponses du projet « '+activeProject.name+' » seront toujours lues en texte complet.'):''
  const ollamaBlock=
    head('Rédaction locale facultative (Ollama)','Pour le bouton Résumer et les titres automatiques sur ce Mac.')+
    '<div class="models">'+choiceField('writer','Modèle de rédaction','Utiliser celui du fil local',prefs.writer,'Lecture des modèles locaux')+'</div>'+
    check('autoTitle','Proposer automatiquement un titre au premier résultat',prefs.autoTitle,'Un titre saisi à la main ne sera pas remplacé.')+
    check('autoSummary','Préparer une réponse courte à chaque résultat',prefs.autoSummary,'La génération utilise le Mac. Aucun son n’est joué automatiquement.')+
    check('brief','Afficher la version courte en premier',prefs.brief,'La réponse complète reste dépliable dans le fil.')+
    '<details class="instructions"><summary>Consignes de rédaction</summary><div class="stack">'+
      area('summaryInstructions','Pour la réponse orale',prefs.summaryInstructions,'maxlength="800" placeholder="Phrases courtes, tutoiement, préserver les réserves…"')+
      area('titleInstructions','Pour les titres',prefs.titleInstructions,'maxlength="800" placeholder="Six mots au maximum…"')+'</div></details>'
  const voiceInitial=prefs.voice?[[prefs.voice,humanVoiceFallback(prefs.voice)]]:[]
  const voiceField=select('voice','Voix',[['','Par défaut'],...voiceInitial],prefs.voice)+
    '<div class="sources" aria-live="polite" aria-busy="true">'+waiting('Lecture des voix disponibles')+'</div>'
  host.innerHTML='<form class="stack">'+
    '<div class="bar"><h3>Lecture vocale</h3>'+icon('Volume2')+'</div>'+
    gauge+
    modelField+
    projectToggle+
    select('voiceFollowDefault','Action du haut-parleur',[['transfer','Transférer l’écoute ici'],['also','Écouter aussi sur cet appareil']],prefs.voiceFollowDefault||'transfer')+
    '<div class="voices">'+voiceField+'</div>'+
    '<label class="speed">Vitesse de lecture <input type="range" min="125" max="260" step="5" name="speed" value="'+esc(prefs.speed||175)+'"><output></output></label>'+
    ollamaBlock+
    footer('Appliquer au bureau')+'</form><section class="stack pronunciations"></section>'
  pronunciationList($('.pronunciations',host),()=>form.elements.voice.value)
  const form=$('form',host)
  const updateBriefState=()=>{
    const level=form.elements.briefLevel.value||'court'
    const disabled=Boolean(form.elements.projectBriefDisabled?.checked)
    const model=form.elements.briefModel.value||'auto'
    const privacy=$('.briefPrivacy',form)
    const modelWrap=$('.briefModelWrap',form)
    const active=level!=='complet'&&!disabled
    modelWrap.classList.toggle('isMuted',!active)
    if(!active){
      privacy.textContent=disabled?'Le résumé vocal est désactivé pour ce projet : lecture en texte complet, aucun envoi à un modèle.':
        'Lecture en texte complet : aucun envoi de texte à un modèle de résumé.'
    }else if(model.startsWith('ollama:')){
      privacy.textContent='Le résumé vocal est préparé en local sur ce poste avec Ollama.'
    }else{
      privacy.textContent='Pour préparer le résumé vocal, le texte de la réponse est envoyé au fournisseur du modèle choisi.'
    }
  }
  for(const r of all('input[name=briefLevel]',form))r.onchange=updateBriefState
  form.elements.briefModel.onchange=updateBriefState
  if(form.elements.projectBriefDisabled)form.elements.projectBriefDisabled.onchange=updateBriefState
  updateBriefState()
  const speed=()=>{
    const rate=Math.round((Number(form.elements.speed.value)||175)/175*100)/100
    $('output',form).textContent=rate.toFixed(2).replace('.',',')+'×'+(Math.abs(rate-1)<0.02?' · normal':'')
  }
  form.elements.speed.oninput=speed
  speed()
  refreshVoices(form.elements.voice)
  const allToggle=form.elements.showAllBriefModels
  allToggle.onchange=()=>refreshBriefModels(form.elements.briefModel,{all:allToggle.checked,allToggle,onReady:updateBriefState})
  refreshBriefModels(form.elements.briefModel,{all:false,allToggle,onReady:updateBriefState})
  refreshChoices(form.elements.writer,()=>api.models(),'Aucun modèle conversationnel dans Ollama.')
  actForm(form,async v=>{
    const briefLevel=v.briefLevel||'court'
    const briefModel=v.briefModel||'auto'
    const proj=s.p
    const projectBriefDisabled=proj?Boolean(v.projectBriefDisabled):undefined
    if(proj&&Boolean(proj.settings?.spokenBriefDisabled)!==Boolean(projectBriefDisabled)){
      await api.editProject({id:proj.id,name:proj.name,settings:{...proj.settings,spokenBriefDisabled:Boolean(projectBriefDisabled)}})
    }
    await write({...v,briefLevel,briefModel,autoTitle:!!v.autoTitle,autoSummary:!!v.autoSummary,brief:!!v.brief,speed:Number(v.speed)})
    toast('Réglages de rédaction et de lecture enregistrés.')
  })
}

function notices(){
  const source=window.NotificationsKit.creerSectionNotifications({
    categories:()=>categories,
    lirePreferences:()=>({relaisEmailGlobalActif:false,parCategorie:s.prefs.channels||{}}),
    enregistrerPreferences:v=>write({channels:v.parCategorie}),
    listerRecentes:()=>s.alerts.slice(0,12).map(a=>({titre:a.body,message:stamp(a.time),creeLe:new Date(a.time).toISOString(),nonLue:!a.seen})),
    marquerToutesLues:async()=>{await api.alertsRead();await go('refresh')}
  },{estAdmin:false,groupe:'Bureau',ordre:4,surNotification:toast})
  return {...source,description:'Les décisions restent visibles dans les fils, y compris si leur notification est coupée.',
    monter(host,ctx){
      const switches=document.createElement('div'),target=document.createElement('div')
      host.append(switches,target)
      switcher(switches,'Bannières macOS','Quand le bureau est en arrière-plan, afficher une alerte sans le contenu du message.',s.prefs.desktopNotifications,v=>write({desktopNotifications:v}))
      const mounted=source.monter(target,ctx)
      const supported=()=>all('option[value=email_immediat], option[value=resume_quotidien]',target).forEach(n=>n.remove())
      const observer=new MutationObserver(supported)
      observer.observe(target,{subtree:true,childList:true})
      supported()
      return {detruire(){observer.disconnect();mounted.detruire()}}
    }}
}

function humanBytes(bytes){
  const n=Number(bytes)||0
  if(n>=1024**3)return (n/1024**3).toFixed(2).replace('.',',')+' Gio'
  if(n>=1024**2)return (n/1024**2).toFixed(1).replace('.',',')+' Mio'
  if(n>=1024)return Math.round(n/1024)+' Kio'
  return n+' octets'
}
function humanMs(ms){
  if(ms==null||!Number.isFinite(Number(ms))||Number(ms)<0)return 'Non mesuré'
  const n=Number(ms)
  if(n<0.5)return '<\u00a01\u00a0ms'
  if(n<1000)return Math.round(n)+'\u00a0ms'
  return (n/1000).toFixed(1).replace('.',',')+'\u00a0s'
}
const HUMAN_RPC_NAMES={
  tree:'Lecture des dossiers',thread:'Ouverture de conversation',list:'Recherche dans les conversations',
  send:'Envoi de message',draft:'Sauvegarde de brouillon',seen:'Marquage de lecture',
  overview:'Relevé de consommation',inspect:'Vérification de mission',receipt:'Lecture de reçu',
  subagents:'Suivi des sous-agents',directory:'Consultation du répertoire',catalogue:'Catalogue des modèles',
  steps:'Lecture des étapes',stepDetail:'Détail d’étape',story:'Récit d’exécution',
  storageMaintenance:'Entretien du stockage',diagnostics:'Diagnostic Rayon X',
  settings:'Enregistrement des paramètres',editProject:'Réglages du projet',editThread:'Modification du fil',
  reorderTree:'Classement des dossiers',setAgentLabels:'Classement par libellés',speak:'Synthèse vocale',
  stations:'Identification des postes',changes:'Contrôle de synchronisation',voices:'Catalogue des voix',
  models:'Modèles locaux',briefModels:'Modèles de résumé vocal',advisors:'Rôles de conseiller',
  alertsRead:'Lecture des notifications',hasTerminal:'État du terminal',health:'État du service',
  devices:'Appareils associés',deviceCode:'Code d’association',devicePolicy:'Durées d’accès navigateur',
  deviceRevoke:'Retrait d’appareil',syncStatus:'État de la synchronisation',syncControl:'Commande de synchronisation',
  connect:'Liaison au service Bridget',rights:'Vérification des droits',questions:'Questions en attente',
  inbox:'Messages à classer',prepareBrief:'Préparation de résumé vocal',voicePrefs:'Préférences vocales',
  agentVoice:'Voix de l’agent',pronunciations:'Dictionnaire de prononciation',iris:'État de livraison Iris',
  items:'Tâches Kairn',knowledge:'Mémoire Kairn',newThread:'Création de fil',startConversation:'Nouvelle conversation',
  agent:'Fiche d’agent',label:'Mise à jour de dossier',project:'Ouverture de répertoire'
}
function humanRpcName(name,kind){
  if(kind==='peer')return 'Liaison avec le poste '+displayMachine(name||'distant')
  return HUMAN_RPC_NAMES[name]||'Commande locale du bureau'
}

async function execution(host){
  const p=s.p
  const retentionVal=s.prefs.retentionDays==='off'?'off':String([1,7,30].includes(Number(s.prefs.retentionDays))?Number(s.prefs.retentionDays):7)
  host.innerHTML='<div class="linkSetting launchSetting"><div><strong>Lancer des agents depuis Bridget Desktop</strong><small>'+
    (s.launch?'Accès complet autorisé sur ce poste, pour tous les projets. Les agents travaillent sans demander d’autorisation.':
      'Aucun agent ne peut démarrer tant que l’accès complet n’est pas autorisé. Un seul accord vaut pour tous les projets de ce poste.')+'</small></div>'+
    (!s.launch?launchNote():button('launchAccess','ShieldOff','Retirer l’accès','Bridget Desktop ne pourra plus lancer d’agent sur ce poste.','outlined small','off'))+'</div>'+
    select('scope','Appliquer aux nouvelles missions',[['all','Tous les projets'],...(p?[['project',p.name]]:[])],p?'project':'all')+
    note('La fiche de l’agent peut modifier ces réglages. Le choix dans le fil vaut pour le prochain envoi.')+
    '<div class="stack defaults"></div>'+
    head('Stockage et hygiène','Messages, réponses, pièces, preuves Bridget et résumés vocaux restent intacts. Ces réglages allègent les détails techniques anciens, l’index et les worktrees fusionnés.')+
    '<div class="stack retentionBlock">'+
      '<div class="retentionGrid">'+
        select('retentionDays','Sorties d’outils',[
          ['1','24 heures'],['7','7 jours (recommandé)'],['30','30 jours'],['off','Désactiver']
        ],retentionVal)+
        select('stepDeleteDays','Vieilles étapes techniques',[
          ['30','Après 30 jours (recommandé)'],['7','Après 7 jours'],['off','Conserver']
        ],String(s.prefs.stepDeleteDays??30))+
        select('autoSettleDays','Classement « Au calme »',[
          ['off','Désactivé'],['7','Après 7 jours'],['14','Après 14 jours'],['30','Après 30 jours']
        ],String(s.prefs.autoSettleDays??'off'))+
      '</div>'+
      '<div class="retentionStatus" role="status">'+waiting('Lecture de l’état du stockage')+'</div>'+
      '<div class="line wrap">'+
        '<button type="button" class="bt outlined" data-run-retention>'+icon('Sparkles',15)+'Nettoyer maintenant</button>'+
        '<button type="button" class="bt outlined" data-optimize-fts hidden>'+icon('Database',15)+'Optimiser l’index de recherche</button>'+
        '<button type="button" class="bt outlined" data-inspect-worktrees>'+icon('FolderGit2',15)+'Inspecter les worktrees</button>'+
      '</div>'+
      '<div class="worktreeList stack" hidden></div>'+
    '</div>'
  const scopeSelect=$('select[name="scope"]',host)
  const retentionSelect=$('select[name="retentionDays"]',host)
  const stepDeleteSelect=$('select[name="stepDeleteDays"]',host)
  const autoSettleSelect=$('select[name="autoSettleDays"]',host)
  const retentionStatusBox=$('.retentionStatus',host)
  const runBtn=$('[data-run-retention]',host)
  const ftsBtn=$('[data-optimize-fts]',host)
  const wtBtn=$('[data-inspect-worktrees]',host)
  const wtList=$('.worktreeList',host)
  async function refreshStorageView(){
    if(!api.storageMaintenance||!retentionStatusBox.isConnected)return
    try{
      const st=await api.storageMaintenance({action:'status'})
      if(!retentionStatusBox.isConnected)return
      const parts=['Base locale : '+humanBytes(st.dbBytes)]
      if(st.walBytes>64*1024)parts.push('journal actif : '+humanBytes(st.walBytes))
      if(st.freelistBytes>64*1024)parts.push('espace récupérable : '+humanBytes(st.freelistBytes))
      if(st.counts){
        parts.push(st.counts.messages.toLocaleString('fr-FR')+' messages')
        parts.push(st.counts.steps.toLocaleString('fr-FR')+' étapes techniques')
        if(st.counts.archivedAgents>0)parts.push(st.counts.archivedAgents.toLocaleString('fr-FR')+' agents archivés')
      }
      const cacheTotal=(st.cacheFiles?.agentNames||0)+(st.cacheFiles?.agentPids||0)
      if(cacheTotal>0)parts.push(cacheTotal.toLocaleString('fr-FR')+' marqueurs locaux d’agents')
      const last=st.lastRun?'Dernier passage le '+stamp(st.lastRun.ranAt)+' ('+humanMs(st.lastRun.durationMs)+').':'Aucun entretien exécuté récemment.'
      const deferred=st.lastRun?.cacheDeferred?' Le nettoyage des marqueurs locaux a été reporté.':''
      const ftsNote=st.ftsLegacy?' Index de recherche au format ancien (copie en double des messages) : cliquez sur « Optimiser l’index de recherche » pour récupérer plusieurs gigaoctets sans perte.':''
      ftsBtn.hidden=!st.ftsLegacy
      retentionStatusBox.innerHTML=note(parts.join(' · ')+'. '+last+deferred+ftsNote)
    }catch(e){
      if(retentionStatusBox.isConnected)retentionStatusBox.innerHTML=errorHtml(e)
    }
  }
  const parseRetention=value=>value==='off'?'off':Number(value)
  retentionSelect.onchange=async()=>{
    retentionSelect.disabled=true
    try{
      await write({retentionDays:parseRetention(retentionSelect.value)})
      await refreshStorageView()
      toast('Durée de conservation enregistrée.')
    }catch(e){fail(e)}
    finally{retentionSelect.disabled=false}
  }
  stepDeleteSelect.onchange=async()=>{
    stepDeleteSelect.disabled=true
    try{
      await write({stepDeleteDays:parseRetention(stepDeleteSelect.value)})
      await refreshStorageView()
      toast('Règle de suppression des vieilles étapes enregistrée.')
    }catch(e){fail(e)}
    finally{stepDeleteSelect.disabled=false}
  }
  autoSettleSelect.onchange=async()=>{
    autoSettleSelect.disabled=true
    try{
      await write({autoSettleDays:parseRetention(autoSettleSelect.value)})
      await go('refresh')
      toast('Classement Au calme enregistré.')
    }catch(e){fail(e)}
    finally{autoSettleSelect.disabled=false}
  }
  runBtn.onclick=async()=>{
    runBtn.disabled=true
    runBtn.lastChild.textContent='Entretien en cours…'
    try{
      const res=await api.storageMaintenance({action:'run',retentionDays:parseRetention(retentionSelect.value),stepDeleteDays:parseRetention(stepDeleteSelect.value)})
      const r=res?.lastRun
      await refreshStorageView()
      if(res?.skipped==='transfer_active')toast('Entretien interrompu. Relancez-le après le transfert de l’agent.')
      else if(!r)toast('Résultat indisponible. Vérifiez la date du dernier passage avant de relancer.',true)
      else{
        const cleaned=(r?.deletedSteps||0)+(r?.expiredSteps||0)+(r?.compactedDelegateJobs||0)+(r?.purgedAgentNames||0)+(r?.purgedAgentPids||0)
        const result=cleaned===0?'Aucun élément retiré.':cleaned===1?'Un élément retiré.':cleaned.toLocaleString('fr-FR')+' éléments retirés.'
        toast(result+(r.morePending?' Suite au prochain passage.':''))
      }
    }catch(e){fail(e)}
    finally{runBtn.disabled=false;runBtn.lastChild.textContent='Nettoyer maintenant'}
  }
  ftsBtn.onclick=async()=>{
    if(!await askDialog('Optimiser l’index de recherche ?','L’index plein texte va être reconstruit sans dupliquer les messages et sans le bruit technique. Tous vos messages humains, réponses et archives restent recherchables.','Optimiser'))return
    ftsBtn.disabled=true
    ftsBtn.lastChild.textContent='Optimisation…'
    try{
      const res=await api.storageMaintenance({action:'optimizeFts'})
      await refreshStorageView()
      toast(res?.alreadyOptimized?'Index déjà optimisé.':(res?.indexedMessages||0).toLocaleString('fr-FR')+' messages réindexés sans doublon.')
    }catch(e){fail(e)}
    finally{ftsBtn.disabled=false;ftsBtn.lastChild.textContent='Optimiser l’index de recherche'}
  }
  async function loadWorktrees(){
    wtBtn.disabled=true
    wtList.hidden=false
    wtList.innerHTML=waiting('Inspection des worktrees Git')
    try{
      const res=await api.storageMaintenance({action:'worktrees'})
      if(!wtList.isConnected)return
      if(!res.rows?.length){
        wtList.innerHTML=note('Aucun worktree lié détecté dans les projets de ce poste.')
        return
      }
      wtList.innerHTML=note(res.total+' worktree'+(res.total>1?'s':'')+' lié'+(res.total>1?'s':'')+' · '+res.eligible+' retirable'+(res.eligible>1?'s':'')+' sans risque.')+
        res.rows.map((r,i)=>'<div class="detail"><span><strong>'+esc(r.projectName)+'</strong> · '+esc(r.branch)+' <small>'+esc(r.path)+'</small><br><small>'+esc(r.reason)+'</small></span>'+
          (r.eligible?'<button type="button" class="bt outlined small" data-clean-wt="'+i+'">Retirer</button>':'')+'</div>').join('')
      for(const b of all('[data-clean-wt]',wtList))b.onclick=async()=>{
        const row=res.rows[Number(b.dataset.cleanWt)]
        if(!row)return
        if(!await askDialog('Retirer ce worktree ?',row.path+' ('+row.branch+') est propre et fusionné. Le dossier sera retiré sans forcer.','Retirer'))return
        b.disabled=true
        try{
          await api.storageMaintenance({action:'cleanWorktree',projectId:row.projectId,path:row.path})
          toast('Worktree retiré : '+row.branch)
          await loadWorktrees()
        }catch(e){b.disabled=false;fail(e)}
      }
    }catch(e){
      if(wtList.isConnected)wtList.innerHTML=errorHtml(e)
    }finally{wtBtn.disabled=false}
  }
  wtBtn.onclick=()=>loadWorktrees()
  async function draw(){
    const scope=scopeSelect.value
    const global=scope==='all'
    await go('defaultsEditor',{host:$('.defaults',host),options:(global?s.prefs.runtime:s.p?.settings.runtime)||{},
      base:global?{}:s.prefs.runtime||{},project:p?{...s.p,settings:global?{bridget:enabled('bridget')}:s.p.settings}:null,
      onChange:async runtime=>{
        if(global)await write({runtime})
        else{
          await api.editProject({id:p.id,settings:{...s.p.settings,runtime}})
          await go('refresh')
        }
        await draw()
        toast('Choix par défaut enregistré.')
      }})
  }
  scopeSelect.onchange=()=>draw().catch(fail)
  await Promise.all([draw(),refreshStorageView()])
}
async function accountView(host,machines=false,force=false){
  const destination=button('settingsOverview',machines?'Server':'Gauge',machines?'Voir le parc':'Gérer les abonnements',
    machines?'État des machines, incidents et activité.':'Voir les réserves du parc et les profils concernés dans Consommation.','outlined small',machines?'machines':'accounts')
  if(!enabled('bridget')){
    host.innerHTML=(stations?.measurements?destination:'')+note('Les choix du projet dépendent de sa liaison avec Bridget.')+
      (s.p?button('settings','Plug','Liaisons du projet','Voir les liaisons et leur portée.','outlined','project'):'')
    return
  }
  host.innerHTML='<div class="ovFlex">'+destination+(machines&&(stations?.tools||stations?.toolsOrigin)?button('serviceView','SlidersHorizontal','Gérer les machines','Parc et diagnostics.','outlined','fleet'):'')+
    '<button type="button" class="bt small refresh">'+icon('RefreshCw',15)+'Actualiser</button></div>'+
    note(machines?'Machines et moteurs signalés à Bridget. La disponibilité est revérifiée au lancement.':
      'Part restante par abonnement. Les relevés anciens sont indiqués. Avec le choix automatique, Bridget sélectionne le compte à l’admission de la mission.')+
    '<div class="usageRows">'+waiting('Lecture des données de Bridget')+'</div>'
  const list=$('.usageRows',host)
  $('.refresh',host).onclick=()=>accountView(host,machines,true).catch(fail)
  try{
    const rows=await api.catalogue({id:s.p.id,force})
    const accounts=subscriptionSummary(rows)
    const groups=unique(rows.map(a=>a.machine)).sort()
    if(!accounts.length){list.innerHTML=note('Aucun compte annoncé. Vérifiez les connexions dans Consommation, onglet Limites.');return}
    if(machines)list.innerHTML=groups.map(m=>{
      const services=unique(rows.filter(r=>r.machine===m&&!r.disabled).map(r=>r.engine))
      return '<div class="subscription"><h3 class="line">'+icon(m==='monordinateur'?'Laptop':'Server')+esc(m)+'</h3>'+
        (services.length?'<div class="line wrap">'+services.map(id=>'<span class="line">'+provider(id)+esc(engineName(id))+'</span>').join('')+'</div>':note('Aucune connexion disponible.'))+'</div>'
    }).join('')
    else list.innerHTML=accounts.map(r=>'<div class="subscription"><div class="line">'+provider(r.engine)+
      '<strong>'+esc(engineName(r.engine))+'</strong><span class="gap"></span>'+(r.connections.length===1?'<small>'+esc(displayMachine(r.machine))+'</small>':'')+'</div>'+
      '<span>'+esc(accountName(r))+'</span>'+connections(r)+(reserveInfo(r)?note(reserveInfo(r)+'.'):'')+
      allowance(r)+'</div>').join('')
  }catch(e){list.innerHTML=errorHtml(e)}
}
function durationFields(policy,index){
  if(!policy)return note('Durées indisponibles sur ce poste.')
  const field=(key,label,choices)=>select(key,label,[...choices.map(([v,t])=>[String(v),t]),['0','Illimité']],String(policy[key]))
  return '<form class="stack" data-duration="'+index+'"><h3>Durées d’accès</h3>'+
    field('days','Association du navigateur', [7,30,90,365].map(n=>[n,n+' jours']))+
    field('idle','Inactivité avant reconnexion',[[900,'15 minutes'],[1800,'30 minutes'],[3600,'1 heure'],[28800,'8 heures'],[86400,'24 heures']])+
    field('maximum','Durée maximale de connexion',[[28800,'8 heures'],[86400,'24 heures'],[604800,'7 jours'],[2592000,'30 jours']])+
    note('Ces choix concernent tous les navigateurs de ce Bureau. Avec les trois durées illimitées, retirez les appareils perdus. Effacer les cookies peut imposer une nouvelle connexion.')+
    '<div class="line wrap"><button type="submit" class="bt primary">Enregistrer les durées</button>'+
    '<button type="button" class="bt outlined" data-defaults>Valeurs par défaut</button></div></form>'
}
async function devices(host){
  const data=await api.devices()
  const portals=data.stations.filter(row=>row.origin&&!row.unavailable)
  host.innerHTML=head('Associer un navigateur','Repérez le nom indiqué dans le navigateur. Cliquez sur « Afficher un code » sur la même ligne. Le code est valable cinq minutes, une seule fois.')+
    (data.incoming===false?note('Votre poste reste accessible ici. Les autres postes pourront le joindre dès que la connexion privée sera disponible.'):'')+
    portals.map((r,i)=>'<div class="device block"><div class="line wrap"><strong>'+esc(r.label)+'</strong><span class="gap"></span>'+
      '<button class="bt outlined" data-code="'+i+'">Afficher un code</button></div><p class="copyable">'+esc(r.origin)+'/bureau/</p><div class="pairCode" role="status"></div>'+durationFields(r.policy,i)+'</div>').join('')+
    '<div class="stack"><h3>Appareils associés</h3>'+(data.devices.length?data.devices.map((r,i)=>
      '<div class="line wrap device"><span class="grow"><b>'+esc(r.name)+'</b><small>'+esc(r.stationLabel||current.label)+' · '+esc(stamp(r.last))+'</small></span>'+
      (!browser&&typeof r.control==='boolean'?check('control'+i,'Contrôle complet du Mac',r.control,
        'Permet de gérer Silenio, les appareils et les transferts depuis ce navigateur. Le coffre garde sa propre autorisation.'):'')+
      '<button class="bt danger" data-revoke="'+i+'">Retirer</button></div>').join(''):note('Aucun navigateur associé.'))+'</div>'+
    (data.unavailable?.length?note('Appareils non vérifiés sur '+data.unavailable.join(', ')+'.'):'')+
    (browser?'<div class="stack"><h3>Ce navigateur</h3>'+note('Il ouvre votre bureau par '+window.location.host+'. Après déconnexion, il faudra un nouveau code. Vos fils et les brouillons enregistrés restent sur leurs postes.')+
      '<form action="./logout" method="post"><button type="submit" class="bt danger">Déconnecter ce navigateur</button></form></div>':'')
  for(const form of host.querySelectorAll('[data-duration]')){
    const portal=portals[Number(form.dataset.duration)]
    $('[data-defaults]',form).onclick=()=>{
      for(const [key,value] of Object.entries({days:30,idle:1800,maximum:28800}))form.elements.namedItem(key).value=String(value)
    }
    form.onsubmit=async event=>{
      event.preventDefault()
      const button=$('[type=submit]',form)
      button.disabled=true
      try{
        const value=Object.fromEntries([...new FormData(form)].map(([key,v])=>[key,Number(v)]))
        await api.devicePolicy({station:portal.id,value})
        toast('Durées enregistrées sur '+portal.label+'.')
      }catch(error){fail(error)}finally{button.disabled=false}
    }
  }
  for(const el of host.querySelectorAll('[data-code]'))el.onclick=async()=>{
    el.disabled=true
    const box=$('.pairCode',el.closest('.device'))
    try{
      const data=await api.deviceCode({station:portals[Number(el.dataset.code)].id})
      box.innerHTML='<strong class="copyable">'+esc(data.code.match(/.{3}/g).join(' '))+'</strong>'+note('Expire à '+new Date(data.expires).toLocaleTimeString('fr-FR'))
      setTimeout(()=>{if(box.dataset.expires===String(data.expires))box.replaceChildren()},Math.max(1,data.expires-Date.now()))
      box.dataset.expires=String(data.expires)
    }catch(error){box.innerHTML=errorHtml(error)}finally{el.disabled=false}
  }
  if(!browser)data.devices.forEach((row,i)=>{
    const el=host.querySelector('input[name="control'+i+'"]')
    if(!el)return
    el.onchange=async()=>{
      el.disabled=true
      try{
        const result=await api.browserControl({station:row.station,id:row.id,enabled:el.checked})
        row.control=el.checked=result.enabled
        toast(result.enabled?'Contrôle autorisé. Actualisez le navigateur.':'Contrôle retiré.')
      }catch(error){el.checked=row.control;fail(error)}
      finally{el.disabled=false}
    }
  })
  for(const el of host.querySelectorAll('[data-revoke]'))el.onclick=async()=>{
    el.disabled=true
    const row=data.devices[Number(el.dataset.revoke)]
    try{await api.deviceRevoke({id:row.id,station:row.station});await devices(host)}
    catch(error){fail(error);el.disabled=false}
  }
}
function synchronization(host){
  const place=current?.label||'ce poste'
  const control=true
  const amount=(n,unit)=>n.toLocaleString('fr-FR')+' '+unit+(n>1?'s':'')
  const when=ts=>{
    const date=new Date(ts)
    const day=date.toDateString()===new Date().toDateString()?'':'le '+date.toLocaleDateString('fr-FR')+' '
    return day+'à '+date.toLocaleTimeString('fr-FR')
  }
  host.innerHTML=head('De T3 vers Bridget','Bridget suit les fils principaux non archivés de tous les projets du poste « '+place+' ». Les nouveaux fils sont inclus. Les sous-agents sont exclus.')+
    '<div class="syncBox"><strong role="status"></strong><progress aria-label="Fils vérifiés" hidden></progress>'+
    '<p class="note" data-count></p><p class="note" data-checked></p><div data-error hidden></div>'+
    '<details class="instructions" hidden><summary></summary><div class="stack"></div></details>'+
    '<div class="line wrap" data-controls></div></div>'+
    head('Ce qui est copié','Vos messages envoyés, les réponses, les étapes visibles et les pièces disponibles. Les brouillons restent dans leur application. Bridget ne renvoie rien vers T3.')+
    note('La copie continue même fenêtre fermée, tant que le poste reste allumé. Si vous suspendez la copie ou archivez un fil dans T3, son historique reste dans Bridget.')
  const title=$('[role=status]',host),count=$('[data-count]',host),checked=$('[data-checked]',host)
  const error=$('[data-error]',host),bar=$('progress',host),details=$('details',host),controls=$('[data-controls]',host)
  let timer,epoch=0,mode,issues
  function show(data){
    const {total,available,copied,projects,running}=data
    const active=data.mode==='on'
    title.textContent=data.mode==='paused'?'En pause':!active?'Synchronisation désactivée':data.error?'Lecture interrompue':
      !data.checked?'Recherche des conversations…':running&&available<total?'Copie des échanges récents…':
      running&&total-copied>1?'Mise à jour des historiques…':data.issues.length?'Synchronisation à vérifier':'Synchronisation active'
    count.hidden=!data.checked
    if(data.checked)count.textContent=!total?'Aucun fil principal à suivre sur ce poste.':
      (available<total?available+' sur '+amount(total,'fil')+' disponibles':amount(total,'fil')+' dans '+amount(projects,'projet'))+
      (copied<total?' · '+copied+' sur '+total+' vérifiés':'')
    bar.hidden=!running||!total||total-copied<=1
    bar.max=total||1
    bar.value=copied
    checked.hidden=!data.checked
    if(data.checked)checked.textContent='Dernière vérification '+when(data.checked)
    error.hidden=!data.error
    error.innerHTML=data.error?errorHtml(data.error):''
    const signature=JSON.stringify(data.issues)
    if(issues!==signature){
      issues=signature
      details.hidden=!data.issues.length
      $('summary',details).textContent=amount(data.issues.length,'fil')+' à vérifier'
      $('.stack',details).innerHTML=data.issues.map(i=>'<div><strong>'+esc(i.title)+'</strong>'+note(i.reason)+'</div>').join('')
    }
    const key=data.mode+'/'+data.present
    if(mode===key)return
    mode=key
    if(!active&&!data.present){
      controls.innerHTML=note('Aucun historique T3 accessible sur ce poste. Choisissez le poste où vous utilisez T3.')
      return
    }
    if(!control){
      controls.innerHTML=note('Pour modifier le suivi, ouvrez Paramètres puis Synchronisation dans l’application du poste « '+place+' ».')
      return
    }
    const btn=(action,text,style)=>'<button type="button" class="bt '+style+'" data-sync="'+action+'">'+text+'</button>'
    controls.innerHTML=active?btn('refresh','Actualiser','outlined')+btn('pause','Mettre en pause','outlined'):
      btn('start',data.mode==='paused'?'Reprendre':'Activer la synchronisation','primary')
    for(const b of all('[data-sync]',controls))b.onclick=()=>load(b.dataset.sync)
  }
  async function load(action){
    clearTimeout(timer)
    if(!host.isConnected||!s.settingsOpen)return
    const key=++epoch
    if(action)for(const b of all('button',controls))b.disabled=true
    try{
      const data=await (action?api.syncControl({action}):api.syncStatus())
      if(key===epoch&&host.isConnected)show(data)
    }catch(e){
      if(key===epoch){
        title.textContent='État indisponible'
        error.hidden=false
        error.innerHTML=errorHtml(e)
      }
    }finally{
      if(key===epoch&&host.isConnected&&s.settingsOpen){
        for(const b of all('button',controls))b.disabled=false
        timer=setTimeout(()=>load(),2000)
      }
    }
  }
  return load()
}
function settings(id='',node){
  const selectedProject=typeof node==='string'?node:''
  if(s.settingsOpen)return s.settings.selectionner(id||'general')
  dismiss()
  hideHint()
  stopVoice()
  const focus=document.activeElement
  const p=()=>!!s.p
  const appearance=window.ThemeKit.creerSectionApparence(theme,{groupe:'Bureau',ordre:2,description:'Choisir les thèmes clair et sombre et la présentation des icônes.'})
  let sections=[
    section('general','Général','Bureau','gear',1,['liens','dossiers','ouverture','survol','liaisons','stop','arrêt','confirmation'],general),appearance,
    section('shortcuts','Raccourcis','Bureau','key',2.4,['clavier','entrée','envoyer','maintenant','interrompre'],keyboardSettings),
    section('fonts','Polices','Bureau','book',2.5,['taille','lecture','caractères','texte','code','terminal','zoom','saisie'],fontSettings),
    ...(stations?[section('devices','Appareils','Bureau','key',5,
      ['accès','web','téléphone','appairage','postes','révocation','déconnexion'],devices),
      section('sync','Synchronisation','Bureau','database',6,['T3','historique','copie','suivi','import','fils','pause'],synchronization)]:[]),
    section('responses','Réponses et écoute','Bureau','sparkles',3,['voix','modèle','Ollama','réponse','résumé','jauge','essentiel','court','détaillé','titres','audio','vitesse','prononciation','dictionnaire','mot'],generation),
    section('silenio','Silenio','Bureau','shield',4,['silenio','confidentialité','protection','masquage','relecture','anonymisé','validation','dictionnaires','exceptions','clé','api'],renderSilenioSettings,silenioDetected),
    notices(),
    section('project','Projets','Travail','compass',10,['liaisons','agents','groupe','icône','logo','voix','Bridget','Kairn','Iris','connexion','autorisation'],(host,ctx)=>projectsPane(host,ctx,selectedProject,project)),
    section('execution','Exécution','Travail','sliders',11,['modèle','effort','machine','abonnement','agents','permissions','droits','délégation','lancer','accès complet','autoriser','rétention','ménage','stockage','purge'],execution),
    section('limits','Limites','Travail','sliders',12,['seuil','prévenir','limiter','file','messages','plafond','hériter','attente','durée','missions','heures','rubriques','modèles','quota','brouillon','pièces','délégations','plan','lot','réveils','rappels','collectif','conservation','stockage','parole','portail','session','flux'],limitControls),
    section('accounts','Comptes et quotas','Bridget','key',20,['abonnements','limites','usage'],host=>accountView(host),p),
    section('machines','Machines','Bridget','terminal',21,['moteurs','serveurs','connexion'],host=>accountView(host,true),p),
    ...(stations?.tools||stations?.toolsOrigin?[section('service','Gestion du service','Bridget','sliders',22,
      ['répartition','maintenance','autorisations','incidents','modèles','Kairn','réveils','rappels'],host=>{
        host.innerHTML='<h3>Gestion du service</h3>'+note('Ces réglages concernent tout le parc.')+
          '<div class="ovFlex">'+button('settingsOverview','SlidersHorizontal','Réglages du service','Modèles, quotas, maintenance et liaisons.','outlined','settings')+
          button('settingsOverview','Clock','Réveils','Contrôler les rappels et leur durée.','outlined','wakes')+
          button('settingsOverview','ListChecks','Vérifications','Incidents et actions à effectuer.','outlined','actions')+
          button('settingsOverview','MessagesSquare','Mes demandes au support','Consulter les réponses ou signaler un problème.','outlined','incidents')+'</div>'
      })]:[]),
    section('about','À propos','Bridget','info',30,['version','données','stockage','rayon x','latence','performance','délais'],async host=>{
      const station=current,project=s.p?.id
      const [ver,diag,st]=await Promise.all([
        api.version(),
        api.diagnostics?.({limit:15,versionProject:project}).catch(()=>null),
        api.storageMaintenance?.({action:'status'}).catch(()=>null)
      ])
      if(current!==station||s.p?.id!==project)return
      const versions=versionsFor(ver,station?.id,diag)
      const versionRows=station?'<div class="stack" data-versions>'+
        '<div class="detail"><span>Bureau sur '+esc(station.label)+'</span><strong>'+esc(versions.owner||'Version non confirmée')+'</strong></div>'+
        (versions.different?note('Les versions diffèrent. Les fonctions disponibles dépendent du poste qui conserve le fil.'):'')+
        (project?'<div class="detail"><span>Service du projet</span><strong>'+esc(versions.build||'Version non confirmée')+'</strong></div>':'')+
        '</div>':''
      const sum=diag?.summary
      const perfRows=[]
      if(sum?.rpcCount>0){
        perfRows.push('<div class="detail"><span>Commandes locales (médiane)</span><strong>'+humanMs(sum.rpcP50Ms)+'</strong></div>')
        perfRows.push('<div class="detail"><span>Délai pour 95 % des commandes</span><strong>'+humanMs(sum.rpcP95Ms)+'</strong></div>')
      }
      if(sum?.peerCount>0){
        perfRows.push('<div class="detail"><span>Liaisons entre postes (médiane)</span><strong>'+humanMs(sum.peerP50Ms)+'</strong></div>')
      }
      const measurements={...sum?.stages,...frameSummary()}
      const stages={reaction:'Clic et mise à jour des commandes',storage:'Écriture locale',piece:'Transfert des pièces',
        localReceipt:'Reçu observé sur le même poste',peerRoundTrip:'Envoi entre postes, aller et retour',
        remoteReceipt:'Reçu observé sur un autre poste',wakeStart:'Du rappel prévu à sa mise en file',workStart:'Début du travail observé',
        visual:'Actualisation du fil',open:'Ouverture du fil',online:'Retour du réseau et actualisation'}
      const timings=Object.entries(stages).map(([key,title])=>{
        const m=measurements[key]
        if(!m?.count&&!m?.failed)return ''
        const duration=m.count?humanMs(m.p95Ms)+' / '+humanMs(m.p99Ms):'Aucun succès'
        const sample=[m.count?m.count+' mesure'+(m.count>1?'s':''):'',m.failed?m.failed+' échec'+(m.failed>1?'s':''):''].filter(Boolean).join(', ')
        return '<div class="detail"><span>'+title+' · '+esc(sample)+'</span><strong>'+esc(duration)+'</strong></div>'
      }).join('')
      if(timings)perfRows.push('<details><summary>Délais observés, seuils à 95 % et à 99 %</summary>'+
        note('Mesures récentes du poste et de cette fenêtre. Les reçus incluent le temps de vérification. Les étapes sans mesure sont masquées.')+timings+'</details>')
      if(st?.dbBytes>0){
        const retentionNote=st.retentionDays==='off'?' · ménage automatique désactivé':
          st.retentionDays?' · ménage à '+st.retentionDays+(st.retentionDays>1?' jours':' jour'):''
        perfRows.push('<div class="detail"><span>Stockage local des conversations</span><strong>'+humanBytes(st.dbBytes)+retentionNote+'</strong></div>')
      }
      const slowByLabel=new Map()
      for(const item of sum?.slowestRecent||[]){
        if(!(item.durationMs>=2))continue
        const label=humanRpcName(item.name,item.kind)
        if(!slowByLabel.has(label)||item.durationMs>slowByLabel.get(label))slowByLabel.set(label,item.durationMs)
      }
      const slow=[...slowByLabel.entries()].sort((a,b)=>b[1]-a[1]).slice(0,4)
      const slowHtml=slow.length?'<div class="stack"><h3>Opérations récentes les plus longues</h3><div>'+
        slow.map(([label,ms])=>'<div class="detail"><span>'+esc(label)+'</span><strong>'+humanMs(ms)+'</strong></div>').join('')+
        '</div></div>':''
      host.innerHTML='<h3>'+ (browser?'Portail Bridget':'Bridget Desktop')+' '+esc(versions.view||'')+'</h3>'+versionRows+
        note('Les profils, conversations, pièces et brouillons sont conservés sur '+(current?.label||'ce Mac')+'. Les dossiers de projet restent à leur emplacement.')+
        (perfRows.length?'<div class="stack"><h3>Rayon X du poste</h3><div>'+perfRows.join('')+'</div></div>':
          note('Aucune mesure enregistrée pour le moment sur ce poste.'))+
        slowHtml
    })
  ]
  s.settings?.detruire()
  s.settings=window.SettingsKit.creerModaleParametres({
    hote:$('#desktop'),titre:'Paramètres',sections,sectionInitiale:'general',raccourciClavier:false,afficherRecherche:true,
    surOuverture(){
      s.settingsOpen=true
      $('#app').inert=true
      webVisibility()
    },
    surFermeture(){
      s.settingsOpen=false
      $('#app').inert=false
      hideHint()
      dismiss()
      if(!s.noTree)go('reload').catch(fail)
      if(focus?.isConnected)focus.focus({preventScroll:true})
      fit()
    }
  })
  s.settings.ouvrir(id||'general')
}
export function startSettings(){
  register({settings,projectMarks:node=>settings('project',node),
    settingsOverview(tab){
      s.settings?.fermer()
      if(tab==='machines'){s.activity.tab='machines';return go('destination','activity')}
      if(tab==='wakes')return go('manage',{view:'settings',sub:'wakes'})
      if(['settings','incidents','actions'].includes(tab))return go('manage',tab)
      return go('poolLimits')
    },
    serviceView:tab=>{
      s.settings?.fermer()
      if(tab==='activity'&&!stations?.tools&&!stations?.toolsOrigin)return go('destination','activity')
      return go('manage',tab)
    }
  })
}
