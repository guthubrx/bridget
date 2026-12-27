import test from 'node:test'
import assert from 'node:assert/strict'
import {ancestry,identify,projectOf} from '../renderer/identity.mjs'
import {destinationOf,preceding} from '../renderer/passage.mjs'
import {attendreSegments as runway} from '../renderer/vendor/voice-kit.mjs'

const tree={businessProjects:[{id:'p',name:'Ville'}],projects:[{id:'r',business_project:'p'}],
  groups:[{id:'g'},{id:'u',parent:'g'}],agents:[{id:'a',groupId:'u',project:'r'}]}
test('Préférence de l’agent, sous-groupe, groupe et projet',()=>{
  const chain=ancestry(tree,'agent','a')
  assert.deepEqual(chain.map(x=>x.key),['agent:a','group:u','group:g','project:r','bp:p'])
  const choices={'agent:a':'Car','group:g':'Route','bp:p':'Map'}
  for(const [key,glyph] of Object.entries(choices)){
    assert.equal(identify(chain,k=>choices[k]).symbol,glyph)
    delete choices[key]
  }
  assert.equal(identify(chain,()=>'<script>'),null)
  assert.equal(projectOf(tree,tree.agents[0]),'Ville')
})
test('Les liens ciblent un poste et un message sans accepter de commande',()=>{
  assert.deepEqual(destinationOf('#poste=m1&fil=lecture&message=8&act=send'),{post:'m1',id:'lecture',message:8,screen:null})
  for(const h of ['#fil=../../x','#fil=ok&message=-1','#fil=x&poste=https://test'])assert.equal(destinationOf(h),null)
})
test('La remontée personnelle ignore événements et réponses',()=>{
  const rows=[{id:1,role:'user',body:'Bonjour'},{id:2,role:'agent'},{id:3,role:'assistant'},{id:4,role:'event'}]
  assert.equal(preceding(rows,true).id,1)
  assert.equal(preceding(rows,false).id,2)
  assert.equal(preceding(rows,false,2).id,1)
})
test('La préparation laisse démarrer un passage déjà assez long',async()=>{
  await runway(50,performance.now(),[new Promise(()=>{})])
  await runway(0,performance.now(),[Promise.resolve()])
})
test('Deux dossiers ne donnent pas une priorité arbitraire',()=>{
  const data={...tree,labels:[{id:'one'},{id:'two',parent:'one'}],agentLabels:[{agent:'a',label:'one'},{agent:'a',label:'two'}]}
  assert.equal(ancestry(data,'agent','a')[1].key,'group:u')
  assert.deepEqual(ancestry(data,'agent','a','two').slice(0,3).map(x=>x.key),['agent:a','label:two','label:one'])
})
