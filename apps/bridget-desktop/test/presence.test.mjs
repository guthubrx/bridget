import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { systemPresence } from '../main/presence.mjs'

function fixture(){
  const children=[]
  const verify=systemPresence(purpose=>{
    const child=Object.assign(new EventEmitter(),{purpose,stdin:new PassThrough(),stdout:new PassThrough()})
    children.push(child)
    return child
  })
  return {verify,children}
}

test('le coffre et les accords locaux partagent la validation de la session Mac uniquement',async()=>{
  const {verify,children}=fixture()
  const first=verify('open')
  assert.equal(await verify('browser'),false)
  assert.equal(children.length,1)
  const [child]=children
  assert.equal(child.purpose,'open')
  child.stdout.write('confirmed\n')
  assert.equal(await first,true)
  for(const purpose of ['browser','remote','share','remember']){
    const next=verify(purpose)
    child.stdout.write('confirmed\n')
    assert.equal(await next,true)
  }
  assert.equal(children.length,1)
  assert.equal(await verify('unknown'),false)
  child.emit('exit',0)
  const again=verify('remote')
  assert.equal(children.length,2)
  children[1].emit('exit',1)
  assert.equal(await again,false)
  verify.close()
})

test('interruption, refus ou réponse invalide ne laissent aucune autorisation',async()=>{
  const {verify,children}=fixture()
  const a=verify('browser')
  children[0].stdout.write('unexpected\n')
  assert.equal(await a,false)
  const b=verify('share')
  children[1].emit('error',Error('absent'))
  assert.equal(await b,false)
  const c=verify('remember')
  children[2].emit('exit',0)
  assert.equal(await c,false)
  const d=verify('open')
  verify.close()
  children[3].stdout.write('confirmed\n')
  assert.equal(await d,false)
  assert.equal(await verify('open'),false)
})

test('un arrêt après la première validation invalide aussi une demande en vol',async()=>{
  const {verify,children}=fixture()
  const a=verify('remote')
  children[0].stdout.write('confirmed\n')
  assert.equal(await a,true)
  const b=verify('browser')
  children[0].emit('exit',0)
  assert.equal(await b,false)
  verify.close()
})
