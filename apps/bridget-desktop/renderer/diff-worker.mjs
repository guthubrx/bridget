// Web Worker autonome pour le calcul des diffs unifiés et la coloration syntaxique
// hors du fil principal UI (Vague 3, spec 372).
// Zéro dépendance DOM ni import externe : fonctionne tel quel en Electron et sur le portail web.

const ESC_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ESC_MAP[c])

const KW_JS = new Set(['async','await','break','case','catch','class','const','continue','default','delete','do','else','export','extends','false','finally','for','from','function','if','import','in','instanceof','let','new','null','of','return','static','super','switch','this','throw','true','try','typeof','undefined','var','void','while','yield','type','interface','implements','readonly'])
const KW_RUST = new Set(['as','async','await','break','const','continue','crate','else','enum','extern','false','fn','for','if','impl','in','let','loop','match','mod','move','mut','pub','ref','return','self','Self','static','struct','super','trait','true','type','unsafe','use','where','while'])
const KW_PY = new Set(['and','as','assert','async','await','break','class','continue','def','del','elif','else','except','False','finally','for','from','global','if','import','in','is','lambda','None','nonlocal','not','or','pass','raise','return','True','try','while','with','yield'])
const KW_SH = new Set(['if','then','else','elif','fi','for','do','done','while','case','esac','in','function','export','local','return','exit','set','unset','echo','cd','git','npm','cargo','python3','node'])
const KW_SQL = new Set(['SELECT','FROM','WHERE','JOIN','LEFT','RIGHT','INNER','OUTER','ON','GROUP','BY','ORDER','DESC','ASC','LIMIT','INSERT','INTO','VALUES','UPDATE','SET','DELETE','CREATE','TABLE','INDEX','IF','NOT','EXISTS','PRIMARY','KEY','REFERENCES','UNIQUE','DEFAULT','NULL','AND','OR','AS','PRAGMA','BEGIN','COMMIT','ROLLBACK'])

function langSpec(lang) {
  const l = String(lang || '').toLowerCase()
  if (['js','mjs','cjs','javascript','ts','tsx','jsx','typescript'].includes(l)) return { kw: KW_JS, com: 'c', ci: false }
  if (['rs','rust'].includes(l)) return { kw: KW_RUST, com: 'c', ci: false }
  if (['py','python'].includes(l)) return { kw: KW_PY, com: 'hash', ci: false }
  if (['sh','bash','zsh','shell'].includes(l)) return { kw: KW_SH, com: 'hash', ci: false }
  if (l === 'sql') return { kw: KW_SQL, com: 'sql', ci: true }
  if (l === 'json') return { kw: new Set(['true','false','null']), com: 'none', ci: false }
  if (l === 'css') return { kw: new Set(['important','from','to','media','supports','keyframes']), com: 'c', ci: false }
  return null
}

