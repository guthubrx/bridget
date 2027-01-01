import {messageLabel} from './message-state.mjs'
import { $,all,state as s,api,agent,project,enabled,defaults,esc,avatar,icon,button,select,note,stamp,
  empty,errorHtml,waiting,formDialog,go,register } from './ui.mjs'
import { stations,current } from './client.mjs'
import { provider,modelLabel,rememberQuota } from './picker.mjs'
import { accountName } from './subscriptions.mjs'
import { missionStatus } from './mission.mjs'
import { compact,dimensionLabel,groupButtons,labelOfAgent,labelOfEngine,labelOfMachine,periods,plural,promptTools,reach,stepLabel } from './metrics.mjs'
import { totals } from './stats.mjs'
import { attentionJobs,attentionReason,incidentSummary,reportConflict,blockedDrafts,missionGroups,needsHelp,recent,stage } from './worklist.mjs'

const tabLabels={missions:'Missions',machines:'Machines',incidents:'Incidents'}
const stages={working:'En cours ou en attente',pause:'En pause',ended:'Résultat ou fin signalée',error:'Interrompues',other:'Autres états'}
const axes={project:'Projet',agent:'Agent à l’origine',machine:'Machine',state:'État'}
const line=items=>esc(items.filter(Boolean).join(' · '))
const point=t=>t?stamp(t*1000):''
const frame=(body,extra='')=>'<div class="ovPage ovActivity '+extra+'">'+body+'</div>'
const toolbar=(tabs,actions)=>'<div class="ovTop">'+tabs+'<div class="ovButtons">'+actions+'</div></div>'
const badge=(name,kind='')=>'<span class="status '+kind+'">'+esc(name)+'</span>'
const tools=()=>stations?.tools||stations?.toolsOrigin
const label=(k,v)=>k==='state'?stages[v]:dimensionLabel(s.report,k,v)
const apply=filters=>{
  Object.assign(s.activity,{filters,limit:40})
  return go('paintOverview')
}
function activityFilters(){
  const {filters}=s.activity
  const fields=Object.entries(axes).map(([key,title])=>{
    const values=new Set(s.report.missions.map(m=>key==='state'?stage(m):key==='agent'?m.link?.agent:m[key]).filter(Boolean))
    if(filters[key])values.add(filters[key])
    const choices=Array.from(values,v=>[v,label(key,v)]).sort((a,b)=>a[1].localeCompare(b[1],'fr'))
    return select(key,title,[['','Tous'],...choices],filters[key])
  }).join('')
  formDialog('Filtrer les missions',fields,'Appliquer',values=>
    apply(Object.fromEntries(Object.entries(values).filter(([k,v])=>v&&Object.hasOwn(axes,k)))))
}
const followUp={
  expired:['Autorisation à vérifier','Le délai est dépassé ou sa date est illisible. Vérifiez le reçu avant de décider.'],
  command:['Commande sans nouvelle','Aucune activité observée depuis au moins dix minutes. Vérifiez la dernière commande dans le fil.'],
  quiet:['Sans nouvelle','Aucune activité observée depuis au moins dix minutes. Consultez le journal de la mission.'],
  start:['Démarrage à confirmer','Aucun début de travail observé depuis dix minutes. Vérifiez le reçu avant toute relance.'],
  receipt:['État à confirmer','Le dernier contrôle du reçu a échoué. Vérifiez la liaison avec le poste.'],
  journal:['Suivi incomplet','La lecture du journal a été interrompue. Vérifiez le reçu avant toute relance.'],
  answer:['Réponse attendue','Message remis. La demande date d’au moins dix minutes. Consultez le fil avant de relancer.'],
  delivery:['Remise à confirmer','Le destinataire n’a pas confirmé la réception. Vérifiez le reçu avant de renvoyer le message.']
}
function jobRow(j,attention=false){
  const owner=agent(j.owner)
  const warning=followUp[attentionReason(j)]
  const actions={decision:'Examiner la demande',unknown:'Vérifier le reçu',paused:'Voir la reprise'}
  const summary=j.summary||j.question||'Travail confié'
  const source=[owner?.name,project(j.project)?.name,stamp(j.started)]
  const info=j.phase==='unknown'?'L’envoi n’est pas confirmé. Vérifiez le reçu avant toute nouvelle demande.':
    j.phase==='paused'?'Le travail est conservé. Vérifiez le motif de la pause avant d’intervenir.':
    ''
  return '<article class="ovJob"><div class="ovTop"><div class="ovFlex">'+avatar(owner)+'<span class="ovQuiet">'+line(source)+
    '</span></div>'+(warning?badge(warning[0],'paused'):badge(messageLabel(j),j.phase))+'</div><h3>'+esc(summary)+'</h3>'+
    (j.summary&&j.question?note(j.question):'')+(warning?note(warning[1]):info?note(info):'')+
    '<div class="ovButtons">'+button('jobSource',attention?'ListChecks':'ReceiptText',warning?'Consulter le reçu':actions[j.phase]||'Voir le reçu',
      'Ouvrir la conversation et son reçu sur le poste qui conserve la demande. Aucune réponse ne sera envoyée.',
      'small outlined',j.key)+'</div></article>'
}
function incidentHistory(){
  const recent=incidentSummary(s.alerts).filter(j=>{
    const owner=agent(j.owner)
    return owner?.custody==='active'&&owner.project===j.project
  })
  if(!recent.length||s.offline||s.noTree)return ''
  return '<section class="ovSection"><h3>Bilan des alertes récentes</h3>'+recent.map(j=>
    '<div class="ovStep"><div class="grow"><div class="ovFlex"><strong>'+esc(agent(j.owner).name)+'</strong>'+
    badge(j.label,j.phase==='finished'?'finished':j.phase==='cancelled'?'':'paused')+'</div>'+
    '<div class="ovQuiet">'+line([project(j.project)?.name,stamp(j.ended||j.at),j.next])+'</div></div>'+
    button('jobSource','ReceiptText','Voir le reçu','Consulter le résultat et les faits conservés dans le fil.','small outlined',j.key)+'</div>'
  ).join('')+'</section>'
}
async function jobSource(key){
  const j=s.jobs.find(job=>job.key===key)||incidentSummary(s.alerts).find(job=>job.key===key),owner=agent(j?.owner)
  if(!j||!owner||owner.custody!=='active'||owner.project!==j.project)throw Error('La demande a changé. Actualisez le suivi de ce poste.')
  const record=await api.receipt({key})
  if(record?.thread!==j.thread||record?.project!==j.project||record.key!==key||
    agent(j.owner)?.generation!==owner.generation||agent(j.owner)?.custody!=='active')
    throw Error('Ce reçu ne désigne plus cet échange. Actualisez le suivi.')
  return go('visit',{link:{thread:j.thread,agent:j.owner,generation:owner.generation},receipt:{type:'receipts',id:key}})
}
function missionRow(m,linked,solo){
  const n=totals(m.samples||[])
  const step=stepLabel(m.step)
  const name=step||(m.model?modelLabel(m.model):labelOfEngine(m.engine))
  const subtitle=[m.earlier?'Essai précédent':'',m.machine&&labelOfMachine(m.machine),step&&m.model&&modelLabel(m.model),
    n.count&&compact(n.tokens)+' jetons',point(m.started||m.created||m.measured)]
  const job=linked.get(m.link?.job)
  const conflict=reportConflict(job,m)
  const state=job&&(conflict||attentionReason(job))?job:null
  const warning=state&&followUp[attentionReason(state)]
  const type=stage(m)
  const tag=conflict?badge('États différents','paused'):warning?badge(warning[0],'paused'):state?badge(messageLabel(state),state.phase):badge(missionStatus(m),
    ({pause:'paused',working:'working',ended:'finished',error:'failed'})[type])
  const action=state?button('jobSource','ListChecks',state.phase==='decision'?'Examiner':'Vérifier',
    'Lire la demande et les effets avant toute intervention.','outlined small',state.key):''
  return '<div class="ovStep"><div class="ovDetail">'+provider(m.engine,18)+'<div class="grow">'+
    '<div class="ovFlex"><strong>'+esc(name)+'</strong>'+tag+'</div><div class="ovQuiet">'+line(subtitle)+'</div>'+
    (conflict?note('Le relevé du service et le reçu du poste diffèrent. Actualisez les deux avant toute intervention.'):warning?note(warning[1]):'')+
    (m.depends?.length?'<div class="ovDependency">'+icon('GitMerge',13)+'<span>Après '+esc(m.depends.map(n=>stepLabel(n)||'une autre étape').join(', '))+'</span></div>':'')+'</div></div>'+
    '<div class="ovButtons">'+action+button('missionDetails','ReceiptText','Reçu',
      'Retrouver l’admission, le résultat, les étapes nécessaires et les mesures de ce travail.','small outlined',m.id)+
    (solo||state?'':reach(m))+'</div></div>'
}
function family(members,linked,d){
  const first=members[0],solo=members.length===1
  const owners=new Set(members.map(m=>m.link?.agent))
  const owner=owners.size===1&&agent(first.link?.agent)
  const projects=[...new Set(members.map(m=>m.project).filter(Boolean))]
  const group=d.byGroup.get(first.group)
  const selection=group&&group.length>members.length
  const title=[owner&&labelOfAgent(owner.id),projects.length===1&&projects[0],point(recent(first))]
  if(!title.some(Boolean))title.push('Mission')
  const job=members.find(m=>m.samples?.length)
  const sum=job&&totals(members.flatMap(m=>m.samples||[]))
  const usage=job?button('groupUsage','ChartNoAxesCombined',compact(sum.tokens)+' jetons',
    'Afficher la consommation des missions visibles de ce groupe sur la même période. Chaque mesure compte une fois.',
    'small',first.id):''
  const journal=first.group&&tools()?button('groupLog','Workflow','Groupe complet','Retrouver toutes les étapes du groupe dans le journal du service, y compris les autres tentatives.','small',first.group):''
  return '<article class="ovFamily"><div class="ovTop"><div class="ovFlex">'+(owner?avatar(owner):icon('Network'))+
    '<span class="ovLead">'+line(title)+'</span></div><div class="ovButtons">'+(solo?reach(first):usage)+journal+'</div></div>'+
    (selection?note('Le filtre affiche '+plural(members.length,'mission')+' sur '+group.length+' dans ce groupe.'):'')+
    '<div class="ovBranch">'+members.map(m=>missionRow(m,linked,solo)).join('')+'</div></article>'
}
function missions(d,problem){
  const a=s.activity,filters=a.filters
  const linked=new Map(s.jobs.map(j=>[j.key,j]))
  const others=s.jobs.filter(j=>!d||d.byId.get(j.task)?.link?.job!==j.key)
  const chips=Object.entries(filters).map(([k,v])=>button('removeMissionFilter','X',label(k,v),'Retirer le filtre '+axes[k]+'.','small',k)).join('')
  const local=others.length&&!chips?'<section class="ovSection"><h2>Demandes suivies sur '+esc(current?.label||'ce poste')+'</h2>'+
    others.map(j=>jobRow(j)).join('')+'</section>':''
  if(!d)return local+(problem||'')
  const groups=missionGroups(d.missions,filters)
  const list=groups.slice(0,a.limit)
  a.visible=new Map(list.map(m=>[m[0].id,m]))
  const heading='<div class="ovTop"><div class="ovFlex ovChips">'+(chips||'<h2>Travaux confiés</h2>')+'</div>'+
    button('activityFilters','ListFilter','Filtrer','Choisir un projet, un agent, une machine ou un état.','small outlined')+'</div>'
  return local+'<section class="ovSection">'+heading+
    (d.linksAvailable===false?note('Les échanges du poste sont inaccessibles. Les reçus du service restent consultables.'):'' )+
    (list.length?list.map(m=>family(m,linked,d)).join(''):empty(d.limited?'Détail indisponible':'Aucune mission dans cette sélection',
      d.limited?'Choisissez une période plus courte.':chips?'Retirez un filtre ou changez de période.':'Choisissez une période plus longue.'))+
    (groups.length>list.length?button('moreMissions','ChevronDown','Voir la suite','Charger d’autres travaux sans changer de sélection.','small outlined'):'')+
    '</section>'
}

