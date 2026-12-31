import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { Store } from '../main/store.mjs'
import { family, shortLabel } from '../main/story.mjs'

describe('activité en cours : récit sur thread()', () => {
  it('alterne phrases entières et groupes d’opérations pour un tour en cours uniquement', () => {
    const s = new Store(':memory:')
    const p = s.project('/tmp/demo-live', '/tmp/demo-live', 'Demo')
    const a = s.agent(p.id, { name: 'Agent Test', kind: 'contact', address: '11111111-1111-4111-8111-111111111111' })
    const f = s.newThread(a.id, 'Fil test')
    const t0 = Date.now() - 90000
    s.history.saveStep(f.id, 't3:run-live', { ref: 's1', position: 1, time: t0, kind: 'command_execution', status: 'completed', label: 'git status', detail: { output: 'clean' } })
    s.history.saveStep(f.id, 't3:run-live', { ref: 's2', position: 2, time: t0 + 10000, kind: 'assistant_message', status: 'completed', label: 'Analyse du cache audio en cours', detail: { text: 'Analyse du **cache audio**.\n\n'+'x'.repeat(400) } })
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
    assert.deepEqual(live.meta.story.map(b => b.type), ['work', 'say', 'work'])
    assert.ok(live.meta.story[1].text.length > 400, 'une phrase n’est jamais coupée')
    assert.deepEqual(live.meta.story[2].last, { kind: 'edit', label: 'main/local.mjs', running: true })
    assert.equal(done.meta.story, undefined)
    assert.deepEqual(s.history.story({ id: f.id, turn: 't3:run-done' }).blocks[0].counts, { command: 1 })
    s.close()
  })

  it('résume les opérations et remonte un long travail par morceaux', () => {
    assert.equal(family('dynamic_tool', 'Read'), 'read')
    assert.equal(family('dynamic_tool', 'mcp__bridget__bridget_auto_delegate'), 'agent')
    assert.equal(shortLabel('cd ~/projet; set -e; npm test 2>&1'), 'npm test 2>&1')
    assert.equal(shortLabel('cd /seul'), 'cd /seul')
    const s = new Store(':memory:'), p = s.project('/tmp/long'), a = s.agent(p.id, { name: 'A', kind: 'auto' }), f = s.newThread(a.id)
    for (let i = 0; i < 200; i++) s.history.saveStep(f.id, 't', { ref: 'r' + i, position: i, time: i, kind: i % 4 ? 'command_execution' : 'assistant_message', status: i === 3 ? 'failed' : 'completed', label: 'l' + i, detail: { text: 'Phrase ' + i } })
    const last = s.history.story({ id: f.id, turn: 't' })
    assert.equal(last.blocks.length, 60)
    let before = last.before, all = last.blocks
    while (before != null) { const page = s.history.story({ id: f.id, turn: 't', before }); all = [...page.blocks, ...all]; before = page.before }
    assert.equal(all.length, 100)
    assert.equal(all.filter(b => b.type === 'work').reduce((n, b) => n + b.n, 0), 150)
    assert.equal(all[1].failed, 1)
    assert.deepEqual(s.history.steps({ id: f.id, turn: 't', first: all[1].from, last: all[1].to }).rows.map(r => r.label), ['l1', 'l2', 'l3'])
    s.close()
  })

  it('la visionneuse réunit les images montrées depuis la question, sans celles d’une autre', () => {
    const s = new Store(':memory:'), p = s.project('/tmp/vues'), a = s.agent(p.id, { name: 'A', kind: 'auto' }), f = s.newThread(a.id)
    const file = name => { const id = crypto.randomUUID(); s.run('INSERT INTO files(id,project,name,mime,size) VALUES(?,?,?,?,1)', id, p.id, name, 'image/png'); return id }
    const view = (turn, n, time, id) => { s.history.saveStep(f.id, turn, { ref: turn + n, position: n, time, kind: 'dynamic_tool', label: 'Read', detail: {} }); s.history.saveImage(f.id, turn, turn + n, id) }
    const [old, one, two, end, next] = ['old', 'one', 'two', 'end', 'next'].map(file)
    s.message(f.id, 'user', 'Avant', { time: 1 }); view('a', 1, 2, old)
    s.message(f.id, 'user', 'Question', { time: 10 }); view('b', 1, 11, one); view('b', 5, 15, two); view('b', 6, 16, one)
    s.message(f.id, 'assistant', 'Fini', { time: 20, files: [{ id: end, name: 'end', mime: 'image/png' }] })
    s.message(f.id, 'user', 'Après', { time: 30 }); view('c', 1, 31, next)
    assert.deepEqual(s.history.shown({ id: f.id, file: two }).map(i => i.name), ['one', 'two', 'end'])
    assert.deepEqual(s.history.shown({ id: f.id, file: old }).map(i => i.name), ['old'])
    assert.deepEqual(s.history.shown({ id: f.id, file: 'absent' }), [])
    s.close()
  })
})

