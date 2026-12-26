import { $,state as s,api,esc,icon,agent,enabled,defaults,button,note,select,waiting,empty,errorHtml,go,register,stamp } from './ui.mjs'
import { stations,browser } from './client.mjs'
import { provider,connections,rememberQuota } from './picker.mjs'
import { accountName,subscriptionSummary,suggestion } from './subscriptions.mjs'
import { accountActions,startAccounts } from './account-admin.mjs'
import { actionable as blocked } from './worklist.mjs'
import { blockedRow,draftChecks } from './activity.mjs'
import { labelOfEngine,labelOfAgent,labelOfMachine,plural } from './metrics.mjs'

const projectAccounts=p=>s.agents.filter(a=>a.project===p?.id&&a.kind==='auto'&&(!a.custody||a.custody==='active'))
function affected(p,rows){
  return projectAccounts(p).map(a=>{
    const options=defaults(a,p)
    const result=suggestion(rows,options)
    return {a,options,result}
  })
}
const titleFor={manual:'Compte imposé',recommended:'Compte recommandé',automatic:'Automatique',
  exhausted:'Quotas épuisés',blocked:'Compte imposé indisponible',incompatible:'Aucune combinaison compatible'}
function impacted(entry){
  const {a,result:r,options}=entry
  const restricted=blocked(r)
  const name=r.row?accountName(r.row):options.account?accountName({label:options.account}):''
  const description=[titleFor[r.type],name,options.model,options.machine&&labelOfMachine(options.machine)].filter(Boolean).join(' · ')
  const open=a.latest?button('adjustAccount','MessageSquareText','Ouvrir le fil','Vérifier le destinataire et choisir le compte du prochain envoi. Le brouillon reste intact.','small outlined',a.id):''
  const profile=button('profileQuota','SlidersHorizontal','Profil','Modifier le choix par défaut de cet agent.','small',a.id)
  return '<div class="ovLine"><div class="grow"><strong>'+esc(labelOfAgent(a.id))+'</strong><div class="ovQuiet '+
    (restricted?'quotaAlert':'')+'">'+esc(description)+'</div></div><div class="ovButtons">'+open+profile+'</div></div>'
}
function quotaIdentity(r){
  if(r.email)return r.email
  const raw=accountName(r)
  return raw==='Compte demandé'?'Compte sans adresse':raw
}
const routingMode={auto:'Automatique · Zéro gâchis',relay:'Relais',manual:'Manuel'}
export function reserveInfo(r){
  return r.disabled?'Connexion indisponible':r.exhausted?'Quota épuisé':r.stale?'Relevé à actualiser':!r.fresh?'Connexion à vérifier':''
}
const quotaDate=at=>stamp(at*1000)
const percentFormat=new Intl.NumberFormat('fr-FR',{maximumFractionDigits:1})
const quotaPercent=value=>Math.max(0,Math.min(100,value))

export function quotaPace(w,row,now){
  const past=w.passed||w.resets&&w.resets<=now
  const stale=row.disabled||row.observationsStale||!w.observed||now-w.observed>(row.ttl||300)||w.observed>now+60
  if(past||stale||w.blocked||!Number.isFinite(w.percent)||w.percent<=0||!w.resets)return {past,stale}

  const elapsed=w.duration?Math.max(0,Math.min(w.duration,w.observed-(w.resets-w.duration))):0
  const used=100-w.percent
  // Le repère de l’ancienne console compare la part utilisée à la part
  // écoulée du cycle. On le calcule à la date du relevé affiché.
  const gap=w.duration?Math.round(used-100*elapsed/w.duration):null
  const recent=Number.isFinite(w.recentRate)&&w.recentRate>0&&w.projectionAt&&
    Math.abs(w.projectionAt-w.observed)<=(row.ttl||300)&&w.projectionAt<=now+60
  const rate=recent?w.recentRate:elapsed>=1800&&used>=3?used*3600/elapsed:null
  const eta=rate>0?(recent?w.projectionAt:w.observed)+3600*w.percent/rate:null
  return {past,stale,gap,reference:w.duration?100*elapsed/w.duration:null,recent,rate,eta,atRisk:eta!==null&&eta<w.resets}
}

