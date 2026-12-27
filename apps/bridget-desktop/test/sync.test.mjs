import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import assert from 'node:assert/strict'
import { mkdtempSync,readFileSync,renameSync,rmSync,writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { archiveSample,prefix } from './archive-sample.mjs'
import { Archive,Reader } from '../main/archive.mjs'
import { Store } from '../main/store.mjs'
import { Workspace } from '../main/workspace.mjs'
import { allowedRemote } from '../main/network.mjs'
import { ArchiveSync } from '../main/sync.mjs'

function sample(t,options={}){
  const dir=mkdtempSync(join(tmpdir(),'suivi-'))
  const source=archiveSample(dir)
  const s=new Store(':memory:'),workspace=new Workspace(s,join(dir,'pieces'))
  const archive=new Archive({store:s,workspace,source:source.source,identify:async keys=>keys.map(k=>source.ids[k])})
  const open=()=>new ArchiveSync({archive,dir,automatic:false,available:()=>50*1024**3,...options})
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
  assert.equal(allowedRemote('syncControl',{}),true)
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
  const importedProject=s.tree().projects.find(p=>p.id!==old.id)
  assert.deepEqual(importedProject.settings,{bridget:true,kairn:false,iris:false,readOnly:true})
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

test('la copie de l’historique s’arrête avant d’entamer la réserve disque et reprend sans doublon',async t=>{
  const gio=1024**3
  let free=(process.platform==='darwin'?16:4)*gio
  let messages=0
  const {s,sync,threadOf}=sample(t,{available:()=>free,notify:()=>messages++})
  await sync.control('start')
  await sync.tick(true)
  assert.match(sync.status().error,/Copie de l’historique en pause/)
  assert.equal(sync.status().running,false)
  assert.equal(s.one('SELECT count(*) n FROM messages').n,0)
  assert.equal(messages,1)
  await sync.tick(true)
  assert.equal(messages,1)
  free=20*gio
  await drain(sync)
  assert.equal(sync.status().error,'')
  assert.equal(sync.status().copied,2)
  const before=threadOf('b').messages.map(m=>m.id)
  await sync.control('refresh')
  await drain(sync)
  assert.deepEqual(threadOf('b').messages.map(m=>m.id),before)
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

test('pendant une réponse, ne retraiter que les étapes modifiées puis tout vérifier à la fin',async t=>{
  const {sync,db,s,turn,threadOf,user,final}=sample(t)
  const tools=Array.from({length:32},(_,i)=>({type:'command_execution',input:'lire '+i,output:'Compte rendu '+i}))
  turn('a',3,[user,...tools,{...final,streaming:true}],'running')
  await sync.control('start')
  await drain(sync)
  const f=threadOf('a'),save=s.history.saveStep.bind(s.history)
  let written=0
  s.history.saveStep=(...a)=>{written++;return save(...a)}
  const total=()=>s.one('SELECT total_changes() n').n
  const n=total()
  db.exec("UPDATE "+prefix+"threads SET title='Autre titre' WHERE thread_id='d'")
  await drain(sync)
  assert.equal(total(),n)
  const edit=db.prepare("UPDATE "+prefix+"turn_items SET updated_at=?,payload_json=json_set(payload_json,?,?) WHERE turn_item_id=?")
  edit.run('2026-03-01','$.text','Nouvelle réponse','a3-33')
  await drain(sync)
  assert.equal(written,0)
  assert.equal(threadOf('a').messages.at(-1).meta.steps,32)
  edit.run('2026-03-02','$.output','Compte rendu tardif','a3-1')
  await drain(sync)
  assert.equal(written,1)
  const row=s.history.steps({id:f.id,turn:'t3:a3'}).rows[0]
  assert.equal(s.history.detail({id:f.id,event:row.id}).output,'Compte rendu tardif')
  db.exec("UPDATE "+prefix+"runs SET status='completed' WHERE run_id='a3'")
  await drain(sync)
  assert.equal(written,33)
  assert.equal(threadOf('a').messages.at(-1).body,'Nouvelle réponse')
})

test('après annulation de l’écriture, les sorties manquantes sont relues à la reprise',async t=>{
  const {sync,db,s,turn,threadOf,user,final}=sample(t)
  turn('a',3,[user,{type:'command_execution',input:'lire',output:'Premier état'},final],'running')
  await sync.control('start')
  await drain(sync)
  const save=s.history.saveStep.bind(s.history)
  s.history.saveStep=(...a)=>{save(...a);throw Error('Écriture interrompue')}
  db.exec("UPDATE "+prefix+"turn_items SET updated_at='2026-03-02',payload_json=json_set(payload_json,'$.output','État à reprendre') WHERE turn_item_id='a3-1'")
  assert.equal((await drain(sync)).issues.length,1)
  const id=threadOf('a').id
  const event=s.history.steps({id,turn:'t3:a3'}).rows[0].id
  assert.equal(s.history.detail({id,event}).output,'Premier état')
  s.history.saveStep=save
  await sync.control('refresh')
  assert.equal((await drain(sync)).issues.length,0)
  assert.equal(s.history.detail({id,event}).output,'État à reprendre')
})

test('un groupe hérité s’arrête au premier écart de version et ne verrouille pas le bureau pendant une lecture de la source',async t=>{
  const {sync,s,db,thread,threadOf,turn,user,final}=sample(t)
  const refs=[]
  for(let i=3;i<=25;i++){
    turn('a',i,[{...user,text:'Question '+i},{...final,text:'Réponse '+i}])
    refs.push('a'+i)
  }
  await sync.control('start')
  await drain(sync)
  thread('e',{forkedFrom:{type:'run',threadId:'a',runId:'a25'}},refs)
  db.exec("UPDATE "+prefix+"threads SET project_id='one' WHERE thread_id='e'")
  turn('e',1,[{...user,text:'Et après ?'}])
  const transaction=s.transaction.bind(s)
  let transactions=0,batches=0
  for(const name of ['stamp','stamps']){
    const read=sync.reader[name]
    sync.reader[name]=(...a)=>{
      assert.equal(s.db.isTransaction,false)
      if(name==='stamps')batches++
      return read(...a)
    }
  }
  s.transaction=fn=>{
    if(!s.db.isTransaction)transactions++
    return transaction(fn)
  }
  // Après le premier passage un des tours a acquis un texte supplémentaire.
  const p={id:'nouveau',type:'assistant_message',text:'Complément tardif',phase:'final_answer',startedAt:'2026-01-02'}
  db.prepare('INSERT INTO '+prefix+'turn_items VALUES(?,?,?,?,?,?,?,?,?)')
    .run(p.id,'a','a17',3,p.type,'completed',p.startedAt,JSON.stringify(p),0)
  const state=await drain(sync)
  assert.equal(state.issues.length,0)
  const messages=threadOf('e').messages
  assert.equal(messages.length,48)
  assert.equal(messages.filter(m=>m.body===p.text).length,1)
  assert.ok(batches>0)
  assert.ok(transactions<refs.length,'Les tours connus doivent être enregistrés par groupes.')
})

test('aucune copie partielle ne survit à une interruption au milieu d’un groupe',async t=>{
  const {sync,s,db,thread,threadOf,turn,user,final}=sample(t)
  const ids=[]
  for(let i=3;i<15;i++){
    turn('a',i,[user,final])
    ids.push('a'+i)
  }
  // Le dernier tour utilise la lecture approfondie. Garder hors de la
  // branche ce tour qui n’est pas repris par le chemin groupé.
  turn('a',15,[user])
  await sync.control('start')
  await drain(sync)
  thread('e',{forkedFrom:{type:'run',threadId:'a',runId:'a14'}},ids)
  db.exec("UPDATE "+prefix+"threads SET project_id='one' WHERE thread_id='e'")
  turn('e',1,[user])
  const copy=s.history.copyImported.bind(s.history)
  let inserted=false
  s.history.copyImported=(...a)=>{
    const copied=copy(...a)
    if(a[2]==='t3:a14'){
      inserted=!!copied&&s.db.isTransaction
      throw Error('Écriture interrompue')
    }
    return copied
  }
  assert.equal((await drain(sync)).issues.length,1)
  assert.equal(inserted,true)
  assert.equal(threadOf('e').messages.length,1)
  s.history.copyImported=copy
  await sync.control('refresh')
  assert.equal((await drain(sync)).issues.length,0)
  const messages=threadOf('e').messages
  assert.equal(messages.length,25)
  assert.equal(new Set(messages.map(m=>m.meta.sourceId)).size,25)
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

function journalCase(t){
  const dir=mkdtempSync(join(tmpdir(),'suivi-journal-'))
  const file=join(dir,'desktop.db'),s=new Store(file)
  const sync=new ArchiveSync({archive:{s},dir,automatic:false})
  const read=()=>s.db.prepare('PRAGMA main.wal_checkpoint(NOOP)').get()
  const threshold=()=>s.db.prepare('PRAGMA wal_autocheckpoint').get().wal_autocheckpoint
  const original=threshold()
  t.after(async()=>{await sync.close();s.close();rmSync(dir,{recursive:true,force:true})})
  const bytes=s.db.prepare('PRAGMA page_size').get().page_size*(original+80)
  s.db.exec('CREATE TABLE volumes(data BLOB)')
  const write=()=>s.transaction(()=>s.run('INSERT INTO volumes VALUES (zeroblob(?))',bytes))
  return {file,s,sync,read,threshold,original,write,bytes}
}

const [major,minor,revision]=process.versions.sqlite.split('.').map(Number)
const compatible=major>3||major===3&&(minor>51||minor===51&&revision>=3)

// La vérification se fait exactement à la validation, avant d’avoir rendu la main.
// Aucun seuil de temps dépendant du disque ou du système de test.
test('le suivi peut servir les autres postes avant la recopie et attend sa fin à la fermeture',{skip:!compatible},async t=>{
  const {s,sync,read,threshold,original,write,file,bytes}=journalCase(t)
  let pending
  sync.work=async()=>{
    write()
    const {log,checkpointed}=read()
    pending=log-checkpointed
  }
  await sync.control('start')
  await sync.tick()
  assert.ok(pending>=original,'La validation a recopié le journal dans la boucle qui reçoit les connexions.')
  assert.ok(threshold()>original)
  assert.equal(s.db.prepare('PRAGMA synchronous').get().synchronous,2)
  assert.equal(s.one('SELECT length(data) n FROM volumes').n,bytes)
  await sync.close()
  assert.equal(threshold(),original)
  const {log,checkpointed}=read()
  assert.equal(log,checkpointed)
  s.close()
  const reopened=new DatabaseSync(file,{readOnly:true})
  try{
    assert.equal(reopened.prepare('SELECT length(data) n FROM volumes').get().n,bytes)
    assert.equal(reopened.prepare('PRAGMA quick_check').get().quick_check,'ok')
  }finally{reopened.close()}
})

test('un lecteur garde son instantané pendant la recopie puis le suivi absorbe le retard',{skip:!compatible},async t=>{
  const {s,sync,read,threshold,original,write,file}=journalCase(t)
  const reader=new DatabaseSync(file,{readOnly:true})
  try{
    reader.exec('BEGIN')
    const count=()=>reader.prepare('SELECT count(*) n FROM volumes').get().n
    assert.equal(count(),0)
    sync.work=async()=>write()
    await sync.control('start')
    await sync.tick()
    await sync.control('pause')
    assert.equal(threshold(),original)
    assert.equal(count(),0)
    const {log,checkpointed}=read()
    assert.ok(log-checkpointed>=original)
    assert.equal(s.one('SELECT count(*) n FROM volumes').n,1)
  }finally{reader.close()}
  sync.work=async()=>{}
  await sync.control('start')
  await sync.tick()
  await sync.close()
  const {log,checkpointed}=read()
  assert.equal(log,checkpointed)
})

test('le passage suivant laisse finir la recopie sans bloquer la boucle de service',async t=>{
  const {sync}=journalCase(t)
  const {promise,resolve}=Promise.withResolvers()
  let started=false,work=0,done=false
  sync.journal={check(){started=true;return promise}}
  sync.work=async()=>{work++}
  await sync.control('start')
  const first=sync.tick().then(()=>{done=true})
  try{
    await new Promise(go=>setImmediate(go))
    assert.ok(started)
    assert.equal(done,false)
    const next=sync.tick()
    assert.equal(work,1)
    resolve()
    await Promise.all([first,next])
  }finally{resolve()}
  assert.ok(done)
})

test('un long tour relu vérifie le détail existant sans reparcourir les sorties déjà associées',async t=>{
  const {sync,db,s,turn,threadOf,user,final}=sample(t)
  const tools=Array.from({length:64},(_,i)=>({type:'command_execution',input:'lire '+i,output:'Relevé '+i}))
  turn('a',3,[user,...tools,final],'running')
  await sync.control('start')
  await drain(sync)
  const id=threadOf('a').id
  const get=s.one.bind(s)
  let outputs=0
  s.one=(sql,...args)=>{
    if(sql.includes('FROM outputs WHERE hash='))outputs++
    return get(sql,...args)
  }
  db.exec("UPDATE "+prefix+"turn_items SET status='failed' WHERE turn_item_id='a3-2'")
  db.exec("UPDATE "+prefix+"turn_items SET payload_json=json_set(payload_json,'$.output','Relevé corrigé') WHERE turn_item_id='a3-3'")
  db.exec("UPDATE "+prefix+"runs SET status='completed' WHERE run_id='a3'")
  await drain(sync)
  assert.equal(outputs,1)
  const {rows}=s.history.steps({id,turn:'t3:a3'})
  assert.equal(rows[1].status,'failed')
  assert.equal(s.history.detail({id,event:rows[1].id}).output,'Relevé 1')
  assert.equal(s.history.detail({id,event:rows[2].id}).output,'Relevé corrigé')
  const step={ref:'bis',position:70,time:1,kind:'command_execution',label:'Lire',detail:{output:'Relevé 1'}}
  s.history.saveStep(id,'t3:a3',step)
  assert.equal(outputs,2)
  assert.deepEqual(s.all('PRAGMA foreign_key_check'),[])
})

test('un fichier de journal indisponible rend la main au mécanisme natif et ne crée aucune base',{skip:!compatible},async t=>{
  const {s,sync,threshold,original,write,file}=journalCase(t)
  // Rendre le fichier désigné au lecteur indisponible juste avant son ouverture.
  // La véritable base de test reste à sa place et sa connexion reste valide.
  const path=file+'.autre'
  writeFileSync(path,'')
  t.mock.method(s.db,'location',()=>path)
  let guard
  sync.work=async()=>{
    guard=threshold()
    rmSync(path)
    write()
  }
  await sync.control('start')
  await sync.tick()
  assert.ok(guard>original)
  assert.equal(threshold(),original)
  assert.equal(s.one('SELECT count(*) n FROM volumes').n,1)
  assert.throws(()=>readFileSync(path),{code:'ENOENT'})
  assert.equal(sync.status().error,'')
})

test('les conversations existantes héritent du même projet de groupe entre deux dépôts',async t=>{
  const {s,sync,archive,db,ids,threadOf}=sample(t)
  const workspace=s.project('/regroupé')
  await archive.import({project:workspace.id,addresses:[ids.a]})
  const original=threadOf('a')
  s.draft(original.id,original.version,{text:'Conserver',files:[]})
  const root=randomUUID(),subgroup='twinz-dir-d3d'
  const setGroup=db.prepare(`UPDATE ${prefix}threads SET payload_json=? WHERE thread_id=?`)
  setGroup.run(JSON.stringify({group:{id:root,name:'Twinz'}}),'a')
  setGroup.run(JSON.stringify({group:{id:subgroup,name:'Twinz / D3D'}}),'b')
  await sync.control('start')
  await drain(sync)
  const a=threadOf('a'),b=threadOf('b')
  assert.equal(a.id,original.id)
  assert.equal(a.project,workspace.id)
  assert.notEqual(a.project,b.project)
  assert.equal(a.draft.text,'Conserver')
  const effective=f=>s.tree().agents.find(row=>row.id===f.agent).business_project
  const bp=effective(a)
  assert.ok(bp)
  assert.equal(effective(b),bp)
  assert.equal(s.must('business_projects',bp).name,'Twinz')
  assert.equal(s.one('SELECT COUNT(*) n FROM t3_project_groups').n,1)
  await drain(sync)
  assert.equal(effective(a),bp)
  const prior=s.desktopThreadProject(b)
  assert.equal(archive.confirmsProject(prior),true)
  setGroup.run(JSON.stringify({group:{id:randomUUID(),name:'Autre projet'}}),'b')
  assert.equal(archive.confirmsProject(prior),false)
  await drain(sync)
  assert.notEqual(effective(b),bp)
  assert.equal(s.must('business_projects',effective(b)).name,'Autre projet')
})

test('les fiches existantes changent de projet pendant la pause de copie',async t=>{
  let free=50*1024**3,published=0
  const {s,sync,archive,db,ids,threadOf}=sample(t,{available:()=>free,notify:()=>published++})
  await archive.import({project:s.project('/premier').id,addresses:[ids.a]})
  await archive.import({project:s.project('/second').id,addresses:[ids.b]})
  const a=threadOf('a'),b=threadOf('b')
  s.draft(b.id,b.version,{text:'Conserver',files:[]})
  const counts=()=>['agents','threads','turns','messages','jobs'].map(table=>s.one('SELECT count(*) n FROM '+table).n)
  const before=counts(),root=randomUUID()
  const setGroup=db.prepare(`UPDATE ${prefix}threads SET payload_json=? WHERE thread_id=?`)
  setGroup.run(JSON.stringify({group:{id:root,name:'Twinz'}}),'a')
  setGroup.run(JSON.stringify({group:{id:'twinz-dir-d3d',name:'Twinz / D3D'}}),'b')
  free=1*1024**3
  await sync.control('start')
  await sync.tick(true)
  assert.match(sync.status().error,/en pause/)
  assert.equal(s.desktopThreadProject(a)?.group_id,root)
  const prior=s.desktopThreadProject(b)
  assert.equal(prior?.group_id,root)
  assert.equal(archive.confirmsProject(prior),true)
  assert.deepEqual(counts(),before)
  assert.equal(threadOf('b').draft.text,'Conserver')

  // Une modification du groupe reste visible même pendant la même pause.
  const beforeNotification=published
  setGroup.run(JSON.stringify({}),'b')
  await sync.tick(true)
  assert.match(sync.status().error,/en pause/)
  assert.equal(s.desktopThreadProject(b),null)
  assert.equal(archive.confirmsProject(prior),false)
  assert.ok(published>beforeNotification)
  assert.deepEqual(counts(),before)
})

test('la synchro continue suit les déplacements de groupe et épingles T3 sans écraser les libellés manuels',async t=>{
  const {s,sync,db,threadOf}=sample(t)
  db.prepare(`UPDATE ${prefix}threads SET payload_json=? WHERE thread_id='a'`).run(JSON.stringify({group:{name:'Twinz / DRP'},pinnedAt:'2026-12-23T10:00:00Z'}))
  await sync.control('start')
  await drain(sync)
  const agentId=threadOf('a').agent
  assert.equal(s.must('agents',agentId).favorite,true)
  const drp=s.one("SELECT id FROM labels WHERE name='DRP'")
  assert.ok(drp)
  assert.equal(s.one('SELECT source FROM agent_labels WHERE agent=? AND label=?',agentId,drp.id)?.source,'t3')

  // Ajout d'un libellé manuel façon Gmail : la synchro T3 suivante le conserve intact
  const perso=s.label({name:'Perso'})
  s.setAgentLabels({agents:[agentId],add:[perso.id],manual:true})
  db.prepare(`UPDATE ${prefix}threads SET payload_json=? WHERE thread_id='a'`).run(JSON.stringify({group:{name:'Twinz / DOT'},pinnedAt:null}))
  await drain(sync)
  const dot=s.one("SELECT id FROM labels WHERE name='DOT'")
  assert.ok(dot)
  assert.equal(s.must('agents',agentId).favorite,false)
  assert.equal(s.one('SELECT source FROM agent_labels WHERE agent=? AND label=?',agentId,dot.id)?.source,'t3')
  assert.equal(s.one('SELECT source FROM agent_labels WHERE agent=? AND label=?',agentId,perso.id)?.source,'manual')
  assert.equal(s.one('SELECT source FROM agent_labels WHERE agent=? AND label=?',agentId,drp.id),undefined)

  // Reprise manuelle du classement dans Bridget -> T3 n'écrase plus
  s.setAgentLabels({agents:[agentId],remove:[dot.id],manual:true})
  db.prepare(`UPDATE ${prefix}threads SET payload_json=? WHERE thread_id='a'`).run(JSON.stringify({group:{name:'Twinz / D3D'},pinnedAt:'2026-12-23T12:00:00Z'}))
  await drain(sync)
  assert.deepEqual(s.all('SELECT label FROM agent_labels WHERE agent=?',agentId).map(r=>r.label),[perso.id])
})

test('la synchro continue suit les renommages de fils dans T3 sans écraser un renommage manuel dans Bridget',async t=>{
  const {s,sync,db,threadOf}=sample(t)
  await sync.control('start')
  await drain(sync)
  const f=threadOf('a')
  const a0=s.must('agents',f.agent)

  // Renommer dans T3 sans changer updated_at ni ajouter de message -> agent + fil mis à jour automatiquement
  db.prepare(`UPDATE ${prefix}threads SET title=? WHERE thread_id='a'`).run('★ bridget desktop voice')
  await drain(sync)
  assert.equal(s.must('agents',a0.id).name,'★ bridget desktop voice')
  assert.equal(s.must('agents',a0.id).pilot,true)
  assert.equal(threadOf('a').title,'★ bridget desktop voice')

  // Retirer ★ dans T3 -> nom et statut pilote suivent
  db.prepare(`UPDATE ${prefix}threads SET title=? WHERE thread_id='a'`).run('bridget desktop beaute')
  await drain(sync)
  assert.equal(s.must('agents',a0.id).name,'bridget desktop beaute')
  assert.equal(s.must('agents',a0.id).pilot,false)
  assert.equal(threadOf('a').title,'bridget desktop beaute')

  // Renommer manuellement l'agent dans Bridget -> manual_name_override=1, T3 ne l'écrase plus
  s.agent(a0.project,{id:a0.id,name:'Nom choisi dans Bridget'})
  assert.equal(s.must('agents',a0.id).manual_name_override,true)
  db.prepare(`UPDATE ${prefix}threads SET title=? WHERE thread_id='a'`).run('Autre titre T3')
  await drain(sync)
  assert.equal(s.must('agents',a0.id).name,'Nom choisi dans Bridget')
  assert.equal(threadOf('a').title,'Autre titre T3')
})

test('supprimer la copie du Bureau ne la recrée pas et laisse la source intacte',async t=>{
  const {removeThread}=await import('../main/thread-removal.mjs')
  const {s,sync,archive,open,threadOf,db}=sample(t)
  await sync.control('start')
  await drain(sync)
  const f=threadOf('a'),other=threadOf('b')
  const source=()=>db.prepare('SELECT * FROM '+prefix+'threads WHERE thread_id=?').get('a')
  const before=source()
  removeThread(s,archive.workspace,f)
  await sync.close()
  const restarted=open()
  try{
    await drain(restarted)
    assert.equal(s.all("SELECT * FROM origins WHERE remote='a'").length,0)
    assert.equal(threadOf('b').id,other.id)
    assert.deepEqual(source(),before)
  }finally{await restarted.close()}
})
