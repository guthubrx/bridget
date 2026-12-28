import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash,randomUUID} from 'node:crypto'
import {PieceUploads} from '../main/piece-uploads.mjs'
import {partSize} from '../renderer/piece-limits.mjs'

test('une pièce altérée ne termine ni son transfert ni celui du projet voisin',t=>{
  const uploads=new PieceUploads(),transfer=randomUUID(),completed=[]
  t.after(()=>uploads.close())
  const bytes=Buffer.alloc(partSize+1,19)
  const digest=createHash('sha256').update(bytes).digest('hex')
  const put=(project,at,part)=>uploads.receive('appareil',project,{
    transfer,name:'photo.png',total:bytes.length,at,digest,data:part.toString('base64')
  },(name,data)=>{
    assert.deepEqual(data,bytes)
    completed.push(project)
  })
  for(const id of ['source','voisin']){
    assert.deepEqual(put(id,0,bytes.subarray(0,partSize)),{offset:partSize})
  }
  assert.throws(()=>put('source',partSize,Buffer.of(20)),/diffère/)
  assert.throws(()=>put('source',partSize,bytes.subarray(partSize)),/interrompu/)
  assert.deepEqual(completed,[])
  put('voisin',partSize,bytes.subarray(partSize))
  assert.deepEqual(completed,['voisin'])
})