function machines(data){
  if(!data.machines)return errorHtml('État des machines indisponible. Les machines et les échanges ne sont pas déclarés hors ligne.')
  if(!data.machines.length)return empty('Aucune machine signalée','Vérifiez la liste des postes dans la gestion des machines.')
  return '<section class="ovSection"><div class="ovTop"><h2>Machines d’exécution</h2>'+button('poolLimits','Gauge','Abonnements',
    'Retrouver les réserves partagées entre les machines. Changer de machine ne renouvelle pas un abonnement.','small outlined')+
    '</div>'+note('Disponibilité indiquée par le service le '+point(data.now)+'. Le poste des conversations se choisit dans la barre latérale.')+
    data.machines.map(m=>{
      const ok=m.reachable
      const title=m.id?labelOfMachine(m.id):'Machine non identifiée'
      const disk=Number.isFinite(m.diskFree)?Math.floor(m.diskFree/1073741824).toLocaleString('fr-FR')+' Gio libres':''
      const names=[m.master?'Coordination':'',m.system,m.version&&'Bridget '+m.version,disk]
      return '<div class="ovStep"><div class="ovDetail">'+icon(m.master?'Server':'Monitor',18)+'<div class="grow">'+
        '<div class="ovFlex"><strong>'+esc(title)+'</strong>'+badge(ok===true?'Joignable':ok===false?'Injoignable':'Non vérifié',
          ok===true?'finished':ok===false?'paused':'')+'</div><div class="ovQuiet">'+line(names)+'</div>'+
        (m.engines.length?'<div class="ovEnginesLine">'+m.engines.map(e=>'<span>'+provider(e,14)+esc(labelOfEngine(e))+'</span>').join('')+'</div>':'')+
        '</div></div><div class="ovButtons">'+(m.id?button('machineUsage','ChartNoAxesCombined','Consommation',
          'Voir les mesures de cette machine, même si elle est indisponible maintenant.','small',m.id)+
          button('machineActivity','Network','Missions','Voir les travaux confiés à cette machine et retrouver leurs reçus.','small',m.id)+
          (tools()?button('machineTools','SlidersHorizontal','État et comptes','Vérifier cette machine dans les outils du service.','small outlined',m.id):''):'')+
        '</div></div>'
    }).join('')+'</section>'
}
const closed=i=>['resolved','dismissed'].includes(i.state)
const incidentNames={open:'Ouvert',in_progress:'Pris en charge',fixed_on_main:'À vérifier',resolved:'Résolu',dismissed:'Classé'}
function incidentRow(i){
  const level={blocking:'Blocage',urgent:'Urgent',info:'Information'}[i.severity]
  const text=line([point(i.at),level,i.count>1&&plural(i.count,'signalement')])
  const label=Object.hasOwn(incidentNames,i.state)?incidentNames[i.state]:'État à vérifier'
  return '<div class="ovStep"><div class="ovDetail">'+icon(closed(i)?'CircleCheck':'CircleAlert',18)+'<div class="grow">'+
    '<div class="ovFlex"><strong>'+esc(i.title||'Incident signalé')+'</strong>'+badge(label,closed(i)?'finished':'paused')+'</div>'+
    '<span class="ovQuiet">'+text+'</span></div></div>'+(!closed(i)&&needsHelp(i)?promptTools('actions','Vérifier',
      'Ouvrir les vérifications du service. Retrouver le signalement par son titre avant de prendre une décision.'):'')+'</div>'
}
function incidents(data){
  if(!data.incidents)return errorHtml('Les incidents ne sont pas consultables pour l’instant.')
  const last=data.incidents.filter(closed),active=data.incidents.filter(i=>!closed(i))
  return '<section class="ovSection"><div class="ovTop"><h2>Signalements techniques</h2>'+promptTools('actions','Vérifications du service',
    'Examiner les signalements ouverts, les comptes et les problèmes de connexion.')+'</div>'+
    (active.length?active.map(incidentRow).join(''):note('Aucun signalement ouvert dans le dernier relevé.'))+
    (last.length?'<details class="ovImpacted"><summary>Historique · '+plural(last.length,'signalement')+'</summary>'+
      last.map(incidentRow).join('')+'</details>':'')+'</section>'
}
function drawActivity({data,problem,put}){
  const tab=s.activity.tab
  const actions=tab==='missions'?periods()+promptTools('activity','Journal complet','Rechercher un travail ou suivre une exécution dans le journal du service.'):
    tab==='machines'?promptTools('fleet','Gérer les machines','Voir les diagnostics et les réglages des machines.'):
    promptTools('incidents','Mes demandes au support','Ouvrir les tickets, leurs réponses et le lien avec Kairn.')
  const content=tab==='missions'?missions(data,problem):problem||(tab==='machines'?machines(data):incidents(data))
  put(frame(toolbar(groupButtons('activityTab',tabLabels,tab,'Activité'),actions)+content))
}
export function blockedRow({d,target,options,result,selected}){
  const name=options.account?accountName(selected||{label:options.account}):''
  const text=result.type==='blocked'?'Le compte imposé ne peut pas prendre la suite.':
    result.type==='exhausted'?'Les abonnements compatibles sont épuisés.':'Les choix de ce brouillon sont incompatibles avec les connexions disponibles.'
  return '<article class="ovJob"><div class="ovTop"><div class="ovFlex">'+avatar(target)+'<span class="ovQuiet">'+
    line([labelOfAgent(target.id),d.title])+'</span></div>'+badge('Avant envoi','paused')+'</div><h3>'+esc(text)+'</h3>'+
    '<div class="ovQuiet">'+line([name,options.model&&modelLabel(options.model),options.machine&&labelOfMachine(options.machine)])+'</div>'+
    '<div class="ovButtons">'+button('fixDraft','SquarePen','Revoir cet envoi','Ouvrir le brouillon et le sélecteur. Aucun changement avant votre validation.','small outlined',d.id)+
    (s.screen==='attention'?button('projectLimits','Gauge','Voir les limites','Consulter les abonnements de ce projet.','small',d.project):'')+'</div></article>'
}
// Vérifier les brouillons sans transmettre de texte au service de mesures.
// Lire un seul catalogue par projet, uniquement si ce projet utilise Bridget.
export async function draftChecks({active,refresh,scope,known}){
  const seen=new Set(),hits=[],issues=[]
  const projects=s.projects.filter(p=>(!scope||scope.id===p.id)&&enabled('bridget',p)&&s.agents.some(a=>a.hasDraft&&a.project===p.id))
  for(const p of projects){
    if(!active())return
    try{
      let offset=0,rows
      do{
        const page=await api.list({project:p.id,drafts:true,offset})
        if(!active())return
        if(page.rows.some(d=>!d.options||d.version==null))throw Error('La version du poste ne vérifie pas les brouillons.')
        if(page.rows.length&&!rows){
          rows=scope&&known?known:await api.catalogue({id:p.id,force:refresh})
          if(!active()||!enabled('bridget',project(p.id)))return
          rememberQuota(p,rows)
          if(!rows.length)throw Error('Aucun relevé')
          if(rows.some(r=>r.usageUnavailable||r.stale))issues.push(p.name)
        }
        if(rows)for(const hit of blockedDrafts(page.rows,rows,agent,a=>defaults(a,p))){
          if(!seen.has(hit.d.id))hits.push(hit)
          seen.add(hit.d.id)
        }
        offset=page.next
      }while(offset!=null)
    }catch{issues.push(p.name)}
  }
  return {hits,issues}
}
async function fixDraft(id){
  const entry=s.draftWarnings?.get(id)
  if(!entry)throw Error('Actualisez le suivi pour retrouver ce brouillon.')
  const {d,owner,target}=entry
  return go('visit',{link:{thread:id,agent:owner.id,generation:owner.generation,version:d.version,target:target.id},choose:true})
}

