// Points de reprise Git isolés par tour (Vague 3, spec 372).
// Invariants stricts :
// - jamais de modification de .git/index (toujours GIT_INDEX_FILE temporaire supprimé en finally) ;
// - jamais de création de branche dans refs/heads/ (uniquement refs/bridget-checkpoints/...) ;
// - jamais de blocage sur les très gros dépôts (> 30 000 fichiers suivis) ni au-delà de 3 000 ms ;
// - restauration uniquement sur confirmation explicite, précédée d'un point de sauvegarde.
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { copyFile, stat, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { requireThat } from './validation.mjs'

export const CHECKPOINT_REF_PREFIX = 'refs/bridget-checkpoints/'
export const MAX_TRACKED_FILES = 30000
export const GIT_TIMEOUT_MS = 3000
export const DEFAULT_MAX_AGE_DAYS = 7
export const DEFAULT_MAX_KEEP_TURNS = 20
const MAX_DIFF_CHARS = 1500000
const CHECKPOINT_AUTHOR = 'Bridget Checkpoint'
const CHECKPOINT_EMAIL = 'checkpoint@bridget.local'

function sanitizeSegment(value, label) {
  const clean = String(value || '').trim().replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 72)
  requireThat(clean.length > 0 && !clean.includes('..') && !clean.endsWith('.lock'), label + ' invalide pour un point de reprise.')
  return clean
}

function normalizePhase(phase) {
  const clean = String(phase || 'before').trim().toLowerCase()
  requireThat(clean === 'before' || clean === 'after', 'Phase de point de reprise invalide.')
  return clean
}

function gitEnv(extra = {}) {
  const base = {}
  for (const key of ['PATH', 'HOME', 'USER', 'LANG', 'LC_ALL', 'TMPDIR']) {
    if (process.env[key]) base[key] = process.env[key]
  }
  return {
    ...base,
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_NO_LAZY_FETCH: '1',
    ...extra
  }
}

function execGit(root, args, { env = {}, timeout = GIT_TIMEOUT_MS } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile('/usr/bin/git', [
      '--no-pager',
      '-c', 'core.fsmonitor=false',
      '-c', 'core.hooksPath=/dev/null',
      '-c', 'color.ui=false',
      '-c', 'core.quotePath=false',
      ...args
    ], {
      cwd: root,
      env: gitEnv(env),
      timeout,
      maxBuffer: 8 * 1024 * 1024,
      encoding: 'utf8'
    }, (error, stdout, stderr) => {
      if (error) {
        const msg = String(stderr || error.message || 'Commande Git en échec.').trim()
        rejectPromise(Object.assign(Error(msg), { code: error.code, killed: error.killed }))
        return
      }
      resolvePromise(stdout)
    })
  })
}

async function resolveGitMeta(root, { maxTrackedFiles = MAX_TRACKED_FILES, timeout = GIT_TIMEOUT_MS } = {}) {
  if (!root || typeof root !== 'string') return { eligible: false, reason: 'invalid-root', trackedFiles: 0 }
  const info = await stat(root).catch(() => null)
  if (!info?.isDirectory()) return { eligible: false, reason: 'missing-root', trackedFiles: 0 }
  let gitDir = ''
  try {
    gitDir = (await execGit(root, ['rev-parse', '--git-dir'], { timeout })).trim()
  } catch {
    return { eligible: false, reason: 'not-git', trackedFiles: 0 }
  }
  const absGitDir = resolve(root, gitDir)
  let head = ''
  try {
    head = (await execGit(root, ['rev-parse', '--verify', 'HEAD'], { timeout })).trim()
  } catch {
    return { eligible: false, reason: 'no-head', trackedFiles: 0, gitDir: absGitDir }
  }
  let trackedFiles = 0
  try {
    const raw = await execGit(root, ['ls-files', '-z'], { timeout })
    if (raw) {
      let count = 0
      for (let i = 0; i < raw.length; i++) if (raw.charCodeAt(i) === 0) count++
      trackedFiles = count
    }
  } catch {
    return { eligible: false, reason: 'ls-files-failed', trackedFiles: 0, gitDir: absGitDir, head }
  }
  if (trackedFiles > maxTrackedFiles) {
    return { eligible: false, reason: 'too-large', trackedFiles, maxTrackedFiles, gitDir: absGitDir, head }
  }
  return { eligible: true, trackedFiles, gitDir: absGitDir, head }
}

export function checkpointRefName(thread, turn, phase = 'before') {
  const safeThread = sanitizeSegment(thread, 'Fil')
  const safeTurn = sanitizeSegment(turn, 'Tour')
  const safePhase = normalizePhase(phase)
  return `${CHECKPOINT_REF_PREFIX}${safeThread}/${safeTurn}-${safePhase}`
}

