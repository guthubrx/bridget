import { esc } from './escape.mjs'
import { isFile } from './code-text.mjs'

const CUBE_SVG = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"></path><polyline points="3.27 6.96 12 12.01 20.73 6.96"></polyline><line x1="12" y1="22.08" x2="12" y2="12"></line></svg>'
const CODE_SVG = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><polyline points="16 18 22 12 16 6"></polyline><polyline points="8 6 2 12 8 18"></polyline></svg>'
const FILE_SVG = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path><polyline points="14 2 14 8 20 8"></polyline></svg>'

const KW_JS = new Set(['async','await','break','case','catch','class','const','continue','default','delete','do','else','export','extends','false','finally','for','from','function','if','import','in','instanceof','let','new','null','of','return','static','super','switch','this','throw','true','try','typeof','undefined','var','void','while','yield','type','interface','implements','readonly'])
const KW_RUST = new Set(['as','async','await','break','const','continue','crate','else','enum','extern','false','fn','for','if','impl','in','let','loop','match','mod','move','mut','pub','ref','return','self','Self','static','struct','super','trait','true','type','unsafe','use','where','while'])
const KW_PY = new Set(['and','as','assert','async','await','break','class','continue','def','del','elif','else','except','False','finally','for','from','global','if','import','in','is','lambda','None','nonlocal','not','or','pass','raise','return','True','try','while','with','yield'])
const KW_SH = new Set(['if','then','else','elif','fi','for','do','done','while','case','esac','in','function','export','local','return','exit','set','unset','echo','cd','git','npm','cargo','python3','node'])
const KW_SQL = new Set(['SELECT','FROM','WHERE','JOIN','LEFT','RIGHT','INNER','OUTER','ON','GROUP','BY','ORDER','DESC','ASC','LIMIT','INSERT','INTO','VALUES','UPDATE','SET','DELETE','CREATE','TABLE','INDEX','IF','NOT','EXISTS','PRIMARY','KEY','REFERENCES','UNIQUE','DEFAULT','NULL','AND','OR','AS','PRAGMA','BEGIN','COMMIT','ROLLBACK'])

function langKeywords(lang) {
  const l = (lang || '').toLowerCase()
  if (['js','mjs','cjs','javascript','ts','tsx','jsx','typescript'].includes(l)) return { kw: KW_JS, com: 'c', caseInsensitive: false }
  if (['rs','rust'].includes(l)) return { kw: KW_RUST, com: 'c', caseInsensitive: false }
  if (['py','python'].includes(l)) return { kw: KW_PY, com: 'hash', caseInsensitive: false }
  if (['sh','bash','zsh','shell'].includes(l)) return { kw: KW_SH, com: 'hash', caseInsensitive: false }
  if (l === 'sql') return { kw: KW_SQL, com: 'sql', caseInsensitive: true }
  if (l === 'json') return { kw: new Set(['true','false','null']), com: 'none', caseInsensitive: false }
  if (l === 'css') return { kw: new Set(['important','from','to','media','supports','keyframes']), com: 'c', caseInsensitive: false }
  return null
}

export function highlightCode(code, lang) {
  const l = (lang || '').toLowerCase()
  if (l === 'diff') {
    return code.split('\n').map(line => {
      if (line.startsWith('+') && !line.startsWith('+++')) return '<span class="gk-syn-str">' + esc(line) + '</span>'
      if (line.startsWith('-') && !line.startsWith('---')) return '<span class="gk-syn-num">' + esc(line) + '</span>'
      if (line.startsWith('@@')) return '<span class="gk-syn-fn">' + esc(line) + '</span>'
      return esc(line)
    }).join('\n')
  }
  const spec = langKeywords(l)
  if (!spec || code.length > 40000) return esc(code)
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
      const check = spec.caseInsensitive ? raw.toUpperCase() : raw
      if (spec.kw.has(check)) out += '<span class="gk-syn-kw">' + esc(raw) + '</span>'
      else if (code[m.index + raw.length] === '(') out += '<span class="gk-syn-fn">' + esc(raw) + '</span>'
      else if (/^[A-Z][A-Za-z0-9_]*$/.test(raw)) out += '<span class="gk-syn-type">' + esc(raw) + '</span>'
      else out += esc(raw)
    } else out += esc(raw)
    pos = m.index + raw.length
  }
  return out + esc(code.slice(pos))
}

