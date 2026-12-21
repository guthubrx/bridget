import test from 'node:test'
import assert from 'node:assert/strict'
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