it('deux consignes séparent les opérations déjà publiées du travail qui suit, même à heure identique', t=>{
  const s=new Store(':memory:')
  t.after(()=>s.close())
  const p=s.project('/tmp/ordre','/tmp/ordre','Ordre')
  const a=s.agent(p.id,{name:'Pilote',kind:'contact',address:'11111111-1111-4111-8111-111111111111'})
  const f=s.newThread(a.id,'Suivi')
  const time=Date.now(),turn='t3:travail'
  for(const position of [1,4,6]){
    s.history.saveMessage(f.id,{role:'integration',body:'Demande '+position,time,files:[],
      meta:{origin:'t3',turn,position,status:'running',sourceId:'src'+position,...(position===6?{steps:4}:{})}})
  }
  for(const position of [2,3,5,7]){
    s.history.saveStep(f.id,turn,{ref:'p'+position,position,time,kind:position===2?'assistant_message':'command_execution',
      status:'completed',label:'Lecture',detail:{text:'Déjà publié'}})
  }
  const rows=s.thread(f.id).messages
  assert.deepEqual(rows.map(m=>m.meta.story?.map(b=>b.text||[b.from,b.to])),[['Déjà publié',[3,3]],[[5,5]],[[7,7]]])
  assert.deepEqual(rows.map(m=>!!m.meta.continues),[true,true,false])
  assert.equal(s.history.story({id:f.id,turn}).blocks.at(-1).n,3)
})

describe('durée du tour',()=>{
  it('écarte le cumul de plusieurs échanges et conserve un temps de travail cohérent',async()=>{
    const {turnDuration}=await import('../renderer/timings.mjs')
    const started=Date.UTC(2026,11,28,21,43),ended=Date.UTC(2026,11,28,22,45)
    const details={duration:2*3600+37*60+9}
    assert.deepEqual(turnDuration({started,ended,details}),{reported:false,milliseconds:62*60000})
    assert.deepEqual(turnDuration({started,ended,details:{duration:3600}}),{reported:true,milliseconds:3600000})
    assert.deepEqual(turnDuration({started,ended:null,details},started+12*3600000),
      {reported:false,milliseconds:12*3600000})
    assert.deepEqual(turnDuration({started,ended,details:{duration:-1}}),{reported:false,milliseconds:62*60000})
  })
})

describe('durée au pied de la demande visible',()=>{
  const first=Date.parse('2026-12-30T20:24:33+01:00')
  const last=Date.parse('2026-12-31T04:30:16+01:00')
  const now=Date.parse('2026-12-31T04:31:54+01:00')
  const job={key:'a',kind:'mission',started:first,details:{duration:29100}}
  const ask=(time,during,extra={})=>({role:'user',time,job:job.key,meta:{during,...extra}})
  const messages=[ask(first),ask(last-33000,'now'),ask(last,'now'),ask(last+15000,'next')]
  it('repart de la dernière intervention immédiate sans toucher au reçu ni aux autres missions',async()=>{
    const {timeThread,turnDuration}=await import('../renderer/timings.mjs')
    const other={...job,key:'b'}
    const source={messages,jobs:[job,other]}
    const view=timeThread(source)
    assert.equal(view.jobs[0].started,last)
    assert.deepEqual(turnDuration(view.jobs[0],now),{reported:false,milliseconds:98000})
    assert.equal(view.jobs[1],other)
    assert.equal(source.jobs[0].started,first)
    assert.equal(source.jobs[0].details.duration,29100)
    assert.equal(timeThread(view),view)
  })
  it('après la réponse garde les bornes du passage même si le moteur annonce un temps plus court',async()=>{
    const {timeThread,turnDuration}=await import('../renderer/timings.mjs')
    const finished={...job,ended:now,details:{duration:12}}
    const [j]=timeThread({jobs:[finished],messages:[...messages,ask(now+1,'now')]}).jobs
    assert.deepEqual(turnDuration(j),{reported:false,milliseconds:98000})
    assert.equal(finished.details.duration,12)
  })
  it('une attente, une copie et une date absente ou antérieure ne changent rien',async()=>{
    const {timeThread}=await import('../renderer/timings.mjs')
    const view={jobs:[job],messages:[ask(first),ask(last,'next'),ask(last,'now',{copied:true}),
      ask(first-1,'now'),ask(NaN,'now'),{...ask(last,'now'),role:'assistant'}]}
    assert.equal(timeThread(view),view)
    const mail={jobs:[{...job,kind:'message'}],messages}
    assert.equal(timeThread(mail),mail)
  })
})
