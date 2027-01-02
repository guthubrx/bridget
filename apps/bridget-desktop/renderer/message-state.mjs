import {deadlinePassed} from './worklist.mjs'

// Le temps écoulé depuis la demande ne prouve pas une activité du moteur.
export const progressDelay=180000
export function lastProgress(j,now){
  let at=j.started
  for(const e of j.events||[])if(e.time>at&&e.time<=now)at=e.time
  const last=j.details?.lastActivity
  return last>at&&last<=now?last:at
}
export function watchLabel(j){
  if(j.kind!=='mission'||!['working','accepted'].includes(j.phase)||j.details?.waiting)return ''
  switch(j.details?.watch?.kind){
    case 'receipt':return 'État à confirmer'
    case 'journal':return 'Suivi indisponible'
    case 'start':return 'Démarrage à confirmer'
    case 'quiet':return 'Sans nouvelle'
    default:return ''
  }
}
// Le reçu conserve la phase exacte. La vue ne pilote aucune transition.
export const statusNames=Object.freeze({
  prepared:'Envoi',emitted:'Envoi',accepted:'Envoi',delivered:'Envoi',
  working:'En cours',finished:'Terminé',cancelled:'Terminé',
  unknown:'Bloqué',decision:'Bloqué',paused:'Bloqué',failed:'Bloqué',refused:'Bloqué'
})
const reasons={
  delivered:'Réponse attendue',
  unknown:'Vérifiez la remise avant de renvoyer',decision:'Décision attendue',
  paused:'Travail suspendu',failed:'Travail interrompu',refused:'Demande refusée',
  cancelled:'Annulé'
}
export const storedOnly=j=>j.phase==='delivered'&&Boolean(j.storedOnly||j.details?.receipt==='stored')
// Un reçu de transport ne suffit pas pour annoncer le début du travail.
export function queuedMessage(j){
  return j?.kind==='message'&&j.phase==='accepted'&&!j.details?.turnEnded&&!j.details?.promotionRequested&&!directActivity(j)&&
    ['queued_peer_busy','queued_next_turn','queued_until_turn_end'].includes(j.details?.mode)
}
export function directActivity(j){
  return j.kind==='message'&&['accepted','delivered'].includes(j.phase)&&!storedOnly(j)&&
    !j.details?.notWritten&&!j.details?.turnEnded&&Boolean(j.details?.turnObserved||j.details?.steps)
}
// Le reçu de la mission peut précéder la première trace du tour.
export function pendingStart(j){
  if(j.kind!=='mission'||j.phase!=='working'||j.details?.waiting)return ''
  if(j.details?.journalUnavailable)return 'Suivi indisponible'
  if(j.details?.turnObserved||j.details?.steps||j.events?.length)return ''
  const source=j.details?.collective
  if(source?.state==='active')return source.name?'Travaille pour '+source.name+(source.collective?' · Fil collectif':''):'Échange entre agents en cours'
  return 'Démarrage à confirmer'
}
export const waitingLabel=j=>j.details?.receipt==='waiting_for_children'?'Sous-agents en cours':'Finalisation de la mission'
export function messageLabel(j){
  if(storedOnly(j))return 'Terminé'
  if(j.phase==='paused'&&j.details?.stopPending)return 'Arrêt à confirmer'
  if(j.waitingForChildren)return 'Attend ses sous-agents'
  if(directActivity(j))return 'En cours'
  if(j.kind==='mission'&&j.phase==='working'&&j.details?.waiting)return waitingLabel(j)
  if(j.details?.collective?.state==='active'&&pendingStart(j)&&!j.details.journalUnavailable&&
    (!watchLabel(j)||j.details.watch?.kind==='start'))return 'En file'
  const pending=watchLabel(j)||pendingStart(j)
  if(pending)return pending
  if(j.details?.notWritten)return 'Bloqué'
  return Object.hasOwn(statusNames,j.phase)?statusNames[j.phase]:'Bloqué'
}
export function messageCaption(j){
  const d=j.details||{}
  const label=messageLabel(j)
  if(storedOnly(j))return label+' · Conservé sans réveiller l’agent'
  if(d.notWritten)return label+' · Message non transmis'
  if(j.phase==='decision'&&d.pending?.length&&d.pending.every(r=>deadlinePassed(r.deadline_at)))return label+' · Délai à vérifier'
  if(directActivity(j)||j.phase==='paused'&&d.stopPending)return label
  if(j.kind==='message'){
    if(j.phase==='prepared')return 'Enregistré sur ce poste'
    if(j.phase==='emitted')return 'Transmission en cours'
    if(j.phase==='accepted'&&['accepted','in_flight','en_vol'].includes(d.receipt)&&!String(d.mode||'').startsWith('queued')&&!d.turnEnded)return 'Pris en charge · Remise à confirmer'
  }
  if(j.kind==='message'&&['accepted','delivered'].includes(j.phase)){
    if(d.turnEnded)return 'Tour terminé · Réponse attendue'
    if(j.phase==='delivered')return 'Remis · Réponse attendue'
  }
  if(j.phase==='paused'&&d.quotaWait){
    if(d.replaced)return label+' · Changement de compte'
    const at=new Date(d.resumesAt*1000)
    return label+' · Quota épuisé'+(at.getTime()>Date.now()?' · Reprise prévue le '+
      at.toLocaleString('fr-FR',{day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'}):'')
  }
  if(j.phase==='accepted'&&d.promotionRequested)return 'Priorité demandée · Remise à confirmer'
  if(j.phase==='accepted'&&String(d.mode||'').startsWith('queued'))return label+' · En file'
  if(j.kind==='mission'&&j.phase==='cancelled')return d.stopConfirmed===false?'Arrêt à confirmer':'Arrêt confirmé'
  if(j.kind==='mission'&&j.phase==='accepted')return 'Démarrage en attente'
  if(!Object.hasOwn(statusNames,j.phase))return label+' · État à vérifier'
  return reasons[j.phase]?label+' · '+reasons[j.phase]:label
}

export function heldCaption(row,control){
  if(row.state==='unknown'||row.note)return 'Bloqué · '+(row.note||'Remise à vérifier')
  if(row.next_choice?.pendingTask)return row.state==='sending'?'Vérification de la session':'En file · Envoi automatique à la fin de la session précédente'
  if(row.state==='sending')return 'Envoi'
  if(control?.requested)return 'Envoi · Arrêt demandé'
  if(row.agentMail&&control?.queueOnly)return 'En file · Ce moteur recevra la demande à la fin du tour'
  if(row.agentMail&&row.steer_id)return 'En file · Rappel non transmis, envoi à la fin du tour'
  if(control&&row.next_choice?.after===control.id)return 'Envoi · Nouveau modèle après la réponse'
  if(control&&!control.mission&&!control.local&&!control.followed&&!row.next_choice?.after)
    return 'Envoi · Après la réponse, interruption indisponible'
  return control?'':'Envoi · En file'
}
export const localCaption=r=>r.queueFull?'Bloqué · File pleine, en attente d’une place':
  r.review?'Bloqué · Vérifiez le destinataire':
  r.attempted?'Bloqué · Remise à vérifier':'Envoi · Hors connexion'
