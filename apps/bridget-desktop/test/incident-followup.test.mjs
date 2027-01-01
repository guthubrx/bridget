import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {Store} from '../main/store.mjs'
import {collectiveSignal} from '../main/collective-activity.mjs'
import {terminalSource} from '../main/work-source.mjs'
import {attentionJobs,attentionReason,deadlinePassed,incidentSummary,reportConflict} from '../renderer/worklist.mjs'

const minute=60000
test('382 : un identifiant collectif et un auteur direct ne prouvent aucun demandeur',()=>{
  const now=Date.now(),address=randomUUID()
  const entry={event:'prompt_dispatched',payload:{from:'bridget'},ts:now,
    message_id:'thread-notice:'+randomUUID()+':'+address+':1'}
  const direct={...entry,workSource:{name:'Michel',collective:false,receiptOnly:false}}
  assert.equal(collectiveSignal(direct,address,now),undefined)
  assert.equal(terminalSource(direct,address,now,now),undefined)
  assert.equal(collectiveSignal(entry,address,now).state,'active')
  assert.equal(collectiveSignal({...direct,message_id:'mcp-1'},address,now).name,'Michel')
})

function setup(t){
  const s=new Store(':memory:'),p=s.project('/projet'),a=s.agent(p.id,{kind:'auto',name:'Atelier'})
  t.after(()=>s.close())
  const f=s.newThread(a.id),now=Date.now(),started=now-20*minute
  const add=(kind,phase,details={},reply=true)=>{
    const key=randomUUID()
    s.run(`INSERT INTO jobs(key,thread,project,kind,phase,started,payload,details,task)
      VALUES(?,?,?,?,?,?,?,?,?)`,key,f.id,p.id,kind,phase,started,
      JSON.stringify({args:{reply,body:'corps privé'}}),JSON.stringify(details),randomUUID())
    return key
  }
  return {s,a,f,now,started,add,history:()=>incidentSummary(s.tree().alerts)}
}

test('382 : le contrôle du dernier ordre ne diffuse pas son texte et la fin clôt l’alerte',t=>{
  const {s,a,add,history,started,now}=setup(t)
  const key=add('mission','working',{round:3})
  const track=(at,seq)=>s.recordJournal(s.job(key),{next:seq+1,
    events:[{time:at,seq,type:'tool',kind:'command',text:'ordre privé',output:'résultat privé'}]})
  track(started+minute,1)
  s.reviewProgress(s.job(key),true,started+4*minute)
  assert.deepEqual(attentionJobs(s.pendingJobs()),[])
  s.reviewProgress(s.job(key),true,now)
  const [job]=attentionJobs(s.pendingJobs())
  assert.equal(attentionReason(job),'command')
  assert.equal(job.round,3)
  assert.deepEqual(history(),[])
  assert.doesNotMatch(JSON.stringify(job),/privé/)
  track(now,2)
  s.reviewProgress(s.job(key),true,now)
  assert.deepEqual(attentionJobs(s.pendingJobs()),[])
  s.progress(key,'finished',{body:'réponse privée'})
  assert.deepEqual(history().map(r=>[r.key,r.phase]),[[key,'finished']])
  assert.doesNotMatch(JSON.stringify(history()),/privé/)
  s.run("INSERT INTO custody VALUES(?,1,'retired','ailleurs','départ')",a.id)
  assert.deepEqual(history(),[])
})

test('382 : les retards de réponse excluent les avis, les travaux vivants et les fils en veille',t=>{
  const {s,add,now,started}=setup(t)
  const key=add('message','delivered',{receipt:'recu'})
  add('message','accepted',{turnObserved:true})
  add('message','delivered',{receipt:'stored'})
  add('message','delivered',{},false)
  const jobs=s.pendingJobs()
  assert.deepEqual(attentionJobs(jobs,started+10*minute-1),[])
  assert.deepEqual(attentionJobs(jobs,now).map(j=>j.key),[key])
  const [late]=attentionJobs(jobs,now)
  assert.equal(attentionReason(late,now),'answer')
  assert.deepEqual(attentionJobs([{...late,snoozedUntil:now+1}],now),[])
  s.progress(key,'finished',{body:'Réponse reçue'})
  assert.deepEqual(attentionJobs(s.pendingJobs(),now),[])
})

test('382 : le bilan conserve le reçu orphelin et ignore les alertes étrangères ou archivées',t=>{
  const {s,f,history,add}=setup(t)
  const key=add('message','accepted')
  s.progress(key,'failed',{details:{receipt:'orphelin'}})
  s.progress(add('message','accepted'),'failed',{details:{receipt:'autre'}})
  assert.deepEqual(history().map(r=>r.key),[key])
  assert.deepEqual(s.pendingJobs(),[])
  s.editThread(f.id,{archived:true})
  assert.deepEqual(history(),[])
  assert.equal(s.tree().alerts.length,2)
})

test('382 : le premier délai échu interdit une décision périmée sans répondre ni effacer les autres',t=>{
  const {s,now,add}=setup(t),deadline=Math.floor(now/1000)
  const pending=[{deadline_at:deadline+3600},{deadline_at:deadline}]
  const key=add('mission','decision',{pending})
  const [job]=attentionJobs(s.pendingJobs(),now)
  assert.equal(attentionReason(job,deadline*1000-1),'decision')
  assert.equal(attentionReason(job,deadline*1000),'expired')
  assert.equal(deadlinePassed(null,now),false)
  assert.equal(deadlinePassed(undefined,now),false)
  assert.equal(deadlinePassed('inconnu',now),true)
  assert.equal(deadlinePassed(Number.MAX_SAFE_INTEGER,now),true)
  assert.deepEqual(s.job(key).details,{pending})
  assert.equal(s.all('SELECT * FROM messages').length,0)
})

test('382 : une divergence exige la même mission et la même demande, sans confondre un essai précédent',()=>{
  const j={task:'t',key:'k',round:2,phase:'working'}
  const m={id:'t',link:{job:'k'},round:2,state:'completed'}
  assert.equal(reportConflict(j,m),true)
  assert.equal(reportConflict(j,{...m,state:'working',round:1}),true)
  for(const change of [{state:'working'},{retained:true},{earlier:true},{link:null},{id:'u'}])
    assert.equal(reportConflict(j,{...m,...change}),false)
})
