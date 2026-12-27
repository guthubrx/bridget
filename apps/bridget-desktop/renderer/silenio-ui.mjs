import { $, all, api, state as s, target, esc, icon, button, menuAction as item, register, go, popup, dismiss,
  dialog, closeDialog, select, check, note, errorHtml, waiting, toast, fail, clamp } from './ui.mjs'

import { browserAccess } from './client.mjs'

const PROFILE_LABELS = { prudent: 'Prudent', equilibre: 'Équilibré', lisible: 'Lisible' }
const MODE_LABELS = { jetons: 'Jetons réversibles', biffure: 'Biffure irréversible' }
const NATURE_LABELS = { manuel: 'Manuel', personnel: 'Personnel', annuaire: 'Annuaire', auto: 'Automatique', exceptions: 'Exceptions' }
const ENTITY_LABELS = {
  personne: 'personne',
  organisation: 'organisation',
  adresse: 'adresse',
  lieu: 'lieu',
  email: 'e-mail',
  telephone: 'téléphone',
  confidentiel: 'confidentiel',
  numero_secu: 'numéro de sécurité sociale',
  iban: 'IBAN',
  autre: 'autre'
}
const PROFILE_STRICTNESS = { prudent: 3, equilibre: 2, lisible: 1 }
const MODE_STRICTNESS = { biffure: 2, jetons: 1 }

export function silenioDetected() {
  return Boolean(s.silenio?.detected)
}

function buildAncestry(byId, id, kind) {
  const path = []
  const seen = new Set()
  let cur = id
  while (cur && !seen.has(cur)) {
    seen.add(cur)
    const row = byId.get(cur)
    if (!row) break
    path.unshift({ scope: kind + ':' + row.id, kind, id: row.id, name: row.name })
    cur = row.parent || null
  }
  return path
}

function applyLayer(state, sources, layer, config) {
  if (!config) return
  const src = { scope: layer.scope, name: layer.name }
  if (typeof config.enabled === 'boolean') { state.enabled = config.enabled; sources.enabled = src }
  if (typeof config.profile === 'string') { state.profile = config.profile; sources.profile = src }
  if (typeof config.mode === 'string') { state.mode = config.mode; sources.mode = src }
  if (typeof config.maskLocal === 'boolean') { state.maskLocal = config.maskLocal; sources.maskLocal = src }
  if (config.listMode === 'all') {
    state.listMode = 'all'
    sources.listMode = src
    state.dictionaries = []
    state.exceptions = []
    sources.dictionaries = src
    sources.exceptions = src
  } else if (config.listMode === 'custom') {
    state.listMode = 'custom'
    sources.listMode = src
  }
  if (Array.isArray(config.dictionaries)) { state.dictionaries = config.dictionaries.slice(); sources.dictionaries = src }
  if (Array.isArray(config.exceptions)) { state.exceptions = config.exceptions.slice(); sources.exceptions = src }
}

function mergeFolders(baseState, baseSources, folderPaths, scopes) {
  if (!folderPaths.length) return { state: baseState, sources: baseSources, layers: [] }
  if (folderPaths.length === 1) {
    const state = { ...baseState, dictionaries: baseState.dictionaries.slice(), exceptions: baseState.exceptions.slice() }
    const sources = { ...baseSources }
    for (const layer of folderPaths[0]) applyLayer(state, sources, layer, scopes[layer.scope])
    return { state, sources, layers: folderPaths[0] }
  }
  const branches = folderPaths.map(path => {
    const st = { ...baseState, dictionaries: baseState.dictionaries.slice(), exceptions: baseState.exceptions.slice() }
    const src = { ...baseSources }
    const touched = { enabled: false, profile: false, mode: false, listMode: false, dictionaries: false, exceptions: false, maskLocal: false }
    for (const layer of path) {
      const cfg = scopes[layer.scope]
      if (!cfg) continue
      if (typeof cfg.enabled === 'boolean') touched.enabled = true
      if (typeof cfg.profile === 'string') touched.profile = true
      if (typeof cfg.mode === 'string') touched.mode = true
      if (typeof cfg.maskLocal === 'boolean') touched.maskLocal = true
      if (cfg.listMode) touched.listMode = true
      if (Array.isArray(cfg.dictionaries)) touched.dictionaries = true
      if (Array.isArray(cfg.exceptions)) touched.exceptions = true
      applyLayer(st, src, layer, cfg)
    }
    return { st, src, touched }
  })
  const state = { ...baseState, dictionaries: baseState.dictionaries.slice(), exceptions: baseState.exceptions.slice() }
  const sources = { ...baseSources }
  const en = branches.filter(b => b.touched.enabled)
  if (en.length) {
    const pick = en.find(b => b.st.enabled === true) || en[0]
    state.enabled = pick.st.enabled; sources.enabled = pick.src.enabled
  }
  const ml = branches.filter(b => b.touched.maskLocal)
  if (ml.length) {
    const pick = ml.find(b => b.st.maskLocal === true) || ml[0]
    state.maskLocal = pick.st.maskLocal; sources.maskLocal = pick.src.maskLocal
  }
  const pr = branches.filter(b => b.touched.profile)
  if (pr.length) {
    pr.sort((a, b) => (PROFILE_STRICTNESS[b.st.profile] || 0) - (PROFILE_STRICTNESS[a.st.profile] || 0))
    state.profile = pr[0].st.profile; sources.profile = pr[0].src.profile
  }
  const md = branches.filter(b => b.touched.mode)
  if (md.length) {
    md.sort((a, b) => (MODE_STRICTNESS[b.st.mode] || 0) - (MODE_STRICTNESS[a.st.mode] || 0))
    state.mode = md[0].st.mode; sources.mode = md[0].src.mode
  }
  const lm = branches.filter(b => b.touched.listMode || b.touched.dictionaries || b.touched.exceptions)
  if (lm.length) {
    const anyAll = lm.some(b => b.st.listMode === 'all')
    const anyCustom = lm.some(b => b.st.listMode === 'custom')
    if (anyCustom && !anyAll) {
      state.listMode = 'custom'
      sources.listMode = lm.find(b => b.st.listMode === 'custom').src.listMode
      const ds = new Set(), es = new Set()
      for (const b of lm) {
        for (const id of b.st.dictionaries) ds.add(id)
        for (const id of b.st.exceptions) es.add(id)
      }
      state.dictionaries = [...ds]; state.exceptions = [...es]
      sources.dictionaries = lm.find(b => b.touched.dictionaries)?.src.dictionaries || sources.dictionaries
      sources.exceptions = lm.find(b => b.touched.exceptions)?.src.exceptions || sources.exceptions
    } else if (anyAll) {
      state.listMode = 'all'
      sources.listMode = lm.find(b => b.st.listMode === 'all').src.listMode
    }
  }
  const seen = new Set(), layers = []
  for (const path of folderPaths) for (const l of path) if (!seen.has(l.scope)) { seen.add(l.scope); layers.push(l) }
  return { state, sources, layers }
}