function renderCodeBlock(rawLang, rawCode, complete) {
  const headerText = (rawLang || '').trim()
  const lang = headerText.split(/\s+/)[0] || ''
  const title = headerText || 'texte'
  const cleanCode = rawCode.replace(/\n$/, '')
  return '<div class="gk-codeblock" data-wrap="false"><div class="gk-codeblock-head">' +
    '<span class="gk-codeblock-lang">' + CODE_SVG + '<span>' + esc(title) + '</span></span>' +
    '<span class="gk-codeblock-actions">' +
    (complete&&/^(mermaid|html)$/i.test(lang)?'<button type="button" class="gk-codeblock-btn" draggable="true" data-act="showRender" data-render="'+lang.toLowerCase()+
      '" data-tip="Ouvrir à côté ou glisser dans une zone.">'+(lang.toLowerCase()==='html'?'Aperçu':'Diagramme')+'</button>':'')+
    '<button type="button" class="gk-codeblock-btn" data-code-wrap="true">Retour ligne</button>' +
    '<button type="button" class="gk-codeblock-btn" data-code-copy="true">Copier</button>' +
    '</span></div><pre><code>' + highlightCode(cleanCode, lang) + '</code></pre></div>'
}

export function stripT3ContextMarkers(text, { hasFiles = false } = {}) {
  return String(text ?? '')
    .replace(/!\[([^\]\n]{1,180})\]\(t3-context:\/\/v1\/image\/[^)\s]+\)/g, (_, label) =>
      hasFiles ? '' : '[image:' + label + ']')
    .replace(/\[([^\]\n]{1,180})\]\(t3-context:\/\/v1\/file\/[^)\s]+\)/g, (_, label) =>
      hasFiles ? '' : '[fichier:' + label + ']')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .trim()
}

function pathLink(label,path) {
  if(/\.(?:zip|tar|gz|7z|dmg|app|mp[34]|mov|docx?|xlsx?)$/i.test(path))
    return '<span class="gk-chip-file" data-tip="'+esc(path)+'">'+FILE_SVG+esc(label)+' · fichier local</span>'
  const caption=label===path&&path.includes('/')?'<span class="sourceCaption"><bdi dir="ltr">'+esc(label)+'</bdi></span>':esc(label)
  return '<button type="button" class="gk-chip-file sourcePath" draggable="true" data-act="sourcePath" data-id="'+esc(path)+
    '">'+FILE_SVG+caption+'</button>'
}

