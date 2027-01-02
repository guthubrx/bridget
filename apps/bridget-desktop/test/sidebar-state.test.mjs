import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync,rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { Store } from '../main/store.mjs'
import { missionGroups,primaryGroups,threadActivity,matchesActivity } from '../renderer/sidebar-state.mjs'

test('un seul groupe principal, sans retirer le classement importé ou les autres liens',()=>{
  const labels=[{id:'p'},{id:'r'},{id:'v'}]
  const links=[{agent:'a',source:'t3',label:'p'},{agent:'a',source:'manual',label:'r'},
    {agent:'a',source:'manual',label:'v'},{agent:'b',label:'absent'},{agent:'b',label:'p'}]
  const result=primaryGroups(labels,links)
  assert.deepEqual([...result.values()],[links[1],links[4]])
  assert.equal(links.length,5)
})

test('la remise, le démarrage, une question et la réponse sont quatre faits distincts',t=>{
  const dir=mkdtempSync(join(tmpdir(),'bridget-nav-'))
  const store=new Store(join(dir,'desktop.db'))
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true})})
  const p=store.project(dir,dir),a=store.agent(p.id,{name:'Relief',kind:'local'})
  const f=store.newThread(a.id),key=randomUUID()
  const status=()=>{
    const tree=store.tree()
    return threadActivity(tree.agents[0],tree.jobs)?.[0]
  }
  assert.equal(status(),undefined)
  store.begin({key,thread:f.id,kind:'message',payload:{target:a.id},text:'Continuer',version:f.version})
  assert.equal(status(),'Clock3')
  assert.ok(store.claim(key))
  assert.equal(status(),'Send')
  store.progress(key,'delivered')
  assert.equal(status(),'MailCheck')
  store.progress(key,'working')
  assert.equal(status(),'CircleDashed')
  store.progress(key,'decision')
  assert.equal(status(),'CircleHelp')
  store.progress(key,'finished',{body:'C’est fait.'})
  assert.equal(status(),'CircleCheck')
  store.markSeen(f.id,store.unread(f.id),store.thread(f.id).unseenReply)
  assert.equal(status(),undefined)
  store.message(f.id,'user','La suite',{meta:{origin:'t3',status:'completed',ended:100}})
  assert.equal(status(),undefined)
  store.message(f.id,'assistant','Réponse',{meta:{origin:'t3',status:'completed',ended:101}})
  assert.equal(status(),'CircleCheck')
})

test('aucune fausse fin si le poste manque, si le résultat est incomplet ou hérité',()=>{
  const a={id:'a',latest:'fil'}
  const read=(state,extra={})=>threadActivity({...a,...extra,lastActivity:{role:'assistant',...state}})?.[0]
  const end={status:'completed',ended:13}
  assert.equal(read({...end,inherited:true}),undefined)
  assert.equal(read({...end,partial:true}),'CircleEllipsis')
  assert.equal(read({status:'unknown',ended:13}),undefined)
  assert.equal(read({status:'completed'}),undefined)
  assert.equal(read({jobPhase:'finished',result:0}),undefined)
  for(const status of ['running','in_progress'])assert.equal(read({status}),'CircleDashed')
  for(const status of ['waiting','queued','pending','preparing','starting'])assert.equal(read({status}),'Clock3')
  assert.equal(read({status:'failed'}),'CircleAlert')
  assert.equal(read(end,{custody:'frozen'}),undefined)
  const job={kind:'mission',owner:a.id,thread:a.latest,phase:'working'}
  assert.equal(threadActivity(a,[job],true),null)
  assert.equal(threadActivity(a,[{...job,thread:'avant'}]),null)
  assert.equal(threadActivity(a,[{...job,kind:'delegate'}]),null)
})

