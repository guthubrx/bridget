import test from 'node:test'
import assert from 'node:assert/strict'
import { missionGroups,needsHelp,blockedDrafts,actionable,attentionJobs,stage } from '../renderer/worklist.mjs'

test('les étapes suivent la référence du groupe et les filtres ne ramènent aucune mission étrangère',()=>{
  const base={machine:'atelier',project:'Ville',created:8,state:'result_available',updated:9,group:'lot',step:'lecture',link:{agent:'chef'}}
  const newest={...base,id:'a',state:'working',updated:16,step:'plan'}
  const old={...base,id:'b',machine:'mac'}
  const single={...base,id:'lot',group:null,updated:20}
  const orphan={...base,id:'c',group:null,project:'Autre',link:null,updated:23}
  const earlier={...base,id:'d',earlier:true,updated:13,state:'failed'}
  const data=[old,newest,single,orphan,earlier]
  const ids=f=>missionGroups(data,f).map(g=>g.map(m=>m.id))
  assert.deepEqual(ids({}),[['a','b','d'],['c'],['lot']])
  assert.deepEqual(ids({project:'Ville',machine:'atelier',agent:'chef'}),[['a','d'],['lot']])
  assert.deepEqual(ids({state:'working'}),[['a']])
  assert.deepEqual(ids({state:'ended',machine:'mac'}),[['b']])
  assert.deepEqual(ids({state:'error'}),[['d']])
  assert.deepEqual(ids({state:'working',agent:'autre'}),[])
  assert.deepEqual(data.map(x=>x.id),['b','a','lot','c','d'])
})
test('un problème traité et une simple information restent dans l’historique',()=>{
  for(const state of ['open','in_progress','fixed_on_main','resolved','dismissed','inconnu']){
    assert.equal(needsHelp({human:true,state}),['open','in_progress'].includes(state))
    assert.equal(needsHelp({human:false,state}),false)
  }
  const jobs=['unknown','finished','emitted','decision','accepted','paused'].map(phase=>({phase}))
  assert.deepEqual(attentionJobs(jobs).map(j=>j.phase),['decision','paused','unknown'])
})
test('un brouillon bloqué dépend du destinataire effectif et du choix ponctuel',()=>{
  const rows=[{engine:'codex',account:'secours',machine:'atelier',windows:[],label:'Libre',fresh:true},
    {engine:'codex',account:'principal',machine:'atelier',windows:[],label:'Principal',fresh:true,exhausted:true}]
  const a={id:'a',kind:'auto',custody:'active',project:'p'},b={...a,id:'b'}
  const draft={agent:'a',target:'b',project:'p',options:{account:'principal'}}
  const agents=new Map([['a',a],['b',b]])
  const solve=(d,rs=rows)=>blockedDrafts([d],rs,id=>agents.get(id),()=>({account:'secours'}))
  assert.equal(solve(draft)[0].target,b)
  assert.equal(solve({...draft,options:{}}).length,0)
  assert.equal(solve({...draft,options:{account:''}}).length,0)
  assert.equal(solve(draft,[{...rows[1],stale:true,exhausted:false}]).length,0)
  assert.equal(solve(draft,[]).length,0)
  assert.equal(actionable({type:'automatic'}),false)
  b.custody='retired'
  assert.equal(solve(draft).length,0)
  b.custody='active'
  b.kind='contact'
  assert.equal(solve(draft).length,0)
})

test('un quota ou une suspension n’est pas un échec et la fin prime sur une ancienne pause',()=>{
  for(const state of ['quota_wait','suspended','paused'])assert.equal(stage({state}),'pause')
  assert.equal(stage({state:'waiting_for_children'}),'working')
  assert.equal(stage({state:'result_available',paused:true}),'ended')
  assert.equal(stage({state:'failed',paused:true}),'error')
  assert.equal(stage({state:'working',retained:true}),'other')
})

test('une remise en attente reste dans le groupe des missions ouvertes',()=>{
  const pending={id:'a',state:'mission_pending',group:'groupe',created:1}
  const done={id:'b',state:'finished',group:'groupe',ended:2}
  assert.deepEqual(missionGroups([done,pending],{state:'working'}),[[pending]])
  assert.equal(stage({...pending,ended:3}),'ended')
  assert.equal(stage({...pending,paused:true}),'pause')
  assert.equal(stage({...pending,retained:true}),'other')
})
