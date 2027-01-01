import test from 'node:test'
import assert from 'node:assert/strict'
import { hostname } from 'node:os'
import { randomUUID } from 'node:crypto'
import { Bridge, bridgeProblem, childLinks, catalogue, projectAgents, publicEvents, missionArgs, taskProgress, respondArgs } from '../main/bridge.mjs'
import { Store } from '../main/store.mjs'
import { stations } from './stations.mjs'
import { Actions } from '../main/actions.mjs'
import { subscriptionSummary,suggestion } from '../renderer/subscriptions.mjs'

const now=Math.floor(Date.now()/1000)
const row={machine_id:'serveur',engine:'codex',connection_id:'compte',model:'m',supported_efforts:['medium','high']}
const raw={options:[row],connection_catalogues:[{...row,models:[{...row,authorized_service_tiers:['priority']}],auth:'reported_present',age_secs:5,ttl_secs:180}]}
const usage={cache_ttl_secs:300,subscriptions:[{connection_ids:['compte'],engine:'codex',machines:['serveur'],source_state:'live_probe',observed_at:now,account_email:'privé@example.invalid',windows:[{label:'5h',remaining_percent:64}]}]}
const base={root:'/projet',text:'Question',head:'1'.repeat(40),key:randomUUID(),lifetime:'persistent'}
test('quotas avec date, rattachement précis, aucune clé ni adresse dans le résultat',()=>{
  const models=catalogue(raw,usage)
  assert.equal(models[0].windows[0].percent,64)
  assert.equal(models[0].windows[0].label,'5h')
  assert.ok(!JSON.stringify(models).includes('example.invalid'))
  assert.deepEqual(catalogue(raw,{subscriptions:[{...usage.subscriptions[0],machines:['ailleurs']} ]})[0].windows,[])
  assert.equal(catalogue(raw,{subscriptions:[{...usage.subscriptions[0],observed_at:1}]})[0].stale,true)
})

test('un abonnement partagé reste une réserve, avec une connexion choisissable par machine',()=>{
  const models=['portable','bureau','monordinateur','serveur']
  const ids=models.map(machine=>'profil-'+machine)
  const options=models.flatMap((machine_id,i)=>['un','deux'].map(model=>({...row,model,machine_id,connection_id:ids[i]})))
  const sub={...usage.subscriptions[0],id:'information-privée',machines:models,connection_ids:ids,account_label:'Équipe'}
  const all=catalogue({options},{subscriptions:[sub]})
  assert.equal(new Set(all.map(r=>r.quotaGroup)).size,1)
  assert.ok(all[0].quotaGroup)
  assert.ok(!JSON.stringify(all).includes(sub.id))
  assert.ok(!JSON.stringify(all).includes(sub.account_email))
  const accounts=subscriptionSummary(all)
  assert.equal(accounts.length,1)
  assert.equal(accounts[0].connections.length,4)
  assert.equal(accounts[0].windows.length,1)
  assert.deepEqual(accounts[0].windows.map(w=>w.percent),[64])
  assert.equal(subscriptionSummary(all.filter(r=>r.machine==='bureau'))[0].connections.length,1)
  for(const id of ids){
    const args=missionArgs(base,{account:id},all)
    assert.equal(args.connection_id,id)
    assert.equal(args.machine_id,undefined)
    assert.equal(args.pin,undefined)
  }
  assert.equal(missionArgs(base,{},all).connection_id,undefined)
})

test('ni un même nom ni une attribution ambiguë ne prouvent un abonnement commun',()=>{
  const options=['alpha','bêta'].map(machine_id=>({...row,machine_id,connection_id:'acc-'+machine_id}))
  const subscriptions=options.map(o=>({...usage.subscriptions[0],machines:[o.machine_id],connection_ids:[o.connection_id],account_label:'Équipe'}))
  const a=catalogue({options},{subscriptions})
  assert.equal(subscriptionSummary(a).length,2)
  const b=catalogue({options},{subscriptions:[...subscriptions,subscriptions[0]]})
  assert.equal(subscriptionSummary(b).length,2)
  assert.ok(!b[0].quotaGroup)
  assert.deepEqual(b[0].windows,[])
  const c=catalogue({options},null)
  assert.equal(subscriptionSummary(c).length,2)
  assert.ok(c.every(r=>!r.quotaGroup&&r.usageUnavailable))
})

test('une limite de durée inconnue reste visible et deux fenêtres de sept jours restent distinctes',()=>{
  const sub={...usage.subscriptions[0],windows:[
    {label:'unknown',window:'unknown',status:'rate_limit_reached',remaining_percent:0},
    {label:'7j',window:'primary/10080m',remaining_percent:64},
    {label:'7j',window:'secondary/10080m',remaining_percent:19}
  ]}
  const all=catalogue({options:[row,{...row,model:'alternative'}]},{subscriptions:[sub]})
  const [a]=subscriptionSummary(all)
  assert.deepEqual(a.windows.map(w=>w.percent),[0,64,19])
  assert.match(a.windows[0].label,/Période non précisée/)
  assert.equal(a.windows[0].blocked,true)
  assert.notEqual(a.windows[1].label,a.windows[2].label)
  assert.equal(a.exhausted,true)
})

test('placement automatique, modèle et machine indépendants, droits restrictifs',()=>{
  const models=catalogue(raw,usage)
  const automatic=missionArgs(base,{},models)
  for(const field of ['model','machine_id','engine','effort','connection_id','service_tier']) assert.equal(automatic[field],undefined)
  assert.equal(automatic.posture,'discovery')
  assert.equal(automatic.expected_base_commit,base.head)
  assert.equal(automatic.quota_fallback_authorized,false)
  const manual=missionArgs(base,{model:'m',effort:'high',service:'priority'},models)
  assert.equal(manual.model,'m')
  assert.equal(manual.effort,'high')
  assert.equal(manual.service_tier,'priority')
  assert.equal(manual.connection_id,undefined)
  assert.equal(manual.machine_id,undefined)
  assert.throws(()=>missionArgs(base,{access:'full'},models),/autorisé/)
  assert.throws(()=>missionArgs(base,{machine:'absente'},models),/disponible/)
  assert.throws(()=>missionArgs(base,{model:'m',effort:'max'},models),/disponible/)
  const exhausted=catalogue(raw,{...usage,subscriptions:[{...usage.subscriptions[0],windows:[{label:'5h',remaining_percent:0}]}]})
  assert.throws(()=>missionArgs(base,{account:'compte'},exhausted),/quota/i)
  assert.throws(()=>missionArgs(base,{access:'edit',workspace:'shared'},models,{readOnly:true}),/autorisé/)
})

test('une adresse ne provient jamais d’un autre projet ou d’un préfixe',()=>{
  const a={agent_id:randomUUID(),display_name:'alice',communication_project:{root:'/projet',host:'poste'}}
  assert.equal(projectAgents([a,{...a,agent_id:'préfixe'},{...a,communication_project:{root:'/autre'}}],['/projet'],'poste').length,1)
  assert.deepEqual(projectAgents([a],['/projet'],'autre'),[])
})

test('journal borné au message et aux événements publics, le résultat reste séparé',()=>{
  const values=[
    ['thought','secret'],['reasoning','ne pas afficher'],['text','Message public'],['text',' en cours'],['tool_call','git status']
  ].map(([kind,content],i)=>({message_id:'m',event:'update',payload:{kind,content},ts:now+i,seq:i+1}))
  values.push({...values[2],message_id:'other',payload:{kind:'text',content:'autre fil'}})
  const events=publicEvents(values,'m')
  assert.ok(!/secret|autre fil|ne pas afficher/.test(JSON.stringify(events)))
  assert.equal(events[0].text,'Message public en cours')
  assert.equal(events[1].type,'tool')
  assert.equal(taskProgress({status:'working',summary:'en cours'}).phase,'working')
  assert.equal(taskProgress({status:'result_available',result:'terminé'}).body,'terminé')
  assert.equal(taskProgress({status:'starting',pending_requests:[{request_id:'x'}]}).phase,'decision')
  assert.notEqual(taskProgress({status:'in_flight'}).phase,'finished')
})

test('seules les décisions offertes peuvent être transmises',()=>{
  const job={task:'m',details:{pending:[{request_id:'r',offered:['decline'],verdict:'parent'}]}}
  assert.throws(()=>respondArgs(job,'r','accept'),/proposée/)
  assert.equal(respondArgs(job,'r','decline').decision,'decline')
  job.details.pending[0].verdict='human'
  assert.throws(()=>respondArgs(job,'r','decline'),/humaine/)
})

test('admission sans réponse, une actualisation reste une lecture et ne crée rien',async t=>{
  const store=new Store(':memory:')
  t.after(()=>store.close())
  const p=store.project('/projet')
  store.editProject(p.id,{settings:{bridget:true}})
  const a=store.agent(p.id,{kind:'auto',name:'Contrôle'})
  const f=store.newThread(a.id)
  const calls=[]
  const b={catalogue:async()=>catalogue(raw,usage),call:async(_p,name)=>{
    calls.push(name)
    if(name==='bridget_auto_delegate') throw Error('Connexion interrompue')
    return {messages:[]}
  }}
  const actions=new Actions({store,bridge:b,workspace:{head:async()=>base.head,content:async()=>[]},emit:()=>{}})
  const q={key:randomUUID(),thread:f.id,text:'Vérifier',version:0,target:f.target}
  await actions.send(q)
  assert.equal(store.job(q.key).phase,'unknown')
  await actions.inspect(q.key)
  await assert.rejects(actions.send(q))
  assert.equal(calls.filter(n=>n==='bridget_auto_delegate').length,1)
  assert.equal(store.job(q.key).phase,'unknown')
})

test('un sous-plafond épuisé ne bloque pas un autre modèle du même abonnement',()=>{
  for(const [engine,model,other,window] of [['claude','opus','fable','seven_day_fable'],['antigravity','gemini','claude','3p-5h']]){
    const subscriptions=[{...usage.subscriptions[0],engine,windows:[{window,label:'7j',remaining_percent:0}]}]
    const rows=catalogue({options:[{...row,engine,model},{...row,engine,model:other}]},{subscriptions})
    assert.equal(rows[0].exhausted,false)
    assert.equal(rows[1].exhausted,true)
  }
})

test('un renfort appartient au donneur d’ordre vérifié, jamais à son homonyme',()=>{
  const id=randomUUID,agent=id(),address=id(),child=id(),task=id(),other=id(),nested=id()
  const contacts=[{id:agent,address}]
  const active=[{owner:agent,task,child}]
  const present=[{address,name:'Direction'},{address:nested,name:'Bureau des mesures'}]
  const job={task_id:id(),parent_task_id:task,owner:child,child:nested,state:'running',age_secs:20}
  const sibling={task_id:id(),owner:address,child:id(),state:'queued',age_secs:0}
  const invalid=[
    {...job,owner:id(),child:id(),task_id:id()},
    {...job,parent_task_id:other,child:id(),task_id:id()},
    {...sibling,state:'cancelled',age_secs:90000,task_id:id()},
    {...sibling,task_id:task},
    {...sibling,owner:other,task_id:id()},
  ]
  const rows=childLinks([job,job,sibling,...invalid],contacts,active,present)
  assert.equal(rows.length,2)
  assert.equal(rows[0].agent,agent)
  assert.equal(rows[0].name,'Bureau des mesures')
  assert.equal(rows[0].address,nested)
  assert.ok(!rows[1].address)
  const saved={id:id(),address:sibling.child,name:'Dessin'}
  const [offline]=childLinks([sibling],[...contacts,saved],[],present)
  assert.equal(offline.linked,saved.id)
  assert.equal(offline.name,saved.name)
  assert.equal(offline.address,undefined)
  assert.deepEqual(childLinks([sibling],contacts,[],[]),[])
  const over=childLinks([sibling,{...sibling,state:'failed',task_id:id()}],contacts,active,present)
  assert.deepEqual(over.map(r=>[r.phase,r.ended]),[['accepted',false],['failed',true]],'un travail clos reste lisible une journée')
  assert.deepEqual(childLinks([job],[],[...active,{...active[0],owner:other}],present),[])
})

test('un premier retour partiel ou un dossier non vérifié ne clôt pas la mission',()=>{
  const task_id=randomUUID()
  const report={status:'result_available',task_id,summary:'Extrait',summary_truncated:true}
  assert.equal(taskProgress(report).phase,'working')
  assert.equal(taskProgress(report).body,undefined)
  const pending=taskProgress({...report,status:'failed',work_state:'waiting_for_children'})
  assert.equal(pending.phase,'working')
  assert.ok(pending.details.waiting)
  const done=taskProgress({...report,result:'Extrait complet',quota_switch_report:{kind:'connection_relaxed',relaxed_axes:['connection_id']}})
  assert.equal(done.phase,'finished')
  assert.equal(done.body,'Extrait complet')
  assert.equal(done.details.switched,'connection_relaxed')
  assert.equal(taskProgress({status:'refused'}).phase,'refused')
  assert.match(bridgeProblem('task_unavailable {"field":"task_id"}'),/mission/)
  assert.match(bridgeProblem('native_mission_invalid:native_mission_invalid'),/refusée par sécurité/i)
  assert.match(bridgeProblem('native_child_primary_absent'),/reconnecte/i)
  assert.match(bridgeProblem('native_child_not_live'),/liaison avec l’agent cible/i)
  assert.match(bridgeProblem('native_sender_primary_absent'),/liaison du bureau/i)
  assert.match(bridgeProblem('remote_execution_ended'),/processus de l’agent/i)
  assert.doesNotMatch(bridgeProblem('remote_execution_ended'),/Claude|OAuth/i)
  assert.doesNotMatch(bridgeProblem('erreur '+task_id),/erreur|[0-9]/)
})