function quotaMeter(label,value,reference,info){
  if(!Number.isFinite(value))return ''
  const actual=quotaPercent(100-value)
  const mark=Number.isFinite(reference)?'<span class="ovQuotaMark" style="left:'+quotaPercent(reference)+'%"></span>':''
  const bar='<span class="ovQuotaTrack" role="meter" aria-label="'+esc(label+' consommé')+
    '" aria-valuemin="0" aria-valuemax="100" aria-valuenow="'+actual+'">'+
    '<span class="ovQuotaFill" style="width:'+actual+'%"></span>'+mark+'</span>'
  if(!info)return bar
  const hint=esc((mark?'Barre = part consommée. Trait = temps écoulé au dernier relevé.\n':'')+info)
  return '<details class="ovPace"><summary aria-label="Détail du rythme · '+esc(label)+'" data-tip="'+hint+'">'+
    bar+'</summary><div class="ovQuiet">'+hint+'</div></details>'

}

function leadTime(seconds){
  const n=Math.floor(seconds/60)
  if(n<1)return 'moins d’une minute'
  const h=Math.floor(n/60),d=Math.floor(h/24)
  if(d)return d+' j'+(h%24?' '+h%24+' h':'')
  return [h?h+' h':'',n%60?n%60+' min':''].filter(Boolean).join(' ')
}

const windowName=w=>String(w.label||'').replace(/(\d)([hj])\b/g,'$1 $2')
function resetLabel(w,now){
  if(!w.resets)return 'Réinitialisation non communiquée'
  const date=new Date(w.resets*1000)
  const hour=date.toLocaleTimeString('fr-FR',{hour:'2-digit',minute:'2-digit'})
  if(date.toDateString()===new Date(now*1000).toDateString())return 'Réinitialisation à '+hour
  const day=date.toLocaleDateString('fr-FR',{weekday:'long',day:'numeric',month:'short'})
  return 'Réinitialisation '+day+' à '+hour
}
function bank(row,now){
  if(row.resets==null)return ''
  if(!row.resets)return row.disabled||row.observationsStale?'':'<div class="ovQuiet">Aucune recharge en réserve</div>'
  const dates=(row.expirations||[]).filter(at=>at>now)
  const expiry=dates.length?(row.resets===1?'Expire le ':'Première expiration le ')+quotaDate(dates[0]):'Expiration non communiquée'
  const more=dates.length>1?'<details><summary>'+esc(expiry)+'</summary>'+
    dates.slice(1).map(at=>'<div>Expire le '+esc(quotaDate(at))+'</div>').join('')+'</details>':'<span>'+esc(expiry)+'</span>'
  return '<div class="ovBank">'+icon('Zap',16)+'<div><b>'+
    esc(plural(row.resets,'recharge','recharges')+' en réserve'+(row.disabled||row.observationsStale?' au dernier relevé':''))+
    '</b>'+more+'</div></div>'
}
function readings(row,now){
  const byTime=Map.groupBy(row.windows,w=>w.observed?quotaDate(w.observed):'Heure inconnue')
  const history=Array.from(byTime,([time,windows])=>'<div>'+esc(time+' · '+windows.map(windowName).join(', '))+'</div>').join('')
  const expired=row.windows.filter(w=>quotaPace(w,row,now).past&&w.resets)
    .map(w=>'<div>'+esc(windowName(w)+' · cycle terminé le '+quotaDate(w.resets))+'</div>').join('')
  return '<details class="ovReadings"><summary>Détail des relevés</summary>'+history+expired+'</details>'
}

