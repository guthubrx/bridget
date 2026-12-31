import { atBottom } from './feed.mjs'
import { $,all,state as s,esc,button,row,note,stamp,dialog,register,go,closeDialog,enabled } from './ui.mjs'
import { stations,browser } from './client.mjs'
import { totals } from './stats.mjs'
import { stage } from './worklist.mjs'
import { modelLabel,effortName,provider } from './picker.mjs'
import { accountName } from './subscriptions.mjs'
import { number,compact,money,plural,proof,reach,labelOfAgent,labelOfMachine,labelOfEngine,describeMission,stepLabel } from './metrics.mjs'

const phases={queued:'En attente',admitted:'Admise',assigned:'Attribuée',starting:'Démarrage',mission_pending:'Remise en attente',running:'En cours',working:'En cours',
  waiting:'En attente',paused:'En pause',result_available:'Résultat disponible',finished:'Terminée',completed:'Terminée',expired:'Expirée',
  cancelled:'Annulée',failed:'Échec',refused:'Refusée',stopped:'Arrêtée'}
export function missionStatus(m){
  const status=stage(m)
  if(m.retained&&status==='other')return 'Relevé conservé'
  if(status==='pause')return m.state==='quota_wait'?'En attente de quota':'En pause'
  if(status==='working'&&m.state==='waiting_for_children')return 'Attend ses sous-agents'
  if(status==='ended'&&!['result_available','completed','finished'].includes(m.state))return 'Fin signalée'
  return Object.hasOwn(phases,m.state)?phases[m.state]:m.retained?'Relevé conservé':'État à vérifier'
}
const time=t=>t?stamp(t*1000):''
const scope=days=>days===1?'24 heures':days+' jours'
function current(m,f=s.f){
  const l=m?.link
  return !!(l&&f&&l.thread===f.id&&l.agent===f.agent&&l.generation===f.generation&&!f.archived&&f.custody==='active')
}
function related(d,m){
  const family=d.byGroup.get(m.group)||[]
  const earlier=family.filter(r=>r.id!==m.id&&r.step===m.step&&r.earlier!==m.earlier)
  const buttons=[]
  for(const name of m.depends||[]){
    const label=stepLabel(name)||'Étape préalable'
    const match=family.filter(r=>r.step===name&&!r.earlier)
    if(match.length===1)buttons.push(button('missionDetails','GitMerge',label+' · '+missionStatus(match[0]),
      'Le reçu du groupe indique cette étape comme prérequis. Voir son détail.','small outlined',match[0].id))
    else buttons.push(note(label+' · reçu non retrouvé sur la période.'))
  }
  return (buttons.length?'<h3>Étapes nécessaires</h3><div class="ovFlex">'+buttons.join('')+'</div>':'')+
    (earlier.length?'<div class="ovFlex">'+earlier.map(p=>button('missionDetails','History',p.earlier?'Tentative précédente':'Tentative actuelle',
      'Retrouver les mesures de cette tentative sans les additionner une seconde fois.','outlined small',p.id)).join('')+'</div>':'')
}
function admission(m){
  const a=m.admission
  if(!a||![a.account,a.machine,a.model,a.effort,a.engine].some(Boolean))return ''
  const label=a.account&&accountName({label:a.account})
  return '<section><h3>Choix à l’admission</h3>'+
    row('Compte',label&&label!=='Compte demandé'?label:'Non communiqué')+
    row('Machine',a.machine&&labelOfMachine(a.machine))+row('Moteur',a.engine&&labelOfEngine(a.engine))+
    row('Modèle',a.model&&modelLabel(a.model))+row('Effort',effortName(a.effort))+
    note('Ce choix vient du reçu d’admission. Après une reprise, le compte utilisé peut avoir changé.')+'</section>'
}
function measurement(m,d){
  const t=totals(m.samples||[])
  if(!t.count)return note('Aucun relevé de jetons pour cette mission sur la période.')
  return '<section><h3>Mesures sur '+scope(d.days)+'</h3>'+row('Jetons traités',number(t.tokens))+row('Coût estimé',money(t.cost))+
    (t.unknown?note(plural(t.unpriced,'jeton')+' sans tarif. Le montant couvre uniquement les modèles chiffrés.'):'')+
    note('Ces mesures portent sur la mission. La réponse de l’agent qui l’a confiée est distincte.')+'</section>'
}
function body(d,m,inline=false){
  const reference=m.tracker&&m.item&&enabled('kairn')&&current(m)&&s.f.kairn?.project===m.tracker&&s.f.kairn?.item===m.item
  const actions=(m.samples?.length?button('missionConsumption','ChartNoAxesCombined','Voir la consommation',
    'Reprendre les mesures de cette mission dans la courbe de la même période.','outlined small',m.id):'')+
    (reference?button('openLinkedItem','Compass','Ouvrir dans Kairn','Le projet et la tâche sont ceux du fil et du reçu.','outlined small'):'')+
    (inline?'':reach(m))
  const place=m.link?.agent?row('Agent à l’origine',labelOfAgent(m.link.agent)):''
  return '<section class="missionReceipt"><div class="ovTop"><strong>'+esc(missionStatus(m))+'</strong>'+
    (m.earlier?'<span class="ovQuiet">Tentative précédente</span>':'')+'</div>'+
    (inline?'':place)+row('Projet',m.project)+row('Étape',stepLabel(m.step))+row('Enregistrée',time(m.created))+
    row('Démarrée',time(m.started))+row('Fin signalée',time(m.ended))+
    (m.retained?note('Le relevé a été conservé. Le dossier d’exécution complet n’est plus disponible sur cette période.'):'')+
    row('Machine',m.machine&&labelOfMachine(m.machine))+row('Moteur',labelOfEngine(m.engine))+
    row('Modèle',m.model&&modelLabel(m.model))+row('Effort',effortName(m.effort))+
    row('Passages',m.round>1?m.round:null)+row('Service',m.speed==='fast'?'Rapide':'')+
    '</section>'+admission(m)+measurement(m,d)+related(d,m)+note(proof(m.link))+
    (actions?'<div class="ovFlex">'+actions+'</div>':'')
}
function missionDetails(id){
  const d=s.report,m=d?.byId.get(id)
  if(!m)throw Error('Cette mission n’est plus sur le relevé. Actualisez la période.')
  const controls=stations?.tools||stations?.toolsOrigin?button('missionTools','ListTree','Journal complet',
    'Ouvrir dans les outils de gestion le journal de la mission si le service le conserve encore.','small',id):''
  dialog('Reçu de mission','<div class="stack">'+body(d,m)+controls+'</div>','wide')
}
function attached(d,f,message){
  return (d?.byThread.get(f?.id)||[]).filter(m=>current(m,f)&&m.link.message&&
    (m.link.job?m.link.job===message.job:d.loaded&&m.link.message===message.id&&
      message.meta?.turn===m.link.turn&&!message.meta?.inherited))
}
export function workLink(j){
  const d=s.report,m=d?.byId.get(j.task)
  if(!current(m)||m.link.job!==j.key)return ''
  const t=totals(m.samples||[])
  return '<div class="stack missionReceipt">'+admission(m)+measurement(m,d)+related(d,m)+
    (t.count?button('missionConsumption','ChartNoAxesCombined','Voir la consommation','Voir ces mesures sur '+scope(d.days)+' dans Consommation.','small outlined',m.id):'')+'</div>'
}
// Un seul repère sur le passage vérifié. Sur une mission du bureau, le
// reçu partagé entre la demande et le résultat se place près du résultat.
export function markWork(){
  const f=s.f,d=s.report,host=$('.feed')
  if(!host)return
  const existing=all('.workMark',host)
  const has=Boolean(f&&d?.byThread.has(f.id))
  if(!existing.length&&!has)return
  const end=atBottom(host)
  for(const el of existing)el.remove()
  if(!has)return
  const pending=new Map(),placed=new Set()
  for(const msg of f.messages.toReversed()){
    if(msg.role!=='assistant'&&msg.role!=='user'&&!msg.meta?.steps)continue
    for(const m of attached(d,f,msg)){
      if(placed.has(m.id))continue
      placed.add(m.id)
      if(!pending.has(msg.id))pending.set(msg.id,[])
      pending.get(msg.id).push(m)
    }
  }
  for(const [id,items] of pending){
    const block=$('[data-message="'+id+'"]',host)
    if(!block)continue
    const t=totals(items.flatMap(m=>m.samples||[]))
    const actions=$('.answerActions',block)
    const native=items.length===1&&items[0].link.job
    if(native&&!actions)continue
    const label=items.length===1?(native?'Reçu':'Reçu de mission'):plural(items.length,'mission')
    const help='Travail confié par cet agent sur '+scope(d.days)+'. '+(t.count?number(t.tokens)+' jetons mesurés. ':'')+
      'Voir les reçus de ces missions. La réponse du pilote est comptée séparément si elle est mesurée.'
    const chip=button(native?'receipt':'workReceipt','ChartNoAxesCombined',label+(t.count?' · '+compact(t.tokens)+' jetons':''),help,'small workMark',native||id)
    if(actions)actions.insertAdjacentHTML('afterbegin',chip)
    else block.insertAdjacentHTML('afterend',chip)
  }
  if(end)host.scrollTop=host.scrollHeight
}