test('le résultat du tour suivant ne réinsère pas sa notification abrégée dans le fil',()=>{
  const s=new Store(':memory:'),p=s.project('/projet'),a=s.agent(p.id,{name:'Pilote'}),f=s.newThread(a.id)
  const task=randomUUID(),child=randomUUID(),notify=[]
  const b=new Bridge({store:s,emit:e=>notify.push(e)})
  const keys=[randomUUID(),randomUUID()]
  keys.forEach((key,i)=>{
    s.begin({key,thread:f.id,kind:'mission',payload:{target:a.id},text:'Message '+i,version:i})
    s.claim(key)
    s.progress(key,i?'working':'finished',{task,child,body:i?null:'Première réponse',details:{round:i+1}})
  })
  b.incoming(p,{id:'native-result-'+task+'-r2',from:child,body:'Résumé'})
  assert.equal(notify[0].type,'refresh-job')
  assert.equal(notify[0].key,keys[1])
  assert.equal(s.inbox(p.id).length,0)
  assert.equal(s.job(keys[1]).phase,'working')
  b.incoming(p,{id:'native-result-'+task,from:child,body:'Premier tour'})
  assert.equal(s.inbox(p.id).length,0)
  assert.equal(s.thread(f.id).messages.length,3)
  s.close()
})

test('un reçu durable rétablit la mission après coupure, sans recommencer ni changer de tour',async t=>{
  const store=new Store(':memory:'),p=store.project('/projet')
  t.after(()=>store.close())
  store.editProject(p.id,{settings:{bridget:true}})
  const f=store.newThread(store.agent(p.id,{kind:'auto',name:'Pilote'}).id)
  const task_id=randomUUID(),key=randomUUID(),calls=[],events=[]
  let round=2,finish=false
  const b={catalogue:async()=>catalogue(raw,usage),call:async(_p,name,args)=>{
    calls.push(name)
    if(name==='bridget_auto_delegate')throw Error('Connexion interrompue')
    if(name==='admission_receipt'){
      assert.equal(args.request_id,key)
      return {task_id,round:1}
    }
    assert.equal(name,'bridget_task_status')
    assert.deepEqual(args,{task_id})
    return {status:finish?'result_available':'running',task_id,round,result:finish?'Vérifié':null}
  }}
  const actions=new Actions({store,bridge:b,workspace:{head:async()=>base.head,content:async()=>[]},emit:e=>events.push(e)})
  const j=await actions.send({key,thread:f.id,text:'Vérifier',version:0,target:f.target})
  assert.equal(j.phase,'unknown')
  await assert.rejects(actions.inspect(key),/tour/)
  assert.equal(store.job(key).task,task_id)
  assert.equal(store.job(key).details.round,1)
  round=1
  assert.equal((await actions.inspect(key)).phase,'working')
  const count=events.length
  await actions.inspect(key)
  assert.equal(events.length,count,'une lecture identique ne réaffiche pas la conversation')
  finish=true
  await Promise.all([actions.inspect(key),actions.inspect(key)])
  assert.equal(store.job(key).phase,'finished')
  assert.deepEqual(store.thread(f.id).messages.map(m=>m.body),['Vérifier','Vérifié'])
  assert.equal(calls.filter(n=>n==='bridget_auto_delegate').length,1)
  assert.equal(calls.filter(n=>n==='admission_receipt').length,1)
})

test('une précision du sous-agent ne remplace jamais le résultat, une réponse directe se termine une seule fois',t=>{
  const s=new Store(':memory:'),p=s.project('/projet'),a=s.agent(p.id,{name:'Pilote'}),f=s.newThread(a.id)
  t.after(()=>s.close())
  const child=randomUUID(),task=randomUUID(),key=randomUUID(),notification=[]
  const b=new Bridge({store:s,emit:e=>notification.push(e)})
  s.begin({key,thread:f.id,kind:'mission',payload:{target:a.id},text:'Comparer',version:0})
  s.claim(key)
  s.progress(key,'working',{child,task})
  b.incoming(p,{id:randomUUID(),in_reply_to:key,from:child,body:'Je vérifie.'})
  assert.equal(s.job(key).phase,'working')
  assert.equal(s.thread(f.id).messages.at(-1).body,'Je vérifie.')
  const direct=randomUUID()
  s.begin({key:direct,thread:f.id,kind:'message',payload:{target:a.id,address:child},text:'Terminée ?',version:1})
  s.claim(direct)
  const r={id:randomUUID(),in_reply_to:direct,from:child,body:'Oui'}
  b.incoming(p,{...r,id:randomUUID(),from:randomUUID()})
  assert.equal(s.inbox(p.id).length,1)
  b.incoming(p,r)
  b.incoming(p,r)
  assert.equal(s.job(direct).phase,'finished')
  assert.equal(notification.filter(e=>e.key===direct).length,1)
  assert.equal(s.thread(f.id).messages.filter(m=>m.body==='Oui').length,1)
})

test('un quota inclus vide avec des crédits signalés ne bloque pas la consultation du compte',()=>{
  const baseSub={...usage.subscriptions[0],windows:[{label:'5h',remaining_percent:0}]}
  const choice=sub=>catalogue(raw,{subscriptions:[{...baseSub,...sub}]})[0]
  assert.equal(choice({credits_balance:'0'}).exhausted,true)
  assert.equal(choice({credits_balance:'0.3'}).exhausted,false)
  assert.equal(choice({credits_balance:'inconnu'}).exhausted,true)
  assert.equal(choice({credits_unlimited:true}).hasCredits,true)
  assert.equal(choice({observed_at:now-600,credits_balance:'1'}).hasCredits,false)
  const outdated=choice({windows:[{label:'5h',remaining_percent:0,resets_at:now-5}]})
  assert.equal(outdated.stale,true)
  assert.equal(outdated.exhausted,false)
  const args=missionArgs(base,{account:'compte'},[choice({credits_balance:'1'})])
  assert.equal(args.quota_fallback_authorized,false)
  assert.equal(args.connection_id,'compte')
})

test('journal natif au format daté du transport, commande, fichier et réponse publique',()=>{
  const ts='2026-08-22T00:00:00Z'
  const entries=[
    {kind:'command',text:'git status',output_tail:'OK',state:'completed',exit_code:0},
    {kind:'tool',text:'Lecture du projet',state:'completed'},
    {kind:'file',text:'/projet/dossier.txt',write_confirmed:true},
    {kind:'reasoning',text:'Information privée'},
    {kind:'text',content:'Voici le résultat'}
  ].map((payload,i)=>({v:1,ts,session_id:'s',message_id:'m',seq:i+1,event:'update',payload}))
  const events=publicEvents(entries,'m')
  assert.deepEqual(events.map(x=>x.text),['git status','Lecture du projet','/projet/dossier.txt','Voici le résultat'])
  assert.ok(events.every(e=>e.time===Date.parse(ts)))
  assert.equal(events[0].output,'OK')
  assert.equal(events[2].type,'file')
  assert.equal(publicEvents([{...entries[0],ts:'inconnu'}],'m')[0].time,undefined)
})

test('un refus avant admission et une attestation incertaine ne se traitent pas de la même façon',async t=>{
  const store=new Store(':memory:'),p=store.project('/projet')
  t.after(()=>store.close())
  store.editProject(p.id,{settings:{bridget:true}})
  const f=store.newThread(store.agent(p.id,{kind:'auto',name:'Pilote'}).id)
  const bridge={catalogue:async()=>[],call:async(_p,_name,args)=>{
    const cause=args.task.split('\n').at(-1)
    const err=Object.assign(Error(bridgeProblem(cause)),{code:'native_delegation_refused',refusal:cause})
    throw err
  }}
  const a=new Actions({store,bridge,workspace:{head:async()=>base.head,content:async()=>[]},emit:()=>{}})
  const send=(text,version)=>a.send({text,thread:f.id,version,target:f.target,key:randomUUID()})
  const first=await send('development_grant_required',0)
  assert.equal(first.phase,'refused')
  assert.match(first.details.reason,/autorisation/i)
  assert.match(first.details.reason,/Répertoire/)
  const next=await send('permission_attestation_unavailable',1)
  assert.equal(next.phase,'unknown')
  await assert.rejects(send('Troisième mission',2),/reçu/)
})

test('les droits consultés proviennent du bureau du projet et ne révèlent aucune connexion',async t=>{
  const store=new Store(':memory:'),p=store.project('/projet')
  t.after(()=>store.close())
  const b=new Bridge({store})
  await assert.rejects(b.rights(p),/Activez/)
  store.editProject(p.id,{settings:{bridget:true}})
  b.call=async(_p,operation,options)=>{
    assert.equal(operation,'bridget_capabilities')
    assert.deepEqual(options,{compact:false})
    return {cwd_scope:'root',cwd_root:'/projet',providers:[
      {agent_type:'A',development:true,connection_id:'secret'},
      {agent_type:'B',development:false},
      {agent_type:'C',development:true,can_run:false}
    ]}
  }
  const access=await b.rights(p)
  assert.equal(access.scope,'root')
  assert.equal(access.root,'/projet')
  assert.deepEqual(access.editors,['A'])
  assert.ok(!JSON.stringify(access).includes('secret'))
  assert.match(bridgeProblem('provider_quota_exhausted:...'),/quota/i)
})

test('une limite de lecture du projet interdit de continuer une ancienne mission en modification',async t=>{
  const store=new Store(':memory:'),p=store.project('/projet')
  t.after(()=>store.close())
  const a=store.agent(p.id,{kind:'auto',lifetime:'persistent',name:'Pilote',options:{access:'edit'}})
  const f=store.newThread(a.id)
  const previous=randomUUID(),task=randomUUID()
  store.begin({key:previous,thread:f.id,kind:'mission',payload:{target:a.id,options:{access:'edit'},mandate:a.mandate},text:'Avant',version:0})
  store.claim(previous)
  store.progress(previous,'finished',{task,body:'Première réponse',details:{available:true}})
  store.editProject(p.id,{settings:{bridget:true,readOnly:true}})
  const calls=[]
  const b={catalogue:async()=>[],call:async(_p,name,args)=>{
    calls.push([name,args])
    return {task_id:randomUUID(),status:'running',round:1}
  }}
  const actions=new Actions({store,bridge:b,workspace:{head:async()=>base.head,content:async()=>[]},emit:()=>{}})
  await actions.send({thread:f.id,target:a.id,text:'Suite',version:1,key:randomUUID()})
  assert.equal(calls.length,1)
  assert.equal(calls[0][0],'bridget_auto_delegate')
  assert.equal(calls[0][1].posture,'discovery')
  assert.equal(calls[0][1].quota_fallback_authorized,false)
})

test('journal de la réponse directe, lecture tardive sans doublon et sans autre opération du même agent',async t=>{
  const s=new Store(':memory:'),p=s.project('/projet'),address=randomUUID()
  t.after(()=>s.close())
  const a=s.agent(p.id,{name:'Pilote',kind:'contact',address}),f=s.newThread(a.id)
  s.editProject(p.id,{settings:{bridget:true}})
  const key=randomUUID(),reads=[],emissions=[]
  const b=new Bridge({store:s,emit:()=>{}})
  b.read=async(project,args)=>{
    assert.equal(project.id,p.id)
    reads.push(args)
    return {agent:address,entries:[
      {seq:1,event:'command',message_id:randomUUID(),payload:{text:'Autre mission'}},
      {seq:2,event:'command',message_id:key,payload:{text:'Vérification'}},
      {seq:3,event:'text',message_id:key,payload:{text:'Terminé.'}}
    ],through_seq:3,next_seq:4,complete:true}
  }
  const actions=new Actions({store:s,bridge:b,emit:e=>emissions.push(e)})
  s.begin({key,thread:f.id,kind:'message',payload:{target:a.id,address},text:'Comparer',version:0})
  s.claim(key)
  s.progress(key,'accepted',{remoteId:key})
  b.incoming(p,{id:randomUUID(),in_reply_to:key,from:address,body:'Terminé.'})
  const done=s.job(key)
  assert.equal(done.phase,'finished')
  await Promise.all([actions.activity(done),actions.activity(done)])
  assert.deepEqual(reads,[['journal',address,'--tail','200']])
  assert.equal(emissions.length,1)
  await actions.activity(s.job(key))
  assert.deepEqual(reads[1],['journal',address,'--from-seq','4'])
  assert.deepEqual(s.job(key).events.map(e=>e.text),['Vérification'])
  assert.equal(s.job(key).ended,done.ended)
  assert.equal(s.job(key).result,done.result)
  assert.equal(emissions.length,1)
  assert.equal(s.thread(f.id).messages.length,2)
  b.read=async()=>({agent:randomUUID(),entries:[{seq:5,event:'command',message_id:key,payload:{text:'Autre agent'}}]})
  await actions.activity(s.job(key))
  assert.deepEqual(s.job(key).events.map(e=>e.text),['Vérification'])
  assert.equal(s.job(key).details.journalUnavailable,true)
})

test('une nouvelle réponse de transport inconnue reste à vérifier',async t=>{
  const store=new Store(':memory:'),p=store.project('/projet'),address=randomUUID()
  t.after(()=>store.close())
  store.editProject(p.id,{settings:{bridget:true}})
  const a=store.agent(p.id,{name:'Pilote',kind:'contact',address}),f=store.newThread(a.id)
  const bridge={directory:async()=>[{address}],call:async()=>({status:'reconciliation_pending'})}
  const actions=new Actions({store,bridge,workspace:{content:async()=>[]},emit:()=>{}})
  const j=await actions.send({key:randomUUID(),thread:f.id,text:'Vérifier',version:0,target:f.target})
  assert.equal(j.phase,'unknown')
})

