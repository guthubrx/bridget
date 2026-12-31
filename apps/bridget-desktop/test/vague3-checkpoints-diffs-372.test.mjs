// Tests unitaires et E2E de la Vague 3 (spec 372) :
// - points de reprise Git isolés par tour (GIT_INDEX_FILE temporaire, zéro verrou .git/index,
//   zéro branche refs/heads, garde > 30 000 fichiers, restauration confirmée avec sauvegarde, purge rétention) ;
// - Web Worker diff-worker.mjs (calcul diff unifié + coloration syntaxique hors fil principal, CSP worker-src 'self') ;
// - annotation de plage de lignes vers le brouillon et dialogue de reprises Git dans Chromium réel.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import {
  captureCheckpoint,
  diffCheckpoint,
  listCheckpoints,
  pruneCheckpoints,
  restoreCheckpoint
} from '../main/git-checkpoints.mjs'
import { computeUnifiedDiff, renderHighlightedRows } from '../renderer/diff-worker.mjs'
import { Store } from '../main/store.mjs'
import { runRetention } from '../main/retention.mjs'
import { makeTlsCert, pairBrowser, startHttpsFront } from './portal-fixture.mjs'
import { stations } from './stations.mjs'

function makeTempGitRepo(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'bridget-v3-repo-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const git = args => execFileSync('/usr/bin/git', args, {
    cwd: dir,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com'
    }
  })
  git(['init', '-b', 'main'])
  writeFileSync(join(dir, 'app.js'), 'export const version = 1\nexport function run() { return "v1" }\n')
  writeFileSync(join(dir, 'other.txt'), 'initial\n')
  git(['add', 'app.js', 'other.txt'])
  git(['commit', '-m', 'init'])
  return { dir, git }
}

test('Vague 3.1 : points de reprise Git isolés (zéro mutation .git/index, zéro branche, diff, restore confirmé, garde taille et purge)', async t => {
  const { dir, git } = makeTempGitRepo(t)

  // Mettre un changement dans l'index réel pour prouver qu'il reste 100 % intact.
  writeFileSync(join(dir, 'other.txt'), 'staged-par-humain\n')
  git(['add', 'other.txt'])
  const indexPath = join(dir, '.git', 'index')
  const indexHashBefore = createHash('sha256').update(readFileSync(indexPath)).digest('hex')

  // Modifier app.js dans le working tree avant le tour.
  writeFileSync(join(dir, 'app.js'), 'export const version = 2\nexport function run() { return "avant-tour" }\n')
  const before = await captureCheckpoint({ root: dir, thread: 'fil-alpha', turn: 'tour-001', phase: 'before' })
  assert.equal(before.ok, true)
  assert.equal(before.skipped, false)
  assert.equal(before.ref, 'refs/bridget-checkpoints/fil-alpha/tour-001-before')

  // Vérifier que .git/index n'a pas changé d'un seul octet et qu'aucune branche n'a été ajoutée.
  const indexHashAfter = createHash('sha256').update(readFileSync(indexPath)).digest('hex')
  assert.equal(indexHashAfter, indexHashBefore, '.git/index ne doit jamais être modifié')
  const branches = git(['branch', '--list']).trim().split('\n').map(s => s.replace(/^\*\s*/, '').trim()).filter(Boolean)
  assert.deepEqual(branches, ['main'])

  // Simuler les éditions de l'agent puis capturer "after".
  writeFileSync(join(dir, 'app.js'), 'export const version = 3\nexport function run() { return "apres-tour" }\n')
  const after = await captureCheckpoint({ root: dir, thread: 'fil-alpha', turn: 'tour-001', phase: 'after' })
  assert.equal(after.ok, true)

  const listed = await listCheckpoints({ root: dir, thread: 'fil-alpha' })
  assert.equal(listed.eligible, true)
  assert.equal(listed.items.length, 1)
  assert.equal(listed.items[0].hasChanges, true)

  const diff = await diffCheckpoint({ root: dir, thread: 'fil-alpha', turn: 'tour-001' })
  assert.equal(diff.ok, true)
  assert.match(diff.text, /-export function run\(\) \{ return "avant-tour" \}/)
  assert.match(diff.text, /\+export function run\(\) \{ return "apres-tour" \}/)

  // Restauration refusée sans confirmed:true.
  await assert.rejects(
    () => restoreCheckpoint({ root: dir, thread: 'fil-alpha', turn: 'tour-001', phase: 'before', confirmed: false }),
    /Confirmation explicite requise/
  )

  // Restauration confirmée : rétablit app.js et crée une sauvegarde automatique sans casser .git/index.
  const restored = await restoreCheckpoint({ root: dir, thread: 'fil-alpha', turn: 'tour-001', phase: 'before', confirmed: true })
  assert.equal(restored.ok, true)
  assert.ok(restored.backupRef?.startsWith('refs/bridget-checkpoints/fil-alpha/restore-backup-'))
  assert.match(readFileSync(join(dir, 'app.js'), 'utf8'), /avant-tour/)
  assert.equal(createHash('sha256').update(readFileSync(indexPath)).digest('hex'), indexHashBefore)

  // Garde de taille (> maxTrackedFiles -> ignoré proprement).
  const skipped = await captureCheckpoint({ root: dir, thread: 'fil-alpha', turn: 'tour-big', phase: 'before', maxTrackedFiles: 1 })
  assert.equal(skipped.ok, false)
  assert.equal(skipped.skipped, true)
  assert.equal(skipped.reason, 'too-large')

  // Purge : créer plusieurs tours et ne garder que maxKeep = 2.
  for (const id of ['tour-002', 'tour-003', 'tour-004']) {
    await captureCheckpoint({ root: dir, thread: 'fil-alpha', turn: id, phase: 'before' })
    await captureCheckpoint({ root: dir, thread: 'fil-alpha', turn: id, phase: 'after' })
  }
  const pruned = await pruneCheckpoints({ root: dir, maxKeep: 2, maxAgeDays: 7 })
  assert.equal(pruned.skipped, false)
  assert.ok(pruned.pruned >= 4, `au moins 4 refs purgées, obtenu ${pruned.pruned}`)
  const afterPrune = await listCheckpoints({ root: dir, thread: 'fil-alpha' })
  assert.equal(afterPrune.items.length, 2)

  // Intégration runRetention : doit exposer prunedCheckpoints sans erreur.
  const dbDir = mkdtempSync(join(tmpdir(), 'bridget-v3-db-'))
  t.after(() => rmSync(dbDir, { recursive: true, force: true }))
  const store = new Store(join(dbDir, 'desktop.db'))
  t.after(() => store.close())
  store.project(dir, dir, 'RepoTest')
  const ret = await runRetention(store, { manual: true, cacheRoot: join(dbDir, 'cache') })
  assert.equal(typeof ret.lastRun.prunedCheckpoints, 'number')
})

