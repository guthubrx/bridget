import { $,state as s,api,esc,button,go,waiting,empty,errorHtml,stamp } from './ui.mjs'
import { browser,stations } from './client.mjs'
import { periods } from './metrics.mjs'
import { renderEfficiencyCockpitPanel,wireEfficiencyCockpitHandlers } from './vendor/efficiency.mjs'

export const canReadEfficiency=()=>stations?.measurements&&(!browser||stations.tools)
const windows=new Map(Object.entries({
  five_hour:'5 h',seven_day:'7 j',seven_day_fable:'Fable · 7 j',seven_day_opus:'Opus · 7 j',
  seven_day_sonnet:'Sonnet · 7 j','gemini-weekly':'Gemini · 7 j','gemini-5h':'Gemini · 5 h',
  '3p-weekly':'Claude/GPT · 7 j','3p-5h':'Claude/GPT · 5 h',monthly:'Mois',mcp_monthly:'MCP · mois'
}))
function windowName(key){
  const found=/^(primary|secondary)\/(300|10080)m$/.exec(key)
  if(found)return (found[1]==='primary'?'Principal':'Secondaire')+' · '+(found[2]==='300'?'5 h':'7 j')
  return windows.get(key)||key.replaceAll('_',' ')
}
function coordination(c){
  if(!c||!Number.isSafeInteger(c.deliveries)||c.deliveries<1)return ''
  const plural=(n,label)=>n.toLocaleString('fr-FR')+' '+label+(n>1?'s':'')
  const compact=c.graphs+c.threads
  const lines=[plural(c.deliveries,'remise')+' · '+plural(c.recipients,'destinataire')]
  if(compact>0)lines.push(compact.toLocaleString('fr-FR')+' avis au format court')
  const details=[c.filtered?'Échantillon des destinataires associés aux tâches sélectionnées.':'Échantillon des remises confirmées.']
  if(compact>0){
    const labels=[]
    if(c.threads)labels.push(plural(c.threads,'alerte')+' de fil')
    if(c.graphs)labels.push(plural(c.graphs,'bilan')+' de missions')
    const bytes=n=>n.toLocaleString('fr-FR')+' octets'
    details.push(labels.join(' et ')+'. Volume simulé des avis seuls, de '+bytes(c.original_bytes)+' à '+bytes(c.projected_bytes)+'.')
  }
  details.push('Sur les 4 096 derniers envois conservés, dans la période choisie. La remise ne garantit pas la lecture. Les jetons facturés ne sont pas connus par message.')
  if(c.partial)details.push('Certains envois sont trop longs ou illisibles et restent hors du calcul.')
  return '<details class="ovCoordination"><summary>Coordination · '+esc(lines.join(' · '))+'</summary><div class="ovQuiet">'+esc(details.join(' '))+'</div></details>'
}
function indicators(root,k,step){
  const format=new Intl.NumberFormat('fr-FR',{maximumFractionDigits:1})
  const percent=n=>Number.isFinite(n)?format.format(n)+' %':'Non mesuré'
  const cost=n=>Number.isFinite(n)?n.toLocaleString('fr-FR',{style:'currency',currency:'USD',currencyDisplay:'narrowSymbol',maximumFractionDigits:4}):''
  const unit={day:'jour',hour:'heure',month:'mois'}[step]
  const rows=[
    ['Tâches réussies',percent(k.useful_yield_pct),k.completed_ok+' réussies · '+k.failed+' en échec · '+k.cancelled+' annulées'],
    ['Tâches par '+unit,format.format(k.throughput_per_step),k.total_tasks+' tâches'+(k.median_duration_secs!=null?' · médiane '+Math.floor(k.median_duration_secs/60)+' min '+k.median_duration_secs%60+' s':'')],
    ['Coût des échecs et annulations',percent(k.waste_pct),cost(k.wasted_api_usd)+(k.completed_ok?' · '+cost(k.total_api_usd/k.completed_ok)+' par réussite':'')],
    ['Part du coût en classe S',k.total_api_usd?percent(k.class_s_cost_pct):'Non chiffrée',percent(k.class_s_task_pct)+' des tâches'],
    ['Recours à une solution de repli',percent(k.fallback_pct),'Choix automatique direct · '+percent(k.autonomy_pct)],
    ['Réussite au premier essai',percent(k.first_pass_pct),k.convergence_steps+' étapes · '+k.signals_count+' signalement'+(k.signals_count>1?'s':'')]
  ]
  root.querySelectorAll('.ua-kpi').forEach((el,i)=>{
    if(rows[i])Array.from(el.children).forEach((node,j)=>{node.textContent=rows[i][j]})
  })
}
const preset=()=>({machine:'all',provider:'all',project:'all'})
export async function drawEfficiency({tabs,area,put,active,refresh}){
  const days=s.period
  const filter=s.usage.efficiency??=preset()
  const step=filter.step||(days===1?'hour':days<=30?'day':'month')
  const efficiency={...filter,step,offset:-new Date().getTimezoneOffset()}
  const title='<div class="ovPage"><div class="ovTop">'+tabs+periods()+'</div>'
  if(!canReadEfficiency())return put(title+empty('Accès au bureau de gestion requis',
    'Ouvrez le Bureau associé à la console de gestion pour consulter les mesures par abonnement.')+'</div>')
  const veil=setTimeout(()=>put(title+waiting('Lecture des tâches et des coûts…')+'</div>'),140)
  const reset=button('efficiencyReset','RotateCcw','Tous les résultats','Retirer les filtres et retrouver le pas par défaut.','small outlined')
  let data
  try{
    data=await api.overview({days,efficiency,refresh})
  }catch(e){
    return put(title+'<div class="ovEmpty">'+errorHtml(e)+button('refreshOverview','RefreshCw','Réessayer',
      'Relire les mesures de cette période.','small outlined')+reset+'</div></div>')
  }finally{clearTimeout(veil)}
  if(!active())return
  const filterBy=(key,value)=>{
    filter[key]=value
    go('paintOverview')
  }
  const anonymous=new Map()
  data={...data,quota_burn:(data.quota_burn||[]).map(q=>{
    let label=q.account_label||''
    if(!label||/[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}/i.test(label)){
      if(!anonymous.has(q.sub_id))anonymous.set(q.sub_id,anonymous.size+1)
      label='Compte sans adresse '+anonymous.get(q.sub_id)
    }
    return {...q,account_label:label,window:windowName(q.window)}
  })}
  let params=s.usage.simParams
  function render(result,problem){
    const panel=renderEfficiencyCockpitPanel({efficiencyData:data,windowDays:days,step,machineFilter:filter.machine,
      providerFilter:filter.provider,projectFilter:filter.project,simParams:params,simResult:result,lang:'fr'})
    put(title+'<div class="ovEfficiency">'+panel+'</div></div>')
    const root=$('.ovEfficiency',area)
    if(!root)return
    const controls=$('.ef-controls-left',root)
    controls.prepend(...root.querySelectorAll(':scope > label'))
    if(Object.keys(preset()).some(key=>filter[key]!=='all'))controls.insertAdjacentHTML('beforeend',reset)
    const adjust=(selector,text)=>{const el=$(selector,root);if(el)el.textContent=text}
    const info='Relevé du '+stamp(data.now*1000)+' · Coûts estimés au tarif des modèles, hors prix des abonnements.'
    $('.ef-controls-bar',root).insertAdjacentHTML('afterend','<div class="ovQuiet">'+esc(info)+'</div>'+coordination(data.coordination))
    if(!data.kpis.total_tasks){
      $('.ef-panel',root).innerHTML='<div class="ovEfficiencyEmpty">'+empty('Aucune tâche sur cette période',
        'Choisissez une autre période ou élargissez les filtres.')+'</div>'
    }else{
      indicators(root,data.kpis,step)
      adjust('.ef-two-col section:nth-child(2) h3','Répartition des tâches et des coûts')
      adjust('.ef-sub-title','Classes par rôle')
      adjust('#efMirrorCard h3','Tâches, taux de réussite et coût')
      adjust('[data-ef-cost-mode=total]','Coût total')
      adjust('[data-ef-cost-mode=unit]','Par tâche réussie')
      adjust('[data-ef-task-mode=outcome]','Par résultat')
      adjust('#efMirrorReadout','Survolez le graphique pour lire le détail de chaque période.')
      adjust('.ef-card:has(#efRunSimBtn) h3','Simuler une autre répartition des tâches')
      adjust('.ef-card:has(#efRunSimBtn) .ef-muted','Estimation sur les '+(data.effective_window_days===1?'dernières 24 heures':data.effective_window_days+' derniers jours')+
        ', sans modifier le routage des prochaines tâches.')
      const quota=$('.ef-two-col .ef-card',root)
      if(quota){
        if(!data.quota_burn?.length)quota.querySelector('.ef-muted')?.remove()
        else quota.querySelector('.ef-card-head').insertAdjacentHTML('afterend',
          '<div class="ovQuiet">Tous les projets et toutes les machines du moteur sélectionné. Les quotas sont partagés.</div>')
      }
      if(problem)$('#efRunSimBtn',root).closest('section').insertAdjacentHTML('beforeend',errorHtml(problem))
      if(!stations.tools&&!stations.toolsOrigin)root.querySelectorAll('[data-ef-open-introspection]').forEach(n=>n.remove())
    }
    wireEfficiencyCockpitHandlers(root,{
      filter:filterBy,onEfficiencyProject:id=>filterBy('project',id),onEfficiencyStep:v=>filterBy('step',v),
      onOpenIntrospection:()=>go('manage',{view:'settings',sub:'introspection'}),
      onUpdateSimParams:p=>{
        params=s.usage.simParams=p
        $('.ef-sim-result',root)?.remove()
      },
      async onRunSimulation(p){
        params=s.usage.simParams=p
        const top=area.scrollTop
        const controls=$('#efRunSimBtn',root).closest('section')
        controls.querySelectorAll('button,input').forEach(el=>{el.disabled=true})
        $('#efRunSimBtn',root).textContent='Calcul…'
        let result,problem
        try{
          result=(await api.overview({days,efficiency,simulation:p})).simulation
        }catch(e){problem=e}
        if(!active()||!root.isConnected)return
        render(result,problem)
        area.scrollTop=top
        $('.ef-sim-result',area)?.scrollIntoView({block:'nearest'})
      }
    })
  }
  render()
}
