import test from 'node:test'
import { mkdtempSync,realpathSync,rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { git } from '../main/workspace.mjs'
import assert from 'node:assert/strict'
import { Store } from '../main/store.mjs'
import { Links } from '../main/links.mjs'
import { allowedRemote } from '../main/network.mjs'

const head='f'.repeat(40)
const identity={branch:'affichage',repo:'exemple/bureau',head}
const link='https://github.com/exemple/bureau/pull/42'
function fixture(t,iris,reader){
  const db=new Store(':memory:')
  t.after(()=>db.db.close())
  const p=db.project('/tmp/coquille','/tmp/coquille/.git','Bureau')
  db.editProject(p.id,{settings:{iris:true}})
  const links=new Links(db,async()=>({ok:true,depot:identity.repo,source:head,branche:identity.branch,pr:link,...iris}))
  let state={...identity},count=0
  links.repository=async()=>state
  links.openPulls=async()=>{count++;return reader?.()||[]}
  const read=()=>links.publicationInfo(p.id)
  return {read,deny:()=>db.editProject(p.id,{settings:{iris:false}}),move:()=>{state={...state,branch:'autre'}},count:()=>count}
}
test('publication attestée sur le dépôt, la branche et la révision du répertoire',async t=>{
  const x=fixture(t)
  assert.ok(allowedRemote('publicationInfo'))
  const r=await x.read()
  assert.equal(r.links[0].url,link)
  assert.equal(r.links[0].via,'Iris')
  assert.equal(x.count(),0)
  x.deny()
  await assert.rejects(x.read(),/désactivé/)
})
test('un lien non prouvé est écarté et la lecture groupée ne retient que la branche locale',async t=>{
  const pr={number:42,headRefName:'affichage',isCrossRepository:false,url:link}
  const x=fixture(t,{pr:'https://github.com/tiers/bureau/pull/42'},()=>[pr,pr,
    {...pr,number:43,headRefName:'autre',url:link.replace('42','43')},
    {...pr,number:44,isCrossRepository:true,url:link.replace('42','44')},
    {...pr,number:45,url:link.replace('42','45?sortie')},
    {...pr,number:46,url:'https://autre.invalid/exemple/bureau/pull/46'}])
  const [a,b]=await Promise.all([x.read(),x.read()])
  assert.equal(a.links.length,1)
  assert.equal(b.links[0].via,'GitHub')
  assert.equal(x.count(),1)
  x.move()
  assert.deepEqual((await x.read()).links.map(r=>r.number),[43])
})
test('aucun rapprochement sur le nom ou une source périmée',async t=>{
  for(const other of [{depot:'tiers/bureau'},{branche:'autre'},{source:'e'.repeat(40)},{pr:link+'/files'}]){
    assert.deepEqual((await fixture(t,other).read()).links,[])
  }
  const x=fixture(t,{pr:null},()=>{x.move();return []})
  await assert.rejects(x.read(),/changé/)
})

test('un dossier simple ou sans premier enregistrement ne lance aucune recherche de publication',async t=>{
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'dossier-')))
  const db=new Store(':memory:')
  t.after(()=>{db.db.close();rmSync(dir,{recursive:true,force:true})})
  const p=db.project(dir)
  db.editProject(p.id,{settings:{iris:true}})
  let calls=0
  const links=new Links(db,async()=>{calls++})
  assert.deepEqual((await links.publicationInfo(p.id)).links,[])
  await git(dir,['init','-b','main'])
  const empty=await links.publicationInfo(p.id)
  assert.equal(empty.branch,'main')
  assert.deepEqual(empty.links,[])
  assert.equal(calls,0)
})