export function resolveSilenioScope(scopeType = 'global', scopeId = null, threadObj = null) {
  const scopes = s.silenio?.scopes || {}
  const projectsById = new Map((s.projects || []).map(p => [p.id, p]))
  const bpsById = new Map((s.businessProjects || []).map(b => [b.id, b]))
  const labelsById = new Map((s.labels || []).map(l => [l.id, l]))
  const groupsById = new Map((s.groups || []).map(g => [g.id, g]))
  const agentsById = new Map((s.agents || []).map(a => [a.id, a]))

  const f = threadObj || (scopeType === 'thread' && s.f?.id === scopeId ? s.f : null)
  let targetAgent = null, targetProject = null, targetBp = null, folderPaths = []
  let targetScopeKey = scopeType === 'global' ? 'global' : scopeType + ':' + scopeId
  let targetLayer = { scope: targetScopeKey, kind: scopeType, id: scopeId, name: 'Global' }

  if (scopeType === 'thread') {
    targetAgent = f ? agentsById.get(f.agent) : null
    targetProject = f ? projectsById.get(f.project) : null
    targetLayer = { scope: targetScopeKey, kind: 'thread', id: scopeId, name: f?.title || 'Conversation' }
  } else if (scopeType === 'agent') {
    targetAgent = agentsById.get(scopeId) || null
    targetProject = targetAgent ? projectsById.get(targetAgent.project) : null
    targetLayer = { scope: targetScopeKey, kind: 'agent', id: scopeId, name: targetAgent?.name || 'Agent' }
  } else if (scopeType === 'label') {
    const lbl = labelsById.get(scopeId)
    folderPaths = lbl ? [buildAncestry(labelsById, scopeId, 'label')] : []
    targetLayer = { scope: targetScopeKey, kind: 'label', id: scopeId, name: lbl?.name || 'Dossier' }
  } else if (scopeType === 'group') {
    const grp = groupsById.get(scopeId)
    targetProject = grp ? projectsById.get(grp.project) : null
    folderPaths = grp ? [buildAncestry(groupsById, scopeId, 'group')] : []
    targetLayer = { scope: targetScopeKey, kind: 'group', id: scopeId, name: grp?.name || 'Groupe' }
  } else if (scopeType === 'project') {
    targetProject = projectsById.get(scopeId) || null
    targetLayer = { scope: targetScopeKey, kind: 'project', id: scopeId, name: targetProject?.name || 'Projet' }
  } else if (scopeType === 'bp') {
    targetBp = bpsById.get(scopeId) || null
    targetLayer = { scope: targetScopeKey, kind: 'bp', id: scopeId, name: targetBp?.name || 'Projet métier' }
  }

  if (targetAgent && !targetProject) targetProject = projectsById.get(targetAgent.project) || null
  if (!targetBp) {
    const bpId = targetAgent?.business_project || targetProject?.business_project || null
    if (bpId) targetBp = bpsById.get(bpId) || null
  }
  if (targetAgent) {
    const links = (s.agentLabels || []).filter(r => r.agent === targetAgent.id)
    if (links.length) folderPaths = links.map(r => buildAncestry(labelsById, r.label, 'label')).filter(p => p.length > 0)
    else if (targetAgent.groupId) {
      const gp = buildAncestry(groupsById, targetAgent.groupId, 'group')
      if (gp.length) folderPaths = [gp]
    }
  }

  const baseSrc = { scope: 'default', name: 'Défaut' }
  let state = { enabled: false, profile: 'equilibre', mode: 'jetons', listMode: 'all', dictionaries: [], exceptions: [], maskLocal: false }
  let sources = { enabled: baseSrc, profile: baseSrc, mode: baseSrc, listMode: baseSrc, dictionaries: baseSrc, exceptions: baseSrc, maskLocal: baseSrc }
  const chain = [{ scope: 'global', kind: 'global', id: null, name: 'Global' }]
  let parentEffective = { ...state }
  let parentSources = { ...sources }
  const snap = () => {
    parentEffective = { ...state, dictionaries: state.dictionaries.slice(), exceptions: state.exceptions.slice() }
    parentSources = { ...sources }
  }

  if (scopeType === 'global') {
    snap()
    applyLayer(state, sources, chain[0], scopes.global)
    return { scope: 'global', target: chain[0], own: scopes.global || null, effective: state, sources, parentEffective, parentSources, chain }
  }

  applyLayer(state, sources, chain[0], scopes.global)
  if (targetBp) {
    const layer = { scope: 'bp:' + targetBp.id, kind: 'bp', id: targetBp.id, name: targetBp.name }
    chain.push(layer)
    if (scopeType === 'bp') snap()
    applyLayer(state, sources, layer, scopes[layer.scope])
    if (scopeType === 'bp') return { scope: targetScopeKey, target: layer, own: scopes[layer.scope] || null, effective: state, sources, parentEffective, parentSources, chain }
  }
  if (targetProject) {
    const layer = { scope: 'project:' + targetProject.id, kind: 'project', id: targetProject.id, name: targetProject.name }
    chain.push(layer)
    if (scopeType === 'project') snap()
    applyLayer(state, sources, layer, scopes[layer.scope])
    if (scopeType === 'project') return { scope: targetScopeKey, target: layer, own: scopes[layer.scope] || null, effective: state, sources, parentEffective, parentSources, chain }
  }
  if (scopeType === 'label' || scopeType === 'group') {
    const path = folderPaths[0] || []
    for (let i = 0; i < path.length; i++) {
      chain.push(path[i])
      if (i === path.length - 1) snap()
      applyLayer(state, sources, path[i], scopes[path[i].scope])
    }
    return { scope: targetScopeKey, target: targetLayer, own: scopes[targetScopeKey] || null, effective: state, sources, parentEffective, parentSources, chain }
  }
  if (folderPaths.length) {
    const merged = mergeFolders(state, sources, folderPaths, scopes)
    state = merged.state; sources = merged.sources
    chain.push(...merged.layers)
  }
  if (targetAgent) {
    const layer = { scope: 'agent:' + targetAgent.id, kind: 'agent', id: targetAgent.id, name: targetAgent.name }
    chain.push(layer)
    if (scopeType === 'agent') snap()
    applyLayer(state, sources, layer, scopes[layer.scope])
    if (scopeType === 'agent') return { scope: targetScopeKey, target: layer, own: scopes[layer.scope] || null, effective: state, sources, parentEffective, parentSources, chain }
  }
  if (scopeType === 'thread' && scopeId) {
    chain.push(targetLayer)
    snap()
    applyLayer(state, sources, targetLayer, scopes[targetScopeKey])
  }
  return { scope: targetScopeKey, target: targetLayer, own: scopes[targetScopeKey] || null, effective: state, sources, parentEffective, parentSources, chain }
}

