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
// Le reçu de la mission peut précéder la première trace du tour.
export function pendingStart(j){
  if(j.kind!=='mission'||j.phase!=='working'||j.details?.waiting)return ''
  if(j.details?.journalUnavailable)return 'Suivi indisponible'
  if(j.details?.turnObserved||j.details?.steps||j.events?.length)return ''
  return 'Démarrage à confirmer'
}
export function messageLabel(j){
  if(storedOnly(j))return 'Terminé'
  const pending=pendingStart(j)
  if(pending)return pending
  if(j.details?.notWritten)return 'Bloqué'
  return Object.hasOwn(statusNames,j.phase)?statusNames[j.phase]:'Bloqué'
}
export function messageCaption(j){
  const d=j.details||{}
  const label=messageLabel(j)
  if(storedOnly(j))return label+' · Conservé sans réveiller l’agent'
  if(d.notWritten)return label+' · Message non transmis'
  if(j.phase==='paused'&&d.quotaWait)return label+(d.replaced?' · Changement de compte':' · Quota épuisé')
  if(j.phase==='accepted'&&String(d.mode||'').startsWith('queued'))return label+' · En file'
  if(!Object.hasOwn(statusNames,j.phase))return label+' · État à vérifier'
  return reasons[j.phase]?label+' · '+reasons[j.phase]:label
}

export function heldCaption(row,control){
  if(row.state==='unknown'||row.note)return 'Bloqué · '+(row.note||'Remise à vérifier')
  if(row.next_choice?.pendingTask)return row.state==='sending'?'Vérification de la session':'En file · Envoi automatique à la fin de la session précédente'
  if(row.state==='sending')return 'Envoi'
  if(control?.requested)return 'Envoi · Arrêt demandé'
  if(control&&row.next_choice?.after===control.id)return 'Envoi · Nouveau modèle après la réponse'
  if(control&&!control.mission&&!control.local&&!control.followed&&!row.next_choice?.after)
    return 'Envoi · Après la réponse, interruption indisponible'
  return control?'':'Envoi · En file'
}
export const localCaption=r=>r.queueFull?'Bloqué · File pleine, en attente d’une place':
  r.review?'Bloqué · Vérifiez le destinataire':
  r.attempted?'Bloqué · Remise à vérifier':'Envoi · Hors connexion'