test('Vague 3.2 : diff-worker pure logic (diff unifié + coloration syntaxique)', () => {
  const same = computeUnifiedDiff('a\nb\n', 'a\nb\n')
  assert.equal(same.identical, true)
  assert.equal(same.patch, '')

  const changed = computeUnifiedDiff('const a = 1\nconst b = 2\n', 'const a = 1\nconst b = 3\nconst c = 4\n')
  assert.equal(changed.identical, false)
  assert.equal(changed.removed, 1)
  assert.equal(changed.added, 2)
  assert.match(changed.patch, /@@ -1,3 \+1,4 @@/)
  assert.match(changed.html, /gk-syn-str/)
  assert.match(changed.html, /gk-syn-num/)

  const rows = renderHighlightedRows(['const x = 42', 'return x'], 0, 'js')
  assert.match(rows, /data-num="1"/)
  assert.match(rows, /gk-syn-kw/)
})

test('Vague 3.3 : E2E Chromium (CSP worker-src self, Web Worker diff + highlight, annotation plage de lignes et reprises Git)', async t => {
  const { dir, git } = makeTempGitRepo(t)
  // Fichier de 150 lignes pour déclencher la coloration hors fil principal (>= 120 lignes).
  const bigLines = Array.from({ length: 150 }, (_, i) => `export const ligne_${i + 1} = ${i + 1} // valeur ${i + 1}`)
  writeFileSync(join(dir, 'demo.js'), bigLines.join('\n') + '\n')
  git(['add', 'demo.js'])
  git(['commit', '-m', 'add demo.js'])

  const cleanup = []
  t.after(async () => {
    for (const fn of cleanup.reverse()) await fn()
  })
  const [desk] = await stations({ after: fn => cleanup.push(fn) }, ['atelier'])
  const front = await startHttpsFront(makeTlsCert(desk.dir), () => desk.station.portal.address().port)
  t.after(() => front.close())
  const origin = 'https://127.0.0.1:' + front.address().port
  const base = origin + '/bureau/'
  desk.config.portal = { port: 0, origin, requireSSO: false }
  await desk.open()

  const s = desk.store
  s.setPref('launch', { at: Date.now() })
  const p = s.project(dir, dir, 'ProjetV3')
  s.editProject(p.id, { settings: { ...p.settings, readOnly: false } })
  const a = s.agent(p.id, { name: 'AtelierV3', kind: 'local' })
  s.run("INSERT OR REPLACE INTO custody VALUES(?,1,'active','','')", a.id)
  const f = s.newThread(a.id, 'Fil Vague 3')
  s.message(f.id, 'assistant', 'Voici le fichier : `demo.js`')

  // Créer un vrai point de reprise avant/après pour ce fil.
  await captureCheckpoint({ root: dir, thread: f.id, turn: 'turn-e2e-1', phase: 'before' })
  writeFileSync(join(dir, 'app.js'), 'export const version = 99\nexport function run() { return "modifie-e2e" }\n')
  await captureCheckpoint({ root: dir, thread: f.id, turn: 'turn-e2e-1', phase: 'after' })

  const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : {}) })
  t.after(() => browser.close())
  const { page } = await pairBrowser(browser, { station: desk.station, base })
  page.setDefaultTimeout(8000)
  const pageErrors = []
  const cspErrors = []
  page.on('pageerror', e => pageErrors.push(e.message))
  page.on('console', msg => {
    if (msg.type() === 'error' && /Content Security Policy|worker-src/i.test(msg.text())) cspErrors.push(msg.text())
  })

  await page.goto(base + '#fil=' + f.id)
  const csp = await page.evaluate(async () => {
    const r = await fetch('./')
    return r.headers.get('content-security-policy') || ''
  })
  assert.match(csp, /worker-src 'self'/, `CSP doit autoriser worker-src 'self', reçu: ${csp}`)

  await page.waitForSelector('[data-act=sourcePath]')
  await page.click('[data-act=sourcePath]')
  await page.waitForSelector('.codeList[data-worker-rendered="true"]')

  // Sélectionner lignes 2 à 4 et annoter vers le brouillon.
  await page.click('.codeRow[data-num="2"] button')
  await page.click('.codeRow[data-num="4"] button', { modifiers: ['Shift'] })
  await page.click('.codeReader [data-id=annotate]')
  await page.waitForSelector('.codeAnnotBar')
  const refText = await page.textContent('.codeAnnotRef')
  assert.equal(refText, 'demo.js:L2-L4')
  await page.fill('.codeAnnotBar input[name=note]', 'Vérifier cette constante')
  await page.click('.codeAnnotBar button[type=submit]')
  await page.waitForFunction(() => (document.querySelector('#msg')?.value || '').includes('demo.js:L2-L4'))
  const draftVal = await page.inputValue('#msg')
  assert.match(draftVal, /Commentaire sur `demo\.js:L2-L4` : Vérifier cette constante/)
  assert.match(draftVal, /ligne_2 = 2/)

  // Ouvrir l'éditeur, modifier une ligne et comparer via le Web Worker.
  await page.click('.codeReader [data-id=edit]')
  await page.waitForSelector('.codeWork textarea')
  const edited = (await page.inputValue('.codeWork textarea')).replace('ligne_1 = 1', 'ligne_1 = 777')
  await page.fill('.codeWork textarea', edited)
  await page.click('.codeReader [data-id=compare]')
  await page.waitForSelector('.codeChanges[data-worker-diff="true"]')
  const diffHtml = await page.textContent('.codeChanges')
  assert.match(diffHtml, /\+export const ligne_1 = 777/)
  await page.click('.codeReader [data-id=discard]')
  const confirmDiscard = page.locator('dialog[open] button.primary, dialog[open] button:has-text("Abandonner")')
  if (await confirmDiscard.count()) await confirmDiscard.first().click()
  await page.waitForSelector('.codeList')

  // Vérifier le bouton Reprises sur la vue diff Git + restauration confirmée.
  await page.evaluate(async () => {
    const btn = document.createElement('button')
    btn.dataset.act = 'showDiff'
    btn.style.display = 'none'
    document.body.appendChild(btn)
    btn.click()
    btn.remove()
  })
  await page.waitForSelector('.codeReader [data-id=checkpoints]')
  await page.click('.codeReader [data-id=checkpoints]')
  await page.waitForSelector('.cpItem')
  assert.match(await page.textContent('.cpItem'), /Modifié/)
  await page.waitForFunction(() => (document.querySelector('[data-cp-diff]')?.textContent || '').includes('modifie-e2e'))
  await page.click('[data-cp-restore]')
  await page.waitForSelector('dialog[open] [data-yes]')
  await page.click('dialog[open] [data-yes]')
  await page.waitForFunction(() => (document.querySelector('#toast')?.textContent || '').includes('Fichiers restaurés'))
  assert.match(readFileSync(join(dir, 'app.js'), 'utf8'), /return "v1"/)

  assert.deepEqual(cspErrors, [], 'Aucune violation CSP ne doit survenir')
  assert.deepEqual(pageErrors, [], 'Aucune erreur JS ne doit survenir')
})
