const PROFILE_STRICTNESS = { prudent: 3, equilibre: 2, lisible: 1 }
const MODE_STRICTNESS = { biffure: 2, jetons: 1 }

function buildLabelAncestry(labelsById, labelId) {
  const path = []
  const seen = new Set()
  let cur = labelId
  while (cur && !seen.has(cur)) {
    seen.add(cur)
    const row = labelsById.get(cur)
    if (!row) break
    path.unshift({ scope: 'label:' + row.id, kind: 'label', id: row.id, name: row.name })
    cur = row.parent || null
  }
  return path
}

function buildGroupAncestry(groupsById, groupId) {
  const path = []
  const seen = new Set()
  let cur = groupId
  while (cur && !seen.has(cur)) {
    seen.add(cur)
    const row = groupsById.get(cur)
    if (!row) break
    path.unshift({ scope: 'group:' + row.id, kind: 'group', id: row.id, name: row.name })
    cur = row.parent || null
  }
  return path
}

function defaultEffective() {
  return {
    enabled: false,
    profile: 'equilibre',
    mode: 'jetons',
    listMode: 'all',
    dictionaries: [],
    exceptions: [],
    lists: null,
    maskLocal: false
  }
}

function defaultSources() {
  const base = { scope: 'default', name: 'Défaut' }
  return {
    enabled: base,
    profile: base,
    mode: base,
    listMode: base,
    dictionaries: base,
    exceptions: base,
    maskLocal: base
  }
}

export const enforced = (state, sources) => state.enabled && sources.enabled.scope !== 'global'
export const canStrengthen = (key, current, next) => {
  const ranks = key === 'profile' ? PROFILE_STRICTNESS : MODE_STRICTNESS
  return ranks[next] > ranks[current]
}

function applyLayer(state, sources, layer, config) {
  if (!config) return
  const src = { scope: layer.scope, name: layer.name }
  // Une activation explicite au niveau du projet ou du dossier est un minimum.
  // Une préférence globale reste modifiable par projet.
  const inherited = enforced(state, sources)
  if (inherited) {
    config = {
      ...(canStrengthen('profile', state.profile, config.profile) && { profile: config.profile }),
      ...(canStrengthen('mode', state.mode, config.mode) && { mode: config.mode }),
      ...(config.maskLocal && { maskLocal: true })
    }
  }
  if (typeof config.enabled === 'boolean') {
    state.enabled = config.enabled
    sources.enabled = src
  }
  if (config.enabled === true && (layer.kind === 'project' || layer.kind === 'bp')) {
    config = { ...config, maskLocal: true }
  }
  if (typeof config.profile === 'string') {
    state.profile = config.profile
    sources.profile = src
  }
  if (typeof config.mode === 'string') {
    state.mode = config.mode
    sources.mode = src
  }
  if (typeof config.maskLocal === 'boolean') {
    state.maskLocal = config.maskLocal
    sources.maskLocal = src
  }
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
  if (Array.isArray(config.dictionaries)) {
    state.dictionaries = config.dictionaries.slice()
    sources.dictionaries = src
  }
  if (Array.isArray(config.exceptions)) {
    state.exceptions = config.exceptions.slice()
    sources.exceptions = src
  }
}

