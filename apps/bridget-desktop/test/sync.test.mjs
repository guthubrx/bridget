import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync,renameSync,rmSync,writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { archiveSample,prefix } from './archive-sample.mjs'
import { Archive,Reader } from '../main/archive.mjs'
import { Store } from '../main/store.mjs'
import { Workspace } from '../main/workspace.mjs'
import { allowedRemote } from '../main/network.mjs'
import { ArchiveSync } from '../main/sync.mjs'

function sample(t){
  const dir=mkdtempSync(join(tmpdir(),'suivi-'))
  const source=archiveSample(dir)
  const s=new Store(':memory:'),workspace=new Workspace(s,join(dir,'pieces'))
  const archive=new Archive({store:s,workspace,source:source.source,identify:async keys=>keys.map(k=>source.ids[k])})
  const open=()=>new ArchiveSync({archive,dir,automatic:false})
  const sync=open()
  t.after(async()=>{await sync.close();source.db.close();s.close();rmSync(dir,{recursive:true,force:true})})
  const thread=key=>s.thread(s.one('select thread from origins where remote=?',key).thread)
  return {...source,s,sync,archive,open,threadOf:thread}
}
async function drain(sync){
  for(let i=0;i<100;i++){
    await sync.tick(true)
    if(!sync.pending)return sync.status()
  }
  assert.fail('Le suivi ne termine pas le rattrapage')
}

test('la détection des réponses en cours utilise l’index des seuls tours actifs',t=>{
  const {db,source}=sample(t)
  db.exec('CREATE UNIQUE INDEX par_fil ON '+prefix+'runs(thread_id,ordinal)')
  db.exec('CREATE INDEX actifs ON '+prefix+"runs(status,thread_id) WHERE status IN ('queued','preparing','starting','running','waiting')")
  const r=new Reader(source)
  try{
    const read=r.read.bind(r)
    r.read=(sql,...args)=>read('EXPLAIN QUERY PLAN '+sql,...args)
    const plan=r.heads(['a','b']).map(q=>q.detail)
    assert.ok(plan.some(q=>q.includes('USING INDEX actifs')),plan.join('\n'))
    assert.ok(!plan.some(q=>q.startsWith('SCAN '+prefix+'runs ')),plan.join('\n'))
  }finally{r.close()}
})

test('désactivé par défaut, lecture à distance, mise en route et reprise sur place',async t=>{
  const {s,sync,archive,ids,open,threadOf,turn,final}=sample(t)
  assert.equal(allowedRemote('syncControl',{}),false)
  assert.equal(allowedRemote('syncStatus',{}),true)
  await sync.tick(true)
  assert.equal(sync.status().mode,'off')
  assert.equal(s.tree().projects.length,0)
  const old=s.project('/regroupé')
  await archive.import({project:old.id,addresses:[ids.a]})
  const f=threadOf('a')
  s.draft(f.id,0,{text:'Conserver',files:[]})
  s.editThread(f.id,{title:'Mon titre'})
  await sync.control('start')
  const result=await drain(sync)
  assert.equal(result.total,2)
  assert.equal(result.copied,2)
  assert.equal(result.issues.length,0)
  assert.equal(s.tree().projects.length,2)
  assert.equal(threadOf('a').project,old.id)
  assert.equal(threadOf('b').messages.length,4)
  assert.equal(s.tree().agents.length,2)
  assert.equal(s.tree().jobs.length,0)
  await sync.control('pause')
  turn('a',3,[{...final,text:'Réponse en retard'}])
  await sync.tick(true)
  assert.equal(threadOf('a').messages.length,3)
  await sync.close()
  const resume=open()
  assert.equal(resume.status().mode,'paused')
  await resume.control('start')
  await drain(resume)
  const after=threadOf('a')
  assert.equal(after.id,f.id)
  assert.equal(after.title,'Mon titre')
  assert.equal(after.draft.text,'Conserver')
  assert.equal(after.messages.at(-1).body,'Réponse en retard')
  assert.equal(after.messages.length,4)
  assert.equal(threadOf('b').messages.length,4)
  await resume.control('refresh')
  await drain(resume)
  assert.equal(threadOf('a').messages.length,4)
  await resume.close()
})