export function resolveThreadSilenio(threadObj = s.f) {
  if (!threadObj) return null
  return resolveSilenioScope('thread', threadObj.id, threadObj)
}

export const agentBlocked = 'Silenio bloque cet envoi. Cet agent pourrait lire des fichiers en clair. Choisissez un modèle local Ollama pour ce fil.'

export function composerSilenioMarkup() {
  if (!s.f) return ''
  const resolved = resolveThreadSilenio(s.f)
  if (!resolved) return ''
  const eff = resolved.effective
  const ready = Boolean(s.silenio?.authorized && s.silenio?.engineReady)
  if (!eff.enabled) {
    if (!silenioDetected()) return ''
    const tip = 'Protection Silenio désactivée pour cette conversation (héritée de ' + resolved.sources.enabled.name + '). Cliquer pour régler ou tester.'
    return '<button type="button" class="bt ico silenioPill" data-act="silenioMenu" data-popup="true" aria-haspopup="true" aria-label="Protection Silenio désactivée" data-tip="' + esc(tip) + '">' +
      icon('Shield', 15) + '</button>'
  }
  if (target()?.kind !== 'local') {
    return '<button type="button" class="bt silenioPill isActive isWarn" data-act="silenioMenu" data-popup="true" aria-haspopup="true" aria-label="Silenio, envoi bloqué" data-tip="' + esc(agentBlocked) + '">' +
      icon('ShieldAlert', 15) + '<span>Envoi bloqué</span></button>'
  }
  if (!eff.maskLocal) {
    return '<button type="button" class="bt silenioPill isActive" data-act="silenioMenu" data-popup="true" aria-haspopup="true" data-tip="Silenio bloque les agents externes. Le texte reste sur ce poste, sans masquage.">' +
      icon('Shield', 15) + '<span>Local sans masquage</span></button>'
  }
  if (!ready) {
    const issue = !s.silenio?.configured ? 'Clé requise' : !s.silenio?.authorized ? 'Clé refusée' : 'Moteur arrêté'
    const tip = 'Protection Silenio active, mais ' + issue.toLowerCase() + '. Tout envoi sera bloqué tant que Silenio n’est pas prêt.'
    return '<button type="button" class="bt silenioPill isActive isWarn" data-act="silenioMenu" data-popup="true" aria-haspopup="true" aria-label="Silenio : ' + esc(issue) + '" data-tip="' + esc(tip) + '">' +
      icon('ShieldAlert', 15) + '<span>Silenio · ' + esc(issue) + '</span></button>'
  }
  const prof = PROFILE_LABELS[eff.profile] || eff.profile
  const mode = MODE_LABELS[eff.mode] || eff.mode
  const src = resolved.sources.enabled.scope === 'thread:' + s.f.id ? 'cette conversation' : resolved.sources.enabled.name
  const tip = 'Protection Silenio active (' + prof + ', ' + mode + ', source : ' + src + '). Cliquer pour prévisualiser le masquage ou régler.'
  return '<button type="button" class="bt silenioPill isActive" data-act="silenioMenu" data-popup="true" aria-haspopup="true" aria-label="Protection Silenio active" data-tip="' + esc(tip) + '">' +
    icon('ShieldCheck', 15) + '<span>Silenio</span></button>'
}

function formatCounts(counts) {
  if (!counts || typeof counts !== 'object') return ''
  const parts = Object.entries(counts)
    .filter(([, n]) => Number(n) > 0)
    .map(([k, n]) => {
      const key = k.toLowerCase()
      const label = ENTITY_LABELS[key] || key.replaceAll('_', ' ')
      return label + ' : ' + n
    })
  return parts.join(' · ')
}

function formatListSummary(listMode, dicts = [], excs = []) {
  if (listMode === 'all') return 'toutes les listes autorisées'
  const parts = []
  if (dicts.length) parts.push(dicts.length + (dicts.length > 1 ? ' dictionnaires' : ' dictionnaire'))
  if (excs.length) parts.push(excs.length + (excs.length > 1 ? ' listes d’exceptions' : ' liste d’exceptions'))
  return parts.length ? parts.join(', ') : 'moteur seul'
}

export function userSilenioBadge(m) {
  const info = m?.meta?.silenio
  if (!info?.masked) return ''
  const counts = formatCounts(info.counts)
  const prof = PROFILE_LABELS[info.profile] || info.profile || ''
  const mode = MODE_LABELS[info.mode] || info.mode || ''
  const tip = ['Texte traité par Silenio', prof, mode, counts || 'Aucun remplacement signalé'].filter(Boolean).join(' · ') + '. Les lectures de fichiers par un agent ne sont pas couvertes. Afficher le texte transmis.'
  return button('silenioShowMasked', 'FileText', counts ? 'Texte masqué' : 'Texte vérifié', tip, 'small silenioMsgTag', String(m.id))
}

