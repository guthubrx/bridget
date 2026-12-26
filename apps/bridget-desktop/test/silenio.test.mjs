import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { lstatSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes, randomUUID } from 'node:crypto'
import { Store } from '../main/store.mjs'
import { Actions } from '../main/actions.mjs'
import { SilenioClient, defaultSocketPath, resolveSilenioConfig, sanitizeScopeConfig, validateScopeKey } from '../main/silenio.mjs'
import { desktopService } from '../main/service.mjs'
import { allowedRemote, handleRemote } from '../main/network.mjs'

function createMockSilenio({ apiKey = 'cle-locale-essai-silenio-001', version = '1.2.3' } = {}) {
  const tmp = mkdtempSync(join(tmpdir(), 'silenio-mock-'))
  const socketPath = join(tmp, 'silenio.sock')
  const state = {
    engineReady: true,
    failMaskWith: null,
    failRestoreWith: null,
    missingListId: 'list-missing',
    conversations: new Map(),
    calls: [],
    catalog: {
      profils: ['prudent', 'equilibre', 'lisible'],
      profil: 'equilibre',
      listes: [
        { id: 'dict-perso', nom: 'Clients confidentiels', nature: 'manuel' },
        { id: 'dict-auto', nom: 'Annuaire projet', nature: 'auto' },
        { id: 'exc-public', nom: 'Termes publics', nature: 'exceptions' }
      ]
    }
  }
  const server = createServer((req, res) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      const send = (status, body) => {
        const text = JSON.stringify(body)
        res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(text)
      }
      state.calls.push({ method: req.method, url: req.url, auth: req.headers.authorization || '', body: raw ? JSON.parse(raw) : null })
      if (req.method === 'GET' && req.url === '/v1/status') {
        return send(200, { api: 1, produit: 'Silenio', version })
      }
      if (req.headers.authorization !== 'Bearer ' + apiKey) {
        return send(403, { ok: false, erreur: 'interdit' })
      }
      const body = raw ? JSON.parse(raw) : {}
      if (req.url === '/v1/status') {
        return send(200, {
          ok: true,
          version,
          api: 1,
          autorise: true,
          moteur: state.engineReady,
          capacites: ['catalog', 'preview', 'mask', 'restore', 'forget'],
          modes: { jetons: 'reversible', biffure: 'irreversible' }
        })
      }
      if (req.url === '/v1/catalog') {
        return send(200, { ok: true, ...state.catalog })
      }
      if (req.url === '/v1/forget') {
        if (body.profil || body.mode || body.listes) return send(400, { ok: false, erreur: 'invalide' })
        if (!state.conversations.has(body.conversation)) return send(404, { ok: false, erreur: 'conversation' })
        state.conversations.delete(body.conversation)
        return send(200, { ok: true, oublie: true })
      }
      if (req.url === '/v1/restore') {
        if (state.failRestoreWith) return send(state.failRestoreWith.status, { ok: false, erreur: state.failRestoreWith.code })
        if (body.profil || body.mode || body.listes) return send(400, { ok: false, erreur: 'invalide' })
        const table = state.conversations.get(body.conversation)
        if (!table) return send(404, { ok: false, erreur: 'conversation' })
        let texte = body.texte
        for (const [token, original] of table.entries()) texte = texte.replaceAll(token, original)
        return send(200, { ok: true, texte })
      }
      if (req.url === '/v1/mask' || req.url === '/v1/preview') {
        if (!state.engineReady) return send(503, { ok: false, erreur: 'moteur' })
        if (state.failMaskWith) return send(state.failMaskWith.status, { ok: false, erreur: state.failMaskWith.code })
        if (req.url === '/v1/preview' && body.conversation) return send(400, { ok: false, erreur: 'invalide' })
        if (Array.isArray(body.listes) && body.listes.includes(state.missingListId)) {
          return send(404, { ok: false, erreur: 'liste_absente' })
        }
        const mode = body.mode || 'jetons'
        const profil = body.profil || 'equilibre'
        const reversible = req.url === '/v1/mask' && mode === 'jetons'
        let handle = null
        let table = new Map()
        if (reversible) {
          if (body.conversation) {
            if (!state.conversations.has(body.conversation)) return send(404, { ok: false, erreur: 'conversation' })
            handle = body.conversation
            table = state.conversations.get(handle)
          } else {
            handle = randomBytes(16).toString('hex')
            state.conversations.set(handle, table)
          }
        }
        let texte = String(body.texte || '')
        const compteurs = {}
        const keepPublic = !Array.isArray(body.listes) || body.listes.includes('exc-public')
        const replaceTerm = (term, kind, token) => {
          if (!texte.includes(term)) return
          const repl = mode === 'biffure' ? '[BIFFE]' : token
          texte = texte.replaceAll(term, repl)
          compteurs[kind] = (compteurs[kind] || 0) + 1
          if (reversible) table.set(token, term)
        }
        replaceTerm('Jean Dupont', 'PERSONNE', '[PERSONNE_1]')
        replaceTerm('Acme Corp', 'ORGANISATION', '[ORGANISATION_1]')
        if (!keepPublic) replaceTerm('Paris', 'LIEU', '[LIEU_1]')
        return send(200, { ok: true, texte, compteurs, profil, mode, reversible, conversation: handle })
      }
      return send(404, { ok: false, erreur: 'invalide' })
    })
  })
  return {
    socketPath,
    apiKey,
    state,
    start: () => new Promise(resolve => server.listen(socketPath, resolve)),
    stop: async () => {
      await new Promise(resolve => server.close(resolve))
      rmSync(tmp, { recursive: true, force: true })
    }
  }
}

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
  assert.deepEqual(r1.effective.lists, ['dict-perso', 'exc-public'])

  // Surcharge agent qui désactive pour un agent non sensible
  scopes['agent:' + agentId] = { enabled: false }
  const r2 = resolveSilenioConfig(tree, scopes, { scopeType: 'thread', scopeId: threadId })
  assert.equal(r2.effective.enabled, false)
  assert.equal(r2.sources.enabled.scope, 'agent:' + agentId)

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
    const peerAddr = randomUUID()
    const contact = store.agent(proj.id, { name: 'Contact Externe', kind: 'contact', address: peerAddr })
    const th = store.newThread(contact.id, 'Échange protégé')
    const silenio = new SilenioClient({ dir, store, socketPath: mock.socketPath })
    await silenio.setKey(mock.apiKey)

    const sentCalls = []
    const bridge = {
      directory: async () => [{ address: peerAddr, name: 'Contact Externe', external: false }],
      session: async () => ({ address: randomUUID(), closed: false }),
      call: async (_p, name, args) => {
        sentCalls.push({ name, args })
        return { status: 'accepted', id: args.id, delivery_id: randomUUID() }
      }
    }
    const workspace = { content: async () => [] }
    const events = []
    const actions = new Actions({ store, bridge, workspace, silenio, emit: e => events.push(e) })

    // 1. Protection activée sur le projet
    store.setSilenioScope('project:' + proj.id, { enabled: true, profile: 'equilibre', mode: 'jetons' })

    // Aperçu avant envoi (sans créer de conversation Silenio)
    const preview = await silenio.previewForThread(th.id, 'Rendez-vous avec Jean Dupont chez Acme Corp.')
    assert.equal(preview.texte.includes('Jean Dupont'), false)
    assert.equal(preview.texte.includes('[PERSONNE_1]'), true)
    assert.equal(store.getSilenioThread(th.id), null)

    // Envoi réel : le fil reçoit le texte clair localement, Bridget reçoit uniquement le texte masqué
    const k1 = randomUUID()
    const draft1 = 'Bonjour Jean Dupont de Acme Corp à Paris.'
    store.draft(th.id, 0, { text: draft1, files: [] })
    await actions.send({ key: k1, thread: th.id, target: contact.id, text: draft1, version: 1 })
    assert.equal(sentCalls.length, 1)
    assert.equal(sentCalls[0].args.body.includes('Jean Dupont'), false)
    assert.equal(sentCalls[0].args.body.includes('[PERSONNE_1]'), true)
    assert.equal(sentCalls[0].args.body.includes('[ORGANISATION_1]'), true)

    const handle1 = store.getSilenioThread(th.id)?.handle
    assert.ok(handle1 && handle1.length === 32)
    const userMsg = store.all("SELECT * FROM messages WHERE thread=? AND role='user'", th.id)[0]
    assert.equal(userMsg.body, draft1)
    assert.equal(userMsg.meta.silenio.masked, true)
    assert.equal(userMsg.meta.silenio.maskedText.includes('[PERSONNE_1]'), true)

    // 2. Réponse de l'agent avec jeton masqué -> restitution locale automatique
    store.receive(proj.id, { id: 'reply-1', replyTo: k1, from: peerAddr, text: 'Noté pour [PERSONNE_1] chez [ORGANISATION_1].' })
    const job1 = store.job(k1)
    await actions.restoreMessage(job1.result)
    const assistantMsg = store.one('SELECT * FROM messages WHERE id=?', job1.result)
    assert.equal(assistantMsg.body, 'Noté pour Jean Dupont chez Acme Corp.')
    assert.equal(assistantMsg.meta.silenioRestored, true)
    assert.equal(assistantMsg.meta.silenioMasked, 'Noté pour [PERSONNE_1] chez [ORGANISATION_1].')

    // 3. Fail-closed : Silenio renvoie liste_absente -> envoi bloqué, zéro appel bridge, brouillon conservé
    store.setSilenioScope('thread:' + th.id, { listMode: 'custom', dictionaries: ['list-missing'], exceptions: [] })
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
    store.setSilenioScope('thread:' + th.id, null)
    mock.state.conversations.delete(handle1)
    const k3 = randomUUID()
    await actions.send({ key: k3, thread: th.id, target: contact.id, text: draft2, version: curVer + 1 })
    assert.equal(sentCalls.length, 2)
    assert.equal(sentCalls[1].args.body.includes('Jean Dupont'), false)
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
    store.receive(proj.id, { id: 'reply-offline', replyTo: k3, from: peerAddr, text: 'Réponse pour [PERSONNE_1].' })
    const job3 = store.job(k3)
    await actions.restoreMessage(job3.result)
    const offlineReply = store.one('SELECT * FROM messages WHERE id=?', job3.result)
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

test('correctifs revue : 404 liste_absente sans rejeu, listMode all efface listes parentes, sérialisation FIFO et respond masqué', async () => {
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

    // 4. intervene('respond') masque la réponse texte libre avant bridget_task_respond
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
        return { state: 'answered', request_id: reqId, decision: 'accept' }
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
    await actions.intervene(jobKey, 'respond', { id: reqId, decision: 'accept', answer: 'Confirme à Jean Dupont chez Acme Corp.' })
    assert.equal(respondCalls.length, 1)
    assert.equal(respondCalls[0].name, 'bridget_task_respond')
    assert.equal(respondCalls[0].args.answer.includes('Jean Dupont'), false)
    assert.equal(respondCalls[0].args.answer.includes('[PERSONNE_1]'), true)

    store.close()
  } finally {
    await mock.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})
