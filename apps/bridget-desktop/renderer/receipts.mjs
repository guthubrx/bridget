import {storedOnly} from './message-state.mjs'
import {deadlinePassed} from './worklist.mjs'
import { $,all,state as s,api,agent,project,esc,icon,button,go,register,toast,formDialog,dialog,closeDialog,actForm,enabled,
  note,row,waiting,errorHtml,empty,fail,stamp,done,submit,fold,duration } from './ui.mjs'
import {openMission,drawMission} from './mission-thread.mjs'
import { heading } from './integrations.mjs'
import { effortName,engineName,modelLabel } from './picker.mjs'
import { workLink } from './mission.mjs'
import { accountName,displayMachine } from './subscriptions.mjs'
import { remote,current,viewEpoch } from './client.mjs'

const verdicts={decision:'Décision attendue',unknown:'Issue à vérifier',accepted:'Admis par Bridget',delivered:'Message remis',finished:'Fin confirmée',
  working:'En cours',failed:'Interruption confirmée',cancelled:'Annulation confirmée',refused:'Demande refusée',paused:'Travail suspendu',emitted:'Envoi en cours',prepared:'Préparation'}
const explain={
  unknown:'Un délai a expiré ou la liaison a été interrompue. Vérifier ne crée aucune seconde demande.',
  accepted:'Le service a enregistré la demande. Le travail peut ne pas avoir commencé.',
  delivered:'Le destinataire a reçu le message. Une réponse reste attendue.',
  working:'Les étapes apparaissent dans le détail repliable du message.',
  decision:'Examinez la demande avant de répondre. Un accord est limité à la portée affichée.',
  paused:'Le travail est conservé. Consulter la question de reprise avant de changer de compte ou de machine.'
}
const yes=v=>v===true?'Oui':v===false?'Non':'Non communiqué'
const cmd=(act,label,id,symbol='Check')=>button(act,symbol,label,'Vérifier cette réponse avant de la transmettre à Bridget.','outlined small',id)
const list=v=>Array.isArray(v)?v:[]
let confirming=null
async function nativeConfirmation(request,description){
  if(confirming)throw Error('Une confirmation est déjà ouverte.')
  const d=dialog(request.kind==='access'?(request.choice==='off'?'Retirer l’accès':'Autoriser l’accès complet'):request.kind==='advisor'?'Confirmer le rôle de conseiller':request.kind==='maintainer'?'Transférer le rôle de mainteneur':'Confirmer la réponse','<div class="stack"><div class="copyable verbatim">'+esc(description)+'</div><div class="prompt">'+
    waiting('Vérification de la demande')+'</div></div>','wide',()=>{
      if(confirming?.id&&!confirming.sent)api.confirm({id:confirming.id,key:'Escape'}).catch(fail)
      confirming=null
    })
  const info=$('.prompt',d)
  const prompt={d,info,request}
  confirming=prompt
  try{
    const reply=await api.decision(request)
    if(!d.isConnected)return api.confirm({id:reply.id,key:'Escape'})
    prompt.id=reply.id
    if(request.kind==='maintainer'){
      const early=await api.decisionResult({id:prompt.id})
      if(early){confirmed({type:'confirmed',id:prompt.id,...early});return}
      if(!d.isConnected||prompt.resolved)return
    }
    info.innerHTML='<div class="line wrap">'+icon('Keyboard')+'Appuyez sur <kbd>Entrée</kbd> pour confirmer ou <kbd>Échap</kbd> pour annuler.</div>'+
      '<div class="line end formEnd"><button type="button" class="bt outlined" data-key="Escape">Annuler</button><button type="button" class="bt primary" data-key="Enter">Confirmer</button></div>'
    d.tabIndex=-1
    d.focus()
    const decide=async key=>{
      if(prompt.sent)return
      prompt.sent=true
      info.innerHTML=waiting('Vérification du reçu')
      try{
        await api.confirm({id:prompt.id,key})
        if(remote())await settle(prompt)
      }catch(error){fail(error)}
    }
    d.onkeydown=e=>{
      if(!['Enter','Escape'].includes(e.key)||!e.isTrusted||e.repeat||prompt.sent||e.key==='Enter'&&e.target.closest?.('[data-key]'))return
      e.preventDefault()
      e.stopPropagation()
      decide(e.key)
    }
    for(const el of all('[data-key]',info))el.onclick=e=>{if(e.isTrusted)decide(el.dataset.key)}
  }catch(e){if(d.isConnected)info.innerHTML=errorHtml(e);else fail(e)}
}
// Sans flux d'événements, relire l'issue. Dès qu'un événement SSE/natif confirmed arrive, sortir aussitôt.
async function settle(prompt){
  for(let i=0;i<120&&confirming===prompt&&!prompt.resolved;i++){
    const result=await api.decisionResult({id:prompt.id}).catch(()=>null)
    if(prompt.resolved)return
    if(result)return confirmed({type:'confirmed',id:prompt.id,...result})
    await new Promise(next=>setTimeout(next,500))
  }
  if(confirming===prompt&&!prompt.resolved)prompt.info.innerHTML=errorHtml('L’issue n’est pas encore connue. Rouvrez cette fenêtre pour vérifier avant de recommencer.')
}
function confirmed(e){
  if(e.type!=='confirmed'||e.id!==confirming?.id)return
  const prompt=confirming
  prompt.sent=true
  prompt.resolved=true
  if(e.exitCode===125){
    closeDialog()
    return toast('Décision annulée avant envoi.')
  }
  if(prompt.request.kind==='maintainer'&&e.exitCode===0){
    closeDialog()
    return toast('Rôle de mainteneur transféré.')
  }
  if(prompt.request.kind==='advisor'&&e.exitCode===0){
    closeDialog()
    go('loadAdvisors').catch(fail)
    return toast(prompt.request.choice==='revoke'?'Rôle de conseiller retiré.':'Conseiller nommé.')
  }
  const message=prompt.request.kind==='access'?(prompt.request.choice==='off'?'Accès retiré.':'Accès donné. Vous pouvez lancer vos agents.'):'Réponse transmise. La fin du travail sera confirmée séparément.'
  prompt.info.innerHTML=e.exitCode===0?note(message)+
    button('finishConfirmation','Check','Fermer','Relire le reçu sans demander de nouvelle action.','primary'):
    errorHtml(e.message||(prompt.request.kind==='advisor'?'Le rôle n’a pas pu être changé. Vérifiez que Bridget est à jour, puis recommencez.':'Remise non confirmée. Ouvrez le reçu dans Bridget avant toute autre action.'))
  if(prompt.request.key)api.inspect({key:prompt.request.key}).catch(fail)
}
function facts(h){
  const f=h.facts||{}
  return '<div class="decisionFacts">'+(h.explanation?'<h3>Explication de l’agent</h3><p>'+esc(h.explanation)+'</p>':'')+
    (f.command?'<h3>Commande demandée</h3><pre>'+esc(f.command)+'</pre>':'')+
    row('Dossier annoncé',f.cwd)+row('Chemins cités',list(f.paths_cited).join(', '))+
    row('Exécution',yes(f.effects?.command))+row('Écriture',yes(f.effects?.file_write))+row('Réseau',yes(f.effects?.network))+
    row('Portée',f.duration==='once'?'Une fois':'À vérifier')+
    (!h.canAccept?note('Les effets, le dossier ou la portée ne sont pas assez détaillés pour autoriser depuis ce bureau.'):note('Vérifiez vous-même les chemins annoncés par l’agent.'))+'</div>'
}
function permissions(j){
  return list(j.details.pending).map((r,i)=>{
    const h=list(j.details.human).find(v=>v.request===r.request_id)
    const buttons=[],expired=deadlinePassed(r.deadline_at)
    if(!expired&&h?.canAccept&&h.options.includes('accept'))buttons.push(cmd('allow','Autoriser une fois',i))
    if(!expired&&(h?h.options.includes('decline'):r.verdict==='parent'))buttons.push(cmd('decline','Refuser',i,'X'))
    return '<section class="askSection"><h3>'+esc(r.summary||'Demande de permission')+'</h3>'+
      (expired?note('Délai dépassé ou non vérifiable. Cliquez sur Vérifier pour consulter la décision en cours.'):
        r.deadline_at?note('Avant le '+stamp(r.deadline_at*1000)):'')+
      (expired?'':h?facts(h):note(j.details.attentionWarning||'Le reçu ne précise pas tous les effets. Consultez la demande complète dans le journal avant tout accord.'))+
      '<div class="line wrap">'+buttons.join('')+(remote()?'':button('serviceView','List','Journal','Ouvrir les missions et les demandes dans le journal Bridget.','small','activity'))+'</div></section>'
  }).join('')
}

