import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,existsSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'
import {diffTree} from '../main/sync-delta.mjs'
import {headingLists} from '../renderer/sidebar-state.mjs'
import {desktopService} from '../main/service.mjs'

function sample(t){
  const dir=mkdtempSync(join(tmpdir(),'br358-'))
  const svc=desktopService({dir,binary:'/bin/true',emit:()=>{},pick:async()=>[],confirm:async()=>false})
  t.after(async()=>{await svc.close();rmSync(dir,{recursive:true,force:true})})
  const {store:s,commands:api}=svc
  const p=s.project(dir)
  const a=s.agent(p.id,{kind:'contact',name:'Dessin',address:randomUUID()})
  const f=s.newThread(a.id,'Plan')
  return {...svc,s,api,p,a,f,dir}
}

test('la carte attend la confirmation du nom Bridget et préserve les autres fils',async t=>{
  const {s,api,bridge,a,p,f}=sample(t)
  const other=s.newThread(a.id,'Autre')
  const q={id:f.id,patch:{renameCard:a.id,previous:a.name,title:'Bâtiments'}}
  bridge.renameContact=async()=>{throw Error('Conflit')}
  await assert.rejects(api.editThread(q),/Conflit/)
  assert.equal(s.must('agents',a.id).name,'Dessin')
  assert.equal(s.getThread(f.id).title,'Plan')
  bridge.renameContact=async(project,owner,name)=>{
    assert.equal(project.id,p.id)
    assert.equal(owner.address,a.address)
    return name
  }
  await api.editThread(q)
  s.syncAgentLabelFromT3(a.id,'',false,{threadId:f.id,title:'Ancien nom'})
  assert.equal(s.getThread(f.id).title,'Bâtiments')
  assert.equal(s.must('agents',a.id).name,'Bâtiments')
  assert.equal(s.getThread(other.id).title,'Autre')
  await assert.rejects(api.editThread(q),/changé/)
})

test('classement persistant des voisins sans changement de dossier ou de projet',t=>{
  const {s,api,a,p}=sample(t)
  const b=s.agent(p.id,{kind:'local',name:'Studio'})
  const ids=[b.id,a.id]
  api.reorderTree({section:'project',ids})
  assert.equal(s.must('agents',b.id).sidebar_order,10)
  assert.equal(s.must('agents',a.id).sidebar_order,20)
  assert.throws(()=>api.reorderTree({section:'quick',ids}))
  s.setQuickAccess({agents:ids,value:true})
  api.reorderTree({section:'quick',ids:ids.reverse()})
  assert.equal(s.must('agents',b.id).quick_access_order,20)
  assert.equal(s.must('agents',a.id).quick_access_order,10)
  assert.throws(()=>api.reorderTree({section:'quick',ids:[b.id,b.id]}))
})

test('supprimer un fil conserve les originaux, la copie partagée, le reçu et la fiche',async t=>{
  const {s,api,a,p,f,dir,workspace}=sample(t)
  const other=s.newThread(a.id,'À garder')
  const original=join(dir,'plan.txt')
  writeFileSync(original,'original')
  const own=await workspace.attach(p,original)
  const shared=await workspace.saveBytes(p,'copie.txt',Buffer.from('partagée'))
  s.message(f.id,'user','exclusif',{files:[shared,own]})
  s.draft(other.id,0,{text:'suite',files:[shared]})
  const m={id:randomUUID(),text:'unique'}
  s.run('INSERT INTO incoming(project,id,thread,payload,time) VALUES(?,?,?,?,?)',p.id,m.id,f.id,JSON.stringify(m),1)
  const saved=s.getThread(f.id)
  await assert.rejects(api.removeThread({...saved,version:99}),/changé/)
  assert.equal((await api.removeThread(saved)).kept,0)
  assert.equal(existsSync(original),true)
  assert.equal(existsSync(join(workspace.dir,own.id)),false)
  assert.equal(existsSync(join(workspace.dir,shared.id)),true)
  assert.equal(s.must('agents',a.id).name,a.name)
  assert.equal(s.getThread(other.id).draft.files[0].id,shared.id)
  assert.equal(s.all("SELECT * FROM search WHERE search MATCH 'exclusif'").length,0)
  assert.equal(s.receive(p.id,m),null)
  assert.deepEqual(s.inbox(p.id),[])
  assert.deepEqual(s.all('PRAGMA foreign_key_check'),[])
})

test('un message en attente ou un travail actif empêche la suppression',async t=>{
  const {s,api,a,f}=sample(t)
  s.waiting.add({thread:f.id,target:a.id,text:'plus tard',files:[],refs:[]})
  await assert.rejects(api.removeThread(s.getThread(f.id)),/attente/)
  s.run('DELETE FROM waiting WHERE thread=?',f.id)
  s.begin({key:randomUUID(),thread:f.id,kind:'mission',payload:{target:a.id,options:{}},text:'plan',version:f.version})
  await assert.rejects(api.removeThread(s.getThread(f.id)),/travail/)
})

