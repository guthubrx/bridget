import { esc } from './escape.mjs'

const MIN_ITEMS = 3
const MAX_TICKS = 48

function excerpt(node) {
  const mine = node.classList.contains('mine')
  const source = mine ? node : node.querySelector('.responseText') || node
  const raw = (source.textContent || '').replace(/\s+/g, ' ').trim()
  const prefix = mine ? 'Vous · ' : 'Réponse · '
  return prefix + (raw.slice(0, 76) || 'Échange')
}

export function mountMinimap(chatHost, feedHost) {
  if (!chatHost || !feedHost) return
  let rail = chatHost.querySelector('.timelineMinimap')
  let preview = chatHost.querySelector('.minimapPreview')
  feedHost._releaseMinimap?.()
  const items = [...feedHost.querySelectorAll('.transcript > .mine, .transcript > article[data-message]')]
  if (items.length < MIN_ITEMS) {
    rail?.remove()
    preview?.remove()
    return
  }
  if (!rail) {
    rail = document.createElement('nav')
    rail.className = 'timelineMinimap'
    rail.setAttribute('aria-label', 'Navigation rapide dans le fil')
    chatHost.append(rail)
  }
  if (!preview) {
    preview = document.createElement('div')
    preview.className = 'minimapPreview'
    preview.setAttribute('role', 'status')
    preview.hidden = true
    chatHost.append(preview)
  }

  // Échantillonner si le fil dépasse MAX_TICKS pour garder le rail lisible
  const step = items.length > MAX_TICKS ? items.length / MAX_TICKS : 1
  const picked = []
  for (let i = 0; i < Math.min(items.length, MAX_TICKS); i++) {
    picked.push(items[Math.min(items.length - 1, Math.floor(i * step))])
  }
  const html = picked.map((node, idx) => {
    const mine = node.classList.contains('mine')
    const label = excerpt(node)
    return '<button type="button" class="mmTick' + (mine ? ' isMine' : '') + '" data-mm-idx="' + idx +
      '" data-mm-tip="' + esc(label) + '" aria-label="' + esc(label) + '"></button>'
  }).join('')
  if (rail._content !== html) {
    rail.innerHTML = html
    rail._content = html
    preview.hidden = true
  }

  const ticks = [...rail.querySelectorAll('.mmTick')]
  let active = ticks.findIndex(node => node.classList.contains('active'))
  let raf = 0

  function syncActive() {
    raf = 0
    if (!feedHost.isConnected || !ticks.length) return
    // Les deux positions sont dans le même repère, même en mosaïque.
    const top = feedHost.getBoundingClientRect().top + feedHost.clientHeight * 0.25
    let best = 0
    let high = picked.length
    while (best + 1 < high) {
      const mid = (best + high) >> 1
      if (picked[mid].getBoundingClientRect().top <= top) best = mid
      else high = mid
    }
    if (best !== active) {
      if (active >= 0 && ticks[active]) ticks[active].classList.remove('active')
      active = best
      ticks[active]?.classList.add('active')
    }
  }

  const onScroll = () => { if (!raf) raf = requestAnimationFrame(syncActive) }
  feedHost.addEventListener('scroll', onScroll, { passive: true })
  feedHost._releaseMinimap = () => {
    feedHost.removeEventListener('scroll', onScroll)
    if (raf) cancelAnimationFrame(raf)
    delete feedHost._releaseMinimap
  }
  syncActive()

  rail.onmouseover = e => {
    const btn = e.target.closest('.mmTick')
    if (!btn) return
    preview.textContent = btn.dataset.mmTip || ''
    preview.hidden = false
    const box = btn.getBoundingClientRect()
    const hostBox = chatHost.getBoundingClientRect()
    preview.style.top = Math.max(8, Math.min(hostBox.height - 44, box.top - hostBox.top - 8)) + 'px'
  }
  rail.onmouseleave = () => { preview.hidden = true }
  rail.onclick = e => {
    const btn = e.target.closest('.mmTick')
    if (!btn) return
    const target = picked[Number(btn.dataset.mmIdx)]
    if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }
}
