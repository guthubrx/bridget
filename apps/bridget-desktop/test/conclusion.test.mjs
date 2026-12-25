import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { Store } from '../main/store.mjs'
import { Actions } from '../main/actions.mjs'
import { conclusion } from '../main/story.mjs'

const note=(seq,text)=>({type:'note',kind:'text',seq,time:seq,text}),tool=seq=>({type:'tool',kind:'tool',seq,time:seq,text:'Bash'})
function mission(t){
  const s=new Store(':memory:'),p=s.project('/projet'),a=s.agent(p.id,{kind:'auto',name:'Essai'}),f=s.newThread(a.id),key=randomUUID()
  t.after(()=>s.close())
  s.begin({key,thread:f.id,kind:'mission',payload:{target:a.id},version:0,text:'Pourquoi ?'})
  s.claim(key)
  return {s,p,f,key,job:s.progress(key,'working',{task:randomUUID(),remoteId:randomUUID(),child:randomUUID()})}
}
const events=[note(1,'Je regarde la page.'),tool(2),note(3,'Rien depuis 4 h 08, je cherche.'),tool(4),note(5,'La machine était arr'),note(9,'êtée.\n\n- Relancée.')]
const glued='Je regarde la page.Rien depuis 4 h 08, je cherche.La machine était arrêtée.\n\n- Relancée.',final='La machine était arrêtée.\n\n- Relancée.'

for(const order of ['journal puis réponse','réponse puis journal'])test('la réponse ne garde que la conclusion : '+order,t=>{
  const {s,f,key,job}=mission(t),journal=()=>s.recordJournal(job,{next:10,events})
  if(order.startsWith('journal'))journal()
  s.progress(key,'finished',{body:glued})
  if(order.startsWith('réponse'))journal()
  const check=()=>{
    const j=s.job(key)
    assert.equal(s.must('messages',j.result).body,final)
    assert.deepEqual(j.events.map(e=>e.seq),[1,2,3,4],'les phrases du travail restent, la conclusion n’est pas répétée')
    assert.equal(j.details.steps,4)
    assert.equal(s.history.steps({id:f.id,turn:key}).rows.length,4)
  }
  check()
  journal()
  check()
  assert.equal(s.history.find({id:f.id,query:'je cherche'}).rows.length,0)
  assert.equal(s.history.find({id:f.id,query:'arrêtée'}).rows.length,1)
})
test('sans correspondance exacte, la réponse reste entière',t=>{
  for(const [body,parts] of [[glued,events.slice(0,5)],['Autre texte.',events],[glued,events.slice(0,2)]]){
    const {s,key,job}=mission(t)
    s.recordJournal(job,{next:10,events:parts})
    s.progress(key,'finished',{body})
    assert.equal(s.must('messages',s.job(key).result).body,body)
    assert.deepEqual(s.job(key).events.map(e=>e.seq),parts.map(e=>e.seq))
  }
  assert.equal(conclusion('Introduction inconnue. Fin.',{before:'Phrase du travail.',after:'Fin.'}),null)
})
test('un rapport suivi d’un mot de fin reste visible, même au-delà de la coupe des notes',t=>{
  const report='Rapport complet. '.repeat(500).trim(),{s,key,job}=mission(t)
  s.recordJournal(job,{next:10,events:[note(1,'Je lis.'),tool(2),note(3,report),tool(4),note(5,'Terminé.')]})
  s.progress(key,'finished',{body:'Je lis.'+report+'Terminé.'})
  assert.equal(s.must('messages',s.job(key).result).body,report+'\n\nTerminé.')
  const long=mission(t)
  long.s.recordJournal(long.job,{next:10,events:[note(1,'Je lis.'),tool(2),note(3,report)]})
  long.s.progress(long.key,'finished',{body:'Je lis.'+report})
  assert.equal(long.s.must('messages',long.s.job(long.key).result).body,report)
})
test('la fin du journal est lue avant de montrer la réponse, sans la retenir si elle tarde',async t=>{
  for(const slow of [false,true]){
    const {s,p,key,job}=mission(t),seen=[]
    s.editProject(p.id,{settings:{bridget:true}})
    const bridge={call:async()=>({task_id:job.task,status:'completed',result:glued}),
      journal:()=>slow?new Promise(()=>{}):Promise.resolve({next:10,events})}
    const actions=new Actions({store:s,bridge,emit:e=>{if(e.type==='job'&&e.phase==='finished')seen.push(s.must('messages',s.job(key).result).body)}})
    const started=Date.now()
    await actions.inspect(key)
    assert.equal(s.job(key).phase,'finished')
    assert.equal(s.must('messages',s.job(key).result).body,slow?glued:final)
    assert.ok(Date.now()-started<(slow?4000:1000))
    if(!slow&&seen.length)assert.equal(seen[0],final)
  }
})
