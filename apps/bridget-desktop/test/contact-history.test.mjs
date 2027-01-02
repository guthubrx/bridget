import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID as id} from 'node:crypto'
import {Bridge,localHost} from '../main/bridge.mjs'

function fixture(){
  const p={id:id(),identity:id(),root:'/projet'},contact=id(),child=id(),owner=id(),task=id()
  const a={id:contact,kind:'contact',project:p.id,address:child}
  const b=new Bridge({store:{must:t=>t==='projects'?p:a}})
  b.assert=()=>{}
  const legacy=()=>{throw Object.assign(Error('Commande inconnue',{cause:Error('usage: bridget task')}),{code:'invalid_arguments'})}
  const row={child,owner,task_id:task,state:'result_available'}
  const page={agent:child,owner,task_id:task,message_id:'demande',references:['demande'],round:1,
    question:'Consigne',answer:'Réponse',journal:{agent:child,task_id:task,entries:[
      {message_id:'demande',event:'update',payload:{kind:'text',content:'Étape'}},
      {message_id:'privé',event:'update',payload:{kind:'text',content:'Autre mission'}}],
      next_seq:3,notices:['excerpt_limit: suite']}}
  const calls=[]
  b.read=async(project,args)=>{
    assert.equal(project,p)
    if(args[1]==='history')return legacy()
    calls.push(args)
    if(args[1]==='list')return {items:[row]}
    assert.deepEqual(args,['task','journal',task,owner,child,args[5],'--json'])
    return page
  }
  return {a,p,b,row,page,calls,legacy,read:(extra={})=>b.subagents(p,{contact,...extra})}
}
test('une fiche enregistrée sans projet annoncé retrouve la mission close, y compris au-delà de la première page',async()=>{
  const {read,calls,page}=fixture()
  const data=await read({address:id()})
  assert.equal(data.answer,'Réponse')
  assert.equal(data.question,'Consigne')
  assert.deepEqual(data.events.map(e=>e.text),['Étape'])
  assert.equal(data.more,true)
  page.journal={...page.journal,entries:[],complete:true,notices:[],next_seq:4}
  const end=await read({from:data.next,cursor:data.cursor})
  assert.equal(end.more,false)
  assert.deepEqual(calls.map(c=>c[1]),['list','journal','journal'])
  assert.equal(calls.at(-1)[5],'3')
})
test('la relecture interdit tout changement de projet, d’adresse, de mission ou de ronde',async()=>{
  for(const key of ['project','address','task','round','owner','message']){
    const {read,a,page}=fixture()
    const {cursor,next}=await read()
    if(key==='project')a.project=id()
    if(key==='address')a.address=id()
    if(key==='task')page.journal.task_id=id()
    if(key==='round')page.round++
    if(key==='owner')page.owner=id()
    if(key==='message')page.message_id=id()
    await assert.rejects(read({from:next,cursor}))
  }
})
test('aucune ouverture par nom, adresse fournie ou réponse ambiguë',async()=>{
  const {b,read,row,legacy}=fixture()
  b.read=async(_,args)=>{
    if(args[1]==='history')return legacy()
    assert.equal(args[1],'list')
    return {items:[row,{...row,task_id:id()}]}
  }
  await assert.rejects(read(),/plusieurs missions/i)
  await assert.rejects(read({from:2,cursor:id()}))
})
test('un terminal du projet expose le texte des échanges, jamais les sorties ni la réflexion privée',async()=>{
  const {b,read,p,a}=fixture()
  const present={agent_id:a.address,communication_project:{root:p.root,host:localHost},mode:'cli',state:'busy',host:localHost,transport:'unix',connection_id:'active'}
  b.rosterRows=async()=>[present]
  b.read=async(_,args)=>args[1]==='history'?{agent:a.address,unassigned:true}:{agent:a.address,complete:true,entries:[
    {seq:1,event:'turn_start',payload:{from:'human',body:'Bonjour'}},
    {seq:2,event:'update',payload:{kind:'reasoning',text:'privé'}},
    {seq:3,event:'update',payload:{kind:'text',content:'Oui'}},
    {seq:4,event:'update',payload:{kind:'command',output:'privé'}},
    {seq:5,event:'turn_start',payload:{from:id(),body:'privé'}},
    {seq:6,event:'update',payload:{kind:'text',content:'privé'}},
    {seq:7,event:'turn_start',payload:{from:'humain',body:'Encore ?'}},
    {seq:8,event:'prompt_dispatched',payload:{from:'humain'}},
    {seq:9,event:'update',payload:{kind:'text',content:'Bien reçu'}},
    {seq:10,event:'turn_start',payload:{from:'humain',private:true,body:'privé'}},
    {seq:11,event:'update',payload:{kind:'text',content:'privé'}}
  ]}
  const r=await read()
  assert.deepEqual(r.events.map(e=>e.text),['Bonjour','Oui','Encore ?','Bien reçu'])
  present.communication_project.root='/autre'
  assert.equal((await read()).unavailable,true)
})
test('une mission ancienne ou en cours se lit par son adresse sans parcourir le répertoire global',async()=>{
  for(const closed of [true,false]){
    const {b,read,page,a}=fixture()
    let count=0
    b.read=async(_,args)=>{
      assert.deepEqual(args,['task','history',a.address,count++?'3':'1','--json'])
      return {...page,closed,machine:'atelier'}
    }
    const start=await read()
    assert.equal(start.machine,'atelier')
    assert.equal(start.closed,closed)
    assert.equal(start.answer,'Réponse')
    page.owner=id()
    await assert.rejects(read({from:start.next,cursor:start.cursor}))
    assert.equal(count,2)
  }
})
test('un refus ne permet ni recherche globale ni accès au journal brut',async()=>{
  const {b,read}=fixture()
  const calls=[]
  b.read=async(_,args)=>{calls.push(args[1]);throw Error('refus du service')}
  await assert.rejects(read(),/refus du service/)
  assert.deepEqual(calls,['history'])
})

