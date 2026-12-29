import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {stations} from './stations.mjs'
import {administerLimit} from '../main/limit-change.mjs'

async function setup(t){
  const [a,b]=await stations(t)
  a.config.measurements=b.config.measurements=b.id
  b.config.tools=true
  b.config.portal={origin:'https://bureau.example.test',port:0,requireSSO:true}
  const choice={mode:'warn',value:36000}
  const rule='work_seconds', selection={project:randomUUID(),level:'project',rule,preview:{revision:7,choice}}
  const state={revision:7,scope:{project:'a'.repeat(64)},local:{mode:'inherit'},writes:0}
  const view=local=>({scope:state.scope,rule,revision:state.revision,local,effective:local.mode==='inherit'?
    {source:'factory',choice:{mode:'off'}}:{source:'project',choice:local}})
  b.accountRequest=async(path,body)=>{
    assert.equal(path,'settings/instance')
    assert.deepEqual(body.scope,state.scope)
    assert.equal(body.revision,state.revision)
    assert.equal(body.rule,rule)
    if(body.action==='preview')return view(body.choice)
    assert.equal(body.action,'set')
    state.writes++
    if(!state.refused){state.local=body.choice;state.revision++}
    if(state.lost||state.refused)throw Error('Coupure')
    return view(state.local)
  }
  await b.open()
  await a.open()
  for(const node of [a,b])node.station.service.commands.limitInfo=async q=>{
    assert.equal(q.project,selection.project)
    if(q.preview)assert.equal(q.preview.revision,state.revision,'révision périmée')
    return {...view(q.preview?.choice||state.local),project:q.project,level:'project'}
  }
  const prepare={action:'prepare',selection}
  const apply=confirmation=>({action:'apply',confirmation})
  const call=params=>a.call('limitChange',{...params,_expectedStation:a.id})
  const web=(device,params)=>Promise.resolve().then(()=>b.station.invoke({name:'limitChange',params:{...params,_expectedStation:b.id}},device))
  return {a,b,state,call,web,prepare,apply}
}

test('la confirmation est unique et une coupure après écriture ne provoque aucun second envoi',async t=>{
  const {call,prepare,apply,state}=await setup(t)
  const {confirmation,view}=await call(prepare)
  assert.equal(view.scope,undefined)
  assert.equal(state.writes,0)
  state.lost=true
  const responses=await Promise.allSettled([call(apply(confirmation)),call(apply(confirmation))])
  assert.equal(responses.filter(r=>r.status==='fulfilled').length,1)
  assert.equal(responses.find(r=>r.status==='fulfilled').value.view.revision,8)
  assert.equal(state.writes,1)
})
test('un autre appareil, une autre portée et un autre poste ne peuvent pas confirmer',async t=>{
  const {web,prepare,apply,state,call,a,b}=await setup(t)
  const {confirmation}=await web('telephone',prepare)
  await assert.rejects(web('tablette',apply(confirmation)))
  await assert.rejects(call(apply(confirmation)))
  await assert.rejects(a.call('limitChange',{...prepare,_expectedStation:b.id}))
  state.scope={project:'b'.repeat(64)}
  await assert.rejects(web('telephone',apply(confirmation)))
  assert.equal(state.writes,0)
})
test('un poste sans contrôle et une révision périmée sont refusés avant écriture',async t=>{
  const {call,prepare,apply,state,b}=await setup(t)
  const {confirmation}=await call(prepare)
  state.revision++
  await assert.rejects(call(apply(confirmation)))
  state.revision--
  b.config.peers[0].control=false
  await assert.rejects(call(prepare))
  assert.equal(state.writes,0)
})
test('la console ne reçoit ni champ libre, ni portée incomplète, ni mode inconnu',async()=>{
  const base={section:'limits',rule:'queue_messages',scope:{},action:'set',revision:4,choice:{mode:'off'}}
  let calls=0
  for(const bad of [{scope:{agent:randomUUID()}},{choice:{mode:'off',value:2}},{choice:{mode:'limit',value:0}},
    {rule:'other'},{action:'delete'},{section:'full_restore'},{admin:true}])
    await assert.rejects(administerLimit(()=>calls++,{...base,...bad}))
  assert.equal(calls,0)
})
test('le retrait des droits après aperçu ou la perte du poste de gestion interdit la confirmation',async t=>{
  const {call,prepare,apply,state,a,b}=await setup(t)
  const first=await call(prepare)
  b.config.peers[0].control=false
  await assert.rejects(call(apply(first.confirmation)),/contrôle/)
  b.config.peers[0].control=true
  await assert.rejects(call(apply(first.confirmation)))
  const second=await call(prepare)
  a.config.measurements=a.id
  await assert.rejects(call(apply(second.confirmation)))
  assert.equal(state.writes,0)
})
test('un aperçu remplace le précédent et une valeur déjà appliquée ne crée aucune confirmation',async t=>{
  const {call,prepare,apply,state}=await setup(t)
  const first=await call(prepare)
  const next=await call(prepare)
  await assert.rejects(call(apply(first.confirmation)))
  const result=await call(apply(next.confirmation))
  assert.equal(result.view.revision,8)
  prepare.selection.preview.revision=8
  await assert.rejects(call(prepare),/déjà enregistrée/)
  assert.equal(state.writes,1)
})
test('une panne sans écriture rend la main sans relancer la modification',async t=>{
  const {call,prepare,apply,state}=await setup(t)
  const {confirmation}=await call(prepare)
  state.refused=true
  await assert.rejects(call(apply(confirmation)),/non confirmé/)
  await assert.rejects(call(apply(confirmation)))
  assert.equal(state.writes,1)
  assert.equal(state.revision,7)
})
test('le navigateur de gestion peut viser un poste associé, sans échanger les confirmations entre postes',async t=>{
  const {a,b,web,prepare,apply,state}=await setup(t)
  const remote=params=>b.station.invoke({station:a.id,name:'limitChange',params:{...params,_expectedStation:a.id}},'telephone')
  const {confirmation}=await remote(prepare)
  await assert.rejects(web('telephone',apply(confirmation)))
  assert.equal(state.writes,0)
  const {view}=await remote(apply(confirmation))
  assert.equal(view.revision,8)
  assert.equal(state.writes,1)
})
test('un poste ancien sans consultation des limites interdit toute nouvelle modification',async t=>{
  const {a,call,prepare,apply,state}=await setup(t)
  const {confirmation}=await call(prepare)
  delete a.station.service.commands.limitInfo
  await assert.rejects(call(apply(confirmation)))
  await assert.rejects(call(prepare))
  assert.equal(state.writes,0)
})

