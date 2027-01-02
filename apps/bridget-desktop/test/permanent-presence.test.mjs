import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {Bridge,localHost} from '../main/bridge.mjs'
import {Store} from '../main/store.mjs'

function sample(t){
  const store=new Store(':memory:')
  t.after(()=>store.close())
  const p=store.editProject(store.project('/atelier').id,{settings:{bridget:true}})
  const bridge=new Bridge({store,binary:'/bin/true',cli:'/bin/true',emit:()=>{}})
  const rows=Array.from({length:36},(_,i)=>({agent_id:randomUUID(),connection_id:randomUUID(),
    display_name:'Atelier '+i,host:localHost,mode:'cli',agent_type:'codex',state:'busy',
    communication_project:{host:localHost,root:p.root},model:'modèle-a',last_seen_secs:7200}))
  let reads=0
  bridge.read=async()=>{reads++;return rows}
  bridge.localTerminal=async()=>assert.fail('Un relevé léger ne doit pas inspecter les processus')
  return {bridge,store,p,rows,reads:()=>reads}
}

test('382 - liste et relevé léger utilisent le même annuaire complet, seule la recherche s’arrête à 24',async t=>{
  const {bridge,p,rows,reads}=sample(t)
  const last=rows.at(-1)
  last.execution={progress_age_secs:48,queue_depth:15}
  last.model_mismatch={pinned:'modèle-a',served:'modèle-b'}
  const full=await bridge.terminalNames(p,null)
  const presence=await bridge.terminalNames(p,null,3000,false)
  assert.equal((await bridge.terminalNames(p,'atelier')).length,24)
  assert.equal(reads(),1)
  assert.equal(presence.length,rows.length)
  assert.ok(JSON.stringify(presence).length<JSON.stringify(full).length)
  assert.ok(!JSON.stringify(presence).includes(last.connection_id))
  assert.ok(!JSON.stringify(presence).includes(p.root))
  for(const list of [full,presence]){
    const tail=list.at(-1)
    assert.equal(tail.model,'modèle-b')
    assert.equal(tail.chosenModel,'modèle-a')
    assert.equal(tail.progressAt,bridge.roster.time-48000)
    assert.equal(list[0].progressAt,undefined)
    assert.equal(tail.busy,true)
  }
  assert.equal(full.at(-1).project,p.id)
  assert.equal(presence.at(-1).project,undefined)
})

test('382 - supervision, attente et activité sont distinctes et un refus de dérangement disparaît du relevé',async t=>{
  const {bridge,p,rows}=sample(t)
  const row=rows[0]
  for(const state of ['waiting_approval','waiting_user_input','waiting_for_children']){
    row.execution={state,progress_age_secs:-10}
    const [item]=await bridge.terminalNames(p,null,0,false)
    assert.equal(item.busy,false)
    assert.equal(item.waiting,state)
    assert.equal(item.progressAt,undefined)
  }
  row.execution={state:'running',progress_age_secs:0}
  row.model_mismatch={pinned:'ancien-modèle',served:'ancien'}
  const [live]=await bridge.terminalNames(p,null,0,false)
  assert.equal(live.busy,true)
  assert.equal(live.model,row.model)
  assert.equal(live.waiting,undefined)
  row.state='dnd'
  assert.ok(!(await bridge.terminalNames(p,null,0,false)).some(r=>r.address===row.agent_id))
})

test('382 - retrait de la liaison pendant la lecture du répertoire',async t=>{
  const {bridge,store,p,rows}=sample(t)
  bridge.read=async()=>{
    store.editProject(p.id,{settings:{bridget:false}})
    return rows
  }
  await assert.rejects(bridge.terminalNames(p,null,0,false),/Activez Bridget/)
})

test('La présence distingue un renfort confirmé sans exposer la filiation au navigateur',async t=>{
  const {bridge,p,rows}=sample(t)
  const link={role:'native_delegate',delegation_id:randomUUID()}
  rows[0].agent_link=link
  rows[1].agent_link={...link,role:'other'}
  for(const folders of [true,false]){
    const all=await bridge.terminalNames(p,null,3000,folders)
    assert.equal(all[0].delegated,true)
    assert.equal(all[1].delegated,undefined)
    assert(!JSON.stringify(all).includes(link.delegation_id))
  }
})
