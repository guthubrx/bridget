import {messageCaption,storedOnly} from './message-state.mjs'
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
const indicator=(phase,icon,tone)=>[icon,messageCaption({phase}),tone]
const progress={
  decision:indicator('decision','CircleHelp','warn'),
  unknown:indicator('unknown','CircleHelp','warn'),
  paused:indicator('paused','CirclePause','warn'),
  prepared:indicator('prepared','Clock3','idle'),
  queued:['Clock3','Envoi · En file','idle'],
  emitted:indicator('emitted','Send','idle'),
  delivered:indicator('delivered','MailCheck','idle'),
  accepted:indicator('accepted','Clock3','idle'),
  working:indicator('working','CircleDashed','work'),
  finished:indicator('finished','CircleCheck','ok'),
  failed:indicator('failed','CircleAlert','error'),
  refused:indicator('refused','ShieldAlert','error'),
  cancelled:indicator('cancelled','CircleStop','idle'),
  interrupted:['CircleStop','Bloqué · Travail interrompu','warn'],
  rolled_back:['Undo2','Terminé · Annulé dans la source','idle'],
  partial:['CircleEllipsis','Bloqué · Réponse incomplète','warn']
}

export function matchesActivity(states,activity,markedUnread){
  return (!states.has('working')||activity===progress.working)&&
    (!states.has('unread')||markedUnread||activity===progress.finished)&&
    (!states.has('decision')||activity===progress.decision)
}

export function threadActivity(agent,jobs=[],offline=false){
  if(offline||agent.custody&&agent.custody!=='active')return null
  if(agent.terminal?.busy)return progress.working
  if(!agent.latest)return null
  const relevant=jobs.filter(j=>j.owner===agent.id&&j.kind!=='delegate'&&j.thread===agent.latest&&!j.waitingForChildren&&!storedOnly(j))
  const pending=relevant.find(j=>j.phase==='decision')||relevant[0]
  const m=agent.lastActivity
  if(pending?.directActivity)return progress.working
  if(pending&&!['delivered','accepted'].includes(pending.phase))return progress[pending.phase]||null
  if(!m||m.inherited)return pending?progress[pending.phase]:null
  const status=m.status
  const current=waiting(status)?m.beforeQueue:!m.ended&&status
  if(working(current))return ['starting','preparing'].includes(current)?progress.prepared:progress.working
  if(pending)return progress[pending.phase]
  if(m.jobPhase&&!m.storedOnly)return m.jobPhase==='finished'&&(!m.result||m.read)?null:progress[m.jobPhase]||null
  if(waiting(status))return progress.queued
  if(['failed','interrupted','cancelled','rolled_back'].includes(status))return progress[status]
  if(m.partial)return progress.partial
  if(m.role==='assistant'&&status==='completed'&&m.ended>0&&!m.read)return progress.finished
  return null
}

// Même périmètre pour la commande et pour les repères des dossiers repliés.
// Les filtres de la colonne ne changent jamais le contenu d’un dossier.
export function readingScopes(tree){
  const scopes=new Map()
  const byId=rows=>new Map(rows.map(row=>[row.id,row]))
  const agents=byId(tree.agents),projects=byId(tree.projects),groups=byId(tree.groups),labels=byId(tree.labels)
  const primary=primaryGroups(tree.labels,tree.agentLabels)
  for(const a of agents.values()){
    const add=(type,id)=>{
      const key=type+':'+id
      if(!scopes.has(key))scopes.set(key,new Set())
      const scope=scopes.get(key)
      if(scope.has(a.id))return false
      scope.add(a.id)
      return true
    }
    const p=projects.get(a.project)
    if(!p)continue
    add('project',p.id)
    if(p.business_project)add('bp',p.business_project)
    let root=a
    for(let b=a;b&&b.project===p.id&&add('agent',b.id);b=agents.get(b.parent)){
      root=b
      if(b.quick_access)break
      const parent=agents.get(b.parent)
      if(!parent?.latest||Number(parent.snoozedUntil)>Date.now())break
    }
    let g=groups.get(root.groupId)
    while(g&&g.project===p.id&&add('group',g.id))g=groups.get(g.parent)
    if(root.root_order==null){
      let l=labels.get(primary.get(root.id)?.label)
      while(l&&add('label',l.id))l=labels.get(l.parent)
    }
  }
  return scopes
}

// Chaque liste ne contient que les titres réellement voisins. Un projet
// réduit à son unique dépôt garde sa place quand un second dépôt arrive.
export function headingLists({projects,businessProjects=[],groups,headingOrder={}}){
  const lists=new Map()
  const add=(scope,node,kind)=>{
    if(!lists.has(scope))lists.set(scope,[])
    lists.get(scope).push({id:node.id,node,kind})
  }
  const known=new Set(businessProjects.map(b=>b.id))
  for(const p of projects)if(known.has(p.business_project))add('repos:'+p.business_project,p,'project')
  for(const bp of businessProjects)if(lists.has('repos:'+bp.id))add('root',bp,'bp')
  for(const p of projects)if(!known.has(p.business_project))add('root',p,'project')
  for(const g of groups)add('groups:'+g.project+(g.parent?':'+g.parent:''),g,'group')
  for(const [scope,rows] of lists){
    const order=headingOrder?.[scope]
    if(!order)continue
    const rank=new Map(order.map((id,i)=>[id,i]))
    rows.sort((a,b)=>(rank.get(a.id)??order.length)-(rank.get(b.id)??order.length))
  }
  return lists
}

// Les missions en attente ou à vérifier restent visibles avec le travail actif.
export function missionGroups(tasks){
  const active=[],past=[]
  for(const task of tasks){
    if(['finished','failed','refused','cancelled'].includes(task.phase))past.push(task)
    else active.push(task)
  }
  const date=t=>t.created||t.started||0
  past.sort((a,b)=>date(b)-date(a))
  return {visible:active.concat(past.slice(0,3)),older:past.slice(3)}
}
