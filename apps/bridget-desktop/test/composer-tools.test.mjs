import test from 'node:test'
import assert from 'node:assert/strict'
import { waitingChildren,dictation } from '../renderer/composer-tools.mjs'

test('une décision reste dans le fil du parent, la réception du résultat la retire',()=>{
  const f={id:'a',agent:'p',project:'ici'}
  const j={kind:'delegate',phase:'decision',thread:'a',project:'ici',owner:'p',key:'ok',child:'c'}
  const questions=new Map([['q','c'],['autre','x']])
  const jobs=[j,{...j,key:'autre',child:'c',phase:'working'},{...j,key:'q',phase:'working'},
    {...j,thread:'autre'}, {...j,project:'ailleurs'}, {...j,owner:'x'}, {...j,kind:'message'}]
  assert.deepEqual(waitingChildren(f,jobs,questions).map(v=>v.key),['ok','q'])
  assert.deepEqual(waitingChildren(f,[{...j,phase:'finished'}],questions),[])
})
test('le module insère une dictée à la sélection et ignore toute réponse tardive',async()=>{
  let generation=0,inserted,resolve,signal
  const request=q=>{signal=q.signal;return new Promise(ok=>{resolve=ok})}
  const engine=dictation({request,accept:text=>{inserted=text},valid:()=>generation===0})
  const first=engine.toggle()
  assert.equal(signal.aborted,false)
  engine.stop()
  assert.ok(signal.aborted)
  resolve('ancien')
  await first
  assert.equal(inserted,undefined)
  const second=engine.toggle()
  generation++
  resolve('mauvaise cible')
  await second
  assert.equal(inserted,undefined)
  generation=0
  const third=engine.toggle()
  resolve('  bon passage  ')
  await third
  assert.equal(inserted,'bon passage')
  const fourth=engine.toggle()
  resolve({text:'invalide'})
  await assert.rejects(fourth,/dictée/)
  assert.equal(inserted,'bon passage')
})
