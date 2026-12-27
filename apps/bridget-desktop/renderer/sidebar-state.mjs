import {working,waiting} from './turn-states.mjs'

// Le classement est une projection de l'annuaire. Les autres liens restent
// disponibles pour la recherche, la fiche et le glisser-déposer.
export function primaryGroups(labels,links){
  const known=new Set(labels.map(l=>l.id))
  const primary=new Map()
  for(const link of links){
    if(!known.has(link.label))continue
    const current=primary.get(link.agent)
    if(!current||current.source!=='manual'&&link.source==='manual')primary.set(link.agent,link)
  }
  return primary
}

// Le reçu de remise ne dit rien de la fin de l'exécution. Pour les fils
// suivis, seule une réponse complète assortie d'une fin fait foi.
const progress={
  decision:['CircleHelp','Décision attendue','warn'],
  unknown:['CircleHelp','Remise à vérifier','warn'],
  paused:['CirclePause','En pause','warn'],
  prepared:['Clock3','Prêt à envoyer','idle'],
  queued:['Clock3','En attente','idle'],
  emitted:['Send','Envoi en cours','idle'],
  delivered:['MailCheck','Remis à l’agent, réponse attendue','idle'],
  accepted:['Clock3','Demande acceptée, démarrage à confirmer','idle'],
  working:['CircleDashed','Travail en cours','work'],
  finished:['CircleCheck','Réponse terminée','ok'],
  failed:['CircleAlert','Échec','error'],
  refused:['ShieldAlert','Demande refusée','error'],
  cancelled:['CircleStop','Annulé','idle'],
  interrupted:['CircleStop','Travail interrompu','warn'],
  rolled_back:['Undo2','Retour à une étape précédente','idle'],
  partial:['CircleEllipsis','Réponse incomplète','warn']
}

export function threadActivity(agent,jobs=[],offline=false){
  if(offline||agent.custody&&agent.custody!=='active')return null
  if(agent.terminal?.busy)return progress.working
  if(!agent.latest)return null
  const relevant=jobs.filter(j=>j.owner===agent.id&&j.kind!=='delegate'&&j.thread===agent.latest)
  const pending=relevant.find(j=>j.phase==='decision')||relevant[0]
  const m=agent.lastActivity
  if(pending&&!['delivered','accepted'].includes(pending.phase))return progress[pending.phase]||null
  if(!m||m.inherited)return pending?progress[pending.phase]:null
  const status=m.status
  if(working(status)&&!m.ended||waiting(status)&&working(m.beforeQueue))return progress.working
  if(pending)return progress[pending.phase]
  if(m.jobPhase)return m.jobPhase==='finished'&&(!m.result||m.read)?null:progress[m.jobPhase]||null
  if(waiting(status))return progress.queued
  if(['failed','interrupted','cancelled','rolled_back'].includes(status))return progress[status]
  if(m.partial)return progress.partial
  if(m.role==='assistant'&&status==='completed'&&m.ended>0&&!m.read)return progress.finished
  return null
}
