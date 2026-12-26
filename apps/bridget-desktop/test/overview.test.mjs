import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync,rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { Store } from '../main/store.mjs'
import { activeAssignments,readMeasures,fleetStatus,publicLimits,readIsolated } from '../main/overview.mjs'
import { readAnchors } from '../main/anchors.mjs'

const now=Date.UTC(2027,0,1)/1000+3600
const owner=randomUUID(),child=randomUUID(),id=randomUUID(),request='q-test'
const mission={id,owner,child,request}
const forbidden='NE-PAS-TRANSMETTRE'
function core(t){
  const db=new DatabaseSync(':memory:')
  t.after(()=>db.close())
  db.exec(`
   CREATE TABLE usage_samples(id INTEGER PRIMARY KEY,agent,observed_at,input_tokens,output_tokens,cache_creation_input_tokens,cache_read_input_tokens,source,provider_kind,model);
   CREATE TABLE usage_attribution(agent_id PRIMARY KEY,task_id,project,machine,graph_id,step_id,roadmap_item,task_state);
   CREATE TABLE native_delegations(task_id PRIMARY KEY,owner_instance,request_id,payload);
   CREATE TABLE native_delegation_graphs(graph_id PRIMARY KEY,owner,owner_instance,request_id,payload);
   CREATE TABLE native_delegation_graph_tasks(task_id PRIMARY KEY,graph_id,step_id);
   CREATE TABLE auto_admission_receipts(task_id,owner,request_id,metadata);
  `)
  const payload={task_id:id,child,owner,owner_instance:'one',cwd:'/private/'+forbidden+'/atelier',state:'result_available',
    created_at:now-120,completed_at:now-30,request:{model:'gpt-test',task:forbidden},result:forbidden,
    remote_placement:{machine_id:'atelier'},definition:{args:[forbidden]},quota_waits:[{}],round:2}
  db.prepare('INSERT INTO native_delegations VALUES(?,?,?,?)').run(id,'one',request,JSON.stringify(payload))
  db.prepare('INSERT INTO auto_admission_receipts VALUES(?,?,?,?)').run(id,owner,request,JSON.stringify({
    decision:{connection_id:'principal',machine_id:'atelier',engine:'codex',reason:forbidden},observations:[forbidden]}))
  db.prepare('INSERT INTO usage_attribution VALUES(?,?,?,?,?,?,?,?)').run(child,id,'atelier','atelier','','','','finished')
  const insert=db.prepare('INSERT INTO usage_samples VALUES(?,?,?,?,?,?,?,?,?,?)')
  for(const [i,age] of [1,86400,86401,7*86400,30*86400,90*86400,90*86400+1].entries())
    insert.run(i+1,child,now-age,60,8,2,30,'codex','account-codex-'+forbidden,'gpt-test')
  insert.run(8,'inconnu',now-1,4,0,-1,0,'local',null,'modèle libre')
  return db
}
const pricing={now,since_ts:now-86400,samples_count:3,totals:{processed_tokens:204,total_usd:0.005,unpriced_tokens:4},
  buckets:[{day_utc:'2026-12-31',samples:1,model:'modèle libre',priced:false,input_tokens:4},{day_utc:'2027-01-01',samples:2,total_usd:0.005,model:'gpt-test',speed:'standard',priced:true,input_tokens:120,output_tokens:16,cache_creation_tokens:4,cache_read_tokens:60,
    input_usd:0.001,output_usd:0.002,cache_write_usd:0.001,cache_read_usd:0.001,cache_savings_usd:0.001}]}

test('quatre périodes glissantes, prix par type, modèle absent, aucun contenu de travail',t=>{
  const db=core(t)
  for(const [days,count] of [[1,3],[7,5],[30,6],[90,7]]){
    const data=readMeasures(db,{now,days,analytics:days===1?pricing:null})
    assert.equal(data.samples.length,count)
    assert.equal(data.missions.length,1)
    assert.equal(data.missions[0].admission.account,'principal')
    assert.equal(data.missions[0].round,2)
    assert.equal(data.samples.filter(s=>s.task===id).length,count-1)
    assert.equal(data.samples.filter(s=>!s.task).length,1)
    assert.equal(data.samples.reduce((a,s)=>a+s.input+s.output+s.write+s.read,0),100*(count-1)+4)
    assert.equal(data.samples.find(s=>!s.task).cost,null)
    assert.equal(data.samples.find(s=>s.task).cost,days===1?0.0025:null)
    assert.doesNotMatch(JSON.stringify(data),new RegExp(forbidden))
  }
  assert.throws(()=>readMeasures(db,{days:365,now}),/période/i)
  const limited=readMeasures(db,{now,days:1,analytics:pricing,limit:1})
  assert.ok(limited.limited)
  assert.equal(limited.samples.reduce((a,s)=>a+s.input+s.output+s.write+s.read,0),204)
  assert.equal(limited.missions.length,0)
  assert.throws(()=>readMeasures(db,{now,days:7,limit:1}),/période|détail|mesures/i)
})