export function assistantSilenioBadge(m) {
  if (!m?.meta?.silenioRestored) return ''
  const hasMasked = typeof m.meta.silenioMasked === 'string' && m.meta.silenioMasked !== m.body
  if (!hasMasked) return ''
  const tip = 'Réponse restituée localement par Silenio. Cliquer pour voir le texte reçu avant restitution.'
  return button('silenioShowMasked', 'ShieldCheck', 'Restitué', tip, 'small silenioMsgTag', String(m.id))
}

export function assistantSilenioWarning(m) {
  if (!m?.meta?.silenioRestoreError) return ''
  return '<div class="silenioRestoreWarn" role="status">' + icon('ShieldAlert', 14) +
    '<span>Restitution Silenio impossible : ' + esc(m.meta.silenioRestoreError) + '</span>' +
    button('silenioRetryRestore', 'RefreshCw', 'Restituer', 'Relancer la restitution locale auprès de Silenio.', 'small outlined', String(m.id)) + '</div>'
}

function splitCatalog(catalog) {
  const listes = Array.isArray(catalog?.listes) ? catalog.listes : []
  const isException = l => /^exception/i.test(String(l?.nature || ''))
  return {
    dictionaries: listes.filter(l => !isException(l)),
    exceptions: listes.filter(isException)
  }
}

function listCheckboxes(items, selectedSet, name) {
  const knownIds = new Set(items.map(i => i.id))
  const missingIds = [...selectedSet].filter(id => !knownIds.has(id))
  const rows = items.map(item =>
    '<label class="silenioListRow"><input type="checkbox" name="' + esc(name) + '" value="' + esc(item.id) + '"' +
    (selectedSet.has(item.id) ? ' checked' : '') + '><span class="grow"><strong>' + esc(item.nom) + '</strong></span>' +
    '<small>' + esc(NATURE_LABELS[item.nature] || item.nature) + '</small></label>'
  )
  for (const id of missingIds) {
    rows.push(
      '<label class="silenioListRow isMissing"><input type="checkbox" name="' + esc(name) + '" value="' + esc(id) + '" checked>' +
      '<span class="grow"><strong>Liste exigée (absente ou suspendue)</strong></span>' +
      '<small>À vérifier dans Silenio</small></label>'
    )
  }
  return rows.length ? '<div class="silenioListGrid">' + rows.join('') + '</div>' : ''
}

function statusPill(st) {
  if (!st?.detected) return '<span class="silenioState isOff">Non détecté</span>'
  if (!st.configured) return '<span class="silenioState isWarn">Clé API requise</span>'
  if (!st.authorized) return '<span class="silenioState isBad">Clé refusée</span>'
  if (!st.engineReady) return '<span class="silenioState isWarn">Moteur non prêt</span>'
  return '<span class="silenioState isOk">Connecté</span>'
}