let triageIndex=0,triageBound=false
function mountTriage(area){
  const cards=all('.ovJob',area)
  const bar=$('.triageBar',area)
  if(!bar)return
  if(!cards.length){bar.hidden=true;return}
  bar.hidden=false
  if(triageIndex>=cards.length)triageIndex=0
  const paint=()=>{
    cards.forEach((c,i)=>c.classList.toggle('isTriageActive',i===triageIndex))
    const label=$('.triageCount',bar)
    if(label)label.textContent=(triageIndex+1)+' / '+cards.length+' à traiter'
    cards[triageIndex]?.scrollIntoView({block:'nearest'})
  }
  const openActive=()=>{
    const card=cards[triageIndex]
    const btn=card?.querySelector('.ovButtons button,[data-act="jobSource"],[data-act="fixDraft"]')
    btn?.click()
  }
  bar.onclick=e=>{
    const act=e.target.closest('[data-triage]')?.dataset.triage
    if(act==='prev'){triageIndex=(triageIndex-1+cards.length)%cards.length;paint()}
    else if(act==='next'){triageIndex=(triageIndex+1)%cards.length;paint()}
    else if(act==='open')openActive()
  }
  if(!triageBound){
    triageBound=true
    document.addEventListener('keydown',e=>{
      if(e.defaultPrevented||e.isComposing||s.screen!=='attention'||s.settingsOpen||$('#modal')||$('#popup'))return
      if(e.target?.closest?.('input,textarea,select,[contenteditable=true]')||
        e.key==='Enter'&&e.target?.closest?.('button,a,summary'))return
      const host=$('#overview')
      const liveCards=host?all('.ovJob',host):[]
      if(!liveCards.length)return
      const k=e.key.toLowerCase()
      if(k==='j'||e.key==='ArrowDown'){
        e.preventDefault()
        triageIndex=(triageIndex+1)%liveCards.length
        liveCards.forEach((c,i)=>c.classList.toggle('isTriageActive',i===triageIndex))
        const lbl=$('.triageBar .triageCount',host)
        if(lbl)lbl.textContent=(triageIndex+1)+' / '+liveCards.length+' à traiter'
        liveCards[triageIndex]?.scrollIntoView({block:'nearest'})
      }else if(k==='k'||e.key==='ArrowUp'){
        e.preventDefault()
        triageIndex=(triageIndex-1+liveCards.length)%liveCards.length
        liveCards.forEach((c,i)=>c.classList.toggle('isTriageActive',i===triageIndex))
        const lbl=$('.triageBar .triageCount',host)
        if(lbl)lbl.textContent=(triageIndex+1)+' / '+liveCards.length+' à traiter'
        liveCards[triageIndex]?.scrollIntoView({block:'nearest'})
      }else if(e.key==='Enter'){
        e.preventDefault()
        const btn=liveCards[triageIndex]?.querySelector('.ovButtons button,[data-act="jobSource"],[data-act="fixDraft"]')
        btn?.click()
      }
    })
  }
  paint()
}
async function drawAttention({refresh,active,put,area}){
  s.draftWarnings=null
  const queue=attentionJobs(s.jobs)
  const shortcuts=button('activityHistory','History','Suivi des missions','Retrouver les reçus et les résultats des travaux.','small')+
    promptTools('actions','Vérifications du service','Examiner les contrôles du service, y compris les alertes mises de côté.')
  const title='Demandes sur '+esc(current?.label||'ce poste')
  const intro=toolbar('<h2>'+title+'</h2>',shortcuts)
  const triageBar='<div class="triageBar" hidden role="region" aria-label="Triage rapide">'+
    '<strong class="triageCount"></strong>'+
    '<span class="triageHint">J / K : naviguer · Entrée : ouvrir</span>'+
    '<span class="line">'+
      '<button type="button" class="bt outlined small" data-triage="prev" aria-label="Demande précédente">Précédent</button>'+
      '<button type="button" class="bt outlined small" data-triage="next" aria-label="Demande suivante">Suivant</button>'+
      '<button type="button" class="bt primary small" data-triage="open">Ouvrir</button>'+
    '</span></div>'
  const projects=s.p&&enabled('bridget')&&!s.offline?'<section class="ovSection"><div class="ovTop"><h3>'+esc(s.p.name)+'</h3>'+
    button('readQuestions','MessageCircleQuestion','Questions du projet','Lire les questions adressées à la session de ce projet. Aucun accord ne sera donné.','small outlined',s.p.id)+
    '</div><div class="pendingQuestions" hidden></div></section>':''
  const warning=s.noTree||s.offline?errorHtml('Poste des conversations indisponible. Les demandes en cours ne peuvent pas être vérifiées.'):
    s.jobs.length>=200?note('Aperçu limité aux demandes prioritaires puis aux plus récentes. Vérifiez aussi le journal complet.'):''
  put(frame(intro+triageBar+warning+queue.map(j=>jobRow(j,true)).join('')+'<div class="ovSection pendingChecks">'+
    waiting('Vérification des blocages…')+'</div>'+projects+incidentHistory(),'ovAttention'))
  mountTriage(area)
  const results=await Promise.allSettled([
    !s.offline&&!s.noTree?draftChecks({refresh,active}):null,
    stations?.measurements?go('readReport',{fleet:true,refresh}):null
  ])
  if(!active())return
  const host=$('.pendingChecks',area)
  const {hits=[],issues=[]}=results[0].value||{}
  s.draftWarnings=new Map(hits.map(r=>[r.d.id,r]))
  const incidents=results[1].value?.incidents?.filter(needsHelp)||[]
  s.pendingIssues={count:hits.length+incidents.length,at:Date.now()}
  await go('refreshNav')
  const partial=results[0].status==='rejected'?note('La vérification des brouillons a échoué.'):
    issues.length?note('Relevé de quotas incomplet pour '+[...new Set(issues)].join(', ')+'.'):''
  const service=stations?.measurements&&!results[1].value?.incidents?note('Les signalements du service ne sont pas disponibles.'):''
  const nothing=queue.length===0&&!hits.length&&!incidents.length&&!warning
  host.innerHTML=hits.map(blockedRow).join('')+
    (incidents.length?'<h3>Intervention demandée par le service</h3>'+incidents.map(incidentRow).join(''):'')+
    (nothing?empty('Aucune décision signalée',partial||service?'Certaines vérifications restent indisponibles.':
      'Les travaux en cours et les résultats restent dans Activité.'):'' )+partial+service
  host.hidden=!host.innerHTML
  mountTriage(area)
}
export function startActivity(){
  register({
    drawActivity,drawAttention,activityFilters,jobSource,fixDraft,
    async readQuestions(id){
      const host=$('.pendingQuestions')
      if(!host||s.p?.id!==id||!enabled('bridget')||s.offline)return
      host.hidden=false
      host.innerHTML=waiting('Consultation du projet…')
      await go('readProjectQuestions',{container:host,project:id})
      if(host.isConnected&&!host.childElementCount)host.innerHTML=note('Aucune question adressée à cette session.')
    },
    activityTab(tab){s.activity.tab=tab;return go('paintOverview')},
    activityHistory(){s.activity.tab='missions';return go('destination','activity')},
    moreMissions(){s.activity.limit+=40;return go('paintOverview',{top:$('#overview').scrollTop})},
    removeMissionFilter(key){delete s.activity.filters[key];return apply(s.activity.filters)},
    groupLog:graph=>go('manage',{view:'activity',graph}),
    groupUsage(id){
      const rows=s.activity.visible?.get(id)
      if(!rows||rows.some(m=>s.report?.byId.get(m.id)!==m))throw Error('La période a changé. Actualisez le suivi.')
      return go('showConsumption',rows.map(m=>m.id))
    },
    machineTools:sub=>go('manage',{view:'fleet',sub}),
    machineActivity(machine){
      s.activity.tab='missions'
      return apply({machine})
    },
    machineUsage(machine){
      Object.assign(s.usage,{filters:{machine},day:'',tab:'tokens',group:'model',limit:12})
      return go('destination','usage')
    },
    poolLimits:()=>go('projectLimits','all'),
    projectLimits(id){
      Object.assign(s.usage,{scope:id,tab:'limits'})
      return go('destination','usage')
    }
  })
}