test('nouveau fil, tour en cours puis réponse complétée à nombre de lignes égal',async t=>{
  const {sync,db,thread,turn,user,final,threadOf,s}=sample(t)
  await sync.control('start')
  await drain(sync)
  thread('e')
  turn('e',1,[user,{...final,text:'Début',streaming:true}],'running')
  assert.equal((await drain(sync)).total,3)
  assert.equal(threadOf('e').messages.at(-1).body,'Début')
  db.prepare('UPDATE '+prefix+'turn_items SET updated_at=?, payload_json=json_set(payload_json,\'$.text\',?) WHERE turn_item_id=?')
    .run('2026-01-02T00:00:00Z','Suite','e1-1')
  await drain(sync)
  assert.equal(threadOf('e').messages.at(-1).body,'Suite')
  db.exec("UPDATE "+prefix+"runs SET status='completed' WHERE run_id='e1'")
  db.exec("UPDATE "+prefix+"turn_items SET payload_json=json_set(payload_json,'$.text','Fin','$.streaming',0) WHERE turn_item_id='e1-1'")
  await drain(sync)
  const f=threadOf('e')
  assert.equal(f.messages.length,2)
  assert.equal(f.messages.at(-1).body,'Fin')
  assert.equal(f.messages.at(-1).meta.partial,false)
  const total=s.db.prepare('select total_changes() n').get().n
  await drain(sync)
  assert.equal(s.db.prepare('select total_changes() n').get().n,total)
  db.exec("UPDATE "+prefix+"threads SET archived_at='maintenant' WHERE thread_id='e'")
  turn('e',2,[user])
  assert.equal((await drain(sync)).total,2)
  assert.equal(threadOf('e').messages.length,2)
})

test('reprise après coupure et pièce tardive, sans doublon ni perte sur un agent cédé',async t=>{
  const {sync,source,s,threadOf,turn,user,path}=sample(t)
  rmSync(path)
  await sync.control('start')
  assert.ok((await drain(sync)).missing>0)
  writeFileSync(path,'PLAN')
  await sync.control('refresh')
  assert.equal((await drain(sync)).missing,0)
  renameSync(source,source+'.absent')
  await sync.tick(true)
  assert.ok(sync.status().error)
  assert.equal(threadOf('b').messages.length,4)
  renameSync(source+'.absent',source)
  s.run("insert into custody values(?,1,'retired','ailleurs','départ')",threadOf('a').agent)
  turn('a',3,[user])
  turn('b',4,[user])
  await sync.control('refresh')
  const result=await drain(sync)
  assert.ok(result.issues.length)
  assert.equal(threadOf('a').messages.length,3)
  assert.equal(threadOf('b').messages.length,5)
  assert.equal(s.tree().agents.length,2)
})

test('passé commun à plusieurs agents du même projet, sans dupliquer les pièces ni recopier les brouillons',async t=>{
  const {sync,db,s,threadOf,thread,turn,user}=sample(t)
  db.exec("UPDATE "+prefix+"threads SET project_id='one' WHERE thread_id='b'")
  const copy=s.history.copyImported.bind(s.history)
  let reused=0
  s.history.copyImported=(...args)=>{
    const r=copy(...args)
    if(r)reused++
    return r
  }
  await sync.control('start')
  await drain(sync)
  const f=threadOf('a'),g=threadOf('b')
  assert.equal(reused,1)
  assert.equal(f.messages[0].files[0].id,g.messages[0].files[0].id)
  assert.equal(f.messages[0].meta.inherited,false)
  assert.equal(g.messages[0].meta.inherited,true)
  assert.equal(g.messages[0].meta.target,g.agent)
  assert.notEqual(f.agent,g.agent)
  assert.equal(s.history.steps({id:g.id,turn:g.messages[0].meta.turn}).rows.length,2)
  s.draft(g.id,0,{text:'Personnel',files:[]})
  s.message(g.id,'user','Saisie dans le bureau')
  s.run("UPDATE messages SET summary='Synthèse locale' WHERE thread=?",g.id)
  thread('autre',{forkedFrom:{type:'run',threadId:'a',runId:'a1'}},['a1'])
  db.exec("UPDATE "+prefix+"threads SET project_id='one' WHERE thread_id='autre'")
  turn('autre',2,[user])
  await drain(sync)
  const h=threadOf('autre')
  assert.equal(h.messages.length,3)
  assert.ok(h.messages.every(m=>!m.summary))
  assert.equal(h.draft.text,'')
  assert.equal(h.messages[0].meta.target,h.agent)
  assert.equal(reused,2)
})

test('deux demandes en file après une réponse en cours, puis achèvement de la première',async t=>{
  const {sync,db,threadOf,turn,user,final}=sample(t)
  turn('a',3,[{...final,text:'En cours',streaming:true}],'running')
  turn('a',4,[user],'queued')
  await sync.control('start')
  await drain(sync)
  turn('a',5,[user],'queued')
  await drain(sync)
  db.exec("UPDATE "+prefix+"runs SET status='completed' WHERE run_id='a3'")
  db.exec("UPDATE "+prefix+"turn_items SET payload_json=json_set(payload_json,'$.text','Voilà','$.streaming',0) WHERE run_id='a3'")
  await drain(sync)
  const ms=threadOf('a').messages
  assert.equal(ms.length,6)
  assert.equal(ms[3].body,'Voilà')
  assert.equal(ms[3].meta.partial,false)
})

