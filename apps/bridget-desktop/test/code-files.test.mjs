import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, linkSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Store } from '../main/store.mjs'
import { Workspace } from '../main/workspace.mjs'
import { allowedRemote } from '../main/network.mjs'

const before='\uFEFF// essai\r\nlet café = 2\r\n'
function setup(t){
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'extrait-')))
  const s=new Store(':memory:'),root=join(dir,'atelier')
  mkdirSync(root)
  const p=s.project(root),w=new Workspace(s,join(dir,'pieces'))
  const path='version 2.js',file=join(root,path)
  writeFileSync(file,before,{mode:0o700})
  s.setPref('launch',{time:Date.now()})
  t.after(()=>{s.close();rmSync(dir,{recursive:true,force:true})})
  return {s,p,w,path,file,dir,root}
}
test('le fichier appartient au poste et au projet indiqué, la copie respecte les octets et les droits',async t=>{
  const {w,p,file,path}=setup(t)
  assert.ok(allowedRemote('readCode')&&allowedRemote('writeCode'))
  const v=await w.readCode(p,file)
  assert.equal(v.path,path)
  assert.equal(v.text,before.slice(1).replaceAll('\r\n','\n'))
  assert.ok(v.writable)
  const data=await w.writeCode(p,{path,revision:v.revision,text:v.text.replace('2','3')})
  assert.equal(readFileSync(file,'utf8'),before.replace('2','3'))
  assert.equal(statSync(file).mode&0o777,0o700)
  assert.notEqual(data.revision,v.revision)
  assert.equal((await w.readCode(p,path)).revision,data.revision)
})
test('un lien, un chemin caché, un binaire ou un chemin externe ne donne jamais un droit',async t=>{
  const {w,p,dir,root,path,file}=setup(t)
  const other=join(dir,'autre')
  writeFileSync(other,before)
  symlinkSync(other,join(root,'cible'))
  symlinkSync(dir,join(root,'saut'))
  mkdirSync(join(root,'.git'))
  writeFileSync(join(root,'.git','test'),before)
  writeFileSync(join(root,'.env'),'TEST=exemple')
  const v=await w.readCode(p,path)
  for(const name of ['../autre',other,'saut/autre','cible','.git/test','.env','./../atelier/'+path,'','a\0b']){
    await assert.rejects(w.readCode(p,name))
    await assert.rejects(w.writeCode(p,{path:name,revision:v.revision,text:'x'}))
  }
  writeFileSync(join(root,'binaire'),Buffer.from([0x61,0,0xff]))
  await assert.rejects(w.readCode(p,'binaire'))
  const linked=join(root,'autre-nom')
  linkSync(file,linked)
  await assert.rejects(w.writeCode(p,{path,revision:v.revision,text:'x'}))
  assert.equal(readFileSync(other,'utf8'),before)
  assert.equal(readFileSync(file,'utf8'),before)
})
test('un ancien écran, une révocation ou une proposition invalide ne modifie aucun fichier',async t=>{
  const {s,p,w,path,file,root}=setup(t)
  const {revision}=await w.readCode(p,path)
  for(const text of ['a\0b','\udfff',null,'x'.repeat(1024*1024+1)])
    await assert.rejects(w.writeCode(p,{path,revision,text}))
  const change={path,revision,text:'nouveau'}
  writeFileSync(join(root,'autre'),before)
  await assert.rejects(w.writeCode(p,{...change,path:'autre'}))
  s.setPref('launch',null)
  await assert.rejects(w.writeCode(p,change))
  s.setPref('launch',{time:Date.now()})
  s.editProject(p.id,{settings:{readOnly:true}})
  await assert.rejects(w.writeCode(p,change))
  assert.equal((await w.readCode(p,path)).writable,false)
  assert.equal(readFileSync(file,'utf8'),before)
  s.editProject(p.id,{settings:{readOnly:false}})
  writeFileSync(file,'version concurrente')
  await assert.rejects(w.writeCode(p,change),/changé/)
  assert.equal(readFileSync(file,'utf8'),'version concurrente')
  assert.deepEqual(readdirSync(root).sort(),['autre',path])
})
test('deux enregistrements à partir de la même version ne peuvent pas réussir ensemble',async t=>{
  const {w,p,path,file,root}=setup(t)
  const {revision}=await w.readCode(p,path)
  const result=await Promise.allSettled(['bleu','vert'].map(text=>w.writeCode(p,{path,revision,text})))
  assert.equal(result.filter(r=>r.status==='fulfilled').length,1)
  assert.match(readFileSync(file,'utf8'),/^\uFEFF(bleu|vert)$/)
  assert.deepEqual(readdirSync(root),[path])
})