test('incohérence de prix ou de propriétaire, aucune ligne comptée deux fois',t=>{
  const db=core(t)
  db.exec("INSERT INTO auto_admission_receipts SELECT * FROM auto_admission_receipts")
  const r=readMeasures(db,{now,days:1,analytics:{...pricing,samples_count:0}})
  assert.equal(r.samples.length,3)
  assert.equal(r.samples[0].cost,null)
  assert.ok(!r.missions[0].admission)
  db.prepare('UPDATE native_delegations SET payload=json_set(payload,\'$.child\',?)').run(randomUUID())
  const conflict=readMeasures(db,{now,days:1})
  assert.ok(conflict.samples.every(s=>!s.task))
})

test('machine et incident sont indépendants, seuls les champs autorisés sortent',async()=>{
  const read=async r=>r==='machines'?{machines:[{machine_id:'mac',reachable:false,ssh_error:forbidden,local_ssh_pubkey:forbidden}]}:
    {incidents:[{incident_id:'inc-01',title:'Vérification',status:'open',occurrences:2,summary:forbidden,reporters:[forbidden]}]}
  const v=await fleetStatus(read)
  assert.equal(v.machines[0].reachable,false)
  assert.equal(v.incidents[0].count,2)
  assert.doesNotMatch(JSON.stringify(v),new RegExp(forbidden))
  assert.equal((await fleetStatus(async r=>{if(r==='machines')throw Error(forbidden);return read(r)})).machines,null)
})

function journal(t){
  const dir=mkdtempSync(join(tmpdir(),'bridget-indices-'))
  const s=new Store(join(dir,'desktop.db'))
  t.after(()=>{s.close();rmSync(dir,{recursive:true,force:true})})
  const p=s.project('/projet')
  const a=s.agent(p.id,{name:'Atelier',address:owner,kind:'contact'})
  const f=s.newThread(a.id)
  s.run("INSERT INTO origins(thread,source,remote,address,originRoot) VALUES(?,'t3',?,?,'/projet')",f.id,randomUUID(),owner)
  function add(turn,{inherited=false,time=now,input=request,output={task_id:id},tool='bridget_auto_delegate'}={}){
    s.run('INSERT INTO turns VALUES(?,?,?,?)',f.id,turn,'empreinte',JSON.stringify({inherited}))
    s.history.saveStep(f.id,turn,{ref:turn,kind:'dynamic_tool',label:tool,position:1,time:time*1000,detail:{
      toolName:'mcp__bridget__'+tool,input:JSON.stringify({request_id:input,task:forbidden}),
      output:JSON.stringify({content:[{type:'text',text:JSON.stringify(output)}]})}})
    s.history.saveMessage(f.id,{role:'user',body:forbidden,time:time*1000,files:[],meta:{origin:'t3',turn,sourceId:turn,inherited}})
    return s.one('select max(id) as id from messages').id
  }
  const link=(m=mission)=>readAnchors(s.db,[m])[0]
  return {s,f,a,add,link,dir}
}

test('la référence prouvée conduit au passage. La copie héritée et les textes ne comptent pas',t=>{
  const {f,add,link}=journal(t)
  const message=add('1')
  add('2',{inherited:true})
  add('3',{tool:'bridget_task_status'})
  assert.equal(link().thread,f.id)
  assert.equal(link().message,message)
  assert.equal(link().proof,'both')
  assert.doesNotMatch(JSON.stringify(link()),new RegExp(forbidden))
  assert.ok(!link({...mission,owner:randomUUID()})?.thread)
  add('4',{time:now-110*86400})
  assert.equal(link().proof,'thread')
  assert.ok(!link().message)
})

test('une admission suffit pour la demande, un conflit ou une garde retirée interdit un lien fin',t=>{
  const {s,a,add,link}=journal(t)
  const message=add('une',{output:null})
  assert.equal(link().message,message)
  assert.equal(link().proof,'request')
  add('bis',{output:{task_id:randomUUID()}})
  assert.ok(!link().message)
  s.run("INSERT INTO custody VALUES(?,2,'retired','ailleurs','transfert')",a.id)
  assert.ok(!link()?.thread)
})