function questionForm(q,source){
  const d=dialog('Question de Bridget','<form class="stack"><div class="promptFields">'+list(q.questions).map((field,i)=>
    '<fieldset><legend>'+esc(field.header)+'</legend><p>'+esc(field.question)+'</p>'+
    list(field.options).map((v,k)=>'<label class="answerOption"><input type="'+(field.multiSelect?'checkbox':'radio')+
      '" name="selection'+i+'" value="'+k+'"><span>'+esc(v.label)+(v.description?'<small>'+esc(v.description)+'</small>':'')+'</span></label>').join('')+
    (field.allowCustomAnswer===false?'':'<textarea class="textBox" name="text'+i+'" rows="3" maxlength="10000" aria-label="Réponse libre" placeholder="Réponse libre"></textarea>')+
    '</fieldset>').join('')+'</div><div class="line end formEnd">'+button('dismissDialog','','Fermer','Fermer sans transmettre.','outlined')+submit('Vérifier la réponse')+'</div></form>','wide')
  const form=$('form',d)
  actForm(form,()=>{
    const values=new FormData(form)
    const lines=[]
    const answers=Object.fromEntries(q.questions.map((field,i)=>{
      const selected=values.getAll('selection'+i).map(k=>field.options[Number(k)])
      const text=String(values.get('text'+i)||'').trim()
      if(field.required!==false&&!text&&!selected.length)throw Error('Répondez à « '+field.header+' ».')
      lines.push(field.question+'\n'+[...selected.map(e=>e.label),text].filter(Boolean).join('\n'))
      return [field.id,{selected:selected.map(v=>v.value??v.label),text}]
    }))
    return nativeConfirmation({...source,id:q.request_id,kind:'answer',revision:q.revision,answers},lines.join('\n\n'))
  })
}
async function questions(container,source){
  try{
    const requests=await api.questions(source)
    if(!container.isConnected||!requests.length){container.replaceChildren();return}
    const title=source.key?'Questions de l’agent':'Questions adressées à ce bureau'
    container.innerHTML='<h3>'+title+'</h3>'+note(source.key?'Ces demandes viennent de la session de cet agent. Vérifiez le sujet avant de répondre.':'Vérifiez le sujet de la mission avant de choisir une reprise.')+
      requests.map(q=>'<button type="button" class="hit question" '+(!q.can_respond?'disabled':'')+' data-tip="Voir le texte et les choix de la question en attente.">'+icon('MessageCircleQuestion')+
        '<span class="grow"><strong>'+esc(q.questions?.[0]?.header||'Question')+'</strong><small>'+
        esc(q.can_respond?q.questions?.[0]?.question:'Session absente ou demande expirée')+'</small></span></button>').join('')
    all('.question',container).forEach((el,i)=>{el.onclick=()=>questionForm(requests[i],source)})
  }catch(e){container.innerHTML=errorHtml(e)}
}
function quotaChange(kind){
  if(!kind)return ''
  return ({connection_relaxed:'Choix de compte élargi',machine_relaxed:'Choix de machine élargi',
    provider_or_model_switched:'Fournisseur ou modèle remplacé'})[kind]||'Changement signalé par Bridget'
}
function recoveryDetails(c){
  if(!Number.isSafeInteger(c?.messages)||c.messages<1)return ''
  const count=(n,label)=>n+' '+label+(n>1?'s':'')
  const scope=[count(c.messages,'message')]
  if(c.shortened)scope.push(count(c.shortened,'abrégé'))
  if(c.older)scope.push('échanges plus anciens omis')
  const journal=[]
  if(c.incomplete)journal.push('Journal incomplet')
  if(c.tools)journal.push(count(c.tools,'appel')+(c.failed?', dont '+c.failed+' en échec':''))
  if(c.accepted)journal.push(count(c.accepted,'accord'))
  if(c.declined)journal.push(c.declined+' refus')
  return row('Contexte préparé',scope.join(' · '))+row('Historique des actions',journal.join(' · '))
}
function details(j){
  const {details:d,payload:b}=j
  const who=j.kind==='delegate'?'Sous-agent':b.name
  const direct=j.kind==='message'&&j.phase==='finished'
  const expired=j.phase==='decision'&&d.pending?.length&&d.pending.every(r=>deadlinePassed(r.deadline_at))
  const orphan=j.kind==='message'&&j.phase==='failed'&&['orphelin','orphaned'].includes(d.receipt)
  const state=expired?'Décision à vérifier':orphan?'Remise impossible':storedOnly(j)?'Conservé sans réveil':direct?'Réponse reçue':d.notWritten?'Non transmis':verdicts[j.phase]||'État à vérifier'
  const explanation=expired?'':orphan?'Vérifiez le destinataire dans le répertoire avant de le recontacter.':storedOnly(j)?'Ce message a été conservé sans réveiller l’agent. La lecture reste à confirmer.':direct?'Ce reçu confirme une réponse au message. Seul le reçu d’une mission atteste sa fin.':explain[j.phase]
  return '<div class="receiptState"><span class="status '+esc(j.phase)+'">'+esc(state)+'</span>'+
    (explanation?note(explanation):'')+(d.reason||d.error?errorHtml(d.reason||d.error):'')+'</div>'+
    '<div class="summaryBox"><h3>Demande</h3><p class="verbatim">'+esc(b.question||'Pièce jointe')+'</p></div>'+
    '<div>'+row('Destinataire',who)+row('Envoi',stamp(j.started))+row(direct?'Réception':'Fin observée',stamp(j.ended))+
    recoveryDetails(b.coverage)+
    (b.reference?row('Référence Kairn',b.reference.project_id+' / '+b.reference.item_id):'')+
    row('Durée mesurée par Bridget',d.duration!=null?duration(d.duration*1000):'')+
    row('Tour de travail',d.round?String(d.round):'')+
    row('Journal des opérations',d.journalUnavailable?'Lecture indisponible. Les opérations déjà reçues sont conservées.':
      d.journalGap?'Il manque des entrées dans le journal conservé.':d.journalPending?'Lecture interrompue après la dernière opération affichée.':'')+
    row('Moteur',d.engine?engineName(d.engine):'')+row('Modèle',d.model&&modelLabel(d.model))+row('Effort',effortName(d.effort))+row('Machine',d.machine&&displayMachine(d.machine))+
    row('Abonnement demandé',j.kind==='local'||j.kind==='message'?'':b.options?.account?accountName({label:b.options.account}):'Automatique')+
    row('Changement signalé',quotaChange(d.switched))+
    row('Dossier',b.workspace==='worktree'?'Isolé avec Git':b.workspace==='shared'?'Partagé':'')+
    row('Révision de départ',b.base?.slice(0,12))+row('Repli signalé',d.fallback?'Oui':'')+
    row('Poursuite',d.available?'Possible selon Bridget':'')+'</div>'+
    (d.quota?note(d.quota):'')+
    (d.actionReceipt?.text?(d.actionReceipt.problem?errorHtml(d.actionReceipt.text):note(d.actionReceipt.text)):'')+
    (j.result?button('result','MessageSquareText','Retrouver la réponse','Revenir au message reçu dans ce fil.','outlined',j.result):'')+
    '<div class="line wrap">'+button('copyReceipt','Copy','Copier les références','Copier la clé de demande et les références confirmées pour un diagnostic.','small',j.key)+
    (j.kind!=='local'&&!done(j)?button('inspect','RefreshCw','Vérifier','Relire le reçu sans nouvelle demande.','small outlined',j.key):'')+'</div>'+
    (j.phase==='unknown'&&j.kind!=='delegate'?
      note('Pour un autre travail, ouvrez un fil vide. Cette demande reste suivie ici.')+
      button('new','SquarePen','Ouvrir un autre fil','Ouvrir un fil vide avec le même agent. Aucun message ne sera transmis.','small outlined',b.target):'')+
    (!done(j)&&j.task?'<div class="line wrap">'+(j.child?button('guide','MessageCircle','Préciser la consigne','Adresser une précision à l’agent chargé de cette mission.','small outlined',j.key):'')+
    button('cancelWork','Square','Arrêter','Demander un arrêt explicite puis attendre son reçu.','small danger',j.key)+'</div>':'')
}
function formatTimingMs(ms){
  if(!Number.isFinite(ms)||ms<0)return ''
  if(ms<0.5)return '< 1 ms'
  if(ms<1000)return Math.round(ms)+' ms'
  return (ms/1000).toFixed(ms<10000?2:1).replace('.',',')+' s'
}
function renderRayonX(j,diag){
  const live=diag?.job
  const stationName=diag?.station&&displayMachine(diag.station)||current?.label||'Ce poste'
  const summary=diag?.summary
  if(!live){
    const observedMs=j.ended&&j.started?Math.max(0,j.ended-j.started):null
    return '<div class="rayonxBody">'+
      note('Ce travail est antérieur à l’ouverture actuelle du service sur '+stationName+'. Les repères enregistrés du reçu restent disponibles.')+
      row('Poste du fil',stationName)+
      (observedMs!=null?row('Durée totale observée',formatTimingMs(observedMs)):'')+
      (summary?.rpcCount>0?row('Réactivité actuelle du poste',formatTimingMs(summary.rpcP50Ms)+' (médiane)'):'')+
      '</div>'
  }
  return '<div class="rayonxBody">'+
    row('Poste mesuré',stationName)+
    (live.admissionMs!=null?row('Admission par le service',formatTimingMs(live.admissionMs)):'')+
    (live.ttftMs!=null?row('Délai avant premier retour',formatTimingMs(live.ttftMs)):'')+
    (live.totalMs!=null?row('Durée totale mesurée',formatTimingMs(live.totalMs)):'')+
    (live.chunkCount>0?row('Morceaux reçus en direct',String(live.chunkCount)):'')+
    (live.inspectCount>0?row('Contrôles de reçu',live.inspectCount+(live.lastInspectMs?' · dernier en '+formatTimingMs(live.lastInspectMs):'')):'')+
    (summary?.rpcCount>0?row('Commandes locales (médiane)',formatTimingMs(summary.rpcP50Ms)+' · P95 '+formatTimingMs(summary.rpcP95Ms)):'')+
    (summary?.peerCount>0?row('Liaison inter-postes (médiane)',formatTimingMs(summary.peerP50Ms)):'')+
    '</div>'
}
async function receipts({host,t,p,f}){
  const [j,diag]=await Promise.all([
    api.receipt({key:t.id}),
    api.diagnostics?.({key:t.id,limit:20}).catch(()=>null)
  ])
  if(!j||j.thread!==f?.id||j.project!==p.id)throw Error('Ouvrez le fil auquel appartient ce reçu.')
  const rayonx='<details class="record rayonxBox"><summary>'+icon('Activity',15)+'<span>Rayon X : délais et étapes</span></summary>'+
    renderRayonX(j,diag)+'</details>'
  host.innerHTML=heading('Reçu du travail','Actualiser les données enregistrées. Utilisez Vérifier pour interroger Bridget.')+
    permissions(j)+'<div class="questionList"></div>'+details(j)+rayonx+workLink(j)
  const rxDetails=$('.rayonxBox',host)
  if(rxDetails)rxDetails.addEventListener('toggle',()=>{
    if(rxDetails.open)rxDetails.scrollIntoView({block:'nearest',behavior:'smooth'})
  })
  const permission=async el=>{
    const r=j.details.pending[Number(el.dataset.id)]
    if(!r||deadlinePassed(r.deadline_at))throw Error('Cette demande a expiré. Vérifiez le reçu avant de décider.')
    const h=list(j.details.human).find(v=>v.request===r.request_id)
    const choice=el.dataset.act==='allow'?'accept':'decline'
    if(h){
      const f=h.facts||{}
      const effects=['Exécution · '+yes(f.effects?.command),'Écriture · '+yes(f.effects?.file_write),'Réseau · '+yes(f.effects?.network)]
      return nativeConfirmation({key:j.key,kind:'permission',id:h.id,choice,shown:{request:h.request,facts:h.facts}},
        (choice==='accept'?'Autoriser une seule fois':'Refuser')+'\n'+
        [r.summary,f.command,f.cwd,...list(f.paths_cited),...effects].filter(Boolean).join('\n'))
    }
    if(choice!=='decline')throw Error('Preuves insuffisantes pour cette décision.')
    formDialog('Refuser cette demande ?',note(r.summary),'Refuser',()=>go('intervene',{key:j.key,operation:'respond',args:{id:r.request_id,decision:'decline'}}))
  }
  for(const el of all('[data-act=allow],[data-act=decline]',host)){
    el.onclick=event=>{event.stopPropagation();permission(el).catch(fail)}
  }
  if(j.kind!=='local'&&enabled('bridget',p)&&(j.child||j.payload.address)&&!done(j))await questions($('.questionList',host),{key:j.key})
}