test('un extrait décoché ne réapparaît ni au tour suivant ni après un retour tardif du même agent',async t=>{
  const store=new Store(':memory:'),p=store.project('/projet')
  t.after(()=>store.close())
  store.editProject(p.id,{settings:{bridget:true}})
  const a=store.agent(p.id,{name:'Pilote',kind:'auto',lifetime:'persistent'}),f=store.newThread(a.id)
  const late=randomUUID()
  store.begin({key:late,thread:f.id,kind:'mission',payload:{target:a.id,options:{}},text:'Secret avant le changement',version:0})
  store.claim(late)
  store.progress(late,'working',{task:randomUUID()})
  store.changeTarget(f.id,a.id,{access:'read'},'')
  const sends=[]
  const b={catalogue:async()=>[],call:async(_,action,args)=>{
    sends.push([action,args])
    return {task_id:randomUUID(),status:'result_available',result:'Après le changement'}
  }}
  const actions=new Actions({store,bridge:b,workspace:{head:async()=>base.head,content:async()=>[]},emit:()=>{}})
  const send=(text,version)=>actions.send({thread:f.id,target:a.id,text,version,key:randomUUID()})
  await send('Nouvelle demande',1)
  store.progress(late,'finished',{body:'Ancienne réponse tardive'})
  await send('Suite',2)
  assert.equal(sends[0][1].task,'Nouvelle demande')
  assert.match(sends[1][1].task,/Nouvelle demande/)
  assert.doesNotMatch(sends[1][1].task,/Secret|Ancienne/)
  assert.equal(store.thread(f.id).messages.length,6)
  store.changeTarget(f.id,a.id,{access:'read'},'Seulement cette phrase')
  await send('Troisième demande',3)
  assert.match(sends[2][1].task,/Seulement cette phrase/)
  assert.doesNotMatch(sends[2][1].task,/Secret|Ancienne|Nouvelle demande/)
})

test('changer de tâche liée ou retirer son partage laisse la mission précédente dans son périmètre',async t=>{
  const store=new Store(':memory:'),p=store.project('/projet')
  t.after(()=>store.close())
  store.editProject(p.id,{settings:{bridget:true,kairn:true}})
  const a=store.agent(p.id,{name:'Pilote',kind:'auto',lifetime:'persistent'}),f=store.newThread(a.id)
  const calls=[]
  const b={catalogue:async()=>[],call:async(_,action,args)=>{
    calls.push([action,args])
    return {task_id:args.task_id||randomUUID(),status:'result_available',result:'Contrôle',continuable:true,round:args.task_id?2:1}
  }}
  const actions=new Actions({store,bridge:b,workspace:{head:async()=>base.head,content:async()=>[]},emit:()=>{}})
  // Le service peut rendre deux réponses dans la même milliseconde.
  t.mock.method(Date,'now',()=>1700000000000)
  for(const [version,item] of ['A','A','B','B',''].entries()){
    store.editThread(f.id,{kairn:item?{item,project:'projet',share:true}:null})
    await actions.send({thread:f.id,target:a.id,text:'Suite',version,key:randomUUID()})
  }
  assert.deepEqual(calls.map(c=>c[0]),['bridget_auto_delegate','bridget_task_continue','bridget_auto_delegate','bridget_task_continue','bridget_auto_delegate'])
  assert.deepEqual(calls.map(c=>c[1].roadmap_ref?.item_id),['A',undefined,'B',undefined,undefined])
})

test('un refus de quota fait foi sans imposer un faux pourcentage et sans bloquer le choix automatique',()=>{
  const read=w=>catalogue(raw,{...usage,subscriptions:[{...usage.subscriptions[0],windows:[w]}]})[0]
  for(const status of ['rejected','rate_limit_reached']){
    const option=read({window:'five_hour',label:'5h',status,remaining_percent:null})
    assert.equal(option.exhausted,true)
    assert.equal(option.windows[0].percent,null)
    assert.equal(option.windows[0].blocked,true)
    assert.throws(()=>missionArgs(base,{account:'compte'},[option]),/quota/i)
    assert.equal(missionArgs(base,{},[option]).connection_id,undefined)
    assert.equal(read({window:'five_hour',status,remaining_percent:48,resets_at:now-5}).exhausted,false)
  }
  assert.equal(read({window:'unknown',status:'allowed',remaining_percent:0}).exhausted,false)
})

test('chaque plafond indépendant reste associé aux modèles concernés',()=>{
  for(const [engine,model,other,window,pool] of [
    ['claude','opus','sonnet','seven_day_sonnet','sonnet'],['claude','sonnet','opus','seven_day_opus','opus'],
    ['claude','sonnet','fable','weekly','fable'],['antigravity','gemini','claude','weekly','3p'],
    ['antigravity','claude','gemini','weekly','gemini']
  ]){
    const subscriptions=[{...usage.subscriptions[0],engine,windows:[{window,pool,label:'7j',remaining_percent:0}]}]
    const rows=catalogue({options:[{...row,engine,model},{...row,engine,model:other}]},{subscriptions})
    assert.equal(rows[0].windows.length,0,model)
    assert.equal(rows[1].windows[0].percent,0,other)
    assert.equal(rows[0].exhausted,false,model)
  }
})

function intervention(t,reply) {
  const store=new Store(':memory:'),p=store.project('/projet')
  t.after(()=>store.close())
  store.editProject(p.id,{settings:{bridget:true}})
  const a=store.agent(p.id,{kind:'auto',name:'Contrôle'}),f=store.newThread(a.id)
  const key=randomUUID(),task=randomUUID(),child=randomUUID(),calls=[]
  store.begin({key,thread:f.id,kind:'mission',payload:{target:a.id},text:'Comparer',version:0})
  store.claim(key)
  store.progress(key,'working',{task,child,details:{round:1}})
  const status={task_id:task,child_agent_id:child,status:'working',round:1}
  const bridge={call:async(_p,name,args)=>{
    if(name==='bridget_task_status')return status
    calls.push(name)
    return reply(args,{store,key,task,child,status})
  }}
  return {store,key,calls,status,actions:new Actions({store,bridge,emit:()=>{}})}
}

test('la remise d’une précision ne peut ni effacer une question ni tronquer le journal arrivé entre-temps',async t=>{
  const {actions,key,calls}=intervention(t,(args,{store,key,child,status})=>{
    assert.equal(args.to,child)
    status.pending_requests=[{request_id:'question',verdict:'human'}]
    store.progress(key,'decision',{events:[{type:'tool',seq:7,text:'Lecture'}],details:{pending:status.pending_requests}})
    return {id:args.id,status:'accepted'}
  })
  const j=await actions.intervene(key,'guide',{text:'Vérifiez aussi le seuil.'})
  assert.equal(j.phase,'decision')
  assert.equal(j.events[0].seq,7)
  assert.deepEqual(calls,['bridget_send'])
})

test('une précision refusée ou sans confirmation ne peut pas être annoncée comme transmise',async t=>{
  for(const [status,diagnostic] of [['queue_full',/refus/i],['outcome_unknown',/incertain/i],['accepted',/incertain/i]]){
    const {actions,key,calls,store}=intervention(t,args=>({id:status==='accepted'?randomUUID():args.id,status}))
    const guide=()=>actions.intervene(key,'guide',{text:'Vérifiez aussi le seuil.'})
    await assert.rejects(guide(),diagnostic)
    assert.equal(store.job(key).events.some(e=>/transmise/i.test(e.text)),false)
    assert.match(store.job(key).details.actionReceipt.text,diagnostic)
    if(status!=='queue_full'){
      await assert.rejects(guide(),/incertaine/)
      assert.equal(calls.length,1)
    }
  }
})

test('une intervention tardive ne touche jamais le tour suivant ni une mission achevée',async t=>{
  for(const change of [{round:2},{status:'result_available',result:'Terminé.'},{child_agent_id:randomUUID()}]){
    const {actions,key,calls,status}=intervention(t,()=>({status:'accepted'}))
    Object.assign(status,change)
    await assert.rejects(actions.intervene(key,'guide',{text:'Précision'}))
    assert.deepEqual(calls,[])
  }
})

test('un arrêt demandé n’est pas une preuve de fin et une décision exige le bon reçu',async t=>{
  const a=intervention(t,(_args,{task})=>({status:'cancelling',task_id:task,round:1}))
  const job=await a.actions.intervene(a.key,'cancel')
  assert.match(job.details.actionReceipt.text,/Arrêt demandé/)
  assert.equal(job.phase,'working')
  await assert.rejects(a.actions.intervene(a.key,'cancel'),/déjà demandé/)
  assert.equal(a.calls.length,1)
  const b=intervention(t,()=>({state:'answered',request_id:'autre',decision:'decline'}))
  b.status.pending_requests=[{request_id:'q',verdict:'parent'}]
  await assert.rejects(b.actions.intervene(b.key,'respond',{id:'q',decision:'decline'}),/incertain/i)
})

test('un arrêt établi non transmis reste possible, un délai après écriture reste incertain',async t=>{
  for(const neverSent of [true,false]){
    let count=0
    const a=intervention(t,(_args,{task})=>{
      if(!count++)throw Object.assign(Error('Liaison indisponible.'),{notWritten:neverSent})
      return {task_id:task,round:1,status:'cancelling'}
    })
    await assert.rejects(a.actions.intervene(a.key,'cancel'),neverSent?/avant transmission/:/incertain/)
    if(neverSent){
      await a.actions.intervene(a.key,'cancel')
      assert.equal(a.calls.length,2)
      await assert.rejects(a.actions.intervene(a.key,'cancel'),/déjà demandé/)
    }else{
      await assert.rejects(a.actions.intervene(a.key,'cancel'),/incertaine/)
      assert.equal(a.calls.length,1)
    }
  }
})

test('une décision incertaine bloque uniquement la même demande du même travail',async t=>{
  const a=intervention(t,args=>{
    if(args.request_id==='question1')throw Error('Réponse perdue.')
    return {...args,state:'answered'}
  })
  a.status.pending_requests=['question1','question2'].map(request_id=>({request_id,verdict:'parent'}))
  const refuse=id=>a.actions.intervene(a.key,'respond',{id,decision:'decline'})
  await assert.rejects(refuse('question1'),/incertain/)
  await refuse('question2')
  assert.equal(a.store.job(a.key).details.declinedDecisions,1)
  await assert.rejects(refuse('question1'),/incertain/)
  await assert.rejects(refuse('question2'),/déjà envoyée/)
  assert.equal(a.calls.length,2)
})

test('deux dossiers du même dépôt ne se prennent pas la liaison avant l’écriture',async t=>{
  const s=new Store(':memory:'),first=s.project('/a','/g'),other=s.project('/b','/g')
  t.after(()=>s.close())
  for(const p of [first,other])s.editProject(p.id,{settings:{bridget:true}})
  const bridge=new Bridge({store:s})
  let entered,release
  const started=new Promise(resolve=>{entered=resolve}),gate=new Promise(resolve=>{release=resolve})
  let switched=false
  bridge.links.set(first.identity,{project:first,waiters:new Map(),ready:Promise.resolve(),close(){switched=true},
    child:{once(){throw Error('Aucun changement de session attendu.')}},call:async()=>{entered();await gate;return {ok:true}}})
  const result=bridge.call(first,'bridget_status')
  await started
  await assert.rejects(bridge.call(other,'bridget_status'),error=>error.notWritten&&/autre dossier/.test(error.message))
  assert.equal(switched,false)
  release()
  assert.equal((await result).ok,true)
})

test('362 - un programme de liaison absent exclut la transmission avant démarrage',async t=>{
  const store=new Store(':memory:')
  const p=store.editProject(store.project(process.cwd()).id,{settings:{bridget:true}})
  const bridge=new Bridge({store,binary:process.cwd()+'/'+randomUUID()})
  t.after(async()=>{await bridge.close();store.close()})
  await assert.rejects(bridge.call(p,'bridget_status'),error=>{
    assert.equal(error.notWritten,true)
    assert.match(error.message,/démarrer la liaison/)
    assert.match(error.message,/Aucune commande transmise/)
    return true
  })
})

test('la panne de démarrage avant écriture se distingue de la perte de réponse',async t=>{
  const s=new Store(':memory:'),p=s.project('/absence')
  t.after(()=>s.close())
  const bridge=new Bridge({store:s})
  const shared=Error('Canal fermé.')
  bridge.session=()=>Promise.reject(shared)
  await assert.rejects(bridge.call(p,'bridget_status'),e=>e.notWritten===true)
  bridge.session=async()=>({call:()=>Promise.reject(shared)})
  await assert.rejects(bridge.call(p,'bridget_status'),e=>!e.notWritten)
})

test('une décision reste visible et fermée à tout accord si la boîte est incomplète ou illisible',async t=>{
  const a=intervention(t,()=>{throw Error('Aucun envoi permis.')})
  a.status.pending_requests=[{request_id:'question',verdict:'human',summary:'Revoir ce fichier'}]
  a.actions.bridge.attention=async()=>({rows:[],truncated:true})
  const partial=await a.actions.inspect(a.key)
  assert.equal(partial.phase,'decision')
  assert.match(partial.details.attentionWarning,/500/)
  a.actions.bridge.attention=async()=>{throw Error('Service indisponible.')}
  const failed=await a.actions.inspect(a.key)
  assert.equal(failed.details.pending[0].request_id,'question')
  assert.deepEqual(failed.details.human,[])
  assert.match(failed.details.attentionWarning,/indisponible/)
  a.actions.bridge.attention=async()=>({rows:[{request:'autre'},{request:'question'}],truncated:false})
  const ok=await a.actions.inspect(a.key)
  assert.deepEqual(ok.details.human,[{request:'question'}])
  assert.equal(ok.details.attentionWarning,'')
  assert.equal(a.calls.length,0)
})

test('une délégation indique le partage Kairn proposé et n’utilise jamais un lien changé',async t=>{
  const store=new Store(':memory:'),p=store.project('/projet')
  t.after(()=>store.close())
  store.editProject(p.id,{settings:{bridget:true,kairn:true}})
  const agent=store.agent(p.id,{kind:'auto',name:'Maîtrise'}),f=store.newThread(agent.id)
  const sent=[]
  const a=new Actions({store,bridge:{catalogue:async()=>[],call:async(_p,name,args)=>{
    sent.push(args)
    return {task_id:randomUUID(),status:'working'}
  }},workspace:{content:async()=>[],head:async()=>null},emit:()=>{}})
  const request=reference=>a.send({key:randomUUID(),delegate:true,thread:f.id,target:f.target,version:0,text:'Vérifiez',reference})
  store.editThread(f.id,{kairn:{share:true,project:'ville',item:'T1'}})
  await assert.rejects(request({project_id:'ville',item_id:'ancien'}),/Kairn/)
  await request(null)
  await request({project_id:'ville',item_id:'T1'})
  assert.equal(sent.length,2)
  assert.equal(sent[0].roadmap_ref,undefined)
  assert.deepEqual(sent[1].roadmap_ref,{project_id:'ville',item_id:'T1'})
  store.editThread(f.id,{kairn:null})
  await assert.rejects(request({project_id:'ville',item_id:'T1'}),/Kairn/)
  assert.equal(sent.length,2)
})

