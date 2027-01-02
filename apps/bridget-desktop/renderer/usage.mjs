import { $,state as s,esc,icon,button,go,register,empty,formDialog,select,check,closeDialog,note,stamp } from './ui.mjs'
import { stations } from './client.mjs'
import { canReadEfficiency,drawEfficiency } from './efficiency.mjs'
import { provider } from './picker.mjs'
import { hourly,amount,dimension,totals,split,filtered,series,peak } from './stats.mjs'
import { number,money,share,plural,labelOfEngine,dimensionLabel,periodLabel,groupButtons,periods,reach,describeMission,proof } from './metrics.mjs'
import { chart,tone,wireChart } from './plot.mjs'

const axes={project:'Projet',agent:'Agent à l’origine',provider:'Moteur',machine:'Machine',model:'Modèle'}
const types={input:'Entrée hors cache',read:'Cache lu',write:'Cache écrit',output:'Sortie'}
const help={
  input:'Jetons de la demande transmis sans réutilisation du cache.',
  read:'Jetons déjà traités que le moteur a réutilisés. Ils sont inclus dans le volume traité.',
  write:'Jetons placés en cache pour une nouvelle utilisation.',
  output:'Jetons de sortie communiqués par le moteur, y compris les traitements qu’il y comptabilise.'
}
const same=()=>go('paintOverview',{top:($('.usagePane')||$('#overview')).scrollTop})
const metric=(t,cost)=>cost?money(t.cost):number(t.tokens)
const dollarNote='Estimation en dollars au tarif du modèle et du service. Le détail est réparti avant arrondi à partir du relevé de Bridget. Ce montant ne représente pas une facture.'
function filters(){
  const d=s.report,u=s.usage
  if(!d)return
  const keys=Object.keys(axes),lookups={}
  const fields=keys.map(key=>{
    const choices=new Set(d.samples.map(r=>dimension(d,r,key)))
    if(Object.hasOwn(u.filters,key))choices.add(u.filters[key])
    const values=[...choices].map(x=>[x,dimensionLabel(d,key,x)]).sort((a,b)=>a[1].localeCompare(b[1],'fr'))
    lookups[key]=values
    const ix=values.findIndex(([v])=>v===u.filters[key])
    return select(key,axes[key],[['','Tous'],...values.map(([,label],i)=>[String(i),label])],ix===-1?'':String(ix))
  }).join('')
  formDialog('Filtrer les mesures',fields+
    check('children','Inclure les missions confiées par un sous-agent',!u.filters.excludeChildren,
      'Comprend les missions dont le reçu désigne lui-même une mission parente. Chaque relevé compte une fois.')+
    check('unlinked','Seulement les mesures sans passage identifié',u.filters.unlinked,
      'Le poste ne possède pas de preuve suffisante pour désigner un passage de la conversation.')+
    button('clearUsage','RotateCcw','Retirer tous les filtres','Afficher toute la période, tous agents et tous projets.','textlink'),
  'Appliquer',values=>{
    const next={}
    for(const key of keys)if(values[key]!=='')next[key]=lookups[key][Number(values[key])][0]
    if(!values.children)next.excludeChildren=true
    if(values.unlinked)next.unlinked=true
    if(u.filters.tasks)next.tasks=u.filters.tasks
    Object.assign(u,{filters:next,day:'',limit:12})
    return go('paintOverview')
  })
}
function chips(d,u){
  const values=Object.entries(u.filters)
  const text=(key,value)=>key==='excludeChildren'?'Sans les sous-missions':key==='unlinked'?'Sans passage identifié':
    key==='tasks'?plural(value.length,'mission sélectionnée','missions sélectionnées'):dimensionLabel(d,key,value)
  return values.length?'<div class="ovFlex ovChips">'+values.map(([k,v])=>button('removeUsageFilter','X',text(k,v),
    'Retirer ce filtre'+(axes[k]?' · '+axes[k]:'')+'.','small',k)).join('')+
    (values.length>1?button('clearUsage','','Tout retirer','Retrouver toutes les mesures de la période.','textlink small'):'')+'</div>':''
}
function hero(d,rows,graph,total,chosen,cost){
  const {engines,points}=graph
  const missions=new Set(rows.map(r=>r.task).filter(Boolean))
  const value=metric(total,cost)
  const name=cost?'Coût estimé':'Jetons traités'
  const source=(cost?dollarNote:'Entrée hors cache, cache lu, cache écrit et sortie, d’après les mesures reçues par Bridget. Les réponses sans mesure ne sont pas estimées.')+
    ' Relevé du '+stamp(d.now*1000)+'.'
  const timeRange=periodLabel(d,points[0].key,true)+' au '+periodLabel(d,points.at(-1).key,true)
  const legend=engines.map(t=>'<button type="button" class="ovEngine" data-act="isolateEngine" data-id="'+esc(t.key)+
    '" data-tip="'+esc('Filtrer sur '+labelOfEngine(t.key)+'. '+(share(amount(t,cost),amount(total,cost))||'Part inconnue')+(cost?' du coût chiffré.':' des jetons.'))+'">'+
    '<i class="ovDot '+tone(t.key)+'"></i>'+provider(t.key,16)+'<span>'+esc(labelOfEngine(t.key))+'</span><b>'+esc(metric(t,cost))+'</b></button>').join('')
  const display=cost&&total.cost===null?note('Aucun tarif pour cette sélection. Les volumes restent disponibles.') :chart(d,graph,cost,chosen)
  return '<div class="ovHero"><section class="ovLegend"><div class="ovFlex ovQuiet" data-tip="'+esc(source)+'">'+name+icon('Info',14)+'</div>'+
    '<div class="ovBig '+(value.length>12?'long':'')+'" data-tip="'+esc(source)+'">'+esc(value)+'</div>'+
    '<div class="ovQuiet">'+plural(total.count,'mesure')+(missions.size?' · '+plural(missions.size,'mission'):'')+'</div>'+
    '<div class="ovEngines">'+legend+'</div></section><section class="ovTrend"><div class="ovTop"><h3>'+
    (cost?'Coût estimé':'Jetons')+' par '+(hourly(d)?'heure':'jour')+'</h3>'+
    '<span class="ovQuiet" data-tip="'+esc(timeRange+'. Heures en UTC. Les deux extrémités couvrent une période partielle.')+'">'+
    (hourly(d)?'24 dernières heures':periodLabel(d,points[0].key)+' au '+periodLabel(d,points.at(-1).key))+' · UTC</span></div>'+display+'</section></div>'
}
function insight(d,point,total,cost,chosen){
  if(!point)return ''
  const ratio=share(amount(point,cost),amount(total,cost))
  const parts=split(d,point.items,'task',cost)
  const top=parts[0],job=d.byId.get(top?.key)
  const headline=(chosen?'Sélection du ':'Pic du ')+periodLabel(d,point.key,true)
  const detail=!point.count?'Aucun relevé sur cette plage.':(job?describeMission(job):'Aucune mission attribuable')+' · '+
    metric(top,cost)+' sur '+metric(point,cost)+(cost?'':' jetons')
  return '<section class="ovInsight"><div class="ovPoint">'+icon(chosen?'CalendarDays':'ChartSpline',18)+'</div><div class="grow">'+
    '<strong>'+esc(headline)+'</strong>'+(ratio?'<span class="ovQuiet"> · '+esc(ratio)+' '+(cost?'du coût chiffré':'des jetons')+'</span>':'')+
    '<div class="ovQuiet" data-tip="'+esc(proof(job?.link))+'">'+esc(detail)+'</div></div><div class="ovButtons">'+
    button('pickDay',chosen?'X':'Focus',chosen?'Toute la période':'Isoler',chosen?'Revenir au détail de toute la période.':'Limiter les tableaux à cette date en gardant la courbe de comparaison.',
      'small',chosen?'':point.key)+(job?reach(job)||button('missionDetails','ListChecks','Voir la mission',proof(job.link),'small outlined',job.id):'')+'</div></section>'
}
function breakdown(t,point){
  const entries=Object.entries(types)
  const blocks=entries.map(([key,label],i)=>'<div class="ovType" data-tip="'+esc(help[key])+'"><div class="ovQuiet"><i class="ovDot toneEngine'+i+'"></i>'+
    label+'</div><b>'+number(t[key])+'</b></div>').join('')
  const bar=entries.map(([k],i)=>'<i class="toneEngine'+i+'" style="width:'+(t.tokens?t[k]*100/t.tokens:0)+'%"></i>').join('')
  return '<section class="ovSplit"><div class="ovTop"><h3>Répartition des jetons</h3><span class="ovQuiet">'+number(t.tokens)+(point?' sur la sélection':' au total')+
    '</span></div><div class="ovStrip" aria-hidden="true">'+bar+'</div><div class="ovParts">'+blocks+'</div></section>'
}
function table(d,u,rows,total,cost){
  const modes={model:'Modèles',agent:'Agents',project:'Projets',day:hourly(d)?'Heures':'Jours',task:'Missions'}
  const title={model:'Modèle',agent:'Agent à l’origine',project:'Projet',day:hourly(d)?'Heure UTC':'Date UTC',task:'Travail confié'}
  const sorted=split(d,rows,u.group,cost)
  const values=sorted.slice(0,u.limit).map(t=>{
    const mission=u.group==='task'&&d.byId.get(t.key)
    const value=amount(t,cost),max=amount(total,cost)
    const label=dimensionLabel(d,u.group,t.key)
    const p=t.items[0].provider
    const mark=u.group==='model'?provider(p):icon(({agent:'UserRound',project:'Folder',day:'CalendarDays',task:'Workflow'})[u.group])
    const tip=mission?proof(mission.link):u.group==='task'?'Ces mesures ne désignent pas une mission.':u.group==='day'?'Isoler cette plage.':'Filtrer sur cette ligne et voir les missions.'
    const action=mission?'missionDetails':u.group==='day'?'pickDay':u.group==='task'?'unlinkedDetail':'usageRow'
    return '<button type="button" class="ovRank" data-act="'+action+'" data-id="'+esc(t.key)+'" data-tip="'+esc(label+'. '+tip)+'">'+
      '<span>'+mark+'<span class="ovRankName"><span>'+esc(label)+'</span><i class="'+(u.group==='model'?tone(p):'toneEngine0')+'" style="width:'+
      (max&&value?100*value/max:0)+'%"></i></span></span><span class="ovSecondary">'+esc(metric(t,!cost))+'</span><span class="ovQuiet">'+
      esc(share(value,max))+'</span><b>'+esc(metric(t,cost))+'</b>'+icon('ChevronRight',13)+'</button>'
  }).join('')
  const unknown=rows.filter(r=>!d.byId.get(r.task)?.link?.message)
  const orphan=unknown.length?'<div class="ovFlex ovQuiet">'+icon('Unlink',14)+'Sans passage précis · '+plural(totals(unknown).tokens,'jeton')+' déjà inclus'+
    button('unlinkedDetail','Info','Détail','Voir les raisons et les niveaux de précision disponibles.','textlink small')+'</div>':''
  return '<section class="ovTable"><div class="ovTop">'+groupButtons('usageGroup',modes,u.group,'Répartition')+
    (u.group==='task'?'':button('usageGroup','MessagesSquare','Retrouver les échanges','Afficher les missions de la sélection, puis accéder aux échanges prouvés.','outlined small','task'))+
    '</div><div class="ovRank ovRankHead"><span>'+title[u.group]+'</span><span class="ovSecondary">'+(cost?'Jetons':'Coût estimé')+'</span><span>Part</span><span>'+
    (cost?'Coût estimé':'Jetons')+'</span><i></i></div>'+values+
    (sorted.length>u.limit?button('usageMore','ChevronDown','Voir la suite','Charger d’autres lignes du même relevé.','small'):'')+orphan+'</section>'
}

