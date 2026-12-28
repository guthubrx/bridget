import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { Store } from '../main/store.mjs'
import { Actions } from '../main/actions.mjs'
import { Bridge,missionArgs,taskProgress,localHost } from '../main/bridge.mjs'

const head='b'.repeat(40)
const until=async f=>{for(let i=0;i<400&&!f();i++)await new Promise(r=>setTimeout(r,5));assert.ok(f(),'état attendu non atteint')}
// Service simulé : une garde, un arrêt confirmé et une reprise.
function bench(t,{resumable=true}={}){
  const s=new Store(':memory:')
  t.after(()=>s.close())
  const p=s.project('/projet')
  s.editProject(p.id,{settings:{bridget:true}})
  const a=s.agent(p.id,{name:'Pilote',kind:'auto'}),f=s.newThread(a.id,'Quai')
  const calls=[],live=new Map(),sim={refuse:null,status:'working'}
  const view=(id,extra={})=>({task_id:id,status:sim.status,result:sim.status==='result_available'?'Fini':null,child_agent_id:live.get(id).child,
    continuable:sim.awake===true,idle_deadline_at:sim.guard?1:null,factual_summary:{stop_confirmed:!sim.guard&&sim.status!=='working'},...sim.extra,...extra})
  const bridge={catalogue:async()=>[],authorize:async()=>({resumable}),call:async(_p,name,args)=>{
    calls.push([name,args])
    if(name==='bridget_task_status')return view(args.task_id)
    if(name==='bridget_task_cancel'){sim.guard=false;if(sim.extra?.quota_wait){sim.status='cancelled';sim.extra={}}return {task_id:args.task_id,status:sim.status}}
    if(sim.refuse&&args.resume_task_id)throw Object.assign(Error('Refus'),{code:'native_delegation_refused',refusal:sim.refuse})
    const id=args.task_id||randomUUID()
    if(name==='bridget_auto_delegate')live.set(id,{child:randomUUID()})
    sim.status='working'
    return view(id,args.resume_task_id?{session_resumed:null}:{})
  }}
  const actions=new Actions({store:s,bridge,workspace:{head:async()=>head,content:async()=>[]},emit:()=>{}})
  actions.pause=2
  const send=async text=>{const key=randomUUID();await actions.send({key,thread:f.id,target:f.target,text,version:s.getThread(f.id).version});return s.job(key)}
  const finish=async job=>{sim.status='result_available';await actions.inspect(job.key);await until(()=>s.job(job.key).phase==='finished')}
  const started=()=>calls.filter(c=>['bridget_auto_delegate','bridget_task_continue'].includes(c[0]))
  return {s,f,sim,calls,actions,send,finish,started}
}
test('un agent endormi est réveillé dans sa propre conversation, sans qu’on la lui répète',async t=>{
  const b=bench(t),first=await b.send('Le mot secret est libellule')
  await b.finish(first)
  const second=await b.send('Quel est le mot secret ?'),args=b.started().at(-1)[1]
  assert.equal(b.started().at(-1)[0],'bridget_auto_delegate')
  assert.equal(args.resume_task_id,s_task(b,first))
  assert.doesNotMatch(JSON.stringify(args),/libellule/)
  assert.notEqual(second.task,first.task)
})
const s_task=(b,job)=>b.s.job(job.key).task
test('un agent encore éveillé poursuit sans nouveau départ',async t=>{
  const b=bench(t),first=await b.send('Un')
  await b.finish(first);b.sim.awake=true
  await b.send('Deux')
  assert.equal(b.started().at(-1)[0],'bridget_task_continue')
})
for(const isolated of [true,false]){
  test('une reprise après continuation garde le dossier '+(isolated?'isolé':'partagé')+' malgré un changement du catalogue',async t=>{
    const b=bench(t)
    b.s.setPref('prefs',{...b.s.pref('prefs'),runtime:{access:'edit'}})
    const here=[{machine:localHost}]
    b.actions.bridge.catalogue=async()=>isolated?[]:here
    const first=await b.send('Un')
    await b.finish(first)
    b.sim.awake=true
    const second=await b.send('Deux')
    assert.equal(b.started()[1][0],'bridget_task_continue')
    await b.finish(second)
    b.sim.awake=false
    b.actions.bridge.catalogue=async()=>isolated?here:[]
    await b.send('Trois')
    const args=b.started()[2][1]
    assert.equal(args.resume_task_id,s_task(b,first))
    assert.equal(args.workspace.strategy,isolated?'worktree':'shared')
    if(isolated)assert.equal(args.machine_id,undefined)
    assert.equal(b.started().length,3)
  })
}
test('après huit tours, l’agent s’endort puis se réveille avec sa mémoire',async t=>{
  const b=bench(t),first=await b.send('Un')
  await b.finish(first);b.sim.guard=true
  await b.send('Neuf')
  assert.ok(b.calls.some(c=>c[0]==='bridget_task_cancel'))
  assert.equal(b.started().at(-1)[1].resume_task_id,s_task(b,first))
})
for(const [when,lose] of [['impossible après arrêt confirmé',b=>{b.sim.refuse='resume_capability_unavailable'}],
  ['refusée à l’admission',b=>{b.sim.refuse='resume_session_missing'}],
  ['perdue au démarrage du moteur',b=>{b.sim.extra={status:'failed',error:'resume_session_missing: aucune conversation'}}]])