test('les heures et le tour humain suivent la pagination sans lire une autre session du terminal',async()=>{
  const {b,read,p,a}=fixture()
  b.rosterRows=async()=>[{agent_id:a.address,communication_project:{root:p.root,host:localHost},
    mode:'cli',state:'busy',host:localHost,transport:'unix',connection_id:'active'}]
  b.read=async(_,args)=>{
    if(args[1]==='history')return {agent:a.address,unassigned:true}
    if(args[3]==='1')return {agent:a.address,next_seq:2,notices:['excerpt_limit: suite'],entries:[
      {seq:1,ts:'2026-12-29T13:00:00Z',session_id:'a',message_id:'question',event:'turn_start',payload:{from:'human',body:'Question'}}
    ]}
    return {agent:a.address,complete:true,entries:[
      {seq:2,ts:1798549201,session_id:'a',message_id:'réponse',event:'update',payload:{kind:'text',text:'Une '}},
      {seq:3,ts:1798549202,session_id:'a',message_id:'réponse',event:'update',payload:{kind:'text',text:'réponse'}},
      {seq:4,session_id:'b',event:'update',payload:{kind:'text',text:'autre session'}},
      {seq:5,session_id:'b',event:'turn_start',payload:{from:'human',body:'Autre question'}},
      {seq:6,session_id:'b',event:'prompt_dispatched',payload:{from:'agent'}},
      {seq:7,session_id:'b',event:'update',payload:{kind:'text',text:'autre destinataire'}}
    ]}
  }
  const first=await read()
  const second=await read({cursor:first.cursor,from:first.next})
  assert.deepEqual(second.events.map(e=>e.text),['Une réponse','Autre question'])
  assert.equal(first.events[0].time,Date.parse('2026-12-29T13:00:00Z'))
  assert.equal(second.events[0].time,1798549201000)
})

