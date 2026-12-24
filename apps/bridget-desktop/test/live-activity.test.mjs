import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { Store } from '../main/store.mjs'

describe('activité en cours : recentSteps sur thread()', () => {
  it('joint les 2 dernières étapes dans l’ordre chronologique pour un tour en cours uniquement', () => {
    const s = new Store(':memory:')
    const p = s.project('/tmp/demo-live', '/tmp/demo-live', 'Demo')
    const a = s.agent(p.id, { name: 'Agent Test', kind: 'contact', address: '11111111-1111-4111-8111-111111111111' })
    const f = s.newThread(a.id, 'Fil test')
    const t0 = Date.now() - 90000
    s.history.saveStep(f.id, 't3:run-live', { ref: 's1', position: 1, time: t0, kind: 'command_execution', status: 'completed', label: 'git status', detail: { output: 'clean' } })
    s.history.saveStep(f.id, 't3:run-live', { ref: 's2', position: 2, time: t0 + 10000, kind: 'assistant_message', status: 'completed', label: 'Analyse du cache audio en cours', detail: { text: 'Analyse' } })
    s.history.saveStep(f.id, 't3:run-live', { ref: 's3', position: 3, time: t0 + 20000, kind: 'file_change', status: 'running', label: 'main/local.mjs', detail: { fileName: 'main/local.mjs' } })
    s.history.saveMessage(f.id, {
      role: 'event',
      body: '',
      time: t0,
      files: [],
      meta: { origin: 't3', turn: 't3:run-live', started: t0, status: 'running', steps: 3, sourceId: 't3:run-live:work' },
    })
    s.history.saveStep(f.id, 't3:run-done', { ref: 'd1', position: 1, time: t0 - 60000, kind: 'command_execution', status: 'completed', label: 'ls', detail: {} })
    s.history.saveMessage(f.id, {
      role: 'assistant',
      body: 'Terminé.',
      time: t0 - 50000,
      files: [],
      meta: { origin: 't3', turn: 't3:run-done', started: t0 - 60000, ended: t0 - 50000, status: 'completed', steps: 1, sourceId: 't3:run-done:ans' },
    })

    const view = s.thread(f.id)
    const live = view.messages.find(m => m.meta.turn === 't3:run-live')
    const done = view.messages.find(m => m.meta.turn === 't3:run-done')
    assert.equal(live.meta.recentSteps.length, 2)
    assert.deepEqual(live.meta.recentSteps.map(r => r.label), ['Analyse du cache audio en cours', 'main/local.mjs'])
    assert.equal(done.meta.recentSteps, undefined)
    s.close()
  })
})
