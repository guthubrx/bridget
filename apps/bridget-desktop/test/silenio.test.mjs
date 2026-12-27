import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createMockSilenio } from './silenio-fixture.mjs'
import { lstatSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { Store } from '../main/store.mjs'
import { Actions } from '../main/actions.mjs'
import { SilenioClient, defaultSocketPath, resolveSilenioConfig, sanitizeScopeConfig, validateScopeKey } from '../main/silenio.mjs'
import { desktopService } from '../main/service.mjs'
import { allowedRemote, handleRemote } from '../main/network.mjs'

test('defaultSocketPath résout macOS, Linux XDG et surcharge SILENIO_SOCKET', () => {
  assert.equal(defaultSocketPath({ HOME: '/Users/alice' }, 'darwin'), '/Users/alice/Library/Application Support/Silenio/silenio.sock')
  assert.equal(defaultSocketPath({ HOME: '/home/alice' }, 'linux'), '/home/alice/.local/share/Silenio/silenio.sock')
  assert.equal(defaultSocketPath({ HOME: '/home/alice', XDG_DATA_HOME: '/srv/xdg' }, 'linux'), '/srv/xdg/Silenio/silenio.sock')
  assert.equal(defaultSocketPath({ SILENIO_SOCKET: '/tmp/custom.sock' }, 'darwin'), '/tmp/custom.sock')
})

test('Silenio absent : détection discrète à false sans erreur ni trace', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bridget-silenio-absent-'))
  try {
    const store = new Store(join(dir, 'desktop.db'))
    const client = new SilenioClient({ dir, store, socketPath: join(dir, 'absent.sock') })
    const st = await client.refresh({ force: true })
    assert.equal(st.detected, false)
    assert.equal(st.configured, false)
    assert.equal(st.authorized, false)
    assert.equal(st.catalog, null)
    store.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('validation de clé, stockage 0600, non-exposition et catalogue', async () => {
  const mock = createMockSilenio()
  const dir = mkdtempSync(join(tmpdir(), 'bridget-silenio-key-'))
  await mock.start()
  try {
    const store = new Store(join(dir, 'desktop.db'))
    const client = new SilenioClient({ dir, store, socketPath: mock.socketPath })
    const before = await client.refresh({ force: true })
    assert.equal(before.detected, true)
    assert.equal(before.version, '1.2.3')
    assert.equal(before.configured, false)

    await assert.rejects(() => client.setKey('mauvaise-cle-12345'), /refusée/i)
    assert.equal(client.hasKey(), false)

    const service = { commands: {
      silenioSetKey: ({key}) => client.setKey(key),
      silenioClearKey: () => client.clearKey()
    } }
    const web = (name, params = {}) => handleRemote(service, { name, params }, 'navigateur')
    const after = await web('silenioSetKey', {key: mock.apiKey})
    await assert.rejects(web('silenioSetKey', {key: 'cle-refusee-1234'}), /refusée/i)
    assert.equal(client.readKey(), mock.apiKey)
    assert.equal(after.detected, true)
    assert.equal(after.configured, true)
    assert.equal(after.authorized, true)
    assert.equal(after.engineReady, true)
    assert.equal(after.catalog.listes.length, 3)
    assert.equal(JSON.stringify(after).includes(mock.apiKey), false)

    const st = lstatSync(join(dir, 'silenio.key'))
    assert.equal(st.mode & 0o777, 0o600)

    const cleared = await web('silenioClearKey')
    assert.equal(client.hasKey(), false)
    assert.equal(cleared.configured, false)
    assert.equal(cleared.authorized, false)
    store.close()
  } finally {
    await mock.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('héritage en cascade Global -> Projet métier -> Projet -> Dossier -> Sous-dossier -> Agent -> Fil + multi-dossiers fail-safe', () => {
  const bpId = randomUUID(), projId = randomUUID(), lblParent = randomUUID(), lblChild = randomUUID(), lblAlt = randomUUID(), agentId = randomUUID(), threadId = randomUUID()
  const tree = {
    businessProjects: [{ id: bpId, name: 'SNCF' }],
    projects: [{ id: projId, name: 'Vigi360', business_project: bpId }],
    labels: [
      { id: lblParent, name: 'Clients', parent: null },
      { id: lblChild, name: 'Confidentiel', parent: lblParent },
      { id: lblAlt, name: 'Public', parent: null }
    ],
    agentLabels: [{ agent: agentId, label: lblChild }],
    groups: [],
    agents: [{ id: agentId, name: 'Pilote', project: projId, business_project: bpId }],
    thread: { id: threadId, title: 'Contrat', agent: agentId, project: projId }
  }
  const scopes = {
    global: { enabled: false, profile: 'equilibre', mode: 'jetons', listMode: 'all' },
    ['bp:' + bpId]: { enabled: true, profile: 'lisible' },
    ['project:' + projId]: { listMode: 'custom', dictionaries: ['dict-perso'], exceptions: ['exc-public'] },
    ['label:' + lblParent]: { profile: 'prudent' },
    ['label:' + lblChild]: { mode: 'biffure' }
  }

  const r1 = resolveSilenioConfig(tree, scopes, { scopeType: 'thread', scopeId: threadId })
  assert.equal(r1.effective.enabled, true)
  assert.equal(r1.sources.enabled.scope, 'bp:' + bpId)
  assert.equal(r1.effective.profile, 'prudent')
  assert.equal(r1.sources.profile.scope, 'label:' + lblParent)
  assert.equal(r1.effective.mode, 'biffure')
  assert.equal(r1.sources.mode.scope, 'label:' + lblChild)
  assert.equal(r1.effective.lists, null)

  // L’ancienne préférence de l’agent ne peut pas annuler le projet métier.
  scopes['agent:' + agentId] = { enabled: false }
  const r2 = resolveSilenioConfig(tree, scopes, { scopeType: 'thread', scopeId: threadId })
  assert.equal(r2.effective.enabled, true)
  assert.equal(r2.sources.enabled.scope, 'bp:' + bpId)

  // Multi-dossiers sur un agent sans surcharge propre : le dossier le plus protecteur l'emporte
  delete scopes['agent:' + agentId]
  delete scopes['bp:' + bpId]
  scopes['label:' + lblParent] = { enabled: true, profile: 'prudent', listMode: 'custom', dictionaries: ['dict-perso'], exceptions: [] }
  scopes['label:' + lblAlt] = { enabled: false, profile: 'lisible', listMode: 'custom', dictionaries: ['dict-auto'], exceptions: ['exc-public'] }
  tree.agentLabels = [{ agent: agentId, label: lblAlt }, { agent: agentId, label: lblChild }]
  const r3 = resolveSilenioConfig(tree, scopes, { scopeType: 'agent', scopeId: agentId })
  assert.equal(r3.effective.enabled, true)
  assert.equal(r3.effective.profile, 'prudent')
  assert.equal(r3.effective.mode, 'biffure')
  assert.deepEqual(r3.effective.dictionaries.sort(), ['dict-auto', 'dict-perso'])
  assert.deepEqual(r3.effective.exceptions, ['exc-public'])

  // Validation des clés de portée et configuration
  assert.equal(validateScopeKey('global'), 'global')
  assert.equal(validateScopeKey('agent:' + agentId), 'agent:' + agentId)
  assert.throws(() => validateScopeKey('unknown:' + agentId))
  assert.equal(sanitizeScopeConfig({}), null)
  assert.deepEqual(sanitizeScopeConfig({ enabled: true, profile: 'prudent', listMode: 'custom', dictionaries: ['d1'] }), {
    enabled: true, profile: 'prudent', listMode: 'custom', dictionaries: ['d1']
  })
})

test('masquage sortant fail-closed, restitution locale, expiration handle et garde résumé cloud', async () => {
  const mock = createMockSilenio()
  const dir = mkdtempSync(join(tmpdir(), 'bridget-silenio-e2e-'))
  await mock.start()
  try {
    const store = new Store(join(dir, 'desktop.db'))
    const proj = store.project('/tmp/projet-silenio', '/tmp/projet-silenio', 'Projet Silenio')
    store.editProject(proj.id, { settings: { bridget: true } })
    const contact = store.agent(proj.id, {name:'Modèle installé',kind:'local',options:{localModel:'local'}})
    const th = store.newThread(contact.id, 'Échange protégé')
    const silenio = new SilenioClient({dir,store,socketPath:mock.socketPath})
    await silenio.setKey(mock.apiKey)
    const sentCalls = []
    const local = {
      assert:async model=>assert.equal(model,'local'),
      history:()=>[],
      chat:async (_key,input)=>{
        sentCalls.push(input.messages.at(-1).content)
        return 'Noté pour [PERSONNE_1] chez [ORGANISATION_1].'
      }
    }
    const workspace = { content: async () => [] }
    const events = []
    const actions = new Actions({ store, bridge:{}, local, workspace, silenio, emit: e => events.push(e) })

    // 1. Protection activée sur le projet
    store.setSilenioScope('project:' + proj.id, { enabled: true, maskLocal:true, profile: 'equilibre', mode: 'jetons' })

    // Aperçu avant envoi (sans créer de conversation Silenio)
    const preview = await silenio.previewForThread(th.id, 'Rendez-vous avec Jean Dupont chez Acme Corp.')
    assert.equal(preview.texte.includes('Jean Dupont'), false)
    assert.equal(preview.texte.includes('[PERSONNE_1]'), true)
    assert.equal(store.getSilenioThread(th.id), null)

    // Envoi réel : le fil reçoit le texte clair localement, le modèle local reçoit uniquement le texte masqué
    const k1 = randomUUID()
    const draft1 = 'Bonjour Jean Dupont de Acme Corp à Paris.'
    store.draft(th.id, 0, { text: draft1, files: [] })
    await actions.send({ key: k1, thread: th.id, target: contact.id, text: draft1, version: 1 })
    assert.equal(sentCalls.length, 1)
    assert.equal(sentCalls[0].includes('Jean Dupont'), false)
    assert.equal(sentCalls[0].includes('[PERSONNE_1]'), true)
    assert.equal(sentCalls[0].includes('[ORGANISATION_1]'), true)

    const handle1 = store.getSilenioThread(th.id)?.handle
    assert.ok(handle1 && handle1.length === 32)
    const userMsg = store.all("SELECT * FROM messages WHERE thread=? AND role='user'", th.id)[0]
    assert.equal(userMsg.body, draft1)
    assert.equal(userMsg.meta.silenio.masked, true)
    assert.equal(userMsg.meta.silenio.maskedText.includes('[PERSONNE_1]'), true)

    // 2. Réponse de l'agent avec jeton masqué -> restitution locale automatique
    const job1 = store.job(k1)
    await actions.restoreMessage(job1.result)
    const assistantMsg = store.one('SELECT * FROM messages WHERE id=?', job1.result)
    assert.equal(assistantMsg.body, 'Noté pour Jean Dupont chez Acme Corp.')
    assert.equal(assistantMsg.meta.silenioRestored, true)
    assert.equal(assistantMsg.meta.silenioMasked, 'Noté pour [PERSONNE_1] chez [ORGANISATION_1].')

    // 3. Fail-closed : Silenio renvoie liste_absente -> envoi bloqué, zéro appel bridge, brouillon conservé
    store.setSilenioScope('project:' + proj.id, { enabled: true, listMode: 'custom', dictionaries: ['list-missing'], exceptions: [] })
    const k2 = randomUUID()
    const draft2 = 'Secret de Jean Dupont'
    const curVer = store.getThread(th.id).version
    store.draft(th.id, curVer, { text: draft2, files: [] })
    await assert.rejects(
      () => actions.send({ key: k2, thread: th.id, target: contact.id, text: draft2, version: curVer + 1 }),
      /absente ou suspendue/i
    )
    assert.equal(sentCalls.length, 1)
    assert.equal(store.job(k2), undefined)
    assert.equal(store.getThread(th.id).draft.text, draft2)

    // 4. Expiration du handle (>24h) lors d'un nouvel envoi : recrée un handle propre sans échouer
    store.setSilenioScope('project:' + proj.id, { enabled: true })
    mock.state.conversations.delete(handle1)
    const k3 = randomUUID()
    await actions.send({ key: k3, thread: th.id, target: contact.id, text: draft2, version: curVer + 1 })
    assert.equal(sentCalls.length, 2)
    assert.equal(sentCalls[1].includes('Jean Dupont'), false)
    const handle2 = store.getSilenioThread(th.id)?.handle
    assert.ok(handle2 && handle2 !== handle1)

    // 5. Fail-closed quand Silenio est arrêté : envoi strictement bloqué, brouillon conservé
    await mock.stop()
    const k4 = randomUUID()
    const v4 = store.getThread(th.id).version
    store.draft(th.id, v4, { text: 'Message bloqué Jean Dupont', files: [] })
    await assert.rejects(
      () => actions.send({ key: k4, thread: th.id, target: contact.id, text: 'Message bloqué Jean Dupont', version: v4 + 1 }),
      /injoignable|bloqué/i
    )
    assert.equal(sentCalls.length, 2)
    assert.equal(store.getThread(th.id).draft.text, 'Message bloqué Jean Dupont')

    // 6. Réponse reçue pendant que Silenio est arrêté : message conservé avec erreur récupérable
    const pending = Number(store.message(th.id,'assistant','Réponse pour [PERSONNE_1].'))
    const offlineReply = await actions.restoreMessage(pending)
    assert.equal(offlineReply.body, 'Réponse pour [PERSONNE_1].')
    assert.ok(offlineReply.meta.silenioRestoreError)

    store.close()
  } finally {
    await mock.stop().catch(() => {})
    rmSync(dir, { recursive: true, force: true })
  }
})

test('garde confidentialité : prepareBrief bloque le résumé vocal cloud sur un fil protégé par Silenio', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bridget-silenio-brief-'))
  try {
    const svc = desktopService({
      dir,
      binary: '/bin/true',
      emit: () => {},
      pick: async () => [],
      confirm: async () => false,
      env: { ...process.env, SILENIO_SOCKET: join(dir, 'absent.sock') }
    })
    const tree = await svc.commands.tree()
    assert.equal(tree.silenio.detected, false)

    const proj = svc.store.project('/tmp/p-brief', '/tmp/p-brief', 'Projet Brief')
    const ag = svc.store.agent(proj.id, { name: 'Agent', kind: 'auto' })
    const th = svc.store.newThread(ag.id, 'Fil sensible')
    const msgId = svc.store.message(th.id, 'assistant', 'Texte sensible restitué localement.')
    svc.commands.silenioSaveScope({ scope: 'project:' + proj.id, config: { enabled: true } })

    assert.throws(
      () => svc.commands.prepareBrief({ id: msgId }),
      /protégée par Silenio/i
    )
    // Vérifie aussi que SpokenBriefService.effectiveConfig force 'complet' (bloque brief + learnWords cloud)
    const msg = svc.store.one('SELECT * FROM messages WHERE id=?', msgId)
    const eff = svc.actions.local.brief.effectiveConfig(svc.store, msg)
    assert.equal(eff.level, 'complet')
    assert.equal(eff.silenioBlocked, true)

    assert.equal(allowedRemote('silenioSetKey'), true)
    assert.equal(allowedRemote('silenioClearKey'), true)
    assert.equal(allowedRemote('silenioStatus'), true)

    await svc.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('correctifs revue : 404 liste_absente sans rejeu, listMode all efface listes parentes, sérialisation FIFO et réponse externe refusée', async () => {
  const mock = createMockSilenio()
  const dir = mkdtempSync(join(tmpdir(), 'bridget-silenio-review-'))
  await mock.start()
  try {
    const store = new Store(join(dir, 'desktop.db'))
    const proj = store.project('/tmp/p-rev', '/tmp/p-rev', 'Projet Rev')
    store.editProject(proj.id, { settings: { bridget: true } })
    const ag = store.agent(proj.id, { name: 'Agent Rev', kind: 'auto' })
    const th = store.newThread(ag.id, 'Fil Rev')
    const silenio = new SilenioClient({ dir, store, socketPath: mock.socketPath })
    await silenio.setKey(mock.apiKey)

    // 1. listMode: 'all' à un niveau intermédiaire remet à zéro les listes du grand-parent
    const lbl = store.ensureLabelPath(['Dossier A'])
    store.setAgentLabels({ agents: [ag.id], add: [lbl.id], manual: true })
    store.setSilenioScope('global', { enabled: true, listMode: 'custom', dictionaries: ['dict-perso'], exceptions: ['exc-public'] })
    store.setSilenioScope('project:' + proj.id, { listMode: 'all' })
    store.setSilenioScope('label:' + lbl.id, { listMode: 'custom', dictionaries: ['dict-auto'] })
    const resTree = silenio.resolveForThread(th.id)
    assert.deepEqual(resTree.effective.dictionaries, ['dict-auto'])
    assert.deepEqual(resTree.effective.exceptions, [])

    // 2. 404 liste_absente avec un handle actif ne déclenche PAS un second /v1/mask
    store.setSilenioScope('project:' + proj.id, null)
    store.setSilenioScope('label:' + lbl.id, null)
    store.setSilenioScope('global', { enabled: true, listMode: 'all' })
    const first = await silenio.maskForThread(th.id, 'Bonjour Jean Dupont')
    assert.ok(first.conversation)
    store.setSilenioScope('thread:' + th.id, { listMode: 'custom', dictionaries: ['list-missing'], exceptions: [] })
    const beforeCalls = mock.state.calls.filter(c => c.url === '/v1/mask').length
    await assert.rejects(() => silenio.maskForThread(th.id, 'Autre texte Jean Dupont'), /absente ou suspendue/i)
    const afterCalls = mock.state.calls.filter(c => c.url === '/v1/mask').length
    assert.equal(afterCalls - beforeCalls, 1, 'Un seul appel /v1/mask : aucun rejeu sur liste_absente')

    // 3. Sérialisation FIFO des requêtes POST concurrentes
    store.setSilenioScope('thread:' + th.id, null)
    const [p1, p2] = await Promise.all([
      silenio.previewForThread(th.id, 'Premier Jean Dupont'),
      silenio.previewForThread(th.id, 'Second Acme Corp')
    ])
    assert.equal(p1.texte.includes('[PERSONNE_1]'), true)
    assert.equal(p2.texte.includes('[ORGANISATION_1]'), true)

    // Une réponse ou une autorisation pourrait faire reprendre les lectures distantes.
    const taskId = randomUUID()
    const childId = randomUUID()
    const reqId = randomUUID()
    const jobKey = randomUUID()
    const respondCalls = []
    const bridge = {
      call: async (_p, name, args) => {
        if (name === 'bridget_task_status') {
          return {
            task_id: taskId,
            round: 1,
            status: 'working',
            child_agent_id: childId,
            pending_requests: [{ request_id: reqId, verdict: 'parent', offered: ['accept', 'decline'], summary: 'Question', kind: 'question' }]
          }
        }
        respondCalls.push({ name, args })
        return { state: 'answered', request_id: reqId, decision: args.decision }
      },
      attention: async () => ({
        rows: [{ id: reqId, request: reqId, options: ['accept', 'decline'], facts: { duration: 'once', command: 'echo', cwd: '/tmp', paths_cited: ['/tmp/a'], effects: { network: false, command: true, file_write: false } } }],
        truncated: false
      })
    }
    store.run(
      'INSERT INTO jobs(key,thread,project,kind,phase,payload,started,task,child,details) VALUES(?,?,?,?,?,?,?,?,?,?)',
      jobKey, th.id, proj.id, 'mission', 'decision', JSON.stringify({ target: ag.id }), Date.now(), taskId, childId,
      JSON.stringify({ round: 1, pending: [{ request_id: reqId, verdict: 'parent', offered: ['accept', 'decline'] }] })
    )
    const actions = new Actions({ store, bridge, workspace: { content: async () => [] }, silenio, emit: () => {} })
    await assert.rejects(actions.intervene(jobKey,'respond',{id:reqId,decision:'accept',answer:'Exemple'}),/Silenio/)
    await assert.rejects(actions.intervene(jobKey,'respond',{id:reqId,decision:'accept'}),/Silenio/)
    await assert.rejects(actions.intervene(jobKey,'guide',{text:'Lire un fichier'}),/Silenio/)
    assert.deepEqual(respondCalls,[])
    await actions.intervene(jobKey,'respond',{id:reqId,decision:'decline',answer:'Jamais transmis'})
    assert.deepEqual(respondCalls.map(c=>c.args),[{task_id:taskId,request_id:reqId,decision:'decline'}])

    store.close()
  } finally {
    await mock.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Silenio hérité du dossier refuse tout agent avant lecture, mise en attente ou remise', async t => {
  const store = new Store(':memory:')
  t.after(() => store.close())
  const p = store.project('/tmp/isolation')
  store.editProject(p.id, {settings:{bridget:true}})
  const label = store.ensureLabelPath(['Dossier test'])
  store.setSilenioScope('label:'+label.id, {enabled:true})
  const silenio = new SilenioClient({store})
  const touched = []
  const trip = async () => { touched.push(true); throw Error('accès inattendu') }
  const actions = new Actions({store, silenio, emit:()=>{}, workspace:{content:trip,deliverParts:trip},
    bridge:{call:trip,session:trip,directory:trip,catalogue:trip}})
  for(const kind of ['contact','auto','local']){
    const a=store.agent(p.id,{name:'Test '+kind,kind,...(kind==='contact'?{address:randomUUID()}:{})})
    store.setAgentLabels({agents:[a.id],add:[label.id],manual:true})
    const f=store.newThread(a.id)
    const q={key:randomUUID(),thread:f.id,target:a.id,text:'Lire la réunion indiquée dans le lien',version:1}
    store.draft(f.id,0,{text:q.text,files:[]})
    const blocked=/Silenio.*originaux/
    await assert.rejects(actions.send({...q,delegate:true}),blocked)
    if(kind==='local')continue
    await assert.rejects(actions.send(q),blocked)
    await assert.rejects(actions.queueOffline(q),blocked)
    assert.equal(store.waiting.list(f.id).length,0)
    const row=store.waiting.add({id:q.key,thread:f.id,target:a.id,text:q.text,files:[],refs:[]})
    await assert.rejects(actions.send({...q,key:randomUUID()}),blocked)
    await actions.releaseNext(f.id,true)
    assert.match(store.waiting.one(row.id).note,blocked)
    await assert.rejects(actions.pushHeld(store.waiting.one(row.id)),blocked)
    assert.equal(store.getThread(f.id).draft.text,q.text)
    assert.equal(store.job(q.key),undefined)
    const message=Number(store.message(f.id,'assistant','Exemple'))
    const branch=store.fork({thread:f.id,message,side:true,quote:'Exemple'})
    assert.equal(silenio.resolveForThread(branch.id).effective.enabled,true)
  }
  assert.deepEqual(touched,[])
})

test('une activation pendant la préparation annule la remise et conserve le brouillon',async t=>{
  const store=new Store(':memory:')
  t.after(()=>store.close())
  const p=store.project('/tmp/essai')
  store.editProject(p.id,{settings:{bridget:true}})
  const address=randomUUID(),a=store.agent(p.id,{name:'Exemple',kind:'contact',address})
  const f=store.newThread(a.id)
  const silenio=new SilenioClient({store})
  const q={key:randomUUID(),thread:f.id,target:a.id,text:'Exemple',version:1}
  store.draft(f.id,0,{text:q.text,files:[]})
  let calls=0
  const actions=new Actions({store,silenio,emit:()=>{},workspace:{content:async()=>[]},bridge:{
    directory:async()=>[{address}],call:async()=>{calls++},
    session:async()=>store.setSilenioScope('thread:'+f.id,{enabled:true})
  }})
  await assert.rejects(actions.send(q),/Silenio/)
  assert.equal(calls,0)
  assert.equal(store.job(q.key),undefined)
  assert.equal(store.getThread(f.id).draft.text,q.text)
  store.run("UPDATE silenio_scopes SET config='?'")
  await assert.rejects(actions.send(q),/Silenio/)
  assert.equal(calls,0)
})

test('Silenio activé pendant le raccordement refuse la dernière écriture sans envoi',async t=>{
  const store=new Store(':memory:')
  const p=store.project('/tmp/essai')
  store.editProject(p.id,{settings:{bridget:true}})
  const address=randomUUID(),a=store.agent(p.id,{name:'Exemple',kind:'contact',address})
  const f=store.newThread(a.id)
  const silenio=new SilenioClient({store})
  const q={key:randomUUID(),thread:f.id,target:a.id,text:'Exemple',version:1}
  store.draft(f.id,0,{text:q.text,files:[]})
  let writes=0
  const actions=new Actions({store,silenio,emit:()=>{},workspace:{content:async()=>[]},bridge:{
    directory:async()=>[{address}],call:async(_p,_action,_args,beforeWrite)=>{
      store.setSilenioScope('global',{enabled:true})
      try{beforeWrite()}catch(error){throw Object.assign(error,{notWritten:true})}
      writes++
    }
  }})
  t.after(()=>store.close())
  await actions.send(q)
  assert.equal(writes,0)
  assert.equal(store.job(q.key).phase,'refused')
  assert.match(store.job(q.key).details.reason,/Silenio/)
  assert.equal(store.one('SELECT body FROM messages WHERE job=?',q.key).body,q.text)
})

test('un projet protégé impose son masque aux fils anciens et futurs, même pendant une passation',async t=>{
  const store=new Store(':memory:')
  t.after(()=>store.close())
  const p=store.project('/tmp/protection-projet')
  store.editProject(p.id,{settings:{bridget:true}})
  const silenio=new SilenioClient({store})
  const calls=[]
  const trip=async()=>{calls.push(true);throw Error('lecture ou départ inattendu')}
  const actions=new Actions({store,silenio,emit:()=>{},workspace:{content:trip,deliverParts:trip},
    bridge:{call:trip,session:trip,directory:trip,catalogue:trip}})
  const folder=store.ensureLabelPath(['Classement'])
  const weak={enabled:false,profile:'lisible',mode:'jetons',maskLocal:false,listMode:'custom',dictionaries:[],exceptions:['public']}
  const strong={enabled:true,profile:'prudent',mode:'biffure',listMode:'custom',dictionaries:['interne'],exceptions:[]}
  const owner=store.agent(p.id,{name:'Origine',kind:'auto'})
  const f=store.newThread(owner.id)
  store.setSilenioScope('thread:'+f.id,weak)
  store.setSilenioScope('label:'+folder.id,weak)
  for(const scope of ['project:'+p.id,'bp:'+p.business_project]){
    store.setSilenioScope(scope,strong)
    for(const kind of ['contact','auto','local']){
      const target=store.agent(p.id,{name:scope+kind,kind,...(kind==='contact'?{address:randomUUID()}:{})})
      store.setAgentLabels({agents:[target.id],add:[folder.id],manual:true})
      store.setSilenioScope('agent:'+target.id,weak)
      for(const row of [store.changeTarget(f.id,target.id),store.newThread(target.id)]){
        const {effective:r,sources}=silenio.resolveForThread(row.id)
        assert.equal(r.enabled,true)
        assert.equal(sources.enabled.scope,scope)
        assert.equal(r.maskLocal,true)
        assert.equal(r.profile,'prudent')
        assert.equal(r.mode,'biffure')
        assert.deepEqual(r.lists,['interne'])
        const q={key:randomUUID(),thread:row.id,target:target.id,text:'Exemple',version:row.version}
        await assert.rejects(actions.send({...q,delegate:true}),/Silenio.*originaux/)
        if(kind!=='local')await assert.rejects(actions.send(q),/Silenio.*originaux/)
      }
    }
    store.setSilenioScope(scope,null)
    assert.equal(silenio.resolveForThread(f.id).effective.enabled,false)
  }
  assert.deepEqual(calls,[])
})

test('le classement externe, la cible et les étiquettes ne font pas disparaître les règles du projet ou du groupe',()=>{
  const tree={projects:[{id:'p',business_project:'metier'}],businessProjects:[{id:'metier'},{id:'autre'}],
    agents:[{id:'a',project:'p',business_project:'autre',groupId:'g'},{id:'b',project:'p',business_project:'autre'}],
    groups:[{id:'g',project:'p'}],labels:[{id:'d'}],agentLabels:[{agent:'a',label:'d'}],
    thread:{id:'f',agent:'a',target:'b',project:'p'}}
  for(const scope of ['bp:metier','bp:autre','group:g','agent:b','label:d']){
    const r=resolveSilenioConfig(tree,{[scope]:{enabled:true},'thread:f':{enabled:false}},{scopeType:'thread',scopeId:'f'})
    assert.equal(r.effective.enabled,true,scope)
  }
})

test('aucun fournisseur ne peut transmettre une pièce, un ordre ou un message en attente sous la règle du projet',async t=>{
  const store=new Store(':memory:')
  t.after(()=>store.close())
  const p=store.project('/tmp/projet-uniquement')
  store.editProject(p.id,{settings:{bridget:true}})
  const calls=[]
  const trip=async()=>{calls.push(true);throw Error('appel inattendu')}
  const actions=new Actions({store,emit:()=>{},workspace:{content:trip,deliverParts:trip},
    bridge:{call:trip,session:trip,directory:trip,catalogue:trip}})
  for(const engine of ['claude','codex','gemini','antigravity','cursor','inconnu']){
    const a=store.agent(p.id,{name:engine,kind:'auto',options:{engine}})
    const f=store.newThread(a.id)
    const q={key:randomUUID(),thread:f.id,target:a.id,text:'Exemple',version:1}
    store.draft(f.id,0,{text:q.text,files:[]})
    const row=store.waiting.add({id:randomUUID(),thread:f.id,target:a.id,text:q.text,files:[],refs:[]})
    store.setSilenioScope('agent:'+a.id,{enabled:false})
    store.setSilenioScope('project:'+p.id,{enabled:true})
    const blocked=/Silenio.*originaux/
    await assert.rejects(actions.send(q),blocked)
    await assert.rejects(actions.send({...q,delegate:true}),blocked)
    await assert.rejects(actions.queueOffline(q),blocked)
    await actions.releaseNext(f.id,true)
    assert.match(store.waiting.one(row.id).note,blocked)
    assert.equal(store.job(q.key),undefined)
    assert.equal(store.getThread(f.id).draft.text,q.text)
    store.setSilenioScope('project:'+p.id,null)
  }
  assert.deepEqual(calls,[])
})
