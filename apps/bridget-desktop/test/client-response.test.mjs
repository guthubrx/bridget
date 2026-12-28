import test from 'node:test'
import assert from 'node:assert/strict'

globalThis.window={addEventListener(){}}
const {client,interruptedRead}=await import('../renderer/client.mjs')
const html=()=>new Response('<html>indisponible</html>',{status:502})
const json=value=>Response.json({ok:true,value})

test('portail interrompu, une seule nouvelle lecture sur le même poste',async t=>{
  const calls=[]
  t.mock.method(globalThis,'fetch',async(_path,options)=>{
    calls.push(options.body)
    return calls.length===1?html():json({id:'fil',messages:[]})
  })
  assert.equal((await client.thread({id:'fil'})).id,'fil')
  assert.equal(calls.length,2)
  assert.equal(calls[0],calls[1])
})

test('une réponse invalide ne donne jamais un reçu et ne répète aucune action',async t=>{
  const fetch=t.mock.method(globalThis,'fetch',async()=>html())
  await assert.rejects(client.tree(),{code:interruptedRead})
  assert.equal(fetch.mock.callCount(),2)
  for(const response of [html,()=>Response.json(null),()=>Response.json({}),()=>new Response('{',{headers:{'content-type':'application/json'}})]){
    fetch.mock.mockImplementation(async()=>response())
    const before=fetch.mock.callCount()
    await assert.rejects(client.intervene({operation:'steer'}),/Vérifiez le résultat/)
    assert.equal(fetch.mock.callCount(),before+1)
  }
})

test('un refus explicite du service reste visible sans deuxième appel',async t=>{
  const fetch=t.mock.method(globalThis,'fetch',async()=>Response.json({ok:false,error:'Poste inconnu.'},{status:403}))
  await assert.rejects(client.tree(),/Poste inconnu/)
  assert.equal(fetch.mock.callCount(),1)
})

test('la perte de la préférence de vue se distingue du refus du poste sans nouvel envoi',async t=>{
  const fetch=t.mock.method(globalThis,'fetch',async()=>{throw Error('coupure')})
  await assert.rejects(client.view({thread:'fil'}),{transportInterrupted:true})
  assert.equal(fetch.mock.callCount(),1)
  fetch.mock.mockImplementation(async()=>Response.json({ok:false,error:'Poste inconnu.'},{status:403}))
  await assert.rejects(client.view({thread:'fil'}),e=>e.status===403&&!e.transportInterrupted)
  assert.equal(fetch.mock.callCount(),2)
})