test('conversation '+when+' : la demande repart seule avec un résumé, une seule fois',async t=>{
  const b=bench(t),first=await b.send('Le mot secret est libellule')
  await b.finish(first);lose(b)
  const second=await b.send('Et maintenant ?')
  b.sim.extra={};b.sim.refuse=null
  await until(()=>b.started().length===3)
  const args=b.started()[2][1]
  assert.equal(b.started()[1][1].resume_task_id,s_task(b,first))
  assert.equal(args.resume_task_id,undefined)
  assert.match(args.task,/libellule[\s\S]*Et maintenant/)
  assert.equal(b.s.waiting.list(b.f.id).length,0)
  const lost=b.s.job(second.key),last=b.s.one("SELECT * FROM jobs WHERE thread=? ORDER BY rowid DESC LIMIT 1",b.f.id)
  assert.equal(lost.details.replaced,'memory')
  assert.equal(last.payload.recap,'memory')
  await new Promise(r=>setTimeout(r,60))
  assert.equal(b.started().length,3,'aucun nouvel essai en boucle')
  b.sim.status='result_available';await b.actions.inspect(last.key)
  await until(()=>b.s.job(last.key).phase==='finished')
  await b.send('Suite')
  assert.equal(b.started().at(-1)[1].resume_task_id,last.task,'le réveil suivant reprend la nouvelle conversation')
})
test('un travail arrêté garde aussi sa mémoire ; un ancien service garde l’ancien parcours',async t=>{
  const b=bench(t),first=await b.send('Un')
  b.sim.status='cancelled';await b.actions.inspect(first.key)
  await until(()=>b.s.job(first.key).phase==='cancelled')
  await b.send('Deux')
  assert.equal(b.started().at(-1)[1].resume_task_id,s_task(b,first))
  const old=bench(t,{resumable:false}),one=await old.send('Un')
  await old.finish(one)
  await old.send('Deux')
  assert.equal(old.started().at(-1)[1].resume_task_id,undefined)
})
test('quota épuisé : attendre la recharge, ou refaire la demande sur un autre compte',async t=>{
  const b=bench(t),first=await b.send('Contrôle le quai')
  b.sim.extra={status:'suspended',quota_wait:{round:1,phase:'waiting',resumes_at:1798110000}}
  await b.actions.inspect(first.key)
  const waiting=b.s.job(first.key)
  assert.equal(waiting.phase,'paused')
  assert.deepEqual([waiting.details.quotaWait,waiting.details.resumesAt],[true,1798110000])
  await b.actions.intervene(first.key,'switch')
  await until(()=>b.started().length===2)
  const args=b.started()[1][1]
  assert.equal(args.resume_task_id,undefined,'un autre compte ne peut pas rouvrir cette conversation')
  assert.match(args.task,/Contrôle le quai/)
  assert.equal(b.s.waiting.list(b.f.id).length,0)
  assert.equal(b.s.job(first.key).phase,'cancelled')
  assert.equal(b.started().length,2,'une seule nouvelle demande')
})
test('un agent permanent attend la recharge par défaut, sauf choix contraire',()=>{
  const args=(lifetime,options={})=>missionArgs({root:'/p',text:'x',head,key:randomUUID(),lifetime},options,[]).resume_on_limit
  assert.deepEqual([args('persistent'),args('temporary'),args('persistent',{resume:false}),args('temporary',{resume:true})],[true,false,false,true])
  assert.equal(taskProgress({status:'working',session_resumed:true}).details.resumed,true)
  assert.equal('resumed' in taskProgress({status:'working',session_resumed:null}).details,false)
})
test('le réveil reste possible avec chaque niveau d’accès, et se retient pour l’affichage',async t=>{
  const s=new Store(':memory:')
  t.after(()=>s.close())
  const p=s.project('/projet')
  s.editProject(p.id,{settings:{bridget:true}})
  const bridge=new Bridge({store:s,emit:()=>{}})
  for(const grant of ['full','development'])for(const resume_task_id of [true,false]){
    bridge.call=async()=>({cwd_scope:'project',cwd_root:p.root,operator_grant:grant,features:{resume_task_id}})
    assert.equal((await bridge.authorize(p,{access:'edit'})).resumable,resume_task_id,grant)
    assert.equal(s.pref('reprise'),resume_task_id)
  }
})

