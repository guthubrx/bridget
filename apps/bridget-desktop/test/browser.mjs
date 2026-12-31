// Recette du véritable client web. Le proxy et les données de l'essai restent
// sur la boucle locale. Aucun navigateur, jeton ou profil personnel n'est utilisé.
import {checkDelays,screenLimits} from './delais.mjs'
import { measures,journey,importedJourney } from './journey.mjs'
import { evidence } from './evidence.mjs'
import { createServer } from 'node:https'
import { request } from 'node:http'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, readFileSync } from 'node:fs'
import { isolated } from './daemon.mjs'
import { join,resolve } from 'node:path'
import { stations } from './stations.mjs'
import { attachSample,visibleHistory,visibleUpdate,visibleSearch,visibleProject } from './archive-sample.mjs'
import { strict as assert } from 'node:assert'
import { chromium } from 'playwright-core'
import { checkDeliveryDisplay } from './console-remise.mjs'
import { listen } from '../main/server.mjs'
import { sendLocal } from '../main/connection.mjs'
import { Store } from '../main/store.mjs'
import { fixtures, populate } from './fixtures.mjs'

const cleanup=[]
const isolatedHome=realpathSync(mkdtempSync('/tmp/desktop-'))
const daemon=isolated(isolatedHome)
const [owner,relay]=await stations({after:fn=>cleanup.push(fn)},undefined,{atelier:isolatedHome})
const {dir}=owner
const output=process.env.DESKTOP_EVIDENCE
if(output)mkdirSync(output,{recursive:true})
// Les connecteurs ne doivent jamais interroger le compte ou les dossiers réels.
process.env.HOME=dir
const {root,compare}=fixtures(dir)
const seed=new Store(join(dir,'desktop.db'))
const p=seed.project(root)
seed.editProject(p.id,{settings:{bridget:true,kairn:true,iris:true}})
owner.cli=join(dir,'.local','bin','bridget')
owner.env=daemon.env
owner.binary=resolve(process.argv[2]||'../../target/debug/bridget-desktop-link')
seed.group(p.id,{name:'Direction 3D'})
seed.agent(p.id,{name:'Carnet local',kind:'local'})
seed.close()
const ids=populate(dir)
const key=join(dir,'key'),cert=join(dir,'cert')
execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout',key,'-out',cert,'-days','1','-subj','/CN=localhost'],{stdio:'ignore'})
let station,browser,page
const failures=[]
let journeyStage='ouverture'
const connections=new WeakMap()
const diagnostics=[]
function connectionStage(){
  return journeyStage+' (poste '+(owner.store.db.isOpen?'ouvert':'fermé')+')'
}
const lockedMac={machine_id:'atelier',is_local:false,reachable:true,ssh_configured:true,os:'Darwin',arch:'arm64',hostname:'atelier',
  bridget_version:'1.0',worker_state:'running',macos_keychain_state:'locked',clients:[],suggested_repairs:[
    {action:'macos_keychain_unlock_guide',label:'Déverrouiller le trousseau macOS',detail:''},
    {action:'macos_keychain_forget',label:'Oublier le mot de passe du trousseau',detail:'Supprime le mot de passe conservé sur ce Mac. Bridget le redemandera à la prochaine connexion.'}]}