test('terminal local sans annonce : lecture liée au dossier réel, suivi puis changement de connexion',async()=>{
  const {b,read,a,p}=fixture()
  const row={agent_id:a.address,connection_id:id(),mode:'cli',state:'busy',host:localHost,agent_type:'codex'}
  b.rosterRows=async()=>[row]
  const instance=id()
  b.localTerminal=async()=>({root:p.root,instance})
  b.read=async(_,args)=>args[1]==='history'?{agent:a.address,unassigned:true}:{agent:a.address,complete:true,
    next_seq:Number(args[3])+1,entries:[args[3]==='1'?{seq:1,event:'turn_start',session_id:'s',payload:{from:'human',body:'Plan ?'}}:
      {seq:2,event:'update',session_id:'s',payload:{kind:'text',content:'Terminé'}}]}
  const first=await read()
  assert.equal(first.events[0].text,'Plan ?')
  assert.ok(first.cursor)
  const follow=await read({cursor:first.cursor,from:first.next})
  assert.equal(follow.events[0].text,'Terminé')
  row.connection_id=id()
  await assert.rejects(read({cursor:follow.cursor,from:follow.next}))
  row.communication_project={root:'/ailleurs',host:localHost}
  assert.equal((await read()).unavailable,true)
  row.communication_project=null
  b.localTerminal=async()=>({root:'/ailleurs',instance})
  assert.equal((await read()).unavailable,true)
})

test('un terminal repris remonte le tour précédent sans bloquer la suite ni exposer les commandes',async t=>{
  const {mkdtemp,writeFile,rm,mkdir,realpath}=await import('node:fs/promises')
  const {tmpdir}=await import('node:os')
  const {join}=await import('node:path')
  const {b,read,a,p}=fixture()
  b.cacheRoot=await realpath(await mkdtemp(join(tmpdir(),'bridget-terminal-')))
  t.after(()=>rm(b.cacheRoot,{recursive:true,force:true}))
  const dir=join(b.cacheRoot,'sessions',a.address)
  await mkdir(dir,{recursive:true})
  const q=(seq,body)=>({seq,session_id:'s',event:'turn_start',payload:{from:'human',body}})
  const update=(seq,payload)=>({seq,session_id:'s',event:'update',payload})
  const rows=[q(1,'Début'),q(2,'Question précédente'),update(3,{kind:'text',content:'Avant'}),
    q(4,'Reprends'),update(5,{kind:'command',text:'privé',detail:'item/started'}),
    update(6,{kind:'command',item_id:'a',status:'completed',text:'privé',output_tail:'secret'}),
    update(7,{kind:'text',content:'Après'})]
  await writeFile(join(dir,'2026-12-31.jsonl'),rows.map(v=>JSON.stringify(v)+'\n').join(''))
  b.rosterRows=async()=>[{agent_id:a.address,communication_project:{root:p.root,host:localHost},
    mode:'cli',state:'busy',host:localHost,transport:'unix',connection_id:'active'}]
  b.read=async(_,args)=>{
    if(args[1]==='history')return {agent:a.address,unassigned:true}
    const from=Number(args[3]),entries=rows.filter(v=>v.seq>=from).slice(0,1)
    return {agent:a.address,next_seq:from+entries.length,entries,complete:from>=7,notices:from<7?['excerpt_limit: suite']:[]}
  }
  const first=await read()
  assert.equal(first.events[0].text,'Reprends')
  const before=await read({cursor:first.earlier,from:1})
  assert.equal(before.events[0].text,'Question précédente')
  assert.ok(before.earlier)
  const next=page=>read({cursor:page.cursor,from:page.next})
  const start=await next(first)
  const done=await next(start)
  assert.equal(done.events[0].kind,'command')
  assert.doesNotMatch(JSON.stringify([start,done]),/privé|secret/)
  const end=await next(before)
  assert.equal(end.more,false)
  assert.deepEqual(end.events.map(e=>e.text),['Avant'])
  const last=await next(done)
  assert.equal(last.events[0].text,'Après')
  assert.equal((await next(last)).cursor,last.cursor)
})

