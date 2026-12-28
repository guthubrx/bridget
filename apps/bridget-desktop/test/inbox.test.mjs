import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs'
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
  t.after(async()=>{await bridge.close();store.close();rmSync(dir,{recursive:true,force:true})})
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

for(const action of ['désactivation','fermeture du Bureau','réouverture interrompue','refus d’une autre fenêtre']){
  test('362 - attendre la libération de sa propre identité après '+action,async t=>{
    const root=mkdtempSync(join(tmpdir(),'bridget-liberation-'))
    const binary=join(root,'liaison'),lock=join(root,'active')
    const store=new Store(':memory:'),b=new Bridge({store,binary})
    const p=store.editProject(store.project(root).id,{settings:{bridget:true}})
    const children=[]
    t.after(async()=>{
      await b.close()
      await Promise.all(children)
      store.close()
      rmSync(root,{recursive:true,force:true})
    })
    writeFileSync(binary,'#!'+process.execPath+'\n'+`
      const fs=require('node:fs')
      const lock='active'
      try{fs.writeFileSync(lock,'',{flag:'wx'})}
      catch{console.error('Identité encore occupée');process.exit(1)}
      process.stdin.once('data',()=>console.log(JSON.stringify({ready:'${randomUUID()}'})))
      process.stdin.once('end',()=>setTimeout(()=>fs.unlinkSync(lock),180))
      process.stdin.resume()
    `,{mode:0o700})
    const first=await b.session(p)
    children.push(new Promise(resolve=>first.child.once('close',resolve)))
    assert.equal(existsSync(lock),true)
    if(action==='réouverture interrompue'){
      b.disconnect(p)
      const pending=b.session(p)
      const stopping=b.close()
      assert.equal(b.close(),stopping)
      await assert.rejects(pending,/fermeture/)
      assert.equal(await stopping,true)
      assert.equal(b.links.size,0)
    }
    if(action==='refus d’une autre fenêtre'){
      const second=new Bridge({store,binary})
      try{
        await assert.rejects(second.session(p),/Identité encore occupée/)
        assert.equal(await b.session(p),first)
        assert.equal(existsSync(lock),true)
      }finally{await second.close()}
    }
    if(action==='désactivation'){
      b.disconnect(p)
      const [a,c]=await Promise.all([b.session(p),b.session(p)])
      children.push(new Promise(resolve=>a.child.once('close',resolve)))
      assert.equal(a,c)
      assert.notEqual(a,first)
      assert.equal(first.child.exitCode,0)
    }
    await b.close()
    assert.equal(existsSync(lock),false)
    await assert.rejects(b.session(p),/fermeture/)
  })
}

test('362 - le contrôle de version observe seulement la liaison ouverte du bon dossier',async t=>{
  const root=mkdtempSync(join(tmpdir(),'bridget-version-'))
  const store=new Store(':memory:'),b=new Bridge({store,binary:'interdit'})
  t.after(()=>{store.close();rmSync(root,{recursive:true,force:true})})
  const p=store.editProject(store.project(root).id,{settings:{bridget:true}})
  b.session=()=>assert.fail('Pas de création de liaison')
  const calls=[]
  let status={running:true,build_id:'530243748e8a',agents:['privé']}
  const link={project:p,address:randomUUID(),waiters:new Map(),call:async(action,args)=>{
    calls.push([action,args])
    return status
  }}
  assert.equal(await b.runningBuild(p),null)
  b.links.set(p.identity,link)
  assert.equal(await b.runningBuild({...p,root:root+'/autre'}),null)
  link.waiters.set(3,{})
  assert.equal(await b.runningBuild(p),null)
  link.waiters.clear()
  assert.equal(await b.runningBuild(p),'530243748e8a')
  assert.deepEqual(calls,[['bridget_status',{}]])
  status.running=false
  assert.equal(await b.runningBuild(p),null)
  status={running:true,build_id:'version non attestée'}
  assert.equal(await b.runningBuild(p),null)
  status.build_id='8ad062f42971'
  const reading=b.runningBuild(p)
  b.links.delete(p.identity)
  assert.equal(await reading,null)
})
