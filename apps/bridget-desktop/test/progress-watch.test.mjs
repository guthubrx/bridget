import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {Store} from '../main/store.mjs'
import {Actions} from '../main/actions.mjs'
import {Bridge} from '../main/bridge.mjs'
import {messageLabel} from '../renderer/message-state.mjs'

const min=60000
function fixture(t){
  const s=new Store(':memory:'),p=s.project('/projet')
  t.after(()=>s.close())
  s.editProject(p.id,{settings:{bridget:true}})
  const a=s.agent(p.id,{kind:'auto',name:'Atelier'}),f=s.newThread(a.id)
  const key=randomUUID(),ref=randomUUID(),address=randomUUID(),task=randomUUID(),start=Date.now()-20*min
  s.run("INSERT INTO jobs(key,thread,project,kind,phase,payload,started,remoteId,child,task,details) VALUES(?,?,?,'mission','working','{}',?,?,?,?,?)",
    key,f.id,p.id,start,ref,address,task,JSON.stringify({turnObserved:true,round:2}))
  const job=()=>s.job(key)
  const track=(time,seq=1)=>s.recordJournal(job(),{events:[{time,seq,type:'tool',kind:'command',text:'Test'}],next:seq+1})
  const alerts=()=>s.all("SELECT seen FROM alerts WHERE id=?",key+':silence')
  return {s,key,ref,address,task,start,job,track,alerts}
}

test('le silence déclenche un contrôle puis un seul avis, un vrai progrès le retire',t=>{
  const {s,key,job,track,start,alerts}=fixture(t)
  track(start+min)
  const check=minutes=>s.reviewProgress(job(),true,start+minutes*min)
  check(3)
  assert.equal(messageLabel(job()),'En cours')
  check(4)
  assert.equal(messageLabel(job()),'Sans nouvelle')
  assert.equal(alerts().length,0)
  check(11)
  assert.deepEqual(alerts().map(a=>a.seen),[false])
  s.run('UPDATE alerts SET seen=1')
  s.recordJournal(job(),{events:[],next:3})
  check(19)
  assert.deepEqual(alerts().map(a=>a.seen),[true])
  track(start+19*min,3)
  check(20)
  assert.equal(messageLabel(job()),'En cours')
  assert.equal(job().phase,'working')
  assert.equal(s.job(key).details.next,4)
  assert.equal(s.all('SELECT * FROM messages').length,0)
})

test('après reprise ou fin, aucun avis actif, même avec une ancienne réponse réseau',t=>{
  const {s,key,job,track,alerts}=fixture(t)
  const old=job()
  s.reviewProgress(old,true)
  assert.equal(alerts()[0].seen,false)
  track(Date.now())
  s.reviewProgress(old,true)
  assert.equal(alerts()[0].seen,true)
  s.progress(key,'finished',{body:'Terminé'})
  s.reviewProgress(old,false)
  assert.equal(messageLabel(job()),'Terminé')
  assert.equal(alerts()[0].seen,true)
})

test('une panne de lecture du reçu ne bloque plus le journal et ne crée aucun envoi',async t=>{
  const {s,key,job,track,start}=fixture(t)
  track(start)
  const calls=[]
  const bridge={call:async(p,action)=>{calls.push(action);throw Error('Indisponible')},
    journal:async()=>({next:3,events:[{seq:2,time:Date.now(),type:'note',kind:'text',text:'Suite'}]})}
  const actions=new Actions({store:s,bridge,emit:()=>{}})
  await assert.rejects(actions.inspect(key),/Indisponible/)
  await actions.journals.get(key)?.promise
  assert.deepEqual(calls,['bridget_task_status'])
  assert.equal(job().events.at(-1).text,'Suite')
  assert.equal(job().phase,'working')
})

test('le diagnostic relit seulement le bon tour, sans avancer le curseur ni dupliquer',async t=>{
  const {s,job,ref,address,track,start}=fixture(t)
  track(start)
  const bridge=new Bridge({store:s}),reads=[]
  bridge.read=async(p,args)=>{
    reads.push(args[2])
    if(args[2]==='--from-seq')throw Error('Lecture indisponible')
    return {agent:address,complete:true,next_seq:27,entries:[ref,'autre'].map((id,i)=>({
      seq:25+i,ts:Date.now(),message_id:id,event:'update',payload:{kind:'text',content:i?'Hors périmètre':'Retrouvé'}
    }))}
  }
  const actions=new Actions({store:s,bridge,emit:()=>{}})
  await actions.activity(job())
  await actions.activity(job())
  assert.deepEqual(reads,['--from-seq','--tail','--from-seq'])
  assert.equal(job().details.next,2)
  assert.deepEqual(job().events.map(e=>e.text),['Test','Retrouvé'])
})

test('un autre tour, un simple sondage et les répétitions ne font pas repartir le chronomètre',async t=>{
  const {s,ref,job,track,start,address}=fixture(t)
  track(start)
  const b=new Bridge({})
  const entries=[{event:'update',seq:2,ts:Date.now(),message_id:randomUUID(),payload:{kind:'text',content:'Autre'}},
    {event:'heartbeat',seq:3,ts:Date.now(),message_id:ref}]
  b.read=async()=>({agent:address,entries,next_seq:4,complete:true})
  s.recordJournal(job(),await b.journal({},address,ref,2))
  s.reviewProgress(job(),true)
  assert.equal(job().details.watch.at,start)
  assert.equal(job().details.watch.kind,'quiet')
  assert.equal(job().events.length,1)
})

test('demande de décision, pause ou attente des enfants ne sont pas des silences',t=>{
  const {s,key,job,alerts}=fixture(t)
  for(const [phase,details] of [['working',{waiting:true}],['decision',{}],['paused',{}]]){
    s.progress(key,phase,{details})
    s.reviewProgress(job(),false)
    assert.equal(job().details.watch,undefined)
  }
  assert.equal(alerts().length,0)
})

test('la panne du suivi puis son retour restent distincts d’un échec ou d’une annulation',t=>{
  const {s,job,track,start}=fixture(t)
  track(start)
  s.reviewProgress(job(),false)
  assert.equal(messageLabel(job()),'État à confirmer')
  s.recordJournal(job(),null)
  s.reviewProgress(job(),true)
  assert.equal(messageLabel(job()),'Suivi indisponible')
  s.recordJournal(job(),{next:2,events:[]})
  s.reviewProgress(job(),true)
  assert.equal(messageLabel(job()),'Sans nouvelle')
  assert.equal(job().phase,'working')
})
