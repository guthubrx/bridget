// Bibliothèque figée avec le contrat des comptes. Aucun document du service,
// routeur, démarrage de page ou formulaire de connexion dans le paquet.
import {writeFileSync} from 'node:fs'
import {join} from 'node:path'

function between(text,start,end){
  const i=text.indexOf(start),j=text.indexOf(end,i+start.length)
  if(i<0||j<=i)throw Error('Composant du service absent : '+start)
  return text.slice(i,j)
}
export function services(vendor,read){
  const write=(name,js)=>writeFileSync(join(vendor,'service-'+name+'.mjs'),js
    .replace(/from ".*?\/([\w-]+)\.js"/g,'from "./service-$1.mjs"'))
  for(const name of ['activity','machines','settings','accounts','project_identity','logos','grammaire']){
    const source=read((['logos','grammaire'].includes(name)?'':'views/')+name+'.js')
    write(name,source
      .replace(/const fullUrl = [^;]*;\s*const drawerBtns = [^;]*?\n\s*: "";/g,'const drawerBtns = "";')
      .replace(/Workflows \(.*?<\/strong><kbd class="kbd">⌘K<\/kbd>/,'Missions</strong>')
      .replace(/<span id="gkLiveConformityBadge">.*?<\/span>/,'')
      .replaceAll("de la console","des outils de gestion")
      .replaceAll("depuis la console","depuis le Bureau")
      .replaceAll("Apparence &amp; langue des outils de gestion","Apparence et langue des outils de gestion")
      .replaceAll('document.body.appendChild(el)','document.getElementById("accountsRoot")?.appendChild(el)'))
  }
  write('incidents',read('vendor/incident-kit.iife.js'))
  write('api',read('api.js')
    .replace('if (/^https?:\\/\\//i.test(raw)) return raw;', 'if (!raw.startsWith("/api/")) throw Error("Adresse hors du service.");')
    .replace('new URL(clean, document.baseURI).toString()', 'new URL(clean, location.origin).toString()')
    .replace('credentials: "same-origin"','credentials: "same-origin", redirect:"error"')
    .replace('...options, credentials: "same-origin", headers','...options, credentials: "same-origin", redirect:"error", headers'))
  const css=read('styles.css')
    .replace(/\bhtml(?=\[|\s|,)|:root/g,':scope').replaceAll('#appShell','.serviceRoot')
  writeFileSync(join(vendor,'service-styles.css'),read('vendor/incident-kit.css')+`
.accessTools {width:100%;height:100dvh;display:flex;flex-direction:column;min-width:0}
.accessTools nav {display:flex;flex-wrap:wrap;gap:8px;align-items:center;padding:12px;border-bottom:1px solid #878aa440}
.accessTools nav :is(button,select){border-radius:8px;background:transparent;color:inherit;padding:7px;cursor:pointer;border:1px solid #878aa460}
.accessTools .serviceRoot{flex:1;overflow:auto;min-height:0;padding:16px}
.accessTools #accountsRoot{padding:0}
`+'\n@scope (.serviceRoot) {\n'+css+'\n}')
  const usage=read('views/usage.js')
  const u=(start,end)=>between(usage,start,end)
  write('trends',[
    u('import { vendorLogoSvg','import {\n'),
    u('const esc =','function formatShortDate'),u('function formatDurShort','function windowDurationSecs'),
    u('function renderHeadroomCard','function renderVendorModeControls'),u('function isAccountExhausted','function renderMachineCell'),
    u('function loadPinnedProviders','export function renderUsageView'),
    `export function renderTrends(ctx){
      const {data,arbitrageData,kairnCostsData,lang,onSaveHeadroomPolicy,onSimulateSteer,onModelTierChange}=ctx
      const root=document.getElementById("accountsRoot")
      if(!root||!data)return
      const filter='all',sections=[]`,
    u('  const now = data.generated_at','  const trajsBySub = new Map()'),
    u('  const trajsBySub = new Map()', '    trajsBySub.set(t.subscription_id, arr);')+'    trajsBySub.set(t.subscription_id, arr);\n  }',
    u('  const allTiers =','  const stage1Head ='),u('  const trajSection =','  root.innerHTML = limitsModeBar'),
    '  root.innerHTML=alertsBanner + renderHeadroomCard(data,lang,false) + trajSection + sections.join("");',
    u('  const wireTrajControls =','  for (const b of root.querySelectorAll("[data-usage-filter]")'),
    '  const force=root.querySelector("#usageForceRefreshBtn"); if(force)force.onclick=()=>{force.disabled=true;ctx.refresh().finally(()=>{force.disabled=false})}',
    u('  for (const sel of root.querySelectorAll("[data-usage-tier-model]")','  for (const pb of root.querySelectorAll("[data-usage-plan-eng]")'),'}'
  ].join('\n').replaceAll('renderUsageView(ctx)','renderTrends(ctx)').replace('getAttribute("data-theme")','getAttribute("data-mode")'))
  const app=read('app.js'),part=(a,b)=>between(app,a,b)
  const dialogs=between(read('index.html'),'<div id="toastStack"','<script src="./vendor/theme-kit.iife.js')
  const handlers=[
    part('function setFillWidthPct','const UI_PREFS_KEY'),
    part('function loadBrowserUiPrefs','let navIdx ='),
    part('let activityPollTimer','let loginCtx ='),
    part('let deployCtx =','function closeLoginPopup'),
    part('function resolveTheme','let socleAtelier'),
    part('function showFeedback','  stopLoginPolling();\n  closeLoginPopup();'),
    part('  stopDeployPolling();\n  if (deployCtx.running','function openAuthPopup'),
    part('function handleOpenAddServerModal','function updateTopbarAction'),
    part('function stopActivityReplay','function updateActivityBadge'),
    `function render(){ if(!active())return
    if(view==='actions'&&(!state.data||!state.machinesData||!state.incidentsData)||
       view==='fleet'&&!state.machinesData||view==='energy'&&!state.usageData||
       view==='settings'&&!state.settingsData){
      lookup('accountsRoot').textContent=pending?'Chargement…':'Lecture incomplète. Actualisez pour vérifier cette rubrique.'
      return
    }`,
    part('  const instSettings = (state.instanceSettingsData','    renderUsageView({'),
    `    renderTrends({refresh:()=>loadUsage(true),data:state.usageData,lang:state.lang,kairnCostsData:state.kairnCostsData,
      arbitrageData:state.arbitrageData,onModelTierChange:handleModelTierChange,`,
    part('      onSaveHeadroomPolicy: handleSaveHeadroomPolicy','let usageAnalyticsReqSeq'),
    part('async function loadUsage(forceRefresh','async function handleAccountsSwitch'),
    part('async function handleModelTierChange','const DEFAULT_PLAN_PRESETS'),
    part('async function loadStatus()', 'function refreshCurrentView()'),
    part('function buildCmdkItems()', 'function resetBrowserUiPrefs()')
  ].join('\n').replace(/^\s*(?:updateTopbar\w+|updateActivityBadge|maybeApplyDirectedAccountAction)\(.*?\);/gm,'')
    .replace('selectView("energy"); loadUsage(true);','navigate("energy",{sub:"trajectoires"});')
    .replace('Actualiser les quotas (0 LLM token)','Prévisions et marges')
    .replace('Refresh quotas (0 LLM token)','Forecasts')
    .replace('selectView("activity"); loadActivityDetail(g.kind, g.id);','navigate("activity",{[g.kind]:g.id});')
    .replace('if (state.activeView === "usage") render();','')
    .replaceAll('document.documentElement','host')
    .replaceAll('document.getElementById(', 'lookup(')
    .replaceAll('document.querySelector("#modalBackdrop','host.querySelector("#modalBackdrop')
    .replaceAll('document.body.classList','host.classList')
    .replace('if (!kind || !id || state.embedMode', 'if (!active() || !kind || !id || state.embedMode')
    .replace(part('  if (!incidentCollector && typeof ik.creerCollecteurContexte','  if (!incidentPastilleCtrl && typeof ik.creerPastilleIncident'),'')
    .replace('onLogin: handleLogin','onLogin: accounts')
  write('controls',[
    part('import {','import { renderUsageView'),part('import {\n  appliquerDeclinaisonBridget','function setFillWidthPct'),
    'import {renderTrends} from "./service-trends.mjs"\nimport "./service-incidents.mjs"',
    'export function mount(host,initialUrlParams,navigate,accounts){',
    `const view=initialUrlParams.get('view'),initialEmbedMode='full',railExpanded=true
    const mediaDark=window.matchMedia('(prefers-color-scheme: dark)'), UI_PREFS_KEY='bridget.bureau.service'
    const refresh=host.parentElement.querySelector('#refreshBtn')
    host.innerHTML='<span hidden id="viewTitle"></span><span hidden id="viewSummary"></span><div id="alertBanner" class="alert-banner hidden"></div><div id="accountsRoot" class="content">Chargement…</div>'+ `+JSON.stringify(dialogs),
    `let disposed=false
    const showToast=(text,kind)=>showFeedback(kind,kind==="err"?"!":"✓",text)
    const active=()=>!disposed&&host.isConnected
    const lookup=id=>id==='refreshBtn'?refresh:host.querySelector('#'+CSS.escape(id))
    const apiRequest=(...args)=>active()?request(...args):Promise.reject(Error("Rubrique fermée."))
    function selectView(key,opts={}){
      if(!active())return
      if(key==='energy')return accounts()
      if(key!==view)return navigate(key,opts)
      if(key==='fleet'){
        if('sub' in opts)state.fleetSelectedId=opts.sub
        if(opts.layer)state.fleetLayer=opts.layer
      }
      render()
    }
    function setThemePref(pref){
      state.themePref=pref
      if(resolveTheme(pref)!==host.dataset.theme){
        const toggle=document.querySelector('[data-act="theme"]')
        if(toggle)toggle.click()
        else host.dataset.theme=resolveTheme(pref)
      }
      render()
    }
    function setLangPref(lang){state.lang=lang==='en'?'en':'fr';render()}`,
    handlers,
    `state.activeView=view
    state.themePref=host.dataset.theme
    state.activityQuery=initialUrlParams.get('q')||''
    const kind=['graph','task'].find(k=>initialUrlParams.has(k))
    if(kind){
      state.activitySelected={kind,id:initialUrlParams.get(kind)}
      state.activityPinnedDeepLink=true
      state.activityStepId=initialUrlParams.get('step')
    }
    state.fleetSelectedId=initialUrlParams.get('sub')
    state.fleetLayer=initialUrlParams.get('layer')||'health'
    host.classList.toggle('is-activity',view==='activity')
    lookup('modalCloseBtn').onclick=closeModal
    if(['updates','automanaged','disk','kairn','routing'].includes(state.settingsTab)){
      state.settingsFleetSub=state.settingsTab
      state.settingsTab='fleet_kairn'
    }
    const listen=new AbortController()
    const command=lookup('cmdkInput')
    refresh.parentElement.querySelector('.serviceSearch').onclick=openCmdk
    command.oninput=()=>renderCmdkList(command.value)
    command.onkeydown=e=>{if(e.key==='Enter')lookup('cmdkList').querySelector('button')?.click()}
    lookup('cmdkBackdrop').onclick=e=>{if(e.target===lookup('cmdkBackdrop'))closeCmdk()}
    window.addEventListener('keydown',e=>{
      if(!active()||document.querySelector('#modal,#popup'))return
      if(e.key==='Escape'){
        if(!lookup('cmdkBackdrop').classList.contains('hidden'))closeCmdk()
        else if(!lookup('modalBackdrop').classList.contains('hidden'))closeModal()
        else return
      }else if((e.metaKey||e.ctrlKey)&&e.key.toLowerCase()==='k')openCmdk()
      else return
      e.preventDefault()
      e.stopImmediatePropagation()
    },{capture:true,signal:listen.signal})
    let pending=false
    async function reload(){
      if(pending)return
      pending=true
      try{
      if(!active())return
      if(view==='activity')await Promise.all([loadInstanceSettingsQuiet(),loadActivity()])
      if(view==='fleet')await Promise.all([loadInstanceSettingsQuiet(),loadFleetLayout(),loadTailscalePeers(),loadMachines()])
      if(view==='energy')await Promise.all([loadArbitrage(),loadUsage()])
      if(view==='settings'){await loadSupportIncidents(false);if(active())await loadSettings()}
      if(view==='incidents')await loadSupportIncidents(false)
      if(view==='actions')await Promise.all([loadIncidents(),loadMachines(),loadSnoozes(),loadStatus()])
      pending=false
      if(active())render()
      }finally{pending=false}
    }
    const start=()=>reload().catch(err=>showFeedback('err','!',err.message))
    refresh.onclick=start
    if(view==='activity'){
      document.addEventListener('visibilitychange',syncActivityAutoRefresh,{signal:listen.signal})
      syncActivityAutoRefresh()
    }
    start()
    return ()=>{
      disposed=true
      listen.abort()
      stopActivityReplay()
      stopDeployPolling()
      clearInterval(activityPollTimer)
      clearTimeout(activitySearchTimer)
      clearTimeout(fleetLayoutSaveTimer)
      demonterIncidentsBox()
      incidentSectionCleanup?.()
      incidentPastilleCtrl?.detruire?.()
      if(window.__bridgetDagResize)window.removeEventListener('resize',window.__bridgetDagResize)
    }
    }`
  ].join('\n').replace('  apiRequest,','  apiRequest as request,'))
}