test('réponse du terminal lisible, opérations confirmées et reprise du même extrait après une coupure',async()=>{
  const {b,read,a,p}=fixture()
  b.rosterRows=async()=>[{agent_id:a.address,communication_project:{root:p.root,host:localHost},
    mode:'cli',state:'busy',host:localHost,transport:'unix',connection_id:'active'}]
  const reply=JSON.stringify([{question:'Quelle variante ?',answer:'La seconde.',questionItemId:'privé'}])
  const entries=[
    {seq:1,event:'user_message',payload:{from:'human',body:'<send_user_message_question_reply>\n'+reply+'\n</send_user_message_question_reply>'}},
    {seq:2,event:'update',payload:{kind:'file',text:'/privé',write_confirmed:true}},
    {seq:3,event:'update',payload:{kind:'tool',status:'running',text:'privé'}},
    {seq:4,event:'update',payload:{kind:'tool',status:'completed',text:'privé'}},
    {seq:5,event:'update',payload:{kind:'command',status:'failed',output_tail:'privé'}}]
  let calls=0
  b.read=async(_,args)=>{
    if(args[1]==='history')return {agent:a.address,unassigned:true}
    assert.equal(args[3],'1')
    if(!calls++)return {agent:a.address,entries:entries.slice(0,1),complete:false,notices:['journal_ended_before_snapshot']}
    return {agent:a.address,entries,complete:true}
  }
  const r=await read()
  assert.equal(calls,2)
  assert.equal(r.partial,false)
  assert.deepEqual(r.events.map(e=>e.text),['Quelle variante ?\n\nLa seconde.','Modification de fichier','Utilisation d’un outil','Commande'])
  assert.equal(r.events.at(-1).failed,true)
  assert.doesNotMatch(JSON.stringify(r),/privé|send_user_message/)
})

test('une opération en cours décrit son objet sans publier la commande, puis laisse sa place au résultat',async()=>{
  const {b,read,a,p}=fixture()
  const row={agent_id:a.address,communication_project:{root:p.root,host:localHost},
    mode:'cli',state:'busy',host:localHost,transport:'unix',connection_id:'active'}
  b.rosterRows=async()=>[row]
  const entries=[{seq:1,event:'user_message',payload:{from:'human',body:'Continue'}},
    {seq:2,event:'update',payload:{kind:'command',detail:'item/started',text:"/opt/homebrew/bin/zsh -lc 'cd /privé; npm test --token=secret'"}}]
  b.read=async(_,args)=>args[1]==='history'?{agent:a.address,unassigned:true}:
    {agent:a.address,complete:true,entries:entries.filter(e=>e.seq>=Number(args[3]))}
  const first=await read()
  assert.equal(first.activity,'Exécution des tests')
  assert.equal(first.events.length,1)
  const next=page=>read({cursor:page.cursor,from:page.next})
  const still=await next(first)
  assert.equal(still.activity,first.activity)
  row.state='connected'
  const idle=await next(still)
  assert.ok(!idle.activity)
  row.state='busy'
  entries.push({seq:3,event:'update',payload:{...entries[1].payload,status:'failed',output_tail:'secret'}})
  const last=await next(idle)
  assert.equal(last.events[0].text,'Exécution des tests')
  assert.equal(last.events[0].failed,true)
  assert.ok(!last.activity)
  assert.doesNotMatch(JSON.stringify([first,still,last]),/privé|secret|npm/)
})

test('les intitulés du terminal restent distincts et ne reprennent aucune valeur libre',async()=>{
  const {terminalActivity:label}=await import('../main/terminal-activity.mjs')
  for(const [text,expected] of [
    ["zsh -lc 'mkdir -p /privé; cd /privé; magick compare a.png b.png'","Comparaison d’images"],
    ['git -C /privé diff','Comparaison des modifications'],['cat /privé/nom.json','Lecture de données'],
    ['rg secret /privé','Recherche de texte'],['node --test test.mjs','Exécution des tests'],
    ['export VAR=secret; python3 - <<EOF\nsecret','Exécution d’un script Python'],
    ['constructor --private','Commande du terminal']
  ])assert.equal(label({kind:'command',text}),expected)
  assert.equal(label({kind:'tool',text:'Read /privé'}),'Lecture de fichier')
})