test('un lancement refusé ne retient pas une liaison sans processus et laisse le service se fermer',async t=>{
  const store=new Store(':memory:')
  t.after(()=>store.close())
  const p=store.editProject(store.project(process.cwd()).id,{settings:{bridget:true}})
  for(const binary of [undefined,'lien\0invalide']){
    const b=new Bridge({store,binary})
    await assert.rejects(b.call(p,'status'),e=>e.notWritten===true)
    assert.equal(b.links.size,0)
    assert.equal(b.opening.size,0)
    assert.doesNotThrow(()=>b.close())
  }
})

test('un délai de lecture précise la source et la suite sans exposer de diagnostic ni demander un renvoi',async t=>{
  const {mkdtempSync,writeFileSync,rmSync}=await import('node:fs')
  const {tmpdir}=await import('node:os')
  const {join}=await import('node:path')
  const root=mkdtempSync(join(tmpdir(),'bridget-indisponible-'))
  const cli=join(root,'lectures')
  const s=new Store(':memory:')
  const p=s.editProject(s.project(root).id,{settings:{bridget:true}})
  const b=new Bridge({store:s,cli,binary:cli})
  t.after(()=>{b.close();s.close();rmSync(root,{recursive:true,force:true})})
  writeFileSync(cli,'#!'+process.execPath+'\n'+
    "if(process.argv[2]==='agents')console.error('bridget_client_transport_failed stage=read io_kind=TimedOut observed_at=1');"+
    "else console.log(JSON.stringify({code:'capability_unavailable',message:'daemon_unreachable: délai de lecture JSONL dépassé'}));process.exitCode=1;\n",{mode:0o700})
  for(const [request,subject] of [[()=>b.directory(p),/répertoire/],[()=>b.catalogue(p),/modèles/],
     [()=>b.attention(p,randomUUID()),/décisions/],[()=>b.questions(p,randomUUID()),/questions/]]){
    await assert.rejects(request(),error=>{
      assert.match(error.message,subject)
      assert.match(error.message,/temps/)
      assert.match(error.message,/actualis/i)
      assert.doesNotMatch(error.message,/_|JSONL|reçu|renvoi|renvoyer/)
      return true
    })
  }
})

test('la panne du relevé ne masque pas les modèles et une actualisation retrouve le quota',async t=>{
  const s=new Store(':memory:')
  const p=s.editProject(s.project('/dossier').id,{settings:{bridget:true}})
  const b=new Bridge({store:s})
  t.after(()=>{b.close();s.close()})
  let fail=true
  b.read=async(_,args)=>{
    if(args[0]==='delegate')return raw
    if(fail)throw Error('délai de test')
    return usage
  }
  const [unread]=await b.catalogue(p)
  assert.equal(unread.model,'m')
  assert.equal(unread.usageUnavailable,true)
  assert.equal(unread.exhausted,false)
  assert.deepEqual(unread.windows,[])
  fail=false
  const [current]=await b.catalogue(p,true)
  assert.equal(current.usageUnavailable,false)
  assert.equal(current.windows[0].percent,64)
})

test('une lecture en retard ne remplace ni ne supprime le relevé actualisé',async t=>{
  const s=new Store(':memory:')
  const p=s.editProject(s.project('/dossier').id,{settings:{bridget:true}})
  const b=new Bridge({store:s})
  t.after(()=>{b.close();s.close()})
  let rejectOld,reads=0
  b.read=async(_,args)=>{
    if(args[0]==='usage')return usage
    if(++reads===1)return new Promise((_,reject)=>{rejectOld=reject})
    return raw
  }
  const slow=b.catalogue(p)
  const fresh=await b.catalogue(p,true)
  rejectOld(Error('Lecture précédente'))
  await assert.rejects(slow)
  assert.equal(await b.catalogue(p),fresh)
  assert.equal(reads,2)
})

test('répertoire étendu, homonymes dans deux projets et filtres de sécurité',()=>{
  const a={agent_id:randomUUID(),display_name:'Responsable',communication_project:{root:'/atelier',host:'poste'}}
  const b={...a,agent_id:randomUUID(),communication_project:{root:'/plans/.git',host:'portable'}}
  const list=projectAgents([a,b,{...b,agent_id:'préfixe'},{...a,agent_type:'desktop',agent_id:randomUUID()}],['/atelier'],'poste',true)
  assert.deepEqual(list.map(r=>[r.address,r.external,r.root,r.projectHost]),[[a.agent_id,false,'/atelier','poste'],[b.agent_id,true,'/plans/.git','portable']])
  assert.equal(projectAgents([a,b],['/atelier'],'poste').length,1)
  assert.deepEqual(projectAgents([b,{...b,communication_project:a.communication_project}],['/atelier'],'poste',true),[])
})

test('relire le périmètre avant émission, y compris si le contact a changé de projet',async t=>{
  const store=new Store(':memory:')
  t.after(()=>store.close())
  const p=store.project('/atelier')
  store.editProject(p.id,{settings:{bridget:true}})
  const a=store.agent(p.id,{kind:'contact',name:'Responsable',address:randomUUID()})
  const f=store.newThread(a.id)
  const target={address:a.address,external:true,root:'/plans',projectHost:'portable'}
  const calls=[]
  const bridge={directory:async()=>[target],call:async(_p,name,args)=>{
    calls.push({name,args})
    return {id:args.id,status:'stored'}
  }}
  const actions=new Actions({store,bridge,workspace:{content:async()=>[]},emit:()=>{}})
  const q={key:randomUUID(),thread:f.id,target:a.id,version:0,text:'Vérifiez le plan.'}
  await assert.rejects(actions.send(q),/autre projet/)
  const scope={...target,reason:'Utiliser le relevé pour la revue'}
  await assert.rejects(actions.send({...q,scope:{...scope,root:'/inconnu'}}),/changé/)
  await assert.rejects(actions.send({...q,scope:{...scope,reason:'\n'}}),/motif/)
  assert.equal(store.job(q.key),undefined)
  await actions.send({...q,scope})
  const sent=calls.filter(c=>c.name==='bridget_send')
  assert.equal(sent.length,1)
  assert.equal(sent[0].args.cross_project_reason,scope.reason)
  assert.equal(sent[0].args.to,a.address)
})

test('un rafraîchissement du profil laisse partir le message et un changement d’adresse le retient',async t=>{
  const store=new Store(':memory:'),address=randomUUID()
  t.after(()=>store.close())
  const p=store.editProject(store.project('/atelier').id,{settings:{bridget:true}})
  const a=store.agent(p.id,{kind:'contact',name:'Responsable',address})
  const calls=[]
  let change=()=>store.agent(p.id,{id:a.id,name:'Pilote',favorite:true})
  const bridge={directory:async()=>[{address,external:false}],session:async()=>change(),
    call:async(_p,name,args)=>{calls.push({name,args});return {id:args.id,status:'stored'}}}
  const actions=new Actions({store,bridge,workspace:{content:async()=>[]},emit:()=>{}})
  const send=async f=>{
    const text='Vérifiez le plan.'
    const {version}=store.draft(f.id,f.version,{text})
    await actions.send({key:randomUUID(),thread:f.id,target:a.id,version,text})
  }
  await send(store.newThread(a.id))
  assert.equal(calls.length,1)
  assert.equal(calls[0].args.to,address)

  const f=store.newThread(a.id)
  change=()=>store.run('UPDATE agents SET address=? WHERE id=?',randomUUID(),a.id)
  await assert.rejects(send(f),/Le destinataire a changé/)
  assert.equal(calls.length,1)
  assert.equal(store.getThread(f.id).draft.text,'Vérifiez le plan.')
})

test('écrire dans le projet d’un fil importé conserve la preuve et la file hors ligne',async t=>{
  const store=new Store(':memory:'),address=randomUUID(),group={id:randomUUID(),name:'Équipe'}
  t.after(()=>store.close())
  const p=store.editProject(store.project('/atelier').id,{settings:{bridget:true}})
  const a=store.agent(p.id,{kind:'contact',name:'Pilote',address}),f=store.newThread(a.id)
  const thread_id='mcp:launch:essai-projet'
  store.run('INSERT INTO origins(thread,source,remote,address,originRoot) VALUES (?,?,?,?,?)',f.id,'t3',thread_id,address,'/plans')
  store.syncAgentLabelFromT3(a.id,'Équipe / Conception',false,{groupProject:group})
  const calls=[]
  const bridge={directory:async()=>[{address,external:true,root:'/plans',projectHost:'poste'}],
    call:async(_p,name,args)=>{calls.push({name,args});return {id:args.id,status:'stored'}}}
  const actions=new Actions({store,bridge,workspace:{content:async()=>[]},emit:()=>{}})
  const params={key:randomUUID(),thread:f.id,target:a.id,version:0,text:'Vérifiez le plan.'}
  await actions.send(params)
  assert.deepEqual(calls[0].args.desktop_thread,{thread_id,group_id:group.id})
  assert.equal(calls[0].args.cross_project_reason,undefined)
  const businessProject=store.desktopThreadProject(f).business_project
  const offline={...params,key:randomUUID(),businessProject,recipient:actions.deliveryChoice(f.id)}
  actions.release=()=>{}
  assert.equal((await actions.queueOffline(offline)).accepted,true)
  assert.equal((await actions.queueOffline(offline)).accepted,true)
  assert.equal(store.waiting.list(f.id).length,1)
  await actions.releaseNext(f.id,false)
  assert.deepEqual(calls[1].args.desktop_thread,calls[0].args.desktop_thread)
  await actions.queueOffline({...offline,key:randomUUID()})
  store.syncAgentLabelFromT3(a.id,'Équipe déplacée',false,{groupProject:{id:randomUUID(),name:'Équipe déplacée'}})
  await actions.releaseNext(f.id,false)
  assert.equal(calls.length,2)
  assert.equal(store.waiting.list(f.id).length,1)
  assert.match(store.waiting.list(f.id)[0].note,/autre projet/)
})

test('un extrait borné se poursuit depuis la dernière entrée, y compris au dernier reçu',async t=>{
  const s=new Store(':memory:'),p=s.project('/projet'),address=randomUUID()
  t.after(()=>s.close())
  const a=s.agent(p.id,{name:'Pilote',kind:'contact',address}),f=s.newThread(a.id)
  s.editProject(p.id,{settings:{bridget:true}})
  const key=randomUUID(),reads=[]
  const b=new Bridge({store:s,emit:()=>{}})
  b.read=async(_,args)=>{
    const seq=Number(args.at(-1))
    reads.push(args.slice(2))
    if(args[2]==='--tail'&&seq===1)return {agent:address,through_seq:700,next_seq:701,entries:[]}
    return {agent:address,entries:[{seq,event:'command',message_id:key,payload:{text:'Contrôle '+seq}}],
      through_seq:703,next_seq:seq+1,complete:seq===703,notices:seq===703?[]:['excerpt_limit: suite disponible']}
  }
  const actions=new Actions({store:s,bridge:b,emit:()=>{}})
  const cursor=await b.cursor(p,address)
  s.begin({key,thread:f.id,kind:'message',payload:{target:a.id,address,cursor},text:'Comparer',version:0})
  s.claim(key)
  s.progress(key,'finished',{body:'Travail achevé.',remoteId:key})
  await actions.activity(s.job(key))
  assert.deepEqual(reads,[['--tail','1'],['--from-seq','701'],['--from-seq','702'],['--from-seq','703']])
  assert.equal(s.job(key).details.steps,3)
  assert.equal(s.job(key).details.journalPartial,false)
  assert.equal(s.job(key).details.next,704)
  b.read=async()=>({agent:address,entries:[],next_seq:704,complete:false,notices:['excerpt_limit: entrée trop grande']})
  await actions.activity(s.job(key))
  assert.equal(s.job(key).details.journalPartial,true)
  assert.equal(s.job(key).details.journalGap,false)
  assert.equal(s.job(key).details.journalPending,true)
  b.read=async()=>({agent:address,entries:[{seq:704,event:'command',message_id:key,payload:{text:'Dernière commande'}}],next_seq:705,complete:true})
  await actions.activity(s.job(key))
  assert.equal(s.job(key).details.journalPartial,false)
  assert.equal(s.job(key).details.steps,4)
  b.read=async()=>({agent:address,entries:[],next_seq:706,complete:false,notices:['journal_gap:705-705']})
  await actions.activity(s.job(key))
  assert.equal(s.job(key).details.journalGap,true)
})