const keychainCalls=[]
const gateway=createServer({key:readFileSync(key),cert:readFileSync(cert)},(req,res)=>{
  if(req.url.startsWith('/api/')){
    const u=new URL(req.url,'https://example.test')
    if(u.pathname==='/api/machines/keychain'){
      assert.equal(req.method,'POST')
      let raw=''
      req.on('data',part=>{raw+=part}).on('end',()=>{
        const body=JSON.parse(raw)
        keychainCalls.push(body)
        res.writeHead(200,{'Content-Type':'application/json'})
        res.end(JSON.stringify({status:!('password' in body)?'forgotten':body.password==='erreur'?'refused':'saved'}))
      })
      return
    }
    assert.equal(req.method,u.pathname==='/api/usage/refresh'?'POST':'GET')
    if(u.pathname!=='/api/session')assert.equal(req.headers['x-bridget-token'],'session-test')
    const data={
      '/api/session':{client_token:'session-test'},'/api/activity':{items:[]},
      '/api/activity/detail':{kind:'task',task:{task_id:u.searchParams.get('id'),title:'Mission du journal',state:'completed'}},
      '/api/machines':{machines:[lockedMac]},'/api/usage':{subscriptions:[],trajectories:[],headroom:{batch_allowed:false}},
      '/api/settings/wakes':{rows:[{id:'essai',owner:'Ancienne veille',connected:false,source:'watch',
        policy:null,eligible:false,next:1798435200,created:1798434100,silent:17}]},
      '/api/incidents':{tickets:[]},'/api/status':{connections:[]},'/api/settings/instance':{settings:{}}
    }
    res.writeHead(200,{'Content-Type':'application/json'})
    return res.end(JSON.stringify(data[u.pathname==='/api/usage/refresh'?'/api/usage':u.pathname]||{}))
  }
  const up=request({hostname:'127.0.0.1',port:station.portal.address().port,path:req.url,method:req.method,
    headers:{...req.headers,'x-authenticated-sub':'test'}},response=>{
    res.writeHead(response.statusCode,response.headers)
    response.pipe(res)
  })
  up.on('error',()=>res.end())
  req.pipe(up)
})
const call=(name,params={})=>sendLocal(dir,{name,params})
async function capture(name){
  journeyStage=name
  if(output)await evidence(page,output,name)
  const size=await page.evaluate(()=>{
    const r=document.querySelector('#appShell')?.getBoundingClientRect()
    const field=document.querySelector('#msg')?.getBoundingClientRect()
    return {width:innerWidth,height:innerHeight,bottom:r?.bottom,right:r?.right,input:field?.bottom,overflow:document.documentElement.scrollWidth-innerWidth}
  })
  console.log(name,size)
  assert.equal(size.bottom,size.height)
  assert.equal(size.right,size.width)
  assert.equal(size.overflow,0)
  assert.ok(size.input&&size.input<=size.height)
}
try{
  await daemon.ready()
  await listen(gateway,0,'127.0.0.1')
  const origin='https://127.0.0.1:'+gateway.address().port
  owner.config.label='Mac de l’atelier'
  relay.config.peers[0].label=owner.config.label
  relay.config.portal={port:0,origin,requireSSO:true}
  relay.config.initial=owner.id
  owner.config.measurements=relay.id
  await owner.open()
  await owner.call('link',{id:ids.f,item:'D3D-07',share:false})
  const readings=await measures(owner,relay,p,ids)
  const settings=await daemon.settings(),subscriptions=relay.accountRequest
  relay.accountRequest=(path,body)=>path==='settings/instance'?settings(body):subscriptions(path,body)
  station=(await relay.open()).station
  browser=await chromium.launch({executablePath:process.env.CHROME_BIN||'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true,args:['--mute-audio']})
  await checkDeliveryDisplay(browser)
  const screen={locale:'fr-FR',ignoreHTTPSErrors:true,viewport:{width:1420,height:900}}
  const ctx=await browser.newContext(screen)
  page=await ctx.newPage()
  page.setDefaultTimeout(7500)
  page.on('pageerror',err=>failures.push(err.message))
  let stalePreview=false,staleRefusals=0,explained=0,conflicts=0,disconnecting=false,cutting=false,interruptedReads=0,outage=false
  page.on('request',req=>{
    if(!req.url().endsWith('/api')||req.method()!=='POST')return
    const {name,station}=req.postDataJSON()||{}
    if(['connect','changes','subagents'].includes(name))
      connections.set(req,{stage:connectionStage(),name,owner:station===owner.id,outage})
  })
  page.on('response',res=>{
    const from=connections.get(res.request())
    if(from?.name==='connect'&&output)console.log('Contrôle de liaison',from.stage,'vers',connectionStage(),res.status())
    if(from&&res.status()>=400){
      const to=connectionStage(),atStop=outage
      diagnostics.push(res.json().then(body=>String(body.error||'motif absent'),()=>'réponse indisponible')
        .then(reason=>{
          console.log('Lecture refusée',from.name,from.stage,'vers',to,res.status(),
            {cible:from.owner,arrêt:from.outage,fin:atStop},reason.slice(0,320))
          if(from.name==='changes'&&from.owner&&from.outage&&res.status()===400&&
            reason!=='Poste injoignable. La liaison avec le poste du fil a été interrompue.')
            failures.push('Motif inattendu pendant la coupure de synchronisation')
        }))
    }
    if(res.status()===409&&res.url().endsWith('/api')&&res.request().postDataJSON().name==='draft')conflicts++
    else if(stalePreview&&res.status()===400&&res.url().endsWith('/api')&&res.request().postDataJSON().name==='limitChange')staleRefusals++
    else if(readings.mode==='offline'&&res.status()===400&&res.url().endsWith('/api')&&res.request().postDataJSON().name==='overview')readings.refusals++
    // Une lecture périodique peut croiser l’arrêt volontaire avant le signal hors ligne.
    else if(cutting&&!owner.store.db.isOpen&&res.status()===400&&res.url().endsWith('/api')&&
      res.request().postDataJSON().name==='subagents'&&res.request().postDataJSON().station===owner.id)interruptedReads++
    else if(disconnecting&&res.status()===401&&res.url().endsWith('/api'))return
    else if(readings.refusal&&res.status()===400&&res.url().endsWith('/api')&&res.request().postDataJSON().name==='subscription')explained++
    // Le serveur réseau s'arrête avant la base. Le motif reste contrôlé dans diagnostics.
    else if(res.status()===400&&from?.name==='changes'&&from.owner&&from.outage)return
    else if(res.status()>=400&&!res.url().includes('favicon'))
      failures.push(res.status()+' '+res.url()+' '+res.request().postDataJSON()?.name+' · poste des fils '+(owner.station.service.store.db.isOpen?'ouvert':'fermé'))
  })
  const fragment='#compte=studio%40example.test&moteur=codex&machine=berges&action=connecter'
  const limits='?view=energy&tab=limits'
  await page.goto(origin+'/bureau/'+limits+fragment)
  await page.waitForURL(origin+'/bureau/'+limits)
  assert.equal(await page.locator('input[name=code]').count(),1)
  await page.goto(origin+'/bureau/?view=energy&tab=cost&window=30')
  assert.equal(await page.locator('a[href^="/outils"]').count(),0)
  assert.equal(await page.locator('#appShell').count(),0)
  assert.ok((await page.locator('main').innerText()).includes('ligne '+relay.config.label))
  await page.locator('main img[src="vendor/bridget-logo.svg"]').evaluate(el=>el.decode())
  if(output)await evidence(page,output,'web-00-accueil')
  await page.click('#manageOnly')
  await page.locator('.serviceRoot #accountsRoot').waitFor()
  assert.equal(await page.locator('#appShell,iframe,input[name=code]').count(),0)
  await page.click('#pairDevice')
  await page.fill('input[name=name]','Mobile de test')
  await page.fill('input[name=code]',(await call('deviceCode',{station:relay.id})).code.match(/.{3}/g).join(' '))
  await page.click('[type=submit]')
  await page.waitForSelector('.ovBig')
  assert.equal(await page.locator('[data-act=usageTab][aria-pressed=true]').getAttribute('data-id'),'cost')
  assert.equal(await page.locator('[data-act=period][aria-pressed=true]').getAttribute('data-id'),'30')
  await page.click('[data-act=period][data-id="7"]')
  await page.click('[data-act=usageTab][data-id="tokens"]')
  await page.click('[data-act=returnToWork]')
  // La page assemblée doit contenir l’onglet et respecter les anciens rappels.
  const wakePage=await ctx.newPage()
  try{
    await wakePage.goto(origin+'/bureau/?view=settings&sub=wakes')
    await wakePage.locator('.wake-row').filter({hasText:'Ancienne veille'}).waitFor({timeout:6000})
    assert(await wakePage.locator('.wake-row input').isDisabled())
    assert(await wakePage.locator('[data-operation=permanent]').isDisabled())
    await wakePage.click('[data-settings-tab=appearance]')
    await wakePage.click('[data-settings-tab=wakes]')
    await wakePage.getByText('17 contrôles silencieux',{exact:false}).first().waitFor({timeout:5000})
  }finally{await wakePage.close()}
  await page.locator('.person').filter({hasText:'Pilote 3D'}).first().click()
  await page.waitForSelector('#msg')
  const childBar=page.locator('.childRequests .childAsk').filter({hasText:'Mesure des pentes'})
  await childBar.waitFor({timeout:5000})
  assert.equal(await childBar.getByRole('button',{name:'Examiner la demande de Mesure des pentes'}).count(),1)
  if(output)await evidence(page,output,'web-demandes')
  await childBar.locator('b').click({timeout:3000})
  await page.waitForSelector('.decisionFacts',{timeout:5000})
  assert.match(await page.innerText('.decisionFacts'),/mesures\.csv/)
  await page.locator('[data-act=closePanel]').click({timeout:3000})
  // Le portail connaît sa propre version. Le poste des fils atteste la sienne.
  await page.evaluate(async()=>{const {go}=await import('./ui.mjs');await go('settings','about')})
  const versions=page.locator('[data-versions]')
  await versions.waitFor({timeout:5000})
  assert.equal(await versions.locator('strong').first().textContent(),JSON.parse(readFileSync(new URL('../package.json',import.meta.url),'utf8')).version)
  assert.equal(await versions.locator('strong').count(),2)
  for(const [width,height] of [[1420,900],[390,844]]){
    await page.setViewportSize({width,height})
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))))
    assert.ok(await versions.evaluate(el=>el.scrollWidth<=el.clientWidth+1),'Versions lisibles sur '+width+' px')
    if(output)await evidence(page,output,width===390?'web-versions-mobile':'web-versions')
  }
  await page.setViewportSize({width:1420,height:900})
  await page.click('[data-settings-tab=limits]')
  const pane=page.locator('[data-limits-body]')
  const limitsHost=page.locator('[data-limit-filter]')
  await pane.locator('select[name=mode]').waitFor()
  // T011 : 8 rubriques (+ Toutes), filtre instantané et repères en consultation sans débordement.
  assert.equal(await limitsHost.locator('select[name=rubric] option').count(),9,'Toutes + huit rubriques de limites attendues')
  assert.ok(await page.locator('[data-limit-consult] .limitConsultDetails').count()>=1,'Repères en consultation visibles')
  await limitsHost.locator('input[name=filter]').fill('profondeur')
  assert.match(await page.locator('select[name=rule]').innerText(),/Profondeur/)
  await limitsHost.locator('input[name=filter]').fill('')
  await limitsHost.locator('select[name=rubric]').selectOption('all')
  await page.locator('select[name=rule]').selectOption('queue_messages')
  await pane.locator('select[name=mode]').selectOption('limit')
  await pane.locator('input[name=value]').fill('100')
  for(const [width,height] of [[1420,900],[390,844]]){
    await page.setViewportSize({width,height})
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))))
    assert.ok(await pane.evaluate(el=>el.scrollWidth<=el.clientWidth+1),'Seuil lisible sur '+width+' px')
    if(output)await evidence(page,output,width===390?'web-seuil-mobile':'web-seuil')
  }
  await page.setViewportSize({width:1420,height:900})
  // L'aperçu et le rétablissement passent par la vraie console isolée.
  // Le premier dépôt reste en pause. Aucun moteur de travail ne démarre.
  const {commands,actions:posting}=owner.station.service
  const inspect=()=>commands.limitInfo({project:p.id,rule:'queue_messages',level:'project'})
  const original=await inspect()
  assert.equal(original.local.mode,'inherit')
  const confirm=pane.getByRole('button',{name:'Confirmer',exact:true})
  const preview=async()=>{
    await pane.locator('button[type=submit]').click()
    await confirm.waitFor()
  }
  await pane.locator('input[name=value]').fill('1')
  await preview()
  assert.deepEqual(await inspect(),original)
  await confirm.click()
  await pane.locator('details summary').waitFor()
  const limited=await inspect()
  assert.deepEqual(limited.local,{mode:'limit',value:1})
  assert.equal(limited.revision,original.revision+1)
  const waiting=owner.store.waiting
  assert.deepEqual(waiting.list(ids.f),[])
  const first=waiting.add({thread:ids.f,target:ids.profile,text:'Témoin conservé'})
  waiting.mark(first.id,'held','En pause')
  const deposit={thread:ids.f,target:ids.profile,key:crypto.randomUUID(),text:'Deuxième dépôt',recipient:posting.deliveryChoice(ids.f)}
  const releaseBefore=posting.release
  posting.release=()=>{}
  try{
    assert.deepEqual(await posting.queueOffline(deposit),{thread:ids.f,key:deposit.key,accepted:false,queueFull:1})
    assert.deepEqual(waiting.list(ids.f).map(r=>r.id),[first.id])
    await pane.locator('details summary').click()
    await pane.locator('[data-limit="0"]').click()
    await confirm.waitFor()
    assert.deepEqual(await inspect(),limited)
    await confirm.click()
    await pane.locator('select[name=mode]').waitFor()
    const restored=await inspect()
    assert.deepEqual(restored.local,original.local)
    assert.deepEqual(restored.effective,original.effective)
    assert.equal(restored.revision,limited.revision+1)
    assert.equal(restored.history.length,2)
    const saved=await posting.queueOffline(deposit)
    assert.equal(saved.accepted,true)
    assert.deepEqual(await posting.queueOffline(deposit),saved)
    assert.deepEqual(waiting.list(ids.f).map(r=>r.id),[first.id,deposit.key])
    console.log('Seuil confirmé, dépôt différé, règle rétablie et reçu unique vérifiés')
  }finally{
    for(const id of [first.id,deposit.key])if(waiting.find(ids.f,id))waiting.remove(id)
    posting.release=releaseBefore
  }
  await pane.locator('select[name=mode]').selectOption('off')
  assert.equal(await pane.locator('input[name=value]').isDisabled(),true)
  // Sens inverse du portail. Le Bureau local passe par son poste de gestion
  // distant et conserve la même règle que le navigateur.
  const nativeChange=async choice=>{
    const before=await inspect()
    const selection={project:p.id,rule:'queue_messages',level:'project',preview:{revision:before.revision,choice}}
    const change=params=>owner.call('limitChange',{...params,_expectedStation:owner.id})
    const {confirmation}=await change({action:'prepare',selection})
    assert.deepEqual(await inspect(),before)
    const {view}=await change({action:'apply',confirmation})
    assert.deepEqual(view.local,choice)
    assert.equal(view.revision,before.revision+1)
  }
  await nativeChange({mode:'warn',value:1})
  await pane.locator('select[name=mode]').selectOption('limit')
  await pane.locator('input[name=value]').fill('2')
  stalePreview=true
  await pane.locator('button[type=submit]').click()
  await pane.locator('[data-limit=read]').waitFor()
  stalePreview=false
  assert.equal(staleRefusals,1)
  assert.match(await pane.innerText(),/Actualisez les limites/)
  await pane.locator('[data-limit=read]').click()
  await pane.locator('select[name=mode]').waitFor()
  assert.equal(await pane.locator('select[name=mode]').inputValue(),'warn')
  assert.equal(await pane.locator('input[name=value]').inputValue(),'1')
  await nativeChange({mode:'inherit'})
  assert.deepEqual((await inspect()).effective,original.effective)
  console.log('Changement depuis le Bureau, aperçu Web périmé refusé et relecture vérifiés')
  const inspectDuration=()=>commands.limitInfo({project:p.id,rule:'work_seconds',level:'project'})
  const initialDuration=await inspectDuration()
  const queueAtRest=await inspect()
  await page.selectOption('select[name=rule]','work_seconds')
  const unit=pane.locator('select[name=unit]')
  await unit.waitFor({state:'attached'})
  await pane.locator('select[name=mode]').selectOption('limit')
  await unit.selectOption('3600')
  await pane.locator('input[name=value]').fill('10')
  for(const [width,height] of [[1420,900],[390,844]]){
    await page.setViewportSize({width,height})
    await unit.waitFor()
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))))
    assert.ok(await pane.evaluate(el=>el.scrollWidth<=el.clientWidth+1),'Durée lisible sur '+width+' px')
    assert.ok(await pane.locator('button[type=submit]').evaluate(el=>{
      const r=el.getBoundingClientRect()
      return [r.top+3,r.bottom-3].every(y=>el.contains(document.elementFromPoint(r.x+r.width/2,y)))
    }),'Bouton de prévisualisation entièrement accessible à '+width+' px')
    if(output)await evidence(page,output,width===390?'web-duree-mobile':'web-duree')
  }
  await page.setViewportSize({width:1420,height:900})
  await preview()
  assert.match(await pane.innerText(),/Limiter à 10 h/)
  assert.deepEqual(await inspectDuration(),initialDuration)
  await confirm.click()
  await pane.locator('details summary').waitFor()
  assert.deepEqual((await inspectDuration()).local,{mode:'limit',value:36000})
  assert.equal(await unit.inputValue(),'3600')
  assert.equal(await pane.locator('input[name=value]').inputValue(),'10')
  assert.deepEqual((await inspect()).local,queueAtRest.local)
  await pane.locator('details summary').click()
  await pane.locator('[data-limit="0"]').click()
  await confirm.click()
  await pane.locator('select[name=mode]').waitFor()
  assert.deepEqual((await inspectDuration()).local,initialDuration.local)
  assert.deepEqual((await inspectDuration()).effective,initialDuration.effective)
  console.log('Durée de dix heures confirmée puis rétablie sans modifier la file')
  // Le fond est inerte. Un clic sur chaque icône doit atteindre son onglet,
  // même si une autre icône sous le dialogue occupe les mêmes coordonnées.
  for(const name of ['apparence','notifications','limits','about']){
    const tab=page.locator('[data-settings-tab="'+name+'"]')
    await tab.waitFor({timeout:3000})
    const point=await tab.evaluate(el=>{
      const {x,y,width,height}=el.querySelector('svg').getBoundingClientRect()
      const left=x+width/2,top=y+height/2
      if(!document.querySelector('#app').inert||!el.contains(document.elementFromPoint(left,top)))return null
      return {left,top}
    })
    assert.ok(point,'Icône accessible pour '+name)
    await page.mouse.click(point.left,point.top)
    await page.waitForSelector('[data-settings-tab="'+name+'"][aria-current="page"]',{timeout:3000})
  }
  await page.evaluate(async()=>{const {state}=await import('./ui.mjs');state.settings.fermer()})
  await versions.waitFor({state:'hidden',timeout:5000})
  // Un refus isolé ne doit ni fermer le fil ni rejouer une écriture.
  assert.deepEqual(await page.evaluate(async()=>{
    const {client}=await import('./client.mjs')
    const original=window.fetch
    const counts={changes:0,draft:0}
    window.fetch=(url,options)=>{
      if(url==='./api'&&options.body?.includes('testInterruption')){
        const {name}=JSON.parse(options.body)
        if(++counts[name]===1)return Promise.resolve(new Response(null,{status:401}))
        return Promise.resolve(Response.json({ok:true,value:42}))
      }
      return original(url,options)
    }
    try{
      const value=await client.changes({testInterruption:true})
      const message=await client.draft({testInterruption:true}).catch(error=>error.message)
      return {counts,value,warning:message.includes('avant de répéter'),locked:document.body.inert}
    }finally{window.fetch=original}
  }),{counts:{changes:2,draft:1},value:42,warning:true,locked:false})
  await checkReading(page)
  await checkBubbles(page)
  await checkOperations(page)
  // L'horloge simulée s'applique à toutes les pages du même contexte, même
  // après fermeture de la page qui a avancé le temps. Garder les mesures réelles.
  const clock=await page.evaluateHandle(()=>[performance.now,requestAnimationFrame])
  try{
    await checkRateLimitRecovery(browser,{...screen,storageState:await ctx.storageState()},origin,output)
    assert.ok(await clock.evaluate(([now,frame])=>now===performance.now&&frame===requestAnimationFrame),
      'La simulation du délai a remplacé l’horloge de la page mesurée')
  }finally{await clock.dispose()}
  await page.locator('.as-brand-logo img[src="vendor/bridget-logo.svg"]').evaluate(el=>el.decode())
  if(process.platform==='darwin'){
    await page.locator('[data-act=listen]').first().click()
    await page.waitForSelector('.audioPlayer [data-act=play][data-state=Pause]',{timeout:35000})
    await page.click('.audioPlayer [data-act=stop]')
    await page.waitForSelector('.audioPlayer',{state:'detached'})
  }
  const before=await page.screenshot({scale:'css',animations:'disabled'})
  await page.fill('#msg','Reprends la pente côté est. Compare le relevé avec le plan du projet.')
  await page.waitForFunction(()=>!document.querySelector('#send').disabled)
  const waitDraft=async text=>{
    for(let i=0;i<60;i++){
      const saved=await call('thread',{id:ids.f})
      if(saved.draft.text===text)return saved
      await page.waitForTimeout(100)
    }
    throw Error('Brouillon non conservé.')
  }
  const old=await waitDraft(await page.inputValue('#msg'))
  await capture('web-01-bureau')
  const panel=async name=>{
    await page.locator('#links [data-act=navMore]').click()
    await page.locator('#popup [data-act=panel][data-id="'+name+'"]').click()
  }
  const draft=await page.inputValue('#msg')
  compare(before,await page.screenshot({scale:'css',animations:'disabled'}))
  await journey(page,owner,ids,output,readings,async button=>{
    await button.click()
    assert.match(await page.innerText('#modal'),/berges/)
    assert.equal(new URL(page.url()).pathname,'/bureau/')
    if(output)await evidence(page,output,'gestion-connexion')
    await page.click('#modal [type=submit]')
    const password=page.locator('#modal [name=password]')
    await password.waitFor()
    assert.equal(await password.getAttribute('type'),'password')
    assert.equal(await page.locator('#modal [name=remember]').isChecked(),false)
    await password.fill('erreur')
    await page.check('#modal [name=remember]')
    if(output)await evidence(page,output,'gestion-trousseau')
    await page.click('#modal [type=submit]')
    await page.getByText(/Mot de passe refusé par berges/).waitFor()
    await password.fill('essai')
    await page.check('#modal [name=remember]')
    await page.click('#modal [type=submit]')
    await page.getByText('TEST',{exact:true}).waitFor()
    assert.equal(await page.locator('#modal [data-act=providerPage]').count(),1)
    const refreshed=page.waitForResponse(res=>{
      if(!res.url().endsWith('/api')||!res.ok())return false
      const {name,params}=res.request().postDataJSON()
      return name==='overview'&&params.connections&&params.refresh
    })
    await page.keyboard.press('Escape')
    await refreshed
    await page.waitForSelector('.ovAccountStations')
    // Même saisie sans passer par une connexion, sur une machine dont le trousseau est fermé.
    readings.typed.length=0
    const open=page.getByRole('button',{name:'Déverrouiller ksstore'})
    await open.click()
    if(output)await evidence(page,output,'gestion-deverrouiller')
    await password.fill('essai')
    await page.click('#modal [type=submit]')
    assert.equal(readings.typed.length,0,'Sans accord coché, rien ne part.')
    await page.check('#modal [name=remember]')
    await page.setViewportSize({width:390,height:844})
    if(output)await evidence(page,output,'gestion-deverrouiller-mobile')
    await page.setViewportSize({width:1420,height:900})
    await page.click('#modal [type=submit]')
    await page.waitForSelector('#modal',{state:'detached'})
    assert.deepEqual(readings.typed,[{path:'machines/keychain',machine_id:'ksstore',password:'essai'}])
    await page.waitForSelector('.ovAccountStations')
    // Les trois refus autrefois confondus.
    const {connections}=readings.status
    const known={engine:'codex',account_email:'studio@example.test',auth_state:'authenticated'}
    connections.push({...known,machine_id:'cartae',connection_id:'codex-cartae'},{...known,machine_id:'cartae',connection_id:'doublon'},
      {...known,machine_id:'atelier',connection_id:'codex-atelier'},{...known,machine_id:'atelier',connection_id:'account-codex-studio-atelier',managed:true})
    const settled=()=>page.waitForSelector('.ovConnectionsNotice',{state:'detached'})
    await settled()
    await page.getByRole('button',{name:'Connecter studio@example.test sur cartae'}).click()
    await page.click('#modal [type=submit]')
    await page.getByText('studio@example.test est déjà connecté sur cartae.').waitFor()
    assert.equal(await page.locator('#modal').count(),0)
    if(output)await evidence(page,output,'gestion-deja-connecte')
    await settled()
    const card=page.locator('.ovAccount').filter({hasText:'studio@example.test'})
    await card.locator('.ovAccountChange summary').click()
    await card.getByRole('button',{name:/Changer le compte/}).click()
    await page.click('#modal [type=submit]')
    const choice=page.locator('#modal [name=connection]')
    await choice.waitFor()
    assert.deepEqual(await choice.locator('option').allTextContents(),['Connexion principale','Profil studio'])
    if(output)await evidence(page,output,'gestion-choix-connexion')
    await page.keyboard.press('Escape')
    connections.splice(connections.findIndex(c=>c.managed&&c.machine_id==='berges'),1)
    readings.refusal='berges : rien n’a été inscrit. Préparation refusée sur la machine : le registre contient 506 modèles, la limite est 512 et cette connexion en ajoute 9.'
    await page.getByRole('button',{name:'Connecter studio@example.test sur berges'}).click()
    await page.click('#modal [type=submit]')
    await page.locator('#modal [role=alert]').getByText(/la limite est 512/).waitFor()
    if(output)await evidence(page,output,'gestion-refus-explique')
    await page.keyboard.press('Escape')
    delete readings.refusal
    assert.equal(explained,1)
    connections.splice(connections.findIndex(c=>c.connection_id==='codex-cartae'))
    await page.waitForSelector('.ovAccountStations')
  },async()=>{
    const dialog=page.locator('#modalBackdrop')
    const choose=async name=>{
      await page.locator('[data-repair-m]').filter({hasText:name}).first().click()
      await dialog.waitFor()
    }
    await page.locator('#accountsRoot').getByText('atelier',{exact:true}).first().click()
    await choose('Déverrouiller le trousseau macOS')
    const go=dialog.getByRole('button',{name:'Déverrouiller',exact:true})
    await page.fill('#kcPassword','erreur')
    await go.click()
    await dialog.getByText(/Cochez la case/).waitFor()
    await page.check('#kcConsent')
    await go.click()
    await dialog.getByText(/Mot de passe refusé/).waitFor()
    if(output)await evidence(page,output,'gestion-trousseau-machine')
    await page.fill('#kcPassword','essai')
    await go.click()
    await dialog.waitFor({state:'hidden'})
    await choose('Oublier le mot de passe du trousseau')
    if(output)await evidence(page,output,'gestion-trousseau-oubli')
    await dialog.getByRole('button',{name:'Exécuter'}).click()
    await dialog.waitFor({state:'hidden'})
    assert.deepEqual(keychainCalls,[{machine_id:'atelier',password:'erreur'},{machine_id:'atelier',password:'essai'},{machine_id:'atelier'}])
  })
  await panel('kairn')
  await page.getByText('Profil en travers coté',{exact:true}).first().waitFor()
  assert.equal(await page.innerText('#right .adjustShare'),'Partage')
  assert.equal(await page.innerText('#right [data-act=unlink]'),'Dissocier')
  assert.equal(await page.innerText('#right [data-act=kairnMode][data-id=choose]'),'Changer de tâche')
  assert.match(await page.innerText('#right'),/D3D-07/)
  await capture('web-10-kairn')
  await page.locator('.proofPair button').filter({hasText:'Après'}).first().click()
  await page.waitForFunction(()=>document.querySelector('.proofImage img')?.naturalWidth>0)
  await page.keyboard.press('Escape')
  await page.click('[data-act=kairnMode][data-id=memory]')
  await page.locator('details.record summary').first().click()
  await page.locator('#right [data-act=source]').first().click()
  await page.waitForSelector('#modal pre')
  assert.match(await page.innerText('#modal pre'),/profil/)
  await page.keyboard.press('Escape')
  await panel('iris')
  await page.getByText('voirie/ormes',{exact:true}).first().waitFor()
  assert.match(await page.innerText('#right'),/Mac de l’atelier/)
  assert.equal(await page.inputValue('#msg'),draft)
  await capture('web-11-iris')
  await panel('directory')
  const contact=page.locator('.roster .hit').filter({hasText:'Alignement des façades'})
  await contact.waitFor()
  assert.equal(await contact.evaluate(el=>el.matches('button.connectProfile')),true)
  assert.match(await contact.getAttribute('data-tip'),/Ajouter ce profil.*Aucun nouveau lancement/)
  const [entry]=await call('directory',{id:p.id,all:true})
  const linked=await call('agent',{project:p.id,data:{kind:'contact',name:entry.name,address:entry.address,external:entry.external,lifetime:'temporary'}})
  const other=await call('newThread',{agent:linked.id,title:'Fil déjà rattaché'})
  await page.locator('.person[data-act=agent][data-id="'+linked.id+'"]').first().waitFor()
  await panel('iris')
  await panel('directory')
  // Une fiche du terminal sans échange direct conserve un journal distinct.
  await page.locator('.roster button.connectProfile').click()
  await page.getByText('Fil déjà rattaché',{exact:true}).first().waitFor()
  const history=page.locator('.feed .contactHistory')
  await history.getByText('Les façades sont alignées.',{exact:true}).waitFor()
  assert.equal(await history.getByText('Mission en cours · Atelier · Lecture seule',{exact:true}).count(),1)
  assert.equal((await call('thread',{id:other.id})).messages.length,0)
  if(await page.locator('#right').isVisible())await page.click('[data-act=togglePanel]')
  await capture('web-historique-contact')
  await page.setViewportSize({width:390,height:844})
  await history.getByText('Les façades sont alignées.',{exact:true}).waitFor()
  await capture('web-historique-contact-mobile')
  await page.setViewportSize({width:1420,height:900})
  assert.equal((await call('thread',{id:other.id})).draft.text,'')
  await checkSidebar(page,linked.id,{id:ids.profile,latest:ids.f})
  await page.waitForFunction(t=>document.querySelector('#msg')?.value===t,draft)
  if(await page.locator('#right').isVisible())await page.click('[data-act=togglePanel]')
  const creates=[]
  const track=r=>{if(r.method()==='POST'&&r.url().endsWith('/api')&&r.postDataJSON()?.name==='newThread')creates.push(r.url())}
  page.on('request',track)
  try{
    await page.locator('.childRow [data-act=openChildThread]').filter({hasText:'Alignement des façades'}).first().click()
    await page.locator('#overview .missionFeed').getByText('Les fenêtres sont alignées.').waitFor()
    const missionFeed=page.locator('#overview .missionFeed')
    assert.equal(await missionFeed.locator('time.msgTime[datetime]:visible').count(),3)
    await missionFeed.locator('summary').first().click()
    await missionFeed.locator('.publicStep summary').click()
    await missionFeed.getByText('Deux fenêtres',{exact:true}).waitFor()
    assert.equal(await missionFeed.locator('time.msgTime[datetime]:visible').count(),4)
    assert.equal(await page.locator('.childRow [aria-current=true]').count(),1)
    await page.locator('#overview [data-act=openDirect]').click()
    await page.getByText('Fil déjà rattaché',{exact:true}).first().waitFor()
    assert.deepEqual(creates,[],'un ancien poste ne sait pas consulter via newThread')
  }finally{page.off('request',track)}
  await page.locator('.person').filter({hasText:'Pilote 3D'}).first().click()
  await page.waitForFunction(t=>document.querySelector('#msg')?.value===t,draft)
  await call('draft',{id:ids.f,version:old.version,text:'Un autre texte écrit depuis le Mac.'})
  await page.waitForFunction(()=>document.querySelector('#msg').value.startsWith('Un autre texte'))
  // Le flux en direct peut détecter le conflit avant la sauvegarde du téléphone.
  // Pour tester aussi le refus du serveur, croiser les deux écritures en vol.
  const endpoint=origin+'/bureau/api'
  let conflict
  const collide=async route=>{
    if(route.request().postDataJSON().name==='draft'&&!conflict){
      conflict=await call('draft',{id:ids.f,version:old.version+1,text:'Message enregistré sur le Mac.'})
    }
    await route.continue()
  }
  await page.route(endpoint,collide)
  const response=page.waitForResponse(r=>r.url()===endpoint&&r.request().postDataJSON().name==='draft')
  await page.fill('#msg','Un brouillon sur le téléphone.')
  assert.equal((await response).status(),409)
  await page.unroute(endpoint,collide)
  assert.equal(conflict.version,old.version+2)
  await page.click('[data-act=resolveDraft]')
  await page.click('#combine')
  const next=await waitDraft('Message enregistré sur le Mac.\n\nUn brouillon sur le téléphone.')
  assert.equal(next.version,old.version+3)
  await page.waitForSelector('#modal',{state:'detached'})
  await page.waitForSelector('#toast.bad',{state:'hidden'})
  const choose=page.waitForEvent('filechooser')
  await page.click('[data-act=attach]')
  await (await choose).setFiles({name:'Note.txt',mimeType:'text/plain',buffer:Buffer.from('Contenu joint')})
  await page.waitForSelector('.chip')
  const fullChoice=await page.innerText('.route')
  await page.setViewportSize({width:390,height:844})
  assert.equal(await page.locator('.route').isVisible(),false)
  for(const control of ['#send','.voiceToggle','[data-act=attach]'])assert.equal(await page.locator(control).isVisible(),true)
  for(const control of ['#delegate','.voicePick'])assert.equal(await page.locator(control).isVisible(),false)
  // Seules les deux missions encore ouvertes peuvent être arrêtées.
  assert.equal(await page.locator('.feed [data-act=cancelWork]').count(),2)
  assert.equal(await page.locator('.feed article[data-message] [data-act=cancelWork]').count(),0)
  assert.equal(await page.locator('#msg').getAttribute('enterkeyhint'),'send')
  await page.locator('#msg').focus()
  await page.setViewportSize({width:390,height:470})
  const send=await page.locator('#send').boundingBox()
  assert.ok(send&&send.y+send.height<=470,'Envoyer reste accessible quand la partie visible rétrécit.')
  await capture('web-mobile-clavier')
  await page.setViewportSize({width:390,height:844})
  await capture('web-02-mobile')
  await page.click('#mobileMenuBtn')
  await page.waitForSelector('.as-sidebar.is-mobile-open')
  assert.ok(await page.locator('.as-main-col').evaluate(el=>el.inert))
  await capture('web-03-agents')
  await page.click('#mobileNavBackdrop',{position:{x:358,y:260}})
  await page.click('[data-act=findMessages]')
  await page.waitForSelector('.historyHits .hit')
  await page.click('.historyHits .hit')
  await page.waitForSelector('.foundMessage')
  await page.click('#mobileComposerTools')
  await page.click('[data-act=mobilePicker]')
  await page.waitForSelector('#popup')
  await page.waitForFunction(()=>document.querySelector('.pickBody')&&document.querySelector('.modelRows'))
  await capture('web-04-choix')
  await page.evaluate(async()=>{
    const {controls}=await import(new URL('composer.mjs',location.href).href)
    const anchor=document.querySelector('.route')
    controls()
    if(document.querySelector('.route')!==anchor)throw Error('Le sélecteur a perdu son bouton.')
  })
  for(const width of [320,375,430,390]){
    await page.setViewportSize({width,height:844})
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))))
    const fits=await page.evaluate(()=>{
      const body=document.querySelector('.picker .modelList'),root=document.querySelector('#popup')?.getBoundingClientRect()
      return body&&body.scrollWidth<=body.clientWidth+1&&root?.left>=0&&root.right<=innerWidth+1&&root.top>=0&&root.bottom<=innerHeight+1
    })
    assert.ok(fits,'Réglages du modèle accessibles à '+width+' px')
  }
  await page.keyboard.press('Escape')
  await page.click('[data-act=mobileWork]')
  await page.click('#popup [data-act=theme]')
  await page.mouse.move(1,1)
  await page.waitForFunction(()=>document.getAnimations().every(a=>a.playState!=='running'||a.effect.getTiming().iterations===Infinity))
  await capture('web-05-sombre')
  journeyStage='arrêt volontaire du poste'
  const synchronization=()=>page.evaluate(async station=>{
    const response=await fetch('./api',{method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json'},
      body:JSON.stringify({name:'changes',station,params:{}})})
    const data=await response.json()
    return {status:response.status,revision:data.value?.revision,error:data.error}
  },owner.id)
  const beforeStop=await synchronization()
  assert.equal(beforeStop.status,200)
  assert.ok(beforeStop.revision)
  const closingService=owner.station.service,closeStation=closingService.close.bind(closingService)
  let interrupted
  closingService.close=async()=>{
    try{
      assert.equal(owner.store.db.isOpen,true)
      interrupted=await synchronization()
    }finally{await closeStation()}
  }
  cutting=outage=true
  await owner.close()
  assert.equal(interrupted.status,400)
  assert.match(interrupted.error,/Poste injoignable/)
  await page.waitForSelector('.offlineStatus')
  cutting=false
  assert.ok(interruptedReads<=1)
  assert.equal(await page.locator('#send').isDisabled(),true)
  assert.ok(await page.locator('#msg').isEditable())
  await capture('web-07-coupure')
  await page.click('#mobileMenuBtn')
  await page.click('#usageLink [data-id=usage]')
  await page.waitForSelector('.ovAccount:has-text("Studio")')
  assert.match(await page.innerText('#overview'),/hors ligne/)
  assert.equal(await page.locator('#overview [data-act=fixDraft]').count(),0)
  await page.click('[data-act=usageTab][data-id=tokens]')
  await page.click('[data-act=refreshOverview]')
  await page.waitForFunction(()=>document.querySelector('#overview').textContent.includes('poste des conversations ne répond pas'))
  assert.equal(await page.locator('#overview [data-act=reachMission]').count(),0)
  assert.ok(await page.locator('.ovBig').isVisible())
  if(output)await evidence(page,output,'unifie-16-coupure')
  await page.click('#tools [data-act=returnToWork]')
  journeyStage='réouverture du poste'
  await owner.open()
  outage=false
  const afterStop=await synchronization()
  assert.equal(afterStop.status,200)
  assert.ok(afterStop.revision)
  assert.notEqual(afterStop.revision,beforeStop.revision)
  await page.waitForSelector('.offlineStatus',{state:'detached'})
  const recovered=await page.evaluate(async body=>{
    const response=await fetch('./api',{method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json'},body:JSON.stringify(body)})
    return response.ok&&Array.isArray((await response.json()).value)
  },{name:'subagents',station:owner.id,params:{id:p.id}})
  assert.equal(recovered,true,'Les sous-agents sont à nouveau accessibles depuis le navigateur associé.')
  const missionLabels=await page.evaluate(async()=>{
    const {missionStatus}=await import('./mission.mjs')
    return [{},{paused:true},{ended:12},{retained:true},{state:'working'}]
      .map(row=>missionStatus({state:'mission_pending',...row}))
  })
  assert.deepEqual(missionLabels,['Remise en attente','En pause','Fin signalée','Relevé conservé','En cours'])
  // Le journal réel est indisponible avant le premier tour. Simuler les
  // réponses pour une seule mission de test, sans déclencher de travail.
  const missionId=crypto.randomUUID()
  let phase='accepted'
  const routeMission=async route=>{
    const body=route.request().postDataJSON()
    if(body?.name!=='subagents'||body.params?.mission!==missionId)return route.fallback()
    return route.fulfill({json:{ok:true,value:{phase,events:phase==='working'?
      [{type:'note',seq:1,text:'Vérification des façades commencée.'}]:[]}}})
  }
  await page.route('**/bureau/api',routeMission)
  try{
    await page.evaluate(async({missionId,id})=>{
      const {go}=await import('./ui.mjs')
      await go('destination','mission',{mission:{key:'essai',query:{id,mission:missionId,parent:crypto.randomUUID()},
        owner:'Atelier',name:'Relevé des façades'}})
    },{missionId,id:p.id})
    const feed=page.locator('#overview .missionFeed')
    await feed.getByText('Admis par Bridget',{exact:true}).waitFor()
    await feed.getByText(/La remise de la consigne reste à confirmer/).waitFor()
    assert.equal(await feed.locator('[data-act=openDirect]').count(),0)
    if(output)await evidence(page,output,'web-mission-attente')
    phase='working'
    await page.evaluate(async()=>{const {go}=await import('./ui.mjs');await go('paintOverview')})
    await feed.getByText('En cours',{exact:true}).waitFor()
    assert.doesNotMatch(await feed.innerText(),/reste à confirmer/)
    assert.equal(await feed.locator('[data-act=openDirect]').count(),1)
    if(output)await evidence(page,output,'web-mission-active')
    await page.click('#tools [data-act=returnToWork]')
  }finally{await page.unroute('**/bureau/api',routeMission)}
  console.log('Lectures des sous-agents interrompues pendant la coupure volontaire',interruptedReads)
  assert.equal(await page.inputValue('#msg'),next.draft.text)
  // Un réseau réellement coupé côté navigateur, puis un reçu perdu après acceptation.
  const testThread=await call('newThread',{agent:(await call('thread',{id:ids.f})).agent,title:'File locale témoin'})
  const actions=owner.station.service.actions,release=actions.release
  actions.release=()=>{}
  const focus=id=>page.evaluate(async id=>{
    const {go}=await import(new URL('ui.mjs',location.href))
    await go('open',id)
  },id)
  await focus(testThread.id)
  // L'insertion du navigateur respecte la longueur maximale du champ.
  // Une affectation directe de value masquerait une coupure par le navigateur.
  const complete='é漢🌍'.repeat(50000)
  await page.focus('#msg')
  await page.keyboard.insertText(complete)
  assert.ok(await page.inputValue('#msg')===complete,'Insertion intégrale des 150 000 caractères')
  await page.evaluate(async()=>{await (await import('./ui.mjs')).go('save')})
  assert.ok((await call('thread',{id:testThread.id})).draft.text===complete,'Brouillon multilingue enregistré en entier')
  await page.fill('#msg','')
  await page.evaluate(async()=>{await (await import('./ui.mjs')).go('save')})
  const clearedThread=await call('thread',{id:testThread.id})
  assert.equal(clearedThread.draft.text,'')
  assert.equal(clearedThread.version,testThread.version+2)
  console.log('Saisie et relecture intégrales de 150 000 caractères, aucun envoi')
  await ctx.setOffline(true)
  await page.waitForSelector('.offlineStatus')
  await page.evaluate(async()=>{
    const {go,fail}=await import(new URL('ui.mjs',location.href))
    await go('reload').catch(fail)
  })
  assert.equal(await page.locator('#toast').filter({hasText:'Impossible de récupérer les données du Bureau'}).isVisible(),false)
  for(const text of ['Premier texte','Second texte','À retirer']){
    await page.fill('#msg',text)
    await page.click('#send')
    await page.locator('.localMessage').getByText(text).waitFor()
  }
  await page.locator('.localMessage').filter({hasText:'Second texte'}).locator('[data-act=outboxEdit]').click()
  await page.fill('#modal [name=text]','Deuxième texte corrigé')
  await page.click('#modal [type=submit]')
  await page.locator('.localMessage').getByText('Deuxième texte corrigé').waitFor()
  const removed=page.locator('.localMessage').filter({hasText:'À retirer'})
  await removed.locator('[data-act=outboxRemove]').click()
  await removed.waitFor({state:'detached'})
  assert.equal(await page.locator('.localMessage').count(),2)
  assert.ok(await page.locator('.localMessage [data-act=outboxRemove]').first().evaluate(
    el=>el.checkVisibility({opacityProperty:true,visibilityProperty:true})))
  await capture('web-hors-ligne-envois')
  const staged=await page.evaluate(async()=>{
    const {state,go}=await import('./ui.mjs')
    const {stageOutbox}=await import('./outbox.mjs')
    const keys=[]
    for(let i=1;i<=21;i++)keys.push((await stageOutbox(state.f,'Question hors ligne '+i)).key)
    await go('paintOutbox')
    return keys
  })
  assert.equal(await page.locator('.localMessage').count(),3)
  await capture('web-file-locale')
  await page.locator('[data-act=outboxPage][aria-label="Messages précédents"]').click()
  assert.equal(await page.locator('.localMessage').count(),20)
  await page.locator('.localMessage').getByText('Premier texte').waitFor({state:'attached'})
  await page.locator('[data-act=outboxPage][aria-label="Messages suivants"]').click()
  await page.locator('.localMessage').getByText('Question hors ligne 21').waitFor({state:'attached'})
  await page.evaluate(async keys=>{
    const {state,go}=await import('./ui.mjs')
    const {changeOutbox}=await import('./outbox.mjs')
    for(const key of keys)await changeOutbox(state.f.id,key,null)
    await go('paintOutbox')
  },staged)
  assert.equal(await page.locator('.localMessage').count(),2)
  assert.equal(await page.locator('[data-act=outboxPage]').count(),0)
  const writes=[],checks=[],draftWrites=[]
  let onlineAt
  await page.route('**/bureau/api',async route=>{
    const q=route.request().postDataJSON()
    if(q.name==='draft'&&q.params.id===testThread.id)draftWrites.push(q.params.version)
    if(q.name==='receipt'&&q.params.submission?.offline){
      assert.ok(!JSON.stringify(q.params).includes('Premier texte'))
      checks.push(q.params.key)
      if(checks.length===1)return route.abort()
    }
    if(q.name!=='queueOffline')return route.continue()
    writes.push({key:q.params.key,ms:performance.now()-onlineAt})
    if(writes.length>1)return route.continue()
    const result=await route.fetch()
    assert.equal(result.status(),200)
    await route.abort()
  })
  onlineAt=performance.now()
  await ctx.setOffline(false)
  const restored=page.locator('.heldText:has-text("Deuxième texte corrigé")')
  await restored.waitFor({state:'attached'})
  const rows=owner.store.waiting.list(testThread.id)
  assert.deepEqual(rows.map(row=>row.text),['Premier texte','Deuxième texte corrigé'])
  assert.deepEqual(checks,[rows[0].id,rows[0].id])
  assert.deepEqual(writes.map(r=>r.key),rows.map(r=>r.id))
  console.log('Retour en ligne, premier dépôt et suivant en ms',writes.map(r=>Math.ceil(r.ms)))
  assert.ok(writes.every(r=>r.ms<3000))
  const frames=await page.evaluate(async()=>{
    const {frameSummary}=await import('./timings.mjs')
    await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve())))
    return frameSummary()
  })
  console.log('Mesures du navigateur',JSON.stringify(frames))
  checkDelays(frames,screenLimits)
  assert.equal(await page.locator('.localMessage').count(),0)
  await page.reload()
  await restored.waitFor({state:'attached'})
  assert.deepEqual(writes.map(r=>r.key),rows.map(r=>r.id))
  assert.deepEqual(owner.store.waiting.list(testThread.id).map(r=>r.id),rows.map(r=>r.id))
  assert.equal(await page.locator('[data-act=resolveDraft]').count(),0)
  assert.deepEqual(draftWrites,[],'Une saisie vide déjà enregistrée ne crée aucune version')
  assert.equal((await call('thread',{id:testThread.id})).version,clearedThread.version)
  // Le contrôle de vitesse ne dépend pas du nombre de saisies stockées.
  const extras=Array.from({length:21},(_,i)=>owner.store.waiting.add({
    thread:testThread.id,target:testThread.target,text:'Question en attente '+(i+1)
  }))
  const refreshQueue=()=>page.evaluate(async()=>{await (await import('./ui.mjs')).go('reload')})
  await refreshQueue()
  const nextQueue=page.locator('[data-act=heldPage][aria-label="Messages suivants"]')
  await nextQueue.waitFor()
  assert.equal(await page.locator('.heldRow').count(),20)
  // L’actualisation périodique croise volontairement le clic avant sa réponse.
  await nextQueue.evaluate(async button=>{
    const {go}=await import('./ui.mjs')
    button.click()
    await go('reload',{background:true})
  })
  const finalRow=page.locator('[data-held="'+extras.at(-1).id+'"]')
  await finalRow.waitFor()
  await refreshQueue()
  assert.equal(await page.locator('.heldRow').count(),3)
  await capture('web-file-mobile')
  const oldSize=page.viewportSize()
  await page.setViewportSize({width:1420,height:900})
  await capture('web-file-bureau')
  await finalRow.locator('[data-act=heldFirst]').click()
  await page.waitForFunction(async id=>(await import('./ui.mjs')).state.f.waitingPage?.first===id,extras.at(-1).id)
  await page.locator('[data-act=heldPage][aria-label="Messages précédents"]').click()
  await page.waitForFunction(id=>document.querySelector('[data-held]')?.dataset.held===id,extras.at(-1).id)
  await capture('web-file-retour')
  await page.setViewportSize(oldSize)
  assert.deepEqual(owner.store.waiting.list(testThread.id).map(r=>r.id),
    [extras.at(-1),...rows,...extras.slice(0,-1)].map(r=>r.id))
  assert.equal(writes.length,2)
  for(const row of [...rows,...extras])owner.store.waiting.remove(row.id)
  await refreshQueue()
  // Deux textes vraiment différents restent arbitrables, sans aucun départ.
  await ctx.setOffline(true)
  await page.waitForSelector('.offlineStatus')
  await page.fill('#msg','Saisie du téléphone hors ligne')
  await call('draft',{id:testThread.id,version:clearedThread.version,text:'Saisie du poste principal'})
  await ctx.setOffline(false)
  await page.click('[data-act=resolveDraft]')
  assert.equal(await page.inputValue('#modal [name=here]'),'Saisie du téléphone hors ligne')
  assert.equal(await page.inputValue('#modal [name=there]'),'Saisie du poste principal')
  await page.click('#combine')
  await page.waitForSelector('#modal',{state:'detached'})
  const combined='Saisie du poste principal\n\nSaisie du téléphone hors ligne'
  assert.equal(await page.inputValue('#msg'),combined)
  assert.equal((await call('thread',{id:testThread.id})).draft.text,combined)
  assert.deepEqual(owner.store.waiting.list(testThread.id),[])
  assert.deepEqual(writes.map(r=>r.key),rows.map(r=>r.id))
  actions.release=release
  await focus(ids.f)
  await page.click('#mobileMenuBtn')
  await page.click('#btnSettings')
  await page.waitForSelector('.sk-overlay')
  await capture('web-06-preferences')
  assert.ok(await page.locator('.sk-body').evaluate(el=>el.clientWidth>innerWidth*.85&&el.scrollWidth===el.clientWidth))
  assert.ok(await page.locator('.sk-head').evaluate(el=>el.scrollWidth===el.clientWidth))
  assert.ok(await page.locator('.sk-nav-list').evaluate(el=>el.scrollWidth===el.clientWidth))
  const source=attachSample(owner,readings.tracked.created*1000-62000)
  cleanup.push(()=>source.db.close())
  // Les lectures du répertoire et des missions utilisent le dossier importé.
  for(const [id,name] of [['one','atelier'],['two','plans']]){
    const folder=join(dir,'source-fictive',name)
    mkdirSync(folder)
    source.db.prepare('UPDATE projection_projects SET workspace_root=? WHERE project_id=?').run(folder,id)
  }
  try{
    await page.locator('.sk-nav').getByText('Synchronisation',{exact:true}).click()
    await page.getByText('Synchronisation désactivée',{exact:true}).waitFor()
    await owner.call('syncControl',{action:'start'})
    await page.getByText('2 fils dans 2 projets',{exact:true}).waitFor()
    assert.equal(await page.innerText('[data-sync=pause]'),'Mettre en pause')
    assert.equal(await page.innerText('[data-sync=refresh]'),'Actualiser')
    assert.ok(await page.locator('.sk-body').evaluate(el=>el.scrollWidth===el.clientWidth))
    await capture('web-12-suivi')
  }finally{await owner.call('syncControl',{action:'pause'})}
  await page.locator('.sk-nav').getByText('Appareils',{exact:true}).click()
  await page.waitForSelector('form[action="./logout"]')
  const durations=page.locator('form[data-duration]').first()
  await durations.waitFor()
  const values=()=>durations.locator('select').evaluateAll(rows=>rows.map(row=>row.value))
  assert.deepEqual(await values(),['30','1800','28800'])
  for(const name of ['days','idle','maximum'])await durations.locator('[name='+name+']').selectOption('0')
  await durations.locator('[type=submit]').click()
  await page.getByText(/Durées enregistrées sur/).first().waitFor()
  assert.deepEqual({...await relay.call('devicePolicy',{})},{days:0,idle:0,maximum:0})
  assert.ok(await durations.evaluate(el=>el.scrollWidth<=el.clientWidth))
  await capture('web-09-deconnexion')
  await durations.locator('[data-defaults]').click()
  assert.deepEqual(await values(),['30','1800','28800'])
  await page.setViewportSize({width:1420,height:900})
  assert.equal(await page.innerText('.route'),fullChoice)
  await page.locator('.sk-nav').getByText('Appareils',{exact:true}).click()
  disconnecting=true
  // Un refus de lecture peut arriver pendant que le formulaire quitte le Bureau.
  await page.evaluate(async()=>{
    const {client}=await import('./client.mjs')
    const form=document.querySelector('form[action="./logout"]')
    window.addEventListener('submit',event=>{
      if(event.target!==form)return
      const original=window.fetch
      window.fetch=(url,options)=>{
        if(url==='./api'&&options.body?.includes('lateLogoutRead'))return Promise.resolve(new Response(null,{status:401}))
        if(url==='./session')return Promise.resolve(Response.json({associated:false}))
        return original(url,options)
      }
      client.changes({lateLogoutRead:true}).catch(()=>{
        sessionStorage.setItem('lateLogoutRead',String(document.body.inert))
      }).finally(()=>{window.fetch=original})
    },{once:true})
  })
  await page.getByText('Déconnecter ce navigateur',{exact:true}).click()
  await page.waitForSelector('[name=code]')
  assert.equal(await page.evaluate(()=>sessionStorage.getItem('lateLogoutRead')),'true')
  assert.equal((await call('devices')).devices.length,0)
  assert.ok(await page.locator('form[action="./pair"]').evaluate(form=>{
    const r=form.getBoundingClientRect()
    return r.left>=0&&r.right<=innerWidth&&r.top>0&&r.bottom<=innerHeight&&document.documentElement.scrollWidth===innerWidth
  }))
  if(output)await evidence(page,output,'web-08-associer')
  disconnecting=false
  await page.fill('input[name=name]','Autre mobile de test')
  await page.fill('input[name=code]',(await call('deviceCode',{station:relay.id})).code)
  await page.click('[type=submit]')
  await page.waitForSelector('.person')
  await owner.call('syncControl',{action:'start'})
  await visibleUpdate(page,owner,source)
  await importedJourney(page,source,readings,output)
  await visibleHistory(page,owner,source,()=>capture('web-13-historique'))
  await visibleSearch(page,owner,result=>capture(result?'web-15-resultat':'web-14-recherche'))
  await visibleProject(page,owner,source,after=>output&&evidence(page,output,after?'web-projet-apres':'web-projet-avant'))
  await owner.call('syncControl',{action:'pause'})
  for(const name of ['view','tree']){
    const thread=await call('newThread',{agent:testThread.agent,title:'Reprise du fil '+name})
    await checkInterruptedView(browser,ctx,origin,owner.id,thread.id,name)
  }
  const {devices}=await call('devices')
  disconnecting=true
  await call('deviceRevoke',{id:devices[0].id,station:devices[0].station})
  await page.waitForSelector('.lockedScreen')
  assert.equal(await page.locator('#msg').count(),0)
  await page.locator('.lockedScreen a').click()
  await page.waitForSelector('[name=code]')
  await Promise.all(diagnostics)
  assert.deepEqual(failures,[])
  assert.equal(conflicts,1)
  console.log('Accès privé, deux saisies, résolution, pièce, téléphone et révocation vérifiés.')
}catch(error){
  if(page){
    console.error(failures,await page.locator('#toast,.lockedScreen,.problem').allTextContents())
    if(output)await page.screenshot({path:join(output,'web-erreur.png')}).catch(()=>{})
  }
  throw error
}finally{
  await browser?.close()
  gateway.close()
  await owner.close()
  await daemon.closeChildren()
  for(const end of cleanup)await end()
}

