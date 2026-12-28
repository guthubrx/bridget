import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, chmodSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { Store } from '../main/store.mjs'
import { Bridge } from '../main/bridge.mjs'
import { recentContext, Actions } from '../main/actions.mjs'
import { attentionJobs } from '../renderer/worklist.mjs'
import { desktopService } from '../main/service.mjs'

test('commandes du Bureau : renommer et épingler préservent la veille, une archive peut être rouverte', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'br347-edit-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const svc = desktopService({dir,binary:'/bin/true',emit:()=>{},pick:async()=>[],confirm:async()=>false})
  t.after(() => svc.close())
  const p = svc.store.project(dir)
  const a = svc.store.agent(p.id, {name:'Local',kind:'local'})
  const f = svc.store.newThread(a.id)
  const edit = patch => svc.commands.editThread({id:f.id,patch})
  const until = Date.now()+60000
  await edit({snoozedUntil:until})
  assert.equal((await edit({title:'Nouvelle question'})).snoozedUntil,until)
  assert.equal((await edit({favorite:true})).favorite,true)
  assert.equal((await edit({archived:true})).snoozedUntil,0)
  assert.equal((await edit({archived:false})).archived,false)
  await assert.rejects(edit({archived:'false'}))
})

test('les pages de contexte couvrent tous les messages, même quand chaque texte dépasse le budget', t => {
  const {store}=withTempStore(t)
  const p=store.project('/atelier/test')
  const f=store.newThread(store.agent(p.id,{name:'Relecture',kind:'local'}).id)
  for(let n=0;n<8;n++)store.message(f.id,'assistant','Début '+n+' '+('a'.repeat(1400))+' fin '+n,{time:n})
  const options={detailed:true,maxCharsPerItem:800,totalBudget:500}
  const first=recentContext(store,f.id,options)
  assert.match(first.text,/Début 0/)
  assert.match(first.text,/Début 7/)
  let page=first,allText=page.text
  for(let i=0;i<100&&page.hasMoreText;i++){
    assert.ok(page.nextTextOffset>page.textOffset)
    page=recentContext(store,f.id,{...options,textOffset:page.nextTextOffset})
    assert.ok(page.text.length<=500)
    allText+=page.text
  }
  assert.equal(page.hasMoreText,false)
  for(let n=0;n<8;n++)assert.ok(allText.includes('fin '+n))
  assert.equal(allText.match(/a/g)?.length,8*1400)
})