export async function captureCheckpoint({
  root,
  thread,
  turn,
  phase = 'before',
  message = '',
  maxTrackedFiles = MAX_TRACKED_FILES,
  timeout = GIT_TIMEOUT_MS
} = {}) {
  const safeThread = sanitizeSegment(thread, 'Fil')
  const safeTurn = sanitizeSegment(turn, 'Tour')
  const safePhase = normalizePhase(phase)
  const meta = await resolveGitMeta(root, { maxTrackedFiles, timeout })
  if (!meta.eligible) {
    return { ok: false, skipped: true, reason: meta.reason, trackedFiles: meta.trackedFiles }
  }
  const ref = `${CHECKPOINT_REF_PREFIX}${safeThread}/${safeTurn}-${safePhase}`
  const tmpIdx = join(tmpdir(), `bridget-cp-idx-${process.pid}-${randomUUID()}`)
  const env = {
    GIT_INDEX_FILE: tmpIdx,
    GIT_AUTHOR_NAME: CHECKPOINT_AUTHOR,
    GIT_AUTHOR_EMAIL: CHECKPOINT_EMAIL,
    GIT_COMMITTER_NAME: CHECKPOINT_AUTHOR,
    GIT_COMMITTER_EMAIL: CHECKPOINT_EMAIL
  }
  try {
    const srcIndex = join(meta.gitDir, 'index')
    const hasIndex = Boolean(await stat(srcIndex).then(s => s.isFile()).catch(() => false))
    if (hasIndex) {
      await copyFile(srcIndex, tmpIdx)
    } else {
      await execGit(root, ['read-tree', 'HEAD'], { env, timeout })
    }
    await execGit(root, ['add', '-u'], { env, timeout })
    const tree = (await execGit(root, ['write-tree'], { env, timeout })).trim()
    requireThat(/^[a-f0-9]{40,64}$/.test(tree), 'Arbre Git de reprise invalide.')
    const summary = String(message || `Point de reprise ${safePhase} (${safeTurn})`).replace(/[\r\n]+/g, ' ').slice(0, 160)
    const commit = (await execGit(root, ['commit-tree', tree, '-p', meta.head, '-m', summary], { env, timeout })).trim()
    requireThat(/^[a-f0-9]{40,64}$/.test(commit), 'Commit de reprise invalide.')
    await execGit(root, ['update-ref', ref, commit], { timeout })
    return {
      ok: true,
      skipped: false,
      ref,
      thread: safeThread,
      turn: safeTurn,
      phase: safePhase,
      commit,
      tree,
      head: meta.head,
      trackedFiles: meta.trackedFiles,
      createdAt: Date.now()
    }
  } finally {
    await unlink(tmpIdx).catch(() => {})
    await unlink(tmpIdx + '.lock').catch(() => {})
  }
}

export async function listCheckpoints({ root, thread = '', timeout = GIT_TIMEOUT_MS } = {}) {
  const info = await stat(root).catch(() => null)
  if (!info?.isDirectory()) return { ok: true, eligible: false, reason: 'missing-root', items: [] }
  let prefix = CHECKPOINT_REF_PREFIX
  let safeThread = ''
  if (thread) {
    safeThread = sanitizeSegment(thread, 'Fil')
    prefix = `${CHECKPOINT_REF_PREFIX}${safeThread}/`
  }
  let raw = ''
  try {
    raw = await execGit(root, [
      'for-each-ref',
      '--sort=-committerdate',
      '--format=%(refname)\t%(objectname)\t%(tree)\t%(committerdate:unix)\t%(subject)',
      prefix
    ], { timeout })
  } catch {
    return { ok: true, eligible: false, reason: 'not-git', items: [] }
  }
  const byTurn = new Map()
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    const [ref, commit, tree, unixRaw, subject = ''] = line.split('\t')
    const rel = ref.slice(CHECKPOINT_REF_PREFIX.length)
    const slash = rel.indexOf('/')
    if (slash < 1) continue
    const th = rel.slice(0, slash)
    const tail = rel.slice(slash + 1)
    const match = tail.match(/^(.+)-(before|after)$/)
    if (!match) continue
    const [, turn, phase] = match
    const key = `${th}/${turn}`
    let entry = byTurn.get(key)
    if (!entry) {
      entry = { thread: th, turn, before: null, after: null, updatedAt: 0, hasChanges: false }
      byTurn.set(key, entry)
    }
    const ts = Number(unixRaw || 0) * 1000
    entry[phase] = { ref, commit, tree, time: ts, subject }
    if (ts > entry.updatedAt) entry.updatedAt = ts
  }
  const items = [...byTurn.values()].map(entry => {
    entry.hasChanges = Boolean(entry.before && entry.after && entry.before.tree !== entry.after.tree)
    return entry
  }).sort((a, b) => b.updatedAt - a.updatedAt)
  return { ok: true, eligible: true, thread: safeThread || null, items }
}