// Le titre et la ligne doivent suivre le fil lu même si la liste complète tarde.
async function checkSidebar(page,from,to){
  const check=await page.evaluate(async({from,to})=>{
    const {state,go}=await import('./ui.mjs')
    const original=window.fetch
    const row=id=>document.querySelector('.as-nav-stack .person[data-act=agent][data-id="'+CSS.escape(id)+'"]')
    const selected=id=>row(id)?.getAttribute('aria-current')==='true'&&row(id)?.closest('.aRow').classList.contains('on')
    const shown=id=>state.f?.agent===id&&document.querySelector('#heading .name')?.dataset.id===id&&selected(id)
    const result={before:shown(from)}
    const prior=state.f.id,draft=document.querySelector('#msg').value
    // Une ligne périmée ne doit désigner ni un autre agent ni son brouillon.
    try{await go('open',{id:prior,fromAgent:to.id})}
    catch(error){
      result.refused=error.message.includes('ne correspond plus')&&shown(from)&&
        document.querySelector('#msg').value===draft&&!row(to.id)?.hasAttribute('aria-busy')
    }
    window.fetch=async(path,opts)=>{
      if(path==='./api'&&typeof opts?.body==='string'){
        const {name}=JSON.parse(opts.body)
        if(name==='tree'&&state.f?.id===to.latest&&result.atRefresh===undefined){
          result.atRefresh=shown(to.id)&&!selected(from)&&!row(to.id)?.hasAttribute('aria-busy')
        }
      }
      return original(path,opts)
    }
    try{
      // Un choix immédiatement remplacé ne doit pas annuler le second.
      const superseded=go('agent',from,row(from))
      const change=go('agent',to.id,row(to.id))
      result.waiting=shown(from)&&row(to.id)?.getAttribute('aria-busy')==='true'
      await Promise.all([superseded,change])
      result.after=shown(to.id)&&!selected(from)&&!row(to.id)?.hasAttribute('aria-busy')
      return result
    }finally{window.fetch=original}
  },{from,to})
  assert.deepEqual(check,{before:true,refused:true,waiting:true,atRefresh:true,after:true})
}