test('la fin du journal peut couper le début du travail, et la fin d’une sortie reste locale à son opération',async t=>{
  const s=new Store(':memory:'),p=s.project('/projet'),address=randomUUID()
  t.after(()=>s.close())
  const a=s.agent(p.id,{name:'Pilote',kind:'contact',address}),f=s.newThread(a.id)
  s.editProject(p.id,{settings:{bridget:true}})
  const key=randomUUID(),reads=[]
  const b=new Bridge({store:s,emit:()=>{}})
  const entries=Array.from({length:132},(_,i)=>({seq:i+1,message_id:key,
    event:i%50===0?'text':'command',payload:i%50===0?{text:'Phrase '+i}:{text:'Opération '+i,output_tail:'Fin du résultat'}}))
  b.read=async(_,args)=>{
    reads.push(args.slice(2))
    const page=reads.length
    return {agent:address,entries:page===1?entries.slice(-5):page===2?entries.slice(1):entries,
      next_seq:133,complete:page!==2,notices:page===2?['journal_gap:1-1']:[]}
  }
  const actions=new Actions({store:s,bridge:b,emit:()=>{}})
  s.begin({key,thread:f.id,kind:'message',payload:{target:a.id,address},text:'Comparer',version:0})
  s.claim(key)
  s.progress(key,'accepted',{remoteId:key})
  await actions.activity(s.job(key))
  assert.deepEqual(reads,[['--tail','200'],['--from-seq','1'],['--from-seq','1']])
  const j=s.thread(f.id).jobs.find(row=>row.key===key)
  assert.equal(j.details.journalPartial,false)
  assert.equal(j.details.journalGap,false)
  assert.equal(j.events.length,132)
  assert.equal(j.events[0].text,'Phrase 0')
  assert.equal(j.events[1].output,undefined)
  assert.deepEqual(j.events.map(e=>e.seq),entries.map(e=>e.seq))
  const op=s.history.steps({id:f.id,turn:key,first:2,last:2}).rows[0]
  const step=s.history.detail({id:f.id,event:op.id})
  assert.equal(step.output,'Fin du résultat')
  assert.match(step.notice,/partie du résultat/)
})

test('un dossier accordé seul ne vaut pas autorisation du moteur et le brouillon reste disponible',async t=>{
  const s=new Store(':memory:'),p=s.project('/projet')
  t.after(()=>s.close())
  s.editProject(p.id,{settings:{bridget:true}})
  const f=s.newThread(s.agent(p.id,{kind:'auto',name:'Études'}).id)
  s.draft(f.id,0,{text:'Conserver',files:[]})
  const b=new Bridge({store:s,emit:()=>{}})
  const receipts=[]
  let scope='none',mandate
  b.session=async()=>({})
  b.catalogue=async()=>[]
  b.call=async(_p,name)=>{
    if(name==='bridget_capabilities')return {cwd_scope:scope,cwd_root:p.root,operator_grant:mandate,providers:[]}
    receipts.push(name)
    return {status:'running',task_id:randomUUID()}
  }
  const act=new Actions({store:s,bridge:b,workspace:{head:async()=>base.head,content:async()=>[]},emit:()=>{}})
  const ask=()=>act.send({text:'Conserver',thread:f.id,version:1,target:f.target,key:randomUUID()})
  await assert.rejects(ask(),/accès complet une seule fois/i)
  scope='root'
  await assert.rejects(ask(),/dossier/i)
  assert.equal(s.getThread(f.id).draft.text,'Conserver')
  assert.deepEqual(receipts,[])
  assert.equal(s.one('select count(*) n from jobs').n,0)
  scope='project'
  await assert.rejects(ask(),/mandat/i)
  mandate='discovery'
  await assert.rejects(b.authorize(p,{access:'edit'}),/lecture seule/)
  await ask()
  assert.deepEqual(receipts,['bridget_auto_delegate'])
})

test('avec l’accès complet, l’agent travaille dans le dossier du projet, sur ce poste',async t=>{
  const here=hostname().split('.')[0]
  const rows=[here,'serveur'].map(machine_id=>({...row,machine_id,connection_id:'compte-'+machine_id}))
  const all=catalogue({options:rows},{})
  assert.deepEqual(all.map(r=>r.here),[true,false])
  const args=missionArgs(base,{access:'edit',model:'m',effort:'high'},all)
  assert.equal(args.posture,'development')
  assert.deepEqual(args.workspace,{strategy:'shared'})
  assert.equal(args.machine_id,here)
  assert.deepEqual([args.pin.machine_id,args.model,args.pin.strict],[here,'m',true])
  assert.equal(args.pin.model,'m')
  assert.ok(args.pin.reason.length>=12)
  assert.equal(args.child_requests,undefined,'Bridget refuse cette option à Bridget Desktop')
  // Lecture seule : Bridget garde le choix du poste.
  assert.equal(missionArgs(base,{model:'m'},all).machine_id,undefined)
  // Modèle absent d'ici : un dossier isolé sur un autre poste.
  const away=missionArgs(base,{access:'edit',model:'m'},all.slice(1))
  assert.deepEqual([away.machine_id,away.workspace.strategy],[undefined,'worktree'])
  assert.equal(missionArgs(base,{access:'edit',model:'m',workspace:'worktree'},all).workspace.strategy,'worktree')
  const s=new Store(':memory:'),p=s.project('/projet'),b=new Bridge({store:s,emit:()=>{}}),seen=[]
  t.after(()=>s.close())
  s.editProject(p.id,{settings:{bridget:true}})
  b.onAccess=v=>seen.push(v)
  let answer={cwd_scope:'project',cwd_root:'/ailleurs',operator_grant:'full',providers:[]}
  b.call=async()=>answer
  await b.authorize(p,{access:'edit'})
  answer={...answer,operator_grant:'none'}
  await assert.rejects(b.authorize(p,{access:'edit'}))
  answer={cwd_scope:'same_project',providers:[]}
  await assert.rejects(b.authorize(p,{access:'edit'}))
  assert.deepEqual(seen,[true,false],'une lecture incomplète ne retire pas l’accord connu')
})

test('un droit qui arrive juste après l’ouverture du projet ne fait pas échouer le premier envoi',async t=>{
  const s=new Store(':memory:'),p=s.project('/projet')
  t.after(()=>s.close())
  s.editProject(p.id,{settings:{bridget:true}})
  const f=s.newThread(s.agent(p.id,{kind:'auto',name:'Études'}).id),b=new Bridge({store:s,emit:()=>{}}),seen=[],sent=[]
  s.draft(f.id,0,{text:'Bonjour',files:[]})
  b.onAccess=full=>{
    seen.push(full)
    s.setPref('launch',full?{time:1}:null)
    s.setPref('prefs',{...s.pref('prefs'),runtime:{access:full?'edit':'read'}})
  }
  b.links.set(p.identity,{opened:Date.now(),project:p,close(){}})
  b.session=async()=>({})
  b.catalogue=async()=>catalogue({options:[{...row,machine_id:hostname().split('.')[0]}]},{})
  let reads=0
  b.call=async(_p,name,args)=>{
    if(name==='bridget_capabilities')return ++reads<3?{cwd_scope:'none',operator_grant:'none',providers:[]}:{cwd_scope:'project',cwd_root:p.root,operator_grant:'full',providers:[]}
    sent.push(args)
    return {status:'running',task_id:randomUUID()}
  }
  const act=new Actions({store:s,bridge:b,workspace:{head:async()=>base.head,content:async()=>[]},emit:()=>{}})
  await act.send({text:'Bonjour',thread:f.id,version:1,target:f.target,key:randomUUID()})
  assert.equal(seen.includes(false),false,'le droit n’est jamais donné pour absent')
  assert.equal(sent.length,1)
  assert.equal(sent[0].posture,'development')
})

test('un refus certain de Bridget est annoncé comme un refus',async t=>{
  const s=new Store(':memory:'),p=s.project('/projet')
  t.after(()=>s.close())
  s.editProject(p.id,{settings:{bridget:true}})
  const f=s.newThread(s.agent(p.id,{kind:'auto',name:'Études'}).id),b=new Bridge({store:s,emit:()=>{}}),key=randomUUID()
  s.draft(f.id,0,{text:'Bonjour',files:[]})
  b.session=async()=>({})
  b.catalogue=async()=>[]
  b.authorize=async()=>{}
  b.call=async()=>{throw Object.assign(Error('non'),{code:'native_delegation_refused',refusal:'child_requests_reviewer_unsupported'})}
  const act=new Actions({store:s,bridge:b,workspace:{head:async()=>base.head,content:async()=>[]},emit:()=>{}})
  await act.send({text:'Bonjour',thread:f.id,version:1,target:f.target,key})
  assert.equal(s.job(key).phase,'refused')
  // Une demande laissée en « issue inconnue » par une version précédente se dénoue à la vérification.
  s.run("UPDATE jobs SET phase='unknown' WHERE key=?",key)
  b.call=async()=>null
  assert.equal((await act.inspect(key)).phase,'refused')
})

test('un compte pressenti requiert la recommandation du bon groupe avec connexion, machine et relevé valides',()=>{
  const rank={is_recommended:true,eligible:true,enabled:true,logged_in:true,account_key:'confidentiel',connection_ids:['compte'],machines:['serveur']}
  const decision={engine:'codex',mode:'auto',pool:'default',recommended_account_key:rank.account_key,ranking:[rank]}
  const arb=patch=>({...usage,arbitrage:[{...decision,...patch}]})
  const read=(source,chosen={engine:'codex',model:'m'})=>suggestion(catalogue(raw,source),chosen)
  assert.equal(read(usage).type,'automatic')
  assert.equal(read(arb({})).type,'recommended')
  assert.equal(read(arb({mode:'manual'})).type,'automatic')
  assert.equal(read(arb({pool:'autre'})).type,'automatic')
  assert.equal(read(arb({ranking:[{...rank,machines:['ailleurs']}]})).type,'automatic')
  assert.equal(read(arb({ranking:[{...rank,eligible:false}]})).type,'automatic')
  assert.equal(read(arb({ranking:[rank,rank]})).type,'automatic')
  assert.equal(read(arb({}),{account:'absent'}).type,'blocked')
  assert.equal(read(arb({}),{account:'compte'}).type,'manual')
  const expired={...arb({}),subscriptions:[{...usage.subscriptions[0],observed_at:1}]}
  assert.equal(read(expired).type,'automatic')
  const exhausted={...arb({}),subscriptions:[{...usage.subscriptions[0],windows:[{label:'5h',remaining_percent:0}]}]}
  assert.equal(read(exhausted).type,'exhausted')
  assert.equal(read(exhausted,{account:'compte'}).type,'blocked')
  assert.doesNotMatch(JSON.stringify(catalogue(raw,arb({}))),/confidentiel|example\.invalid/)
})

test('plusieurs abonnements ou plusieurs groupes compatibles ne désignent jamais le premier de la liste',()=>{
  const rows=catalogue(raw,usage)
  const one={...rows[0],recommended:true}
  const two={...one,label:'Autre',account:'secours',quotaGroup:2}
  assert.equal(suggestion([one,two],{engine:'codex'}).type,'automatic')
  assert.equal(suggestion([two,one],{account:one.account}).row.account,one.account)
  assert.equal(suggestion([one,{...two,recommended:false}],{engine:'codex'}).row.account,one.account)
  assert.equal(suggestion([one],{model:'autre'}).type,'incompatible')
  assert.equal(suggestion([{...one,fresh:false}],{}).type,'automatic')
  assert.equal(suggestion([{...one,exhausted:true},{...two,recommended:false}],{}).type,'automatic')
  assert.equal(suggestion([{...one,stale:true}],{account:'compte'}).row.stale,true)
})

test('un relevé ouvert avant un renouvellement ne promet plus le compte après cette échéance',()=>{
  const rank={is_recommended:true,eligible:true,enabled:true,logged_in:true,account_key:'a',connection_ids:['compte'],machines:['serveur']}
  const source={...usage,subscriptions:[{...usage.subscriptions[0],windows:[{label:'5h',remaining_percent:30,resets_at:now+60}]}],
    arbitrage:[{engine:'codex',mode:'auto',pool:'default',recommended_account_key:'a',ranking:[rank]}]}
  const rows=catalogue(raw,source)
  assert.equal(rows[0].validUntil,now+60)
  assert.equal(suggestion(rows,{},now+1).type,'recommended')
  assert.equal(suggestion(rows,{},now+60).type,'automatic')
  const expired=suggestion(rows,{account:'compte'},now+61)
  assert.equal(expired.type,'manual')
  assert.equal(expired.row.stale,true)
  assert.equal(rows[0].stale,false)
})

test('un poste chargé : la vérification des droits est relue seule, puis expliquée',async t=>{
  const s=new Store(':memory:')
  t.after(()=>s.close())
  const p=s.project('/projet')
  s.editProject(p.id,{settings:{bridget:true}})
  const bridge=new Bridge({store:s,emit:()=>{}})
  bridge.pause=1
  let calls=0,failures=2,refusal='origin_proof_unavailable',code='native_delegation_refused'
  bridge.call=async()=>{calls++;if(calls<=failures)throw Object.assign(Error('refus'),{refusal,code});return {cwd_scope:'project',cwd_root:p.root,operator_grant:'full',features:{}}}
  assert.equal((await bridge.authorize(p,{})).full,true)
  assert.equal(calls,3)
  calls=0;failures=99
  await assert.rejects(bridge.authorize(p,{}),/très chargé.*texte est conservé/)
  assert.equal(calls,4,'essais bornés')
  calls=0;failures=1;code='daemon_unreachable';refusal=undefined
  assert.equal((await bridge.authorize(p,{})).full,true)
  assert.equal(calls,2,'réponse trop tardive : relue aussi')
  calls=0;failures=99;code='native_delegation_refused';refusal='delegation_grant_required'
  await assert.rejects(bridge.authorize(p,{}))
  assert.equal(calls,1,'un vrai refus de droits n’est jamais retenté')
  // Après un envoi, l'issue est inconnue : ne jamais inviter à renvoyer.
  for(const problem of [['permission_attestation_unavailable: x'],['origin_proof_unavailable: x'],['délai','daemon_unreachable']])
    assert.doesNotMatch(bridgeProblem(...problem),/réessayez/i)
})