function analysis(d,u,rows,graph){
  const cost=u.tab==='cost'
  const whole=totals(rows,d)
  const chosen=graph.points.find(p=>p.key===u.day)
  const selected=chosen||peak(graph.points,cost)
  const sample=chosen?.items??rows,subtotal=chosen||whole
  const warnings=[
    d.limited?'Seuls les totaux de la période sont disponibles. Réduisez la durée pour retrouver les missions.':'',
    d.linksAvailable===false?'Le poste des conversations ne répond pas. Les mesures restent disponibles sans lien vers les messages.':'',
    d.duplicate?'Une référence répétée n’a été comptée qu’une fois.':'',
    !rows.length?'':!d.priced?'Tarifs indisponibles pour cette période. Les volumes restent consultables.':
      whole.unknown?plural(whole.unpriced,'jeton')+' sans tarif. Le montant affiché ne couvre que les modèles chiffrés.':'',
    cost&&rows.length?'Estimation en dollars au tarif des moteurs, distincte du prix de vos abonnements.':''
  ].filter(Boolean)
  const info='<footer class="ovTop ovQuiet"><span data-tip="Fenêtre glissante. Les jours et heures de la courbe sont en UTC. L’heure de lecture est celle de votre appareil.">'+
    'Relevé de Bridget · '+esc(stamp(d.now*1000))+'</span></footer>'
  return chips(d,u)+warnings.map(note).join('')+(rows.length?
    hero(d,rows,graph,whole,selected,cost)+insight(d,selected,whole,cost,!!chosen)+
    (sample.length?breakdown(subtotal,chosen)+table(d,u,sample,subtotal,cost):''):
    '<div class="ovEmpty">'+empty('Aucune mesure pour cette sélection',
      'Les réponses sans relevé de jetons ne sont pas estimées. Changez de période ou retirez un filtre.')+'</div>')+info
}
function drawUsage(ctx){
  const {data:d,put,problem,area}=ctx
  const u=s.usage
  const tabs=groupButtons('usageTab',{tokens:'Jetons',cost:'Coût estimé',limits:'Limites',...(canReadEfficiency()||u.tab==='efficiency'?{efficiency:'Efficacité'}:{})},u.tab,'Consommation')
  if(u.tab==='efficiency')return drawEfficiency({...ctx,tabs})
  if(u.tab==='limits')return go('drawLimits',{...ctx,tabs})
  const refresh=!s.screen&&!problem?button('refreshOverview','RefreshCw','','Actualiser les mesures','small'):''
  const tools=refresh+periods()+(d?button('usageFilters','SlidersHorizontal','Filtres','Choisir les projets, agents, moteurs, modèles et machines à compter.','outlined small'):'')
  const rows=d?filtered(d,u.filters):[],graph=d&&series(d,rows)
  put('<div class="ovPage"><div class="ovTop">'+tabs+'<div class="ovFlex">'+tools+'</div></div>'+(problem||analysis(d,u,rows,graph))+'</div>')
  if(d)wireChart(area,d,graph,u.tab==='cost')
}
function reset(){
  closeDialog()
  Object.assign(s.usage,{filters:{},day:'',limit:12,group:'model'})
  return go('paintOverview')
}
export function startUsage(){
  register({
    drawUsage,usageFilters:filters,clearUsage:reset,
    usageTab(tab){
      s.usage.tab=tab
      if(tab==='limits'&&s.usage.scope==null&&stations?.measurements)s.usage.scope='all'
      return go('paintOverview')
    },
    period(id){
      s.period=Number(id)
      s.usage.day=''
      s.activity.limit=40
      return go('paintOverview')
    },
    usageGroup(id){s.usage.group=id;s.usage.limit=12;return same()},
    usageMore(){s.usage.limit+=30;return same()},
    removeUsageFilter(key){delete s.usage.filters[key];return go('paintOverview')},
    isolateEngine(id){
      const f=s.usage.filters
      if(f.provider===id)delete f.provider
      else f.provider=id
      return go('paintOverview')
    },
    usageRow(id){
      const u=s.usage
      u.filters[u.group]=id
      u.group='task'
      u.limit=12
      return same()
    },
    async pickDay(key){
      Object.assign(s.usage,{day:key,limit:12})
      await same()
      const chosen=$('.ovInsight')
      if(chosen){
        chosen.setAttribute('tabindex','-1')
        chosen.focus({preventScroll:true})
        chosen.scrollIntoView({block:'nearest'})
      }
    },
    unlinkedDetail(){
      const u=s.usage
      const rows=filtered(s.report,{...u.filters,unlinked:true,...(u.day?{day:u.day}:{})})
      const threads=rows.filter(r=>s.report.byId.get(r.task)?.link)
      const missions=rows.filter(r=>r.task&&!s.report.byId.get(r.task)?.link)
      const alone=rows.filter(r=>!r.task)
      return formDialog('Mesures sans passage précis',[
        [threads,'Le fil est connu, sans preuve suffisante pour désigner un passage.'],
        [missions,'La mission est connue. Son échange n’a pas été retrouvé sur ce poste.'],
        [alone,'Aucune mission vérifiée. Le relevé du moteur reste inclus dans le total.']
      ].filter(([list])=>list.length).map(([list,text])=>'<div><strong>'+plural(totals(list).tokens,'jeton')+'</strong>'+note(text)+'</div>').join(''),
      'Isoler ces mesures',()=>{
        u.filters.unlinked=true
        u.group='task'
        u.limit=12
        return same()
      })
    },
    efficiencyReset(){delete s.usage.efficiency;return go('paintOverview')},
    showConsumption(tasks){
      Object.assign(s.usage,{filters:{tasks},day:'',limit:12,tab:'tokens',group:'model'})
      closeDialog()
      return go('destination','usage')
    }
  })
}