test('une notification en attente ne masque pas le travail du même fil',t=>{
  const store=new Store(':memory:')
  t.after(()=>store.close())
  const p=store.project('/tmp/nav','/tmp/nav'),a=store.agent(p.id,{name:'Plans',kind:'local'})
  const f=store.newThread(a.id)
  const save=(sourceId,time,status,extra={})=>store.history.saveMessage(f.id,{
    role:'agent',body:'Notification',time,files:[],meta:{origin:'t3',turn:sourceId,sourceId,status,...extra}})
  const state=(jobs=[])=>threadActivity(store.tree().agents[0],jobs)?.[0]
  save('travail',1,'running')
  save('avis',2,'waiting')
  save('suite',2,'queued')
  assert.equal(state(),'CircleDashed')
  assert.equal(state([{owner:a.id,thread:f.id,kind:'message',phase:'decision'}]),'CircleHelp')
  save('travail',1,'completed',{ended:3})
  assert.equal(state(),'Clock3')
  save('travail',1,'running',{ended:3})
  assert.equal(state(),'Clock3')
  save('travail',1,'running',{inherited:true})
  assert.equal(state(),'Clock3')
  save('travail',1,'in_progress')
  assert.equal(state(),'CircleDashed')
  store.newThread(a.id)
  assert.equal(state(),undefined)
})

test('la visite concerne seulement la réponse affichée, même sans notification',t=>{
  const store=new Store(':memory:')
  t.after(()=>store.close())
  const p=store.project('/tmp/nav','/tmp/nav'),a=store.agent(p.id,{name:'Plans',kind:'local'})
  const f=store.newThread(a.id)
  const status=()=>threadActivity(store.tree().agents[0])?.[0]
  const reply=ended=>store.message(f.id,'assistant','Réponse',{meta:{origin:'t3',status:'completed',ended}})
  reply(1)
  const first=store.thread(f.id).unseenReply
  assert.ok(first)
  store.markSeen('autre-fil',[],first)
  store.markSeen(f.id,[],{...first,ended:2})
  assert.equal(status(),'CircleCheck')
  store.markSeen(f.id,[],first)
  assert.equal(status(),undefined)
  assert.equal(store.thread(f.id).unseenReply,undefined)
  reply(2)
  store.markSeen(f.id,[],first)
  assert.equal(status(),'CircleCheck')
  store.markSeen(f.id,[],store.thread(f.id).unseenReply)
  assert.equal(status(),undefined)
})

test('une information conservée sans réveil ne signale plus une réponse attendue',t=>{
  const dir=mkdtempSync(join(tmpdir(),'bridget-nav-'))
  const store=new Store(join(dir,'desktop.db'))
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true})})
  const p=store.project(dir,dir),a=store.agent(p.id,{name:'Relief',kind:'local'})
  const f=store.newThread(a.id),key=randomUUID()
  store.begin({key,thread:f.id,kind:'message',payload:{target:a.id},text:'Pour information',version:f.version})
  assert.ok(store.claim(key))
  store.progress(key,'delivered',{details:{receipt:'stored'}})
  const {agents,jobs}=store.tree()
  assert.equal(threadActivity(agents[0],jobs),null)
  assert.equal(threadActivity(agents[0],[]),null)
  assert.equal(store.job(key).phase,'delivered')
})