// Le journal s'allonge pendant que la personne lit une ancienne opération.
async function checkOperations(page){
  const result=await page.evaluate(async()=>{
    const {state}=await import('./ui.mjs')
    const {renderConversation}=await import('./conversation.mjs')
    const original=state.f,request=window.fetch
    const details={steps:49,journalPartial:true,lines:['Exécution : compte technique','Alertes : autorisation requise'],machine:'monordinateur'}
    const events=Array.from({length:49},(_,i)=>({type:'note',text:'Note '+i+' ',seq:i+1}))
    const job={key:'journal-test',kind:'mission',payload:{name:'Alice'},events,details,phase:'working',started:Date.now()}
    const question={id:90101,role:'user',body:'Vérifier',job:job.key,time:job.started,meta:{},files:[]}
    const box=()=>document.querySelector('.feed [data-record="journal-test"]')
    const list=()=>box().querySelector('.stepList')
    const read=()=>list().querySelector('[data-event="52"]')
    const frame=()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))
    const offsets=[]
    window.fetch=(url,options)=>{
      if(url==='./api'&&options.body?.includes('journal-test')){
        const {name,params}=JSON.parse(options.body)
        if(name==='steps'){
          const {offset}=params
          offsets.push(offset)
          const first=params.first??1,total=(params.last??details.steps)-first+1
          const count=Math.min(50,total-offset)
          const rows=Array.from({length:count},(_,i)=>({id:first+offset+i,kind:'tool',label:'Lecture '+(first+offset+i)}))
          return Promise.resolve(Response.json({ok:true,value:{rows,next:offset+count<total?offset+count:null}}))
        }
        if(name==='stepDetail')return Promise.resolve(Response.json({ok:true,value:{text:'Mesure '+params.event}}))
      }
      return request(url,options)
    }
    try{
      state.f={...original,id:job.key,hasNewer:true,messages:[question],jobs:[job]}
      job.started=Date.now()-1217000
      renderConversation()
      const live=box().closest('.liveActivity')
      const summary=box().querySelector('summary.liveStatus')
      const clock=summary.querySelector('time')
      const initialTime=clock.textContent
      await frame()
      const dot=summary.querySelector('i').getBoundingClientRect()
      const clean=el=>!/Détails techniques|extrait incomplet|compte technique|Sous-agent/.test(el.textContent)
      const clear=live.innerText.includes('autorisation requise')&&clean(live)
      const agreed=summary.querySelector('span').textContent==='Réflexion en cours (Mac - 49 opérations)'&&
        initialTime==='20 min 17s'&&dot.width===dot.height&&dot.width>0&&clock.getBoundingClientRect().right>summary.getBoundingClientRect().right-30&&
        !/Alice|Depuis la demande|Opérations ·/.test(live.textContent)&&live.querySelectorAll('.storyNow').length===1&&
        !live.querySelector('.liveHead')&&box().open&&list().childElementCount===49
      details.steps=62
      details.more=true
      job.events=[{type:'tool',text:'Lecture'}]
      renderConversation()
      await frame()
      list().scrollTop=list().scrollHeight
      await frame()
      read().open=true
      await frame()
      list().scrollTop=640
      await frame()
      const position=list().scrollTop
      details.steps++
      renderConversation()
      await frame()
      const kept=box().open&&read().open&&read().innerText.includes('Mesure 52')&&list().scrollTop===position&&position>0
      list().scrollTop=list().scrollHeight
      details.steps++
      renderConversation()
      await frame()
      const following=list().scrollHeight-list().clientHeight-list().scrollTop<2
      job.phase='finished'
      job.result=90102
      job.ended=Date.now()
      state.f.messages.push({...question,id:job.result,role:'assistant',body:'Vérifié.'})
      renderConversation()
      await frame()
      const visible=box().open&&list().clientHeight>0&&read().open&&!list().querySelector('[data-page]')&&clean(box().closest('.answer'))
      box().open=false
      details.steps--
      renderConversation()
      const report={agreed,clear,kept,following,visible,closed:!box().open,offsets:[...offsets],rows:list().querySelectorAll('.archivedStep').length}
      // Même heure et numéros non consécutifs entre les passages.
      const time=Date.now()
      job.phase='working'
      delete job.result
      delete job.ended
      state.f.messages=[question]
      job.events=['Je commence.',null,null,'Je poursuis.',null].map((text,i)=>({
        time,seq:i+11,type:text?'note':'tool',text:text||'Lecture'
      }))
      details.steps=5
      renderConversation()
      await frame()
      const groups=()=>Array.from(document.querySelectorAll('.feed [data-record="journal-test"]'))
      const order=()=>Array.from(document.querySelectorAll('.feed .storySay,.feed [data-record="journal-test"]'),el=>el.dataset.from||el.textContent.trim().split('Je ').at(-1))
      const firstOrder=order()
      const [early,late]=groups()
      const open=!early.open&&late.open&&late.querySelector('summary span').textContent==='Réflexion en cours (Mac - 1 opération)'
      early.open=true
      await frame()
      const ids=()=>groups().map(group=>Array.from(group.querySelectorAll('.archivedStep'),el=>el.dataset.event))
      const initial=ids()
      job.events.push({time,seq:16,type:'note',text:'Je conclus.'})
      details.steps++
      renderConversation()
      await frame()
      const idle=document.querySelector('.feed .liveStatus span').textContent
      job.phase='finished'
      job.result=90102
      job.ended=Date.now()
      state.f.messages.push({...question,id:job.result,role:'assistant',body:'Vérifié.'})
      renderConversation()
      await frame()
      return {...report,firstOrder,open,initial,idle,finalOrder:order(),last:ids()}
    }finally{
      window.fetch=request
      state.f=original
      renderConversation({end:true})
    }
  })
  const firstOrder=['commence.','12','poursuis.','15'],initial=[['12','13'],['15']]
  assert.deepEqual(result,{agreed:true,clear:true,kept:true,following:true,visible:true,closed:true,offsets:[0,49,62,63],rows:63,
    firstOrder,open:true,initial,idle:'Réflexion en cours (Mac)',finalOrder:[...firstOrder,'conclus.'],last:initial})
}

