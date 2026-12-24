import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { Store } from '../main/store.mjs'
import { Actions } from '../main/actions.mjs'
import { Bridge,missionArgs,taskProgress } from '../main/bridge.mjs'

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
test('un agent endormi est réveillé dans sa propre conversation, avec un résumé de secours',async t=>{
  const b=bench(t),first=await b.send('Le mot secret est libellule')
  await b.finish(first)
  const second=await b.send('Quel est le mot secret ?'),args=b.started().at(-1)[1]
  assert.equal(b.started().at(-1)[0],'bridget_auto_delegate')
  assert.equal(args.resume_task_id,s_task(b,first))
  assert.doesNotMatch(args.task,/libellule/,'la conversation ne lui est pas répétée')
  assert.match(args.resume_fallback_context,/libellule/)
  assert.notEqual(second.task,first.task)
})
const s_task=(b,job)=>b.s.job(job.key).task
test('un agent encore éveillé poursuit sans nouveau départ',async t=>{
  const b=bench(t),first=await b.send('Un')
  await b.finish(first);b.sim.awake=true
  await b.send('Deux')
  assert.equal(b.started().at(-1)[0],'bridget_task_continue')
})
test('après huit tours, l’agent s’endort puis se réveille avec sa mémoire',async t=>{
  const b=bench(t),first=await b.send('Un')
  await b.finish(first);b.sim.guard=true
  await b.send('Neuf')
  assert.ok(b.calls.some(c=>c[0]==='bridget_task_cancel'))
  assert.equal(b.started().at(-1)[1].resume_task_id,s_task(b,first))
})
test('si la conversation est perdue, le résumé la remplace sans demander de renvoyer',async t=>{
  const b=bench(t),first=await b.send('Le mot secret est libellule')
  await b.finish(first);b.sim.refuse='resume_session_missing'
  const second=await b.send('Et maintenant ?'),args=b.started().at(-1)[1],refused=b.started().at(-2)[1]
  assert.equal(args.resume_task_id,undefined)
  assert.equal(args.resume_fallback_context,undefined)
  assert.match(args.task,/libellule[\s\S]*Et maintenant/)
  assert.notEqual(args.request_id,refused.request_id)
  await until(()=>b.s.job(second.key).phase!=='emitted')
  const job=b.s.job(second.key)
  assert.equal(job.details.resumed,false)
  assert.equal(job.payload.args.request_id,args.request_id,'le reçu se relit avec la bonne clé')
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
