import { request as httpRequest } from 'node:http'
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { requireThat, uuid } from './validation.mjs'

export const SILENIO_PROFILES = ['prudent', 'equilibre', 'lisible']
export const SILENIO_MODES = ['jetons', 'biffure']
import { resolveSilenioConfig } from '../renderer/silenio-policy.mjs'
export { resolveSilenioConfig }
const MAX_BODY_BYTES = 1900000
const DEFAULT_PROBE_CACHE_MS = 15000
const DEFAULT_PROBE_TIMEOUT_MS = 1500
const DEFAULT_OP_TIMEOUT_MS = 10000
const VALID_SCOPE_PREFIXES = new Set(['bp', 'project', 'label', 'group', 'agent', 'thread'])

export function defaultSocketPath(env = process.env, platform = process.platform) {
  const override = typeof env?.SILENIO_SOCKET === 'string' ? env.SILENIO_SOCKET.trim() : ''
  if (override) {
    if (isAbsolute(override) && !/[\r\n\0]/.test(override)) return override
    return null
  }
  const home = (typeof env?.HOME === 'string' && env.HOME.trim()) ? env.HOME.trim() : homedir()
  if (platform === 'darwin') {
    return join(home, 'Library', 'Application Support', 'Silenio', 'silenio.sock')
  }
  if (platform === 'linux') {
    const xdg = typeof env?.XDG_DATA_HOME === 'string' ? env.XDG_DATA_HOME.trim() : ''
    const base = xdg && isAbsolute(xdg) ? xdg : join(home, '.local', 'share')
    return join(base, 'Silenio', 'silenio.sock')
  }
  return null
}

export function validateScopeKey(scope) {
  if (scope === 'global') return 'global'
  requireThat(typeof scope === 'string', 'Portée Silenio invalide.')
  const idx = scope.indexOf(':')
  requireThat(idx > 0, 'Portée Silenio invalide.')
  const kind = scope.slice(0, idx)
  const id = scope.slice(idx + 1)
  requireThat(VALID_SCOPE_PREFIXES.has(kind) && uuid(id), 'Portée Silenio invalide.')
  return scope
}

function cleanIdList(value) {
  if (value === null || value === undefined) return null
  requireThat(Array.isArray(value) && value.length <= 200, 'Liste Silenio invalide.')
  const seen = new Set()
  const out = []
  for (const raw of value) {
    requireThat(typeof raw === 'string' && raw.trim().length > 0 && raw.length <= 160 && !/\p{Cc}/u.test(raw), 'Identifiant de liste Silenio invalide.')
    const id = raw.trim()
    if (!seen.has(id)) {
      seen.add(id)
      out.push(id)
    }
  }
  return out
}

export function sanitizeScopeConfig(input) {
  if (input === null || input === undefined) return null
  requireThat(typeof input === 'object' && !Array.isArray(input), 'Configuration Silenio invalide.')
  const clean = {}
  if (input.enabled === true || input.enabled === false) clean.enabled = input.enabled
  if (input.profile !== null && input.profile !== undefined && input.profile !== '') {
    requireThat(SILENIO_PROFILES.includes(input.profile), 'Profil Silenio inconnu.')
    clean.profile = input.profile
  }
  if (input.mode !== null && input.mode !== undefined && input.mode !== '') {
    requireThat(SILENIO_MODES.includes(input.mode), 'Mode Silenio inconnu.')
    clean.mode = input.mode
  }
  if (input.listMode !== null && input.listMode !== undefined && input.listMode !== '') {
    requireThat(input.listMode === 'all' || input.listMode === 'custom', 'Mode de listes Silenio inconnu.')
    clean.listMode = input.listMode
  }
  if (clean.listMode !== 'all') {
    const dicts = cleanIdList(input.dictionaries)
    const excs = cleanIdList(input.exceptions)
    if (dicts !== null) clean.dictionaries = dicts
    if (excs !== null) clean.exceptions = excs
    if ((dicts !== null || excs !== null) && !clean.listMode) clean.listMode = 'custom'
  }
  if (input.maskLocal === true || input.maskLocal === false) clean.maskLocal = input.maskLocal
  return Object.keys(clean).length ? clean : null
}