export async function renderSilenioSettings(host) {
  host.innerHTML = waiting('Vérification de Silenio sur ce poste')
  try {
    s.silenio = await api.silenioStatus({ force: true })
  } catch (error) {
    if (host.isConnected) host.innerHTML = errorHtml(error)
    return
  }
  if (!host.isConnected) return
  if (!s.silenio?.detected) {
    host.innerHTML = note('Silenio n’est pas actif sur ce poste.')
    return
  }

  const access = async () => (await browserAccess())?.silenio ?? null
  let canManage = await access()
  if (!host.isConnected) return
  let activeTab = 'protection'
  let editingKey = !s.silenio.configured

  const paint = () => {
    if (!host.isConnected) return
    const st = s.silenio
    const resolved = resolveSilenioScope('global')
    const own = resolved.own || {}
    const eff = resolved.effective
    const { dictionaries, exceptions } = splitCatalog(st.catalog)

    const headHtml =
      '<div class="silenioCard silenioHeadCard">' +
      '<div class="line wrap away">' +
      '<div class="line">' + icon('ShieldCheck', 18) + '<div><strong>Silenio ' + esc(st.version || '') + '</strong><small>Service local détecté sur ce poste</small></div></div>' +
      '<div class="line">' + statusPill(st) +
      '<button type="button" class="bt small outlined" data-silenio-refresh>' + icon('RefreshCw', 14) + 'Actualiser</button></div>' +
      '</div>' +
      (st.authError ? errorHtml(st.authError) : '') +
      '</div>'

    const tabsHtml =
      '<div class="line wrap segment silenioTabs" role="tablist" aria-label="Sections Silenio">' +
      [['protection', 'Protection'], ['dictionaries', 'Dictionnaires'], ['exceptions', 'Exceptions']].map(([id, lbl]) =>
        '<button type="button" role="tab" class="bt small' + (activeTab === id ? ' isOn' : '') + '" aria-selected="' + (activeTab === id) + '" data-silenio-tab="' + id + '">' + esc(lbl) + '</button>'
      ).join('') +
      '</div>'

    let bodyHtml = ''
    if (activeTab === 'protection') {
      const keyPrimary = !st.configured
      const keyCard = !canManage
        ? note(canManage === null ? 'Accès à la clé non vérifié. Actualisez Silenio avant de saisir une clé.'
          : 'Pour gérer la clé ici, ouvrez Paramètres puis Appareils dans le Bureau du Mac. Activez « Contrôle complet du Mac » pour ce navigateur, puis cliquez sur Actualiser.')
        : editingKey
          ? '<form class="silenioCard stack" data-silenio-key-form>' +
            '<h3>Clé API Silenio</h3>' +
            note('Créez une clé projet dans Silenio (onglet Accès API), puis collez-la ici. Bridget la valide et la conserve sur le poste sélectionné.') +
            '<label class="field"><span>Clé API du projet Silenio</span><input type="password" name="apiKey" autocomplete="off" spellcheck="false" placeholder="Coller la clé API Silenio…" required minlength="8" maxlength="512"></label>' +
            '<div class="line wrap">' +
            '<button type="submit" class="bt ' + (keyPrimary ? 'primary' : 'outlined') + '">Valider la clé</button>' +
            (st.configured ? '<button type="button" class="bt outlined" data-silenio-key-cancel>Annuler</button>' : '') +
            '</div></form>'
          : '<div class="silenioCard line wrap away">' +
            '<div><strong>Clé API Silenio enregistrée</strong><small>Clé conservée sur le poste sélectionné. Elle n’est jamais réaffichée.</small></div>' +
            '<div class="line wrap">' +
            '<button type="button" class="bt small outlined" data-silenio-key-edit>Remplacer</button>' +
            '<button type="button" class="bt small outlined" data-silenio-key-clear>Retirer</button>' +
            '</div></div>'

      const defaultsForm =
        '<form class="stack" data-silenio-global-form>' +
        '<h3>Réglages par défaut</h3>' +
        '<label class="switchRow"><span><strong>Activer la protection par défaut</strong><small>Désactivée par défaut. Peut être activée ou personnalisée par projet, dossier, agent ou conversation (clic droit > Protection Silenio).</small></span>' +
        '<input type="checkbox" name="enabled"' + (eff.enabled ? ' checked' : '') + '></label>' +
        '<div class="silenioTwoCol">' +
        select('profile', 'Profil de détection', [
          ['prudent', 'Prudent · détection maximale'],
          ['equilibre', 'Équilibré · usage quotidien'],
          ['lisible', 'Lisible · masquage ciblé']
        ], eff.profile) +
        select('mode', 'Mode de masquage', [
          ['jetons', 'Jetons réversibles (restitution)'],
          ['biffure', 'Biffure irréversible']
        ], eff.mode) +
        '</div>' +
        check('maskLocal', 'Masquer le texte avant envoi à Ollama', Boolean(eff.maskLocal),
          'Le modèle local reçoit le texte en clair si cette option est désactivée.') +
        note('Dans un fil protégé, seul un modèle Ollama installé sur le poste peut répondre. Bridget bloque les agents dont les outils pourraient lire des fichiers en clair.') +
        '<div class="line end formEnd"><button type="submit" class="bt ' + (keyPrimary ? 'outlined' : 'primary') + '">Enregistrer</button></div>' +
        '</form>'

      bodyHtml = keyCard + defaultsForm
    } else if (activeTab === 'dictionaries') {
      if (!st.authorized) {
        bodyHtml = '<div class="silenioCard stack"><strong>Connexion Silenio requise</strong>' +
          note('Enregistrez d’abord votre clé API dans l’onglet Protection pour consulter vos dictionnaires Silenio.') +
          '<button type="button" class="bt primary" data-silenio-tab="protection">Aller à Protection</button></div>'
      } else {
        const listMode = own.listMode || eff.listMode || 'all'
        const selectedDicts = new Set(own.dictionaries ?? eff.dictionaries ?? [])
        bodyHtml = '<form class="stack" data-silenio-dicts-form>' +
          note('Bridget affiche uniquement les noms des dictionnaires autorisés pour votre clé. Leur contenu reste exclusivement dans Silenio.') +
          '<fieldset class="silenioFieldset"><legend>Portée des listes par défaut</legend>' +
          '<label class="check"><input type="radio" name="listMode" value="all"' + (listMode === 'all' ? ' checked' : '') + '><span>Toutes les listes autorisées dans Silenio</span></label>' +
          '<label class="check"><input type="radio" name="listMode" value="custom"' + (listMode === 'custom' ? ' checked' : '') + '><span>Sélection personnalisée (cocher ci-dessous)</span></label>' +
          '</fieldset>' +
          '<div class="silenioCustomBox' + (listMode !== 'custom' ? ' isMuted' : '') + '">' +
          (dictionaries.length
            ? listCheckboxes(dictionaries, selectedDicts, 'dictId')
            : note('Aucun dictionnaire actif n’est autorisé pour cette clé dans Silenio. Le moteur seul reste utilisable.')) +
          '</div>' +
          '<div class="line end formEnd"><button type="submit" class="bt primary">Enregistrer</button></div>' +
          '</form>'
      }
    } else if (activeTab === 'exceptions') {
      if (!st.authorized) {
        bodyHtml = '<div class="silenioCard stack"><strong>Connexion Silenio requise</strong>' +
          note('Enregistrez d’abord votre clé API dans l’onglet Protection pour consulter vos listes d’exceptions Silenio.') +
          '<button type="button" class="bt primary" data-silenio-tab="protection">Aller à Protection</button></div>'
      } else {
        const listMode = own.listMode || eff.listMode || 'all'
        const selectedExcs = new Set(own.exceptions ?? eff.exceptions ?? [])
        const excBoxes = listCheckboxes(exceptions, selectedExcs, 'excId')
        const canSaveExcs = Boolean(excBoxes || listMode === 'custom')
        bodyHtml = '<form class="stack" data-silenio-excs-form>' +
          note('Les listes d’exceptions indiquent à Silenio les termes à conserver en clair. Bridget ne lit jamais ces termes.') +
          (listMode === 'all' && excBoxes
            ? note('Actuellement, toutes les listes autorisées (y compris vos exceptions actives dans Silenio) sont appliquées. Enregistrer une sélection ici passe en sélection personnalisée.')
            : '') +
          (excBoxes || note('Aucune liste d’exceptions active n’est autorisée pour cette clé dans Silenio.')) +
          (canSaveExcs ? '<div class="line end formEnd"><button type="submit" class="bt primary">Enregistrer</button></div>' : '') +
          '</form>'
      }
    }

    host.innerHTML = '<div class="stack silenioPane">' + headHtml + tabsHtml + bodyHtml + '</div>'

    $('[data-silenio-refresh]', host)?.addEventListener('click', async () => {
      try {
        canManage = await access()
        s.silenio = await api.silenioStatus({ force: true })
        paint()
        await go('composerControls')
      } catch (e) { fail(e) }
    })
    for (const btn of all('[data-silenio-tab]', host)) {
      btn.onclick = () => { activeTab = btn.dataset.silenioTab; paint() }
    }
    $('[data-silenio-key-edit]', host)?.addEventListener('click', () => { editingKey = true; paint() })
    $('[data-silenio-key-cancel]', host)?.addEventListener('click', () => { editingKey = false; paint() })
    $('[data-silenio-key-clear]', host)?.addEventListener('click', async () => {
      try {
        s.silenio = await api.silenioClearKey()
        editingKey = true
        paint()
        await go('composerControls')
        toast('Clé API Silenio retirée de ce poste.')
      } catch (e) { fail(e) }
    })

    const keyForm = $('[data-silenio-key-form]', host)
    if (keyForm) {
      keyForm.onsubmit = async e => {
        e.preventDefault()
        const submitBtn = $('[type=submit]', keyForm)
        submitBtn.disabled = true
        try {
          const val = String(keyForm.elements.apiKey.value || '').trim()
          keyForm.elements.apiKey.value = ''
          s.silenio = await api.silenioSetKey({ key: val })
          editingKey = false
          paint()
          await go('composerControls')
          toast('Clé API Silenio validée et enregistrée.')
        } catch (err) { fail(err) }
        finally { if (submitBtn.isConnected) submitBtn.disabled = false }
      }
    }

    const globalForm = $('[data-silenio-global-form]', host)
    if (globalForm) {
      globalForm.onsubmit = async e => {
        e.preventDefault()
        const submitBtn = $('[type=submit]', globalForm)
        submitBtn.disabled = true
        try {
          const prev = s.silenio?.scopes?.global || {}
          const next = {
            ...prev,
            enabled: Boolean(globalForm.elements.enabled.checked),
            profile: globalForm.elements.profile.value,
            mode: globalForm.elements.mode.value,
            maskLocal: Boolean(globalForm.elements.maskLocal.checked)
          }
          const res = await api.silenioSaveScope({ scope: 'global', config: next })
          s.silenio = { ...s.silenio, scopes: res.scopes }
          await go('composerControls')
          toast('Réglages Silenio enregistrés.')
        } catch (err) { fail(err) }
        finally { if (submitBtn.isConnected) submitBtn.disabled = false }
      }
    }

    const dictsForm = $('[data-silenio-dicts-form]', host)
    if (dictsForm) {
      const box = $('.silenioCustomBox', dictsForm)
      const syncMute = () => box?.classList.toggle('isMuted', dictsForm.elements.listMode.value !== 'custom')
      for (const r of all('input[name=listMode]', dictsForm)) r.onchange = syncMute
      dictsForm.onsubmit = async e => {
        e.preventDefault()
        const submitBtn = $('[type=submit]', dictsForm)
        submitBtn.disabled = true
        try {
          const prev = s.silenio?.scopes?.global || {}
          const modeVal = dictsForm.elements.listMode.value
          const next = { ...prev, listMode: modeVal }
          if (modeVal === 'custom') {
            next.dictionaries = all('input[name=dictId]:checked', dictsForm).map(el => el.value)
            if (!Array.isArray(next.exceptions)) next.exceptions = []
          } else {
            delete next.dictionaries
            delete next.exceptions
          }
          const res = await api.silenioSaveScope({ scope: 'global', config: next })
          s.silenio = { ...s.silenio, scopes: res.scopes }
          paint()
          toast('Sélection des dictionnaires Silenio enregistrée.')
        } catch (err) { fail(err) }
        finally { if (submitBtn.isConnected) submitBtn.disabled = false }
      }
    }

    const excsForm = $('[data-silenio-excs-form]', host)
    if (excsForm) {
      excsForm.onsubmit = async e => {
        e.preventDefault()
        const submitBtn = $('[type=submit]', excsForm)
        submitBtn.disabled = true
        try {
          const prev = s.silenio?.scopes?.global || {}
          const next = {
            ...prev,
            listMode: 'custom',
            dictionaries: Array.isArray(prev.dictionaries) ? prev.dictionaries : splitCatalog(s.silenio?.catalog).dictionaries.map(d => d.id),
            exceptions: all('input[name=excId]:checked', excsForm).map(el => el.value)
          }
          const res = await api.silenioSaveScope({ scope: 'global', config: next })
          s.silenio = { ...s.silenio, scopes: res.scopes }
          paint()
          toast('Sélection des exceptions Silenio enregistrée.')
        } catch (err) { fail(err) }
        finally { if (submitBtn.isConnected) submitBtn.disabled = false }
      }
    }
  }

  paint()
}