async function checkBubbles(page){
  await page.evaluate(async()=>{
    const {state,go}=await import('./ui.mjs')
    const {renderConversation}=await import('./conversation.mjs')
    const original=state.f,feed=document.querySelector('.feed')
    const text='Mesure aussi les fenêtres. '.repeat(24)
    const question={id:89970,role:'user',body:text,job:'travail',time:Date.now(),meta:{},files:[]}
    try{
      state.f={...original,hasNewer:false,messages:[question],jobs:[],waiting:[]}
      for(const field of ['receipt','submission']){
        const key=crypto.randomUUID()
        await go('showSending',{thread:state.f.id,key,text,refs:[],files:[]})
        if(!feed.querySelector('.isSending'))throw Error('Texte identique confondu avec un reçu')
        state.f.messages.push({...question,id:89970+state.f.messages.length,meta:{during:'now',receipt:crypto.randomUUID(),[field]:key}})
        renderConversation()
        if(feed.querySelector('.isSending')||feed.querySelectorAll('.mine').length!==state.f.messages.length)
          throw Error('Bulle provisoire conservée après le reçu')
      }
      await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))
      const control=feed.querySelector('.mine .foldMessage')
      if(control.hidden)throw Error('Repli inaccessible')
      control.click()
      renderConversation()
      const compact=feed.querySelector('.compactMessage .mineText')
      if(!compact||Math.abs(compact.clientHeight-3*parseFloat(getComputedStyle(compact).lineHeight))>1)
        throw Error('Le message ne tient pas sur trois lignes')
      control.click()
      if(feed.querySelector('.compactMessage'))throw Error('Message toujours réduit')
      const notice={...question,id:89974,role:'assistant',job:null,meta:{personal:true},
        agentMail:{name:'Lise',copy:false},body:'Première ligne.\n'+text}
      state.f.messages=[notice,{...question,id:89975,role:'assistant',body:'Merci.',meta:{partial:true}}]
      renderConversation()
      const mail=feed.querySelector('.mine[data-message="89974"]')
      if(!mail||mail.querySelector('.mailSender')?.textContent!=='Lise'||!mail.querySelector('.mailSender img')||
        mail.querySelector('.mineText').innerText.trim()!==notice.body.trim()||!mail.querySelector('time')||
        mail.querySelector('.jobLine,[data-act=fork]')||!feed.querySelector('article[data-message="89975"]'))
        throw Error('Une information reçue doit rester distincte de la réponse du destinataire')
      if(!mail.querySelector('.mailKind[aria-label^="Information"] svg'))throw Error('Indication du courrier absente')
      const request={...notice,role:'user',body:'Demande d’un agent du projet\nVérifier la façade',id:89976}
      const urgent={...notice,agentMail:{name:'Lise',urgent:true},id:89977}
      state.f.messages=[request,urgent]
      renderConversation()
      if(!feed.querySelector('[data-message="89976"] .mailKind[aria-label^="Demande"] svg')||
        !feed.querySelector('[data-message="89977"] .mailKind[aria-label^="Urgent"] svg'))
        throw Error('Indications de demande et d’urgence manquantes')
    }finally{
      state.f=original
      await go('hideSending')
    }
  })
}