export async function diffCheckpoint({ root, thread, turn, timeout = GIT_TIMEOUT_MS } = {}) {
  const beforeRef = checkpointRefName(thread, turn, 'before')
  const afterRef = checkpointRefName(thread, turn, 'after')
  let beforeCommit = ''
  try {
    beforeCommit = (await execGit(root, ['rev-parse', '--verify', beforeRef], { timeout })).trim()
  } catch {
    throw Error('Point de reprise initial introuvable pour ce tour.')
  }
  let afterCommit = null
  try {
    afterCommit = (await execGit(root, ['rev-parse', '--verify', afterRef], { timeout })).trim()
  } catch {
    afterCommit = null
  }
  const diffArgs = ['diff', '--no-ext-diff', '--no-textconv', '--no-color']
  const rangeArgs = afterCommit ? [beforeCommit, afterCommit] : [beforeCommit]
  const statText = (await execGit(root, [...diffArgs, '--stat', ...rangeArgs], { timeout })).trim()
  let patch = await execGit(root, [...diffArgs, ...rangeArgs], { timeout })
  let truncated = false
  if (patch.length > MAX_DIFF_CHARS) {
    patch = patch.slice(0, MAX_DIFF_CHARS) + '\n\n[Diff tronqué au-delà de 1,5 Mio]'
    truncated = true
  }
  return {
    ok: true,
    thread: sanitizeSegment(thread, 'Fil'),
    turn: sanitizeSegment(turn, 'Tour'),
    before: beforeCommit,
    after: afterCommit,
    stat: statText,
    text: patch,
    truncated
  }
}

export async function restoreCheckpoint({
  root,
  thread,
  turn,
  phase = 'before',
  confirmed = false,
  timeout = GIT_TIMEOUT_MS
} = {}) {
  requireThat(confirmed === true, 'Confirmation explicite requise avant de restaurer un point de reprise Git.')
  const ref = checkpointRefName(thread, turn, phase)
  let commit = ''
  try {
    commit = (await execGit(root, ['rev-parse', '--verify', ref], { timeout })).trim()
  } catch {
    throw Error('Point de reprise introuvable sur ce poste.')
  }
  const backupTurn = `restore-backup-${Date.now()}`
  const backup = await captureCheckpoint({
    root,
    thread,
    turn: backupTurn,
    phase: 'before',
    message: `Sauvegarde automatique avant restauration de ${turn}`,
    timeout
  })
  await execGit(root, ['restore', `--source=${commit}`, '--worktree', '--', '.'], { timeout })
  return {
    ok: true,
    restoredRef: ref,
    restoredCommit: commit,
    backupRef: backup?.ok ? backup.ref : null
  }
}

export async function pruneCheckpoints({
  root,
  maxAgeDays = DEFAULT_MAX_AGE_DAYS,
  maxKeep = DEFAULT_MAX_KEEP_TURNS,
  now = Date.now(),
  timeout = GIT_TIMEOUT_MS
} = {}) {
  const listed = await listCheckpoints({ root, timeout })
  if (!listed.eligible) return { pruned: 0, kept: 0, skipped: true, reason: listed.reason }
  const cutoff = maxAgeDays > 0 ? now - maxAgeDays * 86400 * 1000 : 0
  const byThread = new Map()
  for (const item of listed.items) {
    let arr = byThread.get(item.thread)
    if (!arr) { arr = []; byThread.set(item.thread, arr) }
    arr.push(item)
  }
  let pruned = 0, kept = 0
  for (const entries of byThread.values()) {
    entries.sort((a, b) => b.updatedAt - a.updatedAt)
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]
      const tooOld = cutoff > 0 && entry.updatedAt > 0 && entry.updatedAt < cutoff
      const beyondLimit = maxKeep > 0 && i >= maxKeep
      if (tooOld || beyondLimit) {
        for (const side of [entry.before, entry.after]) {
          if (!side?.ref) continue
          await execGit(root, ['update-ref', '-d', side.ref], { timeout }).catch(() => {})
          pruned++
        }
      } else {
        if (entry.before) kept++
        if (entry.after) kept++
      }
    }
  }
  return { pruned, kept, skipped: false }
}