function fieldOriginBadge(isOwn, parentSource) {
  return isOwn
    ? '<span class="silenioBadge isCustom">Personnalisé</span>'
    : '<span class="silenioBadge">Hérité de ' + esc(parentSource?.name || 'Défaut') + '</span>'
}

export async function openSilenioScopeDialog(value) {
  if (!silenioDetected()) return
  const idx = value.indexOf(':')
  const type = idx > 0 ? value.slice(0, idx) : 'global'
  const id = idx > 0 ? value.slice(idx + 1) : null
  if (!s.silenio?.catalog && s.silenio?.configured) {
    try { s.silenio = await api.silenioStatus({ force: true }) } catch { /* Conserver le cache. */ }
  }
  let threadObj = type === 'thread' && s.f?.id === id ? s.f : null
  if (type === 'thread' && id && !threadObj) {
    try { threadObj = await api.thread({ id }) } catch { /* Conserver la résolution minimale si indisponible. */ }
  }
  const resolved = resolveSilenioScope(type, id, threadObj)
  const own = resolved.own || {}
  const par = resolved.parentEffective
  const pSrc = resolved.parentSources
  const { dictionaries, exceptions } = splitCatalog(s.silenio?.catalog)
  const selectedDicts = new Set(own.dictionaries ?? par.dictionaries ?? [])
  const selectedExcs = new Set(own.exceptions ?? par.exceptions ?? [])
  const dictBoxes = listCheckboxes(dictionaries, selectedDicts, 'dictId')
  const excBoxes = listCheckboxes(exceptions, selectedExcs, 'excId')
  const hasCatalog = Boolean((s.silenio?.authorized && (dictBoxes || excBoxes)) || selectedDicts.size || selectedExcs.size)
  const chainNames = []
  for (const c of resolved.chain) {
    if (chainNames.at(-1) !== c.name) chainNames.push(c.name)
  }
  const chainText = chainNames.join(' > ')

  const curEnabled = typeof own.enabled === 'boolean' ? String(own.enabled) : 'inherit'
  const curProfile = own.profile || 'inherit'
  const curMode = own.mode || 'inherit'
  const curListMode = own.listMode || (own.dictionaries || own.exceptions ? 'custom' : 'inherit')
  const hasHandle = type === 'thread' && Boolean(threadObj?.silenioActiveHandle)

  const listSummary = formatListSummary(par.listMode, par.dictionaries, par.exceptions)

  const d = dialog('Protection Silenio · ' + resolved.target.name,
    '<form class="stack silenioScopeForm">' +
    '<div class="silenioChain">' + icon('Layers', 14) + '<span>' + esc(chainText) + '</span></div>' +
    '<div class="silenioFieldHead"><span>Protection</span>' + fieldOriginBadge(typeof own.enabled === 'boolean', pSrc.enabled) + '</div>' +
    '<select class="textBox" name="enabled" aria-label="Protection Silenio">' +
    '<option value="inherit"' + (curEnabled === 'inherit' ? ' selected' : '') + '>Hériter (' + (par.enabled ? 'Activée' : 'Désactivée') + ')</option>' +
    '<option value="true"' + (curEnabled === 'true' ? ' selected' : '') + '>Activée</option>' +
    '<option value="false"' + (curEnabled === 'false' ? ' selected' : '') + '>Désactivée</option>' +
    '</select>' +

    '<div class="silenioFieldHead"><span>Profil de détection</span>' + fieldOriginBadge(Boolean(own.profile), pSrc.profile) + '</div>' +
    '<select class="textBox" name="profile" aria-label="Profil de détection Silenio">' +
    '<option value="inherit"' + (curProfile === 'inherit' ? ' selected' : '') + '>Hériter (' + esc(PROFILE_LABELS[par.profile] || par.profile) + ')</option>' +
    '<option value="prudent"' + (curProfile === 'prudent' ? ' selected' : '') + '>Prudent</option>' +
    '<option value="equilibre"' + (curProfile === 'equilibre' ? ' selected' : '') + '>Équilibré</option>' +
    '<option value="lisible"' + (curProfile === 'lisible' ? ' selected' : '') + '>Lisible</option>' +
    '</select>' +

    '<div class="silenioFieldHead"><span>Mode de masquage</span>' + fieldOriginBadge(Boolean(own.mode), pSrc.mode) + '</div>' +
    '<select class="textBox" name="mode" aria-label="Mode de masquage Silenio">' +
    '<option value="inherit"' + (curMode === 'inherit' ? ' selected' : '') + '>Hériter (' + esc(MODE_LABELS[par.mode] || par.mode) + ')</option>' +
    '<option value="jetons"' + (curMode === 'jetons' ? ' selected' : '') + '>Jetons réversibles</option>' +
    '<option value="biffure"' + (curMode === 'biffure' ? ' selected' : '') + '>Biffure irréversible</option>' +
    '</select>' +

    '<div class="silenioFieldHead"><span>Dictionnaires et exceptions</span>' + fieldOriginBadge(Boolean(own.listMode || own.dictionaries || own.exceptions), pSrc.listMode) + '</div>' +
    '<select class="textBox" name="listMode" aria-label="Listes Silenio">' +
    '<option value="inherit"' + (curListMode === 'inherit' ? ' selected' : '') + '>Hériter (' + esc(listSummary) + ')</option>' +
    '<option value="all"' + (curListMode === 'all' ? ' selected' : '') + '>Toutes les listes autorisées dans Silenio</option>' +
    '<option value="custom"' + (curListMode === 'custom' ? ' selected' : '') + '>Sélection personnalisée</option>' +
    '</select>' +

    '<div class="silenioScopeLists" ' + (curListMode !== 'custom' ? 'hidden' : '') + '>' +
    (hasCatalog
      ? (dictBoxes ? '<h4>Dictionnaires</h4>' + dictBoxes : '') +
        (excBoxes ? '<h4>Exceptions</h4>' + excBoxes : '')
      : note('Connectez votre clé API dans Paramètres > Silenio pour choisir des listes nominatives.')) +
    '</div>' +

    (hasHandle
      ? '<div class="silenioCard line wrap away"><span>Table de restitution active sur cette conversation.</span>' +
        '<button type="button" class="bt small outlined" data-scope-forget>Oublier la table</button></div>'
      : '') +

    '<div class="line wrap end formEnd">' +
    (own && Object.keys(own).length
      ? '<button type="button" class="bt outlined silenioResetBtn" data-scope-reset>Rétablir l’héritage</button>'
      : '') +
    button('dismissDialog', '', 'Annuler', 'Fermer sans modifier.', 'outlined') +
    '<button type="submit" class="bt primary">Enregistrer</button>' +
    '</div></form>', 'wide')

  const form = $('form', d)
  const listsWrap = $('.silenioScopeLists', form)
  form.elements.listMode.onchange = () => {
    if (listsWrap) listsWrap.hidden = form.elements.listMode.value !== 'custom'
  }
  $('[data-scope-reset]', form)?.addEventListener('click', async () => {
    try {
      const res = await api.silenioSaveScope({ scope: resolved.scope, config: null })
      s.silenio = { ...s.silenio, scopes: res.scopes }
      closeDialog()
      await go('composerControls')
      toast('Héritage Silenio rétabli pour ' + resolved.target.name + '.')
    } catch (e) { fail(e) }
  })
  $('[data-scope-forget]', form)?.addEventListener('click', async () => {
    try {
      await api.silenioForget({ thread: id })
      if (s.f?.id === id) s.f.silenioActiveHandle = false
      closeDialog()
      toast('Table de restitution Silenio effacée pour cette conversation.')
    } catch (e) { fail(e) }
  })

  form.onsubmit = async e => {
    e.preventDefault()
    const btn = $('[type=submit]', form)
    btn.disabled = true
    try {
      const cfg = {}
      if (form.elements.enabled.value !== 'inherit') cfg.enabled = form.elements.enabled.value === 'true'
      if (form.elements.profile.value !== 'inherit') cfg.profile = form.elements.profile.value
      if (form.elements.mode.value !== 'inherit') cfg.mode = form.elements.mode.value
      if (typeof own.maskLocal === 'boolean') cfg.maskLocal = own.maskLocal
      const lm = form.elements.listMode.value
      if (lm === 'all') {
        cfg.listMode = 'all'
      } else if (lm === 'custom') {
        cfg.listMode = 'custom'
        cfg.dictionaries = all('input[name=dictId]:checked', form).map(el => el.value)
        cfg.exceptions = all('input[name=excId]:checked', form).map(el => el.value)
      }
      const res = await api.silenioSaveScope({ scope: resolved.scope, config: Object.keys(cfg).length ? cfg : null })
      s.silenio = { ...s.silenio, scopes: res.scopes }
      closeDialog()
      await go('composerControls')
      toast('Protection Silenio enregistrée pour ' + resolved.target.name + '.')
    } catch (err) { fail(err) }
    finally { if (btn.isConnected) btn.disabled = false }
  }
}