export function quotaDetails(row,now=Date.now()/1000){
  if(!row.windows?.length)return '<div class="ovQuiet">'+(row.disabled?'Reconnectez le compte pour obtenir ses quotas.':'Quota non communiqué')+'</div>'
  return '<div class="ovQuotaWindows">'+row.windows.map(w=>{
    const label=windowName(w)
    const {past,stale,gap,reference,recent,rate,eta,atRisk}=quotaPace(w,row,now)
    const stopped=!past&&!stale&&(w.blocked||w.percent===0)
    const fast=gap>=2
    const alert=!past&&!stale&&!stopped&&(fast||atRisk||Number.isFinite(w.percent)&&w.percent<=10)
    const state=stopped?'quotaStop':alert?'quotaWarn':stale?'quotaStale':''
    const usage=past?(row.disabled?'Compte déconnecté':'Aucun relevé pour ce cycle'):
      w.blocked?(stale?'Épuisé au dernier relevé':'Quota épuisé'):!Number.isFinite(w.percent)?'Quota non communiqué':
      percentFormat.format(100-w.percent)+' % consommés'+(stale?' au dernier relevé':'')
    const date=past?'':resetLabel(w,now)+(stale&&w.resets?' · à confirmer':'')
    const pace=!Number.isFinite(reference)?'':percentFormat.format(reference)+' % du temps écoulé · '+
      (Math.abs(gap)<2?'Rythme régulier':fast?'Consommation trop rapide de '+gap+' points':Math.abs(gap)+' points de marge')
    const basis=Number.isFinite(rate)?' · '+(recent?'rythme récent':'moyenne du cycle')+' de '+
      (rate>0&&rate<.05?'moins de 0,1':percentFormat.format(rate))+' pt/h':''
    const info=[pace,!past&&!stale&&!stopped&&eta?
      (atRisk?'Risque d’épuisement':'Le quota devrait tenir jusqu’à la réinitialisation')+basis:''].filter(Boolean).join('\n')
    const forecast=past||stopped?'':stale?'Relevé ancien':atRisk?
      (eta<=now?'Épuisement imminent':'Épuisement prévu '+new Date(eta*1000).toLocaleDateString('fr-FR',{weekday:'long'})+' à '+new Date(eta*1000).toLocaleTimeString('fr-FR',{hour:'2-digit',minute:'2-digit'})+' · '+leadTime(w.resets-eta)+' trop tôt'):
      fast?'Rythme trop rapide':''
    const meter=past||w.blocked&&w.percent!==0?'':quotaMeter(label,w.percent,reference,info)
    const badge=stopped?'Arrêt':alert&&w.percent<=10?'Quota bas':''
    return '<div class="ovQuotaWindow '+state+'"><div class="ovQuotaValue"><span>'+esc(label)+'</span><span class="ovQuotaUsage">'+
      (badge?'<span class="ovQuotaBadge">'+badge+'</span>':'')+'<strong>'+esc(usage)+'</strong></span></div>'+
      (date?'<div class="ovResetDate">'+esc(date)+'</div>':'')+meter+
      (forecast?'<div class="ovQuiet'+(atRisk||fast?' quotaAlert':'')+'">'+esc(forecast)+'</div>':'')+
      '</div>'
  }).join('')+readings(row,now)+(row.empty&&row.hasCredits?note('Des crédits sont signalés en plus du quota inclus.'):'')+'</div>'
}

const accountOrigin=()=>browser?(stations?.tools?location.origin:''):stations?.toolsOrigin
const placementKey=r=>JSON.stringify([r.engine,r.email?.toLowerCase()||[r.label,[...(r.machines||[])].sort()]])
function accountButton(r,m,action){
  const name=labelOfMachine(m.id)
  const connect=action==='connecter'
  const title=(connect?'Connecter ':'Changer le compte ')+r.email+' sur '+name
  return button('accountLogin',connect?'Plus':'ArrowRightLeft',connect?'Connecter':name,title,'small outlined',
    JSON.stringify({engine:r.engine,email:r.email,machine:m.id,action}),'',title)
}
function currentAccounts(report){
  const at=new Date(report.now*1000).toLocaleTimeString('fr-FR')
  const rows=[]
  for(const a of report.accounts)for(const m of a.placements||[]){
    if(m.running>0)rows.push({machine:m.id,engine:a.engine,email:a.email,total:m.running})
  }
  rows.push(...(report.unidentified||[]))
  rows.sort((a,b)=>labelOfMachine(a.machine).localeCompare(labelOfMachine(b.machine),'fr')||
    labelOfEngine(a.engine).localeCompare(labelOfEngine(b.engine),'fr'))
  const content=rows.length?'<div class="ovNowList">'+rows.map(r=>
    '<div class="ovNowRow"><strong>'+esc(labelOfMachine(r.machine))+'</strong><span>'+
    esc(r.engine?labelOfEngine(r.engine):'Fournisseur inconnu')+'</span><strong class="ovNowEmail">'+
    esc(r.email||'Compte non identifié')+'</strong><span class="ovQuiet">'+plural(r.total,'mission','missions')+'</span></div>'
  ).join('')+'</div>':note(Array.isArray(report.unidentified)?'Aucune mission en cours sur le parc.':'Activité des comptes indisponible.')
  return '<div class="ovTop"><h3>Comptes utilisés en ce moment</h3><span class="ovQuiet">Relevé à '+esc(at)+'</span></div>'+content
}

