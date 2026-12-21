import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { Store } from '../main/store.mjs'
import { Bridge } from '../main/bridge.mjs'

test('un retour non enregistré reste à reprendre sans perdre le suivant ni fermer la liaison',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'bridget-retour-'))
  const store=new Store(':memory:'),p=store.project(dir),binary=join(dir,'essai')
  const events=[]
  const bridge=new Bridge({store,binary,emit:event=>events.push(event)})
  t.after(()=>{bridge.close();store.close();rmSync(dir,{recursive:true,force:true})})
  store.editProject(p.id,{settings:{bridget:true}})
  const receive=store.receive.bind(store)
  store.receive=(id,m)=>{
    if(m.id==='retenu')throw Error('Écriture indisponible')
    return receive(id,m)
  }
  writeFileSync(binary, `#!${process.execPath}
const lines=require('node:readline').createInterface({input:process.stdin})
const seen=[]
const emit=data=>console.log(JSON.stringify(data))
let started=false,query
lines.on('line',line=>{
  if(!started){
    started=true
    emit({ready:'${randomUUID()}'})
    for(const id of ['retenu','suivant'])emit({incoming:{id,body:'réponse',from:'${randomUUID()}'}})
    return
  }
  const msg=JSON.parse(line)
  if(msg.action==='bridget_status')query=msg.id
  else seen.push(msg.action+':'+msg.args.id)
  if(query&&seen.length===2)emit({id:query,data:seen})
})
`,{mode:0o700})
  const result=await bridge.call(p,'bridget_status')
  assert.deepEqual(result,['deferred:retenu','consumed:suivant'])
  assert.deepEqual(store.all('SELECT id FROM incoming').map(x=>x.id),['suivant'])
  assert.equal(events.filter(e=>e.type==='issue').length,1)
  assert.match(events.find(e=>e.type==='issue').message,/conservé/)
})