test('les durées et les seuils de file gardent leurs unités sans tronquer une valeur enregistrée',async()=>{
  const {asSeconds,durationField,describeLimit}=await import('../renderer/limit-values.mjs')
  assert.deepEqual(durationField(),{unit:'3600',value:''})
  assert.deepEqual(durationField(36000),{unit:'3600',value:10})
  assert.deepEqual(durationField(3660),{unit:'60',value:61})
  for(const n of [1,59,60,61,3600,36001,86400,86401,Number.MAX_SAFE_INTEGER]){
    const {unit,value}=durationField(n)
    assert.equal(asSeconds(value,unit),n)
  }
  for(const pair of [[-1,'1'],[1,'0'],[0,'1'],[.5,'60'],[Number.MAX_SAFE_INTEGER,'60']])
    assert.throws(()=>asSeconds(...pair),/durée/)
  const choice={mode:'warn',value:36061}
  assert.equal(describeLimit(choice,'work_seconds'),'Prévenir après 10 h 1 min 1 s')
  assert.equal(describeLimit({mode:'limit',value:1},'queue_messages'),'Limiter à 1 message')
})

test('les huit rubriques exposent exactement les 26 règles autorisées et leurs repères de consultation',async()=>{
  const {LIMIT_RULE_IDS}=await import('../main/limit-change.mjs')
  const {LIMIT_RUBRICS,LIMIT_RULES,describeLimit}=await import('../renderer/limit-values.mjs')
  assert.equal(LIMIT_RUBRICS.length,8)
  const rubricIds=LIMIT_RUBRICS.flatMap(r=>r.rules.map(rule=>rule.id))
  assert.deepEqual([...rubricIds].sort(),[...LIMIT_RULE_IDS].sort())
  assert.equal(LIMIT_RULES.size,LIMIT_RULE_IDS.length)
  for(const rubric of LIMIT_RUBRICS){
    assert.ok(rubric.rules.length>=1,'rubrique sans règle: '+rubric.id)
    assert.ok(rubric.consult.length>=1,'rubrique sans repère en consultation: '+rubric.id)
  }
  assert.equal(describeLimit({mode:'off'},'piece_retention_days'),'Conservation sans suppression automatique')
  assert.equal(describeLimit({mode:'limit',value:30},'piece_retention_days'),'Limiter à 30 jours')
  assert.equal(describeLimit({mode:'limit',value:1000},'graph_map_items'),'Limiter à 1\u202f000 éléments')
  assert.equal(describeLimit({mode:'warn',value:30},'portal_inactivity_minutes'),'Prévenir au-delà de 30 minutes')
})