export function mapSilenioError(code, status, fallback = '') {
  const c = String(code || '').trim().toLowerCase()
  if (c === 'interdit' || status === 403) {
    return 'Clé API Silenio refusée. Vérifiez la clé dans Paramètres > Silenio ou dans Silenio (Accès API).'
  }
  if (c === 'liste_absente' || c === 'liste_suspendue' || c === 'liste') {
    return 'Une liste Silenio sélectionnée est absente ou suspendue. Vérifiez vos dictionnaires et exceptions dans Paramètres > Silenio.'
  }
  if (c === 'moteur') {
    return 'Le moteur de protection Silenio n’est pas prêt sur ce poste. Ouvrez Silenio puis réessayez.'
  }
  if (c === 'occupe' || c === 'stockage' || status === 503) {
    return 'Silenio est momentanément occupé ou indisponible sur ce poste. L’envoi a été bloqué par sécurité ; réessayez dans un instant.'
  }
  if (c === 'conversation' || status === 404) {
    return 'La table de restitution Silenio de cette conversation a expiré ou est introuvable.'
  }
  if (c === 'profil') return 'Profil Silenio invalide. Vérifiez le profil sélectionné.'
  if (c === 'mode') return 'Mode de masquage Silenio invalide.'
  if (c === 'vide') return 'Texte vide : rien à masquer.'
  if (c === 'trop_grand' || status === 413) {
    return 'Le texte dépasse la taille maximale acceptée par Silenio (2 Mio). Réduisez le message ou les pièces jointes.'
  }
  if (c === 'invalide' || status === 400) {
    return 'Demande refusée par Silenio (paramètres invalides).'
  }
  if (c === 'timeout') {
    return 'Silenio ne répond pas dans le délai imparti. L’envoi a été bloqué pour éviter toute fuite en clair.'
  }
  if (c === 'unreachable') {
    return 'Silenio est injoignable sur ce poste. L’envoi a été bloqué pour éviter toute fuite en clair. Ouvrez Silenio puis réessayez.'
  }
  return fallback || 'Silenio a renvoyé une erreur inattendue. L’envoi a été bloqué par sécurité.'
}

export class SilenioError extends Error {
  constructor(code, message, status = 0) {
    super(message)
    this.name = 'SilenioError'
    this.code = code
    this.silenioCode = code
    this.httpStatus = status
  }
}

export class SilenioClient {
  constructor({
    dir,
    store,
    env = process.env,
    platform = process.platform,
    socketPath = undefined,
    probeCacheMs = DEFAULT_PROBE_CACHE_MS,
    probeTimeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
    opTimeoutMs = DEFAULT_OP_TIMEOUT_MS
  } = {}) {
    this.dir = dir || null
    this.store = store
    this.env = env
    this.platform = platform
    this.socketPath = socketPath !== undefined ? socketPath : defaultSocketPath(env, platform)
    this.probeCacheMs = probeCacheMs
    this.probeTimeoutMs = probeTimeoutMs
    this.opTimeoutMs = opTimeoutMs
    this.keyFile = dir ? join(dir, 'silenio.key') : null
    this.memoryKey = null
    this.cached = {
      checkedAt: 0,
      detected: false,
      version: null,
      api: null,
      configured: false,
      authorized: false,
      engineReady: false,
      authError: null,
      catalog: null
    }
    this.pendingRefresh = null
    this.postQueue = Promise.resolve()
  }

  hasKey() {
    if (this.memoryKey) return true
    if (!this.keyFile) return false
    const st = lstatSync(this.keyFile, { throwIfNoEntry: false })
    return Boolean(st && st.isFile())
  }

  readKey() {
    if (this.memoryKey) return this.memoryKey
    if (!this.keyFile) return null
    const st = lstatSync(this.keyFile, { throwIfNoEntry: false })
    if (!st) return null
    requireThat(
      st.isFile() && st.uid === process.getuid() && (st.mode & 0o077) === 0,
      'Le fichier de clé Silenio doit appartenir à votre compte en accès privé (0600).'
    )
    const raw = readFileSync(this.keyFile, 'utf8').trim()
    return raw || null
  }

  writeKeyFile(key) {
    if (!this.keyFile) {
      this.memoryKey = key
      return
    }
    mkdirSync(dirname(this.keyFile), { recursive: true, mode: 0o700 })
    const tmp = join(dirname(this.keyFile), '.silenio-key-' + randomUUID())
    try {
      writeFileSync(tmp, key + '\n', { mode: 0o600, flag: 'wx' })
      chmodSync(tmp, 0o600)
      renameSync(tmp, this.keyFile)
    } finally {
      if (existsSync(tmp)) rmSync(tmp, { force: true })
    }
  }