function activityLabel(running){
  return running>0?
        '<strong class="ovRunning">'+plural(running,'mission en cours','missions en cours')+'</strong>':
        '<span class="ovQuiet">'+(running===0?'Aucune mission repérée':'Activité non vérifiée')+'</span>'
}
function showPlacements(r){
  if(!r?.placements?.length)return null
  const names={offline:'Hors ligne',unavailable:'Connexion indisponible',missing:'Non installé',unknown:'État non vérifié'}
  const replace=r.placements.filter(m=>m.replace)
  return '<ul class="ovAccountStations" aria-label="Connexions par machine">'+r.placements.map(m=>
    '<li><span>'+esc(labelOfMachine(m.id))+'</span>'+(m.state==='connected'?
      '<span class="ovAccountOnline">Connecté</span>'+'<span data-running="'+esc(m.id)+'">'+activityLabel(m.running)+'</span>':m.state==='connect'?accountButton(r,m,'connecter'):
      m.state==='locked'?button('accountUnlock','LockKeyhole','Déverrouiller','Le trousseau de '+labelOfMachine(m.id)+' est verrouillé.','small outlined',m.id,'','Déverrouiller '+labelOfMachine(m.id)):
      '<span class="ovQuiet">'+esc(names[m.state]||names.unknown)+'</span>')+'</li>').join('')+'</ul>'+
    (replace.length?'<details class="ovAccountChange"><summary>Changer de compte</summary><p class="ovQuiet">Ces boutons remplacent la connexion sur le poste choisi. Pour privilégier un compte, utilisez le réglage de répartition du fournisseur.</p><div class="ovFlex">'+
      replace.map(m=>accountButton(r,m,'changer')).join('')+'</div></details>':'')
}