test('recherche du nom en terminal sans dossier confirmé ni ouverture de droits',async t=>{
  const store=new Store(':memory:'),b=new Bridge({store}),id=randomUUID()
  t.after(()=>{b.close();store.close()})
  const p=store.editProject(store.project('/atelier').id,{settings:{bridget:true}})
  const a={agent_id:id,mode:'cli',agent_type:'codex',state:'busy',host:'poste',
    display_name:'D3D | Batiments',communication_project:null,domain:'atelier'}
  b.read=async()=>[a,{...a,agent_id:randomUUID(),state:'stopped'}]
  assert.deepEqual(await b.terminalNames(p,'D3D | Bâtiments'),[
    {address:id,name:a.display_name,host:'poste',busy:true,confirmed:false,engine:'codex',model:'',effort:''}
  ])
  assert.deepEqual(await b.directory(p,true),[])
  const profile=store.agent(p.id,{kind:'contact',name:'Nom personnel',address:id})
  const [found]=await b.terminalNames(p,'batiments')
  assert.equal(found.address,profile.address)
  assert.equal(store.must('agents',profile.id).name,'Nom personnel')
  assert.deepEqual(await b.terminalNames(p,'autre'),[])
  b.localTerminal=async()=>assert.fail('Un voyant ne doit pas rechercher le dossier du processus')
  a.model='modele-actif'
  const [live]=await b.terminalNames(p,null,0,false)
  assert.equal(live.address,profile.address)
  assert.equal(live.busy,true)
  assert.equal(live.model,a.model)
  a.state='connected'
  assert.equal((await b.terminalNames(p,null,0,false))[0].busy,false)
  b.read=async()=>[a,a]
  await b.directory(p)
  assert.deepEqual(await b.terminalNames(p,'batiments'),[])
})

test('une carte du terminal requiert un choix de classement et une identité encore présente',async t=>{
  const [desk]=await stations(t,['atelier'])
  await desk.open()
  const {store}=desk
  const p=store.editProject(store.project(desk.dir).id,{settings:{bridget:true}})
  const {bridge,commands}=desk.station.service
  const a={agent_id:randomUUID(),mode:'cli',agent_type:'codex',state:'busy',
    display_name:'Bâtiments',host:'poste',communication_project:null}
  bridge.read=async()=>[a]
  const [row]=await commands.directory({id:p.id,terminalQuery:'batiments'})
  const data={kind:'contact',name:row.name,terminalHost:row.host,address:row.address}
  const attach=()=>commands.agent({project:p.id,data})
  bridge.read=async()=>[{...a,agent_id:randomUUID()}]
  await assert.rejects(attach,/session du terminal a changé/)
  assert.equal(store.tree().agents.length,0)
  bridge.read=async()=>[a]
  const saved=await attach()
  assert.equal((await attach()).id,saved.id)
  assert.equal(store.tree().agents.length,1)
  assert.equal(store.tree().agents[0].latest,null)
  assert.deepEqual(await commands.directory({id:p.id,all:true}),[])
})

test('ouvrir un sous-agent retrouve son fil direct sans réveil, doublon ni passation',async t=>{
  const [desk]=await stations(t,['atelier'])
  await desk.open()
  const {store}=desk,{bridge,commands}=desk.station.service
  const p=store.project(desk.dir)
  const add=()=>store.agent(p.id,{kind:'contact',name:'Dessin',address:randomUUID()})
  const a=add(),other=add()
  let wakes=0
  bridge.setAgentDormant=async()=>{wakes++}
  const open=(options={})=>commands.newThread({agent:a.id,childAddress:a.address,...options})
  await assert.rejects(open({childAddress:other.address}),/sous-agent a changé/)
  const [first,again]=await Promise.all([open(),open()])
  assert.equal(first.id,again.id)
  assert.equal(first.target,a.id)
  const message=store.message(first.id,'assistant','Les fenêtres sont alignées.')
  const handed=store.newThread(a.id)
  store.run('UPDATE threads SET target=? WHERE id=?',other.id,handed.id)
  assert.equal((await open()).id,first.id)
  assert.equal(store.must('messages',message).thread,first.id)
  store.editThread(first.id,{archived:true})
  const next=await open()
  assert.notEqual(next.id,first.id)
  assert.equal(store.getThread(first.id).archived,true)
  assert.equal(store.one('SELECT count(*) n FROM threads').n,3)
  assert.equal(wakes,0)
})

test('la remise en attente reste admise sans lire le journal avant le début du travail',async()=>{
  const parent=randomUUID(),mission=randomUUID(),owner=randomUUID(),child=randomUUID()
  const task={owner,task_id:mission,child}
  const b=new Bridge({store:{all:q=>q.includes('FROM agents')?[{id:parent,address:owner}]:[]}})
  b.assert=()=>{}
  b.directory=async()=>[{address:owner},{address:child}]
  let reads=0
  b.read=async(p,args)=>{
    if(args[0]==='task')return {items:[task]}
    reads++
    return {agent:child,entries:[{seq:1,event:'turn_start',message_id:'initial',payload:{body:'Calcul',from:owner}}],complete:true}
  }
  for(const state of ['mission_pending','queued','admitted','starting']){
    task.state=state
    const [link]=await b.subagents({})
    assert.equal(link.phase,'accepted',state)
    assert.equal(taskProgress({task_id:mission,status:state,work_state:'working'}).phase,'accepted',state)
    const view=await b.subagents({},{parent,mission})
    assert.equal(view.phase,'accepted')
    assert.deepEqual(view.events,[])
    assert.equal(reads,0)
    await assert.rejects(b.subagents({},{parent:randomUUID(),mission}),/rattacher/)
    await assert.rejects(b.subagents({},{parent,mission,from:-1}),/Position/)
  }
  task.state='working'
  const started=await b.subagents({},{parent,mission})
  assert.equal(started.phase,'working')
  assert.equal(started.question,'Calcul')
  assert.equal(reads,1)
})

test('le journal du sous-agent reste lié au projet, au pilote et au premier envoi de sa mission',async()=>{
  const parent=randomUUID(),mission=randomUUID(),owner=randomUUID(),child=randomUUID()
  const task={owner,task_id:mission,child,state:'working'}
  const entries=[
    {seq:1,event:'turn_start',message_id:'initial',payload:{body:'Carte\n\nMission Bridget :\nTravail\n\nExécute la mission ci-dessus',from:owner}},
    {seq:2,event:'update',message_id:'initial',payload:{kind:'text',text:'Lecture'}},
    {seq:3,event:'update',message_id:'autre',payload:{kind:'text',text:'Hors mission'}}
  ]
  const tasks=[task],calls=[]
  const b=new Bridge({store:{all:q=>q.includes('FROM agents')?[{id:parent,address:owner}]:[]}})
  b.assert=()=>{}
  b.directory=async()=>[{address:owner},{address:child}]
  b.read=async(p,args)=>{
    if(args[0]==='task')return {items:tasks}
    calls.push(args)
    return args[2]==='--tail'?{agent:child,entries:[{...entries[1],seq:10}],complete:true}:
      {agent:child,entries,next_seq:4,notices:['excerpt_limit: suite']}
  }
  const r=await b.subagents({},{parent,mission,address:owner})
  assert.equal(r.question,'Travail')
  assert.deepEqual(r.events.map(e=>e.text),['Lecture'])
  assert.deepEqual(r.recent.events.map(e=>e.text),['Lecture'])
  assert.equal(r.next,4)
  assert.ok(calls.every(a=>a[1]===child))
  await assert.rejects(b.subagents({},{parent:randomUUID(),mission}),/rattacher/)
  tasks.push({...task,task_id:randomUUID()})
  await assert.rejects(b.subagents({},{parent,mission}),/rattacher/)
  assert.equal(calls.length,2)
  tasks.pop()
  entries[0].payload.from=randomUUID()
  await assert.rejects(b.subagents({},{parent,mission}),/pilote/)
})

test('une mission terminée reste identifiable après la fermeture du journal en direct',async()=>{
  const parent=randomUUID(),mission=randomUUID(),owner=randomUUID(),child=randomUUID()
  const b=new Bridge({store:{all:q=>q.includes('FROM agents')?[{id:parent,address:owner}]:[]}})
  b.assert=()=>{}
  b.directory=async()=>[{address:owner}]
  let reason='AgentStopped'
  b.read=async(p,args)=>{
    if(args[1]==='journal')throw Error('Ancien client',{cause:Error('invalid_arguments')})
    if(args[0]==='task')return {items:[{owner,task_id:mission,child,state:'result_available',age_secs:20}]}
    throw Error('Lecture impossible',{cause:Error('bridget journal : journal_unavailable: journal indisponible ('+reason+')')})
  }
  assert.deepEqual(await b.subagents({},{parent,mission}),{phase:'finished',closed:true,events:[]})
  reason='AccessDenied'
  await assert.rejects(b.subagents({},{parent,mission}),/Lecture impossible/)
})

test('mission close : question, résultat, heures et outils de la seule demande autorisée',async()=>{
  const parent=randomUUID(),mission=randomUUID(),owner=randomUUID(),child=randomUUID()
  const b=new Bridge({store:{all:q=>q.includes('FROM agents')?[{id:parent,address:owner}]:[]}})
  b.assert=()=>{}
  b.directory=async()=>[{address:owner}]
  const task={owner,task_id:mission,child,state:'result_available',age_secs:20}
  const journal={task_id:mission,agent:child,entries:[
    {seq:2,event:'update',ts:'2026-12-27T18:41:00Z',message_id:'initial',payload:{kind:'command',command:'date',output:'dimanche'}},
    {seq:3,event:'update',message_id:'autre',payload:{kind:'text',text:'Hors mission'}}
  ],next_seq:4,notices:['excerpt_limit: suite']}
  const archive={owner,agent:child,task_id:mission,message_id:'initial',started:1798407000,ended:1798407100,
    question:'Question du pilote',answer:'Compte rendu',journal}
  b.read=async(p,args)=>{
    if(args[1]==='list')return {items:[task]}
    assert.deepEqual(args,['task','journal',mission,owner,child,'1','--json'])
    return archive
  }
  const read=()=>b.subagents({},{parent,mission})
  const r=await read()
  assert.equal(r.questionTime,1798407000000)
  assert.equal(r.answerTime,1798407100000)
  assert.equal(r.answer,'Compte rendu')
  assert.equal(r.question,'Question du pilote')
  assert.equal(r.events.length,1)
  assert.equal(r.events[0].output,'dimanche')
  assert.equal(r.events[0].time,Date.parse('2026-12-27T18:41:00Z'))
  assert.ok(r.more&&r.archived)
  archive.references=['première','initial']
  journal.entries.unshift({seq:1,event:'turn_start',message_id:'initial',payload:{body:'Suite'}})
  const continued=await read()
  assert.equal(continued.events[0].type,'question')
  assert.equal(continued.events[0].text,'Suite')
  archive.journal=null
  const gap=await read()
  assert.ok(gap.partial&&!gap.more&&gap.answer==='Compte rendu')
  archive.owner=randomUUID()
  await assert.rejects(read(),/mission sélectionnée/)
})

test('un abonnement résilié à échéance ne fixe plus la mission sur le poste du fil',()=>{
  const here=hostname().split('.')[0], model='gemini-4-neon-high',engine='antigravity'
  const ids=['local1','local2','local3']
  const options=[...ids,'distant'].map(connection_id=>({engine,model,connection_id,machine_id:ids.includes(connection_id)?here:'serveur'}))
  const sub={...usage.subscriptions[0],engine,connection_ids:ids,machines:[here]}
  const project=(at,cancelled=true)=>catalogue({options},{...usage,subscriptions:[sub],arbitrage:[
    {engine,ranking:[{account_key:sub.account_email,renewal_at:at,subscription_cancelled:cancelled}]}]})
  const choice={engine,model,access:'edit'}, rows=project(now-600)
  assert.ok(rows.filter(r=>r.here).every(r=>r.disabled&&!r.recommended))
  assert.equal(rows.at(-1).disabled,false)
  const args=missionArgs(base,choice,rows)
  assert.equal(args.machine_id,undefined)
  assert.equal(args.model,model)
  assert.equal(args.engine,engine)
  assert.equal(args.workspace.strategy,'worktree')
  assert.equal(args.quota_fallback_authorized,false)
  for(const pin of [{machine:here},{account:'local1'},{workspace:'shared'}]){
    assert.throws(()=>missionArgs(base,{...choice,...pin},rows),/abonnement.*[ée]ch[ée]ance/i)
  }
  assert.throws(()=>missionArgs({...base,head:null},choice,rows),/abonnement/i)
  assert.throws(()=>missionArgs(base,choice,rows.slice(0,3)),/abonnement/i)
  for(const live of [project(now+1200),project(now-600,false)]){
    assert.equal(missionArgs(base,choice,live).machine_id,here)
  }
})

test('une connexion confirmée après la date de fin conserve le dossier du fil',()=>{
  const here=hostname().split('.')[0], engine='antigravity',model='gemini-4-neon-high'
  const option={...row,engine,model,machine_id:here}
  const win={window:'gemini-5h',remaining_percent:64,resets_at:now+3600}
  const sub={...usage.subscriptions[0],engine,machines:[here],logged_in:true,windows:[win]}
  const ranking=[{account_key:sub.account_email,renewal_at:now-120,subscription_cancelled:true}]
  const check=(patch={},source={})=>catalogue({options:[option],connection_catalogues:[{...option,...source}]},
    {...usage,subscriptions:[{...sub,...patch}],arbitrage:[{engine,ranking}]})[0]
  const local=check()
  assert.equal(local.disabled,false)
  assert.equal(local.ended,false)
  assert.equal(local.renewal.cancelled,true)
  const args=missionArgs(base,{engine,model,access:'edit'},[local])
  assert.equal(args.machine_id,here)
  assert.equal(args.workspace.strategy,'shared')
  assert.equal(args.quota_fallback_authorized,false)
  for(const patch of [{logged_in:false},{logged_in:undefined},{observed_at:now-121},{source_state:'cached'},
    {windows:[]},...[{window:'3p-5h'},{observed_at:now-121},{resets_at:now-1},{remaining_percent:0},
      {status:'rejected'}].map(change=>({windows:[{...win,...change}]}))]){
    assert.equal(check(patch).disabled,true,JSON.stringify(patch))
  }
  for(const source of [{auth:'reported_absent'},{status:'disabled'},{status:'sign_in_required'}]){
    assert.equal(check({},source).disabled,true)
  }
})