test('un ancien refus de reprise partagée du dossier isolé libère le fil sans renvoi',async t=>{
  const b=bench(t)
  b.s.setPref('prefs',{...b.s.pref('prefs'),runtime:{access:'edit'}})
  const first=await b.send('Un')
  await b.finish(first)
  const old=b.s.job(first.key),key=randomUUID()
  assert.equal(old.payload.args.workspace.strategy,'worktree')
  const args={...old.payload.args,request_id:key,resume_task_id:old.task,workspace:{strategy:'shared'}}
  b.s.begin({key,thread:b.f.id,kind:'mission',payload:{...old.payload,args},text:'Deux',version:b.s.getThread(b.f.id).version})
  b.s.claim(key)
  b.s.progress(key,'unknown',{details:{code:'workspace_path_unsafe'}})
  b.s.draft(b.f.id,b.s.getThread(b.f.id).version,{text:'Trois',files:[]})
  const read=b.actions.bridge.call
  let proof={}
  b.actions.bridge.call=async(p,name,a)=>{
    if(name!=='admission_receipt')return read(p,name,a)
    assert.equal(a.request_id,key)
    return proof
  }
  assert.equal((await b.actions.inspect(key)).phase,'unknown')
  proof=null
  assert.equal((await b.actions.inspect(key)).phase,'refused')
  assert.equal(b.s.getThread(b.f.id).draft.text,'Trois')
  assert.equal(b.started().length,1)
  await b.send('Trois')
  assert.equal(b.started().length,2)
  assert.equal(b.started()[1][1].workspace.strategy,'worktree')
  assert.equal(b.started()[1][1].resume_task_id,old.task)
})

test('le code de dossier seul ne prouve pas un refus sans départ',async t=>{
  const b=bench(t),first=await b.send('Un')
  await b.finish(first)
  b.sim.refuse='workspace_path_unsafe'
  const next=await b.send('Deux')
  await until(()=>b.s.job(next.key).phase==='unknown')
  b.actions.bridge.call=async()=>null
  assert.equal((await b.actions.inspect(next.key)).phase,'unknown')
  assert.equal(b.started().length,2)
})

for(const panne of ['statut absent','mauvais reçu','délai dépassé'])test('aucun départ implicite après '+panne,async t=>{
  const b=bench(t),first=await b.send('Premier')
  await b.finish(first)
  const call=b.actions.bridge.call
  b.actions.bridge.call=async(p,name,args)=>{
    if(name!=='bridget_task_status')return call(p,name,args)
    if(panne==='délai dépassé')throw Error('délai')
    return panne==='statut absent'?null:{task_id:randomUUID(),continuable:true}
  }
  b.s.draft(b.f.id,b.s.getThread(b.f.id).version,{text:'Second',files:[]})
  await assert.rejects(b.send('Second'),/état.*brouillon/i)
  assert.equal(b.s.getThread(b.f.id).draft.text,'Second')
  assert.equal(b.started().length,1)
})

test('après redémarrage, distinguer un refus de reprise et une absence de preuve sans renvoyer',async t=>{
  const b=bench(t),first=await b.send('Un')
  await b.finish(first)
  const old=b.s.job(first.key),key=randomUUID()
  const args={...old.payload.args,request_id:key,resume_task_id:old.task}
  b.s.begin({key,thread:b.f.id,kind:'mission',payload:{...old.payload,args},text:'Deux',version:b.s.getThread(b.f.id).version})
  b.s.claim(key)
  b.s.progress(key,'unknown',{details:{code:'resume_capability_unavailable'}})
  b.s.draft(b.f.id,b.s.getThread(b.f.id).version,{text:'Brouillon suivant',files:[]})
  const call=b.actions.bridge.call
  let proof={}
  b.actions.bridge.call=async(p,name,a)=>name==='admission_receipt'?proof:call(p,name,a)
  assert.equal((await b.actions.inspect(key)).phase,'unknown')
  proof=null
  assert.equal((await b.actions.inspect(key)).phase,'refused')
  assert.equal(b.s.getThread(b.f.id).draft.text,'Brouillon suivant')
  assert.equal(b.started().length,1)
  await b.send('Brouillon suivant')
  assert.equal(b.started().length,2)
  assert.equal(b.started()[1][1].resume_task_id,undefined)
  assert.match(b.started()[1][1].task,/Un/)
})

test('une panne de transport pendant une reprise ne crée jamais une deuxième mission',async t=>{
  const b=bench(t),first=await b.send('Un')
  await b.finish(first)
  const call=b.actions.bridge.call
  b.actions.bridge.call=async(p,n,a)=>{
    if(n==='bridget_auto_delegate')throw Object.assign(Error('connexion perdue'),{code:'daemon_unreachable',refusal:'resume_session_missing'})
    return call(p,n,a)
  }
  const j=await b.send('Deux')
  assert.equal(j.phase,'unknown')
  assert.equal(b.s.waiting.list(b.f.id).length,0)
})