function withTempStore(t) {
  const dir = mkdtempSync(join(tmpdir(), 'br347-lot2-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new Store(join(dir, 'desktop.db'))
  t.after(() => store.close())
  return { dir, store }
}

test('page figée malgré un nouvel envoi et une réponse tardive, sans couper les caractères composés', t=>{
  const {store}=withTempStore(t)
  const p=store.project('/atelier/test')
  const f=store.newThread(store.agent(p.id,{name:'Relecture',kind:'local'}).id)
  const options={detailed:true,limit:2,maxCharsPerItem:200}
  store.message(f.id,'assistant','Ancien',{time:1000})
  store.message(f.id,'assistant','x'.repeat(199)+'🌐mot',{time:3000})
  store.message(f.id,'user','Entre les deux',{time:2000})
  const first=recentContext(store,f.id,options)
  assert.ok(first.text.isWellFormed())
  assert.equal(first.hasMoreMessages,true)
  store.message(f.id,'assistant','Arrivée tardive',{time:1500})
  store.message(f.id,'user','Dernier',{time:4000})
  const frozen={...options,snapshot:first.snapshot}
  const rest=recentContext(store,f.id,{...frozen,textOffset:first.nextTextOffset})
  assert.ok(rest.text.isWellFormed())
  assert.match(rest.text,/🌐mot/)
  const older=recentContext(store,f.id,{...frozen,beforeId:first.nextBeforeId})
  assert.equal(older.text,'Réponse\nAncien')
  assert.equal(older.hasMoreMessages,false)
  assert.equal(older.totalMessages,3)
})

test('veille Snooze : silence vocal et notifications, puis levée immédiate sur décision ou échec', t => {
  const { store } = withTempStore(t)
  const p = store.project('/atelier/twinz')
  const agent = store.agent(p.id, { name: 'Pilote D3D', kind: 'auto', lifetime: 'persistent' })
  const f = store.newThread(agent.id, 'Chantier façades')
  const device = randomUUID()
  const now = Date.now()

  // Suivi vocal actif avant mise en veille
  store.voiceFollow.request({ device, action: 'set', thread: f.id, mode: 'transfer' }, now)
  assert.deepEqual(store.voiceFollow.routes(device, now).map(r => r.thread), [f.id])

  // Mise en veille pour 2 heures
  const until = now + 2 * 3600 * 1000
  const saved = store.editThread(f.id, { snoozedUntil: until })
  assert.equal(saved.snoozedUntil, until)
  assert.equal(store.tree().agents.find(a => a.id === agent.id).snoozedUntil, until)

  // Pendant la veille, voiceFollow ne sollicite pas l'appareil mais conserve l'inscription
  assert.deepEqual(store.voiceFollow.routes(device, now + 1000), [])
  assert.deepEqual(store.voiceFollow.routes(device, until + 1).map(r => r.thread), [f.id])

  // Un tour intermédiaire terminé pendant la veille n'allume pas d'alerte non lue
  const k1 = randomUUID()
  store.begin({ key: k1, thread: f.id, kind: 'mission', payload: { target: agent.id }, text: 'Point intermédiaire', version: 0 })
  store.claim(k1)
  store.progress(k1, 'working')
  store.progress(k1, 'paused')
  assert.deepEqual(attentionJobs(store.pendingJobs(), now + 2000), [])
  store.progress(k1, 'finished', { body: 'Étape intermédiaire terminée.' })
  const unseenAfterFinish = store.tree().alerts.filter(a => !a.seen)
  assert.equal(unseenAfterFinish.length, 0)
  assert.equal(store.getThread(f.id).snoozedUntil, until)

  // Une demande de décision bloquante lève immédiatement la veille et notifie François
  const k2 = randomUUID()
  store.begin({ key: k2, thread: f.id, kind: 'mission', payload: { target: agent.id }, text: 'Action sensible', version: store.getThread(f.id).version })
  store.claim(k2)
  store.progress(k2, 'decision', { details: { pending: [{ summary: 'Confirmer le déploiement' }] } })
  assert.equal(store.getThread(f.id).snoozedUntil, 0)
  assert.equal(attentionJobs(store.pendingJobs(), now + 3000).length, 1)
  assert.equal(store.tree().alerts.filter(a => !a.seen).length, 1)
  assert.deepEqual(store.voiceFollow.routes(device, now + 3000).map(r => r.thread), [f.id])
})

test('archivage et gel serveur : bridget agents sleep/wake --local-only et garde fil partagé', async t => {
  const { dir, store } = withTempStore(t)
  const logFile = join(dir, 'cli-calls.jsonl')
  const addr = randomUUID()
  const fakeCli = join(dir, 'fake-bridget.mjs')
  writeFileSync(fakeCli, `#!/usr/bin/env node
import { appendFileSync, existsSync } from 'node:fs'
const args = process.argv.slice(2)
if (args[0] === 'agents' && args[1] === '--global') {
  if (!args.includes('--all')) process.exit(1)
  const rows = [{ agent_id: ${JSON.stringify(addr)} }]
  process.stdout.write(JSON.stringify(rows) + '\\n')
  process.exit(0)
}
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + '\\n')
if(args[1]==='sleep' && args.includes('--if-unassigned') && existsSync('titulaire')){
  console.log(JSON.stringify({status:'ok',outcome:'role_protected',changed:false,agent_id:args[2],request_id:args[args.indexOf('--request-id')+1]}))
  process.exit(0)
}
process.stdout.write(JSON.stringify({ status:'ok', agent_id:args[2], request_id:args[args.indexOf('--request-id')+1], already_dormant:args[1]==='wake', tracking:{dormant:args[1]==='sleep',synchronize:false,revision:args[1]==='sleep'?1:2} }) + '\\n')
`)
  chmodSync(fakeCli, 0o700)

  const p = store.project(dir)
  const pEnabled = store.editProject(p.id, { settings: { bridget: true } })
  const contact = store.agent(p.id, { name: 'Spécialiste', kind: 'contact', address: addr, lifetime: 'persistent' })
  const f1 = store.newThread(contact.id, 'Fil 1')
  const f2 = store.newThread(contact.id, 'Fil 2')

  const bridge = new Bridge({ store, binary: fakeCli, cli: fakeCli, env: process.env })

  // Tant que Fil 2 est actif, archiver Fil 1 ne gèle pas l'agent partagé
  store.editThread(f1.id, { archived: true })
  const rShared = await bridge.setAgentDormant(pEnabled, contact, true)
  assert.equal(rShared.synced, false)
  assert.equal(rShared.reason, 'shared_active_thread')

  // Une fois Fil 2 archivé aussi, l'agent est gelé côté serveur avec --local-only
  store.editThread(f2.id, { archived: true })
  const treeAfterArchive = store.tree().agents.find(a => a.id === contact.id)
  assert.equal(treeAfterArchive.latest, null)
  assert.equal(treeAfterArchive.hasArchived, true)
  const rSleep = await bridge.setAgentDormant(pEnabled, contact, true)
  assert.equal(rSleep.synced, true)
  assert.equal(rSleep.dormant, true)

  // Désarchiver réveille explicitement l'agent
  store.editThread(f2.id, { archived: false })
  const rWake = await bridge.setAgentDormant(pEnabled, contact, false)
  assert.equal(rWake.synced, true)
  assert.equal(rWake.dormant, false)

  const calls = readFileSync(logFile, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.equal(calls.length, 2)
  assert.deepEqual(calls.map(args=>args[args.indexOf('--revision')+1]),['0','1'])
  assert.deepEqual(calls[0].slice(0, 4), ['agents', 'sleep', addr, '--local-only'])
  assert.deepEqual(calls[1].slice(0, 4), ['agents', 'wake', addr, '--local-only'])
  assert.ok(calls[0].includes('--if-unassigned'))
  assert.ok(!calls[1].includes('--if-unassigned'))

  // La décision de ne pas geler est durable. La réouverture ne doit rien réactiver.
  writeFileSync(join(dir,'titulaire'),'')
  store.editThread(f2.id,{archived:true})
  const key='frozenByBureau:'+addr,pending='pendingFreeze:'+addr
  store.setPref(pending,{thread:f2.id})
  const protectedAgent=await bridge.setAgentDormant(pEnabled,contact,true)
  assert.equal(protectedAgent.reason,'role_protected')
  assert.match(protectedAgent.notice,/sans mise en sommeil/)
  assert.equal(store.pref(key,null),null)
  assert.equal(store.pref(pending,null),null)
  store.editThread(f2.id,{archived:false})
  assert.equal((await bridge.setAgentDormant(pEnabled,contact,false)).reason,'not_frozen_by_bureau')
  store.editThread(f2.id,{archived:true})
  const legacy={state:'uncertain',requestId:randomUUID(),expected:0}
  store.setPref(key,legacy)
  assert.ok((await bridge.setAgentDormant(pEnabled,contact,true)).notice)
  assert.deepEqual(store.pref(key,null),legacy)
  assert.deepEqual(readFileSync(logFile,'utf8').trim().split('\n').map(line=>JSON.parse(line)[1]),['sleep','wake','sleep'])
})

test('recentContext borné et paginé : un message géant ne détruit pas les échanges précédents', async t => {
  const { store } = withTempStore(t)
  const p = store.project('/atelier/parix')
  const agent = store.agent(p.id, { name: 'Architecte', kind: 'auto', lifetime: 'persistent' })
  const f = store.newThread(agent.id, 'Migration moteur')

  store.message(f.id, 'user', 'Objectif initial : conserver les collisions exactes.', { time: 1000 })
  store.message(f.id, 'assistant', 'Bien noté, je garde la grille octree.', { time: 2000 })
  const huge = 'JOURNAL_DETAIL_' + 'X'.repeat(25000) + '_FIN_TRANCHE'
  store.message(f.id, 'assistant', huge, { time: 3000 })

  // Appel historique compatible (retourne une chaîne contenant toujours l'objectif initial)
  const legacyText = recentContext(store, f.id)
  assert.equal(typeof legacyText, 'string')
  assert.match(legacyText, /Objectif initial : conserver les collisions exactes/)
  assert.ok(legacyText.endsWith(huge.slice(0,1800)+'…'))
  assert.doesNotMatch(legacyText, /offset/)
  assert.ok(legacyText.length <= 10000)

  // Appel paginé détaillé avec textOffset et maxCharsPerItem personnalisés
  const page1 = recentContext(store, f.id, { detailed: true, maxCharsPerItem: 1000 })
  assert.equal(page1.totalMessages, 3)
  assert.equal(page1.includedMessages, 3)
  assert.equal(page1.hasMoreText, true)
  assert.equal(page1.nextTextOffset, 1000)

  const page2 = recentContext(store, f.id, { detailed: true, maxCharsPerItem: 1000, textOffset: 24990 })
  assert.match(page2.text, /_FIN_TRANCHE/)

  // B4 : un agent déjà gelé hors Bureau n'est jamais marqué frozenByBureau ni réveillé au désarchivage
  const extDir = mkdtempSync(join(tmpdir(), 'br347-ext-'))
  t.after(() => rmSync(extDir, { recursive: true, force: true }))
  const extLog = join(extDir, 'ext-calls.jsonl')
  const extCli = join(extDir, 'fake-ext-bridget.mjs')
  const extAddr = randomUUID()
  writeFileSync(extCli, `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
const args = process.argv.slice(2)
if (args[0] === 'agents' && args[1] === '--global') {
  process.stdout.write(JSON.stringify([{ agent_id: ${JSON.stringify(extAddr)}, tracking: { dormant: true, revision: 7 } }]) + '\\n')
  process.exit(0)
}
appendFileSync(${JSON.stringify(extLog)}, JSON.stringify(args) + '\\n')
process.stdout.write(JSON.stringify({ status: 'ok', already_dormant: true, tracking: { dormant: true, revision: 7 } }) + '\\n')
`)
  chmodSync(extCli, 0o700)
  const pExt = store.editProject(store.project(extDir).id, { settings: { bridget: true } })
  const extAgent = store.agent(pExt.id, { name: 'GelExterne', kind: 'contact', address: extAddr, lifetime: 'persistent' })
  const fExt = store.newThread(extAgent.id, 'Fil gelé ailleurs')
  const extBridge = new Bridge({ store, binary: extCli, cli: extCli, env: process.env })
  store.editThread(fExt.id, { archived: true })
  const rExtSleep = await extBridge.setAgentDormant(pExt, extAgent, true)
  assert.equal(rExtSleep.externalFreeze, true)
  assert.equal(store.pref('frozenByBureau:' + extAddr, null), null)
  store.editThread(fExt.id, { archived: false })
  const rExtWake = await extBridge.setAgentDormant(pExt, extAgent, false)
  assert.equal(rExtWake.synced, false)
  assert.equal(rExtWake.reason, 'not_frozen_by_bureau')

  // M5 : archivage pendant une mission en cours mémorise pendingFreeze et l'applique à la clôture du job
  const defAddr = randomUUID()
  const defAgent = store.agent(pExt.id, { name: 'GelDifféré', kind: 'contact', address: defAddr, lifetime: 'persistent' })
  const fDef = store.newThread(defAgent.id, 'Fil occupé')
  const defCliLog = join(extDir, 'def-calls.jsonl')
  const defCli = join(extDir, 'fake-def-bridget.mjs')
  writeFileSync(defCli, `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
const args = process.argv.slice(2)
if (args[0] === 'agents' && args[1] === '--global') {
  process.stdout.write(JSON.stringify([{agent_id:${JSON.stringify(defAddr)}}])+'\\n')
  process.exit(0)
}
appendFileSync(${JSON.stringify(defCliLog)}, JSON.stringify(args) + '\\n')
process.stdout.write(JSON.stringify({ status:'ok',agent_id:args[2],request_id:args[args.indexOf('--request-id')+1],already_dormant:false,tracking:{dormant:true,synchronize:false,revision:2} }) + '\\n')
`)
  chmodSync(defCli, 0o700)
  const defBridge = new Bridge({ store, binary: defCli, cli: defCli, env: process.env })
  const jobKey = randomUUID()
  store.begin({ key: jobKey, thread: fDef.id, kind: 'mission', payload: { target: defAgent.id }, text: 'Travail long', version: 0 })
  store.claim(jobKey)
  store.progress(jobKey, 'working')
  store.editThread(fDef.id, { archived: true })
  const rInFlight = await defBridge.setAgentDormant(pExt, defAgent, true)
  assert.equal(rInFlight.synced, false)
  assert.equal(rInFlight.reason, 'job_in_flight')
  assert.equal(rInFlight.pendingFreeze, true)
  store.progress(jobKey, 'finished', { body: 'Fini.' })
  await defBridge.applyPendingFreezeForThread(fDef.id)
  const defCalls = readFileSync(defCliLog, 'utf8').trim().split('\n').map(l => JSON.parse(l))
  assert.equal(defCalls.length, 1)
  assert.deepEqual(defCalls[0].slice(0, 4), ['agents', 'sleep', defAddr, '--local-only'])

  // M9 : les fils archivés ne bloquent pas le plafond de 24 écoutes vocales par appareil
  const dev24 = randomUUID()
  for (let i = 0; i < 24; i++) {
    const tf = store.newThread(agent.id, 'Archive vocale ' + i)
    store.voiceFollow.request({ device: dev24, action: 'set', thread: tf.id, mode: 'also' }, 1000 + i)
    store.editThread(tf.id, { archived: true })
  }
  const activeVoiceThread = store.newThread(agent.id, 'Fil actif 25')
  store.voiceFollow.request({ device: dev24, action: 'set', thread: activeVoiceThread.id, mode: 'also' }, 5000)
  assert.deepEqual(store.voiceFollow.routes(dev24, 5000).map(r => r.thread), [activeVoiceThread.id])

  // M10 : sameAgentContext conserve début et conclusion sans mentionner d'offset interactif
  const fAuto = store.newThread(agent.id, 'Reprise auto avec début et fin')
  const kAuto = randomUUID()
  store.begin({ key: kAuto, thread: fAuto.id, kind: 'mission', payload: { target: agent.id }, text: 'Analyse complète', version: 0 })
  store.claim(kAuto)
  store.progress(kAuto, 'finished', { body: huge })
  const actions = new Actions({ store, bridge: defBridge, workspace: {}, local: {}, emit: () => {} })
  const autoCtx = actions.sameAgentContext(store.getThread(fAuto.id), 4000)
  assert.match(autoCtx, /JOURNAL_DETAIL_/)
  assert.match(autoCtx, /_FIN_TRANCHE/)
  assert.doesNotMatch(autoCtx, /suite disponible à l’offset/)
})

test('la veille porte sur le fil, les autres conversations restent accessibles', t => {
  const {store}=withTempStore(t)
  const p=store.project('/atelier/veille')
  const a=store.agent(p.id,{name:'Équipe',kind:'local'})
  const f=store.newThread(a.id,'Actif')
  const g=store.newThread(a.id,'Plus récent')
  const h=store.newThread(a.id,'Réponse attendue')
  const now=Date.now()
  store.editThread(g.id,{snoozedUntil:now+60000})
  store.editThread(h.id,{snoozedUntil:now+30000})
  const tree=store.tree()
  assert.equal(tree.agents.find(row=>row.id===a.id).latest,f.id)
  assert.deepEqual(tree.snoozed.map(row=>row.id),[h.id,g.id])
  store.editThread(h.id,{archived:true})
  store.editThread(g.id,{snoozedUntil:now-1})
  assert.equal(store.tree().agents.find(row=>row.id===a.id).latest,g.id)
  assert.deepEqual(store.tree().snoozed,[])
})

test('un reçu de gel étranger ou absent ne donne jamais le droit de réveiller un agent', async t=>{
  const {dir,store}=withTempStore(t)
  const address=randomUUID(),cli=join(dir,'incomplet.mjs'),log=join(dir,'commandes')
  const p=store.project(dir)
  store.setPref('prefs',{bridget:true})
  const a=store.agent(p.id,{name:'Relecture',kind:'contact',address,lifetime:'persistent'})
  const f=store.newThread(a.id,'Essai')
  store.editThread(f.id,{archived:true})
  writeFileSync(cli,`#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
const args=process.argv.slice(2)
appendFileSync(${JSON.stringify(log)},args.join(' ')+'\\n')
console.log(JSON.stringify(args[1]==='--global'?[{agent_id:${JSON.stringify(address)},tracking:{dormant:false,revision:3}}]:
 {status:'ok',agent_id:args[2],request_id:'étranger',already_dormant:false,tracking:{dormant:true,synchronize:false,revision:4}}))
`)
  chmodSync(cli,0o700)
  const bridge=new Bridge({store,cli,binary:cli,env:process.env})
  const r=await bridge.setAgentDormant(p,a,true)
  assert.equal(r.synced,false)
  assert.ok(r.notice)
  store.editThread(f.id,{archived:false})
  const wake=await bridge.setAgentDormant(p,a,false)
  assert.equal(wake.synced,false)
  const recorded=readFileSync(log,'utf8')
  assert.match(recorded,/agents sleep .*--revision 3 /)
  assert.doesNotMatch(recorded,/agents wake /)
})

test('la reprise de la file respecte une réactivation non confirmée même après redémarrage', async t=>{
  const {dir,store}=withTempStore(t)
  const p=store.project(dir),address=randomUUID()
  const a=store.agent(p.id,{name:'Relecture',kind:'contact',address,lifetime:'persistent'})
  const f=store.newThread(a.id,'Essai')
  const row=store.waiting.add({thread:f.id,target:a.id,text:'Suite'})
  const key='frozenByBureau:'+address
  store.setPref(key,{state:'frozen',revision:4,requestId:randomUUID(),wakeId:randomUUID()})
  store.close()
  const reopened=new Store(join(dir,'desktop.db'))
  t.after(()=>reopened.close())
  const bridge=new Bridge({store:reopened,cli:'/bin/false',binary:'/bin/false',env:process.env})
  const actions=new Actions({store:reopened,bridge,emit:()=>{}})
  const sent=[]
  actions.send=async q=>sent.push(q.key)
  await actions.releaseNext(f.id,false)
  assert.deepEqual(sent,[])
  assert.equal(reopened.waiting.list(f.id)[0].state,'held')
  reopened.setPref(key,null)
  await actions.releaseNext(f.id,false)
  assert.deepEqual(sent,[row.id])
})