test('groupe, parent attesté, cycle et doublon de fil',t=>{
  const {s,f,a,add}=journal(t)
  const group=randomUUID(),message=add('g',{output:{graph_id:group},tool:'bridget_delegate_graph'})
  const items=[{...mission,group},{id:randomUUID(),owner:child,parent:id,child:randomUUID()}]
  let rows=readAnchors(s.db,items)
  assert.equal(rows[0].message,message)
  assert.equal(rows[1].thread,f.id)
  assert.equal(rows[1].proof,'parent')
  assert.ok(!readAnchors(s.db,[{...mission,parent:id}])[0]?.message)
  s.run("INSERT INTO origins(thread,source,remote,address,originRoot) VALUES(?,'t3',?,?,'/projet')",s.newThread(a.id).id,randomUUID(),owner)
  rows=readAnchors(s.db,items)
  assert.ok(rows.every(v=>!v?.thread))
})

test('un remplacement conserve les anciennes tentatives du graphe, avec ou sans dossier actif',t=>{
  const db=core(t),group=randomUUID(),current=randomUUID()
  const step={task_id:current,step_id:'lecture',depends_on:['collecte'],state:'result_available'}
  db.prepare('INSERT INTO native_delegation_graphs VALUES(?,?,?,?,?)').run(group,owner,'one','groupe',JSON.stringify({steps:[step]}))
  db.prepare('INSERT INTO native_delegation_graph_tasks VALUES(?,?,?)').run(id,group,'lecture')
  db.prepare('UPDATE usage_attribution SET graph_id=?, step_id=?').run(group,'lecture')
  for(const retained of [false,true]){
    if(retained)db.exec('DELETE FROM native_delegations')
    const data=readMeasures(db,{now,days:1})
    assert.equal(data.samples.length,3)
    const task=data.missions[0]
    assert.equal(task.earlier,true)
    assert.equal(!!task.retained,retained)
    assert.equal(task.group,group)
    assert.equal(task.request,'groupe')
    assert.deepEqual(task.depends,['collecte'])
  }
  db.exec('DELETE FROM native_delegation_graph_tasks')
  assert.equal(readMeasures(db,{now,days:1}).missions[0].owner,null)
})

test('dans un long tour, seule la ligne de journal unique sert de point de lecture',t=>{
  const {s,f,add,link}=journal(t)
  const a=add('long')
  s.run("UPDATE messages SET role='integration' WHERE id=?",a)
  for(let i=0;i<124;i++)s.history.saveMessage(f.id,{role:'integration',time:now*1000,files:[],body:'Autre avis',
    meta:{origin:'t3',turn:'long',sourceId:'longue'+i}})
  s.history.saveMessage(f.id,{role:'assistant',time:now*1000,files:[],body:'Fin',
    meta:{origin:'t3',turn:'long',sourceId:'fin',steps:1}})
  assert.equal(link().message,s.one("SELECT id FROM messages WHERE body='Fin'").id)
})

test('une mission du bureau requiert le propriétaire du projet et le bon exécutant',t=>{
  const {s,f}=journal(t)
  const project=s.must('projects',f.project)
  const key=randomUUID()
  s.setPref('owner:'+project.identity,owner)
  s.run("INSERT INTO jobs(key,thread,project,kind,phase,payload,started,task,child) VALUES(?,?,?,'mission','finished','{}',?,?,?)",
    key,f.id,project.id,now,id,child)
  s.run("INSERT INTO messages(thread,role,body,time,job) VALUES(?,'user','message',?,?)",f.id,now,key)
  assert.equal(readAnchors(s.db,[mission])[0].proof,'native')
  s.run("UPDATE jobs SET kind='delegate' WHERE key=?",key)
  assert.equal(readAnchors(s.db,[mission])[0]?.proof,'native')
  s.run("UPDATE jobs SET kind='message' WHERE key=?",key)
  // Le propriétaire possède aussi un fil importé. Aucun reçu de mission
  // ne doit provenir d'un simple message portant la même référence.
  assert.equal(readAnchors(s.db,[mission])[0].proof,'thread')
  assert.equal(readAnchors(s.db,[mission])[0].message,undefined)
  s.run("UPDATE jobs SET kind='mission' WHERE key=?",key)
  assert.equal(readAnchors(s.db,[{...mission,child:randomUUID()}])[0],null)
  s.setPref('owner:'+project.identity,randomUUID())
  assert.equal(readAnchors(s.db,[mission])[0],null)
})

