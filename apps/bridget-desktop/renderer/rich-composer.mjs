import {checkDraft} from './text-size.mjs'
import {marker,scanSecrets} from './secret-text.mjs'
import { esc } from './escape.mjs'
import {checkFileCount,checkPieceSize} from './piece-limits.mjs'

const CUBE_SVG = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"></path><polyline points="3.27 6.96 12 12.01 20.73 6.96"></polyline><line x1="12" y1="22.08" x2="12" y2="12"></line></svg>'
const FILE_SVG = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path><polyline points="14 2 14 8 20 8"></polyline></svg>'
const IMG_SVG = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="2"></rect><circle cx="9" cy="9" r="2"></circle><path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21"></path></svg>'

export const DEFAULT_SKILLS = [
  { id: 'be-ambitious', desc: 'Recadrage ambitieux et revue contradictoire' },
  { id: 'my-specify-all', desc: 'Pipeline SpecKit complet jusqu’à livraison' },
  { id: 'audit', desc: 'Audit de code ou spécification (protocole V15)' },
  { id: 'correction', desc: 'Analyse et correction cause racine en 5 temps' },
  { id: 'grammaire-ui', desc: 'Grammaire, sémiologie et contrôle mécanique UI' },
  { id: 'bilan-clair', desc: 'Point d’étape clair : verdict, preuves et décisions' },
  { id: 'preuves-correction', desc: 'Contrôle visuel avant / après en navigateur réel' },
  { id: 'concile', desc: 'Revue croisée multi-modèles notée sur 10' },
  { id: 'grill-me', desc: 'Entretien critique pour lever les flous avant de coder' },
  { id: 'modules-partages', desc: 'Modules privés partagés @guthubrx (77.modules-prives)' },
  { id: 'iris', desc: 'Circuit de livraison Git / PR Iris' },
  { id: 'roadmap', desc: 'Pilotage Kairn (lots, jalons, connaissances)' },
  { id: 'bridget', desc: 'Orchestration, délégation et quotas Bridget' },
  { id: 'recherche', desc: 'Recherche approfondie traçable v15' },
]

export function cleanPastedText(text) {
  return String(text ?? '')
    .replace(/!\[([^\]\n]{1,180})\]\(t3-context:\/\/v1\/image\/[^)\s]+\)/g, (_, label) => '[' + label + ']')
    .replace(/\[([^\]\n]{1,180})\]\(t3-context:\/\/v1\/file\/[^)\s]+\)/g, (_, label) => '@' + label)
}