export function highlightLine(code, lang) {
  const l = String(lang || '').toLowerCase()
  if (l === 'diff') {
    if (code.startsWith('+') && !code.startsWith('+++')) return '<span class="gk-syn-str">' + esc(code) + '</span>'
    if (code.startsWith('-') && !code.startsWith('---')) return '<span class="gk-syn-num">' + esc(code) + '</span>'
    if (code.startsWith('@@')) return '<span class="gk-syn-fn">' + esc(code) + '</span>'
    return esc(code)
  }
  const spec = langSpec(l)
  if (!spec || code.length > 4000) return esc(code)
  const parts = []
  if (spec.com === 'c') parts.push('(\\/\\/[^\\n]*|\\/\\*[\\s\\S]*?\\*\\/)')
  else if (spec.com === 'hash') parts.push('(#[^\\n]*)')
  else if (spec.com === 'sql') parts.push('(--[^\\n]*)')
  else parts.push('(\\b\\B)')
  parts.push('("(?:\\\\.|[^"\\\\\\n])*"|\'(?:\\\\.|[^\'\\\\\\n])*\'|`(?:\\\\.|[^`\\\\])*`)')
  parts.push('\\b(0x[0-9a-fA-F]+|\\d+(?:\\.\\d+)?)\\b')
  parts.push('\\b([A-Za-z_][A-Za-z0-9_]*)\\b')
  const rx = new RegExp(parts.join('|'), 'g')
  let out = '', pos = 0
  for (const m of code.matchAll(rx)) {
    out += esc(code.slice(pos, m.index))
    const raw = m[0]
    if (m[1]) out += '<span class="gk-syn-com">' + esc(raw) + '</span>'
    else if (m[2]) out += '<span class="gk-syn-str">' + esc(raw) + '</span>'
    else if (m[3]) out += '<span class="gk-syn-num">' + esc(raw) + '</span>'
    else if (m[4]) {
      const check = spec.ci ? raw.toUpperCase() : raw
      if (spec.kw.has(check)) out += '<span class="gk-syn-kw">' + esc(raw) + '</span>'
      else if (code[m.index + raw.length] === '(') out += '<span class="gk-syn-fn">' + esc(raw) + '</span>'
      else if (/^[A-Z][A-Za-z0-9_]*$/.test(raw)) out += '<span class="gk-syn-type">' + esc(raw) + '</span>'
      else out += esc(raw)
    } else out += esc(raw)
    pos = m.index + raw.length
  }
  return out + esc(code.slice(pos))
}

export function renderHighlightedRows(lines, start = 0, lang = '') {
  const parts = []
  for (let i = 0; i < lines.length; i++) {
    const num = start + i + 1
    parts.push('<div class="codeRow" data-num="' + num + '"><button type="button" aria-label="Sélectionner la ligne ' + num +
      '" data-tip="Sélectionner cette ligne. Maj + clic pour étendre la sélection.">' + num + '</button><code>' +
      highlightLine(lines[i], lang) + '</code></div>')
  }
  return parts.join('')
}

// Calcul de diff unifié borné (préfixe/suffixe commun + LCS Myers borné) hors fil principal.
const MAX_LCS_CELLS = 2500000