test('supprimer en arrière-plan conserve les pièces partagées entre messages et permet de recharger',async t=>{
  const {s,api,p,f,workspace}=sample(t)
  const cut=s.message(f.id,'assistant','Point de départ')
  const shared=await workspace.saveBytes(p,'plan.txt',Buffer.from('conservé'))
  const fork=s.fork({thread:f.id,message:cut})
  s.message(fork.id,'user','copie',{files:[shared]})
  s.message(f.id,'user','original',{files:[shared]})
  const meta=api.thread({id:fork.id,forRemoval:true})
  assert.equal(meta.messages,undefined)
  const pending=api.removeThread(meta)
  assert.equal(api.thread({id:f.id}).messages.length,2)
  await pending
  assert.ok(existsSync(join(workspace.dir,shared.id)))
  assert.equal(api.thread({id:fork.id,restoring:true}).missing,true)
  assert.throws(()=>api.thread({id:fork.id}),/introuvable/)
})

test('un ancien refus de placement reste dans le fil avec une indication de reprise sans nouvel envoi',t=>{
  const {s,api,f}=sample(t),key=randomUUID()
  const reason='Aucune combinaison compatible dans le catalogue. Actualisez le sélecteur avant de choisir une autre exécution.'
  s.begin({key,thread:f.id,kind:'mission',payload:{target:f.agent,question:'Suite ?'},text:'Suite ?',version:f.version})
  s.claim(key)
  s.progress(key,'refused',{details:{code:'routing_candidate_unavailable',reason}})
  const receipt=api.receipt({key})
  assert.match(receipt.details.reason,/Récupérer le texte/)
  assert.doesNotMatch(receipt.details.reason,/compatible/)
  assert.equal(s.job(key).details.reason,reason)
  assert.equal(s.thread(f.id).jobs.length,1)
})

test('362 - le retrait conserve le fil qui porte un rappel autorisé ou son reçu non confirmé',async t=>{
  const {s,api,p}=sample(t)
  const owner=s.agent(p.id,{kind:'auto',name:'Durable',lifetime:'persistent'})
  const f=s.newThread(owner.id),schedule=randomUUID()
  s.run('INSERT INTO profile_wake_grants(schedule,profile,thread,stamp,due) VALUES(?,?,?,?,?)',schedule,owner.id,f.id,'empreinte',Math.floor(Date.now()/1000)+3600)
  await assert.rejects(api.removeThread(f),/rappels autorisés/)
  s.run('UPDATE profile_wake_grants SET used=1 WHERE schedule=?',schedule)
  await assert.rejects(api.removeThread(f),/rappels autorisés/)
  assert.equal(s.getThread(f.id).agent,owner.id)
  assert.equal(s.one('SELECT confirmed FROM profile_wake_grants WHERE schedule=?',schedule).confirmed,0)
})

test('les titres du Bureau se réordonnent uniquement entre voisins et gardent leurs agents',t=>{
  const {s,api,p,a,dir}=sample(t)
  const q=s.project(join(dir,'studio')), r=s.project(join(dir,'plans'))
  s.assignBusinessProject(r.id,p.business_project)
  const x=s.group(p.id,{name:'Plans'}),y=s.group(p.id,{name:'Coupes'})
  const sub=s.group(p.id,{name:'Détail',parent:x.id})
  const move=(scope,ids)=>api.reorderTree({section:'headings',scope,ids})
  const tops=[q.business_project,p.business_project]
  const before=s.tree()
  move('root',tops)
  const after=s.tree()
  assert.deepEqual(diffTree(before,after).patch.fields.headingOrder.root,tops)
  assert.deepEqual(headingLists(after).get('root').map(row=>row.id),tops)
  move('repos:'+p.business_project,[r.id,p.id])
  move('groups:'+p.id,[y.id,x.id])
  const order=s.tree().headingOrder
  assert.deepEqual(order.root,tops)
  assert.deepEqual(order['repos:'+p.business_project],[r.id,p.id])
  assert.deepEqual(order['groups:'+p.id],[y.id,x.id])
  assert.throws(()=>move('root',[p.id,q.business_project]))
  assert.throws(()=>move('root',[p.business_project,p.business_project]))
  assert.throws(()=>move('groups:'+p.id,[sub.id,x.id]))
  assert.throws(()=>move('repos:'+p.business_project,[p.id,q.id]))
  assert.throws(()=>move('__proto__',tops))
  assert.deepEqual(s.tree().headingOrder,order)
  assert.equal(s.must('agents',a.id).project,p.id)
  assert.equal(s.must('groups_local',sub.id).parent,x.id)
  assert.equal(s.must('projects',r.id).business_project,p.business_project)
})