test('le titre public du terminal suit le tour même sans nouvelle commande',async t=>{
  const {mkdtemp,mkdir,writeFile,appendFile,rm,symlink,rename}=await import('node:fs/promises')
  const {tmpdir}=await import('node:os')
  const dir=await mkdtemp(tmpdir()+'/titre-')
  const home=process.env.HOME
  t.after(async()=>{process.env.HOME=home;await rm(dir,{recursive:true,force:true})})
  process.env.HOME=dir
  const {a,b,p,read}=fixture()
  const session='01a2ca2f-dc1f-7000-8000-000000000001',turn=id()
  const row={agent_id:a.address,connection_id:id(),mode:'cli',state:'busy',host:localHost,agent_type:'codex'}
  b.rosterRows=async()=>[row]
  b.localTerminal=async()=>({root:p.root,instance:a.address})
  const entries=[{seq:1,event:'user_message',session_id:session,payload:{from:'human',provider_turn_id:turn,body:'Continue'}}]
  b.read=async(_,args)=>args[1]==='history'?{agent:a.address,unassigned:true}:{agent:a.address,complete:true,
    next_seq:entries.length+1,entries:entries.slice(Number(args[3])-1)}
  const folder=dir+'/.codex/sessions/2026/12/31'
  await mkdir(folder,{recursive:true})
  const file=folder+'/rollout-2026-12-31T04-41-04-'+session+'.jsonl'
  const line=(type,payload)=>JSON.stringify({type,payload})+'\n'
  const title=text=>line('event_msg',{type:'agent_reasoning',text})
  const meta=line('session_meta',{id:session,cwd:p.root})
  const start=line('turn_context',{turn_id:turn,cwd:p.root})
  await writeFile(file,meta+start+title('**Réglage des ombres**')+line('event_msg',{type:'agent_reasoning_raw_content',text:'**Privé**'}))
  let page=await read()
  assert.equal(page.activity,'Réglage des ombres')
  const refresh=async expected=>{
    page=await read({cursor:page.cursor,from:page.next})
    assert.equal(page.activity,expected)
    assert.doesNotMatch(JSON.stringify(page),/Privé|secret|agent_reasoning/)
  }
  await appendFile(file,line('response_item',{output:'x'.repeat(2*1024*1024)}))
  await refresh('Réglage des ombres')
  // Un résumé du contexte republie le même repère sans commencer un tour.
  await appendFile(file,start+start)
  await refresh('Réglage des ombres')
  assert.equal((await read()).activity,'Réglage des ombres')
  const split=title('**Contrôle des façades**')
  await appendFile(file,split.slice(0,-4))
  await refresh('Réglage des ombres')
  await appendFile(file,split.slice(-4))
  await refresh('Contrôle des façades')
  row.state='connected'
  await refresh(undefined)
  row.state='busy'
  await appendFile(file,title('**secret**\ntexte privé'))
  await refresh(undefined)
  await appendFile(file,line('turn_context',{turn_id:id(),cwd:p.root})+title('**Autre tour**'))
  await refresh(undefined)
  await writeFile(file,meta+line('turn_context',{turn_id:turn,cwd:'/ailleurs'})+title('**Projet différent**'))
  await refresh(undefined)
  await rename(file,file+'.bak')
  await symlink(file+'.bak',file)
  await refresh(undefined)
})

