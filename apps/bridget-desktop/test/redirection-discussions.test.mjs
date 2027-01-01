import test from 'node:test'
import assert from 'node:assert/strict'
import { workSource, terminalSource } from '../main/work-source.mjs'
import { collectiveTracker } from '../main/collective-activity.mjs'
import { parseBoard, serializeBoard, single, place, leaves, token } from '../renderer/board.mjs'
import { agentDiscussions } from '../main/agent-discussions.mjs'

test('workSource accepte les identifiants directs non-UUID (ex. mcp-...)', () => {
  const address = '11111111-1111-4111-8111-111111111111'
  const entry = {
    message_id: 'mcp-c42c1c75-agent-sophie',
    event: 'prompt_dispatched',
    workSource: { name: 'Sophie', collective: false, receiptOnly: false }
  }
  assert.deepEqual(workSource(entry, address), {
    name: 'Sophie',
    collective: false,
    receiptOnly: false
  })
  const now = Date.now()
  assert.deepEqual(terminalSource(entry, address, now, now - 1000), {
    text: 'Travaille pour Sophie',
    until: now - 1000 + 1800000
  })
  assert.equal(workSource({ ...entry, message_id: 'bad id with space' }, address), undefined)
  assert.equal(workSource({ ...entry, message_id: '' }, address), undefined)
})

test('collectiveTracker garde la ligne fil collectif visible pendant waiting_for_children', () => {
  const thread = '11111111-1111-4111-8111-111111111111'
  const project = '22222222-2222-4222-8222-222222222222'
  const child = '33333333-3333-4333-8333-333333333333'
  const channel = '44444444-4444-4444-8444-444444444444'
  const now = Date.now()
  const store = { db: { isOpen: false } }
  const tracker = collectiveTracker({}, store, () => {})
  const row = { id: thread, project, custody: 'active', archived: false, hasNewer: false }
  const job = {
    kind: 'mission',
    key: 'job-1',
    task: 'task-1',
    child,
    phase: 'working',
    started: now - 5000,
    ended: 0,
    details: { waiting: true }
  }
  tracker.observe(row, [job])
  tracker.journal(project, child, [
    {
      seq: 1,
      ts: new Date(now).toISOString(),
      event: 'prompt_dispatched',
      message_id: `thread-notice:${channel}:${child}:1`,
      workSource: { name: 'Sophie', collective: true, receiptOnly: false }
    }
  ])
  tracker.observe(row, [job])
  assert.equal(job.details.collective?.state, 'active')
  assert.equal(job.details.collective?.channel, channel)
  assert.equal(job.details.collective?.name, 'Sophie')
  tracker.close()
})

test('board sérialise et relit une tuile fil de groupe (kind: discussion)', () => {
  const agentRef = { post: 'local', id: '11111111-1111-4111-8111-111111111111' }
  const discRef = {
    post: 'local',
    id: '11111111-1111-4111-8111-111111111111',
    kind: 'discussion',
    channel: '22222222-2222-4222-8222-222222222222',
    title: 'Convergence Parix'
  }
  let b = single(agentRef)
  b = place(b, discRef, 0, 'right')
  const encoded = serializeBoard(b)
  const restored = parseBoard(encoded)
  assert.ok(restored)
  const cells = leaves(restored)
  assert.equal(cells.length, 2)
  assert.equal(cells[1].tabs[0].kind, 'discussion')
  assert.equal(cells[1].tabs[0].channel, discRef.channel)
  assert.equal(cells[1].tabs[0].title, 'Convergence Parix')
  assert.equal(token(cells[1].tabs[0]), token(discRef))
})

test('agentDiscussions résout automatiquement la dernière mission quand key est omise (fil épinglé)', async () => {
  const threadId = '11111111-1111-4111-8111-111111111111'
  const projectId = '22222222-2222-4222-8222-222222222222'
  const childId = '44444444-4444-4444-8444-444444444444'
  const channelId = '55555555-5555-4555-8555-555555555555'
  const job = {
    key: 'key-latest',
    thread: threadId,
    project: projectId,
    kind: 'mission',
    child: childId,
    task: 'task-latest'
  }
  const store = {
    one: () => ({ key: 'key-latest' }),
    job: k => (k === 'key-latest' ? job : null),
    getThread: id => (id === threadId ? { id: threadId, project: projectId, archived: false } : null)
  }
  const calls = []
  const bridge = {
    assert: () => {},
    call: async (_p, method, payload) => {
      calls.push({ method, payload })
      if (payload.operation.request.action === 'show') {
        return {
          status: 'shown',
          thread_id: channelId,
          title: 'Architecture Parix',
          members: [
            { agent_id: childId, name: 'Joe' },
            { agent_id: '66666666-6666-4666-8666-666666666666', name: 'Sophie' }
          ]
        }
      }
      return {
        status: 'history_recent',
        thread_id: channelId,
        next_before_seq: null,
        entries: [
          {
            seq: 1,
            author_id: '66666666-6666-4666-8666-666666666666',
            author_name: 'Sophie',
            body: 'Point d’avancement',
            created_at: 1700000000
          }
        ]
      }
    }
  }
  const res = await agentDiscussions(store, bridge, id => ({ id }), {
    thread: threadId,
    channel: channelId
  })
  assert.equal(calls.length, 2)
  assert.equal(calls[0].payload.profile, childId)
  assert.equal(res.title, 'Architecture Parix')
  assert.deepEqual(res.members, ['Joe', 'Sophie'])
  assert.equal(res.entries.length, 1)
  assert.equal(res.entries[0].author, 'Sophie')
})