function applicationLink(url,label=url){
  const found=/^http:\/\/(?:localhost|127\.0\.0\.1):(\d{1,5})(\/[^\s#?]*)?$/i.exec(url)
  if(!found||Number(found[1])>65535)return ''
  return '<button type="button" class="urlLink" data-act="showBrowser" data-url="'+esc(url)+'" draggable="true" data-id="'+esc(found[1]+(found[2]||'/'))+
    '" data-tip="Retrouver cette application sur les postes associés. Choisir le poste avant d’ouvrir.">'+esc(label)+'</button>'
}

export function renderInline(text, { hasFiles = false } = {}) {
  const input = String(text ?? '')
  if (input.length > 30000) return esc(input)
  const slots = []
  const stash = html => {
    const id = slots.length
    slots.push(html)
    return 'GKSLOT' + id + 'END'
  }

  // 1. Protéger d'abord le code inline (permet `code` dans **gras** ou *italique*)
  let work = input.replace(/`([^`\n]+)`/g, (_, code) => stash(applicationLink(code)||(isFile(code)&&!/\.(?:sqlite\d*|db|zip|bin|so|dll|dmg|app|mp[34]|mov)$/i.test(code)?pathLink(code,code):'<code>' + esc(code) + '</code>')))

  // 2. Nettoyer ou transformer les références internes t3-context://
  work = work.replace(/!\[([^\]\n]{1,180})\]\(t3-context:\/\/v1\/image\/[^)\s]+\)/g, (_, label) =>
    hasFiles ? '' : stash('<span class="gk-chip-file">' + FILE_SVG + esc(label) + '</span>'))
  work = work.replace(/\[([^\]\n]{1,180})\]\(t3-context:\/\/v1\/file\/[^)\s]+\)/g, (_, label) =>
    hasFiles ? '' : stash('<span class="gk-chip-file">' + FILE_SVG + esc(label) + '</span>'))

  // 3. Liens Markdown sûrs (https?:// et file://)
  work = work.replace(/\[([^\]\n]{1,250})\]\((https?:\/\/[^\s)]+)\)/g, (_, label, url) =>
    stash(applicationLink(url,label)||'<button type="button" class="urlLink" data-act="link" data-id="' + esc(url) +
      '" data-tip="Ouvrir cette adresse selon le réglage de liens. ' + esc(url) + '">' +
      renderInlineInner(label, slots) + '</button>'))
  work = work.replace(/!?\[([^\]\n]{1,250})\]\((?:<([^<>\r\n]{1,2048})>|([^)\s]{1,2048}))\)/g, (original,label,angled,plain) => {
    const path=angled||plain
    if(/^(?:file:\/\/)?\/(?!\/)/.test(path)||isFile(path))return stash(pathLink(label,path))
    return original
  })

  work=work.replace(/(^|[\s([{«])http:\/\/(?:localhost|127\.0\.0\.1):\d{1,5}(?:\/[^\s?#)\]}»<>'"]*)?(?=$|[\s)\]}»,])/gi,
    original=>{
      const url=original.trimStart().replace(/^[([{«]/,'')
      const link=applicationLink(url)
      return link?original.slice(0,original.length-url.length)+stash(link):original
    })
  work=work.replace(/(^|[\s([{«])(https:\/\/[^\s<>"\x27)\]}»]+)/gi,(_,prefix,value)=>{
    const url=value.replace(/[.,;:!?]+$/,'')
    return prefix+stash('<button type="button" class="urlLink" data-act="link" data-id="'+esc(url)+'">'+esc(url)+'</button>')+value.slice(url.length)
  })
  // 4. Mentions de compétences ($be-ambitious, $my-specify-all)
  work = work.replace(/(^|[\s([{"'«.,:;!?…])\$([a-z][a-z0-9-]{2,40})\b/g, (_, prefix, skill) =>
    prefix + stash('<span class="gk-chip-skill">' + CUBE_SVG + esc(skill) + '</span>'))

  return renderInlineInner(work, slots)
}

function renderInlineInner(text, slots) {
  let html = esc(text)
  html = html.replace(/\*\*([^*\n]+(?:\*(?!\*)[^*\n]*)*)\*\*/g, '<strong>$1</strong>')
  html = html.replace(/~~([^~\n]+)~~/g, '<del>$1</del>')
  html = html.replace(/(^|[\s([{"'«>])\*([^*\n]+)\*(?=[\s)\]}"'».,;:!?<]|$)/g, '$1<em>$2</em>')
  html = html.replace(/(^|[\s([{"'«>])_([^_\n]+)_(?=[\s)\]}"'».,;:!?<]|$)/g, '$1<em>$2</em>')
  return html.replace(/GKSLOT(\d+)END/g, (_, idx) => slots[Number(idx)] ?? '')
}

function isTableSeparator(line) {
  return /^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/.test(line)
}

function splitTableRow(line) {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '')
  return trimmed.split('|').map(cell => cell.trim())
}

function listMarker(line) {
  const m = /^(\s*)(?:([-*+])|(\d{1,6})[.)])\s+(.*)$/.exec(line)
  if (!m) return null
  const indent = m[1].replace(/\t/g, '  ').length
  if (m[2]) return { indent, ordered: false, start: 1, content: m[4] }
  return { indent, ordered: true, start: Number(m[3]), content: m[4] }
}

function renderList(lines, index, opts) {
  const first = listMarker(lines[index])
  const tag = first.ordered ? 'ol' : 'ul'
  const startAttr = first.ordered && first.start !== 1 ? ' start="' + first.start + '"' : ''
  const items = []
  let i = index
  while (i < lines.length) {
    const cur = listMarker(lines[i])
    if (!cur || cur.indent < first.indent || (cur.indent === first.indent && cur.ordered !== first.ordered)) break
    if (cur.indent > first.indent) {
      const sub = renderList(lines, i, opts)
      if (items.length) items[items.length - 1].children.push(sub.html)
      i = sub.next
      continue
    }
    const taskMatch = /^\[( |x|X)\]\s+(.*)$/.exec(cur.content)
    const item = {
      task: taskMatch ? taskMatch[1].toLowerCase() === 'x' : null,
      textLines: [taskMatch ? taskMatch[2] : cur.content],
      children: [],
    }
    i++
    while (i < lines.length) {
      const nextLine = lines[i]
      if (!nextLine.trim()) {
        const peek = lines[i + 1]
        if (peek && listMarker(peek) && listMarker(peek).indent >= first.indent) {
          i++
          break
        }
        break
      }
      const nextMark = listMarker(nextLine)
      if (nextMark) {
        if (nextMark.indent > first.indent) {
          const sub = renderList(lines, i, opts)
          item.children.push(sub.html)
          i = sub.next
          continue
        }
        break
      }
      if (/^\s{2,}\S/.test(nextLine)) {
        item.textLines.push(nextLine.trim())
        i++
      } else break
    }
    items.push(item)
  }
  const htmlItems = items.map(it => {
    const body = it.textLines.map(l => renderInline(l, opts)).join('<br>')
    const subHtml = it.children.join('')
    if (it.task !== null) {
      const box = '<input type="checkbox" disabled' + (it.task ? ' checked' : '') + ' aria-label="Tâche">'
      return '<li class="gk-task">' + box + '<span>' + body + subHtml + '</span></li>'
    }
    return '<li>' + body + subHtml + '</li>'
  }).join('')
  return { html: '<' + tag + startAttr + '>' + htmlItems + '</' + tag + '>', next: i }
}

function renderBlocks(text, opts) {
  const lines = text.replaceAll('\r\n', '\n').split('\n')
  const out = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    if (!line.trim()) { i++; continue }

    // Bloc de code délimité (fermé ou en cours de streaming)
    const fence = /^\s*(`{3,}|~{3,})([^\n]*)$/.exec(line)
    if (fence) {
      const marker = fence[1][0].repeat(fence[1].length)
      const lang = fence[2]
      const buf = []
      i++
      while (i < lines.length && !new RegExp('^\\s*' + marker + '+\\s*$').test(lines[i])) {
        buf.push(lines[i])
        i++
      }
      const complete=i<lines.length
      if (complete) i++
      out.push(renderCodeBlock(lang, buf.join('\n'),complete))
      continue
    }

    // Séparateur horizontal
    if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) {
      out.push('<hr>')
      i++
      continue
    }

    // Titres H1 à H6
    const heading = /^\s*(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line)
    if (heading) {
      const level = heading[1].length
      out.push('<h' + level + '>' + renderInline(heading[2], opts) + '</h' + level + '>')
      i++
      continue
    }

    // Citations
    if (/^\s*>\s?/.test(line)) {
      const q = []
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        q.push(lines[i].replace(/^\s*>\s?/, ''))
        i++
      }
      out.push('<blockquote>' + renderBlocks(q.join('\n'), opts) + '</blockquote>')
      continue
    }

    // Tableaux GFM
    if (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const headers = splitTableRow(line)
      i += 2
      const rows = []
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
        rows.push(splitTableRow(lines[i]))
        i++
      }
      const thead = '<thead><tr>' + headers.map(h => '<th>' + renderInline(h, opts) + '</th>').join('') + '</tr></thead>'
      const tbody = rows.length ? '<tbody>' + rows.map(r => '<tr>' +
        headers.map((_, idx) => '<td>' + renderInline(r[idx] ?? '', opts) + '</td>').join('') + '</tr>').join('') + '</tbody>' : ''
      out.push('<div class="gk-table-wrap"><table>' + thead + tbody + '</table></div>')
      continue
    }

    // Listes (ordonnées ou à puces, imbriquées)
    if (listMarker(line)) {
      const res = renderList(lines, i, opts)
      out.push(res.html)
      i = res.next
      continue
    }

    // Paragraphe
    const para = []
    while (i < lines.length) {
      const cur = lines[i]
      if (!cur.trim()) break
      if (/^\s*(`{3,}|~{3,})/.test(cur) || /^\s*(#{1,6})\s+/.test(cur) ||
        /^\s*(?:---+|\*\*\*+|___+)\s*$/.test(cur) || /^\s*>\s?/.test(cur) ||
        listMarker(cur) || (cur.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]))) break
      para.push(cur)
      i++
    }
    const content = para.map(l => renderInline(l, opts)).join('<br>').trim()
    if (content) out.push('<p>' + content + '</p>')
  }
  return out.join('')
}

const PROSE_CACHE_MAX = 600
const proseCache = new Map()
let proseHits = 0, proseMisses = 0

export function proseCacheStats() {
  return { size: proseCache.size, hits: proseHits, misses: proseMisses }
}

export function clearProseCache() {
  proseCache.clear()
  proseHits = 0
  proseMisses = 0
}

export function prose(text, opts = {}) {
  const raw = String(text ?? '')
  if (raw.length > 160000) return '<div class="verbatim">' + esc(raw) + '</div>'
  if (raw.length > 32000) {
    proseMisses++
    return renderBlocks(raw, opts)
  }
  const cacheKey = (opts?.hasFiles ? '1:' : '0:') + raw
  const hit = proseCache.get(cacheKey)
  if (hit !== undefined) {
    proseHits++
    proseCache.delete(cacheKey)
    proseCache.set(cacheKey, hit)
    return hit
  }
  proseMisses++
  const rendered = renderBlocks(raw, opts)
  if (proseCache.size >= PROSE_CACHE_MAX) proseCache.delete(proseCache.keys().next().value)
  proseCache.set(cacheKey, rendered)
  return rendered
}

export function userProse(text, files = []) {
  const hasFiles = Array.isArray(files) && files.length > 0
  const cleaned = stripT3ContextMarkers(text, { hasFiles })
  if (!cleaned) return ''
  return cleaned.replaceAll('\r\n', '\n').split('\n').map(line => renderInline(line, { hasFiles })).join('<br>')
}
