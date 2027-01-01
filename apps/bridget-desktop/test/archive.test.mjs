import test from 'node:test'
import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mkdtempSync, rmSync, writeFileSync, symlinkSync } from 'node:fs'
import { Store } from '../main/store.mjs'
import { Workspace } from '../main/workspace.mjs'
import { Archive } from '../main/archive.mjs'
import { digest } from '../main/history.mjs'

import {prefix,archiveSample} from './archive-sample.mjs'

function sample(t){
  const dir=mkdtempSync(join(tmpdir(),'historique-'))
  const {source,db,ids,path,file,thread,turn,user,final}=archiveSample(dir)
  const s=new Store(':memory:'),p=s.project('/atelier')
  const wk=new Workspace(s,join(dir,'files'))
  const archive=new Archive({store:s,workspace:wk,source,identify:async keys=>keys.map(k=>ids[k])})
  t.after(()=>{db.close();s.close();rmSync(dir,{recursive:true,force:true})})
  return {s,p,db,archive,ids,path,wk,file,thread,turn,user,final}
}

test('380 - seul le doublon exact d’un original conservé laisse place à une référence dans les étapes',async t=>{
  const {s,p,archive,ids,db,wk,turn,path,final}=sample(t)
  const image=path+'.png'
  const bytes=Buffer.alloc(64000,37)
  bytes.writeUInt32BE(0x89504e47)
  writeFileSync(image,bytes)
  const raw=bytes.toString('base64')
  const uri='data:image/png;base64,'+raw
  const other='data:image/png;base64,'+Buffer.alloc(bytes.length,5).toString('base64')
  const link='https://roadmap.cartae.app/#exemple/connaissances/piece:'+digest(bytes)
  const view={type:'dynamic_tool',toolName:'view_image',viewedImagePath:image}
  turn('a',3,[{...view,output:{content:[{type:'image',data:raw},{type:'text',text:link}]}},
    {...view,output:uri},{...view,output:other},{...view,viewedImagePath:image+'.absente.png',output:uri},final])
  db.prepare('UPDATE '+prefix+'runs SET completed_at=? WHERE run_id=?').run(new Date().toISOString(),'a3')
  const {threads:[{id}]}=await archive.import({project:p.id,addresses:[ids.a]})
  const rows=s.history.steps({id,turn:'t3:a3'}).rows
  const outputs=rows.map(({id:event})=>s.history.detail({id,event}).output)
  assert.ok(outputs[0].length<512&&outputs[0].includes(link)&&outputs[0].includes(digest(bytes)))
  assert.ok(outputs[1].length<200&&outputs[1].includes(digest(bytes)))
  assert.equal(outputs[2],other)
  assert.equal(outputs[3],uri)
  assert.ok(db.prepare('SELECT payload_json FROM '+prefix+'turn_items WHERE turn_item_id=?').get('a3-0').payload_json.includes(raw))
  const files=s.all('SELECT DISTINCT file FROM step_images WHERE thread=?',id)
  assert.equal(files.length,1)
  rmSync(image)
  assert.deepEqual((await wk.pieceBinary(p,files[0].file)).bytes,bytes)
  writeFileSync(join(wk.dir,files[0].file),Buffer.alloc(bytes.length))
  await assert.rejects(wk.pieceBinary(p,files[0].file),/modifiée/)
})

test('380 - une référence importée vérifie la taille, l’empreinte et le fichier du projet à chaque réemploi',async t=>{
  const {p,wk,archive,path,file}=sample(t)
  const bytes=Buffer.from('89504e470d0a1a0a0000000d49484452','hex')
  writeFileSync(path,bytes)
  const ref={...file,name:'Image.png',mimeType:'image/png',sizeBytes:bytes.length,sha256:digest(bytes)}
  const wrong={...ref,sha256:'0'.repeat(64)}
  assert.equal((await archive.piece(p,wrong)).missing,true)
  const saved=await archive.piece(p,ref)
  assert.ok(saved.id)
  assert.equal((await archive.piece(p,wrong)).missing,true)
  assert.equal((await archive.piece(p,{...ref,sizeBytes:1})).missing,true)
  writeFileSync(join(wk.dir,saved.id),Buffer.alloc(bytes.length))
  assert.equal((await archive.piece(p,ref)).missing,true)
})

