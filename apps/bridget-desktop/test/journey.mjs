import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { evidence } from './evidence.mjs'

export async function measures(owner,relay,p,ids){
  await owner.call('connect',{id:p.id})
  const address=owner.store.pref('owner:'+p.identity)
  assert.ok(address)
  const recipient=owner.store.tree().agents.find(a=>a.name==='Sol et raccords')
  const blocked=owner.store.newThread(recipient.id,'Vérification des profils')
  owner.store.run('UPDATE threads SET options=? WHERE id=?',JSON.stringify({engine:'codex',account:'codex-Renfort'}),blocked.id)
  owner.store.draft(blocked.id,0,{text:'Vérifie les deux derniers profils.',files:[]})
  const jobs=owner.store.thread(ids.f).jobs
  const completed=jobs.find(j=>j.phase==='finished')
  const rows=[completed,jobs.find(j=>j.phase==='decision'),jobs.find(j=>j.phase==='working')]
  assert.ok(rows.every(j=>j?.task),'une mission de chaque état')
  const remote=randomUUID(),group=randomUUID()
  const now=Date.parse('2026-12-21T17:00:00Z')/1000
  // Le reçu et le relevé doivent représenter le même travail, quelle que soit la date du test.
  const started=now-3*86400-7200-240
  const events=completed.events.map(e=>({...e,time:e.time-completed.started+started*1000}))
  owner.store.run('UPDATE jobs SET started=?,ended=?,events=?,details=? WHERE key=?',started*1000,(started+244)*1000,
    JSON.stringify(events),JSON.stringify({...completed.details,machine:'atelier'}),completed.key)
  owner.store.run('UPDATE messages SET time=? WHERE job=?',started*1000,completed.key)
  owner.store.run('UPDATE messages SET time=? WHERE id=?',(started+244)*1000,completed.result)
  const missions=rows.map((j,i)=>({
    id:j.task,owner:address,child:j.child,project:'Twinz',machine:i===1?'maison':'atelier',
    step:i?j.payload.question:'Vérification du passage',group,depends:i?['Vérification du passage']:[],
    model:i===2?'claude-opus-5-5':'gpt-6.3-astra',engine:i===2?'claude':'codex',effort:i?'high':'persistent',speed:'standard',round:1,
    state:j.phase==='finished'?'result_available':j.phase==='decision'?'paused':'working',
    created:started+i*300,started:started+i*300,ended:i?null:started+244,updated:i?now-90:started+244,
    admission:i?null:{account:'Principal',engine:'codex',machine:'atelier',model:'gpt-6.3-astra',effort:'persistent'}
  }))
  missions.push({id:remote,owner:randomUUID(),machine:'maison',project:'Atelier',state:'result_available',
    model:'gemini-4-neon',engine:'antigravity',created:now-7*86400,ended:now-3600,depends:[]})
  const sample=(id,task,day,n,provider,model,project='Twinz',machine='atelier')=>({
    id,task,project,machine,model,provider,at:now-day*86400-7200,
    input:n,read:3*n,write:n,output:n,n:1,cost:provider==='ollama'?null:n/36000,speed:'standard'
  })
  const all=[]
  for(let i=0;i<7;i++){
    all.push(sample(all.length+1,i===3?completed.task:null,i,[10000,5000,3070,37500,16000,6000,2600][i],'codex','gpt-6.3-astra'))
    all.push(sample(all.length+1,i<3?rows[2].task:null,i,[2500,6580,3800,8400,1350,4000,800][i],'claude','claude-opus-5-5'))
    all.push(sample(all.length+1,remote,i,[850,1580,2800,6400,2500,1800,220][i],'antigravity','gemini-4-neon','Atelier','maison'))
  }
  all.push(sample(all.length+1,null,1,1220,'ollama','qwen2.5:7b','Atelier','maison'))
  relay.config.measurements=relay.id
  relay.config.tools=true
  const source={mode:'active',refusals:0,tracked:missions.find(m=>m.id===remote)}
  const engine='codex',machine_id='berges',account_email='studio@example.test'
  const renewalAt=Math.floor(Date.now()/1000)+2*86400
  const usage={machines:[{machine_id,online:true},{machine_id:'atelier',online:true},{machine_id:'cartae',online:true}],subscriptions:[{id:'studio',engine,logged_in:true,account_email,connection_ids:['source'],plan_type:'Plus'}]}
  const status={known_machines:[machine_id,'ksstore','atelier','cartae'],connections:[{engine,machine_id,connection_id:'base',auth_state:'authenticated',account_email:'autre@example.test'}]}
  const arb={machines:[machine_id],policies:{},subscription_profiles:{['codex:'+account_email]:{plan_label:'Plus',renewal_at:renewalAt,cancelled:true}},
    plan_presets:{codex:[{label:'Plus',monthly_price:20,currency:'$'}]}}
  let locked=true
  const typed=[]
  source.typed=typed
  source.status=status
  relay.accountRequest=async(path,body)=>{
    if(path==='usage')return usage
    if(path==='usage/refresh')return usage
    if(path==='status')return status
    if(path==='accounts/arbitrage')return arb
    if(path==='accounts/profile'){
      arb.subscription_profiles['codex:'+account_email]=body
      source.plan=body.plan_label
      return {}
    }
    if(path==='accounts/prepare-fleet'){
      if(source.refusal)return {prepared:[],errors:[source.refusal]}
      const connection_id='account-codex-'+body.slot+'-berges'
      status.connections.push({engine,machine_id,connection_id,managed:true,auth_state:'unauthenticated'})
      return {prepared:[{connection_id,machine_id,status:'prepared'}]}
    }
    if(path==='login/start'){
      assert.equal(body.logout_first,false)
      return {session_id:'test'}
    }
    if(path.startsWith('login/poll?')&&locked)return {running:true,keychain_locked:true}
    if(path==='login/input'||path==='machines/keychain'){
      typed.push({path,...body})
      if((body.text||body.password)==='erreur')return {status:'refused'}
      if(path==='login/input')locked=false
      return {status:path==='login/input'?'sent':'saved'}
    }
    if(path.startsWith('login/poll?'))return {running:true,auth_url:'https://auth.openai.com/device',device_code:'TEST'}
    if(path==='login/cancel')return {}
    throw Error('Appel inattendu')
  }
  relay.measure=async({days,fleet,limits,connections,efficiency,simulation})=>{
    if(simulation)return {now,simulation:{window_days:days,total_tasks_analyzed:140,baseline_api_usd:48,simulated_api_usd:36,
      saved_api_usd:12,saved_pct:25,baseline_s_task_pct:30,simulated_s_task_pct:12,migrated_tasks_count:24,escalated_back_to_s_count:3,
      observed_a_over_s_ratio:.4,observed_b_over_a_ratio:.3,assumptions_note:'Estimation sur les tâches mesurées.'}}
    if(efficiency){
      source.effCalls=(source.effCalls||0)+1
      const series=[12,19,25,16,31,21,16].map((total,i)=>({
        label:(15+i)+' déc.',total,ok:total-2,failed:2,cancelled:0,running:0,yield_pct:(total-2)*100/total,
        cls_s:6,cls_a:total-9,cls_b:3,cls_c:0,cls_other:0,api_usd:[5,6,9,6,10,7,5][i],wasted_usd:0.6,
        builds_deployed:i===2?[{build_id:'test'}]:[],diagnostics:[],signals_count:0,fallback_count:2
      }))
      const empty=efficiency.project==='studio'
      return {now,window_days:days,effective_window_days:days,step:efficiency.step,
        coordination:empty?null:{deliveries:96,recipients:8,threads:24,graphs:5,original_bytes:18450,projected_bytes:7504},
        filters_available:{projects:['twinz','studio'],machines:['atelier'],providers:['codex']},series:empty?[]:series,
        kpis:empty?{total_tasks:0}:{total_tasks:140,completed_ok:126,failed:14,cancelled:0,useful_yield_pct:90,
          throughput_per_step:20,throughput_unit:'/j',median_duration_secs:90,waste_pct:8.75,wasted_api_usd:4.2,total_api_usd:48,
          class_s_task_pct:30,class_s_cost_pct:60,fallback_pct:10,autonomy_pct:90,first_pass_pct:85,convergence_steps:20,signals_count:0},
        by_class:[['S',30,60],['A',55,35],['B',15,5]].map(([class_code,task_share_pct,cost_share_pct])=>({
          class_code,task_share_pct,cost_share_pct,models_label:'Studio '+class_code,yield_pct:90})),
        quota_coverage_days:7,quota_burn:[{engine:'Codex',account_label:'Studio',window:'5 h',current_remaining_pct:64,
          burn_per_hour:2,burn_per_day:48,estimated_hours_left:32}],role_class_matrix:[{role:'produce',role_label:'Production',
          cls_s:42,cls_a:77,cls_b:21,cls_c:0,s_share_pct:30,yield_pct:90,api_usd:48}],top_s_consumers:[],drift_alerts:[],period_diagnostics:[]}
    }
    if(limits){
      const observed=Math.floor(Date.now()/1000)-10
      return {now:observed,...(connections?{placementsAvailable:true}:{}),routing:[
        {engine:'codex',family:'Codex',mode:'auto',account:0,order:[{account:0,short:71,week:48,ending:renewalAt},{account:1}]},
        {engine:'claude',family:'Claude',mode:'relay',account:null}
      ],accounts:[{engine:'codex',label:'Studio',email:'studio@example.test',plan:source.plan||'Plus',resets:2,expirations:[observed+86400,observed+4*86400],machines:['atelier','maison'],fresh:true,
        ...(connections?{placements:[{id:'atelier',state:'connected',replace:true},{id:'berges',state:'connect'},
          {id:'cartae',state:'connect'},{id:'ines',state:'offline'},{id:'ksstore',state:'locked'},{id:'maison',state:'connected'}]}:{}),
        renewal:{at:renewalAt,cancelled:true},windows:[
          {i:0,label:'5h',percent:71,observed,resets:observed+5400,duration:18000},
          {i:1,label:'7j',percent:48,observed,resets:observed+5*86400,duration:604800,
            recentRate:0,projectionAt:observed}]},
        {engine:'codex',label:'Atelier',email:'atelier@example.test',plan:'Pro',price:200,currency:'$',machines:['maison'],fresh:true,
          ...(connections?{placements:[{id:'atelier',state:'connect'},{id:'berges',state:'connected'},{id:'cartae',state:'connect'},
            {id:'ines',state:'offline'},{id:'ksstore',state:'offline'},{id:'maison',state:'connected'}]}:{}),
          windows:[{i:1,label:'5h',passed:true,observed:observed-30000,resets:observed-10000},{i:0,label:'7j',percent:75,observed,resets:observed+4*86400,duration:604800}]},
        {engine:'claude',label:'Production',machines:['maison'],fresh:true,exhausted:true,windows:[
          {i:0,label:'5h',percent:0,observed,resets:observed+400},
          {i:1,label:'Fable · 7j (50 %)',percent:84,observed:observed-600,resets:observed+4*86400,duration:604800}]},
        {engine:'codex',label:'',machines:['atelier'],windows:[]}]}
    }
    if(fleet)return {now,machines:[{id:'atelier',reachable:true,master:false,system:'macOS',engines:['codex','claude'],version:'1.0'},
      {id:'maison',reachable:false,master:true,system:'Linux',engines:[]}],
      incidents:[{id:'local',title:'Vérifier la liaison du poste',state:'open',count:3,at:now-580,human:true}]}
    if(source.mode==='offline')throw Error('Source de mesures indisponible.')
    if(source.mode==='empty')return {days,now,samples:[],missions:[],priced:false,totalCost:null}
    const samples=all.filter(r=>r.at>=now-days*86400)
    return {days,now,samples,missions,priced:true,totalCost:samples.reduce((n,r)=>n+(r.cost||0),0)}
  }
  return source
}
async function side(page,id){
  if(id==='activity')await page.click('#links [data-act=navMore]')
  return page.click((id==='activity'?'#popup':'.as-sidebar')+' [data-act="destination"][data-id="'+id+'"]')
}
export async function journey(page,owner,ids,output,source,verifyConnection,verifyMachines){
  const before=await owner.call('thread',{id:ids.f})
  const draft=await page.inputValue('#msg')
  const act=(name,id)=>page.locator('[data-act="'+name+'"]'+(id?'[data-id="'+id+'"]':'')).first().click()
  const save=async name=>{
    await page.mouse.move(1,1)
    await page.evaluate(()=>document.fonts.ready)
    if(output){
      await evidence(page,output,name)
      if(name.startsWith('unifie-09-parc')&&process.env.DESKTOP_AUDIT_SNAPSHOT){
        const html=await page.evaluate(base=>{
          const copy=document.documentElement.cloneNode(true)
          for(const node of copy.querySelectorAll('script,base'))node.remove()
          const anchor=document.createElement('base')
          anchor.href=base
          copy.querySelector('head').prepend(anchor)
          return '<!doctype html>'+copy.outerHTML
        },new URL('../renderer/',import.meta.url).href)
        await writeFile(join(output,name+'.html'),html,{mode:0o600})
      }
    }
    const dimensions=await page.evaluate(()=>{
      const ov=document.getElementById('overview'),shell=document.getElementById('appShell')
      return [shell.getBoundingClientRect().bottom-innerHeight,document.documentElement.scrollWidth-innerWidth,
        ov.hidden?0:ov.scrollWidth-ov.clientWidth,ov.hidden?0:ov.getBoundingClientRect().bottom-innerHeight]
    })
    assert.deepEqual(dimensions,[0,0,0,0],name+' occupe toute la fenêtre, sans débordement')
  }
  const closeUsage=async()=>{
    await page.click('.tileHead [aria-label="Fermer Consommation"]')
    await page.waitForSelector('#msg')
  }
  await side(page,'usage')
  await page.waitForSelector('.ovBig')
  await save('unifie-01-jetons')
  await act('usageTab','cost')
  assert.match(await page.innerText('.usagePane'),/sans tarif/)
  assert.equal(await page.locator('.ovGraph svg g').count(),3,'Une série sans aucun tarif ne vaut pas zéro.')
  assert.equal(await page.locator('.ovEngine').count(),4,'Le moteur sans tarif reste visible.')
  await act('theme')
  await save('unifie-02-cout')
  await act('theme')
  await act('usageTab','tokens')
  await act('period','1')
  await page.waitForSelector('.ovExplore[max="24"]')
  await act('period','90')
  await page.waitForSelector('.ovExplore[max="90"]')
  const calls=[]
  const watchMeasure=req=>{
    if(req.url().endsWith('/bureau/api')&&req.method()==='POST'){
      const {name,params}=req.postDataJSON()
      if(name==='overview')calls.push(params.days)
    }
  }
  page.on('request',watchMeasure)
  try{
    for(const period of ['7','1','90','7']){
      const start=performance.now()
      await act('period',period)
      await page.waitForSelector('.ovExplore[max="'+(period==='1'?24:period)+'"]')
      console.log('Retour au relevé en',Math.round(performance.now()-start),'ms pour',period,'jour(s)')
    }
    assert.deepEqual(calls,[],'Les périodes déjà consultées restent disponibles sans requête.')
  }finally{page.off('request',watchMeasure)}
  await act('usageFilters')
  await page.selectOption('#modal [name=project]',{label:'Twinz'})
  await page.selectOption('#modal [name=machine]',{label:'Mac de l’atelier'})
  await page.click('#modal [type=submit]')
  await page.waitForSelector('.ovChips')
  await page.focus('.ovExplore')
  await page.keyboard.press('End')
  for(let i=0;i<3;i++)await page.keyboard.press('ArrowLeft')
  assert.match(await page.innerText('.ovTip'),/18 décembre/)
  await save('unifie-03-point')
  await page.keyboard.press('Enter')
  await page.waitForSelector('.ovInsight [data-act=reachMission]')
  let receipts=0
  const countReceipt=req=>{
    if(req.url().endsWith('/bureau/api')&&req.method()==='POST'&&req.postDataJSON()?.name==='receipt')console.log('Lecture du reçu par le navigateur',++receipts)
  }
  page.on('request',countReceipt)
  for(let i=0;i<3;i++){
    assert.match(await page.innerText('.ovInsight'),/Sélection du 18 décembre/)
    assert.equal(await page.locator('.ovChips [data-act=removeUsageFilter]').count(),2)
    assert.match(await page.innerText('.ovInsight [data-act=reachMission]'),/Voir la demande/)
    const previous=await page.evaluateHandle(()=>{
      const previous=document.querySelector('#right .missionReceipt')
      const screen=document.querySelector('.usagePane')
      const check={visible:null}
      const watch=new MutationObserver(()=>{
        if(screen.isConnected)return
        watch.disconnect()
        check.visible=!!previous?.getClientRects().length
      })
      watch.observe(document.querySelector('.mosaic'),{childList:true,subtree:true})
      return check
    })
    console.log('Ouverture du reçu depuis la consommation',i+1)
    await page.click('.ovInsight [data-act=reachMission]')
    await page.waitForSelector('.foundMessage')
    assert.equal(await previous.evaluate(check=>check.visible),false,'L’ancien reçu ne doit pas réapparaître en quittant les mesures.')
    await previous.dispose()
    await page.waitForSelector('#right .receiptsPage h2')
    assert.equal(await page.inputValue('#msg'),draft)
    await page.waitForSelector('#right .missionReceipt')
    assert.match(await page.innerText('#right .receiptsPage'),/225\s000/)
    assert.match(await page.innerText('#right .receiptsPage'),/18 déc\./)
    if(!i)await save('unifie-04-recu')
    await side(page,'usage')
    await page.waitForSelector('.ovInsight')
    assert.equal(receipts,i+1,'Chaque visite lit le reçu une fois, même si son onglet est déjà ouvert.')
  }
  page.off('request',countReceipt)
  await page.setViewportSize({width:390,height:844})
  await save('unifie-05-mobile')
  await page.setViewportSize({width:1420,height:900})
  await closeUsage()
  await act('closePanel')
  await page.waitForSelector('.workMark')
  await page.locator('.workMark').first().click()
  await page.waitForSelector('#right .missionReceipt')
  const modelFits=()=>page.locator('.route').evaluate(route=>{
    const cut=x=>x.clientWidth&&(x.scrollWidth>x.clientWidth+1||x.scrollHeight>x.clientHeight+1)
    return ![route,...route.querySelectorAll('span')].some(cut)
  })
  for(const width of [1220,1230,1310,1366,1420]){
    await page.setViewportSize({width,height:900})
    await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))))
    assert.ok(await modelFits(),'Le modèle reste lisible à '+width+' px avec le reçu ouvert.')
    if(width===1220){
      const speed=page.locator('.routeSpeed .speedChoice')
      assert.equal(await speed.isVisible(),true)
      await save('unifie-06-vitesse')
    }
  }
  await save('unifie-06-travail')
  await page.click('.receiptsPage [data-act=missionConsumption]')
  await page.waitForSelector('.ovChips')
  assert.match(await page.innerText('.ovChips'),/mission sélectionnée/)
  await act('removeUsageFilter','tasks')
  await closeUsage()
  await act('closePanel')
  await page.click('.route')
  await page.waitForSelector('.modelRows .pickRow')
  await save('unifie-07-choix')
  await page.keyboard.press('Escape')
  await page.waitForSelector('.picker',{state:'detached'})
  await side(page,'usage')
  await act('usageTab','limits')
  await page.locator('.ovQuotaScope select').waitFor()
  await page.selectOption('.ovQuotaScope select',{index:1})
  await page.waitForSelector('.ovAccount')
  assert.match(await page.innerText('.ovBalances'),/Prochains envois · Twinz/)
  await save('unifie-08-limites')
  await page.selectOption('.ovQuotaScope select','all')
  await page.waitForSelector('.ovAccount:has-text("studio@example.test")')
  assert.equal(await page.locator('.ovAccount').count(),3)
  const studio=page.locator('.ovAccount').filter({hasText:'studio@example.test'})
  assert.equal(await studio.locator('.ovQuotaName').innerText(),'studio@example.test')
  const next=page.locator('[data-forecast=codex]')
  assert.match(await next.innerText(),/studio@example.test/)
  assert.match(await next.innerText(),/Prioritaire avant la fin du forfait/)
  assert.equal(await page.locator('.ovCurrentAccounts').count(),0)
  await studio.locator('.ovAccountStations').waitFor()
  assert.match(await next.innerText(),/Mac de l’atelier/)
  assert.match(await next.innerText(),/atelier@example.test.*berges/)
  await save('prochain-compte')
  assert.match(await studio.locator('.ovAccountStations').innerText(),/Mac de l’atelier\nConnecté/)
  assert.match(await page.innerText('.ovBalances'),/Automatique · Zéro gâchis/)
  assert.match(await page.innerText('.ovBalances'),/Relais/)
  assert.match(await page.innerText('.ovBalances'),/1 entrée sans relevé/)
  assert.doesNotMatch(await page.innerText('.ovBalances'),/Quota non communiqué|Abonnement \d+/)
  assert.equal(await studio.locator('.ovQuotaMark').count(),2)
  const windows=studio.locator('.ovQuotaWindow')
  assert.equal(await studio.locator('.ovQuotaWindow.quotaWarn').count(),1)
  assert.match(await windows.first().innerText(),/29 % consommés/)
  assert.match(await windows.last().innerText(),/52 % consommés/)
  assert.deepEqual(await studio.getByRole('meter').evaluateAll(nodes=>nodes.map(el=>el.ariaValueNow)),['29','52'])
  assert.deepEqual(await studio.locator('.ovQuotaMark').evaluateAll(nodes=>nodes.map(el=>Math.round(parseFloat(el.style.left)))),[70,29])
  assert.match(await studio.innerText(),/Fin du forfait le/)
  assert.equal(await studio.locator('.ovIdentity .ovResetDate').count(),0)
  assert.match(await windows.first().locator('.ovResetDate').innerText(),/Réinitialisation .*à \d\d:\d\d/)
  assert.match(await windows.last().locator('.ovResetDate').innerText(),/Réinitialisation \p{L}+ \d+ .*à \d\d:\d\d/u)
  assert.match(await studio.locator('.ovBank').innerText(),/2 recharges en réserve\s+Première expiration le/)
  await studio.locator('.ovBank summary').click()
  assert.match(await studio.locator('.ovBank').innerText(),/Expire le/)
  await studio.locator('.ovBank summary').click()
  assert.doesNotMatch(await studio.innerText(),/Relevé du/)
  await studio.locator('.ovReadings summary').click()
  assert.match(await studio.locator('.ovReadings').innerText(),/5 h, 7 j/)
  await studio.locator('.ovReadings summary').click()
  const atelier=page.locator('.ovAccount').filter({hasText:'atelier@example.test'})
  assert.equal(await atelier.locator('.ovResetDate').count(),1)
  assert.match(await atelier.innerText(),/Aucun relevé pour ce cycle/)
  assert.doesNotMatch(await atelier.innerText(),/cycle terminé le|recharge en réserve/)
  await atelier.locator('.ovReadings summary').click()
  assert.match(await atelier.innerText(),/5 h · cycle terminé le/)
  await atelier.locator('.ovReadings summary').click()
  assert.doesNotMatch(await studio.innerText(),/points de marge|trop rapide de|moyenne du cycle/)
  assert.match(await studio.innerText(),/Épuisement prévu \p{L}+ à \d\d:\d\d · .+ trop tôt/u)
  const detail=windows.last().locator('.ovPace summary')
  assert.match(await detail.getAttribute('data-tip'),/23 points/)
  await detail.click()
  assert.match(await studio.innerText(),/moyenne du cycle/)
  await detail.click()
  assert.equal(await studio.locator('.ovAccountStations li').count(),6)
  assert.equal(await studio.locator('.ovAccountOnline').count(),2)
  await studio.locator('.ovAccountChange summary').click()
  assert.equal(await studio.getByRole('button',{name:/Changer le compte/}).count(),1)
  await studio.locator('.ovAccountChange summary').click()
  if(verifyConnection)await verifyConnection(studio.getByRole('button',{name:'Connecter studio@example.test sur berges'}))
  const production=page.locator('.ovAccount').filter({hasText:'Production'})
  assert.equal(await production.locator('.ovQuotaWindow.quotaStop').count(),1)
  assert.equal(await production.locator('.ovQuotaWindow.quotaStale').count(),1)
  assert.match(await production.innerText(),/16 % consommés au dernier relevé/)
  assert.doesNotMatch(await production.innerText(),/points de (plus|moins)|Épuisement estimé/)
  await save('unifie-09-parc')
  if(verifyConnection){
    await page.evaluate(()=>{
      const original=window.fetch
      window.fetch=async(path,init)=>{
        if(typeof init?.body==='string'&&init.body.includes('"subscription"')){
          window.fetch=original
          return new Response(new ReadableStream({start(c){c.error(new TypeError('Failed to fetch'))}}),
            {headers:{'Content-Type':'application/json'}})
        }
        return original(path,init)
      }
    })
    await studio.locator('[data-act=accountRefresh]').click()
    await page.locator('#toast').filter({hasText:'Impossible de récupérer les données du Bureau'}).waitFor()
    assert.equal(await studio.locator('[data-act=accountRefresh]').isEnabled(),true)
    await studio.locator('[data-act=accountReset]').click()
    await page.getByText('Actualiser le solde',{exact:true}).click()
    await studio.locator('[data-act=accountEdit]').click()
    await page.waitForSelector('#modal input[name=plan]')
    await page.locator('#toast').waitFor({state:'hidden',timeout:12000})
    await save('unifie-09-forfait')
    await page.fill('#modal input[name=plan]','Atelier Plus')
    await page.click('#modal [type=submit]')
    await studio.getByText('Atelier Plus',{exact:true}).waitFor()
    await act('accountPolicy','codex')
    await page.waitForSelector('#modal select[name=mode]')
    await save('prochain-mode')
    await page.selectOption('#modal select[name=mode]','relay')
    await page.waitForSelector('#modal select[name=priority0]')
    await page.selectOption('#modal select[name=mode]','manual')
    assert.equal(await page.inputValue('#modal select[name=email]'),'')
    await page.selectOption('#modal select[name=email]','studio@example.test')
    await page.keyboard.press('Escape')
    await act('accountAdd')
    await page.selectOption('#modal select[name=machine]','berges')
    await page.keyboard.press('Escape')
    assert.equal(await page.locator('iframe:visible').count(),0)
  }
  await act('usageTab','efficiency')
  await page.waitForSelector('#efMirrorSvg')
  assert.equal(await page.locator('iframe:visible').count(),0)
  const bars=await page.locator('.ef-dual-bar').evaluateAll(rows=>rows.map(row=>
    Array.from(row.querySelectorAll('rect[fill]'),r=>r.getAttribute('fill'))))
  assert.equal(bars.length,3)
  assert.ok(bars.every(([tasks,cost])=>tasks!==cost&&tasks===bars[0][0]&&cost===bars[0][1]))
  await save('efficacite')
  await page.click('.ovCoordination summary')
  assert.match(await page.innerText('.ovCoordination'),/29 avis au format court/)
  assert.match(await page.innerText('.ovCoordination'),/Volume simulé/)
  await page.click('.ovCoordination summary')
  await page.click('[data-ef-task-mode=outcome]')
  await page.click('[data-ef-cost-mode=unit]')
  await page.hover('#efMirrorHitbox')
  await page.waitForSelector('#efMirrorPop.is-visible')
  await page.click('#efRunSimBtn')
  await page.waitForSelector('.ef-sim-kpis')
  await save('efficacite-simulation')
  assert.match(await page.innerText('.ef-sim-kpis'),/36,00/)
  await page.selectOption('#efProjectSelect','studio')
  await page.waitForSelector('.ovEfficiencyEmpty')
  assert.equal(await page.locator('.ef-sim-result').count(),0)
  await save('efficacite-vide')
  await act('theme')
  await save('efficacite-vide-sombre')
  await act('theme')
  await page.selectOption('#efProjectSelect','all')
  await page.waitForSelector('#efMirrorSvg')
  assert.equal(source.effCalls,2)
  await act('usageTab','limits')
  await studio.locator('.ovAccountStations').waitFor()
  await act('theme')
  await page.locator('#toast').waitFor({state:'hidden'})
  await save('unifie-09-parc-sombre')
  await act('usageTab','efficiency')
  await page.waitForSelector('#efMirrorSvg')
  await save('efficacite-sombre')
  await page.setViewportSize({width:390,height:844})
  await save('efficacite-mobile')
  assert.ok(await page.locator('.usagePane').evaluate(e=>e.scrollWidth<=e.clientWidth))
  await act('usageTab','limits')
  await studio.locator('.ovAccountStations').waitFor()
  await page.setViewportSize({width:390,height:844})
  assert.ok(await next.evaluate(el=>el.getBoundingClientRect().bottom<=innerHeight&&el.scrollWidth<=el.clientWidth))
  await save('prochain-mobile')
  await studio.locator('.ovQuotaWindow').first().evaluate(el=>el.scrollIntoView({block:'center',behavior:'instant'}))
  assert.ok(await studio.locator('.ovResetDate').evaluateAll(nodes=>nodes.length===2&&nodes.every(el=>{
    const rect=el.getBoundingClientRect()
    return rect.left>=0&&rect.right<=innerWidth&&rect.bottom<=innerHeight&&el.scrollWidth<=el.clientWidth
  })))
  await save('unifie-09-parc-mobile')
  await studio.locator('.ovPace summary').first().click()
  assert.match(await studio.innerText(),/41 points de marge/)
  await studio.locator('.ovPace summary').first().click()
  await page.setViewportSize({width:1420,height:900})
  await act('theme')
  await closeUsage()
  assert.equal(await page.inputValue('#msg'),draft)
  await side(page,'activity')
  await page.waitForSelector('.ovFamily')
  assert.equal(await page.locator('.ovFamily').count(),2)
  assert.equal(await page.locator('.ovBranch .ovStep').count(),4)
  const waiting=page.locator('.ovStep').filter({hasText:'Mesure des pentes'})
  assert.equal(await waiting.locator('.status.decision').innerText(),'Bloqué')
  const examine=waiting.getByRole('button',{name:'Examiner',exact:true})
  assert.ok(await examine.isVisible()&&await examine.isEnabled())
  assert.match(await page.locator('.ovStep').filter({hasText:'Contrôle visuel'}).innerText(),/En cours/)
  await save('unifie-10-activite')
  await page.locator('.ovStep').filter({hasText:'Mesure des pentes'}).locator('[data-act=missionDetails]').click()
  assert.match(await page.innerText('#modal'),/Étapes nécessaires/)
  await act('missionTools')
  await page.getByText('Mission du journal',{exact:true}).first().waitFor()
  assert.equal(await page.locator('iframe').count(),0)
  await page.click('.serviceSearch')
  await page.fill('#cmdkInput','stockage')
  await page.locator('#cmdkList .cmdk-item').first().waitFor()
  await page.keyboard.press('Escape')
  await save('gestion-journal')
  for(const view of ['fleet','actions','settings','incidents','energy']){
    await page.evaluate(async key=>(await import('./ui.mjs')).go('manage',key),view)
    await page.waitForFunction(()=>document.querySelector('#accountsRoot')?.innerText.trim()&&!document.querySelector('#accountsRoot').innerText.includes('Chargement…'))
    assert.equal(await page.locator('iframe, a[href^="/outils"]').count(),0)
    assert.ok(new URL(page.url()).pathname.startsWith('/bureau/'))
    if(view==='settings'){
      await page.click('[data-settings-tab="fleet_kairn"]')
      await page.click('[data-fleet-sub="routing"]')
      await page.click('[data-settings-tab="appearance"]')
    }
    if(view==='energy'){
      await page.click('#usageForceRefreshBtn')
      await page.waitForSelector('#usageForceRefreshBtn:enabled')
    }
    await save('gestion-'+view)
    if(view==='fleet')await verifyMachines?.()
  }
  await act('backToSource')
  await act('activityFilters')
  await page.selectOption('#modal [name=state]','pause')
  await page.click('#modal [type=submit]')
  await page.waitForSelector('[data-act=removeMissionFilter]')
  assert.equal(await page.locator('.ovBranch .ovStep').count(),1)
  await act('removeMissionFilter','state')
  await act('activityTab','machines')
  await page.waitForSelector('.ovEnginesLine')
  assert.match(await page.innerText('#overview'),/Injoignable/)
  await save('unifie-11-machines')
  await act('machineActivity','maison')
  await page.waitForSelector('.ovFamily')
  const atHome=await page.locator('.ovStep').allInnerTexts()
  assert.equal(atHome.length,2)
  assert.ok(atHome.some(t=>t.includes('Mesure des pentes')))
  assert.ok(atHome.some(t=>t.includes('Gemini 4 Neon')))
  assert.ok(atHome.every(t=>!t.includes('Contrôle visuel')))
  await act('removeMissionFilter','machine')
  await act('activityTab','machines')
  await act('machineUsage','maison')
  await page.waitForSelector('.ovBig')
  assert.match(await page.innerText('.ovChips'),/maison/)
  await side(page,'activity')
  await act('activityTab','incidents')
  await page.waitForSelector('[data-act=manage][data-id=incidents]')
  await save('unifie-12-incidents')
  await side(page,'attention')
  await page.waitForSelector('[data-act=fixDraft]')
  assert.match(await page.innerText('#overview'),/Lire le relevé/)
  assert.equal(await page.innerText('#links .needCount'),'3')
  await save('unifie-13-decisions')
  await act('jobSource')
  await page.waitForSelector('.decisionFacts')
  assert.match(await page.innerText('#right'),/mesures\.csv/)
  // Le navigateur associé peut décider depuis le reçu documenté.
  const decision=page.locator('#right .askSection').filter({hasText:'mesures.csv'})
  assert.equal(await decision.locator('[data-act=allow]').innerText(),'Autoriser une fois')
  assert.equal(await decision.locator('[data-act=decline]').innerText(),'Refuser')
  assert.equal(await decision.locator('[data-act=serviceView]').count(),0)
  const tabs=await page.locator('#tabs .tab [data-act=selectTab]').allTextContents()
  assert.equal(new Set(tabs).size,tabs.length)
  assert.ok(tabs.some(t=>t.includes('Mesure des pentes')))
  await save('unifie-14-permission')
  await act('returnScreen')
  await act('projectLimits')
  await page.waitForSelector('.ovBalances [data-act=fixDraft]')
  assert.match(await page.innerText('.ovBalances .ovJob'),/Vérification des profils/)
  assert.equal(await page.innerText('#links .needCount'),'3')
  await act('fixDraft')
  await page.waitForSelector('.modelRows .pickRow')
  assert.equal(await page.inputValue('.picker [name=account]'),'codex-Renfort')
  assert.equal(await page.inputValue('#msg'),'Vérifie les deux derniers profils.')
  await page.keyboard.press('Escape')
  await page.locator('.tileHead [data-act=tileFocus]').filter({hasText:'Consommation'}).click()
  await page.waitForSelector('.ovBalances [data-act=fixDraft]')
  await closeUsage()
  await side(page,'attention')
  await page.setViewportSize({width:390,height:844})
  await page.waitForSelector('[data-act=fixDraft]')
  await save('unifie-15-decision-mobile')
  await act('fixDraft')
  await page.waitForSelector('.modelRows .pickRow')
  assert.equal(await page.inputValue('#msg'),'Vérifie les deux derniers profils.')
  await page.keyboard.press('Escape')
  // Le retour sur téléphone utilise le bouton du fil, pas le volet masqué.
  await page.click('#heading [data-act=returnScreen]')
  await act('jobSource')
  await page.waitForSelector('.decisionFacts')
  await page.setViewportSize({width:1420,height:900})
  await act('closePanel')
  assert.equal(await page.inputValue('#msg'),draft)
  // Une perte de la source ne doit pas laisser les anciens chiffres à l’écran.
  await side(page,'usage')
  await act('usageTab','tokens')
  await page.waitForSelector('.ovBig')
  source.mode='offline'
  await act('refreshOverview')
  await page.waitForSelector('.usagePane .ovEmpty [data-act=refreshOverview]')
  assert.equal(await page.locator('.ovBig').count(),0)
  assert.equal(source.refusals,1,'Une seule erreur attendue pendant la coupure simulée.')
  assert.match(await page.innerText('.usagePane'),/Mesures indisponibles/)
  await save('unifie-17-indisponible')
  source.mode='empty'
  await page.click('.usagePane [data-act=refreshOverview]')
  await page.waitForSelector('.ovEmpty:has-text("Aucune mesure")')
  assert.equal(await page.locator('.ovBig').count(),0)
  await save('unifie-18-vide')
  source.mode='active'
  await act('refreshOverview')
  await page.waitForSelector('.ovBig')
  await act('usageTab','limits')
  await page.waitForSelector('.ovBalances')
  await closeUsage()
  assert.equal(await page.inputValue('#msg'),draft)
  const after=await owner.call('thread',{id:ids.f})
  assert.equal(after.draft.text,before.draft.text)
  assert.deepEqual(after.jobs.map(j=>j.key),before.jobs.map(j=>j.key))
  assert.equal(after.messages.length,before.messages.length)
  console.log('Mesures, 3 retours au passage, reçu et conservation du brouillon vérifiés')
}