  socketExists() {
    if (!this.socketPath) return false
    const st = lstatSync(this.socketPath, { throwIfNoEntry: false })
    return Boolean(st && st.isSocket())
  }

  request(method, endpoint, body = null, { key = null, timeoutMs = this.opTimeoutMs } = {}) {
    return new Promise((resolve, reject) => {
      if (!this.socketExists()) {
        return reject(new SilenioError('unreachable', mapSilenioError('unreachable'), 0))
      }
      const payload = body !== null ? Buffer.from(JSON.stringify(body), 'utf8') : null
      if (payload && payload.byteLength > MAX_BODY_BYTES) {
        return reject(new SilenioError('trop_grand', mapSilenioError('trop_grand', 413), 413))
      }
      const headers = {
        Host: 'localhost',
        Accept: 'application/json'
      }
      if (key) headers.Authorization = 'Bearer ' + key
      if (payload) {
        headers['Content-Type'] = 'application/json; charset=utf-8'
        headers['Content-Length'] = String(payload.byteLength)
      }
      let settled = false
      const finish = (fn, val) => {
        if (settled) return
        settled = true
        fn(val)
      }
      const req = httpRequest({
        socketPath: this.socketPath,
        path: endpoint,
        method,
        headers,
        timeout: timeoutMs
      }, res => {
        const chunks = []
        let total = 0
        res.on('data', chunk => {
          total += chunk.length
          if (total > 4 * 1024 * 1024) {
            req.destroy()
            finish(reject, new SilenioError('invalide', 'Réponse Silenio trop volumineuse.', 502))
            return
          }
          chunks.push(chunk)
        })
        res.on('end', () => {
          const text = Buffer.concat(chunks, total).toString('utf8')
          let parsed
          try { parsed = JSON.parse(text) }
          catch {
            return finish(reject, new SilenioError('invalide', 'Réponse Silenio illisible.', res.statusCode || 0))
          }
          finish(resolve, { status: res.statusCode || 0, data: parsed })
        })
        res.on('error', () => {
          finish(reject, new SilenioError('unreachable', mapSilenioError('unreachable'), 0))
        })
      })
      req.on('timeout', () => {
        req.destroy()
        finish(reject, new SilenioError('timeout', mapSilenioError('timeout'), 0))
      })
      req.on('error', () => {
        finish(reject, new SilenioError('unreachable', mapSilenioError('unreachable'), 0))
      })
      if (payload) req.write(payload)
      req.end()
    })
  }

  async postAuth(endpoint, body, { key = this.readKey(), timeoutMs = this.opTimeoutMs } = {}) {
    if (!key) {
      throw new SilenioError('no_key', 'Clé API Silenio non configurée. Ajoutez votre clé dans Paramètres > Silenio.', 0)
    }
    // Contrat Silenio API v1 : une seule opération POST à la fois sur le service local.
    const run = async () => {
      const { status, data } = await this.request('POST', endpoint, body, { key, timeoutMs })
      if (status !== 200 || !data || data.ok !== true) {
        const code = typeof data?.erreur === 'string'
          ? data.erreur
          : (status === 403 ? 'interdit' : status === 404 ? 'conversation' : status === 503 ? 'occupe' : 'erreur')
        throw new SilenioError(code, mapSilenioError(code, status), status)
      }
      return data
    }
    const prev = this.postQueue
    let release
    this.postQueue = new Promise(resolve => { release = resolve })
    await prev
    try {
      return await run()
    } finally {
      release()
    }
  }

  async probe() {
    if (!this.socketExists()) return { detected: false, version: null, api: null }
    try {
      const { status, data } = await this.request('GET', '/v1/status', null, { timeoutMs: this.probeTimeoutMs })
      if (status === 200 && data && data.produit === 'Silenio' && data.api === 1 && typeof data.version === 'string') {
        return { detected: true, version: data.version, api: 1 }
      }
      return { detected: false, version: null, api: null }
    } catch {
      return { detected: false, version: null, api: null }
    }
  }