export function extractComposerTokens(text, cursor) {
  const raw = String(text ?? '')
  const editing = cursor == null ? null : detectTrigger(raw, cursor)
  const skills = []
  const files = []
  const seenSkills = new Set()
  const seenFiles = new Set()
  for (const m of raw.matchAll(/(?:^|[\s([{"'«.,:;!?…])\$([a-z][a-z0-9-]{2,40})\b/g)) {
    if (editing?.kind === 'skill' && editing.start === m.index + m[0].indexOf('$')
      && !DEFAULT_SKILLS.some(item => item.id === m[1])) continue
    if (!seenSkills.has(m[1])) { seenSkills.add(m[1]); skills.push(m[1]) }
  }
  for (const m of raw.matchAll(/(?:^|[\s([{"'«])@([A-Za-z0-9._/-]{2,120})/g)) {
    if (!seenFiles.has(m[1])) { seenFiles.add(m[1]); files.push(m[1]) }
  }
  return { skills, files }
}

export function detectTrigger(text, cursor) {
  const pos = Math.max(0, Math.min(Number(cursor) || 0, text.length))
  const before = text.slice(0, pos)
  const m = /(?:^|[\s([{"'«.,:;!?…])(\$)([a-z][a-z0-9-]{0,59}|)$/i.exec(before)
    || /(?:^|[\s([{"'«])(@)([A-Za-z0-9._/-]{0,60})$/.exec(before)
  if (!m) return null
  const symbol = m[1]
  const query = m[2]
  const start = pos - query.length - 1
  return { kind: symbol === '$' ? 'skill' : 'file', symbol, query, start, end: pos }
}

export function filterSuggestions(items, query) {
  const q = String(query || '').toLowerCase()
  const ranked = items.filter(it => !q || it.id.toLowerCase().includes(q) || (it.desc || '').toLowerCase().includes(q))
  ranked.sort((a, b) => {
    const as = a.id.toLowerCase().startsWith(q) ? 0 : 1
    const bs = b.id.toLowerCase().startsWith(q) ? 0 : 1
    return as - bs || a.id.localeCompare(b.id)
  })
  return ranked.slice(0, 8)
}

export function suggestSkills(query) {
  const hits = filterSuggestions(DEFAULT_SKILLS, query)
  if (hits.length || query.length < 4) return hits
  // Une lettre oubliée dans le nom. Le choix reste explicite.
  const q = query.toLowerCase()
  return DEFAULT_SKILLS.filter(({id}) => {
    const gap = [...q].findIndex((c, i) => c !== id[i])
    return gap >= 2 && id.slice(gap + 1).startsWith(q.slice(gap))
  }).slice(0, 8)
}

export function applySuggestion(text, trigger, id) {
  const prefix = text.slice(0, trigger.start)
  const suffix = text.slice(trigger.end)
  const insert = trigger.symbol + id + (suffix.startsWith(' ') ? '' : ' ')
  return { text: prefix + insert + suffix, cursor: prefix.length + insert.length }
}

export function nextListContinuation(text, cursor) {
  const pos = Math.max(0, Math.min(cursor, text.length))
  const lineStart = text.lastIndexOf('\n', pos - 1) + 1
  const line = text.slice(lineStart, pos)
  const bullet = /^(\s*)([-*+])\s+(.+)$/.exec(line)
  if (bullet) return '\n' + bullet[1] + bullet[2] + ' '
  const ordered = /^(\s*)(\d{1,5})([.)])\s+(.+)$/.exec(line)
  if (ordered) return '\n' + ordered[1] + (Number(ordered[2]) + 1) + ordered[3] + ' '
  return null
}

export function renderAttachmentStrip(files, fallbackButton) {
  if (!files?.length) return ''
  return files.map(f => {
    if (String(f.mime || '').startsWith('image/')) {
      return '<div class="composerPicture"><button type="button" class="composerThumb" data-img-file="' + esc(f.id) +
        '" data-img-name="' + esc(f.name) + '" data-tip="Agrandir ' + esc(f.name) + '" aria-label="Agrandir ' + esc(f.name) + '">' +
        '<span class="thumbFallback">' + IMG_SVG + '</span></button>' +
        '<button type="button" class="thumbDetach" data-act="detach" data-id="' + esc(f.id) +
        '" aria-label="Retirer ' + esc(f.name) + '" title="Retirer">×</button></div>'
    }
    return fallbackButton(f)
  }).join('')
}

export function attachRichComposer({ field, composerEl, tokenHost, projectId, api, onFiles, onTextMutated, onOpenImage, onError, onSecret }) {
  let composing = false
  let menuEl = null
  let activeTrigger = null
  let activeItems = []
  let activeIndex = 0
  let cachedFiles = null

  function closeMenu() {
    activeTrigger = null
    activeItems = []
    activeIndex = 0
    if (menuEl) { menuEl.hidden = true; menuEl.innerHTML = '' }
  }

  function renderTokens() {
    if (!tokenHost) return
    const { skills, files } = extractComposerTokens(field.value, field.selectionStart)
    const hidden=field.value.includes(marker)
    if (!hidden && !skills.length && !files.length) { tokenHost.innerHTML = ''; return }
    tokenHost.innerHTML = (hidden?'<span class="protectedToken" data-tip="Seule cette mention figurera dans le message. Le coffre remet la valeur séparément.">Secret masqué<button type="button" class="tokenDrop" data-drop-token="'+marker+'" aria-label="Retirer la mention">×</button></span>':'')+
      skills.map(s => '<span class="gk-chip-skill">' + CUBE_SVG + esc(s) +
        '<button type="button" class="tokenDrop" data-drop-token="$' + esc(s) + '" aria-label="Retirer $' + esc(s) + '">×</button></span>').join('') +
      files.map(f => '<span class="gk-chip-file">' + FILE_SVG + esc(f) +
        '<button type="button" class="tokenDrop" data-drop-token="@' + esc(f) + '" aria-label="Retirer @' + esc(f) + '">×</button></span>').join('')
  }

  async function loadProjectFiles() {
    if (cachedFiles) return cachedFiles
    try {
      const res = await api.folder({ id: projectId, path: '' })
      const list = Array.isArray(res) ? res : res?.entries || res?.items || []
      cachedFiles = list.map(entry => {
        const id = typeof entry === 'string' ? entry : entry.path || entry.name
        return { id, desc: entry?.type === 'dir' ? 'Dossier' : 'Fichier du projet' }
      }).filter(x => x.id)
    } catch {
      cachedFiles = []
    }
    return cachedFiles
  }

  function renderMenu() {
    if (!activeItems.length && activeTrigger?.kind !== 'skill') { closeMenu(); return }
    if (!menuEl) {
      menuEl = document.createElement('div')
      menuEl.className = 'composerSuggest'
      menuEl.setAttribute('role', 'listbox')
      composerEl.prepend(menuEl)
      menuEl.addEventListener('mousedown', e => {
        const item = e.target.closest('[data-suggest-idx]')
        if (!item) return
        e.preventDefault()
        pick(Number(item.dataset.suggestIdx))
      })
    }
    menuEl.hidden = false
    if (!activeItems.length) {
      menuEl.innerHTML = '<div role="option" aria-disabled="true" class="suggestRow">Aucune compétence proposée. Essayez un autre nom.</div>'
      return
    }
    menuEl.innerHTML = activeItems.map((it, idx) =>
      '<button type="button" role="option" class="suggestRow' + (idx === activeIndex ? ' on' : '') +
      '" data-suggest-idx="' + idx + '" aria-selected="' + (idx === activeIndex) + '">' +
      '<span class="suggestId">' + (activeTrigger.kind === 'skill' ? CUBE_SVG : FILE_SVG) + esc(activeTrigger.symbol + it.id) + '</span>' +
      (it.desc ? '<span class="suggestDesc">' + esc(it.desc) + '</span>' : '') + '</button>'
    ).join('')
  }

  function pick(idx) {
    const item = activeItems[idx]
    if (!item || !activeTrigger) return
    const next = applySuggestion(field.value, activeTrigger, item.id)
    field.value = next.text
    field.setSelectionRange(next.cursor, next.cursor)
    closeMenu()
    renderTokens()
    onTextMutated()
  }

  async function refreshMenu() {
    if (composing || field.readOnly) { closeMenu(); return }
    const trigger = detectTrigger(field.value, field.selectionStart)
    if (!trigger) { closeMenu(); return }
    activeTrigger = trigger
    const items = trigger.kind === 'skill'
      ? suggestSkills(trigger.query)
      : filterSuggestions(await loadProjectFiles(), trigger.query)
    if (activeTrigger !== trigger) return
    activeItems = items
    activeIndex = 0
    renderMenu()
  }

  async function uploadBlobs(blobs) {
    if (!blobs.length || field.readOnly) return
    checkFileCount(blobs)
    const list = []
    for (const blob of blobs) {
      const ext = blob.type === 'image/jpeg' ? '.jpg' : blob.type === 'image/webp' ? '.webp' : blob.type === 'image/gif' ? '.gif' : '.png'
      const name = blob.name && blob.name !== 'image.png' ? blob.name : 'capture-' + Date.now() + ext
      checkPieceSize(name,blob.size,blob.type)
      list.push({blob,name})
    }
    await onFiles(list)
  }

  field.addEventListener('compositionstart', () => { composing = true; closeMenu() })
  field.addEventListener('compositionend', () => { composing = false; renderTokens(); refreshMenu() })
  field.addEventListener('input', () => { renderTokens(); if (!composing) refreshMenu() })
  field.addEventListener('click', () => { if (!composing) refreshMenu() })
  field.addEventListener('blur', () => { setTimeout(closeMenu, 120) })

  function isolate(e,data) {
    if(!data||e.defaultPrevented)return false
    const a=field.selectionStart,b=field.selectionEnd
    const chunk=scanSecrets(data)
    const inserted=field.value.slice(0,a)+data+field.value.slice(b)
    try{checkDraft(inserted.replace(/\r\n?/g,'\n'))}
    catch(error){e.preventDefault();onError(error);return true}
    const scanned=scanSecrets(inserted)
    if(chunk.text===data&&scanned.text===inserted)return false
    e.preventDefault()
    const match=scanned.text!==inserted?scanned:chunk
    if(match.many){
      onError(Error('Trop de valeurs confidentielles. Isolez celle à utiliser avec /secret.'))
      return true
    }
    const cut=match===chunk?field.value.slice(0,a)+match.text+field.value.slice(b):match.text
    field.value=cut
    const cursor=Math.max(0,cut.length-(inserted.length-a-data.length))
    field.setSelectionRange(cursor,cursor)
    renderTokens()
    onTextMutated()
    closeMenu()
    onSecret?.(match.values)
    return true
  }
  field.addEventListener('paste', e => {
    if (field.readOnly) return
    if(isolate(e,e.clipboardData?.getData('text/plain')))return
    const items = [...(e.clipboardData?.items || [])]
    const imageBlobs = items.filter(it => it.kind === 'file' && it.type.startsWith('image/')).map(it => it.getAsFile()).filter(Boolean)
    if (imageBlobs.length) {
      e.preventDefault()
      uploadBlobs(imageBlobs).catch(onError)
      return
    }
    const text = e.clipboardData?.getData('text/plain') || ''
    if (text.includes('t3-context://')) {
      e.preventDefault()
      const cleaned = cleanPastedText(text)
      const start = field.selectionStart, end = field.selectionEnd
      field.setRangeText(cleaned, start, end, 'end')
      renderTokens()
      onTextMutated()
    }
  })

  composerEl.addEventListener('dragover', e => {
    if (field.readOnly) return
    if (e.dataTransfer?.types?.includes('Files')) {
      e.preventDefault()
      composerEl.classList.add('isDragOver')
    }
  })
  composerEl.addEventListener('dragleave', () => composerEl.classList.remove('isDragOver'))
  composerEl.addEventListener('drop', e => {
    composerEl.classList.remove('isDragOver')
    if (field.readOnly) return
    if(isolate(e,e.dataTransfer?.getData('text/plain')))return
    const dropped = [...(e.dataTransfer?.files || [])]
    if (dropped.length) {
      e.preventDefault()
      uploadBlobs(dropped).catch(onError)
    }
  })

  composerEl.addEventListener('click', e => {
    const drop = e.target.closest('[data-drop-token]')
    if (drop) {
      const token = drop.dataset.dropToken
      field.value = field.value.replace(token, '').replace(/[ \t]{2,}/g, ' ').trim()
      renderTokens()
      onTextMutated()
      field.focus()
      return
    }
    const thumb = e.target.closest('.composerThumb[data-img-file]')
    if (thumb) {
      onOpenImage(thumb.dataset.imgFile, thumb.dataset.imgName || 'Image')
    }
  })

  if (tokenHost) renderTokens()

  return {
    handleKeydown(e) {
      if (composing || e.isComposing) return false
      if (menuEl && !menuEl.hidden) {
        if (e.key === 'Escape') { e.preventDefault(); closeMenu(); return true }
        if (!activeItems.length) return false
        if (e.key === 'ArrowDown') { e.preventDefault(); activeIndex = (activeIndex + 1) % activeItems.length; renderMenu(); return true }
        if (e.key === 'ArrowUp') { e.preventDefault(); activeIndex = (activeIndex - 1 + activeItems.length) % activeItems.length; renderMenu(); return true }
        if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); pick(activeIndex); return true }
      }
      if (e.key === 'Enter' && e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey) {
        const cont = nextListContinuation(field.value, field.selectionStart)
        if (cont) {
          e.preventDefault()
          field.setRangeText(cont, field.selectionStart, field.selectionEnd, 'end')
          onTextMutated()
          return true
        }
      }
      return false
    },
    refreshTokens: renderTokens,
    destroy() { closeMenu(); menuEl?.remove() },
  }
}