test('deux appels parallèles, fragments, fin répétée et détail public borné par la session',async()=>{
  const {b,read,a,p}=fixture()
  const member={agent_id:a.address,communication_project:{root:p.root,host:localHost},connection_id:id(),mode:'cli',state:'busy',host:localHost}
  b.rosterRows=async()=>[member]
  const rows=[{event:'turn_start',payload:{from:'human',body:'Mesure',provider_turn_id:id()}}]
  const put=(kind,more)=>rows.push({event:'update',payload:{kind,...more}})
  put('text',{content:'Un'})
  put('text',{content:' et deux'})
  for(const item_id of ['x','y'])put('command',{item_id,status:'started'})
  const result='é🪴'.repeat(350000)
  const finished={status:'completed',item_id:'y',exit_code:0,public_step:{command:'npm test',output:result}}
  put('command',finished)
  put('command',finished)
  put('commentary',{text:'Suite'})
  put('command',{status:'failed',item_id:'x',text:'privé',output_tail:'secret',exit_code:1})
  rows.forEach((row,i)=>Object.assign(row,{session_id:'s',seq:i+1,ts:1700000000+i}))
  b.read=async(_,args)=>args[1]==='history'?{agent:a.address,unassigned:true}:
    {agent:a.address,entries:rows.filter(r=>r.seq>=Number(args[3])),complete:true,next_seq:rows.length+1}
  const page=await read()
  assert.deepEqual(page.events.map(e=>e.type),['question','note','tool','note','tool'])
  assert.equal(page.events[1].text,'Un et deux')
  assert.equal(page.events.at(-1).failed,true)
  assert.equal(page.events[2].duration,1000)
  assert.doesNotMatch(JSON.stringify(page),/secret|privé|npm test|🪴/)
  const detail=page.events[2].detailRef
  assert.ok(detail)
  const first=await read({detail,offset:0})
  assert.equal(first.input,'npm test')
  assert.ok(Buffer.byteLength(first.input+first.output)<=131072)
  const second=await read({detail,offset:first.next})
  assert.ok(result.startsWith(first.output+second.output))
  assert.doesNotMatch(first.output+second.output,/�/)
  member.connection_id=id()
  await assert.rejects(read({detail,offset:first.next}))
})

test('mission, même nom et nouvelle version ne réutilisent pas le résultat ouvert',async()=>{
  const {missionPage,changeInfo}=await import('../main/public-step.mjs')
  const s={},query={id:id(),parent:id(),mission:id()},scope=JSON.stringify(query)
  const change={seq:2,type:'file',text:'src/vue.js',output:'@@ -1 +1 @@\n-ancien\n+nouveau'}
  const read=async()=>({events:[change]})
  const page=await missionPage(s,scope,query,read)
  const [row]=page.events
  assert.equal(row.file.added,1)
  assert.equal(row.file.removed,1)
  assert.equal(row.output,undefined)
  const details={...query,detail:row.detailRef,offset:0}
  assert.equal((await missionPage(s,scope,details,read)).diff,change.output)
  await assert.rejects(missionPage(s,'autre',details,read))
  change.output='suite'
  assert.equal((await missionPage(s,scope,details,read)).expired,true)
  assert.equal(changeInfo({path:'test',revision:1,partial:true,diff:change.output}).added,undefined)
})

test('plan du terminal, deux outils simultanés et retour au plan après leur fin',async()=>{
  const {b,read,a,p}=fixture()
  b.rosterRows=async()=>[{agent_id:a.address,connection_id:'ici',communication_project:{root:p.root,host:localHost},
    mode:'cli',state:'busy',host:localHost}]
  const entries=[{seq:1,event:'turn_start',payload:{from:'human',body:'Continue'}}]
  const add=payload=>entries.push({seq:entries.length+1,event:'update',payload})
  b.read=async(_,args)=>args[1]==='history'?{agent:a.address,unassigned:true}:
    {agent:a.address,complete:true,entries:entries.filter(e=>e.seq>=Number(args[3]))}
  add({kind:'plan',active_step:'Vérifier la rue'})
  add({kind:'tool',status:'started',item_id:'a',public_title:'Mesurer le sol'})
  add({kind:'tool',status:'started',item_id:'b',public_title:'Vérifier la voie'})
  const first=await read()
  assert.equal(first.activity,'Vérifier la voie')
  add({kind:'tool',status:'failed',item_id:'b'})
  const next=await read({cursor:first.cursor,from:first.next})
  assert.equal(next.events[0].text,'Vérifier la voie')
  assert.equal(next.events[0].failed,true)
  assert.equal(next.activity,'Mesurer le sol')
  add({kind:'tool',status:'completed',item_id:'a'})
  const last=await read({cursor:next.cursor,from:next.next})
  assert.equal(last.activity,'Vérifier la rue')
  assert.equal(last.events[0].text,'Mesurer le sol')
  add({kind:'plan',active_step:null})
  assert.equal((await read({cursor:last.cursor,from:last.next})).activity,undefined)
})

