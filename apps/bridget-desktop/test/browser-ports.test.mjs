import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync,rmSync,writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join,resolve } from 'node:path'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { BrowserPorts,localPath,Forward } from '../main/browser-ports.mjs'

test('Une adresse ne peut pas changer la destination ou demander un fichier privé',()=>{
  for(const path of ['http://example.test/','//localhost/','/\\host','/a/../.env','/%2eenv','/x/%252egit/HEAD','/json/version','/@fs/etc/passwd','/\rX','/bla#suite']){
    assert.throws(()=>localPath(path))
  }
  assert.equal(localPath('/assets/a.js?t=24'),'/assets/a.js?t=24')
})

test('Découverte locale puis port repris. Le nouveau processus ne reçoit aucune requête',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'bridget-appli-'))
  t.after(()=>rmSync(dir,{recursive:true}))
  const program=join(dir,'server.js')
  writeFileSync(program,"const s=require('node:http').createServer((r,w)=>{w.setHeader('content-type','text/plain');w.end(r.url+' '+(r.headers.cookie||'sans cookie'))});s.listen(0,'127.0.0.1',()=>console.log(s.address().port));process.stdin.on('end',()=>s.close());process.stdin.on('data',()=>{process.chdir('..');console.log('déplacé')});process.stdin.resume()")
  const child=spawn(process.execPath,[program],{cwd:dir,stdio:['pipe','pipe','inherit']})
  t.after(()=>child.stdin.end())
  const port=Number(String((await once(child.stdout,'data'))[0]))
  const apps=new BrowserPorts(()=>[{root:dir,name:'Site'}])
  const unrelated=new BrowserPorts(()=>[{root:resolve('test'),name:'Autre'}])
  assert.ok(!(await unrelated.list()).some(row=>row.port===port))
  const item=(await apps.list()).find(r=>r.port===port)
  assert.ok(item)
  assert.equal(item.label,'Site')
  assert.deepEqual(Object.keys(item).sort(),['id','label','port'])
  const forward=new Forward(await apps.resolve(item.id))
  t.after(()=>forward.close())
  const response=await forward.fetch({path:'/exemple',headers:{cookie:'secret'}})
  assert.equal(Buffer.from(response.data,'base64').toString(),'/exemple sans cookie')
  child.stdin.write('changer')
  await once(child.stdout,'data')
  await assert.rejects(forward.fetch({path:'/hors-projet'}))
  child.stdin.end()
  await once(child,'close')
  let calls=0
  const other=createServer((req,res)=>{calls++;res.end('autre')})
  t.after(()=>other.close())
  other.listen(port,'127.0.0.1')
  await once(other,'listening')
  await assert.rejects(forward.fetch({path:'/lire'}))
  await assert.rejects(apps.resolve(item.id))
  assert.equal(calls,0)
})