function mergeParallelFolders(baseState, baseSources, folderPaths, scopes) {
  if (!folderPaths.length) return { state: baseState, sources: baseSources, layers: [] }
  if (folderPaths.length === 1) {
    const state = { ...baseState, dictionaries: baseState.dictionaries.slice(), exceptions: baseState.exceptions.slice() }
    const sources = { ...baseSources }
    for (const layer of folderPaths[0]) applyLayer(state, sources, layer, scopes[layer.scope])
    return { state, sources, layers: folderPaths[0] }
  }
  // Plusieurs dossiers sur un même agent : règle protectrice (fail-safe).
  // Si un dossier active Silenio, l'activation l'emporte ; profil/mode les plus stricts ;
  // listes fusionnées sans doublon.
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
    return { st, src, touched, path }
  })
  const state = { ...baseState, dictionaries: baseState.dictionaries.slice(), exceptions: baseState.exceptions.slice() }
  const sources = { ...baseSources }

  const enabledBranches = branches.filter(b => b.touched.enabled)
  if (enabledBranches.length) {
    const enabling = enabledBranches.find(b => b.st.enabled === true)
    const chosen = enabling || enabledBranches[0]
    state.enabled = chosen.st.enabled
    sources.enabled = chosen.src.enabled
  }
  const maskLocalBranches = branches.filter(b => b.touched.maskLocal)
  if (maskLocalBranches.length) {
    const enabling = maskLocalBranches.find(b => b.st.maskLocal === true)
    const chosen = enabling || maskLocalBranches[0]
    state.maskLocal = chosen.st.maskLocal
    sources.maskLocal = chosen.src.maskLocal
  }
  const profileBranches = branches.filter(b => b.touched.profile)
  if (profileBranches.length) {
    profileBranches.sort((a, b) => (PROFILE_STRICTNESS[b.st.profile] || 0) - (PROFILE_STRICTNESS[a.st.profile] || 0))
    state.profile = profileBranches[0].st.profile
    sources.profile = profileBranches[0].src.profile
  }
  const modeBranches = branches.filter(b => b.touched.mode)
  if (modeBranches.length) {
    modeBranches.sort((a, b) => (MODE_STRICTNESS[b.st.mode] || 0) - (MODE_STRICTNESS[a.st.mode] || 0))
    state.mode = modeBranches[0].st.mode
    sources.mode = modeBranches[0].src.mode
  }
  const customBranches = branches.filter(b => b.touched.listMode || b.touched.dictionaries || b.touched.exceptions)
  if (customBranches.length && !enforced(baseState, baseSources)) {
    const anyAll = customBranches.some(b => b.st.listMode === 'all')
    const anyCustom = customBranches.some(b => b.st.listMode === 'custom')
    if (anyCustom && !anyAll) {
      state.listMode = 'custom'
      sources.listMode = customBranches.find(b => b.st.listMode === 'custom').src.listMode
      const dictSet = new Set()
      const excSet = new Set()
      for (const b of customBranches) {
        for (const id of b.st.dictionaries) dictSet.add(id)
        for (const id of b.st.exceptions) excSet.add(id)
      }
      state.dictionaries = [...dictSet]
      state.exceptions = [...excSet]
      sources.dictionaries = customBranches.find(b => b.touched.dictionaries)?.src.dictionaries || sources.dictionaries
      sources.exceptions = customBranches.find(b => b.touched.exceptions)?.src.exceptions || sources.exceptions
    } else if (anyAll) {
      state.listMode = 'all'
      sources.listMode = customBranches.find(b => b.st.listMode === 'all').src.listMode
    }
  }
  const seen = new Set()
  const layers = []
  for (const path of folderPaths) {
    for (const layer of path) {
      if (!seen.has(layer.scope)) {
        seen.add(layer.scope)
        layers.push(layer)
      }
    }
  }
  return { state, sources, layers }
}

function finalizeEffective(state) {
  const lists = state.listMode === 'custom'
    ? [...new Set([...state.dictionaries, ...state.exceptions])]
    : null
  return { ...state, lists }
}