test('présence du terminal liée à la conversation, au poste et au dossier, sans aperçu',async t=>{
  const {mkdtemp,rm,mkdir,realpath}=await import('node:fs/promises')
  const {tmpdir}=await import('node:os')
  const {DatabaseSync}=await import('node:sqlite')
  const {legacyTerminal,conversationId,terminalProgress}=await import('../main/terminal-presence.mjs')
  const home=process.env.HOME,dir=await realpath(await mkdtemp(tmpdir()+'/presence-'))
  t.after(async()=>{process.env.HOME=home;await rm(dir,{recursive:true,force:true})})
  process.env.HOME=dir
  const root=dir+'/.gemini/antigravity-cli'
  await mkdir(root,{recursive:true})
  const key=id()
  assert.equal(conversationId('agy --conversation '+key),key)
  assert.equal(conversationId('echo agy --conversation '+key),undefined)
  assert.equal(conversationId('agy --conversation '+key+' --conversation '+key),undefined)
  const row={host:'ici',connection_id:id(),agent_type:'antigravity',mode:'tmux'}
  assert.equal(legacyTerminal(row,'ici'),true)
  assert.equal(legacyTerminal(row,'ailleurs'),false)
  const db=new DatabaseSync(root+'/conversation_summaries.db')
  try{
    db.exec('CREATE TABLE conversation_summaries(conversation_id, workspace_uris, status, step_count, last_user_input_step_index, killed, has_waiting_steps, preview)')
    db.prepare('INSERT INTO conversation_summaries VALUES (?,?,?,?,?,?,?,?)').run(key,'["file:///projet"]','CASCADE_RUN_STATUS_RUNNING',6,2,0,0,'privé')
    assert.equal(await terminalProgress(id(),'/projet'),undefined)
    assert.equal(await terminalProgress(key,'/autre'),undefined)
    assert.deepEqual(await terminalProgress(key,'/projet'),{state:'working',activity:'En cours · 3 étapes enregistrées'})
    db.exec('UPDATE conversation_summaries SET has_waiting_steps=1')
    assert.deepEqual(await terminalProgress(key,'/projet'),{state:'waiting'})
    db.exec("UPDATE conversation_summaries SET status='CASCADE_RUN_STATUS_IDLE'")
    assert.equal(await terminalProgress(key,'/projet'),undefined)
  }finally{db.close()}
})

function liveFixture(){
  const f=fixture()
  const member={agent_id:f.a.address,communication_project:{root:f.p.root,host:localHost},
    connection_id:id(),mode:'cli',state:'busy',host:localHost}
  let checks=0
  f.b.rosterRows=async(_,age)=>{assert.equal(age,0);checks++;return [member]}
  const entry=seq=>({seq,session_id:'s',...(seq===1?
    {event:'turn_start',payload:{from:'human',body:'Question'}}:
    {event:'update',payload:{kind:'commentary',text:'Note '+seq}})})
  f.b.read=async(_,args)=>{
    if(args[1]==='history')return {agent:f.a.address,unassigned:true}
    const from=Number(args[3])
    f.calls.push(from)
    return {agent:f.a.address,entries:[entry(from)],next_seq:from+1,
      complete:from>=5,notices:from<5?['excerpt_limit: suite']:[]}
  }
  return {...f,member,entry,checks:()=>checks,load:page=>f.read({compact:true,...(page?{from:page.next,cursor:page.cursor}:{})})}
}

test('première page immédiate, puis suite groupée sous contrôle du poste avant et après lecture',async()=>{
  const {load,calls,checks}=liveFixture()
  const first=await load()
  assert.equal(first.state,'catchingUp')
  assert.deepEqual(calls,[1])
  assert.equal(checks(),2)
  const next=await load(first)
  assert.deepEqual(next.events.map(e=>e.seq),[2,3,4,5])
  assert.equal(next.state,'working')
  assert.equal(next.more,false)
  assert.equal(checks(),4)
  assert.deepEqual(calls,[1,2,3,4,5])
})