function balance(r,project,entries,now,preferred=[],placement=null){
  const machines=r.machines||[...new Set(r.connections.map(c=>c.machine))]
  const live=r.windows.some(w=>{
    const {past,stale}=quotaPace(w,r,now)
    return !past&&!stale&&(w.blocked||w.percent===0)
  })
  const reserve=placement!==null&&r.disabled?'':reserveInfo(r.exhausted&&!live?{...r,exhausted:false,stale:true}:r)
  const linked=entries.filter(e=>e.options.account&&r.connections?.some(c=>c.account===e.options.account&&
    (!e.options.machine||c.machine===e.options.machine)&&(!e.options.engine||e.options.engine===c.engine)))
  const preference=preferred.length?'<div class="ovQuotaPriority"><span class="status" data-tip="Premier compte du classement du parc pour cette famille. Bridget vérifie les comptes compatibles à chaque envoi.">Prioritaire pour '+
    esc(preferred.join(' et '))+'</span></div>':''
  const detail=project&&r.connections?.length>1?connections(r):machines.length?'<div class="ovQuiet ovAccountReportedMachines">Connexions sur '+esc(machines.map(labelOfMachine).join(' · '))+'</div>':''
  const renewal=r.renewal
  const billing=renewal?(renewal.cancelled?(renewal.at<=now?'Fin notée le ':'Fin du forfait le '):
    renewal.at<=now?'Échéance passée à vérifier · ':'Renouvellement prévu le ')+quotaDate(renewal.at):''
  const next=linked.length?'<details class="ovImpacted"><summary>'+plural(linked.length,'profil avec ce compte','profils avec ce compte')+
    '</summary>'+linked.map(impacted).join('')+'</details>':''
  return '<div class="ovAccount"><div class="ovIdentity"><div class="grow"><div class="ovFlex"><strong class="ovQuotaName">'+
    esc(quotaIdentity(r))+'</strong></div>'+preference+detail+(billing?'<div class="ovQuiet">'+esc(billing)+'</div>':'')+
    (reserve?'<div class="ovQuiet '+(r.disabled||r.exhausted?'quotaAlert':'')+'">'+esc(reserve)+'</div>':'')+(placement!==null?accountActions(r):'')+bank(r,now)+'</div></div>'+
    quotaDetails(r,now)+(placement===null?'':'<div class="ovAccountConnection" data-placement="'+placement+'"></div>')+next+'</div>'
}
function projectSummary(p,entries){
  const contacts=s.agents.filter(a=>a.project===p?.id&&a.kind==='contact')
  const affected=entries.filter(x=>blocked(x.result))
  const rest=entries.filter(x=>!blocked(x.result))
  return '<section><div class="ovTop"><h3>Prochains envois · '+esc(p.name)+'</h3>'+
    (button('settings','SlidersHorizontal','Choix par défaut','Vérifier les choix du bureau et du projet.','small outlined','execution'))+'</div>'+
    (entries.length?note('Préférences des profils, hors changement ponctuel. La disponibilité sera vérifiée à l’envoi.'):'')+
    affected.map(impacted).join('')+(rest.length>5?'<details class="ovImpacted"><summary>'+(affected.length?plural(rest.length,'autre profil','autres profils'):plural(rest.length,'profil'))+'</summary>'+
    rest.map(impacted).join('')+'</details>':rest.map(impacted).join(''))+
    (contacts.length?note('Les sessions déjà ouvertes conservent leurs propres comptes. Pour confier la suite à Bridget, ouvrez le sélecteur au bas du fil.'):'')+
    (!contacts.length&&!entries.length?note('Aucun profil de ce projet ne confie son exécution à Bridget.'):'' )+'</section>'
}
async function drawLimits({put,area,active,refresh,tabs}){
  s.draftWarnings=null
  const offline=s.noTree||s.offline
  const projects=offline?[]:s.projects.filter(p=>enabled('bridget',p))
  const u=s.usage
  const currentProject=!offline&&enabled('bridget')&&s.p
  const canRead=stations?.measurements
  const selected=u.scope==='project'?currentProject?.id:u.scope
  const p=projects.find(p=>p.id===selected)||(selected==='all'&&canRead?null:currentProject||(!canRead?projects[0]:null))
  const choices=[...(canRead?[['all','Tout le parc']]:[]),...projects.map(p=>[p.id,p.name])]
  const scope=choices.length>1?select('scope','Périmètre',choices,p?.id||'all','aria-label="Périmètre des abonnements"'):''
  const shell='<div class="ovPage"><div class="ovTop">'+tabs+'<div class="ovFlex ovQuotaScope">'+scope+
    (!p&&accountOrigin()?button('manage','ChartLine','Prévisions et marges','Voir les trajectoires, la réserve disponible et les paliers de qualité.','small outlined','energy'):'')+
    (accountOrigin()&&canRead?(p?button('poolLimits','Settings2','Gérer les abonnements','Voir les comptes de tout le parc.','small outlined'):
      button('accountAdd','Plus','Ajouter un compte','Créer un profil distinct sur une première machine.','small outlined')+
      button('accountRemove','Trash2','Retirer un profil','Retirer des profils isolés inutilisés du parc, après aperçu et confirmation.','small outlined')):'')+'</div></div>'
  const warning=offline?note('Poste des conversations hors ligne. Les choix du projet et ses brouillons ne peuvent pas être vérifiés.'):''
  put(shell+warning+'<div class="ovBalances">'+waiting('Consultation des abonnements…')+'</div></div>')
  const host=$('.ovBalances',area),change=$('select[name=scope]',area)
  if(change)change.onchange=()=>{u.scope=change.value;go('paintOverview')}
  if(!p&&!canRead){
    if(offline){host.innerHTML='';return}
    host.innerHTML=empty('Aucun relevé disponible','Activez la liaison avec Bridget sur un projet ou ouvrez le bureau relié au service de mesures.')+
      (s.p?button('settings','Plug','Liaisons du projet','Voir les intégrations actives.','outlined','project'):'')
    return
  }
  let accounts,entries=[],subtitle,projectRows,routing=[]
  try{
    if(p){
      const rows=await api.catalogue({id:p.id,force:refresh})
      if(!active()||!enabled('bridget',s.projects.find(x=>x.id===p.id)))return
      projectRows=rows
      rememberQuota(p,rows)
      accounts=subscriptionSummary(rows)
      entries=affected(p,rows)
      subtitle='Connexions annoncées pour ce projet. Une réserve partagée compte une seule fois.'
    }else{
      const data=await go('readReport',{limits:true,refresh})
      if(!active())return
      accounts=data.accounts
      routing=Array.isArray(data.routing)?data.routing:[]
      subtitle=routing.length?
        'Le classement du parc donne le compte en tête par famille. À l’envoi, Bridget reclasse les comptes compatibles avec le projet, le modèle et la machine. Le reçu indique le compte retenu.':
        'Les comptes sont regroupés par fournisseur. La disponibilité pour un envoi dépend du projet, du modèle et de la machine.'
    }
  }catch(e){
    if(active())host.innerHTML=errorHtml(e)+button('refreshOverview','RefreshCw','Réessayer','Actualiser les relevés. Aucun travail ne sera lancé.','outlined')
    return
  }
  const now=Date.now()/1000
  const manageAccounts=!p&&accountOrigin()
  const shown=accounts.map((r,index)=>({r,index})).filter(({r})=>r.windows.length||r.hasCredits||manageAccounts&&r.email)
  const withoutReading=accounts.length-shown.length
  const group=Map.groupBy(shown,({r})=>r.engine)
  const blocks=Array.from(group,([id,rows])=>{
    const active=rows.filter(({r})=>!r.disabled||manageAccounts&&r.email),other=rows.filter(({r})=>r.disabled&&!(manageAccounts&&r.email))
    const modes=routing.filter(route=>route.engine===id&&Object.hasOwn(routingMode,route.mode))
    const distinct=[...new Set(modes.map(route=>route.mode))]
    const mode=distinct.length===1?routingMode[distinct[0]]:
      modes.map(route=>route.family+' · '+routingMode[route.mode]).join(' / ')
    const display=({r,index})=>balance(r,p,entries,now,
      modes.filter(route=>route.account===index).map(route=>route.family),manageAccounts?index:null)
    const missing=modes.filter(route=>!rows.some(({index})=>route.account===index))
    return '<section class="ovPool"><div class="ovTop"><h3>'+provider(id,22)+esc(labelOfEngine(id))+'<span class="ovCount">'+plural(rows.length,'compte')+'</span></h3>'+
      (manageAccounts&&['codex','claude','antigravity','cursor'].includes(id)?button('accountPolicy','SlidersHorizontal',mode||'Répartition',subtitle,'small outlined',id):mode?'<span class="ovQuiet">'+esc(mode)+'</span>':'')+'</div>'+
      (missing.length?'<div class="ovQuiet ovQuotaMissing">'+esc(missing.map(route=>route.family+
        (route.account===null?' · aucun compte en tête identifié':' · priorité sur un compte sans relevé')).join(' / '))+'</div>':'')+active.map(display).join('')+
      (other.length?'<details class="ovImpacted"><summary>'+plural(other.length,'connexion indisponible','connexions indisponibles')+'</summary>'+
        other.map(display).join('')+'</details>':'')+'</section>'
  })
  host.innerHTML=(accounts.length?
    (p?'<div class="ovIntro"><h2>Quota restant</h2>'+note(subtitle)+'</div>':''):
    empty('Aucune connexion pour cette sélection','Vérifiez les réglages du projet, le modèle et la machine.'))+
    (accounts.length&&!shown.length?empty('Aucun quota communiqué','Actualisez les relevés ou vérifiez les connexions par machine.'):'')+
    (manageAccounts?'<div class="ovConnectionsNotice" role="status">Recherche des comptes utilisés…</div>':'')+
    blocks.join('')+(withoutReading?'<div class="ovQuiet">'+esc(plural(withoutReading,'entrée sans relevé','entrées sans relevé'))+'</div>':'')+
    (p?'<section class="ovDrafts" hidden></section>'+projectSummary(p,entries):'')
  if(manageAccounts){
    const notice=$('.ovConnectionsNotice',host)
    try{
      const report=await go('readReport',{limits:true,connections:true,refresh})
      if(!active())return
      if(report.placementsAvailable!==true)throw Error('Connexions indisponibles.')
      notice.className='ovCurrentAccounts'
      notice.innerHTML=currentAccounts(report)
      const statuses=Map.groupBy(report.accounts,placementKey)
      for(const field of host.querySelectorAll('[data-placement]')){
        const row=accounts[Number(field.dataset.placement)]
        const matched=statuses.get(placementKey(row))
        const html=matched?.length===1?showPlacements(matched[0]):null
        if(!html)continue
        $('.ovAccountReportedMachines',field.closest('.ovAccount'))?.remove()
        field.innerHTML=html
      }
      const target=window.bridgetAccountTarget
      delete window.bridgetAccountTarget
      if(target){
        const matches=[...host.querySelectorAll('[data-act=accountLogin]')].filter(el=>{
          const row=JSON.parse(el.dataset.id)
          return Object.keys(target).every(k=>target[k]===row[k])
        })
        if(matches.length!==1){
          notice.textContent='Ce compte et cette machine ne correspondent plus à une action disponible. Vérifiez les connexions ci-dessous.'
          return
        }
        await go('accountLogin',matches[0].dataset.id)
      }
      // Réactualiser le relevé sans refermer les détails ni déplacer la lecture.
      const poll=async()=>{
        if(!active()||!notice.isConnected)return
        if(!document.hidden){
          try{
            const next=await go('readReport',{limits:true,connections:true,refresh:true})
            if(!active()||!notice.isConnected)return
            if(!next.placementsAvailable)throw Error()
            notice.innerHTML=currentAccounts(next)
            const latest=Map.groupBy(next.accounts,placementKey)
            for(const field of host.querySelectorAll('[data-placement]')){
              const match=latest.get(placementKey(accounts[Number(field.dataset.placement)]))
              const positions=match?.length===1?match[0].placements:[]
              for(const line of field.querySelectorAll('[data-running]')){
                const m=positions?.find(p=>p.id===line.dataset.running)
                line.innerHTML=activityLabel(m?.running)
              }
            }
          }catch{
            if(active()){
              notice.textContent='Activité indisponible. Nouvelle vérification dans une minute.'
              for(const line of host.querySelectorAll('[data-running]'))line.innerHTML=activityLabel()
            }
          }
        }
        if(active())setTimeout(poll,60000)
      }
      setTimeout(poll,60000)
    }catch{
      if(active())notice.textContent='Les connexions par machine ne répondent pas. Actualisez le relevé pour les vérifier.'
    }
  }
  if(!p||s.offline||s.noTree)return
  const {hits,issues}=await draftChecks({active,scope:p,known:projectRows})||{}
  if(!active()||!hits)return
  s.draftWarnings=new Map(hits.map(r=>[r.d.id,r]))
  const box=$('.ovDrafts',host)
  if(hits.length||issues.length){
    box.hidden=false
    box.innerHTML=(hits.length?'<h3>Brouillons à vérifier</h3>'+hits.map(blockedRow).join(''):'')+
      (issues.length?note('Certains abonnements n’ont pas pu être vérifiés. Actualisez le relevé pour contrôler les brouillons.'):'')
  }
}
export function startLimits(){
  startAccounts()
  register({
    drawLimits,
    async adjustAccount(id){
      const a=agent(id)
      if(!a?.latest||a.custody!=='active')throw Error('Actualisez les profils avant d’ouvrir cet échange.')
      const f=await api.thread({id:a.latest})
      if(f.target!==a.id||f.agent!==a.id||f.generation!==a.generation||f.archived||f.offline||f.custody!=='active')
        throw Error('Cet échange a changé de destinataire ou de poste. Vérifiez le profil avant de préparer la suite.')
      return go('visit',{link:{thread:a.latest,agent:a.id,target:a.id,generation:a.generation,version:f.version},choose:true})
    },
    async profileQuota(id){
      const a=agent(id)
      if(!a||a.custody!=='active')throw Error('Le profil a changé de poste.')
      if(a.project!==s.p?.id)await go('home',a.project)
      if(s.screen)await go('returnToWork')
      return go('panel',{type:'profile',id})
    }
  })
}
