import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'

export function createMockSilenio({ apiKey = 'cle-locale-essai-silenio-001', version = '1.2.3' } = {}) {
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
