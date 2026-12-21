import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { Store } from '../main/store.mjs'
import { publicEvents } from '../main/bridge.mjs'
import { createReceiptReader } from '../renderer/checks.mjs'

test('une liaison lente ne retarde pas les décisions des autres projets, même à la lecture suivante',async()=>{
  const read=createReceiptReader()
  const jobs=[{project:1,key:'lent'},{project:2,key:'autre'}]
  const calls=[]
  let release
  const blocked=new Promise(resolve=>{release=resolve})
  async function check(j){
    calls.push(j.key)
    if(j.project===1)await blocked
  }
  const first=read(jobs,check)
  await new Promise(resolve=>setImmediate(resolve))
  assert.deepEqual(calls,['lent','autre'])
  await read(jobs,check)
  assert.deepEqual(calls,['lent','autre','autre'])
  release()
  await first
})

test('lecture bornée, sans doublon simultané ni omission des anciennes missions',async()=>{
  const read=createReceiptReader()
  const jobs=Array.from({length:135},(_,i)=>({key:i,project:i%7}))
  const pending=new Set(),seen=new Set()
  for(let i=0;i<12;i++){
    let count=0
    await read(jobs,async({project,key})=>{
      assert.equal(pending.has(project),false)
      pending.add(project)
      assert.ok(pending.size<=3)
      seen.add(key)
      count++
      await Promise.resolve()
      pending.delete(project)
    })
    assert.ok(count<=20)
  }
  assert.equal(seen.size,jobs.length)
})

test('un projet déconnecté ne reçoit qu’une lecture et la suite reste accessible au retour',async()=>{
  const read=createReceiptReader()
  const jobs=[{project:1,key:1},{project:1,key:2},{project:1,key:3}],seen=[]
  await read(jobs,async j=>{seen.push(j.key);return false})
  assert.deepEqual(seen,[1])
  await read(jobs,async j=>{seen.push(j.key)})
  assert.deepEqual(seen,[1,2,3,1])
})

test('journal complet au-delà des cent dernières étapes, sorties longues et pages rejouées',t=>{
  const s=new Store(':memory:'),p=s.project('/projet')
  t.after(()=>s.close())
  const a=s.agent(p.id,{kind:'auto',name:'Contrôle'})
  const f=s.newThread(a.id)
  const key=randomUUID(),ref=randomUUID()
  s.begin({key,thread:f.id,kind:'mission',payload:{target:a.id},version:0,text:'Lire'})
  s.claim(key)
  const job=s.progress(key,'working',{remoteId:ref,child:randomUUID()})
  const data=Array.from({length:165},(_,index)=>({event:'update',seq:index+1,message_id:ref,ts:1700000000+index,
    payload:{kind:'command',input:'lire fichier',text:'Fichier '+index,output:index===0?'x'.repeat(200000)+'fin':'ok'}}))
  data.push({event:'update',seq:166,message_id:ref,payload:{kind:'thinking',text:'Interne'}})
  const page={next:167,events:publicEvents(data,ref)}
  assert.equal(page.events.length,165)
  s.recordJournal(job,page)
  s.recordJournal(job,page)
  const first=s.history.steps({id:f.id,turn:key})
  assert.equal(first.rows.length,50)
  assert.equal(s.history.steps({id:f.id,turn:key,offset:150}).rows.length,15)
  const begin=s.history.detail({id:f.id,event:first.rows[0].id})
  assert.equal(begin.input,'lire fichier')
  assert.equal((begin.output+s.history.detail({id:f.id,event:first.rows[0].id,offset:begin.next}).output).length,200003)
  assert.equal(s.job(key).details.steps,165)
  assert.equal(s.job(key).events.length,120)
  assert.equal(s.job(key).phase,'working')
  assert.equal(s.job(key).result,null)
})

test('un ancien reçu sans admission ne sollicite plus la liaison en continu et reste vérifiable',async()=>{
  let t=1_800_000
  const read=createReceiptReader(()=>t)
  const pending={project:1,key:'ancien',phase:'unknown',kind:'mission',started:1}
  const jobs=[pending,{...pending,key:'récent',started:t},{...pending,key:'message',kind:'message'},{...pending,key:'admis',task:randomUUID()}]
  const seen=[]
  const inspect=async j=>{seen.push(j.key)}
  await read(jobs,inspect)
  t+=6000
  await read(jobs,inspect)
  assert.deepEqual(seen,['ancien','récent','message','admis','récent','message','admis'])
  t+=900000
  await read(jobs,inspect)
  assert.equal(seen.filter(key=>key==='ancien').length,2)
  pending.task=randomUUID()
  await read(jobs,inspect)
  assert.equal(seen.filter(key=>key==='ancien').length,3)
})
