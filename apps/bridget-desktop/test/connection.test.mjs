import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { sendLocal, socketPath } from '../main/connection.mjs'

test('un appel local ne dépend jamais d’une connexion que le service vient de fermer',async t=>{
  const dir=mkdtempSync('/tmp/bur-')
  const used=new WeakSet()
  const server=createServer((req,res)=>{
    if(used.has(req.socket))return req.socket.destroy()
    used.add(req.socket)
    req.resume().on('end',()=>res.end(JSON.stringify({ok:true,value:'reçu'})))
  })
  t.after(()=>{server.closeAllConnections();server.close();rmSync(dir,{recursive:true})})
  await new Promise(done=>server.listen(socketPath(dir),done))
  for(let i=0;i<3;i++)assert.equal(await sendLocal(dir,{name:'rights'}),'reçu')
})