test('pendant la première copie, ouvrir un fil fait passer son passé avant les autres historiques',async t=>{
  const {sync,threadOf,thread,turn,user,final}=sample(t)
  // Le dernier tour ne contient encore aucune réponse ni question visible.
  thread('e')
  turn('e',1,[user,final])
  turn('e',2,[])
  await sync.control('start')
  await sync.scan()
  while(sync.priority.size)await sync.copy(sync.priority.values().next().value)
  const e=threadOf('e')
  assert.equal(e.messages.length,0)
  assert.equal(sync.opening(e),true)
  assert.equal(sync.opening({id:e.id}),false)
  turn('a',3,[{...user,text:'Question urgente'}])
  await sync.scan()
  const order=[]
  const copy=sync.copy.bind(sync)
  sync.copy=async entry=>{
    order.push(entry.row.thread_id)
    await copy(entry)
  }
  await drain(sync)
  assert.deepEqual(order.slice(0,3),['a','a','e'])
  assert.equal(threadOf('e').messages.length,2)
  assert.equal(threadOf('a').messages.at(-1).body,'Question urgente')
  assert.equal(sync.opening(threadOf('e')),false)
  assert.equal(sync.preferred,null)
})

test('un fil déjà repris reste compté pendant les lectures suivantes de la réponse en cours',async t=>{
  const {sync,turn,final,db}=sample(t)
  turn('a',3,[{...final,streaming:true}],'running')
  await sync.control('start')
  assert.equal((await drain(sync)).copied,2)
  db.exec("UPDATE "+prefix+"turn_items SET updated_at='2026-01-03' WHERE run_id='a3'")
  await sync.scan()
  assert.ok(sync.priority.size>0)
  assert.equal(sync.status().copied,2)
})

test('une page ancienne sans autre tour est complète dès sa première lecture',async t=>{
  const {sync,thread,db,threadOf}=sample(t)
  thread('e',{historyOrigin:'v1_import'})
  db.exec('CREATE TABLE '+prefix+'messages(message_id TEXT PRIMARY KEY,thread_id TEXT,run_id TEXT,role TEXT,created_at TEXT,updated_at TEXT,payload_json TEXT)')
  for(let i=0;i<48;i++){
    db.prepare('INSERT INTO '+prefix+'messages VALUES (?,?,NULL,?,?,?,?)').run('m'+i,'e','user','2020-01-01','2020-01-01',
      JSON.stringify({role:'user',createdBy:'user',text:'Question '+i}))
  }
  await sync.control('start')
  await sync.scan()
  while(sync.priority.size)await sync.copy(sync.priority.values().next().value)
  assert.equal(threadOf('e').messages.length,48)
  assert.equal(sync.status().copied,1)
  assert.equal(sync.backlog.has(sync.entries.get('e')),false)
  await drain(sync)
  assert.equal(threadOf('e').messages.length,48)
})

test('ancien format, deux réponses sans tour et plusieurs niveaux de bifurcations',async t=>{
  const {sync,db,thread,threadOf,turn,user}=sample(t)
  db.exec("UPDATE "+prefix+"threads SET payload_json=json_set(payload_json,'$.historyOrigin','v1_import') WHERE thread_id='a'")
  db.exec('CREATE TABLE '+prefix+'messages(message_id TEXT PRIMARY KEY,thread_id TEXT,run_id TEXT,role TEXT,created_at TEXT,updated_at TEXT,payload_json TEXT)')
  for(const [i,role] of ['user','assistant','assistant'].entries()){
    db.prepare('INSERT INTO '+prefix+'messages VALUES (?,?,NULL,?,?,?,?)').run('ancien'+i,'a',role,'2019-01-0'+(i+1),'2019-01-05',
      JSON.stringify({role,createdBy:role==='user'?'user':'agent',creationSource:'server',text:'Avant '+i}))
  }
  thread('suite',{forkedFrom:{type:'run',threadId:'b',runId:'b3'}},['b3'])
  turn('suite',1,[user])
  db.exec("UPDATE "+prefix+"threads SET deleted_at='hier' WHERE thread_id='a'")
  await sync.control('start')
  const state=await drain(sync)
  assert.equal(state.total,2)
  assert.equal(state.issues.length,0)
  const ms=threadOf('suite').messages
  assert.deepEqual(ms.slice(0,3).map(m=>m.body),['Avant 0','Avant 1','Avant 2'])
  assert.deepEqual(ms.slice(0,3).map(m=>m.role),['user','assistant','assistant'])
  assert.equal(ms.length,8)
  assert.ok(!ms.some(m=>m.body==='Après la séparation'))
})