function workItems(id){
  const msg=s.f?.messages.find(m=>m.id===Number(id))
  const items=msg&&attached(s.report,s.f,msg)
  if(!items?.length)throw Error('Le relevé ne désigne plus ce passage. Actualisez la consommation.')
  return items
}
function workReceipt({host,t}){
  const items=workItems(t.id),d=s.report
  const title='<h2>Travail confié</h2>'
  if(items.length===1){host.innerHTML=title+body(d,items[0],true);return}
  const total=totals(items.flatMap(m=>m.samples||[]))
  host.innerHTML=title+note(plural(items.length,'mission')+' sur '+scope(d.days)+'. Chaque mesure est comptée une seule fois.')+
    (total.count?button('allConsumption','ChartNoAxesCombined',number(total.tokens)+' jetons · '+money(total.cost),
      'Voir les mesures des missions de ce passage, avant arrondi.','outlined',t.id):'')+
    items.map(m=>'<button type="button" class="hit missionHit" data-act="missionDetails" data-id="'+esc(m.id)+
      '" data-tip="Voir le reçu, la décision d’admission et la mesure de cette mission.">'+provider(m.engine)+
      '<span class="grow"><strong>'+esc(stepLabel(m.step)||(m.model?modelLabel(m.model):describeMission(m)))+'</strong><small>'+
      esc([m.machine&&labelOfMachine(m.machine),missionStatus(m),m.samples?.length?plural(totals(m.samples).tokens,'jeton'):''].filter(Boolean).join(' · '))+
      '</small></span></button>').join('')
}
let delay
export function prepareWork(){
  clearTimeout(delay)
  const f=s.f
  if(!stations?.measurements||!f||f.archived||f.offline||!f.origin&&!f.jobs.some(j=>j.task))return
  const period=s.period
  if(s.report?.days===period&&Date.now()-s.report.loaded<45000)return
  delay=setTimeout(async()=>{
    if(s.f?.id!==f.id||s.period!==period||s.screen||s.stopping)return
    try{
      await go('readReport')
      if(s.f?.id===f.id&&s.period===period&&!s.screen)markWork()
    }catch{/* L'échec s'affiche dans la destination, sans interrompre le fil. */}
  },400)
}
export function startMissions(){
  register({
    missionDetails,
    workReceipt:id=>go('panel',{type:'measure',id}),
    'paint-measure':workReceipt,
    async missionTools(id){
      closeDialog()
      await go('manage',{view:'activity',task:id})
    },
    openLinkedItem(){closeDialog();return go('panel','kairn')},
    missionConsumption:id=>go('showConsumption',[id]),
    allConsumption:id=>go('showConsumption',workItems(id).map(m=>m.id)),
    async reachMission(id){
      const m=s.report?.byId.get(id)
      if(!m?.link)throw Error('Aucun passage identifié sur le poste sélectionné.')
      await go('visit',{link:m.link,receipt:browser&&innerWidth<=760?null:m.link.job?{type:'receipts',id:m.link.job}:
        m.link.message?{type:'measure',id:String(m.link.message)}:null})
    }
  })
}