export function computeUnifiedDiff(oldText, newText, {
  oldLabel = 'Fichier du poste',
  newLabel = 'Ma version',
  context = 3
} = {}) {
  const a = String(oldText ?? '').split('\n')
  const b = String(newText ?? '').split('\n')
  if (a.length === b.length && a.every((v, i) => v === b[i])) {
    return { patch: '', html: '', added: 0, removed: 0, truncated: false, identical: true }
  }
  let prefix = 0
  const minLen = Math.min(a.length, b.length)
  while (prefix < minLen && a[prefix] === b[prefix]) prefix++
  let suffix = 0
  while (suffix < minLen - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++

  const midA = a.slice(prefix, a.length - suffix)
  const midB = b.slice(prefix, b.length - suffix)
  const ops = []
  for (let i = 0; i < prefix; i++) ops.push({ t: ' ', line: a[i], ai: i + 1, bi: i + 1 })

  let truncated = false
  if (midA.length * midB.length <= MAX_LCS_CELLS) {
    const n = midA.length, m = midB.length
    const dp = new Int32Array((n + 1) * (m + 1))
    const stride = m + 1
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        dp[i * stride + j] = midA[i] === midB[j]
          ? dp[(i + 1) * stride + (j + 1)] + 1
          : Math.max(dp[(i + 1) * stride + j], dp[i * stride + (j + 1)])
      }
    }
    let i = 0, j = 0
    while (i < n && j < m) {
      if (midA[i] === midB[j]) {
        ops.push({ t: ' ', line: midA[i], ai: prefix + i + 1, bi: prefix + j + 1 })
        i++; j++
      } else if (dp[(i + 1) * stride + j] >= dp[i * stride + (j + 1)]) {
        ops.push({ t: '-', line: midA[i], ai: prefix + i + 1, bi: prefix + j + 1 })
        i++
      } else {
        ops.push({ t: '+', line: midB[j], ai: prefix + i + 1, bi: prefix + j + 1 })
        j++
      }
    }
    while (i < n) { ops.push({ t: '-', line: midA[i], ai: prefix + i + 1, bi: prefix + j + 1 }); i++ }
    while (j < m) { ops.push({ t: '+', line: midB[j], ai: prefix + i + 1, bi: prefix + j + 1 }); j++ }
  } else {
    // Repli linéaire rapide pour les très gros blocs remaniés (> 2,5 millions de cellules).
    truncated = true
    for (let i = 0; i < midA.length; i++) ops.push({ t: '-', line: midA[i], ai: prefix + i + 1, bi: prefix + 1 })
    for (let j = 0; j < midB.length; j++) ops.push({ t: '+', line: midB[j], ai: prefix + midA.length + 1, bi: prefix + j + 1 })
  }

  for (let i = 0; i < suffix; i++) {
    const ai = a.length - suffix + i
    const bi = b.length - suffix + i
    ops.push({ t: ' ', line: a[ai], ai: ai + 1, bi: bi + 1 })
  }

  let added = 0, removed = 0
  const changedIndexes = []
  for (let i = 0; i < ops.length; i++) {
    if (ops[i].t === '+') { added++; changedIndexes.push(i) }
    else if (ops[i].t === '-') { removed++; changedIndexes.push(i) }
  }
  if (!changedIndexes.length) {
    return { patch: '', html: '', added: 0, removed: 0, truncated, identical: true }
  }

  const hunks = []
  let hStart = Math.max(0, changedIndexes[0] - context)
  let hEnd = Math.min(ops.length - 1, changedIndexes[0] + context)
  for (let k = 1; k < changedIndexes.length; k++) {
    const nextStart = Math.max(0, changedIndexes[k] - context)
    const nextEnd = Math.min(ops.length - 1, changedIndexes[k] + context)
    if (nextStart <= hEnd + 1) {
      hEnd = Math.max(hEnd, nextEnd)
    } else {
      hunks.push([hStart, hEnd])
      hStart = nextStart
      hEnd = nextEnd
    }
  }
  hunks.push([hStart, hEnd])

  const patchLines = ['--- ' + oldLabel, '+++ ' + newLabel]
  for (const [s, e] of hunks) {
    const slice = ops.slice(s, e + 1)
    const oldStart = slice[0].ai
    const newStart = slice[0].bi
    let oldCount = 0, newCount = 0
    for (const op of slice) {
      if (op.t === ' ' || op.t === '-') oldCount++
      if (op.t === ' ' || op.t === '+') newCount++
    }
    patchLines.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`)
    for (const op of slice) patchLines.push(op.t + op.line)
  }
  const patch = patchLines.join('\n')
  const html = patchLines.map(l => highlightLine(l, 'diff')).join('\n')
  return { patch, html, added, removed, truncated, identical: false }
}

if (typeof self !== 'undefined' && typeof self.postMessage === 'function' && typeof window === 'undefined') {
  self.onmessage = event => {
    const msg = event?.data || {}
    const { id, type } = msg
    try {
      if (type === 'highlightLines') {
        const html = renderHighlightedRows(Array.isArray(msg.lines) ? msg.lines : [], Number(msg.start || 0), msg.lang || '')
        self.postMessage({ id, ok: true, html })
        return
      }
      if (type === 'unifiedDiff') {
        const result = computeUnifiedDiff(msg.oldText, msg.newText, {
          oldLabel: msg.oldLabel,
          newLabel: msg.newLabel,
          context: Number.isInteger(msg.context) ? msg.context : 3
        })
        self.postMessage({ id, ok: true, ...result })
        return
      }
      self.postMessage({ id, ok: false, error: 'Opération worker inconnue.' })
    } catch (error) {
      self.postMessage({ id, ok: false, error: error?.message || 'Erreur de calcul diff.' })
    }
  }
}