test('les connexions par machine vérifient le vrai compte et le droit de gestion',()=>{
  const email='studio@example.test'
  const sub={engine:'codex',account_email:email,machines:['mac'],connection_ids:['principal-mac'],windows:[]}
  const data={subscriptions:[sub],machines:[{machine_id:'atelier',online:false}]}
  const c=(machine_id,connection_id,extra)=>({machine_id,engine:'codex',connection_id,auth_state:'authenticated',...extra})
  const status={known_machines:['mac','berges','atelier','ailleurs'],connections:[
    c('mac','principal-mac',{account_email:email}),c('berges','codex-berges',{account_email:'autre@example.test'}),
    c('atelier','codex-atelier',{account_email:email,auth_state:'machine_unreachable'})]}
  const full=publicLimits(data,1,true,status)
  assert.equal(full.placementsAvailable,true)
  assert.deepEqual(full.accounts[0].placements,[
    {id:'mac',state:'connected',replace:true},{id:'berges',state:'connect'},
    {id:'atelier',state:'offline'},{id:'ailleurs',state:'unknown'}])
  assert.doesNotMatch(JSON.stringify(full),/autre@example|principal-mac|codex-atelier/)
  assert.equal(publicLimits(data,1,false,status).accounts[0].placements,undefined)
  assert.equal(publicLimits({subscriptions:[sub,sub]},1,true,status).accounts[0].placements[1].state,'unavailable')
  status.connections.push(c('mac','doublon',{account_email:email}))
  assert.deepEqual(publicLimits(data,1,true,status).accounts[0].placements[0],{id:'mac',state:'connected',replace:true})
  status.connections.pop()
  status.connections[0].account_email='different@example.test'
  assert.equal(publicLimits(data,1,true,status).accounts[0].placements[0].state,'connect')
  Object.assign(status.connections[1],{auth_state:'keychain_locked',account_email:null})
  assert.equal(publicLimits(data,1,true,status).accounts[0].placements[1].state,'locked')
})

test('une machine joignable sans mesure de quota garde son vrai état',()=>{
  const email='studio@example.test'
  const sub={engine:'codex',account_email:email,machines:[],connection_ids:[],windows:[]}
  const c=(machine_id,auth_state,engine='codex',account_email=null)=>({machine_id,engine,connection_id:engine+'-'+machine_id,auth_state,account_email})
  const data={subscriptions:[sub],machines:['a','b','d','e'].map(machine_id=>({machine_id,online:false}))}
  const status={known_machines:['a','b','d','e'],connections:[c('a','authenticated','codex',email),
    c('b','authenticated','codex','autre@example.test'),c('d','binary_missing'),c('d','authenticated','claude')]}
  assert.deepEqual(publicLimits(data,1,true,status).accounts[0].placements.map(p=>p.state),['connected','connect','missing','offline'])
})

test('une durée que Codex ne publie plus disparaît, sauf si elle bloque',()=>{
  const w=(window,label,age,extra)=>({window,label,remaining_percent:98,observed_at:now-age,resets_at:now+9000,...extra})
  const sub={engine:'codex',account_label:'pro',logged_in:true,observed_at:now,source_state:'live_probe',
    windows:[w('primary/300m','5h',9000),w('primary/10080m','7j',5),w('secondary/10080m','7j',9000)]}
  const labels=s=>publicLimits({subscriptions:[s],cache_ttl_secs:300},now).accounts[0].windows.map(v=>v.label)
  assert.deepEqual(labels(sub),['7j'])
  assert.equal(labels({...sub,source_state:'cached'}).length,3)
  assert.equal(labels({...sub,engine:'claude'}).length,3)
  assert.equal(labels({...sub,windows:[w('primary/300m','5h',9000,{status:'rejected'}),sub.windows[1]]}).length,2)
})

test('les quotas du parc restent distincts des comptes du projet, sans nom personnel ni adresse',()=>{
  const sub={engine:'codex',id:forbidden,account_label:'prive@example.invalid',connection_ids:['account-'+forbidden],
    machines:['local','autre','local'],logged_in:true,observed_at:now,source_state:'live_probe',
    windows:[{label:'5h',remaining_percent:64},{label:'7j',remaining_percent:32}]}
  const res=publicLimits({subscriptions:[sub,{...sub,logged_in:false}],cache_ttl_secs:300},now)
  assert.equal(res.accounts.length,2)
  assert.deepEqual(res.accounts[0].machines,['local','autre'])
  assert.deepEqual(res.accounts[0].windows.map(w=>w.percent),[64,32])
  assert.equal(res.accounts[1].disabled,true)
  assert.doesNotMatch(JSON.stringify(res),new RegExp(forbidden+'|@|[.]invalid'))
  assert.throws(()=>publicLimits(null,now))
})

test('un reçu contradictoire après le 24e bloc interdit de désigner une demande',t=>{
  const {add,link}=journal(t)
  add('a',{output:[{task_id:id},...Array(24).fill({note:'Étape'}),{task_id:randomUUID()}]})
  assert.equal(link().proof,'thread')
  assert.equal(link().why,'conflict')
})