// Simuler des arrivées dans la vue, sans écrire dans l'historique du poste.
async function checkReading(page){
  const checks=await page.evaluate(async()=>{
    const {state}=await import('./ui.mjs')
    const {renderConversation}=await import('./conversation.mjs')
    const feed=document.querySelector('.feed'),original=state.f
    const messages=[]
    const append=()=>messages.push({id:90000+messages.length,role:'assistant',
      body:'Vérification du dossier '+messages.length,time:Date.now(),meta:{partial:true},files:[]})
    try{
      // Même bulle, de l’admission à la réponse. Aucune action réseau.
      const probe={key:'lecture',kind:'mission',payload:{},events:[],details:{}}
      const question={id:89980,role:'user',body:'Vérifier le plan',job:probe.key,time:Date.now(),meta:{},files:[]}
      state.f={...original,id:'lecture',hasNewer:true,messages:[question],jobs:[probe]}
      probe.phase='working'
      probe.started=Date.now()-600000
      renderConversation({end:true})
      if(feed.querySelector('.liveStatus span')?.textContent!=='Démarrage à confirmer'||
        feed.querySelector('.mine .jobLine strong')?.textContent!=='Démarrage à confirmer')
        throw Error('Une demande sans trace du tour est présentée comme active.')
      delete probe.started
      probe.details.turnObserved=true
      const states=['accepted','working','decision','finished'].map(phase=>{
        probe.phase=phase
        if(phase==='finished'){
          probe.result=89981
          state.f.messages.push({...question,id:probe.result,role:'assistant',body:'Plan vérifié.'})
        }
        renderConversation({end:true})
        const status=feed.querySelector('.mine .bubbleMeta .jobLine')
        if(!status?.parentElement.querySelector('time.msgTime')||feed.querySelector('article .jobLine'))return 'statut déplacé'
        return status.querySelector('strong')?.textContent
      })
      // Le rappel ne déplace ni le texte lu ni le bas du fil.
      const following={...question,id:89982,body:'Autre demande',job:null}
      const answer={...question,id:89981,role:'assistant',body:'Réponse détaillée.\n\n'.repeat(65)}
      const long={...question,body:'Demande sur plusieurs lignes. '.repeat(22)}
      state.f.messages=[long,answer,following,{...answer,id:89983,job:null}]
      probe.phase='working'
      delete probe.result
      renderConversation({end:true})
      const scroll=(id,dy)=>{
        const el=feed.querySelector('.mine[data-message="'+id+'"]')
        feed.scrollTop+=el.getBoundingClientRect().top-feed.getBoundingClientRect().top+dy
        feed.dispatchEvent(new Event('scroll'))
      }
      const pinned=()=>feed.querySelector('.questionPin.pinned')
      scroll(long.id,520)
      const reminder=pinned(),toggle=reminder.querySelector('button')
      const preview=reminder.querySelector('.questionText')
      // Les commandes de travail disparaissent à la fin. Mesurer la ligne
      // affichée, car le navigateur compense cette différence de hauteur.
      const position=()=>feed.querySelector('article .responseText').getBoundingClientRect().top
      const y=position()
      const collapsed=preview.clientHeight
      const compact=Math.abs(collapsed-2*parseFloat(getComputedStyle(preview).lineHeight))<2&&
        reminder.querySelector('.jobLine').textContent==='En cours'&&!!reminder.querySelector('time')
      toggle.click()
      const expanded=preview.clientHeight>collapsed&&Math.abs(position()-y)<1
      probe.phase='finished'
      probe.result=answer.id
      renderConversation()
      const refreshed=pinned()?.querySelector('.jobLine')?.textContent==='Terminé'&&
        toggle.getAttribute('aria-expanded')==='true'&&Math.abs(position()-y)<1
      toggle.click()
      const folded=preview.clientHeight===collapsed&&Math.abs(position()-y)<1
      scroll(following.id,140)
      const replaced=pinned()?.querySelector('.questionText').textContent===following.body&&toggle.hidden
      scroll(long.id,520)
      const previous=pinned()?.querySelector('.questionText').textContent===long.body.trim()
      scroll(long.id,-10)
      const restored=!pinned()
      if(![compact,expanded,refreshed,folded,replaced,previous,restored].every(Boolean))
        throw Error(JSON.stringify({compact,expanded,refreshed,folded,replaced,previous,restored}))
      // La reprise concerne le départ, même si les interventions partagent son identifiant.
      const job={key:'reprise',kind:'mission',phase:'finished',result:89999,
        payload:{recap:'memory'},details:{},events:[]}
      const inputs=[{}, {during:'now'}, {during:'next'}].map((meta,i)=>({
        id:89990+i,role:'user',body:'Demande '+i,time:Date.now()+i,job:job.key,meta,files:[]
      }))
      state.f={...original,messages:inputs,jobs:[job]}
      renderConversation({end:true})
      const notices=[...feed.querySelectorAll('.sentState')].filter(el=>el.textContent.includes('Reprise indisponible'))
      const onlyStart=notices.length===1&&notices[0].previousElementSibling?.dataset.message==='89990'
      state.f={...original,messages}
      for(let i=0;i<30;i++)append()
      renderConversation({end:true})
      const positions=[0,1,8,380,0].map(up=>{
        feed.scrollTop=feed.scrollHeight-feed.clientHeight-up
        const y=feed.scrollTop
        const passage=feed.querySelector('article .responseText')
        const selection=getSelection()
        selection.selectAllChildren(passage)
        append()
        renderConversation()
        const gap=feed.scrollHeight-feed.clientHeight-feed.scrollTop
        return passage.isConnected&&selection.toString().includes('Vérification')&&
          (up>1?feed.scrollTop===y:gap<1)
      })
      const block={type:'work',id:1,from:1,to:2,counts:{image:1},images:[{id:'essai',name:'Aperçu'}]}
      messages.at(-1).meta={partial:true,status:'running',turn:'essai',story:[block],started:Date.now()}
      renderConversation({end:true})
      const thumb=feed.querySelector('.storyThumbs .msgThumb')
      const img=document.createElement('img')
      thumb.replaceChildren(img)
      thumb.dataset.loaded='1'
      const height=feed.scrollHeight
      block.counts.read=1
      renderConversation()
      return [states,onlyStart,...positions,img.isConnected&&feed.scrollHeight===height]
    }finally{
      getSelection().removeAllRanges()
      state.f=original
      renderConversation({end:true})
    }
  })
  assert.deepEqual(checks,[['Envoi','En cours','Bloqué · Décision attendue','Terminé'],true,true,true,true,true,true,true])
}