test('révocation en cours de rattrapage, page répétée ou hors ordre et coupure persistante ne valident aucun repère',async()=>{
  for(const reason of ['révocation','répétition','désordre','position','instantané','coupure']){
    const {b,load,member,entry}=liveFixture()
    const first=await load()
    const read=b.read
    b.read=async(...args)=>{
      const page=await read(...args)
      if(reason==='révocation')member.connection_id=id()
      if(reason==='répétition')page.entries.push(entry(2))
      if(reason==='désordre')page.entries=[entry(3),entry(2)]
      if(reason==='position')page.next_seq=2
      if(reason==='instantané')page.through_seq=0
      if(reason==='coupure')page.notices=['fragment_missing']
      return page
    }
    await assert.rejects(load(first),undefined,reason)
    if(reason!=='révocation'){
      b.read=read
      assert.equal((await load(first)).events[0].seq,2)
    }
  }
})

test('le suivi distingue une autorisation, une réponse attendue et une connexion non attestée',async()=>{
  for(const [wait_state,word] of [['waiting_approval','autorisation'],['waiting_user_input','réponse']]){
    const {load,member}=liveFixture()
    member.execution={wait_state}
    const first=await load()
    assert.equal(first.state,'catchingUp')
    const last=await load(first)
    assert.equal(last.state,'waiting')
    assert.ok(last.activity.includes(word))
    assert.equal(last.started,undefined)
    delete member.connection_id
    assert.deepEqual(await load(last),{unavailable:true,events:[]})
  }
})

test('les sollicitations du relais publient leur activité au fil des pages sans recopier les échanges',async()=>{
  const {b,read,a,p}=fixture()
  const row={agent_id:a.address,communication_project:{root:p.root,host:localHost},connection_id:id(),mode:'cli',state:'busy',host:localHost}
  b.rosterRows=async()=>[row]
  const rows=[],session_id=id()
  let message='mcp-123'
  const add=(event,payload)=>rows.push({event,payload,session_id,message_id:message,seq:rows.length+1,ts:Date.now()})
  const start={from:'bridget',body:'privé'}
  const command={kind:'command',status:'completed',text:'cat privé.json',item_id:'x',public_step:{command:'privé',output:'secret'}}
  add('turn_start',start)
  add('prompt_dispatched',{from:'bridget'})
  add('update',{kind:'text',content:'privé'})
  add('update',command)
  b.read=async(_,args)=>args[1]==='history'?{agent:a.address,unassigned:true}:
    {agent:a.address,entries:rows.slice(Number(args[3])-1),complete:true,next_seq:rows.length+1}
  const first=await read({compact:true})
  assert.equal(first.state,'working')
  assert.deepEqual(first.events.map(e=>e.text),['Sollicitation Bridget','Lecture de données'])
  assert.doesNotMatch(JSON.stringify(first),/privé|secret|detailRef|mcp-123/)
  add('turn_end',{stop_reason:'completed'})
  message='wake:exemple'
  add('turn_start',start)
  add('turn_end',{})
  message='thread-notice:'+id()+':'+id()+':1'
  add('turn_start',start)
  add('update',command)
  message='thread-notice:'+id()+':'+a.address+':1'
  add('turn_start',{...start,private:true})
  add('update',command)
  add('turn_start',{...start,expired:true})
  add('update',command)
  add('turn_start',start)
  add('update',{kind:'text',content:'privé'})
  const next=await read({compact:true,cursor:first.cursor,from:first.next})
  assert.deepEqual(next.events.map(e=>e.text),['Tour terminé','Réveil programmé','Fin du tour','Fil partagé'])
  assert.equal(next.activity,'Fil partagé')
  add('update',command)
  add('turn_end',{stop_reason:'completed'})
  row.state='connected'
  const end=await read({compact:true,cursor:next.cursor,from:next.next})
  assert.deepEqual(end.events.map(e=>e.text),['Lecture de données','Tour terminé'])
  assert.equal(end.state,'idle')
})