function messageRow(entry,p,f){
  const who=s.agents.find(a=>a.project===p.id&&a.address===entry.payload.from)
  const name=who?.name||entry.payload.name||'Expéditeur non rattaché'
  return '<details class="record"><summary>'+(entry.payload.urgent?
    '<span role="img" aria-label="Urgent" data-tip="Urgent · Signalé par l’expéditeur">'+icon('ArrowUp')+'</span>':icon('Mail'))+'<span>'+esc(name)+'</span><time>'+esc(stamp(entry.time))+'</time></summary>'+
    '<p class="verbatim">'+esc(entry.payload.text)+'</p>'+
    (f?button('attachIncoming','Link','Classer dans ce fil','Associer le message à la conversation ouverte. Ce classement ne confirme pas la fin d’une mission.','small outlined',entry.id):note('Ouvrez une conversation de ce projet pour y rattacher le message.'))+'</details>'
}
// Une seule décision par poste, pour tous ses projets.
function launchAccess(choice='full'){
  const full=choice!=='off'
  return nativeConfirmation({kind:'access',choice:full?'full':'off'},full?
    'Les agents lancés depuis Bridget Desktop pourront modifier les fichiers, lancer des commandes et utiliser le réseau sans demander.\n\nCet accord vaut pour tous vos projets sur ce poste. Vous pourrez le retirer dans Paramètres.':
    'Bridget Desktop ne pourra plus lancer d’agent sur ce poste. Les travaux déjà commencés ne sont pas arrêtés.')
}
// Promotion au clic droit : « ce projet » par défaut, confirmation au clavier.
async function chooseRole(value){
  const [id,choice='project']=value.split(':')
  const a=s.agents.find(row=>row.id===id)
  if(!a)throw Error('Cet agent n’est plus dans la colonne.')
  const text=choice==='revoke'?['Retirer le rôle de conseiller à « '+a.name+' »','Il ne pourra plus réorienter ni arrêter les autres agents. Ses conversations et son travail continuent.']:
    ['Nommer « '+a.name+' » conseiller'+(choice==='all'?' pour tous les projets':' pour ce projet'),
      'Il pourra écrire aux autres agents en plein travail, les réorienter et les arrêter, en votre nom.',
      'Il ne pourra nommer personne ni élargir des droits. Vous pouvez retirer ce rôle à tout moment par un clic droit.']
  return nativeConfirmation({kind:'advisor',project:a.project,agent:id,choice},text.join('\n\n'))
}
async function transferMaintainer(id){
  const a=s.agents.find(row=>row.id===id)
  if(!a)throw Error('Cet agent n’est plus dans la colonne.')
  const shown=await api.maintainer({id})
  return nativeConfirmation({kind:'maintainer',project:a.project,agent:id,choice:'transfer',shown,generation:shown.generation},
    'Retirer les droits de maintenance à « '+shown.fromName+' » et les attribuer à « '+a.name+' ».\n\n'+
    'Le périmètre et le mandat de maintenance sont conservés. Confirmez-vous ce transfert ?')
}
function contact(p,address){
  return address&&s.agents.find(a=>a.project===p.id&&a.address===address)
}
// Les anciens postes créent un fil à chaque appel de newThread, même
// pour une simple consultation. Chercher dans la liste en lecture seule.
async function directThread(record){
  let offset=0,latest
  do{
    const page=await api.list({agent:record.id,project:record.project,archived:false,offset})
    for(const f of page.rows){
      if(f.agent!==record.id||f.target!==record.id||f.project!==record.project||f.archived)continue
      if(f.id===record.latest)return f.id
      if(!latest||f.updated>latest.updated)latest=f
    }
    offset=page.next
  }while(offset!=null)
  return latest?.id
}
const attaching=new Map()
async function attachChild(p,entry,groupId){
  const key=JSON.stringify([current?.id,p.id,entry.address])
  if(attaching.has(key))return attaching.get(key)
  const pending=openContact(p,entry,groupId,true)
  attaching.set(key,pending)
  try{return await pending}finally{attaching.delete(key)}
}
async function openContact(p,entry,groupId,aside=false){
  if(!aside&&p.id!==s.p?.id)throw Error('Le projet a changé. Rouvrez le répertoire.')
  const linked=contact(p,entry.address)
  const a=linked||await api.agent({project:p.id,data:{kind:'contact',name:entry.name,address:entry.address,external:entry.external,
    groupId,lifetime:entry.persistent?'persistent':'temporary'}})
  if(!linked)await go('refresh')
  if(!aside)return go('agent',a.id)
  const record=agent(a.id)
  if(!record||record.project!==p.id||record.address!==entry.address)throw Error('Rouvrez le sous-agent depuis son projet.')
  const direct=await directThread(record)
  return direct||(await api.newThread({agent:a.id,childAddress:entry.address})).id
}
async function directory({host,p,f}){
  if(!enabled('bridget',p))throw Error('La liaison Bridget est coupée pour ce projet.')
  const [roster,inbox]=await Promise.allSettled([api.directory({id:p.id,all:true}),api.inbox({id:p.id})])
  host.innerHTML=heading('Répertoire Bridget','Bridget indique les agents annoncés et leur projet. Le rattachement ne donne aucun droit d’envoi supplémentaire.')+
    ('<div class="line wrap">'+(remote()?'':button('serviceView','List','Journal complet','Ouvrir les missions et les graphes dans le Bureau.','small outlined','activity'))+
      (api.archiveList?button('archiveList','History','Récupérer des conversations','Choisir des agents et leurs échanges dans les archives du poste.','small outlined',p.id):'')+
      button('newAgent','UserRoundPlus','Ajouter','Rattacher un agent ou préparer un nouveau profil dans ce projet.','small outlined',p.id)+'</div>')+
   '<div class="questionList"></div>'+
    (inbox.value?.length?'<h3>Messages à classer</h3>'+note('Aucun fil d’origine n’a pu être confirmé.')+
      inbox.value.map(m=>messageRow(m,p,f)).join(''):inbox.reason?errorHtml(inbox.reason):'')+
    (roster.reason?errorHtml(roster.reason):!roster.value.length?empty('Aucun agent annoncé pour ce dossier'):
      '<div class="line wrap"><select aria-label="Projets des agents" class="textBox projectsFilter"><option value="all">Tous les projets</option><option value="here">Ce projet</option></select></div>'+
      '<input type="search" class="textBox" aria-label="Filtrer les agents" placeholder="Nom, projet, moteur ou machine"><div class="roster"></div>')
  const field=$('input',host)
  if(field){
    const show=()=>{
      const here=$('.projectsFilter',host).value==='here'
      const rows=roster.value
      const filter=fold(field.value)
      $('.roster',host).innerHTML=rows.map((entry,i)=>{
        if(here&&entry.external||!fold([entry.name,entry.type,entry.host,entry.model,entry.root].join(' ')).includes(filter))return ''
        const linked=contact(p,entry.address)
        const readOnly=false
        const hint=(linked?'Ouvrir la conversation de cet agent.':readOnly?'Pour écrire à cet agent, rattachez-le dans l’application sur '+current.label+'.':'Ajouter ce profil à gauche en gardant la session existante. Aucun nouveau lancement.')+
          ' Projet déclaré par Bridget sur '+entry.projectHost+' · '+entry.root
        const tag=readOnly?'div class="hit"':'button class="hit connectProfile" data-index="'+i+'"'
        return '<'+tag+' data-tip="'+esc(hint)+'">'+icon(linked?'MessagesSquare':readOnly?'UserRound':'UserRoundPlus')+
          '<span class="grow"><strong>'+esc(entry.name)+'</strong><small>'+esc([entry.external?entry.root.replace(/\/\.git$/,'').split('/').pop():'Ce projet',entry.host,engineName(entry.type)].filter(Boolean).join(' · '))+'</small></span>'+(readOnly?'</div>':'</button>')
      }).join('')||empty('Aucune correspondance')
      for(const b of all('.connectProfile',host))b.onclick=async()=>{
        b.disabled=true
        const entry=rows[Number(b.dataset.index)]
        try{
          await openContact(p,entry)
        }catch(e){fail(e)}finally{b.disabled=false}
      }
    }
    field.oninput=show
    $('.projectsFilter',host).onchange=show
    show()
  }
  await questions($('.questionList',host),{project:p.id})
}
async function subagent({host,p,t}){
  const found=(await api.subagents({id:p.id})).find(v=>v.id===t.id)
  if(!host.isConnected)return
  const parent=s.agents.find(a=>a.id===found?.agent&&a.project===p.id)
  host.innerHTML=heading(t.label,'Relire les missions actives et le répertoire de ce projet dans Bridget.')
  if(!parent){host.innerHTML+=note('Cette mission n’apparaît plus dans les travaux récents de ce projet. Son résultat reste à vérifier auprès du pilote.');return}
  host.innerHTML+='<div>'+row('Confiée par',found.by||parent.name)+(found.by?row('Dans le fil de',parent.name):'')+row('État',verdicts[found.phase])+row('Machine',found.machine&&displayMachine(found.machine))+row('Modèle',found.model&&modelLabel(found.model))+
    (Number.isFinite(found.age)?row('Depuis',duration(found.age*1000)):'')+'</div>'+
    note('L’agent qui a délégué reçoit le résultat et les décisions de cette mission. Un message direct ouvre un fil séparé.')+
    (found.address?button('openChild','MessageSquareText','Écrire au sous-agent','Rattacher la session existante sans nouvel agent ni message automatique.','primary',parent.id+':'+found.id):'')+
    button('agent','MessagesSquare','Ouvrir le fil de '+parent.name,'Retrouver votre dernier échange avec cet agent.','outlined',parent.id)+
    button('serviceView','List','Journal des missions','Consulter le détail dans le Bureau.','small','activity')
}
// Le nom affiché peut être partagé par plusieurs agents. Ne rattacher
// qu’une adresse vérifiée dans le projet de la mission sélectionnée.
async function childThread(key){
  const local=key.startsWith('job:')
  const [,ref,id]=key.split(':')
  const jobRow=local&&[...s.jobs,...s.recent].find(j=>j.key===ref)
  const owner=agent(local?jobRow?.owner:ref)
  const p=project(owner?.project)
  const row=jobRow||s.children.get(p?.id)?.find(r=>r.id===id&&r.agent===ref)
  if(!p||!row||!enabled('bridget',p))throw Error('Actualisez la liste des missions du projet.')
  let entry,address
  if(local){
    if(row.kind!=='delegate'||row.project!==p.id)throw Error('Cette mission ne correspond plus au projet.')
    if(!row.child||!row.task)return null
    const job=await api.receipt({key:row.key})
    if(job?.kind!=='delegate'||job.child!==row.child||job.task!==row.task||job.thread!==row.thread||job.project!==p.id)
      throw Error('La mission a changé. Relisez son reçu.')
    address=job.child
  }else{
    const matches=(await api.subagents({id:p.id})).filter(a=>a.agent===owner.id&&a.id===row.id)
    if(matches.length!==1)throw Error('Cette mission n’est plus annoncée par Bridget.')
    const fresh=matches[0]
    address=fresh.address||agent(fresh.linked)?.address
    if(address!==(row.address||agent(row.linked)?.address))throw Error('Le sous-agent a changé. Actualisez la liste.')
    if(fresh.address)entry=fresh
  }
  const saved=contact(p,address)
  if(saved?.latest){
    const direct=await directThread(saved)
    if(direct)return direct
  }
  if(local){
    const matches=(await api.directory({id:p.id})).filter(a=>a.address===address)
    if(matches.length!==1)return null
    const check=await api.receipt({key:row.key})
    if(check?.child!==address||check.task!==row.task||check.thread!==row.thread||check.project!==p.id)
      throw Error('La mission a changé. Relisez son reçu.')
    entry=matches[0]
  }
  return entry?attachChild(p,entry,owner.groupId):null
}
let opening=0
async function openDirect(key){
  const ticket=++opening,view=viewEpoch
  const id=await childThread(key)
  if(ticket!==opening||view!==viewEpoch)return
  if(!id){
    if(key.startsWith('job:'))await go('job',key.slice(4))
    else await go('subagent',key.slice(6))
    toast('Aucun fil direct disponible. Vous pouvez consulter les détails de la mission.')
    return
  }
  if(['subagent','receipts'].includes(s.panel?.type))await go('closePanel')
  if(ticket===opening&&view===viewEpoch)await go('open',id)
}
export function startReceipts(){
  document.addEventListener('native',event=>confirmed(event.detail))
  register({
    launchAccess,transferMaintainer,advisor:id=>chooseRole(id),advisorAll:id=>chooseRole(id),advisorEnd:id=>chooseRole(id+':revoke'),
    readProjectQuestions:({container,project})=>questions(container,{project}),
    'paint-receipts':receipts,'paint-directory':directory,'paint-subagent':subagent,
    childThread,openChildThread:openMission,drawMission:ctx=>drawMission(ctx,verdicts),openDirect,
    async missionDialogue(key,el){
      const m=s.mission,proof=m?.data?.dialogue,view=viewEpoch
      if(el.disabled||!proof||m.key!==key||m.query.job!==proof.job)return
      el.disabled=true
      try{
        const f=await api.missionDialogue(proof)
        if(s.mission!==m||viewEpoch!==view)return
        await go('refresh')
        if(s.mission===m&&viewEpoch===view)await go('open',f.id)
      }finally{if(el.isConnected)el.disabled=false}
    },
    moreMission:()=>go('paintOverview',{top:$('#overview').scrollTop,more:true}),
    openChild:id=>openDirect('child:'+id),
    async finishConfirmation(){closeDialog();await go('reload');if(s.panel?.type==='directory')await go('renderPanel')},
    async copyReceipt(key){
      const j=await api.receipt({key})
      const refs=[['Demande',j.key],['Mission',j.task],['Message',j.remoteId],[j.kind==='delegate'?'Sous-agent':'Agent',j.child],['Code',j.details.code]]
      await api.copy({text:refs.filter(([,v])=>v).map(([label,v])=>label+' '+v).join('\n')})
      toast('Références copiées.')
    },
    async result(id){
      let el=$('[data-message="'+Number(id)+'"]')
      while(!el&&s.f?.hasOlder){
        await go('earlier')
        el=$('[data-message="'+Number(id)+'"]')
      }
      if(!el)return toast('La réponse ne se trouve pas dans ce fil.',true)
      if(s.wide)await go('wide')
      el.scrollIntoView({block:'center'})
      el.classList.add('located')
      setTimeout(()=>el.classList.remove('located'),1800)
    },
    attachIncoming(message){
      const f=s.f
      formDialog('Classer le message dans « '+f.title+' » ?',note('Le texte sera visible dans ce fil. Ce classement ne changera aucun reçu de mission.'),'Classer',async()=>{
        await api.attachIncoming({id:f.project,message,thread:f.id})
        await go('reload')
        await go('renderPanel')
      })
    }
  })
}