test('le reçu natif pointe seulement vers une demande unique et jamais vers la réponse',t=>{
  const {s,f}=journal(t)
  const project=s.must('projects',f.project)
  const key=randomUUID()
  s.setPref('owner:'+project.identity,owner)
  s.run("INSERT INTO jobs(key,thread,project,kind,phase,payload,started,task,child) VALUES(?,?,?,'delegate','finished','{}',?,?,?)",
    key,f.id,project.id,now,id,child)
  const put=role=>s.run("INSERT INTO messages(thread,role,body,time,job) VALUES(?,?,'message',?,?)",f.id,role,now,key)
  const ref=()=>readAnchors(s.db,[mission])[0]
  put('assistant')
  assert.equal(ref().proof,'thread')
  const ask=put('user')
  assert.equal(ref().message,Number(ask.lastInsertRowid))
  put('user')
  assert.equal(ref().proof,'thread')
})

test('le plafond concerne la sélection et jamais les anciennes missions sans rapport',t=>{
  const db=core(t)
  function more(at){
    const row=db.prepare('SELECT * FROM native_delegations WHERE task_id=?').get(id)
    db.prepare('INSERT INTO native_delegations VALUES(?,?,?,?)').run(randomUUID(),row.owner_instance,randomUUID(),
      JSON.stringify({...JSON.parse(row.payload),child:randomUUID(),created_at:at-15,completed_at:at}))
  }
  for(let i=0;i<5;i++)more(now-86401)
  const read=()=>readMeasures(db,{now,days:1,analytics:pricing,limit:3})
  assert.equal(read().missions[0].id,id)
  assert.equal(read().missions.length,1)
  for(let i=0;i<3;i++)more(now-1)
  const all=read()
  assert.equal(all.limited,true)
  assert.equal(all.missions.length,0)
  assert.equal(all.samples.reduce((a,s)=>a+s.input+s.output+s.write+s.read,0),204)
})

test('un total en jetons identique ne masque pas un changement de tarif ou de répartition',t=>{
  const db=core(t)
  const changed=structuredClone(pricing)
  changed.buckets[1].input_tokens+=1
  changed.buckets[1].output_tokens-=1
  const report=readMeasures(db,{now,days:1,analytics:changed})
  assert.equal(report.priced,false)
  assert.ok(report.samples.every(r=>r.cost===null))
  assert.equal(report.totalCost,null)
})

test('un journal unique ne transforme ni deux questions ni une intégration en demande unique',t=>{
  const {s,f,add,link}=journal(t)
  const first=add('partagé')
  const fresh=id=>s.thread(f.id,null,id).passage
  assert.equal(fresh(first),'question')
  assert.equal(link().focus,'question')
  const insert=(role,sourceId,steps=0)=>s.history.saveMessage(f.id,{role,body:'Autre avis',time:now*1000,files:[],
    meta:{origin:'t3',turn:'partagé',sourceId,steps}})
  insert('user','deuxième')
  assert.equal(fresh(first),null)
  assert.equal(link().proof,'thread')
  insert('assistant','sortie',3)
  const end=s.one('SELECT max(id) AS id FROM messages').id
  assert.equal(link().focus,'work')
  assert.equal(link().message,end)
  assert.equal(fresh(first),null)
  assert.equal(fresh(end),'work')
  s.run("UPDATE messages SET role='integration' WHERE thread=?",f.id)
  assert.equal(link().focus,'work')
  s.run("UPDATE messages SET meta=json_set(meta,'$.steps',2) WHERE id=?",first)
  assert.equal(fresh(end),null)
  assert.equal(link().proof,'thread')
  s.run('DELETE FROM messages WHERE thread=? AND id<>?',f.id,end)
  s.run("UPDATE messages SET meta=json_set(meta,'$.steps',0) WHERE id=?",end)
  assert.equal(link().proof,'thread')
})

test('un refus ne prouve pas une admission et ne déplace pas la demande réussie',t=>{
  const {add,link}=journal(t)
  add('refus',{output:{isError:true}})
  assert.equal(link().proof,'thread')
  const message=add('admis')
  assert.equal(link().proof,'both')
  assert.equal(link().message,message)
})

test('le relevé général ne diffuse pas les noms personnels des abonnements',()=>{
  const data=publicLimits({subscriptions:['Compte de Camille','Principal','compte@example.invalid'].map(account_label=>({
    engine:'codex',account_label,observed_at:now
  }))},now)
  assert.doesNotMatch(JSON.stringify(data),/Camille|@/)
  assert.equal(data.accounts.length,3)
})