test('même nom, autre projet, bifurcation, brouillon et rejeu',async t=>{
  const {s,p,archive,ids,wk}=sample(t)
  const fake=s.agent(p.id,{name:'Pilote',kind:'auto'})
  const f0=s.newThread(fake.id)
  const real=s.agent(p.id,{name:'Alias conservé',kind:'contact',address:ids.b})
  const f=s.newThread(real.id,'Titre conservé')
  s.draft(f.id,0,{text:'Ne pas envoyer',files:[]})
  const list=await archive.list({project:p.id})
  assert.deepEqual(list.rows.map(x=>x.address).sort(),[ids.a,ids.b].sort())
  assert.equal(list.rows.find(x=>x.address===ids.b).existing,real.id)
  const q={project:p.id,addresses:[ids.b]}
  const result=await archive.import(q)
  assert.equal(result.threads[0].id,f.id)
  assert.equal(result.messages,4)
  const row=s.thread(f.id)
  assert.equal(row.draft.text,'Ne pas envoyer')
  assert.equal(row.version,1)
  assert.equal(row.title,'Titre conservé')
  assert.equal(s.must('agents',real.id).name,'Alias conservé')
  assert.deepEqual(row.messages.map(m=>m.body),['Question initiale','Réponse complète','Question suivante','Réponse complète'])
  assert.equal((await wk.piece(p,row.messages[0].files[0].id)).text,'PLAN')
  const steps=s.history.steps({id:f.id,turn:row.messages[1].meta.turn})
  assert.equal(steps.rows.length,2)
  assert.equal(s.history.detail({id:f.id,event:steps.rows[1].id}).output.slice(-3),'xyz')
  assert.throws(()=>s.history.detail({id:f0.id,event:steps.rows[1].id}))
  assert.equal(s.thread(f0.id).messages.length,0)
  assert.equal(s.list({query:'initiale'}).rows[0].id,f.id)
  assert.equal((await archive.import(q)).messages,0)
  assert.equal(s.one('select count(*) as n from files').n,1)
  assert.equal(s.one('select count(*) as n from jobs').n,0)
  assert.equal((await archive.list({project:p.id,archived:true})).rows[0].address,ids.c)
  await archive.import({project:p.id,addresses:[ids.c],archived:true})
  const copy=s.list({archived:true}).rows[0]
  assert.deepEqual(s.thread(copy.id).messages.map(m=>m.body),['Question initiale','Réponse complète'])
  assert.equal(s.thread(copy.id).messages[0].files[0].id,row.messages[0].files[0].id)
})

test('absence de pièce et lien symbolique signalés, réparation sans doublon',async t=>{
  const {archive,p,ids,path,s}=sample(t)
  const q={project:p.id,addresses:[ids.a]}
  rmSync(path)
  symlinkSync(process.execPath,path)
  const r=await archive.import(q)
  const id=r.threads[0].id
  assert.equal(r.missing,1)
  assert.equal(s.thread(id).messages[0].files[0].missing,true)
  rmSync(path)
  writeFileSync(path,'PLAN')
  assert.equal((await archive.import(q)).messages,0)
  assert.ok(s.thread(id).messages[0].files[0].id)
  assert.equal(s.thread(id).messages.length,3)
})

test('interruption et reprise, une source disparue ne retire rien',async t=>{
  const {archive,p,ids,s,db}=sample(t)
  const q={project:p.id,addresses:[ids.a]}
  await assert.rejects(archive.import(q,()=>{throw Error('interruption')}),/interruption/)
  await archive.import(q)
  assert.equal(s.one('select count(*) as n from messages').n,3)
  db.exec('DROP TABLE '+prefix+'runs')
  await assert.rejects(archive.import(q))
  assert.equal(s.one('select count(*) as n from messages').n,3)
})

test('un contact ajouté sans classement reçoit le groupe et le titre une fois, sans créer un autre fil',async t=>{
  const {s,p,archive,ids,db}=sample(t)
  db.exec("UPDATE "+prefix+"threads SET title='★ Pilote' WHERE thread_id='a'")
  const a=s.agent(p.id,{kind:'contact',name:'★ Pilote',address:ids.a})
  const f=s.newThread(a.id)
  const q={project:p.id,addresses:[ids.a]}
  await archive.import(q)
  const contact=s.must('agents',a.id)
  assert.equal(contact.pilot,true)
  assert.equal(s.must('groups_local',contact.groupId).name,'Plans')
  assert.equal(s.thread(f.id).title,'★ Pilote')
  s.agent(p.id,{id:a.id,groupId:null,pilot:false})
  await archive.import(q)
  assert.equal(s.must('agents',a.id).groupId,null)
  assert.equal(s.must('agents',a.id).pilot,false)
})