test('lecture en cascade, hors page, durable et sans effet sur les autres projets',t=>{
  const dir=mkdtempSync(join(tmpdir(),'bridget-nav-'))
  const file=join(dir,'desktop.db')
  let store=new Store(file)
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true})})
  const p=store.project(dir,dir),q=store.project(dir+'/autre',dir+'/autre')
  const root=store.group(p.id,{name:'Équipe',collapsed:true})
  const group=store.group(p.id,{name:'Sous-groupe',parent:root.id})
  const a=store.agent(p.id,{name:'Relief',kind:'local',groupId:group.id})
  const b=store.agent(p.id,{name:'Branche',kind:'local'})
  const c=store.agent(q.id,{name:'Autre',kind:'local'})
  store.run('UPDATE agents SET parent=? WHERE id=?',a.id,b.id)
  const older=store.newThread(a.id),f=store.newThread(a.id),child=store.newThread(b.id),outside=store.newThread(c.id)
  store.run('UPDATE threads SET archived=1 WHERE id=?',older.id)
  store.message(f.id,'assistant','Réponse',{meta:{status:'completed',ended:10}})
  for(let n=0;n<91;n++)store.notify('avis'+n,f.id,'Avis')
  store.notify('ailleurs',outside.id,'Avis')
  assert.equal(store.markBranch('group:'+root.id,true).count,3)
  assert.equal(store.thread(f.id).unseenReply,undefined)
  assert.deepEqual(store.unread(f.id),[])
  assert.deepEqual(store.unread(outside.id),['ailleurs'])
  store.markBranch('agent:'+a.id,false)
  const old=store.getThread(f.id).unread_mark
  store.markBranch('project:'+p.id,false)
  store.markSeen(f.id,[],undefined,old)
  store.close()
  store=new Store(file)
  for(const row of [older,f,child])assert.ok(store.getThread(row.id).unread_mark)
  assert.equal(store.getThread(outside.id).unread_mark,null)
  assert.deepEqual(store.unread(f.id),[])
  store.markSeen(f.id,[],undefined,store.getThread(f.id).unread_mark)
  assert.equal(store.getThread(f.id).unread_mark,null)
  assert.ok(store.getThread(older.id).unread_mark)
  store.markBranch('project:'+p.id,true)
  store.message(f.id,'assistant','Suite',{meta:{status:'completed',ended:11}})
  assert.ok(store.thread(f.id).unseenReply)
  assert.throws(()=>store.markBranch('project:'+p.id,'false'))
})

test('un dossier replié inclut ses sous-dossiers et les branches visibles sous le parent',t=>{
  const store=new Store(':memory:')
  t.after(()=>store.close())
  const p=store.project('/tmp/nav','/tmp/nav')
  const root=store.label({name:'Équipe',collapsed:true})
  const sub=store.label({name:'Plans',parent:root.id}),other=store.label({name:'Hors groupe'})
  const a=store.agent(p.id,{name:'Pilote',kind:'local'})
  const b=store.agent(p.id,{name:'Branche',kind:'local'})
  const c=store.agent(p.id,{name:'Voisin',kind:'local'})
  store.setAgentLabels({agents:[a.id],add:[sub.id]})
  store.setAgentLabels({agents:[b.id,c.id],add:[other.id]})
  store.run('UPDATE agents SET parent=? WHERE id=?',a.id,b.id)
  store.newThread(a.id)
  const nested=store.newThread(b.id),outside=store.newThread(c.id)
  assert.equal(store.markBranch('label:'+root.id,false).count,2)
  assert.ok(store.getThread(nested.id).unread_mark)
  assert.equal(store.getThread(outside.id).unread_mark,null)
  assert.equal(store.markBranch('label:'+other.id,true).count,1)
  assert.ok(store.getThread(nested.id).unread_mark)
})

test('les filtres distinguent une réponse, une décision et un reçu incertain',()=>{
  const active=(phase,...keys)=>matchesActivity(new Set(keys),threadActivity({id:'a',latest:'f'},[{thread:'f',owner:'a',phase}]))
  assert.ok(active('decision','decision'))
  assert.ok(!active('unknown','decision'))
  assert.ok(!active('delivered','working'))
  assert.ok(active('working','working'))
  assert.ok(active('finished','unread'))
  assert.ok(!active('finished','unread','working'))
  assert.ok(matchesActivity(new Set(['unread']),null,true))
})

test('Les missions actives et les trois dernières clôtures restent accessibles au-dessus de l’historique',()=>{
  const past=Array.from({length:70},(_,i)=>({phase:i===69?'cancelled':'finished',created:i+1}))
  const active=['working','accepted','paused','unknown'].map(phase=>({phase}))
  const recent={phase:'failed',started:72}
  const {visible,older}=missionGroups([...past,...active,recent])
  assert.deepEqual(visible,[...active,recent,past[69],past[68]])
  assert.deepEqual(older,past.slice(0,68).reverse())
  assert.deepEqual(missionGroups(active),{visible:active,older:[]})
})