export async function importedJourney(page,source,reading,output){
  const task=reading.tracked
  task.request='consultation-du-journal'
  task.owner=source.ids.a
  const label='J’ai regroupé les deux vérifications.'
  source.turn('a',6,[
    {...source.user,text:'Vérifie le plan.'},{...source.user,text:'Vérifie aussi les accès.'},
    {type:'dynamic_tool',toolName:'mcp__bridget__bridget_auto_delegate',input:{request_id:task.request},output:{task_id:task.id}},
    {...source.final,text:label}
  ])
  await page.getByText(label,{exact:true}).first().waitFor({timeout:11000})
  const button='[data-act=reachMission][data-id="'+task.id+'"]'
  await side(page,'activity')
  await page.waitForSelector('.ovFamily')
  await page.click('#tools [data-act=refreshOverview]')
  await page.waitForSelector(button)
  assert.match(await page.innerText(button),/Voir le travail/)
  await page.click(button)
  await page.locator('.activity.foundMessage[open] .storyOps > summary').first().click()
  await page.waitForSelector('.activity.foundMessage[open] .archivedStep')
  assert.match(await page.innerText('.activity.foundMessage summary + .activityBody'),/Délégation automatique/)
  await page.waitForSelector('.missionReceipt')
  assert.match(await page.innerText('#right'),/journal identifie ce travail/)
  await page.waitForSelector('.workMark[data-act=workReceipt]')
  if(output)await evidence(page,output,'unifie-19-journal')
  await page.click('#tabs [data-act=closePanel]')
  await page.locator('.workMark[data-act=workReceipt]').first().click()
  assert.match(await page.innerText('#right'),/journal identifie ce travail/)
  await page.click('#tabs [data-act=closePanel]')
  console.log('Demande groupée synchronisée, journal et reçu vérifiés dans les deux sens.')
}