  async refresh({ force = false } = {}) {
    if (!force && this.cached.checkedAt && Date.now() - this.cached.checkedAt < this.probeCacheMs) {
      return this.snapshot()
    }
    if (this.pendingRefresh && !force) return this.pendingRefresh
    const job = (async () => {
      const p = await this.probe()
      const configured = this.hasKey()
      let authorized = false
      let engineReady = false
      let authError = null
      let catalog = null
      if (p.detected && configured) {
        try {
          const key = this.readKey()
          const st = await this.postAuth('/v1/status', {}, { key, timeoutMs: 4000 })
          authorized = st.autorise === true
          engineReady = st.moteur === true
          if (authorized) {
            const cat = await this.postAuth('/v1/catalog', {}, { key, timeoutMs: 4000 })
            catalog = {
              profils: Array.isArray(cat.profils) ? cat.profils.filter(v => SILENIO_PROFILES.includes(v)) : SILENIO_PROFILES.slice(),
              profil: SILENIO_PROFILES.includes(cat.profil) ? cat.profil : 'equilibre',
              listes: Array.isArray(cat.listes)
                ? cat.listes
                    .filter(l => l && typeof l.id === 'string' && typeof l.nom === 'string')
                    .map(l => ({ id: l.id, nom: l.nom, nature: typeof l.nature === 'string' ? l.nature : 'manuel' }))
                : []
            }
          }
        } catch (error) {
          authError = error.message
        }
      }
      this.cached = {
        checkedAt: Date.now(),
        detected: p.detected,
        version: p.version,
        api: p.api,
        configured,
        authorized,
        engineReady,
        authError,
        catalog
      }
      return this.snapshot()
    })().finally(() => {
      if (this.pendingRefresh === job) this.pendingRefresh = null
    })
    this.pendingRefresh = job
    return job
  }

  snapshot() {
    const scopes = this.store?.silenioScopes ? this.store.silenioScopes() : {}
    return {
      detected: this.cached.detected,
      version: this.cached.version,
      api: this.cached.api,
      configured: this.hasKey(),
      authorized: this.cached.authorized,
      engineReady: this.cached.engineReady,
      authError: this.cached.authError,
      catalog: this.cached.catalog,
      scopes
    }
  }

  async setKey(rawKey) {
    requireThat(typeof rawKey === 'string', 'Clé API Silenio manquante.')
    const key = rawKey.trim()
    requireThat(key.length >= 8 && key.length <= 512 && !/\s|\p{Cc}/u.test(key), 'Format de clé API Silenio invalide.')
    const p = await this.probe()
    requireThat(p.detected, 'Silenio n’est pas détecté sur ce poste. Ouvrez Silenio puis réessayez.')
    // Vérifier la clé auprès de Silenio avant de l'enregistrer sur disque.
    const st = await this.postAuth('/v1/status', {}, { key, timeoutMs: 4000 })
    requireThat(st.api === 1 && st.autorise === true, 'Clé API Silenio refusée ou version incompatible.')
    this.writeKeyFile(key)
    return this.refresh({ force: true })
  }

  async clearKey() {
    const key = this.hasKey() ? (() => { try { return this.readKey() } catch { return null } })() : null
    if (this.store?.all) {
      const rows = this.store.all('SELECT thread, handle FROM silenio_threads')
      if (key) {
        for (const row of rows) {
          await this.postAuth('/v1/forget', { conversation: row.handle }, { key, timeoutMs: 3000 }).catch(() => {})
        }
      }
      if (rows.length) this.store.run('DELETE FROM silenio_threads')
    }
    this.memoryKey = null
    if (this.keyFile && existsSync(this.keyFile)) rmSync(this.keyFile, { force: true })
    return this.refresh({ force: true })
  }

  resolveForThread(threadId) {
    return resolveStoredThread(this.store, threadId)
  }

  async previewForThread(threadId, text) {
    requireThat(typeof text === 'string' && text.trim().length > 0, 'Saisissez un texte pour prévisualiser le masquage Silenio.')
    const resolved = this.resolveForThread(threadId)
    const eff = resolved.effective
    const body = {
      texte: text,
      profil: eff.profile,
      mode: eff.mode,
      ...(eff.lists !== null ? { listes: eff.lists } : {})
    }
    const data = await this.postAuth('/v1/preview', body)
    return {
      texte: data.texte,
      compteurs: data.compteurs || {},
      profil: data.profil || eff.profile,
      mode: data.mode || eff.mode,
      enabled: eff.enabled,
      listMode: eff.listMode,
      listsCount: eff.lists !== null ? eff.lists.length : null
    }
  }