test('les fenêtres gardent le rythme et l’échéance du bon abonnement sans exposer les clés privées',()=>{
  const sub={id:'secret-interne',engine:'antigravity',account_email:'personne@example.invalid',
    connection_ids:['antigravity-berges','antigravity-cartae'],machine_id:'cartae, berges',
    machines:['cartae','berges'],observed_at:now,source_state:'live_probe',
    windows:[
      {window:'gemini-5h',label:'Gemini · 5h',status:'reset_elapsed',resets_at:now-5},
      {window:'gemini-weekly',label:'Gemini · 7j',remaining_percent:85,resets_at:now+432000},
      {window:'3p-weekly',label:'Claude/GPT · 7j',remaining_percent:100},
      {window:'unknown',label:'externe/privé',remaining_percent:30}
    ]}
  const revision={account_key:sub.account_email,renewal_at:now+654321,subscription_cancelled:true}
  const track={subscription_id:sub.id,engine:sub.engine,window:'gemini-weekly',remaining_percent:85,
    resets_at:now+432000,rate_recent_pct_per_h:2.45}
  const report={generated_at:now,subscriptions:[sub],arbitrage:[
    {engine:sub.engine,ranking:[revision]},{engine:sub.engine,ranking:[revision]}
  ],trajectories:[{...track,resets_at:now-1},track]}
  const [account]=publicLimits(report,now).accounts
  assert.equal(account.label,'')
  assert.deepEqual(account.machines,['cartae','berges'])
  assert.equal(account.windows[2].label,'Claude/GPT · 7j')
  assert.equal(account.windows[3].label,'Durée non précisée')
  assert.equal(account.stale,false)
  assert.equal(account.windows[0].passed,true)
  assert.equal(account.windows[0].percent,null)
  assert.equal(account.windows[1].recentRate,2.45)
  assert.deepEqual(account.renewal,{at:now+654321,cancelled:true})
  assert.doesNotMatch(JSON.stringify(account),/secret-interne|@/)
  const [management]=publicLimits(report,now,true).accounts
  assert.equal(management.email,sub.account_email)
  assert.doesNotMatch(JSON.stringify(management),/secret-interne/)
  const [invalid]=publicLimits({subscriptions:[{...sub,account_email:'<img>@example.invalid'}]},now,true).accounts
  assert.equal(invalid.email,undefined)
  const ambiguous={...report,trajectories:[track,track],arbitrage:[
    ...report.arbitrage,{engine:sub.engine,ranking:[{...revision,subscription_cancelled:false}]}]}
  const [conflict]=publicLimits(ambiguous,now).accounts
  assert.equal(conflict.windows[1].recentRate,null)
  assert.equal(conflict.renewal,null)
})

test('la priorité par famille pointe uniquement vers un compte vérifié sans divulguer son identifiant',()=>{
  const subs=['moi','autre'].map(local=>({engine:'antigravity',account_email:local+'@example.invalid',logged_in:true}))
  const preferred=account_key=>({account_key,is_recommended:true,eligible:true,enabled:true,logged_in:true})
  const pool=(name,index)=>({engine:'antigravity',pool:name,mode:'auto',
    recommended_account_key:subs[index].account_email,ranking:[preferred(subs[index].account_email)]})
  const arbitrage=[pool('gemini',0),pool('3p',1),pool('mauvaise-famille',0)]
  const report=publicLimits({subscriptions:subs,arbitrage},now)
  assert.deepEqual(report.routing,[
    {engine:'antigravity',family:'Gemini',mode:'auto',account:0},
    {engine:'antigravity',family:'Claude/GPT',mode:'auto',account:1}
  ])
  assert.doesNotMatch(JSON.stringify(report),/@example|mauvaise-famille/)
  const conflict=publicLimits({subscriptions:[...subs,subs[0]],arbitrage:[...arbitrage,pool('3p',0)]},now)
  assert.deepEqual(conflict.routing,[{engine:'antigravity',family:'Gemini',mode:'auto',account:null}])
})

test('seules les étapes des tours propres aux fils concernés sortent de la base',t=>{
  const {s,f,a,add}=journal(t)
  const target=add('origine')
  add('copie',{inherited:true})
  add('sans-tour')
  s.run("DELETE FROM turns WHERE turn='sans-tour'")
  const autre=s.newThread(a.id)
  s.run("INSERT INTO turns VALUES(?, 'origine', 'signature', '{}')",autre.id)
  s.history.saveStep(autre.id,'origine',{ref:'x',kind:'dynamic_tool',label:'bridget_auto_delegate',
    position:1,time:now,detail:{toolName:'bridget_auto_delegate',input:{request_id:request}}})
  const lectures=[]
  const trace={prepare(sql){
    const stmt=s.db.prepare(sql)
    if(!/\bFROM steps\b/i.test(sql))return stmt
    return {*iterate(...params){
      for(const row of stmt.iterate(...params)){
        lectures.push([row.thread,row.turn])
        yield row
      }
    }}
  }}
  assert.equal(readAnchors(trace,[mission])[0].message,target)
  assert.deepEqual(lectures,[[f.id,'origine']])
})