test('le refus distingue les motifs attestés sans publier de diagnostic privé',()=>{
  const problem=detail=>bridgeProblem('routing_candidate_unavailable '+JSON.stringify({...detail,message:'privé@example.invalid'}))
  assert.match(problem({stage:'catalogue_selection',blocking_axis:'model'}),/modèle/)
  assert.match(problem({reasons:[{kind:'candidate',code:'workspace_busy'}]}),/dossier.*occupé/)
  for(const msg of [problem({cause:'unobserved'}),bridgeProblem('routing_candidate_unavailable {'),problem({reasons:[{kind:'worker',code:'workspace_busy'}]})]){
    assert.doesNotMatch(msg,/compatible|occupé|privé|@|\{/)
    assert.match(msg,/cause précise/)
  }
})

test('un retour anticipé attend la preuve de son auteur, même au-delà de la page des cent derniers reçus',t=>{
  const s=new Store(':memory:'),p=s.project('/projet'),a=s.agent(p.id,{name:'Profil'}),f=s.newThread(a.id)
  t.after(()=>s.close())
  const b=new Bridge({store:s,emit:()=>{}})
  const key=randomUUID(),child=randomUUID(),task=randomUUID()
  s.begin({key,thread:f.id,kind:'mission',payload:{target:a.id},text:'Comparer',version:0})
  s.claim(key)
  const reply={id:randomUUID(),in_reply_to:key,from:child,body:'Relecture'}
  b.incoming(p,reply)
  b.incoming(p,{...reply,id:randomUUID(),from:randomUUID(),body:'Étranger'})
  assert.equal(s.thread(f.id).messages.length,1)
  for(let n=0;n<110;n++)b.incoming(p,{id:randomUUID(),from:child,body:'Autre'})
  s.progress(key,'working',{task,child})
  assert.deepEqual(s.thread(f.id).messages.map(m=>m.body),['Comparer','Relecture'])
  assert.equal(s.job(key).phase,'working')
  b.incoming(p,reply)
  assert.equal(s.thread(f.id).messages.length,2)
  assert.throws(()=>b.incoming(p,{...reply,body:'Autre texte'}),/différent/)
})

test('un retour sans expéditeur ne confirme jamais un envoi à un contact',t=>{
  const s=new Store(':memory:'),p=s.project('/projet'),address=randomUUID()
  t.after(()=>s.close())
  const a=s.agent(p.id,{name:'Contact',kind:'contact',address}),f=s.newThread(a.id)
  const b=new Bridge({store:s,emit:()=>{}}),key=randomUUID()
  s.begin({key,thread:f.id,kind:'message',payload:{target:a.id,address},text:'État ?',version:0})
  s.claim(key)
  b.incoming(p,{id:randomUUID(),in_reply_to:key,body:'Terminé'})
  assert.equal(s.job(key).phase,'emitted')
  assert.equal(s.inbox(p.id).length,1)
  b.incoming(p,{id:randomUUID(),in_reply_to:key,body:'Vérifié',from:address})
  assert.equal(s.job(key).phase,'finished')
  assert.deepEqual(s.thread(f.id).messages.map(m=>m.body),['État ?','Vérifié'])
})

test('362 - un poste local sans quota ne retient pas le travail et ne permet pas un choix forcé',()=>{
  const here=hostname().split('.')[0],choice={access:'edit',model:'dessin'}
  const models=[{machine:here,model:'dessin',exhausted:true},{machine:'distant',model:'dessin'}]
  const args=missionArgs(base,choice,models)
  assert.equal(args.machine_id,undefined)
  assert.equal(args.workspace.strategy,'worktree')
  for(const pin of [{machine:here,reason:'Choix de la machine locale.'},{workspace:'shared'}]){
    assert.throws(()=>missionArgs(base,{...choice,...pin},models),/quota/i)
  }
  assert.throws(()=>missionArgs({...base,head:null},choice,models),/quota/i)
  assert.equal(missionArgs(base,choice,[...models,{machine:here,model:'dessin'}]).machine_id,here)
})
test('362 - le poste imposé par le dossier doit satisfaire tous les choix sur une même connexion',()=>{
  const here=hostname().split('.')[0],choice={access:'edit',workspace:'shared',model:'dessin',effort:'haut',service:'rapide'}
  const machines=[{machine:here,model:'dessin',efforts:['haut'],services:[]},
    {machine:here,model:'dessin',efforts:[],services:['rapide']},
    {machine:'distant',model:'dessin',efforts:['haut'],services:['rapide']}]
  assert.throws(()=>missionArgs(base,choice,machines),/disponible/i)
  assert.throws(()=>missionArgs(base,choice,[{machine:here,model:'dessin'}]),/disponible/i)
})

test('le modèle du fil reste choisi avec ou sans dossier local',()=>{
  const machine_id=hostname().split('.')[0]
  const models=catalogue({options:[{...row,machine_id,tier:'S'}]})
  for(const extra of [{},{workspace:'worktree'},{machine:machine_id,reason:'Choix de la machine locale.'}]){
    const args=missionArgs(base,{access:'edit',model:'m',...extra},models)
    assert.equal(args.pin.model,'m')
    assert.equal(args.pin.strict,true)
  }
  const ordinary=catalogue({options:[{...row,machine_id,tier:'A'}]})
  const args=missionArgs(base,{access:'edit',model:'m'},ordinary)
  assert.equal(args.model,'m')
  assert.equal(args.pin.machine_id,machine_id)
  assert.equal(args.pin.model,'m')
})

test('362 - coût, une connexion désactivée ne doit pas recevoir un départ explicite',()=>{
  const models=catalogue({options:[{...row,enabled:false}]})
  assert.throws(()=>missionArgs(base,{model:row.model},models),/disponible/i)
})

test('les conversations et les tâches automatiques travaillent sans échéance implicite',()=>{
  const model='gpt-6.3-astra'
  const all=[{engine:'codex',model,tier:'S',machine:'serveur',efforts:['high']}]
  const opts={engine:'codex',model,effort:'high',reason:'Modèle demandé pour ce profil.'}
  for(const lifetime of ['persistent','temporary']){
    const args=missionArgs({...base,lifetime},opts,all)
    assert.equal(args.reply_timeout,0)
    assert.equal(args.pin.model,model)
    assert.equal(args.pin.strict,true)
    assert.equal(args.quota_fallback_authorized,false)
    assert.equal(args.keep_alive_secs,lifetime==='persistent'?1800:undefined)
  }
  assert.equal(missionArgs(base,{...opts,reason:'Choix'},all).pin.model,model)
  assert.equal(missionArgs({...base,interactive:false},{},all).reply_timeout,0)
  assert.throws(()=>missionArgs({...base,interactive:false},opts,all),/quota/i)
  assert.equal(missionArgs(base,{},all).pin,undefined)
})

test('service363 Standard ne force aucun service et Fast ne disparaît pas en silence',()=>{
  const models=catalogue(raw,usage)
  for(const service of ['fast','priority']){
    const opts={model:'m',effort:'high',account:'compte',service}
    const available=models.map(m=>({...m,services:[service]}))
    assert.equal(missionArgs(base,opts,available).service_tier,service)
    assert.equal(missionArgs(base,{...opts,service:''},available).service_tier,undefined)
    assert.throws(()=>missionArgs(base,opts,models.map(m=>({...m,services:[]}))),/Fast.*Standard/)
  }
})

test('service363 la validité du catalogue est indépendante de la mesure de quota',async()=>{
  const {fastTier}=await import('../renderer/subscriptions.mjs')
  const choice={engine:'codex',model:'m',account:'compte',effort:'high'}
  const rows=catalogue(raw,null)
  assert.equal(rows[0].stale,true)
  assert.equal(fastTier(rows,choice),'priority')
  assert.equal(missionArgs(base,{...choice,service:'priority'},rows).service_tier,'priority')
  const expired=catalogue({...raw,connection_catalogues:[{...raw.connection_catalogues[0],age_secs:181}]},usage)
  assert.equal(fastTier(expired,choice),'')
  assert.throws(()=>missionArgs(base,{...choice,service:'priority'},expired),/Fast est indisponible/)
  assert.equal(missionArgs(base,{...choice,service:''},expired).service_tier,undefined)
})

test('la durée choisie avertit pendant le travail sans annoncer une interruption ni conserver une alerte périmée',()=>{
  const status={status:'working',task_id:'mission',work_duration_rule:{
    revision:1,source:'project',choice:{mode:'warn',value:36000},warning:'message interne'}}
  const active=taskProgress(status)
  assert.equal(active.phase,'working')
  assert.equal(active.details.durationWarning,36000)
  for(const sample of [
    {...status,status:'result_available',result:'terminé'},
    {...status,status:'failed'},
    {...status,status:'suspended'},
    {...status,work_state:'waiting_for_children'},
    {...status,work_duration_rule:{choice:{mode:'warn',value:10}}},
    {...status,work_duration_rule:{choice:{mode:'limit',value:10},warning:'aucune'}},
    {...status,work_duration_rule:{choice:{mode:'warn',value:-1},warning:'invalide'}},
    {...status,work_duration_rule:null}
  ])assert.equal(taskProgress(sample).details.durationWarning,null)
})

test('363 - une ancienne liaison rouverte après le contrôle ne reçoit pas le message long',async t=>{
  const s=new Store(':memory:'),p=s.project('/permutation')
  t.after(()=>s.close())
  const bridge=new Bridge({store:s})
  let writes=0
  bridge.session=async()=>({call:async()=>{writes++;return {}}})
  const args={body:'é'.repeat(32769),reply:true,reply_timeout:0}
  await assert.rejects(bridge.call(p,'bridget_send',args),e=>e.notWritten===true&&/64 Kio/.test(e.message))
  assert.equal(writes,0)
  await bridge.call(p,'bridget_send',{...args,body:'court'})
  assert.equal(writes,1)
})

test('le journal conserve une consigne longue et les mentions de fin citées dans le texte',()=>{
  const question=body=>publicEvents([{event:'turn_start',message_id:'suite',payload:{body}}],'initial',['initial','suite'])[0]?.text
  const prefix='Carte\n\nMission Bridget :\n',end='\n\nExécute la mission ci-dessus'
  const original='𐐷'.repeat(149999)+'Z'
  const plain='Préambule'+end+' avec les données suivantes.'
  const quoted=plain+'\n\nMission Bridget :\nCeci est une citation.'
  assert.ok(question(prefix+original+end)===original,'la dernière lettre manque ou un caractère a été coupé')
  assert.equal(question(plain),plain)
  assert.equal(question(prefix+quoted+end+' dans ce tour, dans les limites de ton mandat.'),quoted)
})

test('363 - une précision garde tous ses caractères jusqu’à la limite réelle de transmission',async t=>{
  const text='🌍'.repeat(16384)
  const {actions,key,calls,store}=intervention(t,(args,{child})=>{
    assert.equal(args.to,child)
    assert.equal(args.intent,'steer')
    assert.equal(args.body,text)
    return {id:args.id,status:'accepted'}
  })
  for(const [bad,why] of [[text+'a',/64 Kio.*1 octet\./],['fin\ud800',/caractère incomplet/],[42,/Précisez/]]){
    await assert.rejects(actions.intervene(key,'guide',{text:bad}),why)
    assert.equal(store.pref('action:'+key+':guide',null),null)
    assert.deepEqual(calls,[])
  }
  await actions.intervene(key,'guide',{text})
  assert.deepEqual(calls,['bridget_send'])
})

test('363 - la mission vérifie les octets et les caractères entiers avant transmission',()=>{
  const models=catalogue(raw,usage)
  const task=text=>missionArgs({...base,text},{},models).task
  const exact='é'.repeat(32768)
  assert.equal(task(exact),exact)
  assert.throws(()=>task('fin\ud800'),/caractère incomplet/)
  assert.throws(()=>task(exact+'a'),/64 Kio.*1 octet\./)
})

test('rattachement du terminal : projet inactif proposé et même fiche vide déplacée une fois',async t=>{
  const [desk]=await stations(t,['atelier'])
  await desk.open()
  const {store}=desk,{bridge,commands}=desk.station.service
  const p=store.editProject(store.project(desk.dir).id,{settings:{bridget:true}})
  const other=store.project(desk.dir+'/nouveau')
  const a={agent_id:randomUUID(),connection_id:randomUUID(),mode:'cli',agent_type:'codex',state:'busy',
    display_name:'Bâtiments',host:hostname().split('.')[0],communication_project:null}
  const prior=store.agent(p.id,{kind:'contact',name:a.display_name,address:a.agent_id})
  const f=store.newThread(prior.id)
  bridge.read=async()=>[a]
  bridge.localTerminal=async()=>({root:other.root,instance:randomUUID()})
  const [row]=await commands.directory({id:p.id,terminalList:true})
  assert.equal(row.project,other.id)
  const data={kind:'contact',name:row.name,terminalHost:row.host,address:row.address,terminalAttach:true,activate:true}
  const attach=()=>commands.agent({project:other.id,data})
  assert.equal((await attach()).id,prior.id)
  assert.equal((await attach()).id,prior.id)
  assert.equal(store.getThread(f.id).project,other.id)
  assert.equal(store.must('projects',other.id).settings.bridget,true)
  assert.equal(store.tree().agents.length,1)
  assert.equal(store.thread(f.id).messages.length,0)
  store.message(f.id,'user','À conserver')
  bridge.localTerminal=async()=>({root:p.root,instance:randomUUID()})
  await assert.rejects(commands.agent({project:p.id,data}),/contient/)
  assert.equal(store.getThread(f.id).project,other.id)
})

test('le début du tour exige le reçu courant et reste acquis sur une page vide',async t=>{
  const b=new Bridge({}),address=randomUUID(),ref=randomUUID()
  let entries=[{event:'turn_start',message_id:randomUUID(),seq:1}]
  b.read=async()=>({agent:address,entries,complete:true,next_seq:entries.at(-1)?.seq+1||3})
  assert.equal((await b.journal({},address,ref,1)).turnObserved,false)
  entries=[{event:'turn_start',message_id:ref,seq:2}]
  const page=await b.journal({},address,ref,2)
  assert.equal(page.turnObserved,true)
  assert.deepEqual(page.events,[])
  const s=new Store(':memory:')
  t.after(()=>s.close())
  const p=s.project('/projet'),a=s.agent(p.id,{kind:'auto',name:'Atelier'}),f=s.newThread(a.id)
  const key=randomUUID()
  s.run("INSERT INTO jobs(key,thread,project,kind,phase,payload,started,remoteId,child) VALUES(?,?,?,'mission','working','{}',?,?,?)",
    key,f.id,p.id,Date.now(),ref,address)
  assert.equal(s.recordJournal(s.job(key),page),true)
  entries=[]
  s.recordJournal(s.job(key),await b.journal({},address,ref,3))
  assert.equal(s.job(key).details.turnObserved,true)
})

test('une urgence directe exige le marqueur et le motif de Bridget, même après classement',t=>{
  const s=new Store(':memory:'),p=s.project('/projet'),a=s.agent(p.id,{name:'Pilote'}),f=s.newThread(a.id)
  t.after(()=>s.close())
  const from=randomUUID(),b=new Bridge({store:s,emit:()=>{}})
  s.agent(p.id,{name:'Lise',kind:'contact',address:from})
  for(const [ref,body,urgent] of [
    ['urgent:blocker','[BLOCAGE : accès au dossier]\n\nAccès refusé.',true],
    ['urgent:decision','[DÉCISION : version à choisir]\n\nLaquelle ?',true],
    ['urgent:decision','[BLOCAGE : accès au dossier]',false],
    ['urgent:blocker','[BLOCAGE :   ]',false],
    ['','[DÉCISION : version à choisir]',false],
  ]){
    const id=randomUUID()
    b.incoming(p,{id,body,from,references:[ref]})
    assert.equal(Boolean(s.inbox(p.id)[0].payload.urgent),urgent)
    s.attachIncoming(p.id,id,f.id)
    const m=s.thread(f.id).messages.at(-1)
    assert.equal(m.body,body)
    if(urgent)assert.deepEqual(m.agentMail,{name:'Lise',copy:false,urgent:true})
    else assert.equal(m.agentMail,undefined)
  }
})

test('un fil rattaché peut écrire au terminal local occupé dont le dossier est confirmé',async t=>{
  const [desk]=await stations(t,['atelier'])
  await desk.open()
  const {store}=desk,{bridge,commands}=desk.station.service
  const p=store.editProject(store.project(desk.dir).id,{settings:{bridget:true}})
  const address=randomUUID(),host=hostname().split('.')[0]
  const a=store.agent(p.id,{kind:'contact',name:'Étude',address})
  const f=store.newThread(a.id)
  const row={agent_id:address,connection_id:randomUUID(),mode:'cli',agent_type:'codex',state:'busy',
    display_name:a.name,host,communication_project:null}
  let rows=[row],root=p.root
  bridge.read=async()=>rows
  bridge.localTerminal=async()=>({root,instance:address})
  const lookup=()=>commands.directory({id:p.id,all:true,thread:f.id})
  assert.deepEqual(await commands.directory({id:p.id,all:true}),[])
  assert.equal((await lookup())[0]?.address,address)
  root='/ailleurs'
  assert.deepEqual(await lookup(),[])
  root=p.root
  for(const other of [[row,row],[{...row,state:'offline'}],[{...row,host:'ailleurs'}]]){
    rows=other
    assert.deepEqual(await lookup(),[])
  }
  rows=[row]
  const calls=[]
  const sender={directory:bridge.directory.bind(bridge),call:async(_p,name,args)=>{
    calls.push({name,args})
    return {id:args.id,status:'stored'}
  }}
  const actions=new Actions({store,bridge:sender,workspace:{content:async()=>[]},emit:()=>{}})
  const q={key:randomUUID(),thread:f.id,target:a.id,version:0,text:'Suite du travail'}
  root='/ailleurs'
  await assert.rejects(actions.send(q),/destinataire/)
  assert.equal(calls.length,0)
  root=p.root
  await actions.send(q)
  assert.deepEqual(calls.map(c=>[c.name,c.args.to]),[['bridget_send',address]])
})

test('une notification collective reste distincte de la demande, y compris au repos et après une page tardive',async t=>{
  const {collectiveTracker,collectiveSignal}=await import('../main/collective-activity.mjs')
  const {messageLabel,pendingStart}=await import('../renderer/message-state.mjs')
  const address=randomUUID(),thread=randomUUID(),project=randomUUID(),task=randomUUID(),stamp=Date.now()
  const message_id='thread-notice:'+randomUUID()+':'+address+':1'
  const notice={message_id,ts:stamp,seq:7,event:'prompt_dispatched',payload:{from:'bridget',body:'privé'}}
  const active={state:'active',at:stamp}
  assert.deepEqual(collectiveSignal(notice,address,stamp),active)
  assert.equal(collectiveSignal({...notice,event:'turn_start'},address,stamp),undefined)
  assert.deepEqual(collectiveSignal({...notice,event:'reasoning'},address,stamp),active)
  assert.equal(collectiveSignal(notice,randomUUID(),stamp),undefined)
  assert.equal(collectiveSignal({...notice,payload:{from:'human'}},address,stamp),undefined)
  assert.equal(collectiveSignal({...notice,payload:{private:true}},address,stamp),undefined)
  assert.equal(collectiveSignal(notice,address,stamp+1800001),undefined)
  const job={child:address,kind:'mission',thread,project,phase:'finished',task,ended:stamp-2000,details:{}}
  const row={id:thread,project,custody:'active'}
  const store={db:{isOpen:true},one:()=>job,must:()=>({id:project})}
  const bridge={assert(){},read:async(p,args)=>{
    assert.deepEqual(args,['journal',address,'--tail','1'])
    return {agent:address,entries:[notice]}
  }}
  let notify
  const emitted=new Promise(resolve=>{notify=resolve})
  const tracker=collectiveTracker(bridge,store,notify)
  t.after(()=>tracker.close())
  const read=(patch={})=>{
    const j={...job,...patch,details:{...patch.details}}
    tracker.observe(row,[j])
    return j
  }
  assert.equal(read().details.collective,undefined)
  const timeout=setTimeout(()=>notify(null),2000)
  assert.deepEqual(await emitted,{thread,type:'text'})
  clearTimeout(timeout)
  assert.deepEqual(read().details.collective,{...active,channel:message_id.split(':')[1]})
  const waiting={phase:'working',ended:null,started:stamp+1000}
  const j=read(waiting)
  assert.equal(pendingStart(j),'Échange entre agents en cours')
  assert.equal(messageLabel(j),'En file')
  assert.equal(j.details.turnObserved,undefined)
  assert.equal(read({...waiting,details:{turnObserved:true}}).details.collective,undefined)
  tracker.journal(randomUUID(),address,[{...notice,event:'turn_end',seq:8}])
  assert.deepEqual(read().details.collective,{...active,channel:message_id.split(':')[1]})
  tracker.journal(project,address,[{...notice,event:'turn_end',seq:8}])
  tracker.journal(project,address,[notice])
  assert.equal(read().details.collective.state,'ended')
  tracker.journal(project,address,[{...notice,seq:9,message_id:randomUUID()}])
  assert.equal(read().details.collective,undefined)
})

test('origine du travail, réception seule et séparation de la consigne humaine',async()=>{
  const {collectiveSignal}=await import('../main/collective-activity.mjs')
  const {terminalSource,workSource}=await import('../main/work-source.mjs')
  const {messageLabel,pendingStart}=await import('../renderer/message-state.mjs')
  const address=randomUUID(),at=Date.now(),message_id='thread-notice:'+randomUUID()+':'+address+':1'
  const source={name:'Michel',collective:true,receiptOnly:false}
  const entry={message_id,ts:at,event:'prompt_dispatched',payload:{from:'bridget',body:'secret'},workSource:source}
  const active=collectiveSignal(entry,address,at)
  assert.deepEqual(active,{name:'Michel',collective:true,state:'active',at})
  const job={kind:'mission',phase:'working',details:{collective:active}}
  assert.equal(pendingStart(job),'Travaille pour Michel · Fil collectif')
  assert.equal(messageLabel(job),'En file')
  assert.equal(collectiveSignal({...entry,event:'turn_end'},address,at).state,'ended')
  assert.equal(collectiveSignal(entry,randomUUID(),at),undefined)
  assert.equal(workSource({...entry,payload:{private:true}},address),undefined)
  for(const name of [' ','A\x1b]2;B',randomUUID(),'A\u202eB'])
    assert.equal(workSource({...entry,workSource:{...source,name}},address),undefined)
  const receipt={...entry,event:'turn_start',workSource:{...source,receiptOnly:true}}
  assert.equal(collectiveSignal(receipt,address,at),undefined)
  assert.equal(terminalSource(receipt,address,at,at).text,'Message de Michel · Fil collectif')
  assert.equal(terminalSource(receipt,address,at+60001,at),undefined)
  const direct={...entry,message_id:randomUUID(),workSource:{...source,collective:false}}
  assert.equal(terminalSource(direct,address,at,at).text,'Travaille pour Michel')
  assert.equal(terminalSource({...direct,event:'turn_end'},address,at,at),undefined)
  assert.equal(workSource({...direct,message_id},address),undefined)
})

test('les fils du Bureau utilisent le reçu de la session et ne font jamais avancer sa lecture',async()=>{
  const {agentDiscussions}=await import('../main/agent-discussions.mjs')
  const thread=randomUUID(),key=randomUUID(),child=randomUUID(),channel=randomUUID(),task=randomUUID(),project=randomUUID()
  const job={child,key,thread,kind:'mission',task,project}
  let current=key
  const store={job:()=>job,getThread:()=>({project}),one:()=>({key:current})}
  const actions=[]
  const bridge={assert(){},call:async(p,action,q,check)=>{
    assert.equal(q.profile,child)
    check()
    actions.push(q.operation.request.action)
    assert.equal(q.operation.request.thread_id,channel)
    if(q.operation.request.action==='show')return {thread_id:channel,status:'shown',members:[{agent_id:child,name:'Jack'}]}
    return {thread_id:channel,status:'history_recent',entries:[{seq:5,created_at:7,body:'Accord',author_id:child}]}
  }}
  const open=()=>agentDiscussions(store,bridge,id=>({id}),{thread,key,channel,child:randomUUID()})
  assert.deepEqual((await open()).entries,[{seq:5,body:'Accord',author:'Jack',at:7000}])
  current=randomUUID()
  await assert.rejects(open)
  assert.deepEqual(actions,['show','history_recent'])
})

test('le terminal attaché rejoint le fil de la mission sans acquitter sa demande',async t=>{
  const {collectiveTracker}=await import('../main/collective-activity.mjs')
  const store=new Store(':memory:'),p=store.project('/projet')
  t.after(()=>store.close())
  store.editProject(p.id,{settings:{bridget:true}})
  const bridge=new Bridge({store})
  const who=store.agent(p.id,{name:'Relecture',kind:'auto'})
  const f=store.newThread(who.id,'Plan de travail')
  const key=randomUUID(),task=randomUUID(),addressId=randomUUID(),stamp=Date.now()-40000
  store.run("INSERT INTO jobs(key,thread,project,kind,phase,payload,started,task,child,details) VALUES(?,?,?,'mission','working',?,?,?,?,?)",
    key,f.id,p.id,JSON.stringify({target:who.id,projectIdentity:p.identity}),stamp,task,addressId,JSON.stringify({watch:{kind:'start',at:stamp}}))
  store.message(f.id,'user','Vérifie le plan de la façade.',{job:key,time:stamp})
  const entries=[]
  function entry(event,payload,mid='premier-envoi'){
    const seq=entries.length+1
    entries.push({seq,event,payload,ts:stamp+seq*1000,session_id:'session',message_id:mid})
  }
  const human={from:'humain',body:'Tu me reçois depuis le terminal ?'}
  entry('turn_start',human)
  entry('prompt_dispatched',human)
  entry('update',{kind:'text',content:'Oui, je te '})
  entry('update',{kind:'text',content:'reçois parfaitement.'})
  entry('update',{kind:'text',content:'Secret',private:true})
  entry('update',{kind:'text',content:'Autre fil'},'autre')
  entry('turn_end',{})
  bridge.read=async(_,args)=>{
    if(args[0]!=='journal'||args[1]!==addressId)throw Error('lecture étrangère')
    const rows=args[2]==='--tail'?entries.slice(-Number(args[3])):entries.slice(Number(args[3])-1)
    return {agent:addressId,entries:rows,next_seq:entries.length+1}
  }
  async function visit(){
    const tracker=collectiveTracker(bridge,store,()=>{})
    const row=store.thread(f.id)
    tracker.observe(row,row.jobs)
    await new Promise(resolve=>setTimeout(resolve,240))
    tracker.close()
    return store.thread(f.id).messages.map(m=>m.body)
  }
  const expected=['Vérifie le plan de la façade.',human.body,'Oui, je te reçois parfaitement.']
  assert.deepEqual(await visit(),expected)
  assert.deepEqual(await visit(),expected)
  assert.equal(store.job(key).phase,'working')
  assert.equal(store.job(key).result,null)
  entry('turn_start',{from:'bridget',body:'Groupe'},'autre')
  entry('update',{kind:'text',content:'Réponse du groupe'},'autre')
  entry('turn_end',{},'autre')
  assert.deepEqual(await visit(),expected)
  entry('turn_start',human,'abcd123456789')
  entry('prompt_dispatched',human,'abcd123456789')
  entry('update',{kind:'text',content:'Autre '},'abcd123456789')
  assert.deepEqual(await visit(),[...expected,human.body,'Autre '])
  entry('update',{kind:'text',content:'réponse.'},'abcd123456789')
  entry('turn_end',{},'abcd123456789')
  expected.push(human.body,'Autre réponse.')
  assert.deepEqual(await visit(),expected)
  const read=bridge.read
  bridge.read=async(p,args)=>{
    const page=await read(p,args)
    if(args[2]==='--from-seq')store.run('UPDATE threads SET archived=1 WHERE id=?',f.id)
    return page
  }
  entry('prompt_dispatched',human,'nouvel-envoi')
  assert.deepEqual(await visit(),expected)
})
