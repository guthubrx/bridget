import test from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { Waiting } from '../main/waiting.mjs'
import { Store } from '../main/store.mjs'
import { Actions } from '../main/actions.mjs'
import { Bridge,missionArgs,taskProgress,localHost,catalogue,quotaRoute } from '../main/bridge.mjs'

const head='b'.repeat(40)
const until=async f=>{for(let i=0;i<400&&!f();i++)await new Promise(r=>setTimeout(r,5));assert.ok(f(),'état attendu non atteint')}
// Service simulé : une garde, un arrêt confirmé et une reprise.
function bench(t,{resumable=true,file=':memory:'}={}){
  const s=new Store(file)
  t.after(()=>s.close())
  const p=s.project('/projet')
  s.editProject(p.id,{settings:{bridget:true}})
  const a=s.agent(p.id,{name:'Pilote',kind:'auto'}),f=s.newThread(a.id,'Quai')
  const calls=[],live=new Map(),sim={refuse:null,status:'working'}
  const view=(id,extra={})=>({task_id:id,status:sim.status,result:sim.status==='result_available'?'Fini':null,child_agent_id:live.get(id).child,
    round:sim.guard?8:undefined,continuation:sim.guard?{status:'closed',code:'round_limit'}:undefined,
    continuable:sim.awake===true,idle_deadline_at:sim.guard?1:null,factual_summary:{stop_confirmed:!sim.guard&&sim.status!=='working'},...sim.extra,...extra})
  const bridge={catalogue:async()=>[],authorize:async()=>({resumable}),call:async(_p,name,args)=>{
    calls.push([name,args])
    if(name==='bridget_task_status')return view(args.task_id)
    if(name==='desktop_release_idle'){
      assert.deepEqual(args,{task_id:args.task_id,round:8,idle_deadline_at:1})
      sim.guard=false
      return {task_id:args.task_id,round:8,released:true}
    }
    if(name==='bridget_task_cancel'){sim.guard=false;if(sim.extra?.quota_wait){sim.status='cancelled';sim.extra={}}return {task_id:args.task_id,status:sim.status}}
    if(sim.refuse&&args.resume_task_id)throw Object.assign(Error('Refus'),{code:'native_delegation_refused',refusal:sim.refuse})
    const id=args.task_id||randomUUID()
    if(name==='bridget_auto_delegate')live.set(id,{child:randomUUID()})
    sim.status='working'
    return view(id,args.resume_task_id&&!Object.hasOwn(sim.extra||{},'session_resumed')?{session_resumed:null}:{})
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
  assert.equal(b.calls.filter(c=>c[0]==='desktop_release_idle').length,1)
  assert.ok(!b.calls.some(c=>c[0]==='bridget_task_cancel'))
  assert.equal(b.started().at(-1)[1].resume_task_id,s_task(b,first))
})
for(const [when,lose] of [['impossible après arrêt confirmé',b=>{b.sim.refuse='resume_capability_unavailable'}],
  ['refusée à l’admission',b=>{b.sim.refuse='resume_session_missing'}],
  ['perdue au démarrage du moteur',b=>{b.sim.extra={status:'failed',session_resumed:false,error:'resume_session_missing: aucune conversation'}}]])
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
  assert.equal(last.payload.coverage.messages,2)
  assert.equal(args.task.split('Et maintenant ?').length,2)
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
  assert.equal(args.task.split('Contrôle le quai').length,2)
  assert.match(args.task,/annulée pour changement de compte/)
  assert.equal(b.s.waiting.list(b.f.id).length,0)
  assert.equal(b.s.job(first.key).phase,'cancelled')
  assert.equal(b.started().length,2,'une seule nouvelle demande')
})
function quotaModels(){
  const at=Math.floor(Date.now()/1000)
  const options=[['compte1','codex','modèle1',localHost],['compte3','claude','modèle3',localHost],
    ['compte2','codex','modèle1','atelier']].map(([connection_id,engine,model,machine_id])=>
    ({connection_id,engine,model,machine_id,tier:'A'}))
  const connection_catalogues=options.map(m=>({...m,auth:'reported_present',age_secs:2,ttl_secs:300}))
  const subscriptions=options.map(({engine,connection_id,machine_id},i)=>({engine,connection_ids:[connection_id],machines:[machine_id],
    logged_in:true,source_state:'live_probe',observed_at:at,windows:[{window:'five_hour',remaining_percent:i?75:0,resets_at:at+900}]}))
  const arbitrage=options.slice(1).map(({engine,connection_id,machine_id})=>({engine,pool:'default',mode:'auto',
    recommended_account_key:connection_id,ranking:[{account_key:connection_id,eligible:true,enabled:true,logged_in:true,
      is_recommended:true,connection_ids:[connection_id],machines:[machine_id]}]}))
  return catalogue({options,connection_catalogues},{subscriptions,arbitrage})
}
async function quotaBench(t,{runtime={},active=true,confirmed=true,git}={}){
  const b=bench(t)
  b.s.setPref('prefs',{...b.s.pref('prefs'),quotaRelay:active,runtime})
  b.models=quotaModels()
  b.actions.bridge.catalogue=async()=>b.models
  const previous=await b.send('Décision du quai')
  await b.finish(previous)
  const job=await b.send('Contrôle la voie')
  const child=b.s.job(job.key).child
  b.sim.extra={status:'working',round:2,quota_wait:{round:1,phase:'waiting',resumes_at:Math.floor(Date.now()/1000)+900},
    factual_summary:{machine_id:localHost,agent_type:'codex',model:'modèle1'}}
  const call=b.actions.bridge.call
  b.actions.bridge.call=async(p,name,args)=>{
    const value=await call(p,name,args)
    if(name==='bridget_task_cancel'){
      b.sim.extra={round:2,factual_summary:{stop_confirmed:confirmed,git,agent_type:'codex',machine_id:localHost,model:'modèle1'}}
      return {...value,child_agent_id:child,round:2}
    }
    return value
  }
  await b.actions.inspect(job.key)
  b.relay=()=>b.actions.switchAccount(job.key,{automatic:true})
  b.job=job
  return b
}
test('quota automatique, le même fournisseur passe avant un autre et le contexte ne part qu’une fois',async t=>{
  const b=await quotaBench(t)
  await Promise.all([b.relay(),b.relay()])
  await until(()=>b.started().length===3)
  const args=b.started()[2][1]
  assert.deepEqual([args.engine,args.model,args.machine_id,args.connection_id],['codex','modèle1','atelier','compte2'])
  assert.deepEqual([args.pin.strict,args.posture,args.resume_task_id,args.quota_fallback_authorized],[true,'discovery',undefined,false])
  assert.equal(args.task.split('Décision du quai').length,2)
  assert.equal(args.task.split('Contrôle la voie').length,2)
  assert.equal(b.calls.filter(([name])=>name==='bridget_task_cancel').length,1)
  assert.equal(b.s.job(b.job.key).details.replacementKey,args.request_id)
  await b.finish(b.s.job(args.request_id))
  await b.send('Suite du contrôle')
  assert.doesNotMatch(b.started()[3][1].task,/Décision du quai|annulée pour changement/)
})
test('quota automatique, un autre fournisseur de la même classe prend le relais en dernier recours',async t=>{
  const b=await quotaBench(t)
  b.models.pop()
  await b.relay()
  await until(()=>b.started().length===3)
  const args=b.started()[2][1]
  assert.deepEqual([args.engine,args.model,args.connection_id,args.machine_id],['claude','modèle3','compte3',localHost])
})
test('quota automatique, un modèle supérieur exige le même modèle explicitement choisi et le même fournisseur',()=>{
  const models=quotaModels().map(m=>({...m,tier:'S',model:'astra'}))
  const [origin,other,same]=models
  const source={engine:origin.engine,model:'astra',machine:origin.machine,base:head,workspace:'shared'}
  const pinned={...source,confirmedModel:'astra'}
  assert.equal(quotaRoute({},models,pinned,head),null)
  assert.equal(quotaRoute({model:'astra'},models,source,head),null)
  assert.equal(quotaRoute({model:'astra'},[origin,other],pinned,head),null)
  assert.equal(quotaRoute({model:'astra'},models,pinned,head).account,same.account)
})