async function race(t,hook){
  const {w,p,path,file,root}=setup(t)
  const {revision}=await w.readCode(p,path)
  const worker=fileURLToPath(new URL('../main/code-file.py',import.meta.url))
  const script=`
import runpy, os, sys, json
module = runpy.run_path(sys.argv[1])
args = json.load(sys.stdin)
original = module["exchange"]
calls = []
def simultaneous(parent, alt, name):
${hook}
    calls.append(1)
module["main"].__globals__["exchange"] = simultaneous
try:
    module["main"](args, lambda: None)
    raise RuntimeError("écriture acceptée")
except module["Refusal"] as err:
    print(str(err))
`
  const msg=execFileSync('/usr/bin/python3',['-I','-B','-S','-c',script,worker],{
    encoding:'utf8',input:JSON.stringify({id:p.id,root,path,revision,text:'NOUVEAU'})})
  const copy=readdirSync(root).find(n=>n.startsWith('.bridget-'))
  assert.ok(copy&&msg.includes(copy))
  const {variants}=await w.readCode(p,path)
  assert.equal(variants.length,1)
  assert.equal(variants[0].name,copy)
  const twin=await w.readCode(p,path,copy)
  assert.equal(twin.writable,false)
  assert.equal(twin.text,readFileSync(join(root,copy),'utf8').replace(/^\uFEFF/,'').replaceAll('\r\n','\n'))
  await assert.rejects(w.readCode(p,path,'.env'))
  await assert.rejects(w.readCode(p,path,copy+'/..'))
  writeFileSync(join(root,'autre.js'),'autre')
  await assert.rejects(w.readCode(p,'autre.js',copy))
  const fake=copy.slice(0,-32)+'a'.repeat(32)
  symlinkSync(file,join(root,fake))
  await assert.rejects(w.readCode(p,path,fake))
  assert.equal((await w.readCode(p,path)).variants.length,1)
  return {current:readFileSync(file,'utf8'),variant:readFileSync(join(root,copy),'utf8')}
}
test('une substitution pendant l’échange conserve le contenu concurrent et refuse la publication',async t=>{
  const result=await race(t,`
    if not calls:
        with open(os.path.join(args["root"], "autre"), "wb") as stream:
            stream.write(b"changement simultane")
        os.replace("autre",name,src_dir_fd=parent,dst_dir_fd=parent)
    original(parent, alt, name)`)
  assert.deepEqual(result,{current:'changement simultane',variant:'\uFEFFNOUVEAU'})
})
test('une écriture externe sur le nouveau fichier juste après échange survit au conflit',async t=>{
  const result=await race(t,`
    original(parent, alt, name)
    if not calls:
        with open(os.path.join(args["root"], name), "ab") as stream:
            stream.write(b"EXTERNE")`)
  assert.deepEqual(result,{current:'\uFEFFNOUVEAUEXTERNE',variant:before})
})
test('le poste contrôle le droit du projet entre préparation et échange',async t=>{
  const {w,s,p,path,file,root}=setup(t)
  const {revision}=await w.readCode(p,path)
  const result=w.writeCode(p,{path,revision,text:'aucun changement'})
  s.editProject(p.id,{settings:{readOnly:true}})
  await assert.rejects(result,/droit/)
  assert.equal(readFileSync(file,'utf8'),before)
  assert.deepEqual(readdirSync(root),[path])
})

test('le reçu reste en cours avant la dernière autorisation, puis signale le refus',async t=>{
  const {w,p,path,file}=setup(t)
  const {revision}=await w.readCode(p,path),request=randomUUID()
  const pending=w.writeCode(p,{path,revision,text:'à refuser',request},()=>false)
  assert.equal(w.fileWrites.status(p.id,path,request).state,'pending')
  await assert.rejects(pending,/droit/)
  assert.equal(w.fileWrites.status(p.id,path,request).state,'unknown')
  assert.equal(readFileSync(file,'utf8'),before)
})