async function checkRateLimitRecovery(browser,options,origin,output){
  const ctx=await browser.newContext(options)
  try{
    const page=await ctx.newPage()
    page.setDefaultTimeout(7500)
    await page.clock.install()
    const requests=[]
    await page.route('**/bureau/api',route=>{
      requests.push(route.request().postDataJSON().name)
      return requests.length===1?route.fulfill({status:429,json:{ok:false,error:'Limite atteinte.'}}):route.continue()
    })
    await page.goto(origin+'/bureau/')
    await page.getByRole('heading',{name:'Reprise de la lecture dans un instant'}).waitFor()
    if(output)await evidence(page,output,'web-reprise-debit-attente')
    await page.clock.fastForward(59000)
    assert.deepEqual(requests,['stations'])
    await page.clock.fastForward(2000)
    await page.locator('.person').first().waitFor()
    assert.deepEqual(requests.slice(0,2),['stations','stations'])
    assert.ok(!requests.some(name=>name==='send'||name==='upload'))
    if(output)await evidence(page,output,'web-reprise-debit-retour')
  }finally{await ctx.close()}
}

// Couper après la lecture du fil, avant que le démarrage de la page se termine.
// Le contexte de test principal doit garder sa liaison et ses brouillons.
async function checkInterruptedView(browser,session,origin,station,id,cause){
  const ctx=await browser.newContext({ignoreHTTPSErrors:true,storageState:{cookies:await session.cookies(),origins:[]}})
  try{
    const page=await ctx.newPage()
    page.setDefaultTimeout(7500)
    const names=[],failures=[]
    page.on('pageerror',err=>failures.push(err.message))
    let cut=false
    await page.route('**/bureau/api',async route=>{
      const {name,params}=route.request().postDataJSON()
      names.push(name)
      if(!cut&&name===cause&&(cause==='view'?params.thread===id:names.includes('thread'))){
        cut=true
        await ctx.setOffline(true)
        return route.abort('internetdisconnected')
      }
      return route.continue()
    })
    await page.goto(origin+'/bureau/#fil='+id+'&poste='+station)
    await page.waitForSelector('.offlineStatus')
    assert.ok(cut)
    assert.equal(await page.locator('.lockedScreen').count(),0)
    await page.fill('#msg','Saisie conservée')
    await ctx.setOffline(false)
    await page.locator('.offlineStatus').waitFor({state:'hidden',timeout:4500})
    assert.equal(await page.inputValue('#msg'),'Saisie conservée')
    assert.equal(await page.evaluate(async()=>(await import('./ui.mjs')).state.f.id),id)
    assert.equal(names.filter(n=>n==='send'||n==='queueOffline').length,0)
    assert.equal(names.filter(n=>n==='view').length,cause==='view'?1:0)
    assert.deepEqual(failures,[])
    console.log('Retour au fil sans perte de saisie ni renvoi après coupure de',cause)
  }finally{await ctx.close()}
}