test('deux périodes réutilisent le décodage, jamais les liens ni le contenu',async t=>{
  const {s,f,a,dir,add}=journal(t)
  const message=add('original')
  const memo={}
  const first=await readIsolated('anchors',[mission],dir,memo)
  assert.equal(first[0].message,message)
  assert.equal(memo.calls.size,1)
  const [[hash,x]]=memo.calls
  for(const key of [hash,x.request,...x.result])assert.match(key,/^[0-9a-f]{64}$/)
  assert.deepEqual(Object.keys(x).sort(),['group','request','result'])
  assert.deepEqual(Object.keys(first[0]).sort(),['agent','focus','generation','message','proof','thread','turn','why'])
  let reads=0
  const trace={prepare(sql){
    const stmt=s.db.prepare(sql)
    if(!sql.includes('FROM outputs'))return stmt
    return {get(...args){reads++;return stmt.get(...args)}}
  }}
  assert.deepEqual(readAnchors(trace,[mission],memo),first)
  assert.equal(reads,0)
  assert.equal(readAnchors(trace,[{...mission,request:'référence différente'}],memo)[0].why,'conflict')
  add('copie')
  assert.equal(readAnchors(trace,[mission],memo)[0].why,'multiple')
  assert.equal(reads,0)
  s.run("UPDATE turns SET meta=? WHERE thread=? AND turn='copie'",JSON.stringify({inherited:true}),f.id)
  assert.equal((await readIsolated('anchors',[mission],dir,memo))[0].message,message)
  s.run("INSERT INTO custody VALUES(?,2,'retired','ailleurs','transfert')",a.id)
  assert.deepEqual(await readIsolated('anchors',[mission],dir,memo),[null])
  assert.equal(memo.calls.size,0)
})

test('un reçu remplacé ou devenu illisible ne réemploie pas la preuve précédente',t=>{
  const {s,f,add}=journal(t)
  const memo={}
  const link=()=>readAnchors(s.db,[mission],memo)[0]
  const message=add('tour')
  assert.equal(link().message,message)
  const replace=output=>s.history.saveStep(f.id,'tour',{ref:'tour',kind:'dynamic_tool',label:'bridget_auto_delegate',position:1,time:now,
    detail:{toolName:'bridget_auto_delegate',input:{request_id:request},output}})
  replace({task_id:randomUUID()})
  assert.equal(link().why,'conflict')
  replace({isError:true,task_id:id})
  assert.ok(!link().message)
  assert.equal(memo.calls.size,0)
  replace({task_id:id})
  assert.equal(link().message,message)
  replace({task_id:id,note:'x'.repeat(2*1024*1024)})
  assert.ok(!link().message)
  assert.equal(memo.calls.size,0)
  replace({task_id:id})
  assert.equal(link().message,message)
  s.run('DELETE FROM steps WHERE thread=?',f.id)
  assert.ok(!link().message)
  assert.equal(memo.calls.size,0)
})

test('un détail incohérent, une réponse trop large ou une lecture interrompue ne restent pas en mémoire',async t=>{
  const {s,f,dir,add}=journal(t)
  const memo={}
  add('test',{output:[id,...Array.from({length:4},()=>randomUUID())].map(task_id=>({task_id}))})
  const read=()=>readIsolated('anchors',[mission],dir,memo)
  assert.equal((await read())[0].why,'conflict')
  assert.equal(memo.calls.size,0)
  s.history.saveStep(f.id,'test',{ref:'test',kind:'dynamic_tool',label:'bridget_delegate',position:1,time:now,
    detail:{toolName:'bridget_delegate',input:{request_id:request},output:{task_id:id}}})
  assert.equal((await read())[0].proof,'both')
  assert.equal(memo.calls.size,1)
  await assert.rejects(readIsolated('anchors',[mission],join(dir,'absent'),memo),/indisponibles/)
  assert.equal(memo.calls,undefined)
  const other=journal(t)
  other.add('autre',{output:{task_id:randomUUID()}})
  const wrong=other.s.one('SELECT bytes FROM outputs')
  s.run('UPDATE outputs SET bytes=?',wrong.bytes)
  assert.ok(!(await read())[0].message)
  assert.equal(memo.calls.size,0)
})

