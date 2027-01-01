import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdir,readFile,writeFile,appendFile,rename,symlink} from 'node:fs/promises'
import {join} from 'node:path'
import {stations} from './stations.mjs'
import {localHost} from '../main/bridge.mjs'

async function fixture(t){
  const [desk]=await stations(t,['atelier'])
  await desk.open()
  const {store}=desk,{bridge:b,commands:c}=desk.station.service
  const p=store.editProject(store.project(desk.dir).id,{settings:{bridget:true}})
  const address=randomUUID(),a=store.agent(p.id,{kind:'contact',name:'Équipe',address}),f=store.newThread(a.id)
  const dir=join(b.cacheRoot,'sessions',address)
  await mkdir(dir,{recursive:true,mode:0o700})
  const file=join(dir,'2027-01-01.jsonl')
  let seq=0
  const entry=(event,payload)=>JSON.stringify({v:1,seq:++seq,session_id:'s',ts:Date.now(),event,payload})+'\n'
  const ask=body=>entry('turn_start',{from:'human',body})
  const note=content=>entry('update',{kind:'text',content})
  await writeFile(file,ask('Quel avancement ?')+note('Les vitrines sont prêtes.')+entry('turn_end',{})+
    entry('turn_start',{from:'human',private:true,body:'privé'})+note('interdit')+
    ask('Et la lumière ?')+entry('update',{kind:'reasoning',text:'secret'})+note('Je vérifie.'),{mode:0o600})
  const row={agent_id:address,agent_type:'codex',state:'busy',host:localHost,mode:'cli',connection_id:'active',communication_project:{root:p.root,host:localHost}}
  b.rosterRows=async()=>[row]
  b.read=async(_,args)=>{assert.equal(args[1],'history');return {agent:address,unassigned:true}}
  const read=(extra={})=>c.subagents({id:p.id,contact:a.id,compact:true,...extra})
  return {store,c,b,f,a,row,file,read,note}
}
test('382 session permanente, projection, recherche, suite et révocation',async t=>{
  const {store,c,f,a,row,file,read,note}=await fixture(t)
  const first=await read()
  assert.ok(first.live)
  assert.ok(first.events.some(e=>e.text==='Je vérifie.'))
  assert.doesNotMatch(JSON.stringify(first),/secret|privé|interdit/)
  const hit=await c.findMessages({id:f.id,query:'vitrines'})
  assert.equal(hit.rows.length,1)
  assert.equal(hit.rows[0].terminalSeq,2)
  assert.equal((await c.findMessages({id:f.id,query:'interdit'})).rows.length,0)
  const page=await c.thread({id:f.id,terminal:true})
  assert.equal(page.terminalPage.next,first.next)
  const query={from:first.next,cursor:first.cursor}
  assert.deepEqual((await read(query)).events,[])
  await appendFile(file,note('Essai terminé.'))
  const update=await read(query)
  assert.deepEqual(update.events.map(e=>e.text),['Essai terminé.'])
  assert.equal(store.thread(f.id).messages.length,0)
  row.communication_project.root='/autre'
  assert.equal((await read()).unavailable,true)
  assert.equal((await c.findMessages({id:f.id,query:'vitrines'})).rows.length,0)
  assert.equal(store.tree().agents.filter(r=>r.id===a.id).length,1)
})
test('382 session permanente, le remplacement du fichier ne restitue pas l’ancienne vue',async t=>{
  const {read,file}=await fixture(t)
  const first=await read()
  await rename(file,file+'.archive')
  await symlink(file+'.archive',file)
  await assert.rejects(read({from:first.next,cursor:first.cursor}))
})
test('382 le maître confirme seulement la fiche ouverte, y compris au retour',async t=>{
  const {b,a,row,read,file,note}=await fixture(t)
  let calls=0
  b.rosterRows=async()=>assert.fail('lecture globale superflue')
  b.read=async(_,args)=>{
    assert.equal(args[1],'history')
    calls++
    return {agent:a.address,unassigned:true,terminal_presence:{...row}}
  }
  const first=await read()
  assert.equal(calls,2)
  const q={cursor:first.cursor,from:first.next}
  assert.deepEqual((await read(q)).events,[])
  assert.equal(calls,3)
  await appendFile(file,note('Pose contrôlée'))
  assert.equal((await read(q)).events[0].text,'Pose contrôlée')
  assert.equal(calls,5)
  row.state='dnd'
  assert.equal((await read()).unavailable,true)
})
test('382 la reprise du poste retrouve le curseur sans réémettre le texte',async t=>{
  const {store,b,f,a,row,read,file,note}=await fixture(t)
  const first=await read()
  const restarted=Object.create(b)
  restarted.terminalWatches=new Map()
  t.after(()=>{for(const v of restarted.terminalWatches.values())v.close()})
  await appendFile(file,note('Retour du poste'))
  const query={contact:a.id,compact:true,cursor:first.cursor,from:first.next}
  const page=await restarted.subagents(store.must('projects',f.project),query)
  assert.deepEqual(page.events.map(e=>e.text),['Retour du poste'])
  row.connection_id='nouvelle'
  await assert.rejects(restarted.subagents(store.must('projects',f.project),query))
})
test('382 index des échanges précédents et retrait du fichier',async t=>{
  const {store,c,a,f,read,file}=await fixture(t)
  const recent=Array.from({length:10},(_,i)=>JSON.stringify({v:1,seq:9+i,session_id:'s',ts:Date.now(),event:'turn_start',payload:{from:'human',body:'Suite '+i}})+'\n').join('')
  await appendFile(file,recent)
  const first=await read()
  assert.ok(!first.events.some(e=>e.seq===2))
  const hit=await c.findMessages({id:f.id,query:'vitrines'})
  assert.equal(hit.rows[0].terminalSeq,2)
  assert.ok((await read({aroundSeq:2})).events.some(e=>e.seq===2))
  await rename(file,file+'.archive')
  await writeFile(file,recent,{mode:0o600})
  assert.equal((await c.findMessages({id:f.id,query:'vitrines'})).rows.length,0)
  assert.equal(store.one('SELECT count(*) n FROM terminal_turns WHERE contact=? AND seq=?',a.id,2).n,0)
})
test('382 le signal de changement ne contient ni texte ni adresse de transport',async t=>{
  const {b,a,file,read,note}=await fixture(t)
  const signal=new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(Error('signal absent')),2000)
    t.after(()=>clearTimeout(timer))
    b.emit=msg=>{if(msg.type==='terminal-change')resolve(msg)}
  })
  await read()
  await appendFile(file,note('Essai confidentiel'))
  assert.deepEqual(await signal,{type:'terminal-change',contact:a.id})
})
test('382 révocation entre les deux contrôles, aucune publication',async t=>{
  const {b,store,a,row,read}=await fixture(t)
  let calls=0
  b.read=async()=>({agent:a.address,unassigned:true,terminal_presence:++calls===1?row:null})
  await assert.rejects(read(),/source/)
  assert.equal(store.one('SELECT count(*) n FROM terminal_turns').n,0)
})
test('382 un remplacement de même taille suivi d’un ajout retire le texte devenu privé',async t=>{
  const {read,c,f,file,note}=await fixture(t)
  const first=await read()
  assert.equal((await c.findMessages({id:f.id,query:'vitrines'})).rows.length,1)
  await writeFile(file,(await readFile(file,'utf8')).replace('"from":"human"','"from":"other"')+note('Ajout'))
  await assert.rejects(read({from:first.next,cursor:first.cursor}))
  assert.equal((await c.findMessages({id:f.id,query:'vitrines'})).rows.length,0)
})
test('382 le changement de session retire les anciens résultats et les anciennes commandes',async t=>{
  const {read,c,f,file,store}=await fixture(t)
  const first=await read()
  await appendFile(file,JSON.stringify({v:1,seq:9,session_id:'nouvelle',event:'turn_start',payload:{from:'human',body:'Autre session'}})+'\n')
  await assert.rejects(read({from:first.next,cursor:first.cursor}))
  assert.deepEqual((await read()).events.map(e=>e.text),['Autre session'])
  assert.equal((await c.findMessages({id:f.id,query:'vitrines'})).rows.length,0)
  store.run('UPDATE threads SET archived=1 WHERE id=?',f.id)
  await assert.rejects(read())
})
test('382 un ancien message avec image volumineuse ne bloque ni la vue ni la recherche',async t=>{
  const {read,c,f,file,store}=await fixture(t)
  const large=JSON.stringify({v:1,seq:9,session_id:'s',event:'user_message',
    payload:{from:'human',body:'Comparer les fenêtres',input:['image-reservee'+'a'.repeat(8700000)]}})+'\n'
  await appendFile(file,large)
  const page=await read()
  assert.equal(page.events.at(-1).text,'Comparer les fenêtres')
  assert.ok(JSON.stringify(page).length<5000)
  assert.equal((await c.findMessages({id:f.id,query:'vitrines'})).rows.length,1)
  assert.equal((await c.findMessages({id:f.id,query:'fenêtres'})).rows.length,1)
  assert.equal((await c.findMessages({id:f.id,query:'image-reservee'})).rows.length,0)
  assert.ok(store.one('SELECT sum(length(body)) n FROM terminal_turns').n<5000)
})