export function resolveSilenioConfig(tree, scopes, { scopeType = 'global', scopeId = null } = {}) {
  const map = scopes || {}
  const projectsById = new Map((tree.projects || []).map(p => [p.id, p]))
  const bpsById = new Map((tree.businessProjects || []).map(b => [b.id, b]))
  const labelsById = new Map((tree.labels || []).map(l => [l.id, l]))
  const groupsById = new Map((tree.groups || []).map(g => [g.id, g]))
  const agentsById = new Map((tree.agents || []).map(a => [a.id, a]))

  let targetThread = null
  let targetAgent = null
  let targetProject = null
  let targetBp = null
  let folderPaths = []
  let targetScopeKey = 'global'
  let targetLayer = { scope: 'global', kind: 'global', id: null, name: 'Global' }

  if (scopeType === 'thread' && scopeId) {
    targetThread = tree.thread || null
    targetAgent = targetThread ? agentsById.get(targetThread.agent) : null
    targetProject = targetThread ? projectsById.get(targetThread.project) : null
    targetScopeKey = 'thread:' + scopeId
    targetLayer = { scope: targetScopeKey, kind: 'thread', id: scopeId, name: targetThread?.title || 'Conversation' }
  } else if (scopeType === 'agent' && scopeId) {
    targetAgent = agentsById.get(scopeId) || null
    targetProject = targetAgent ? projectsById.get(targetAgent.project) : null
    targetScopeKey = 'agent:' + scopeId
    targetLayer = { scope: targetScopeKey, kind: 'agent', id: scopeId, name: targetAgent?.name || 'Agent' }
  } else if (scopeType === 'label' && scopeId) {
    const lbl = labelsById.get(scopeId)
    folderPaths = lbl ? [buildLabelAncestry(labelsById, scopeId)] : []
    targetScopeKey = 'label:' + scopeId
    targetLayer = { scope: targetScopeKey, kind: 'label', id: scopeId, name: lbl?.name || 'Dossier' }
  } else if (scopeType === 'group' && scopeId) {
    const grp = groupsById.get(scopeId)
    targetProject = grp ? projectsById.get(grp.project) : null
    folderPaths = grp ? [buildGroupAncestry(groupsById, scopeId)] : []
    targetScopeKey = 'group:' + scopeId
    targetLayer = { scope: targetScopeKey, kind: 'group', id: scopeId, name: grp?.name || 'Groupe' }
  } else if (scopeType === 'project' && scopeId) {
    targetProject = projectsById.get(scopeId) || null
    targetScopeKey = 'project:' + scopeId
    targetLayer = { scope: targetScopeKey, kind: 'project', id: scopeId, name: targetProject?.name || 'Projet' }
  } else if (scopeType === 'bp' && scopeId) {
    targetBp = bpsById.get(scopeId) || null
    targetScopeKey = 'bp:' + scopeId
    targetLayer = { scope: targetScopeKey, kind: 'bp', id: scopeId, name: targetBp?.name || 'Projet métier' }
  }

  if (targetAgent && !targetProject) targetProject = projectsById.get(targetAgent.project) || null
  if (!targetBp) {
    const bpId = targetProject?.business_project || targetAgent?.business_project
    if (bpId) targetBp = bpsById.get(bpId) || { id: bpId, name: 'Projet métier' }
  }
  const recipient = targetThread?.target && targetThread.target !== targetAgent?.id
    ? agentsById.get(targetThread.target) : null
  const participants = [targetAgent, recipient].filter(Boolean)
  for (const agent of participants) {
    const links = (tree.agentLabels || []).filter(r => r.agent === agent.id)
    for (const link of links) {
      const path = buildLabelAncestry(labelsById, link.label)
      if (path.length) folderPaths.push(path)
    }
    if (agent.groupId) {
      const gp = buildGroupAncestry(groupsById, agent.groupId)
      if (gp.length) folderPaths.push(gp)
    }
  }

  const state = defaultEffective()
  const sources = defaultSources()
  const chain = [{ scope: 'global', kind: 'global', id: null, name: 'Global' }]

  let parentEffective = finalizeEffective(state)
  let parentSources = { ...sources }

  const snapshotParent = () => {
    parentEffective = finalizeEffective({
      ...state,
      dictionaries: state.dictionaries.slice(),
      exceptions: state.exceptions.slice()
    })
    parentSources = { ...sources }
  }

  if (scopeType === 'global') {
    snapshotParent()
    applyLayer(state, sources, chain[0], map.global)
    return {
      scope: 'global',
      target: targetLayer,
      own: map.global || null,
      effective: finalizeEffective(state),
      sources,
      parentEffective,
      parentSources,
      chain
    }
  }

  // 1. Global
  applyLayer(state, sources, chain[0], map.global)

  // 2. Projet métier (bp)
  if (targetBp) {
    const layer = { scope: 'bp:' + targetBp.id, kind: 'bp', id: targetBp.id, name: targetBp.name }
    chain.push(layer)
    if (scopeType === 'bp') snapshotParent()
    applyLayer(state, sources, layer, map[layer.scope])
    if (scopeType === 'bp') {
      return { scope: targetScopeKey, target: layer, own: map[layer.scope] || null, effective: finalizeEffective(state), sources, parentEffective, parentSources, chain }
    }
  }

  // Un classement externe peut ajouter une protection, jamais remplacer celle du répertoire.
  for (const id of new Set(participants.map(a => a.business_project))) {
    if (!id || id === targetBp?.id || !map['bp:' + id]?.enabled) continue
    const layer = { scope: 'bp:' + id, kind: 'bp', id, name: bpsById.get(id)?.name || 'Projet métier' }
    chain.push(layer)
    applyLayer(state, sources, layer, map[layer.scope])
  }

  // 3. Répertoire / Projet (project)
  if (targetProject) {
    const layer = { scope: 'project:' + targetProject.id, kind: 'project', id: targetProject.id, name: targetProject.name }
    chain.push(layer)
    if (scopeType === 'project') snapshotParent()
    applyLayer(state, sources, layer, map[layer.scope])
    if (scopeType === 'project') {
      return { scope: targetScopeKey, target: layer, own: map[layer.scope] || null, effective: finalizeEffective(state), sources, parentEffective, parentSources, chain }
    }
  }

  // 4. Dossiers / Groupes (label / group)
  if (scopeType === 'label' || scopeType === 'group') {
    const path = folderPaths[0] || []
    for (let i = 0; i < path.length; i++) {
      const layer = path[i]
      chain.push(layer)
      if (i === path.length - 1) snapshotParent()
      applyLayer(state, sources, layer, map[layer.scope])
    }
    return { scope: targetScopeKey, target: targetLayer, own: map[targetScopeKey] || null, effective: finalizeEffective(state), sources, parentEffective, parentSources, chain }
  }

  let currentState = state
  let currentSources = sources
  if (folderPaths.length) {
    const merged = mergeParallelFolders(state, sources, folderPaths, map)
    currentState = merged.state
    currentSources = merged.sources
    chain.push(...merged.layers)
  }

  // 5. Agent
  if (targetAgent) {
    const layer = { scope: 'agent:' + targetAgent.id, kind: 'agent', id: targetAgent.id, name: targetAgent.name }
    chain.push(layer)
    if (scopeType === 'agent') {
      parentEffective = finalizeEffective({
        ...currentState,
        dictionaries: currentState.dictionaries.slice(),
        exceptions: currentState.exceptions.slice()
      })
      parentSources = { ...currentSources }
    }
    applyLayer(currentState, currentSources, layer, map[layer.scope])
    if (scopeType === 'agent') {
      return { scope: targetScopeKey, target: layer, own: map[layer.scope] || null, effective: finalizeEffective(currentState), sources: currentSources, parentEffective, parentSources, chain }
    }
  }

  if (recipient && map['agent:' + recipient.id]?.enabled) {
    const layer = { scope: 'agent:' + recipient.id, kind: 'agent', id: recipient.id, name: recipient.name }
    chain.push(layer)
    applyLayer(currentState, currentSources, layer, map[layer.scope])
  }

  // 6. Conversation (thread)
  if (scopeType === 'thread' && scopeId) {
    chain.push(targetLayer)
    parentEffective = finalizeEffective({
      ...currentState,
      dictionaries: currentState.dictionaries.slice(),
      exceptions: currentState.exceptions.slice()
    })
    parentSources = { ...currentSources }
    applyLayer(currentState, currentSources, targetLayer, map[targetScopeKey])
  }

  return {
    scope: targetScopeKey,
    target: targetLayer,
    own: map[targetScopeKey] || null,
    effective: finalizeEffective(currentState),
    sources: currentSources,
    parentEffective,
    parentSources,
    chain
  }
}