test('quota automatique, les contraintes et la capacité priment sur la disponibilité apparente',()=>{
  const [origin,other,same]=quotaModels()
  const source={engine:origin.engine,model:origin.model,machine:origin.machine,base:head,workspace:'shared'}
  const route=(row,options={},extra={})=>quotaRoute(options,[origin,row],{...source,...extra},head)
  for(const patch of [{stale:true},{fresh:false},{recommended:false},{tier:'S'},{tier:'B'},{disabled:true},{windows:[]},
    {quotaGroup:origin.quotaGroup},{empty:true},{validUntil:1}])assert.equal(route({...same,...patch}),null)
  for(const opts of [{account:origin.account},{machine:localHost},{workspace:'shared'},{access:'edit'},{effort:'high'}])
    assert.equal(route(same,opts),null)
  for(const opts of [{engine:origin.engine},{model:origin.model}])assert.equal(route(other,opts),null)
  assert.equal(route(same,{},{pieceHost:localHost}),null)
  assert.equal(route(same,{},{base:'a'.repeat(40)}),null)
})
test('quota automatique, garder la recharge native si le départ est incertain ou non autorisé',async t=>{
  for(const scenario of ['off','pin','relaunching','receipt','empty','expired']){
    const b=await quotaBench(t,{active:scenario!=='off',runtime:scenario==='pin'?{engine:'codex'}:{}})
    if(scenario==='pin')b.models.pop()
    if(scenario==='relaunching')b.sim.extra.quota_wait.phase='relaunching'
    if(scenario==='receipt')b.s.setPref('action:'+b.job.key+':guide',{stage:'emitted'})
    if(scenario==='empty')b.models=[]
    if(scenario==='expired')b.sim.extra.quota_wait.resumes_at=1
    await b.relay()
    assert.equal(b.s.job(b.job.key).phase,'paused',scenario)
    assert.equal(b.calls.some(([name])=>name==='bridget_task_cancel'),false,scenario)
    assert.equal(b.s.waiting.list(b.f.id).length,0,scenario)
  }
})
test('quota automatique, après annulation, ni un arrêt incertain ni une autre route ne libèrent la file',async t=>{
  for(const confirmed of [false,true]){
    const b=await quotaBench(t,{confirmed})
    let reads=0
    b.actions.bridge.catalogue=async()=>++reads===1?b.models:b.models.slice(0,2)
    await b.relay()
    await until(()=>b.s.waiting.first(b.f.id)?.note)
    assert.equal(b.started().length,2)
    assert.match(b.s.waiting.first(b.f.id).note,confirmed?/plus disponible/:/arrêt.*confirmer/)
  }
})
test('quota automatique, le contrôle du Bureau déclenche un seul relais après le reçu',async t=>{
  const b=await quotaBench(t)
  await until(()=>b.started().length===3)
  assert.equal(b.started()[2][1].connection_id,'compte2')
  assert.equal(b.calls.filter(([name])=>name==='bridget_task_cancel').length,1)
  await b.actions.checkContinuity(b.s.job(b.job.key))
  assert.equal(b.started().length,3)
})
test('quota automatique, reprise native pendant la lecture du catalogue',async t=>{
  const b=await quotaBench(t)
  b.actions.bridge.catalogue=async()=>{
    b.sim.extra.quota_wait.phase='relaunching'
    return b.models
  }
  await assert.rejects(b.relay(),/Aucun arrêt automatique/)
  assert.equal(b.calls.some(([name])=>name==='bridget_task_cancel'),false)
  assert.equal(b.s.waiting.first(b.f.id),undefined)
  assert.equal(b.s.job(b.job.key).details.replacementKey,null)
})
test('quota automatique, une fin observée avant le reçu d’arrêt ne déclenche pas de départ anticipé',async t=>{
  const b=await quotaBench(t)
  const call=b.actions.bridge.call
  let before
  b.actions.bridge.call=async(p,name,args)=>{
    const value=await call(p,name,args)
    if(name==='bridget_task_cancel'){
      await b.actions.inspect(b.job.key)
      await b.actions.release(b.f.id)
      before=b.started().length
    }
    return value
  }
  await b.relay()
  await until(()=>b.started().length===3)
  assert.equal(before,2)
  assert.equal(b.s.waiting.first(b.f.id),undefined)
})
test('quota automatique, une perte du reçu d’arrêt bloque toute nouvelle tentative',async t=>{
  const b=await quotaBench(t)
  const call=b.actions.bridge.call
  b.actions.bridge.call=async(p,name,args)=>{
    const value=await call(p,name,args)
    if(name==='bridget_task_cancel')throw Error('Réponse perdue')
    return value
  }
  await assert.rejects(b.relay(),/incertaine/)
  await b.relay()
  await b.actions.release(b.f.id)
  assert.equal(b.calls.filter(([name])=>name==='bridget_task_cancel').length,1)
  assert.equal(b.started().length,2)
  assert.equal(b.s.pref('action:'+b.job.key+':cancel').stage,'emitted')
})
test('quota automatique, un dossier isolé ne change de poste qu’après rapport propre sur la même base',async t=>{
  for(const dirty of [true,false]){
    const git={report_status:'observed',uncommitted_changes:dirty,base_commit:head,head_commit:head}
    const b=await quotaBench(t,{runtime:{access:'edit',workspace:'worktree'},git})
    await b.relay()
    if(dirty){
      await until(()=>b.s.waiting.first(b.f.id)?.note)
      assert.equal(b.started().length,2)
    }else{
      await until(()=>b.started().length===3)
      const args=b.started()[2][1]
      assert.deepEqual([args.workspace.strategy,args.expected_base_commit,args.machine_id],['worktree',head,'atelier'])
    }
  }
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

test('après annulation, une reprise refusée conserve la capture et le brouillon suivant',async t=>{
  const b=bench(t)
  b.sim.extra={machine_id:localHost}
  b.actions.bridge.catalogue=async()=>[{machine:localHost}]
  const first=await b.send('Contexte fictif du chantier')
  b.sim.status='cancelled'
  await b.actions.inspect(first.key)
  assert.equal(b.s.job(first.key).phase,'cancelled')
  const files=[{id:randomUUID(),name:'temoin.png'}]
  b.s.draft(b.f.id,b.s.getThread(b.f.id).version,{text:'Examiner la capture',files})
  b.actions.workspace.content=async(_p,entries)=>entries.map(source=>({source}))
  b.actions.workspace.deliverParts=async(parts,host,permitted)=>{
    assert.equal(host,localHost)
    assert.ok(permitted())
    assert.deepEqual(parts.map(p=>p.source),files)
    parts[0].reference={nom:'temoin.png',chemin:'/copie/test.png',octets:30}
  }
  const call=b.actions.bridge.call
  b.actions.bridge.call=async(p,n,args)=>{
    if(args.resume_task_id)b.s.draft(b.f.id,b.s.getThread(b.f.id).version,{text:'Suite privée',files:[]})
    return call(p,n,args)
  }
  b.sim.refuse='resume_capability_unavailable'
  const second=await b.send('Examiner la capture')
  await until(()=>b.started().length>=3)
  assert.equal(b.started().length,3)
  assert.equal(b.started()[1][1].resume_task_id,first.task)
  const last=b.started()[2][1]
  assert.equal(last.resume_task_id,undefined)
  assert.match(last.task,/Contexte fictif du chantier/)
  assert.match(last.task,/Examiner la capture/)
  assert.match(last.task,/temoin.png/)
  assert.doesNotMatch(last.task,/Suite privée/)
  assert.equal(b.s.getThread(b.f.id).draft.text,'Suite privée')
  assert.equal(b.s.waiting.list(b.f.id).length,0)
  assert.equal(b.s.job(second.key).phase,'refused')
  assert.equal(b.s.job(second.key).details.replacementKey,last.request_id)
  assert.equal(b.s.job(last.request_id).payload.retryOf,second.key)
})

test('une panne pendant la clôture du refus ne laisse pas de reprise isolée',async t=>{
  const b=bench(t),first=await b.send('Contexte')
  await b.finish(first)
  b.sim.refuse='resume_capability_unavailable'
  const progress=b.s.progress.bind(b.s)
  b.s.progress=(key,phase,details)=>{
    if(phase==='refused')throw Error('écriture interrompue')
    return progress(key,phase,details)
  }
  await assert.rejects(b.send('À reprendre'),/écriture interrompue/)
  assert.equal(b.s.waiting.list(b.f.id).length,0)
  assert.equal(b.started().length,2)
  assert.equal(b.s.job(b.started()[1][1].request_id).phase,'emitted')
})

test('la file pleine préserve les vingt messages et le refus certain',async t=>{
  const b=bench(t),first=await b.send('Contexte')
  await b.finish(first)
  b.s.waiting=new Waiting(b.s,thread=>thread===b.f.id?20:null)
  const call=b.actions.bridge.call
  b.actions.bridge.call=async(p,n,args)=>{
    if(args.resume_task_id)for(let i=0;i<20;i++)b.s.waiting.add({thread:b.f.id,target:b.f.target,text:String(i)})
    return call(p,n,args)
  }
  b.sim.refuse='resume_capability_unavailable'
  const refused=await b.send('À conserver')
  assert.equal(refused.phase,'refused')
  assert.equal(refused.details.resumeBlocked,true)
  assert.match(refused.details.reason,/file|attente/i)
  assert.equal(b.s.waiting.list(b.f.id).length,20)
  assert.equal(b.s.waiting.list(b.f.id)[0].text,'0')
  assert.equal(b.s.one("SELECT body FROM messages WHERE job=? AND role='user'",refused.key).body,'À conserver')
  assert.equal(b.started().length,2)
})

for(const resumed of [true,null,undefined])test('une erreur de session sans preuve de non-reprise ne relance rien ('+resumed+')',async t=>{
  const b=bench(t),first=await b.send('Contexte')
  await b.finish(first)
  b.sim.extra={status:'failed',error:'resume_session_missing',session_resumed:resumed}
  const job=await b.send('Action unique')
  assert.equal(job.phase,'unknown')
  assert.equal(b.s.waiting.list(b.f.id).length,0)
  assert.equal(b.started().length,2)
})

for(const reason of ['poste','mandat'])test('une reprise automatique ne change pas de '+reason+' pour remettre une pièce',async t=>{
  const b=bench(t)
  const remote='poste-fictif'
  b.sim.extra={machine_id:remote}
  b.actions.bridge.catalogue=async()=>[{machine:remote},{machine:localHost}]
  b.actions.workspace.delivery={paired:()=>true}
  const first=await b.send('Un')
  await b.finish(first)
  b.s.draft(b.f.id,b.s.getThread(b.f.id).version,{text:'Lire',files:[{id:randomUUID(),name:'test.png'}]})
  if(reason==='mandat')b.actions.bridge.catalogue=async()=>[{machine:remote}]
  const hosts=[]
  b.actions.workspace.content=async(_p,f)=>f.map(source=>({source}))
  b.actions.workspace.deliverParts=async(parts,host)=>{
    hosts.push(host)
    parts[0].reference={nom:'test.png',chemin:'/copie/test.png',octets:30}
  }
  const call=b.actions.bridge.call
  b.actions.bridge.call=async(p,n,args)=>{
    if(args.resume_task_id&&reason==='poste')b.actions.bridge.catalogue=async()=>[{machine:localHost}]
    if(args.resume_task_id&&reason==='mandat')b.s.run("UPDATE agents SET mandate='Autre rôle' WHERE id=?",b.f.target)
    return call(p,n,args)
  }
  b.sim.refuse='resume_capability_unavailable'
  const j=await b.send('Lire')
  await until(()=>b.started().length>2||b.s.waiting.list(b.f.id)[0]?.note)
  assert.deepEqual(hosts,[remote])
  assert.equal(b.started().length,2)
  const [row]=b.s.waiting.list(b.f.id)
  assert.equal(row.next_choice.retryOf,j.key)
  assert.match(row.note,/poste|mandat/i)
})

for(const path of ['refus','échec'])for(const cut of ['pendant','après'])
test('réouverture sur disque '+cut+' la transaction de reprise, '+path,async t=>{
  const dir=mkdtempSync(join(tmpdir(),'bridget-reprise-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const file=join(dir,'desktop.db'),b=bench(t,{file})
  const first=await b.send('Premier')
  await b.finish(first)
  const second=await b.send('Second')
  b.s.draft(b.f.id,b.s.getThread(b.f.id).version,{text:'Troisième',files:[]})
  b.actions.release=()=>{}
  const key=second.key
  const settle=path==='refus'
    ?()=>b.actions.update(key,'refused',{details:{code:'resume_capability_unavailable'}},'memory')
    :()=>b.actions.complete(key,{phase:'failed',task:second.task,details:{lostMemory:true,resumed:false}})
  if(path==='refus'){
    // Reproduire le reçu d'admission sans tâche.
    b.s.run("UPDATE jobs SET phase='emitted',task=NULL,child=NULL,remoteId=NULL WHERE key=?",key)
  }
  if(cut==='pendant'){
    const progress=b.s.progress.bind(b.s)
    b.s.progress=(...args)=>{progress(...args);throw Error('coupure simulée')}
    assert.throws(settle,/coupure simulée/)
  }else{
    settle()
    settle()
  }
  b.s.close()
  const reopened=new Store(file)
  t.after(()=>reopened.close())
  assert.equal(reopened.getThread(b.f.id).draft.text,'Troisième')
  const rows=reopened.waiting.list(b.f.id),job=reopened.job(key)
  if(cut==='pendant'){
    assert.equal(rows.length,0)
    assert.equal(job.phase,path==='refus'?'unknown':'working')
    assert.equal(job.details.replacementKey,undefined)
  }else{
    assert.equal(rows.length,1)
    assert.equal(rows[0].id,job.details.replacementKey)
    assert.equal(rows[0].next_choice.retryOf,key)
    assert.equal(rows[0].text,'Second')
    assert.equal(job.phase,path==='refus'?'refused':'failed')
    const actions=new Actions({store:reopened,bridge:b.actions.bridge,workspace:b.actions.workspace,emit:()=>{}})
    const count=b.started().length
    actions.resumeWaiting()
    actions.resumeWaiting()
    await until(()=>reopened.job(rows[0].id)?.phase==='working')
    assert.equal(b.started().length,count+1)
    assert.equal(reopened.getThread(b.f.id).draft.text,'Troisième')
    assert.equal(reopened.waiting.list(b.f.id).length,0)
    assert.equal(reopened.job(key).details.replacementKey,rows[0].id)
  }
})

test('un reçu tardif contradictoire ne peut pas effacer une reprise déjà confirmée',async t=>{
  const b=bench(t),first=await b.send('Premier')
  await b.finish(first)
  b.sim.extra={session_resumed:true}
  const job=await b.send('Une seule action')
  b.sim.extra={status:'failed',error:'resume_session_missing',session_resumed:false}
  for(let n=0;n<2;n++){
    await b.actions.inspect(job.key)
    assert.equal(b.s.job(job.key).phase,'unknown')
    assert.equal(b.s.job(job.key).details.resumed,true)
    assert.deepEqual(b.s.waiting.list(b.f.id),[])
  }
  assert.equal(b.started().length,2)
})

test('un échec sans référence de tâche ne suffit pas pour autoriser la reprise',async t=>{
  const b=bench(t),first=await b.send('Contexte')
  await b.finish(first)
  const call=b.actions.bridge.call
  b.actions.bridge.call=async(p,n,args)=>{
    const value=await call(p,n,args)
    return args.resume_task_id?{status:'failed',task_id:null,error:'resume_session_missing',session_resumed:false}:value
  }
  const j=await b.send('Engager')
  assert.equal(j.phase,'unknown')
  assert.equal(b.started().length,2)
})

test('reprise bornée en octets, début et fin lisibles sans exposer les détails des outils',async t=>{
  const b=bench(t,{resumable:false}),first=await b.send('Garder la consigne')
  b.s.recordJournal(b.s.job(first.key),{next:3,partial:true,events:[
    {type:'tool',seq:1,text:'SECRET_A',input:'SECRET_B',output:'SECRET_C'},
    {type:'tool',seq:2,text:'SECRET_D',failed:true}]})
  b.s.recordIntervention(first.key,{text:'Décision enregistrée',decision:'decline'})
  b.s.progress(first.key,'finished',{body:'OUVERTURE'+'é🚂'.repeat(22000)+'CONCLUSION'})
  const result=b.actions.sameAgentContext(b.s.getThread(b.f.id),4096)
  assert.ok(Buffer.byteLength(result)<=4096)
  assert.match(result,/OUVERTURE[\s\S]*CONCLUSION/)
  assert.match(result,/Garder la consigne/)
  assert.doesNotMatch(result,/SECRET_|\uFFFD/)
  const second=await b.send('SUITE')
  const task=b.started().at(-1)[1].task
  assert.ok(Buffer.byteLength(task)<=65536)
  assert.match(task,/SUITE$/)
  assert.match(task,/journal incomplet/i)
  assert.doesNotMatch(task,/SECRET_|\uFFFD/)
  assert.deepEqual(second.payload.coverage,{messages:2,older:false,shortened:1,tools:2,failed:1,accepted:0,declined:1,incomplete:true})
})

test('reprise de deux longs messages multioctets dans le budget exact',t=>{
  const {s,f,actions}=bench(t),key=randomUUID()
  s.begin({key,thread:f.id,kind:'mission',payload:{target:f.target},text:'甲'.repeat(8000)+' fin question',version:0})
  s.claim(key)
  s.progress(key,'finished',{body:'📦'.repeat(8000)+' fin réponse'})
  for(const room of [350,987,4000,40001]){
    const context=actions.sameAgentContext(s.getThread(f.id),room)
    assert.ok(Buffer.byteLength(context)<=room)
    assert.doesNotMatch(context,/\uFFFD/)
    if(room>=987)assert.match(context,/fin question[\s\S]*fin réponse/)
  }
})

test('un résultat arrivé pendant le changement de compte interdit tout nouveau départ',async t=>{
  const b=bench(t),first=await b.send('Ne pas faire deux fois')
  b.sim.extra={status:'suspended',quota_wait:{round:1,phase:'waiting',resumes_at:1798110000}}
  await b.actions.inspect(first.key)
  const call=b.actions.bridge.call
  b.actions.bridge.call=async(p,name,args)=>{
    if(name!=='bridget_task_cancel')return call(p,name,args)
    b.sim.extra={}
    b.sim.status='result_available'
    return {task_id:args.task_id,status:'result_available'}
  }
  await b.actions.intervene(first.key,'switch')
  await until(()=>b.s.job(first.key).phase==='finished')
  await b.actions.release(b.f.id)
  assert.equal(b.started().length,1)
  assert.equal(b.s.must('messages',b.s.job(first.key).result).body,'Fini')
  assert.equal(b.s.waiting.list(b.f.id).length,0)
  assert.ok(!b.s.job(first.key).details.replaced)
})

test('une passation refusée ne peut pas rouvrir la session antérieure',async t=>{
  const b=bench(t),first=await b.send('ANCIENNE_SESSION')
  await b.finish(first)
  const f=b.s.changeTarget(b.f.id,b.f.target,{},'')
  const key=randomUUID()
  b.s.begin({key,thread:f.id,kind:'mission',payload:{target:f.target,handoff:''},text:'REFUSEE',version:f.version})
  b.s.claim(key)
  b.s.progress(key,'refused',{details:{code:'invalid_arguments'}})
  await b.send('NOUVELLE_SESSION')
  const args=b.started().at(-1)[1]
  assert.equal(args.resume_task_id,undefined)
  assert.equal(args.task,'NOUVELLE_SESSION')
})

test('un extrait de passation choisi suit le nouveau destinataire sans reprendre le passé écarté',async t=>{
  const b=bench(t,{resumable:false}),first=await b.send('ANCIENNE_SESSION')
  await b.finish(first)
  b.s.changeTarget(b.f.id,b.f.target,{},'NE_GARDER_QUE_CECI')
  const second=await b.send('Question après passation')
  await b.finish(second)
  await b.send('Et ensuite')
  const task=b.started().at(-1)[1].task
  assert.match(task,/NE_GARDER_QUE_CECI[\s\S]*Question après passation/)
  assert.doesNotMatch(task,/ANCIENNE_SESSION/)
})

test('aucun départ silencieux sans historique quand le texte occupe tout le budget',async t=>{
  const b=bench(t,{resumable:false}),first=await b.send('Limite à conserver')
  await b.finish(first)
  const text='é'.repeat(32730)
  b.s.draft(b.f.id,b.s.getThread(b.f.id).version,{text,files:[]})
  await assert.rejects(b.send(text),/contexte|résumé/i)
  assert.equal(b.started().length,1)
  assert.equal(b.s.getThread(b.f.id).draft.text,text)
  assert.equal(b.s.waiting.list(b.f.id).length,0)
})

async function scheduledFixture(t,confirmed=true){
  const b=bench(t)
  const {s,f,actions}=b,p=s.must('projects',f.project)
  const owner=randomUUID(),receipt={profile:f.target,generation:0,address:randomUUID(),revision:1,archived:false}
  s.setPref('owner:'+p.identity,owner)
  const bridge=new Bridge({store:s,emit:()=>{}})
  bridge.call=async()=>receipt
  await bridge.syncAddresses(p)
  Object.assign(actions.bridge,{store:s,assert:q=>bridge.assert(q)})
  const {approvePersonalWake,admitPersonalWake}=await import('../main/personal-wake.mjs')
  const due=Math.floor(Date.now()/1000)
  const request={...receipt,schedule:randomUUID(),thread:f.id,due,label:'Relire le bilan'}
  const {stamp}=await approvePersonalWake(actions.bridge,p,request,()=>due-30)
  await admitPersonalWake(actions.bridge,p,{...request,stamp})
  if(confirmed)s.run('UPDATE profile_wake_grants SET confirmed=1 WHERE schedule=?',request.schedule)
  return {...b,id:request.schedule}
}

test('un rappel autorisé conserve le brouillon et ne lance qu’une mission en lecture seule',async t=>{
  const b=await scheduledFixture(t)
  const draft={text:'Question suivante',files:[],refs:[]}
  b.s.draft(b.f.id,b.s.getThread(b.f.id).version,draft)
  await b.actions.releaseNext(b.f.id,false)
  assert.equal(b.started().length,1)
  const [tool,args]=b.started()[0]
  assert.equal(tool,'bridget_auto_delegate')
  assert.equal(args.request_id,b.id)
  assert.equal(args.posture,'discovery')
  assert.equal(Object.hasOwn(args,'child_requests'),false)
  assert.equal(args.resume_on_limit,false)
  assert.equal(args.resume_task_id,undefined)
  assert.doesNotMatch(args.task,/Question suivante/)
  assert.equal(b.s.getThread(b.f.id).draft.text,draft.text)
  await b.actions.releaseNext(b.f.id,false)
  assert.equal(b.started().length,1)
})

test('une révocation pendant la préparation bloque aussi un départ forcé',async t=>{
  const b=await scheduledFixture(t)
  b.actions.workspace.head=async()=>{
    b.s.run('UPDATE profile_wake_grants SET revoked=1 WHERE schedule=?',b.id)
    return head
  }
  await b.actions.releaseNext(b.f.id,true)
  assert.equal(b.started().length,0)
  assert.equal(b.s.job(b.id),undefined)
  assert.match(b.s.waiting.one(b.id).note,/autorisation/)
})

test('le dernier contrôle du rappel précède la toute première écriture',async t=>{
  const b=await scheduledFixture(t)
  let written=false
  b.actions.bridge.call=async(_p,name,_args,beforeWrite)=>{
    assert.equal(name,'bridget_auto_delegate')
    b.s.run('UPDATE profile_wake_grants SET revoked=1 WHERE schedule=?',b.id)
    try{beforeWrite()}catch(error){throw Object.assign(error,{notWritten:true})}
    written=true
  }
  await b.actions.releaseNext(b.f.id,false)
  await until(()=>!b.actions.running.size)
  assert.equal(written,false)
  assert.equal(b.s.job(b.id).phase,'refused')
  assert.equal(b.s.waiting.list(b.f.id).length,0)
})

test('une confirmation perdue ne peut lancer le rappel, même sur départ forcé',async t=>{
  const b=await scheduledFixture(t,false)
  for(const force of [false,true])await b.actions.releaseNext(b.f.id,force)
  assert.equal(b.started().length,0)
  assert.equal(b.s.waiting.one(b.id).state,'held')
  assert.equal(b.s.job(b.id),undefined)
})

for(const failure of ['catalogue','liaison','activité']){
  test('362 - la session en attente est préservée si la reprise échoue avant le départ, '+failure,async t=>{
    const b=bench(t),first=await b.send('Un')
    await b.finish(first);b.sim.guard=true
    const bridge=b.actions.bridge
    if(failure==='catalogue')bridge.catalogue=async()=>{throw Error('catalogue indisponible')}
    if(failure==='liaison')bridge.session=async()=>{throw Error('liaison indisponible')}
    if(failure==='activité')bridge.session=async()=>{b.sim.status='working';b.sim.awake=true}
    await assert.rejects(b.send('Deux'),/catalogue|liaison|session|activité/i)
    assert.ok(!b.calls.some(c=>['bridget_task_cancel','desktop_release_idle'].includes(c[0])))
    assert.equal(b.started().length,1)
  })
}

for(const incident of ['reçu absent','mauvaise ronde','mauvaise mission','brouillon modifié','arrêt déjà confirmé']){
  test('362 - contrôle de la fin de session avant reprise, '+incident,async t=>{
    const b=bench(t),first=await b.send('Un')
    await b.finish(first)
    b.sim.guard=true
    const bridge=b.actions.bridge,send=bridge.call
    let releases=0
    bridge.session=async()=>{
      if(incident==='arrêt déjà confirmé')b.sim.guard=false
    }
    bridge.call=async(p,name,args,check)=>{
      if(name!=='desktop_release_idle')return send(p,name,args)
      if(incident==='brouillon modifié')b.s.draft(b.f.id,b.s.getThread(b.f.id).version,{text:'Autre saisie',files:[]})
      check()
      releases++
      if(incident==='reçu absent')throw Error('reçu absent')
      return {task_id:incident==='mauvaise mission'?randomUUID():args.task_id,
        round:incident==='mauvaise ronde'?7:8,released:true}
    }
    if(incident==='arrêt déjà confirmé'){
      await b.send('Deux')
      assert.equal(b.started()[1][1].resume_task_id,s_task(b,first))
      assert.equal(releases,0)
    }else{
      await assert.rejects(b.send('Deux'))
      assert.equal(b.started().length,1)
      assert.equal(releases,incident==='brouillon modifié'?0:1)
      if(!releases)assert.equal(b.s.getThread(b.f.id).draft.text,'Autre saisie')
    }
    assert.ok(!b.calls.some(c=>c[0]==='bridget_task_cancel'))
  })
}

test('362 - une présence non confirmée ne permet ni libération ni nouveau départ',async t=>{
  const b=bench(t),first=await b.send('Un')
  await b.finish(first)
  b.sim.guard=true
  b.sim.extra={continuation:{status:'unconfirmed',code:'local_child_unconfirmed'}}
  await assert.rejects(b.send('Deux'),/session/i)
  assert.ok(!b.calls.some(c=>['bridget_task_cancel','desktop_release_idle'].includes(c[0])))
  assert.equal(b.started().length,1)
})

test('362 - retirer un rappel en attente ferme son autorisation et conserve son reçu',async t=>{
  const {profileReminders,assertWakeDeparture}=await import('../main/personal-wake.mjs')
  for(const confirmed of [false,true]){
    const b=await scheduledFixture(t,confirmed)
    const row=b.s.waiting.one(b.id),p=b.s.must('projects',b.f.project)
    b.s.waiting.remove(b.id)
    assert.equal(b.s.waiting.list(b.f.id).length,0)
    const saved=b.s.one('SELECT revoked,confirmed FROM profile_wake_grants WHERE schedule=?',b.id)
    assert.equal(saved.confirmed,Number(confirmed))
    assert.equal(saved.revoked,1)
    assert.equal(profileReminders(b.s,b.f.target)[0].state,'revoked')
    assert.throws(()=>assertWakeDeparture(b.actions.bridge,p,row))
    await b.actions.releaseNext(b.f.id,true)
    assert.equal(b.started().length,0)
  }
})

test('362 - après dix minutes le rappel expiré quitte la file et le profil le dit',async t=>{
  const {profileReminders,wakeReader}=await import('../main/personal-wake.mjs')
  const b=await scheduledFixture(t)
  const {due}=b.s.one('SELECT due FROM profile_wake_grants WHERE schedule=?',b.id)
  const scan=wakeReader({store:b.s,bridge:b.actions.bridge,actions:{emit(){},release(){}}},()=>(due+600)*1000)
  assert.equal(profileReminders(b.s,b.f.target,due+599)[0].state,'queued')
  scan([])
  assert.equal(b.s.waiting.list(b.f.id).length,0)
  assert.equal(profileReminders(b.s,b.f.target,due+600)[0].state,'expired')
  assert.equal(b.started().length,0)
})

test('362 - un échec du retrait conserve la file et le reçu du rappel',async t=>{
  const b=await scheduledFixture(t)
  b.s.db.exec("CREATE TRIGGER refus_retrait BEFORE DELETE ON waiting BEGIN SELECT RAISE(ABORT,'Test de retrait'); END;")
  assert.throws(()=>b.s.waiting.remove(b.id),/Test de retrait/)
  assert.equal(b.s.waiting.one(b.id).state,'held')
  assert.equal(b.s.one('SELECT revoked FROM profile_wake_grants WHERE schedule=?',b.id).revoked,0)
})

test('duree363 cent demandes franchissent la huitième ronde sans perte ni annulation',async t=>{
  const b=bench(t)
  for(let i=0;i<100;i++){
    b.sim.guard=i>0&&i%8===0
    b.sim.awake=i>0&&!b.sim.guard
    const j=await b.send('Demande numéro '+(i+1))
    await b.finish(j)
    const [call,args]=b.started()[i]
    assert.equal(call,i%8?'bridget_task_continue':'bridget_auto_delegate')
    if(i%8===0)assert.equal(args.reply_timeout,0)
    if(i>0&&i%8===0)assert.equal(args.resume_task_id,b.s.job(b.started()[i-1][1].request_id).task)
  }
  assert.equal(new Set(b.started().map(([,args])=>args.request_id)).size,100)
  assert.equal(b.started().length,100)
  assert.equal(b.calls.filter(([name])=>name==='desktop_release_idle').length,12)
  assert.ok(!b.calls.some(([name])=>name==='bridget_task_cancel'))
  const messages=b.s.all("SELECT body FROM messages WHERE thread=? AND role='user' ORDER BY id",b.f.id)
  assert.deepEqual(messages.map(m=>m.body),Array.from({length:100},(_,i)=>'Demande numéro '+(i+1)))
})

test('service363 Fast choisi en cours de travail attend son tour et ne modifie pas la demande active',async t=>{
  const b=bench(t)
  const opts={model:'alpha',engine:'codex',effort:'high'}
  const change=service=>b.s.changeTarget(b.f.id,b.f.target,{...opts,service},null)
  b.actions.bridge.catalogue=async()=>[{...opts,machine:localHost,efforts:['high'],services:['priority']}]
  change('')
  const first=await b.send('En Standard')
  await until(()=>b.s.job(first.key)?.phase==='working')
  change('priority')
  await b.send('Ensuite en Fast')
  const [held]=b.s.waiting.list(b.f.id)
  assert.equal(held.next_choice.after,first.key)
  assert.equal(b.started().length,1)
  assert.equal(b.started()[0][1].service_tier,undefined)
  await b.finish(first)
  await until(()=>b.started().length===2)
  const [call,args]=b.started()[1]
  assert.equal(call,'bridget_auto_delegate')
  assert.equal(args.service_tier,'priority')
  assert.equal(args.model,opts.model)
  assert.equal(args.effort,opts.effort)
  assert.ok(!b.calls.some(([name])=>name==='bridget_task_cancel'))
})

async function oldConversation(t,change=()=>{}){
  const b=bench(t),first=await b.send('Ancienne consigne')
  await b.finish(first)
  const payload=b.s.job(first.key).payload
  payload.args.reply_timeout=3600
  delete payload.durationOrigin
  change(payload)
  b.s.run('UPDATE jobs SET payload=? WHERE key=?',JSON.stringify(payload),first.key)
  b.actions.bridge.authorize=async()=>({resumable:true,desktopDuration:true})
  b.sim.awake=true
  return {b,first}
}
test('duree363 ancien défaut du Bureau attesté par la demande de départ, même après deux tours',async t=>{
  const {b,first}=await oldConversation(t)
  for(const text of ['Nouvelle consigne','Suite']){
    const next=await b.send(text)
    const [call,args]=b.started().at(-1)
    assert.equal(call,'bridget_task_continue')
    assert.equal(args.desktop_default_request,first.key)
    assert.equal(args.task_id,s_task(b,first))
    assert.equal(args.task,text)
    await b.finish(next)
  }
  assert.equal(b.s.job(first.key).payload.args.reply_timeout,3600)
  assert.equal(b.started().length,3)
})
for(const [kind,change] of [
  ['heure choisie',p=>{p.durationOrigin='explicit'}],
  ['durée différente',p=>{p.args.reply_timeout=7200}],
  ['origine différente',p=>{p.args.request_id=randomUUID()}],
  ['ancienne garde inconnue',p=>{delete p.args.keep_alive_secs}],
  ['réveil',p=>{p.personalWake='ancien'}],
  ['clé non reconnue',p=>{p.args.custom_deadline=3600}]
])test('duree363 aucune conversion sans preuve, '+kind,async t=>{
  const {b}=await oldConversation(t,change)
  await b.send('Suite')
  const [call,args]=b.started().at(-1)
  assert.equal(call,'bridget_task_continue')
  assert.equal(Object.hasOwn(args,'desktop_default_request'),false)
})
test('duree363 ancien maître sans prise en charge garde la nouvelle demande avant émission',async t=>{
  const {b}=await oldConversation(t)
  b.actions.bridge.authorize=async()=>({resumable:true})
  await assert.rejects(b.send('À garder'),/mise à jour/i)
  assert.equal(b.started().length,1)
  assert.equal(b.calls.some(([name])=>name==='desktop_release_idle'||name==='bridget_task_cancel'),false)
})

test('service363 réveil en Fast sur le seul compte choisi, sans redemander le modèle enregistré',async t=>{
  const b=bench(t)
  const choice={engine:'codex',model:'gpt-6.3-astra',account:'compte-principal',service:'priority',effort:'high'}
  const row={...choice,machine:localHost,tier:'S',efforts:['high'],services:['priority']}
  const other={...row,account:'compte-secondaire'}
  b.s.changeTarget(b.f.id,b.f.target,choice,null)
  b.actions.bridge.catalogue=async()=>[other,row]
  const first=await b.send('Premier échange')
  await b.finish(first)
  b.actions.bridge.catalogue=async()=>[other,{...row,exhausted:true}]
  await assert.rejects(b.send('Avant recharge'),/Quota épuisé/)
  assert.equal(b.started().length,1)
  b.actions.bridge.catalogue=async()=>[other,row]
  const second=await b.send('Après recharge')
  assert.equal(b.started().length,2)
  assert.equal(b.started()[1][1].resume_task_id,s_task(b,first))
  for(const [name,args] of b.started()){
    assert.equal(name,'bridget_auto_delegate')
    assert.equal(args.pin.strict,true)
    assert.equal(args.pin.model,choice.model)
    assert.equal(args.model,choice.model)
    assert.equal(args.connection_id,choice.account)
    assert.equal(args.service_tier,choice.service)
    assert.equal(args.effort,choice.effort)
    assert.equal(args.reply_timeout,0)
  }
  await b.finish(second)
})

test('la remise vérifie toute la file sans charger le texte des cent messages suivants',async t=>{
  const {s,f,actions,started}=bench(t)
  const insert=s.db.prepare('INSERT INTO waiting (id,thread,target,text,position,created) VALUES(?,?,?,?,?,?)')
  const ids=Array.from({length:101},()=>randomUUID())
  for(const [i,id] of ids.entries())insert.run(id,f.id,f.target,'Texte '+i,i,Date.now())
  s.waiting.mark(ids.at(-1),'unknown','Réception à contrôler')
  const list=s.waiting.list.bind(s.waiting)
  let read=0
  s.waiting.list=thread=>{
    const rows=list(thread)
    read+=rows.length
    return rows
  }
  s.waiting.capacity=()=>100
  assert.equal(s.waiting.full(f.id),true)
  await actions.releaseNext(f.id)
  assert.equal(started().length,0)
  assert.equal(read,0,'aucun chargement intégral pour vérifier le seuil ou le départ')
  assert.equal(s.waiting.first(f.id).id,ids[0])
  assert.equal(s.waiting.busy(f.id,ids.at(-1)),false)
  assert.equal(s.waiting.busy(f.id,ids[0]),true)
  assert.deepEqual(list(f.id).map(r=>r.id),ids)
})

test('363 - une autre page peut passer en tête sans déplacer un autre fil',t=>{
  const {s,f}=bench(t)
  const add=(thread,text)=>s.waiting.add({thread:thread.id,target:thread.target,text})
  const other=s.newThread(f.agent,'Séparé')
  const untouched=add(other,'Autre conversation')
  const ids=Array.from({length:42},(_,i)=>add(f,'En attente '+i).id)
  const last=s.waiting.page(f.id,40)
  assert.equal(last.waitingPage.first,ids[0])
  assert.deepEqual(last.waiting.map(r=>r.id),ids.slice(40))
  s.waiting.move(last.waiting[1].id,last.waitingPage.first)
  ids.unshift(ids.pop())
  assert.equal(s.waiting.first(f.id).id,ids[0])
  s.run('UPDATE waiting SET position=30 WHERE id=?',ids[4])
  s.waiting.move(ids[11],ids[4])
  ids.splice(4,0,...ids.splice(11,1))
  assert.throws(()=>s.waiting.move(ids[0],untouched.id),/position/)
  s.waiting.move(ids[0])
  ids.push(ids.shift())
  assert.deepEqual(s.waiting.list(f.id).map(r=>r.id),ids)
  assert.deepEqual(s.waiting.list(other.id),[untouched])
})

for(const awake of [true,false]){
  test('363 - une consigne à la limite préserve la mission '+(awake?'éveillée':'endormie')+' et son brouillon en cas de dépassement',async t=>{
    const b=bench(t),first=await b.send('Calcul initial')
    await b.finish(first)
    b.sim.awake=awake
    const exact='🌍'.repeat(16384)
    const draft=text=>b.s.draft(b.f.id,b.s.getThread(b.f.id).version,{text,files:[]})
    draft(exact+'a')
    await assert.rejects(b.send(exact+'a'),/64 Kio.*1 octet\./)
    assert.equal(b.s.getThread(b.f.id).draft.text,exact+'a')
    assert.equal(b.started().length,1)
    assert.equal(b.s.job(first.key).phase,'finished')
    draft(exact)
    await b.send(exact)
    assert.equal(b.started().length,2)
    const [action,args]=b.started()[1]
    assert.equal(action,awake?'bridget_task_continue':'bridget_auto_delegate')
    assert.equal(awake?args.task_id:args.resume_task_id,s_task(b,first))
    assert.equal(args.task,exact)
  })
}

for(const incident of ['compatible','local disponible','indisponible','non associé','service expiré'])test(
  'reprise avec capture sur plusieurs postes, poste initial '+incident,async t=>{
    const b=bench(t),remote='atelier',copies=[]
    const options={engine:'codex',model:'gpt-6.3-astra',service:'priority',effort:'high'}
    b.s.changeTarget(b.f.id,b.f.target,options,null)
    const model=machine=>({machine,engine:options.engine,model:options.model,services:['priority'],efforts:['high'],fresh:true})
    b.sim.extra={machine_id:remote}
    let retry=false
    b.actions.bridge.catalogue=async()=>[model('autre'),model('troisième'),
      ...(incident==='local disponible'?[model(localHost)]:[]),
      {...model(remote),disabled:retry&&incident==='indisponible',stale:true,fresh:!retry||incident!=='service expiré'}]
    b.actions.workspace.delivery={paired:machine=>!(retry&&machine===remote&&incident==='non associé')}
    const first=await b.send('Premier échange')
    b.sim.status='cancelled'
    await b.actions.inspect(first.key)
    const files=[{id:randomUUID(),name:'capture.png'}]
    b.s.draft(b.f.id,b.s.getThread(b.f.id).version,{text:'Voir la capture',files})
    b.actions.workspace.content=async(_p,entries)=>entries.map(source=>({source}))
    b.actions.workspace.deliverParts=async(parts,host,permitted)=>{
      assert.ok(permitted())
      assert.deepEqual(parts.map(p=>p.source),files)
      copies.push(host)
      parts[0].reference={nom:'capture.png',chemin:'/copie/capture.png',octets:30}
    }
    const call=b.actions.bridge.call
    b.actions.bridge.call=async(p,n,args)=>{
      if(args.resume_task_id)retry=true
      return call(p,n,args)
    }
    b.sim.refuse='resume_capability_unavailable'
    const refused=await b.send('Voir la capture')
    await until(()=>b.started().length>2||b.s.waiting.list(b.f.id)[0]?.note)
    const rows=b.s.waiting.list(b.f.id)
    if(!['compatible','local disponible'].includes(incident)){
      assert.deepEqual(copies,[remote])
      assert.equal(b.started().length,2)
      assert.equal(rows[0].next_choice.retryOf,refused.key)
      assert.deepEqual(rows[0].files,files)
      return
    }
    assert.deepEqual(copies,[remote,remote],rows[0]?.note)
    assert.equal(rows.length,0)
    assert.equal(b.started().length,3)
    const args=b.started()[2][1]
    assert.equal(args.machine_id,remote)
    assert.equal(args.model,options.model)
    assert.equal(args.service_tier,options.service)
    assert.equal(args.resume_task_id,undefined)
    assert.equal(args.request_id,b.s.job(refused.key).details.replacementKey)
  })

async function pendingSession(t){
  const b=bench(t),first=await b.send('Un')
  await b.finish(first)
  b.sim.extra={round:8,continuation:{status:'closed',code:'keep_alive_ended'},factual_summary:{stop_confirmed:false}}
  const key=randomUUID()
  b.s.draft(b.f.id,b.s.getThread(b.f.id).version,{text:'Recontacte ton collègue',files:[]})
  const request={key,thread:b.f.id,target:b.f.target,text:'Recontacte ton collègue',version:b.s.getThread(b.f.id).version}
  const receipt=await b.actions.submit(request)
  assert.equal(receipt.waiting,key)
  assert.equal(b.s.getThread(b.f.id).draft.text,'')
  assert.equal(b.s.waiting.first(b.f.id).text,request.text)
  assert.equal(b.started().length,1)
  return {...b,key,first,request}
}
test('une ronde close encore occupée reçoit une seule suite après arrêt confirmé',async t=>{
  const b=await pendingSession(t)
  await until(()=>b.calls.filter(([name])=>name==='bridget_task_status').length>5)
  assert.equal(b.started().length,1)
  assert.ok(!b.calls.some(([name])=>['desktop_release_idle','bridget_task_cancel'].includes(name)))
  b.sim.extra.factual_summary.stop_confirmed=true
  await until(()=>b.started().length===2)
  assert.equal(b.started()[1][1].resume_task_id,b.first.task)
  assert.equal(b.s.waiting.list(b.f.id).length,0)
  assert.equal(b.started()[1][1].request_id,b.key)
})
test('un retrait de la file pendant la fermeture interdit le départ',async t=>{
  const b=await pendingSession(t)
  b.s.waiting.remove(b.key)
  b.sim.extra.factual_summary.stop_confirmed=true
  await b.actions.release(b.f.id)
  assert.equal(b.started().length,1)
})
test('une reprise de la file refuse une identité différente même après arrêt',async t=>{
  const b=await pendingSession(t)
  b.sim.extra.child_agent_id=randomUUID()
  b.sim.extra.factual_summary.stop_confirmed=true
  b.actions.resumeWaiting()
  await until(()=>b.s.waiting.first(b.f.id)?.note)
  assert.equal(b.started().length,1)
  assert.equal(b.s.waiting.first(b.f.id).text,b.request.text)
})
test('Envoyer maintenant confirme la file si la session précédente travaille encore',async t=>{
  const b=await pendingSession(t)
  b.actions.pause=10000
  const expected={thread:b.f.id,target:b.f.target,text:b.request.text,control:null,recipient:b.actions.deliveryChoice(b.f.id)}
  const result=await b.actions.held({id:b.key,operation:'now',expected},{fromClient:true})
  assert.deepEqual(result,{waitingForSession:true})
  assert.equal(b.s.waiting.first(b.f.id).state,'held')
  assert.equal(b.started().length,1)
  b.sim.extra.factual_summary.stop_confirmed=true
  await b.actions.release(b.f.id)
  assert.equal(b.started().length,2)
  assert.equal(b.started()[1][1].request_id,b.key)
})

for(const status of ['cancelled','result_available'])test('branche changée après arrêt confirmé, nouvelle demande isolée avec le contexte du fil ('+status+')',async t=>{
  const b=bench(t)
  b.s.setPref('prefs',{...b.s.pref('prefs'),runtime:{access:'edit'}})
  const first=await b.send('Le repère est une rose')
  await b.finish(first)
  b.sim.awake=true
  const second=await b.send('Vérifier la façade')
  b.sim.status=status
  b.sim.awake=false
  const git={strategy:'worktree',head_on_branch:false,report_status:'observed'}
  b.sim.extra={factual_summary:{stop_confirmed:true,git}}
  await b.actions.inspect(second.key)
  await until(()=>b.s.job(second.key).phase===(status==='cancelled'?'cancelled':'finished'))
  b.actions.bridge.catalogue=async()=>[{machine:localHost}]
  const third=await b.send('Reprendre les mesures')
  assert.equal(b.started().length,3)
  const [call,args]=b.started()[2]
  assert.equal(call,'bridget_auto_delegate')
  assert.equal(args.resume_task_id,undefined)
  assert.equal(args.workspace.strategy,'worktree')
  assert.match(args.task,/une rose/)
  assert.equal(args.task.split('Reprendre les mesures').length,2)
  assert.equal(third.payload.target,b.f.target)
  assert.equal(b.s.waiting.list(b.f.id).length,0)
})
test('un simple avertissement écrit ne décide pas du changement de dossier',async t=>{
  const b=bench(t),first=await b.send('Début')
  await b.finish(first)
  b.sim.extra={factual_summary:{stop_confirmed:true,lines:['Alertes : HEAD n’est plus sur la branche attendue du worktree']}}
  await b.send('Suite')
  assert.equal(b.started()[1][1].resume_task_id,s_task(b,first))
})
test('refus de dossier attesté sur une reprise, brouillon intact et aucun renvoi implicite',async t=>{
  const b=bench(t)
  b.s.setPref('prefs',{...b.s.pref('prefs'),runtime:{access:'edit'}})
  const first=await b.send('Conserver la vue du port')
  await b.finish(first)
  const read=b.actions.bridge.call
  let refusals=0
  b.actions.bridge.call=async(p,name,args)=>{
    if(name==='bridget_auto_delegate'&&args.resume_task_id){
      refusals++
      throw Object.assign(Error('Reprise refusée'),{code:'native_delegation_refused',refusal:'workspace_path_unsafe',admission:'refused'})
    }
    return read(p,name,args)
  }
  const rejected=await b.send('Deuxième demande')
  const live=b.s.job(rejected.key)
  assert.equal(live.phase,'refused')
  assert.equal(live.details.resumeBlocked,true)
  b.s.draft(b.f.id,b.s.getThread(b.f.id).version,{text:'Autre demande',files:[]})
  await b.actions.inspect(rejected.key)
  assert.equal(b.s.getThread(b.f.id).draft.text,'Autre demande')
  assert.equal(b.s.waiting.list(b.f.id).length,0)
  assert.equal(b.started().length,1)
  b.actions.bridge.catalogue=async()=>[{machine:localHost}]
  await b.send('Autre demande')
  assert.equal(refusals,1)
  assert.equal(b.started().length,2)
  const args=b.started()[1][1]
  assert.equal(args.workspace.strategy,'worktree')
  assert.equal(args.resume_task_id,undefined)
  assert.match(args.task,/vue du port/)
  assert.doesNotMatch(args.task,/Deuxième demande/)
})
test('branche changée pendant la fermeture, départ unique de la consigne en file après arrêt',async t=>{
  const b=await pendingSession(t)
  b.sim.extra.workspace={strategy:'worktree',head_on_branch:false}
  await until(()=>b.calls.filter(([name])=>name==='bridget_task_status').length>5)
  assert.equal(b.started().length,1)
  b.sim.extra.factual_summary.stop_confirmed=true
  await until(()=>b.started().length===2)
  const args=b.started()[1][1]
  assert.equal(args.resume_task_id,undefined)
  assert.equal(args.workspace.strategy,'worktree')
  assert.equal(args.request_id,b.key)
  assert.equal(b.s.waiting.list(b.f.id).length,0)
})
test('un rapport de branche ne force pas l’arrêt d’une session encore disponible',async t=>{
  const b=bench(t),first=await b.send('Début')
  await b.finish(first)
  b.sim.awake=true
  b.sim.extra={workspace:{strategy:'worktree',head_on_branch:false}}
  await b.send('Suite')
  const [call,args]=b.started()[1]
  assert.equal(call,'bridget_task_continue')
  assert.equal(args.task_id,s_task(b,first))
})

async function uncertainSession(t,code='remote_execution_unconfirmed',options){
  const b=bench(t,options)
  b.sim.extra={round:3}
  const first=await b.send('Un')
  await b.finish(first)
  b.sim.guard=true
  b.sim.extra={round:3,continuation:{status:'unconfirmed',code},factual_summary:{stop_confirmed:false}}
  const key=randomUUID(),text='Suite après vérification'
  b.s.draft(b.f.id,b.s.getThread(b.f.id).version,{text,files:[]})
  const request={key,thread:b.f.id,target:b.f.target,text,version:b.s.getThread(b.f.id).version}
  const receipt=await b.actions.submit(request)
  assert.equal(receipt.waiting,key)
  assert.equal(b.s.waiting.first(b.f.id).text,text)
  assert.equal(b.s.getThread(b.f.id).draft.text,'')
  assert.equal(b.started().length,1)
  return {...b,first,key}
}
for(const code of ['remote_execution_unconfirmed','local_child_unconfirmed','continuation_state_unavailable']){
  test('présence tardive, la même ronde reçoit le message une seule fois '+code,async t=>{
    const b=await uncertainSession(t,code)
    await until(()=>b.calls.filter(([name])=>name==='bridget_task_status').length>5)
    b.sim.awake=true
    b.sim.extra={round:3,continuation:{status:'eligible',code:'continuation_requires_recheck'}}
    b.actions.resumeWaiting()
    await until(()=>b.started().length===2)
    assert.equal(b.started()[1][0],'bridget_task_continue')
    assert.equal(b.started()[1][1].request_id,b.key)
    assert.equal(b.started()[1][1].task_id,b.first.task)
    assert.equal(b.s.waiting.list(b.f.id).length,0)
    assert.ok(!b.calls.some(([name])=>['desktop_release_idle','bridget_task_cancel'].includes(name)))
  })
}
for(const change of [{round:4},{child_agent_id:randomUUID()}]){
  test('présence tardive, la reprise refuse un changement de '+Object.keys(change)[0],async t=>{
    const b=await uncertainSession(t)
    b.sim.awake=true
    b.sim.extra={round:3,...change}
    await until(()=>b.s.waiting.first(b.f.id)?.note)
    assert.equal(b.started().length,1)
    assert.equal(b.s.waiting.first(b.f.id).id,b.key)
  })
}
test('après redémarrage, attendre la preuve d’arrêt puis rouvrir une seule fois la conversation',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'bridget-garde-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const file=join(dir,'desktop.db')
  const b=await uncertainSession(t,'remote_execution_unconfirmed',{file})
  b.s.close()
  const store=new Store(file)
  t.after(()=>store.close())
  const actions=new Actions({store,bridge:b.actions.bridge,workspace:b.actions.workspace,emit:()=>{}})
  actions.pause=2
  const before=b.calls.length
  actions.resumeWaiting()
  await until(()=>b.calls.slice(before).filter(([name])=>name==='bridget_task_status').length>=2)
  assert.equal(b.started().length,1)
  b.sim.guard=false
  b.sim.extra={round:3,factual_summary:{stop_confirmed:true}}
  actions.resumeWaiting()
  actions.resumeWaiting()
  await until(()=>store.job(b.key)?.phase==='working')
  assert.equal(b.started().length,2)
  assert.equal(b.started()[1][1].resume_task_id,b.first.task)
  assert.equal(b.started()[1][1].request_id,b.key)
  assert.equal(store.waiting.list(b.f.id).length,0)
})

test('départ direct : le contrôle du dernier tour passe avant le suivi et recouvre les droits',async t=>{
  const b=bench(t),first=await b.send('Un')
  await b.finish(first)
  b.sim.awake=true
  b.s.setPref('reprise',true)
  const {bridge,workspace}=b.actions
  const checks=[],calls=[]
  const call=bridge.call
  bridge.call=async(p,name,args,before,urgent)=>{
    if(name==='bridget_task_status')checks.push([args.task_id,urgent])
    return call(p,name,args,before)
  }
  bridge.catalogue=async()=>{calls.push('catalogue');return []}
  workspace.head=async()=>{calls.push('head');return head}
  let grant
  bridge.authorize=()=>new Promise(resolve=>{grant=resolve})
  const pending=b.send('Deux')
  await until(()=>grant)
  const before=checks.slice(),starts=b.started().length
  grant({resumable:true})
  await pending
  assert.deepEqual(before,[[first.task,true]])
  assert.equal(starts,1)
  assert.deepEqual(calls,[])
  assert.equal(checks.length,1)
  assert.equal(b.started().at(-1)[0],'bridget_task_continue')
})
test('un refus de droits gagne même si la lecture du tour échoue',async t=>{
  const b=bench(t),first=await b.send('Un')
  await b.finish(first)
  b.s.setPref('reprise',true)
  b.actions.bridge.authorize=async()=>{throw Error('droits refusés')}
  b.actions.bridge.call=async()=>{throw Error('lecture refusée')}
  await assert.rejects(b.send('Deux'),/droits refusés/)
  assert.equal(b.started().length,1)
})
test('une lecture anticipée d’un autre tour exige un contrôle frais avant de continuer',async t=>{
  const b=bench(t),first=await b.send('Un')
  await b.finish(first)
  b.s.setPref('reprise',true)
  const {bridge}=b.actions,call=bridge.call
  let reads=0
  bridge.call=async(p,name,args)=>{
    const value=await call(p,name,args)
    if(name==='bridget_task_status'&&++reads===1)return {...value,round:99,continuable:true}
    return value
  }
  await b.send('Deux')
  assert.equal(reads,2)
  assert.equal(b.started().at(-1)[0],'bridget_auto_delegate')
  assert.equal(b.started().at(-1)[1].resume_task_id,first.task)
})

for(const incident of ['aucun','avant arrêt','sans reçu','autre agent','autre tour','reçu remplacé']){
  test('nouveau message pendant la confirmation de l’arrêt : '+incident,async t=>{
    const b=bench(t)
    b.sim.extra={round:1}
    const first=await b.send('Un'),pref='action:'+first.key+':cancel'
    const receipt={action:'bridget_task_cancel',stage:'received',value:{task_id:first.task,
      child_agent_id:first.child,round:1,status:'cancelling'}}
    const received=structuredClone(receipt)
    if(incident==='sans reçu')received.stage='emitted'
    if(incident==='autre agent')received.value.child_agent_id=randomUUID()
    if(incident==='autre tour')received.value.round=2
    if(incident!=='avant arrêt')b.s.setPref(pref,received)
    await b.send('Deux')
    const row=b.s.waiting.first(b.f.id)
    assert.ok(row)
    assert.equal(b.started().length,1)
    if(incident==='reçu remplacé')receipt.value.child_agent_id=randomUUID()
    b.s.setPref(pref,receipt)
    b.sim.status='cancelled'
    await b.actions.inspect(first.key)
    await until(()=>b.s.job(first.key).phase==='cancelled')
    await b.actions.releaseNext(b.f.id,false)
    if(incident==='aucun'){
      await until(()=>b.started().length===2)
      assert.equal(b.started()[1][1].resume_task_id,first.task)
      assert.equal(b.started()[1][1].request_id,row.id)
      await b.actions.releaseNext(b.f.id,false)
      assert.equal(b.started().length,2)
      assert.equal(b.s.waiting.has(b.f.id),false)
    }else{
      assert.equal(b.started().length,1)
      assert.equal(b.s.waiting.first(b.f.id).id,row.id)
    }
  })
}
test('arrêt confirmé pendant la lecture de la file, une seule reprise sans second clic',async t=>{
  const b=bench(t)
  b.sim.extra={round:1}
  const first=await b.send('Un')
  b.s.setPref('action:'+first.key+':cancel',{action:'bridget_task_cancel',stage:'received',
    value:{task_id:first.task,child_agent_id:first.child,round:1,status:'cancelling'}})
  let resume
  b.actions.queueCheck=()=>new Promise(resolve=>{resume=resolve})
  const pending=b.send('Deux')
  await until(()=>resume)
  b.sim.status='cancelled'
  await b.actions.inspect(first.key)
  await until(()=>b.s.job(first.key).phase==='cancelled')
  resume(null)
  await pending
  await until(()=>b.started().length===2)
  assert.equal(b.started()[1][1].resume_task_id,first.task)
  assert.equal(b.s.waiting.has(b.f.id),false)
})

test('un arrêt en transit attend le reçu du même tour avant de libérer le nouvel envoi',async t=>{
  const b=bench(t)
  b.sim.extra={round:1}
  const first=await b.send('Un')
  const call=b.actions.bridge.call
  let confirm
  b.actions.bridge.call=(p,name,args)=>name==='bridget_task_cancel'?
    new Promise(resolve=>{confirm=()=>resolve({task_id:first.task,child_agent_id:first.child,round:1,status:'cancelled'})}):
    call(p,name,args)
  const stop=b.actions.intervene(first.key,'cancel')
  await until(()=>confirm)
  await b.send('Deux')
  const row=b.s.waiting.first(b.f.id)
  b.sim.status='cancelled'
  await b.actions.inspect(first.key)
  await b.actions.releaseNext(b.f.id,false)
  assert.equal(b.started().length,1)
  assert.equal(b.s.waiting.first(b.f.id).note,'')
  confirm()
  await stop
  await until(()=>b.started().length===2)
  assert.equal(b.started()[1][1].request_id,row.id)
  assert.equal(b.s.waiting.has(b.f.id),false)
})

test('une saisie pendant le contrôle initial de l’arrêt ne guide pas le travail abandonné',async t=>{
  const b=bench(t)
  b.sim.extra={round:1}
  const first=await b.send('Un')
  const call=b.actions.bridge.call
  let proceed
  b.actions.bridge.call=async(p,name,args)=>{
    if(name==='bridget_task_cancel')return {task_id:first.task,child_agent_id:first.child,round:1,status:'cancelling'}
    if(name==='bridget_task_status'&&!proceed)await new Promise(resolve=>{proceed=resolve})
    return call(p,name,args)
  }
  const stop=b.actions.stop(b.f.id,first.key)
  await until(()=>proceed)
  const {supplement}=b.actions.control(b.s.thread(b.f.id))
  const key=randomUUID()
  const result=await b.actions.send({key,thread:b.f.id,target:b.f.target,version:b.s.getThread(b.f.id).version,text:'Deux',supplement})
  assert.equal(result.waiting,key)
  assert.equal(result.problem,undefined)
  proceed()
  await stop
  await b.actions.inspect(first.key) // La lecture déclenchée par l’arrêt voit encore le travail en cours.
  assert.equal(b.started().length,1)
  b.sim.status='cancelled'
  await b.actions.inspect(first.key)
  await until(()=>b.started().length===2)
  assert.equal(b.started()[1][1].request_id,key)
})

for(const incident of ['aucun','ancien service','autre tâche','autre tour','autre agent','droit retiré','liaison remplacée']){
  test('le statut du tour renseigne le droit courant, sans le conserver : '+incident,async t=>{
    const b=bench(t)
    b.sim.extra={round:1}
    const first=await b.send('Un')
    await b.finish(first)
    b.sim.awake=true
    const s=b.s,p=s.must('projects',b.f.project)
    s.setPref('reprise',true)
    s.setPref('launch',{time:Date.now()})
    const link={project:p,opened:Date.now()-10000},bridge=new Bridge({store:s,emit:()=>{}})
    bridge.links.set(p.identity,link)
    const calls=[]
    const call=b.actions.bridge.call
    bridge.call=async(project,name,args)=>{
      calls.push(name)
      if(name==='bridget_capabilities')return {operator_grant:'none'}
      const result=await call(project,name,args)
      if(name!=='bridget_task_status')return result
      if(incident==='ancien service')return result
      if(incident==='autre tâche')result.task_id=randomUUID()
      if(incident==='autre tour')result.round++
      if(incident==='autre agent')result.child_agent_id=randomUUID()
      if(incident==='liaison remplacée')bridge.links.set(p.identity,{project:p})
      result.desktop_access_v1={operator_grant:incident==='droit retiré'?'none':'full',resume_task_id:true,desktop_duration_v1:true}
      return result
    }
    b.actions.bridge=bridge
    if(incident==='aucun'){
      await b.send('Deux')
      assert.deepEqual(calls,['bridget_task_status','bridget_task_continue'])
      assert.equal(b.started().length,2)
      bridge.links.clear()
      await assert.rejects(bridge.authorize(p,{access:'edit'}),/droit/)
      assert.equal(calls.at(-1),'bridget_capabilities')
    }else{
      await assert.rejects(b.send('Deux'),/droit/)
      assert.equal(b.started().length,1)
      assert.equal(calls.at(-1),'bridget_capabilities')
    }
  })
}

test('382 - renouvellement constaté avant le relais, la reprise native reste seule',async t=>{
  const b=await quotaBench(t)
  const origin=b.models[0]
  Object.assign(origin,{empty:false,exhausted:false,windows:origin.windows.map(w=>({...w,percent:100}))})
  await b.relay()
  assert.equal(b.calls.some(([name])=>name==='bridget_task_cancel'),false)
  b.sim.extra={status:'working',round:2}
  await b.actions.inspect(b.job.key)
  await b.actions.checkContinuity(b.s.job(b.job.key))
  assert.equal(b.s.job(b.job.key).phase,'working')
  assert.equal(b.started().length,2)
  assert.equal(b.s.waiting.first(b.f.id),undefined)
})
