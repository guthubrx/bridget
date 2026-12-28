import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { connectWindow, sendLocal, socketPath } from '../main/connection.mjs'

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

test('362 - le poste distingue le retrait du rappel de sa programmation avant tout envoi',async t=>{
  const dir=mkdtempSync('/tmp/bur-')
  const questions=[]
  const window=connectWindow({dir,emit:()=>{},confirm:async(...q)=>{questions.push(q);return false}})
  t.after(async()=>{await window.close();rmSync(dir,{recursive:true})})
  const request={name:'Profil de contrôle',due:2_000_000_000,label:'Lire les mesures'}
  assert.equal(await window.call('profileWake',request),null)
  assert.equal(await window.call('profileWake',{...request,action:'withdraw'}),null)
  assert.match(questions[0][1],/Lire les mesures/)
  assert.equal(questions[1][0],'Annuler ce rappel ?')
  assert.match(questions[1][1],/^Profil de contrôle · /)
  assert.doesNotMatch(questions[1][1],/Lire les mesures|undefined/)
  await assert.rejects(window.call('profileWake',{...request,action:'invalid'}),/inconnue/)
  assert.equal(questions.length,2)
})