async function openSilenioPreviewDialog() {
  if (!s.f) return
  const text = String($('#msg')?.value || '').trim()
  if (!text) {
    toast('Saisissez d’abord un message dans le brouillon pour prévisualiser le masquage.')
    return
  }
  const d = dialog('Aperçu du masquage Silenio', waiting('Calcul de l’aperçu local avec Silenio'), 'wide')
  const body = $('.modalBody', d)
  try {
    const res = await api.silenioPreview({ thread: s.f.id, text })
    if (!d.isConnected) return
    const counts = formatCounts(res.compteurs)
    body.innerHTML = '<div class="stack">' +
      note('Profil : ' + (PROFILE_LABELS[res.profil] || res.profil) + ' · Mode : ' + (MODE_LABELS[res.mode] || res.mode) + (counts ? ' · Remplacements : ' + counts : ' · Aucun remplacement détecté')) +
      '<div class="silenioPreviewGrid">' +
      '<div class="silenioPreviewCol"><strong>Texte saisi (local)</strong><pre class="silenioPre">' + esc(text) + '</pre></div>' +
      '<div class="silenioPreviewCol"><strong>Aperçu du texte après traitement</strong><pre class="silenioPre">' + esc(res.texte) + '</pre></div>' +
      '</div>' +
      '<div class="line end formEnd">' + button('dismissDialog', '', 'Fermer', 'Revenir au brouillon.', 'primary') + '</div></div>'
  } catch (error) {
    if (d.isConnected) body.innerHTML = errorHtml(error) + '<div class="line end formEnd">' + button('dismissDialog', '', 'Fermer', 'Fermer.', 'outlined') + '</div>'
  }
}

