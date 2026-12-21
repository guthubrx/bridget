import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import * as service from '../main/service.mjs'

const facts={duration:'once',command:'"cat mesures.csv"',cwd:'"/projet"',paths_cited:['"mesures.csv"'],
  effects:{command:true,file_write:false,network:false}}
const id=randomUUID(),request=randomUUID()
const shown={request,facts}
const pending=[{request_id:request,verdict:'human'}]
const human=[{...shown,id,options:['accept','decline']}]
const job={phase:'decision',details:{pending,human}}
test('une permission exige une portée et des effets précis, même avec une chaîne non vide',()=>{
  assert.equal(service.sufficientFacts(facts),true)
  for(const patch of [{duration:'session'},{command:' '},{command:123},{command:''},{cwd:null},
    {paths_cited_truncated:true},{paths_cited_changed:true},{effects:{...facts.effects,network:null}},
    {effects:{...facts.effects,file_write:true},paths_cited:'fichier'},
    {effects:{...facts.effects,file_write:true},paths_cited:['']}]){
    assert.equal(service.sufficientFacts({...facts,...patch}),false,JSON.stringify(patch))
  }
})
test('autoriser concerne exactement les effets affichés et la demande toujours ouverte',()=>{
  assert.equal(service.permission(job,id,'accept',structuredClone(shown)).id,id)
  for(const changed of [{...shown,request:randomUUID()},{},{...shown,facts:{...facts,command:'"autre"'}},
    {...shown,facts:{...facts,effects:{...facts.effects,network:true}}}]){
    assert.throws(()=>service.permission(job,id,'accept',changed),/changé/)
  }
  assert.throws(()=>service.permission(job,randomUUID(),'accept',shown),/changé/)
  assert.throws(()=>service.permission({...job,phase:'finished'},id,'accept',shown),/changé/)
  assert.throws(()=>service.permission({phase:'decision',details:{pending:[],human}},id,'accept',shown),/changé/)
  assert.throws(()=>service.permission(job,id,'always',shown),/changé/)
})
test('un refus reste possible lorsque les effets sont incomplets',()=>{
  const incomplete={phase:'decision',details:{pending,human:[{...human[0],facts:null}]}}
  assert.equal(service.permission(incomplete,id,'decline',{request}).choice,'decline')
  assert.throws(()=>service.permission(incomplete,id,'accept',{request,facts:null}),/incomplets/)
})
