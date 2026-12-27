import test from 'node:test'
import assert from 'node:assert/strict'
import { systemPresence } from '../main/presence.mjs'

test('une validation locale ne se partage jamais entre le coffre et le contrôle Web',async()=>{
  let finish
  const seen=[]
  const verify=systemPresence(async purpose=>{
    seen.push(purpose)
    if(purpose==='open')return new Promise(resolve=>{finish=resolve})
    if(purpose==='remote')throw Error('interrompu')
    if(purpose==='share')return 'true'
    return false
  })
  const open=verify('open')
  assert.equal(await verify('browser'),false)
  finish(true)
  assert.equal(await open,true)
  for(const purpose of ['browser','remote','share','remember','unknown'])assert.equal(await verify(purpose),false)
  assert.deepEqual(seen,['open','browser','remote','share','remember'])
})