function openSilenioMenu(_id, el) {
  if (!el || !s.f || !silenioDetected()) return
  if ($('#popup')?.trigger === el) { dismiss(); return }
  const resolved = resolveThreadSilenio(s.f)
  const eff = resolved.effective
  const head = '<span class="menuTitle">Silenio · ' + (eff.enabled ? 'Activé' : 'Désactivé') + '</span>' +
    '<span class="menuNote">' + esc((PROFILE_LABELS[eff.profile] || eff.profile) + ' · ' + (MODE_LABELS[eff.mode] || eff.mode)) +
    ' · source : ' + esc(resolved.sources.enabled.name) + '</span>'
  const canPreview = Boolean(s.silenio?.authorized && s.silenio?.engineReady)
  const html = head +
    (eff.enabled && target()?.kind !== 'local' ? '<span class="menuNote">' + esc(agentBlocked) + '</span>' : '') +
    (canPreview ? item('silenioPreviewDraft', 'Eye', 'Aperçu du masquage', 'Tester le masquage Silenio sur votre brouillon sans rien envoyer.', '') : '') +
    item('silenioScope', 'SlidersHorizontal', 'Régler pour cette conversation…', 'Personnaliser ou hériter la protection pour ce fil.', 'thread:' + s.f.id) +
    (s.f.silenioActiveHandle ? item('silenioForgetThread', 'Trash2', 'Oublier la table de ce fil', 'Effacer la table de correspondance Silenio de cette conversation.', s.f.id) : '') +
    '<hr>' + item('settings', 'ShieldCheck', 'Paramètres Silenio…', 'Gérer la clé API, les dictionnaires et les exceptions.', 'silenio')
  const menu = popup(el, html, 'silenioPopup')
  el.setAttribute('aria-expanded', 'true')
  const place = () => {
    const r = el.getBoundingClientRect()
    const h = menu.offsetHeight
    const top = r.top - h - 6 >= 8 ? r.top - h - 6 : clamp(r.bottom + 6, 8, Math.max(8, innerHeight - h - 8))
    menu.style.left = clamp(r.left, 8, Math.max(8, innerWidth - menu.offsetWidth - 8)) + 'px'
    menu.style.top = top + 'px'
  }
  menu.reposition = place
  place()
}

function openSilenioMaskedView(id) {
  const m = s.f?.messages?.find(v => v.id === Number(id))
  if (!m) return
  const masked = m.role === 'user' ? m.meta?.silenio?.maskedText : m.meta?.silenioMasked
  if (!masked) return
  const title = m.role === 'user' ? 'Texte masqué transmis' : 'Texte reçu avant restitution'
  const counts = m.role === 'user' ? formatCounts(m.meta?.silenio?.counts) : ''
  dialog(title,
    '<div class="stack">' +
    (counts ? note('Remplacements effectués : ' + counts) : '') +
    '<pre class="silenioPre">' + esc(masked) + '</pre>' +
    '<div class="line end formEnd">' + button('dismissDialog', '', 'Fermer', 'Fermer.', 'primary') + '</div></div>', 'wide')
}

export function startSilenio() {
  register({
    silenioScope: openSilenioScopeDialog,
    silenioMenu: openSilenioMenu,
    silenioPreviewDraft: openSilenioPreviewDialog,
    silenioShowMasked: openSilenioMaskedView,
    async silenioForgetThread(id) {
      await api.silenioForget({ thread: id || s.f?.id })
      if (s.f && (!id || s.f.id === id)) s.f.silenioActiveHandle = false
      toast('Table de restitution Silenio effacée pour cette conversation.')
    },
    async silenioRetryRestore(id) {
      await api.silenioRestoreMessage({ id: Number(id) })
      await go('reload')
      toast('Restitution Silenio relancée.')
    }
  })
}
