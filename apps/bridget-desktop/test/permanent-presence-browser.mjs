// Deux origines d’activité isolées. Les modules sont lus à la source sans reconstruire le paquet.
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {readFile} from 'node:fs/promises'
import {join} from 'node:path'
import {chromium} from 'playwright-core'
import {makeTlsCert,startHttpsFront,pairBrowser} from './portal-fixture.mjs'
import {stations} from './stations.mjs'
import {localHost} from '../main/bridge.mjs'

const cleanup=[]
const [desk]=await stations({after:fn=>cleanup.push(fn)},['atelier'])
const front=await startHttpsFront(makeTlsCert(desk.dir),()=>desk.station.portal.address().port)
const origin='https://127.0.0.1:'+front.address().port,base=origin+'/bureau/'
desk.config.portal={port:0,origin,requireSSO:false}
desk.binary=desk.cli='/bin/true'
let browser
try{
  await desk.open()
  const {store,station}=desk
  const p=store.editProject(store.project(desk.dir,desk.dir,'Atelier').id,{settings:{bridget:true}})
  const pilot=store.agent(p.id,{kind:'contact',name:'Camille',address:randomUUID(),pilot:true})
  const member=store.agent(p.id,{kind:'contact',name:'Martin',address:randomUUID()})
  const thread=store.newThread(pilot.id,'Travail du jour')
  store.newThread(member.id,'Relecture')
  store.message(thread.id,'user','Qui relit le plan de travail ?')
  store.message(thread.id,'assistant','Martin vérifie les légendes du plan.')
  const bridge=station.service.bridge
  const rows=[pilot,member].map((a,i)=>({agent_id:a.address,connection_id:randomUUID(),display_name:a.name,
    host:localHost,mode:'cli',agent_type:'codex',state:i?'busy':'connected',model:'gpt-5.4',
    execution:i?{state:'running',progress_age_secs:24}:undefined,
    communication_project:{host:localHost,root:p.root}}))
  rows[1].model_mismatch={pinned:rows[1].model,served:'gpt-5.5'}
  bridge.read=async(_p,args)=>args[0]==='agents'?rows:{items:[]}
  // Le journal de ce contact fictif ne doit consulter aucune session du poste.
  const journal={live:true,state:'idle',events:[],next:1,more:false,partial:false,cursor:randomUUID(),sourceId:randomUUID()}
  bridge.subagents=async(_p,q)=>q.contact?journal:[{id:'mission',agent:pilot.id,address:member.address,name:member.name,phase:'working'}]
  bridge.localTerminal=async()=>null
  browser=await chromium.launch({headless:true,...(process.env.CHROME_BIN?{executablePath:process.env.CHROME_BIN}:{})})
  const {context,page}=await pairBrowser(browser,{station,base})
  page.setDefaultTimeout(5000)
  const errors=[]
  page.on('pageerror',e=>errors.push(e.message))
  await page.route(base+'*.mjs*',async route=>{
    const mod=new URL(route.request().url()).pathname.split('/').at(-1)
    if(!/^[a-z0-9-]+\.mjs$/i.test(mod))return route.continue()
    const file=mod==='app-core.mjs'?'app.mjs':mod
    const body=await readFile(new URL('../renderer/'+file,import.meta.url))
    await route.fulfill({contentType:'text/javascript',body})
  })
  await page.goto(base+'#fil='+thread.id)
  await page.waitForSelector('#msg')
  const row=person=>page.locator('.person[data-id="'+person.id+'"]').first()
  const preview=async person=>{
    await row(person).focus()
    await row(person).press('F2')
    const card=page.locator('#agentPreview')
    await card.waitFor()
    return card.innerText()
  }
  await page.waitForFunction(()=>document.querySelector('.as-nav-stack')?.innerText.includes('GPT-5.5'))
  // Le signal du service au démarrage invalide la vue. Même sans nouveau
  // message, la prochaine confirmation doit la rendre disponible au retour.
  const confirmed=await page.evaluate(async()=>{
    const {go,state:s}=await import('./ui.mjs')
    const {tileEvent,visibleThread}=await import('./tiles.mjs')
    await go('reload')
    const id=s.f.id
    tileEvent({type:'service-ready'})
    if(visibleThread(id))throw Error('Vue conservée avant confirmation')
    await go('reload')
    const ready=!!visibleThread(id)
    tileEvent({type:'stream-disconnected'})
    if(visibleThread(id))throw Error('Vue conservée après coupure')
    return ready
  })
  assert.ok(confirmed,'Le fil inchangé doit revenir dès la confirmation du poste')
  const facts=await preview(member)
  assert.match(facts,/GPT-5.5/)
  assert.match(facts,/GPT-5.4/)
  assert.match(facts,/Demandeur\s*Camille/)
  assert.match(facts,/Progression/)
  await page.keyboard.press('Escape')
  await page.evaluate(async({pilot,thread,project})=>{
    const {state:s}=await import('./ui.mjs')
    const {navigation}=await import('./navigation.mjs')
    s.jobs=[{key:'a',kind:'mission',phase:'working',waitingForChildren:true,project,owner:pilot,thread}]
    s.f.jobs=[{kind:'mission',phase:'working',payload:{target:pilot},details:{model:'gpt-5.3',engine:'codex',lastActivity:Date.now()-24000}}]
    navigation()
  },{pilot:pilot.id,thread:thread.id,project:p.id})
  const leader=await preview(pilot)
  assert.match(leader,/Attend ses sous-agents/)
  assert.match(leader,/Supervision\s*1 mission/)
  assert.match(leader,/Joignable/)
  assert.ok(!await row(pilot).locator('.threadState.work').count())
  assert.equal(await row(member).locator('.threadState.work').count(),1)
  assert.doesNotMatch(await page.locator('body').innerText(),/Lecture interrompue/)
  if(process.env.DESKTOP_EVIDENCE)await page.screenshot({path:join(process.env.DESKTOP_EVIDENCE,'presence.png')})
  await page.keyboard.press('Escape')
  await page.evaluate(async({pilot,thread,project})=>{
    const {state:s}=await import('./ui.mjs')
    const {navigation}=await import('./navigation.mjs')
    const {agentState}=await import('./agent-peek.mjs')
    const a=s.agents.find(r=>r.id===pilot)
    if(agentState(s,a)?.[1]!=='Attend ses sous-agents')throw Error('Supervision confondue avec un travail direct')
    const fromDesk={...a,kind:'auto',address:null}
    const {agentBody}=await import('./agent-peek.mjs')
    if(!agentBody(s,null,fromDesk,'').includes('GPT-5.3'))throw Error('Modèle du Bureau absent')
    s.jobs.push({owner:pilot,thread,phase:'accepted',kind:'message',directActivity:true})
    if(agentState(s,{...a,terminal:{waiting:'waiting_for_children'}})?.[2]!=='work')throw Error('La supervision masque une activité directe')
    s.children.set(project,[])
    navigation()
  },{pilot:pilot.id,thread:thread.id,project:p.id})
  assert.doesNotMatch(await preview(member),/Demandeur/)
  await page.keyboard.press('Escape')
  rows[1].state='dnd'
  bridge.roster=null
  await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')))
  await page.waitForFunction(()=>!document.querySelector('.as-nav-stack')?.innerText.includes('GPT-5.5'))
  assert.equal(await row(member).locator('.threadState.work').count(),0)
  assert.deepEqual(errors,[])
  await context.close()
}finally{
  await browser?.close()
  front.close()
  for(const fn of cleanup.reverse())await fn()
}