  async maskForThread(threadId, text, { isLocal = false } = {}) {
    const resolved = this.resolveForThread(threadId)
    const eff = resolved.effective
    if (!eff.enabled) return { protected: false, text }
    if (isLocal && !eff.maskLocal) return { protected: false, text }
    if (typeof text !== 'string' || !text.trim()) {
      return { protected: true, text: text || '', skippedEmpty: true, profile: eff.profile, mode: eff.mode, counts: {}, conversation: null, reversible: false }
    }
    // Fail-closed strict : toute erreur (clé absente, Silenio arrêté, liste absente, timeout)
    // lève une exception explicite et bloque l'envoi sans jamais envoyer le texte en clair.
    const key = this.readKey()
    if (!key) {
      throw new SilenioError(
        'no_key',
        'La protection Silenio est active pour cette conversation, mais aucune clé API n’est configurée. Ouvrez Paramètres > Silenio. Votre brouillon est conservé.',
        0
      )
    }
    const existing = eff.mode === 'jetons' ? this.store.getSilenioThread(threadId) : null
    const baseBody = {
      texte: text,
      profil: eff.profile,
      mode: eff.mode,
      ...(eff.lists !== null ? { listes: eff.lists } : {})
    }
    let data
    try {
      data = await this.postAuth('/v1/mask', existing?.handle ? { ...baseBody, conversation: existing.handle } : baseBody, { key })
    } catch (error) {
      // Si l'ancien handle a expiré (>24 h), ouvrir une nouvelle table Silenio une seule fois.
      // Ne jamais retenter sur un 404 liste_absente : tester strictement silenioCode === 'conversation'.
      if (existing?.handle && error instanceof SilenioError && error.silenioCode === 'conversation') {
        data = await this.postAuth('/v1/mask', baseBody, { key })
      } else {
        throw error
      }
    }
    if (!data || typeof data.texte !== 'string') {
      throw new SilenioError('invalide', 'Réponse Silenio incomplète. L’envoi a été bloqué par sécurité.')
    }
    const handle = data.reversible && typeof data.conversation === 'string' && data.conversation ? data.conversation : null
    if (handle) {
      this.store.setSilenioThread(threadId, handle, data.mode || eff.mode)
    }
    return {
      protected: true,
      text: data.texte,
      profile: data.profil || eff.profile,
      mode: data.mode || eff.mode,
      reversible: Boolean(data.reversible),
      conversation: handle,
      counts: data.compteurs || {}
    }
  }

  async restoreForThread(threadId, text) {
    if (typeof text !== 'string' || !text.trim()) return { restored: false, text }
    const saved = this.store.getSilenioThread(threadId)
    if (!saved?.handle) return { restored: false, text }
    const key = this.readKey()
    if (!key) {
      return { restored: false, text, error: 'Clé API Silenio manquante pour restituer la réponse.' }
    }
    try {
      const data = await this.postAuth('/v1/restore', { conversation: saved.handle, texte: text }, { key })
      if (typeof data.texte !== 'string') {
        return { restored: false, text, error: 'Réponse Silenio incomplète lors de la restitution.' }
      }
      return { restored: true, text: data.texte, changed: data.texte !== text, handle: saved.handle }
    } catch (error) {
      return { restored: false, text, error: error.message }
    }
  }

  async forgetThread(threadId) {
    const saved = this.store.getSilenioThread(threadId)
    if (saved?.handle && this.hasKey()) {
      try {
        await this.postAuth('/v1/forget', { conversation: saved.handle }, { timeoutMs: 4000 })
      } catch (error) {
        if (!(error instanceof SilenioError && error.silenioCode === 'conversation')) {
          throw error
        }
      }
    }
    this.store.deleteSilenioThread(threadId)
    return { forgotten: true }
  }
}

export function resolveStoredThread(store, threadId) {
  const f = store.getThread(threadId)
  const tree = {
    projects: store.all('SELECT * FROM projects'),
    businessProjects: store.all('SELECT * FROM business_projects'),
    labels: store.all('SELECT * FROM labels'),
    agentLabels: store.all('SELECT * FROM agent_labels'),
    groups: store.all('SELECT * FROM groups_local'),
    agents: store.all(`SELECT a.*, COALESCE(t3.project, p.business_project) business_project
      FROM agents a JOIN projects p ON p.id=a.project
      LEFT JOIN t3_agent_projects ap ON ap.agent=a.id
      LEFT JOIN t3_project_groups t3 ON t3.group_id=ap.group_id`),
    thread: f
  }
  const scopes = store.silenioScopes()
  return resolveSilenioConfig(tree, scopes, { scopeType: 'thread', scopeId: threadId })
}
