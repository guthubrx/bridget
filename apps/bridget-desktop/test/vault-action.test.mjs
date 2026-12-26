import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, writeFileSync, realpathSync, rmSync, readFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID,createHash } from 'node:crypto'
import { sample } from './vault-witness.mjs'
import { VaultTarget, hideOutput, actionFor } from '../main/vault-action.mjs'

const spec={kind:'get',url:'https://example.org/data',header:'bearer'}
test('Remise, destination exacte et refus des adresses non contrôlées',()=>{
  const ok=actionFor(spec,[])
  assert.equal(ok.url,spec.url)
  assert.equal(ok.header,'bearer')
  for(const url of ['http://example.org','https://user@example.org','https://localhost','https://example.org/?value=foo','https://example.org/#foo','https://example.org:9001','https://127.0.0.1','https://example.org/../a'])assert.throws(()=>actionFor({...spec,url},[]))
  assert.throws(()=>actionFor({...spec,header:'Cookie'},[]))
  assert.throws(()=>actionFor({...spec,arguments:['unexpected']},[]))
  assert.throws(()=>actionFor({kind:'program',id:'unknown'},[]))
})
test('Les flux séparés ne peuvent divulguer la valeur, même coupée ou encodée',()=>{
  const key=sample()+'!? /'
  const out=hideOutput([Buffer.from('test '+key.slice(0,4)),Buffer.from(key.slice(4)+' '+encodeURIComponent(key)+' '+Buffer.from(key).toString('base64'))],Buffer.from(key))
  assert.equal(out,'test [masqué] [masqué] [masqué]')
})
test('Action exacte, refus de doublon après perte de réponse et après redémarrage',async t=>{
  const dir=mkdtempSync(join(realpathSync(tmpdir()),'cible-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const program=join(dir,'controle')
  const src='#!/bin/sh\nread -r line\nprintf "%s" "$line"\nprintf "%s" "$line" >&2\nprintf x >> '+JSON.stringify(join(dir,'nombre'))+'\n'
  writeFileSync(program,src,{mode:0o700})
  const programs=[{id:'essai',name:'Essai privé',program,sha256:createHash('sha256').update(src).digest('hex')}]
  const target=new VaultTarget({id:'poste',owner:'source',home:dir,programs})
  const action={kind:'program',id:'essai'}
  const request={op:'prepare',id:randomUUID(),target:'poste',action}
  for(const sender of ['autre','poste'])await assert.rejects(target.accept(sender,request))
  await assert.rejects(target.accept('source',{...request,target:'autre'}))
  const prepared=await target.accept('source',request)
  const key=sample(),data=Buffer.from(key).toString('base64')
  const use={op:'apply',target:'poste',id:request.id,ticket:prepared.ticket,data}
  await assert.rejects(target.accept('source',{...use,ticket:randomUUID()}))
  const calls=await Promise.allSettled([target.accept('source',use),target.accept('source',use)])
  assert.equal(calls.filter(r=>r.status==='fulfilled').length,1)
  const result=calls.find(r=>r.status==='fulfilled').value
  assert.deepEqual(result,{kind:'program',status:0,hidden:true})
  assert.equal(readFileSync(join(dir,'nombre'),'utf8'),'x')
  assert.equal(statSync(program).mode&0o777,0o700)
  const next=new VaultTarget({id:'poste',owner:'source',home:dir,programs})
  await assert.rejects(next.accept('source',use))
  await assert.rejects(next.accept('source',request))
  assert.ok(!JSON.stringify(result).includes(key))
  const p={...request,id:randomUUID()}
  const x=await next.accept('source',p)
  writeFileSync(program,src+'\n')
  await assert.rejects(next.accept('source',{...use,id:p.id,ticket:x.ticket}))
  assert.equal(readFileSync(join(dir,'nombre'),'utf8'),'x')
})