test('Efficacité accepte uniquement les filtres définis et une simulation bornée',async()=>{
  const {checkOverview}=await import('../main/overview.mjs')
  const efficiency={machine:'macbook-m1',provider:'all',project:'projet-test',step:'day',offset:60}
  const simulation={produce_s_to_a_pct:80,standalone_s_to_a_pct:50,verify_s_to_a_pct:100,escalation_to_s_pct:20,preverify_a_to_b:true}
  checkOverview({days:7,efficiency})
  checkOverview({days:90,efficiency,simulation})
  for(const extra of [{limits:true},{connections:true},{fleet:true},{days:14},{simulation:{...simulation,extra:true}},
    {simulation:{...simulation,escalation_to_s_pct:61}},{simulation:{...simulation,verify_s_to_a_pct:-1}},
    {efficiency:{...efficiency,offset:999}},{efficiency:{...efficiency,project:'../../autre'}},{efficiency:{...efficiency,step:'year'}}])
    assert.throws(()=>checkOverview({days:7,efficiency,...extra}))
  assert.throws(()=>checkOverview({days:7,simulation}))
})

test('les recharges du forfait distinguent le zéro mesuré du zéro par défaut du classement',()=>{
  const email='compte@example.test'
  const read=(extra={},fallback={})=>publicLimits({subscriptions:[{engine:'claude',account_email:email,...extra}],
    arbitrage:[{engine:'claude',ranking:[{account_key:email,manual_resets_available:0,...fallback}]}]},now,true).accounts[0]
  assert.equal(read().resets,undefined)
  assert.equal(read({manual_resets_available:0},{manual_resets_available:2}).resets,0)
  const bank=read({manual_resets_available:2,manual_reset_expirations:[now+100,now-300,now+50]})
  assert.equal(bank.resets,2)
  assert.deepEqual(bank.expirations,[now+50,now+100])
})

test('Seuls les reçus uniques des missions en cours désignent un compte par poste',t=>{
  const db=core(t)
  const add=(id,state,machine,duplicate=false)=>{
    db.prepare('INSERT INTO native_delegations VALUES (?,?,?,?)').run(id,'instance',id,JSON.stringify({
      owner,state,remote_placement:{machine_id:machine},request:{agent_type:'profil'}}))
    const receipt=()=>db.prepare('INSERT INTO auto_admission_receipts VALUES (?,?,?,?)').run(id,owner,id,
      JSON.stringify({decision:{engine:'codex',connection_id:'profil',machine_id:'mac'}}))
    receipt()
    if(duplicate)receipt()
  }
  add('a','working','mac')
  add('b','working','autre')
  add('c','result_available','mac')
  add('d','working','mac',true)
  const rows=activeAssignments(db)
  assert.equal(rows.length,2)
  assert.equal(rows.find(r=>r.connection).total,1)
  const status={known_machines:['mac'],connections:[{engine:'codex',machine_id:'mac',connection_id:'profil',
    account_email:'studio@example.test',auth_state:'authenticated'}]}
  const data={subscriptions:[{engine:'codex',account_email:'studio@example.test',windows:[]}]}
  assert.equal(publicLimits(data,now,true,status,rows).accounts[0].placements[0].running,1)
  assert.deepEqual(publicLimits(data,now,true,status,rows).unidentified,[{engine:'codex',machine:'autre',total:1}])
  assert.equal(publicLimits(data,now,false,status,rows).unidentified,undefined)
  assert.equal(publicLimits(data,now,false,status,rows).accounts[0].placements,undefined)
})

test('Une connexion par défaut peut porter un autre nom que le type de la mission',t=>{
  const db=core(t)
  for(const engine of ['antigravity','codex','claude','cursor']){
    const connection=engine+'-serveur'
    const email='prive@example.test'
    db.prepare('INSERT INTO native_delegations VALUES (?,?,?,?)').run(engine,'instance',engine,
      JSON.stringify({owner,state:'working',remote_placement:{machine_id:'serveur'},request:{agent_type:engine}}))
    db.prepare('INSERT INTO auto_admission_receipts VALUES (?,?,?,?)').run(engine,owner,engine,
      JSON.stringify({decision:{engine,connection_id:connection,machine_id:'serveur'}}))
    const data={subscriptions:[{engine,account_email:email,windows:[]},{engine,account_email:'autre@example.test',windows:[]}]}
    const profile={engine,machine_id:'serveur',connection_id:connection,agent_type:engine,account_email:email,auth_state:'authenticated'}
    const status={known_machines:['serveur'],connections:[profile,{...profile,connection_id:'autre',account_email:'autre@example.test'}]}
    const activity=()=>publicLimits(data,now,true,status,activeAssignments(db)).accounts.map(a=>a.placements[0].running)
    assert.deepEqual(activity(),[1,0])
    profile.agent_type='profil différent'
    assert.deepEqual(activity(),[0,0])
    profile.agent_type=engine
    status.connections[1].covered_connections=[connection]
    assert.deepEqual(activity(),[0,0])
  }
})
