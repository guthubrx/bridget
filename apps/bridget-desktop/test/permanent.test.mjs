import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdir,readFile,writeFile,appendFile,rename,symlink,stat} from 'node:fs/promises'
import {join} from 'node:path'
import {stations} from './stations.mjs'
import {localHost} from '../main/bridge.mjs'

async function fixture(t,remote=false){
  const [desk,peer]=await stations(t,remote?['atelier','maison']:['atelier'])
  await peer?.open()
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
  return {desk,peer,store,c,b,f,a,row,file,read,note}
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

test('384 la première réponse ne retransmet pas les échanges déjà validés',async t=>{
  const {c,f,file,note,row}=await fixture(t)
  const open=terminalResume=>c.thread({id:f.id,terminal:true,terminalResume})
  const first=(await open()).terminalPage
  const mark={cursor:first.cursor,from:first.next}
  const same=(await open(mark)).terminalPage
  assert.deepEqual(same.events,[])
  assert.equal(same.resumeFrom,first.next)
  await appendFile(file,note('Seul ajout'))
  const update=(await open(mark)).terminalPage
  assert.equal(update.sourceId,first.sourceId)
  assert.deepEqual(update.events.map(e=>e.text),['Seul ajout'])
  const invalid=await open({cursor:'inconnu',from:100})
  assert.equal(invalid.terminalPage?.resumeFrom,undefined)
  row.communication_project.root='/autre'
  const refused=await open(mark)
  assert.doesNotMatch(JSON.stringify(refused),/Seul ajout|vitrines/)
})

test('384 une lecture en direct attend le signal et valide encore les droits avant remise',async t=>{
  const {read,b,file,note,row}=await fixture(t)
  const first=await read()
  assert.ok(first.watch)
  const follow=page=>read({cursor:page.cursor,from:page.next,watch:page.watch})
  const view=[...b.terminalWatches.values()][0]
  const wait=t.mock.method(view,'wait')
  const pending=follow(first)
  assert.equal(wait.mock.calls.length,1)
  assert.ok(wait.mock.calls[0].result instanceof Promise)
  await appendFile(file,note('Depuis iTerm'))
  const update=await pending
  assert.deepEqual(update.events.map(e=>e.text),['Depuis iTerm'])
  const second=follow(update)
  row.communication_project.root='/autre'
  await appendFile(file,note('Caché'))
  assert.equal((await second).unavailable,true)
  for(const w of b.terminalWatches.values())w.close()
})

test('384 la session ACP locale du projet suit le même fil uniquement avec une attestation',async t=>{
  const {b,a,row,read}=await fixture(t)
  Object.assign(row,{mode:'acp',transport:'acp',agent_type:'antigravity-mac',display_name:'Atelier'})
  b.read=async()=>({agent:a.address,unassigned:true,terminal_presence:row})
  const p=b.store.must('projects',a.project)
  const list=()=>b.terminalNames(p,null,0)
  assert.equal((await list())[0]?.project,p.id)
  assert.ok((await read()).events.some(e=>e.text==='Je vérifie.'))
  for(const change of [{host:'ailleurs'},{communication_project:null},{transport:'t3code'},
    {communication_project:{root:'/ailleurs',host:localHost}},{connection_id:''}]){
    const original={...row}
    Object.assign(row,change)
    assert.equal((await list()).length,0)
    assert.equal((await read()).unavailable,true)
    Object.assign(row,original)
  }
})

test('384 la suite reste légère pour trois profils et deux postes de test',async t=>{
  const {desk,peer,a,b,row,f,file,note}=await fixture(t,true)
  b.read=async()=>({agent:a.address,unassigned:true,terminal_presence:row})
  for(let i=0;i<6;i++)await appendFile(file,note('Essai contrôlé '+i+' '+'w'.repeat(1600)))
  const trials=process.env.BRIDGET_MESURE==='1'?20:1
  const profiles=[['codex','cli','codex_app_server'],['claude','cli','claude_stream_json'],['antigravity-mac','acp','acp']]
  for(const [agent_type,mode,transport] of profiles){
    Object.assign(row,{agent_type,mode,transport,connection_id:randomUUID()})
    const local=b.store.agent(a.project,{kind:'local',name:agent_type})
    const fromDesk=b.store.newThread(local.id)
    b.store.message(fromDesk.id,'assistant','Essai contrôlé')
    for(const client of [desk,peer]){
      const open=(id,terminalResume)=>client.call('thread',{id,terminal:true,waitingOffset:0,compactEvents:true,terminalResume},desk.id)
      const first=await open(f.id)
      assert.ok(first.terminalPage.live)
      const mark={cursor:first.terminalPage.cursor,from:first.terminalPage.next}
      for(const [name,id,resume] of [['bureau',fromDesk.id],['terminal',f.id],['suite',f.id,mark]]){
        const times=[],sizes=[]
        for(let i=0;i<trials;i++){
          const start=performance.now(),reply=await open(id,resume)
          times.push(performance.now()-start)
          sizes.push(Buffer.byteLength(JSON.stringify(reply)))
          if(resume){
            assert.deepEqual(reply.terminalPage.events,[])
            assert.ok(sizes.at(-1)<Buffer.byteLength(JSON.stringify(first))/2)
          }else if(id===f.id)assert.ok(reply.terminalPage.events.length>0)
          else assert.equal(reply.messages[0].body,'Essai contrôlé')
        }
        times.sort((a,b)=>a-b)
        if(trials===20)t.diagnostic([agent_type,client.id,name,times[9].toFixed(2),times[18].toFixed(2),Math.max(...sizes)].join(' '))
      }
    }
  }
})

test('384 le suivi saturé revient au rythme normal et ne retient pas une autre lecture',async t=>{
  const {read,b}=await fixture(t)
  const first=await read()
  const view=[...b.terminalWatches.values()][0]
  const calls=Array.from({length:8},()=>view.wait(view.version))
  try{
    const reply=await read({cursor:first.cursor,from:first.next,watch:first.watch})
    assert.equal(reply.watch,undefined)
    assert.equal(reply.next,first.next)
    assert.deepEqual(reply.events,[])
  }finally{view.close();await Promise.all(calls)}
})

test('le changement de jour ne fait pas rejouer le trafic des agents entre deux échanges',async t=>{
  const {file,read,row,b,a}=await fixture(t)
  let seq=8,calls=0
  b.read=async(_,args)=>{
    assert.equal(args[1],'history','aucune relecture par extraits')
    calls++
    return {agent:a.address,unassigned:true,terminal_presence:{...row}}
  }
  const line=(event,payload)=>JSON.stringify({v:1,seq:++seq,session_id:'s',ts:Date.now(),event,payload})+'\n'
  const ask=(body,from='human')=>line('turn_start',{from,body})
  const note=content=>line('update',{kind:'text',content})
  const end=()=>line('turn_end',{})
  let text=end()
  for(let i=0;i<16;i++)text+=ask('Question '+i)+note('Réponse '+i)+end()
  const traffic=()=>ask('privé','bridget')+note('interdit'.repeat(65))+end()
  await appendFile(file,text+Array.from({length:3000},traffic).join(''))
  const next=file.replace('01.jsonl','02.jsonl')
  await writeFile(next,Array.from({length:5000},traffic).join(''),{mode:0o600})
  const page=await read()
  assert.equal(page.live,true)
  assert.equal(page.more,false)
  assert.equal(page.next,seq+1)
  assert.ok(page.events.filter(e=>e.type==='question').length>=6)
  assert.ok(page.events.some(e=>e.text==='Réponse 15'))
  assert.doesNotMatch(JSON.stringify(page),/interdit|privé/)
  assert.ok(calls<=2)
  const older=await read({cursor:page.earlier,from:1})
  assert.ok(older.events.length&&older.events.at(-1).seq<page.events[0].seq)
  await appendFile(next,ask('Retour')+note('Suite'))
  const delta=await read({cursor:page.cursor,from:page.next})
  assert.deepEqual(delta.events.map(e=>e.text),['Retour','Suite'])
  await writeFile(next.replace('02.jsonl','03.jsonl'),note('Fin')+end(),{mode:0o600})
  const last=await read({cursor:delta.cursor,from:delta.next})
  assert.deepEqual(last.events.map(e=>e.text),['Fin'])
  assert.equal(last.more,false)
  row.state='dnd'
  assert.equal((await read({cursor:last.cursor,from:last.next})).unavailable,true)
})

test('Une même fiche garde les versions successives du terminal, après reprise et en recherche',async t=>{
  const {read,c,f,file,row}=await fixture(t)
  const versions=Array.from({length:14},()=>randomUUID())
  const lines=versions.map((session_id,i)=>JSON.stringify({v:1,seq:i+1,session_id,event:'turn_start',
    payload:{from:'human',body:'Version numéro '+i}})+'\n')
  await writeFile(file,lines[0])
  let page=await read()
  const scope=page.sourceId
  await appendFile(file,lines.slice(1,4).join(''))
  page=await read({cursor:page.cursor,from:page.next})
  assert.deepEqual(page.events.map(e=>e.seq),[2,3,4])
  for(const [i,line] of lines.entries()){
    if(i<4)continue
    await appendFile(file,line)
    page=await read({cursor:page.cursor,from:page.next})
    assert.equal(page.sourceId,scope)
    assert.deepEqual(page.events.map(e=>e.seq),[i+1])
  }
  row.connection_id='reprise'
  page=await read()
  assert.deepEqual(page.events.map(e=>e.seq),[5,6,7,8,9,10,11,12,13,14])
  const prior=await read({cursor:page.earlier,from:1})
  assert.deepEqual(prior.events.map(e=>e.seq),[1,2,3,4])
  assert.equal((await c.findMessages({id:f.id,query:'Version numéro 0'})).rows.length,1)
  row.communication_project.root='/autre'
  assert.equal((await read()).unavailable,true)
})

test('Un terminal libre conserve les changements successifs du même dossier et les isole si le dossier change',async t=>{
  const {read,c,f,file,row,b,store,desk}=await fixture(t)
  const p=store.must('projects',f.project)
  store.editProject(p.id,{settings:{...p.settings,terminalSpace:true,readOnly:true}})
  delete row.communication_project
  const local={root:desk.dir,instance:randomUUID()}
  b.localTerminal=async()=>local
  const lines=Array.from({length:3},(_,i)=>JSON.stringify({v:1,seq:i+1,session_id:randomUUID(),
    event:'turn_start',payload:{from:'human',body:'Version libre '+i}})+'\n')
  await writeFile(file,lines[0])
  const first=await read()
  await appendFile(file,lines.slice(1).join(''))
  assert.deepEqual((await read({cursor:first.cursor,from:first.next})).events.map(e=>e.seq),[2,3])
  assert.deepEqual((await read()).events.map(e=>e.seq),[1,2,3])
  assert.equal((await c.findMessages({id:f.id,query:'Version libre 0'})).rows.length,1)
  local.root=join(desk.dir,'autre')
  assert.deepEqual((await read()).events.map(e=>e.seq),[3])
  assert.equal((await c.findMessages({id:f.id,query:'Version libre 0'})).rows.length,0)
})

test('Un complément local vérifié reste lisible une fois, sans déplacer les commandes du journal',async t=>{
  const {read,c,f,file,a,store}=await fixture(t)
  const session_id=randomUUID(),turn=randomUUID()
  const line=(seq,text)=>JSON.stringify({v:1,seq,session_id,event:'turn_start',payload:{from:'human',provider_turn_id:turn,body:text}})+'\n'
  const first=line(1,'Avant')
  await writeFile(file,first+line(2,'Après'))
  const s=await stat(file)
  const p=store.must('projects',a.project)
  const data={version:1,address:a.address,project:p.identity,root:p.root,session:session_id,turn,
    after:1,fileId:[s.dev,s.ino,s.birthtimeMs].join('/'),offset:Buffer.byteLength(first),
    turns:[{question:'Manque',answer:'Retrouvé',start:1000,end:2000}]}
  const path=join(file,'..','recovered.json')
  await writeFile(path,JSON.stringify(data),{mode:0o600})
  const page=await read()
  assert.deepEqual(page.events.map(e=>e.text),['Avant','Manque','Retrouvé','Après'])
  assert.deepEqual(page.events.map(e=>e.seq),[1,2,3,4])
  await appendFile(file,line(3,'Suite'))
  const delta=await read({cursor:page.cursor,from:page.next})
  assert.deepEqual(delta.events.map(e=>e.seq),[5])
  assert.equal((await c.findMessages({id:f.id,query:'Retrouvé'})).rows.length,1)
  await writeFile(path,JSON.stringify({...data,turn:randomUUID()}))
  assert.deepEqual((await read()).events.map(e=>e.text),['Avant','Après','Suite'])
})

test('Une grosse ligne reste visible après plusieurs pages remontées depuis la fin du journal',async t=>{
  const {read,file}=await fixture(t)
  const messages=Array.from({length:14},(_,i)=>JSON.stringify({v:1,seq:i+1,session_id:'s',event:'turn_start',
    payload:{from:'human',body:'Demande '+i,input:i===0?'x'.repeat(2500000):i===1?'x'.repeat(15000000):''}})+'\n')
  await writeFile(file,messages.join(''))
  let page=await read()
  const questions=[]
  for(let n=0;n<6;n++){
    questions.unshift(...page.events.map(e=>e.seq))
    if(!page.earlier)break
    page=await read({cursor:page.earlier,from:1})
  }
  assert.deepEqual(questions,messages.map((_,i)=>i+1))
})

test('le terminal rattaché restitue les sollicitations et les écrits de l’agent, en direct et en recherche',async t=>{
  const {a,c,f,file,read}=await fixture(t)
  const first=await read()
  let seq=first.next
  const group=randomUUID(),notice='thread-notice:'+group+':'+a.address+':238'
  const line=(event,payload,message_id=notice)=>JSON.stringify({v:1,seq:seq++,session_id:'s',ts:Date.now(),message_id,event,payload})+'\n'
  const start=(body,id,flags)=>line('turn_start',{from:'bridget',body,...flags},id)
  const text=(content,id)=>line('update',{kind:'text',content},id)
  const end=id=>line('turn_end',{stop_reason:'completed'},id)
  const follow=page=>read({from:page.next,cursor:page.cursor})
  const command="cat 'site3d-banc-mesures-20270101-Ak2poPgQ/11-T1-2027-01-02-inventaire-0aa1ff11.json'"
  const prompt='Fil Bridget "La visite" '+group+" jusqu'à 238. bridget_thread : read puis ack(receipt) /tmp/inventaire-boutiques-20270101-Ak2poP/POINT.md"
  await appendFile(file,start(prompt)+
    line('prompt_dispatched',{})+line('update',{kind:'commentary',text:'Je compare les rues.'})+
    line('update',{kind:'command',status:'completed',text:command,output_tail:'sortie du test'})+
    line('reasoning',{content:'nonpubliable'})+text('Les façades '))
  const live=await follow(first)
  assert.equal(live.state,'working')
  assert.deepEqual(live.events.map(e=>e.text),[prompt,'Je compare les rues.','Lecture de données','Les façades '])
  assert.equal(live.events[0].label,'Fil partagé')
  assert.doesNotMatch(JSON.stringify(live),/nonpubliable|site3d-banc/)
  const detail=live.events[2].detailRef
  assert.ok(detail)
  const result=await read({detail})
  assert.equal(result.input,command)
  assert.equal(result.output,'sortie du test')
  assert.match(result.notice,/Fin de la sortie/)
  const wake='wake:'+randomUUID()+':123'
  const direct='mcp-1-b-2'
  await appendFile(file,text('sont documentées.')+end()+
    start('[Agent Bridget @A'+'1'.repeat(41)+'] Agis si demandé, sans accusé. Réponse via bridget_send.\nAs-tu le plan ?',direct)+
    line('assistant',{text:'Oui, le plan est prêt.'},direct)+end(direct)+
    start('[Message Bridget : '+JSON.stringify({from:'bridget',id:wake,reply:false})+']\nRéveil programmé par '+a.address+
      '\nVérifier le plan.\n\n[Réponse Bridget]\nPas d’accusé de réception.',wake)+text('Vérification terminée.',wake)+end(wake))
  const next=await follow(live)
  assert.deepEqual(next.events.map(e=>e.label||e.text),['sont documentées.','Tour terminé',
    'Sollicitation Bridget','Oui, le plan est prêt.','Tour terminé',
    'Réveil programmé','Vérification terminée.','Tour terminé'])
  assert.match(next.events[2].text,/bridget_send.*\nAs-tu le plan/)
  assert.match(next.events[5].text,/Vérifier le plan.*\n\n\[Réponse Bridget\]/)
  const again=await read()
  assert.equal(again.events.filter(e=>e.text==='Les façades sont documentées.').length,1)
  assert.equal((await c.findMessages({id:f.id,query:'documentées'})).rows.length,1)
  await appendFile(file,start('nonpubliable',notice,{private:true})+text('nonpubliable')+end()+
    start('nonpubliable',notice,{expired:true})+text('nonpubliable')+end()+
    start('password=site3d-banc-mesures-20270101-Ak2poPgQ')+text('nonpubliable','autre')+text('nonpubliable')+end()+
    start('Valide')+line('update',{kind:'text',private:true,content:'nonpubliable'})+text('nonpubliable')+end()+
    start('nonpubliable',notice.replace(a.address,randomUUID()))+text('nonpubliable')+end())
  const filtered=await follow(again)
  assert.doesNotMatch(JSON.stringify(filtered),/nonpubliable/)
  assert.equal(filtered.events[0].text,'password=[secret masqué]')
  assert.equal((await c.findMessages({id:f.id,query:'nonpubliable'})).rows.length,0)
})