test('la réponse finale remplace le repère provisoire sans doubler une étape',async t=>{
  const {s,p,archive,ids,db,turn,final}=sample(t)
  turn('a',3,[{type:'command_execution',input:'lire',output:'ok'}],'running')
  const q={project:p.id,addresses:[ids.a]}
  const first=await archive.import(q)
  const id=first.threads[0].id
  assert.equal(s.thread(id).messages.at(-1).role,'event')
  db.exec("UPDATE "+prefix+"runs SET status='completed' WHERE run_id='a3'")
  const when=new Date(1600000031000).toISOString()
  db.prepare('INSERT INTO '+prefix+'turn_items VALUES(?,?,?,?,?,?,?,?,?)')
    .run('a3-1','a','a3',1,final.type,'completed',when,JSON.stringify({...final,startedAt:when}),0)
  await archive.import(q)
  const after=s.thread(id)
  assert.equal(after.messages.length,4)
  assert.equal(after.messages.at(-1).meta.steps,1)
  assert.equal(after.messages.at(-1).role,'assistant')
})

test('un point d’étape en cours ne reste pas comme seconde réponse, les demandes privées n’ont aucun contenu',async t=>{
  const {s,p,archive,ids,db,turn,final}=sample(t)
  turn('a',4,[{type:'assistant_message',text:'Je vérifie.',messageId:'début'},
    {type:'secret_request',title:'interdit',input:'hors périmètre',text:'non publiable'},
    {type:'thread_created',title:'Conversation ouverte'}],'running')
  const q={project:p.id,addresses:[ids.a]}
  const first=await archive.import(q)
  const id=first.threads[0].id
  db.exec("UPDATE "+prefix+"runs SET status='completed' WHERE run_id='a4'")
  const when=new Date(1600000044000).toISOString()
  db.prepare('INSERT INTO '+prefix+'turn_items VALUES(?,?,?,?,?,?,?,?,?)')
    .run('a4-4','a','a4',4,final.type,'completed',when,JSON.stringify({...final,startedAt:when}),0)
  await archive.import(q)
  const after=s.thread(id)
  assert.equal(after.messages.length,4)
  const last=after.messages.at(-1)
  assert.equal(last.meta.steps,3)
  const steps=s.history.steps({id,turn:last.meta.turn}).rows
  const secret=steps.find(r=>r.kind==='secret_request')
  assert.equal(secret.label,'')
  assert.deepEqual(s.history.detail({id,event:secret.id}),{next:null})
  assert.equal(steps.filter(r=>r.kind==='assistant_message').length,1)
  assert.equal(s.history.find({id,query:'vérifie'}).rows.length,0)
})

test('un même outil hérité dans trois conversations garde une seule sortie et trois provenances',async t=>{
  const {s,p,archive,ids}=sample(t)
  const q={project:p.id,addresses:[ids.a,ids.b]}
  await archive.import(q)
  await archive.import({...q,addresses:[ids.c],archived:true})
  const occurrences=s.all("select id,thread,detail from steps where kind='command_execution'")
  assert.equal(occurrences.length,3)
  assert.equal(s.one('select count(*) n from outputs').n,2)
  assert.equal(s.one('select count(*) n from files').n,1)
  for(const entry of occurrences)assert.equal(s.history.detail({id:entry.thread,event:entry.id}).output.length,22003)
  const row=occurrences[0]
  s.run('delete from steps where id=?',row.id)
  assert.equal(s.one('select count(*) n from outputs').n,2)
  s.run("delete from steps where kind='command_execution'")
  assert.equal(s.one('select count(*) n from outputs').n,1)
})

test('une consigne reçue en cours de travail garde les phrases de part et d’autre après synchronisation',async t=>{
  const {s,p,db,archive,ids,turn,user,final}=sample(t)
  const instruction={...user,creationSource:'mcp',text:'Précision'}
  const note={...final,phase:'commentary'}
  turn('a',3,[user,{...note,text:'Avant.'},instruction,{...note,text:'Après.'}],'running')
  db.prepare('UPDATE '+prefix+'runs SET completed_at=NULL WHERE run_id=?').run('a3')
  const q={project:p.id,addresses:[ids.a]}
  const {threads:[{id}]}=await archive.import(q)
  const fragments=()=>s.thread(id).messages.filter(m=>m.meta.turn==='t3:a3').map(m=>m.meta.story?.map(b=>b.text))
  assert.deepEqual(fragments(),[['Avant.'],['Après.']])
  await archive.import(q)
  assert.deepEqual(fragments(),[['Avant.'],['Après.']])
})
