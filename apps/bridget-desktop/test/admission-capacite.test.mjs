import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Store} from '../main/store.mjs'
import {Bridge} from '../main/bridge.mjs'
import {Actions} from '../main/actions.mjs'

// La liaison renvoie le même motif de refus avec des reçus différents.
// Une lecture vide de sa mémoire locale ne remplace pas le constat du maître.
test('363 - une saturation ne suffit pas à écarter une admission antérieure',async t=>{
  const root=mkdtempSync(join(tmpdir(),'bridget-capacite-')),binary=join(root,'liaison')
  const s=new Store(':memory:'),b=new Bridge({store:s,binary})
  t.after(()=>{b.close();s.close();rmSync(root,{recursive:true,force:true})})
  const p=s.editProject(s.project(root).id,{settings:{bridget:true}})
  const task=randomUUID(),other=randomUUID()
  const cases=[
    ['task_limit',{state:'pending'}],
    ['workspace_path_unsafe',{state:'refused'},'refused'],
    ['workspace_path_unsafe',{state:'refused',request_id:other}],
    ['workspace_path_unsafe',{state:'refused',task_id:task}],
    ['workspace_path_unsafe',{state:'not_recorded'}],
    ['workspace_path_unsafe',undefined],
    ['task_limit',{state:'admitted',task_id:task}],
    ['task_limit',{state:'refused',request_id:other}],
    ['task_limit',{state:'refused',task_id:task}],
    ['routing_candidate_unavailable',{state:'unknown'}],
    ['resource_saturated',{state:'refused'},'unknown',{tracked_task_id:task}],
    ['task_limit',{state:'expired'}],
    ['task_limit',{state:'envelope_mismatch'}],
    ['task_limit',{state:'not_recorded'},'unknown',{task_id:task}],
    ['task_limit',null],
    ['task_limit',undefined],
    ['task_limit',{state:'refused'},'refused'],
    ['resource_saturated',{state:'refused'},'refused'],
    ['worker_unavailable',{state:'not_recorded'},'refused']
  ]
  const frames={}
  for(const [code,receipt,,extra] of cases){
    const key=randomUUID()
    const admission=receipt&&{request_id:key,task_id:null,...receipt}
    frames[key]=code+' '+JSON.stringify({admission,...extra})
  }
  writeFileSync(binary,'#!'+process.execPath+'\n'+`
    const frames=${JSON.stringify(frames)},out=v=>console.log(JSON.stringify(v))
    let open=false
    require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
      if(!open){open=true;return out({ready:'${randomUUID()}'})}
      const {id,args}=JSON.parse(line)
      out({id,error:frames[args.request_id],code:'native_delegation_refused'})
    })`,{mode:0o700})
  let starts=0,proof=null
  const actions=new Actions({store:s,bridge:{catalogue:async()=>[],call:async(project,action,args)=>{
    if(action==='admission_receipt')return proof
    if(action==='bridget_task_status'){
      assert.equal(args.task_id,task)
      return {task_id:task,round:1,status:'working'}
    }
    starts++
    return b.call(project,action,args)
  }},workspace:{head:async()=>'1'.repeat(40),content:async()=>[]},emit:()=>{}})
  for(const [i,key] of Object.keys(frames).entries()){
    const [code,,expected='unknown']=cases[i]
    const f=s.newThread(s.agent(p.id,{kind:'auto',name:'Essai '+i}).id)
    const j=await actions.send({key,thread:f.id,target:f.target,version:0,text:'Vérifier'})
    assert.equal(j.details.code,code)
    assert.equal(j.phase,expected,'refus '+i)
    assert.equal((await actions.inspect(key)).phase,expected,'relecture '+i)
    assert.equal(s.waiting.has(f.id),false)
    if(expected==='unknown'){
      assert.doesNotMatch(s.job(key).details.reason,/aucun agent n.a démarré|renvoyer la demande/i)
      await assert.rejects(actions.send({key:randomUUID(),thread:f.id,target:f.target,version:1,text:'Suite'}),/reçu/)
    }
    if(i===0){
      proof={task_id:task,round:0}
      assert.equal((await actions.inspect(key)).phase,'unknown')
      proof={task_id:task,round:1}
      const live=await actions.inspect(key)
      assert.equal(live.phase,'working')
      assert.equal(live.task,task)
      assert.equal(live.details.admissionUncertain,false)
      proof=null
    }
    assert.equal(starts,i+1)
  }
})
