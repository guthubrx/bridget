import {test} from 'node:test'
import assert from 'node:assert/strict'
import {linkType,preferred,rememberLink} from '../renderer/link-choice.mjs'
import {visualPath} from '../renderer/code-text.mjs'
import {prose} from '../renderer/prose.mjs'
import {documentBytes} from '../main/external-document.mjs'

test('les choix locaux sont indépendants et réversibles',()=>{
  const data=new Map(),storage=k=>({lire:()=>data.get(k),ecrire:v=>data.set(k,v)})
  for(const [path,type] of [['maquette.HTM','html'],['image.jpg','image'],['doc.PDF','pdf'],['https://site.test/a.png','web'],['lib/app.js','text']]){
    assert.equal(linkType(path),type)
    assert.equal(preferred(storage,type,false),'pane')
    rememberLink(storage,type,'system')
    assert.equal(preferred(storage,type,false),'system')
    rememberLink(storage,type,'pane')
    assert.equal(preferred(storage,type,true),'pane')
  }
  assert.equal(visualPath('/travail/plan.pdf','/travail'),'plan.pdf')
  assert.match(prose('[Fiche](plan.pdf)'),/data-act="sourcePath"/)
  assert.match(prose('https://exemple.fr/plan'),/data-act="link"/)
})
test('le navigateur reçoit uniquement un document au format imposé',()=>{
  assert.throws(()=>documentBytes({type:'app',text:'bonjour'}))
  assert.throws(()=>documentBytes({type:'pdf',pdf:'YQ=='}))
  assert.throws(()=>documentBytes({type:'image',src:'data:text/html;base64,YQ=='}))
  const {name,bytes}=documentBytes({type:'html',text:'</iframe><script>alert(1)</script>'})
  assert.equal(name,'document.html')
  assert.match(bytes.toString(),/sandbox="allow-scripts"/)
  assert.doesNotMatch(bytes.toString(),/<script>/)
})

test('le Finder ne révèle que les fichiers du projet, sans suivre les liens',async t=>{
  const {revealPath}=await import('../main/external-document.mjs')
  const {mkdtemp,realpath,rm,writeFile,symlink}=await import('node:fs/promises')
  const {tmpdir}=await import('node:os')
  const {join}=await import('node:path')
  const root=await realpath(await mkdtemp(join(tmpdir(),'liens-')))
  t.after(()=>rm(root,{recursive:true,force:true}))
  await writeFile(join(root,'plan.pdf'),'%PDF-1.6')
  await symlink(join(root,'plan.pdf'),join(root,'alias.pdf'))
  assert.equal(await revealPath(root,'plan.pdf'),join(root,'plan.pdf'))
  for(const path of ['../test.pdf',join(root,'plan.pdf'),'alias.pdf','.git/config'])await assert.rejects(revealPath(root,path))
})

test('une page autonome de 12 Mio s’ouvre aussi dans le navigateur du poste',()=>{
  const text='<h1>Rapport</h1>'+' '.repeat(12*1024*1024-16)
  const {bytes}=documentBytes({type:'html',text})
  assert.ok(bytes.includes('sandbox="allow-scripts"'))
  assert.ok(bytes.includes('&lt;h1&gt;Rapport&lt;/h1&gt;'))
  assert.throws(()=>documentBytes({type:'html',text:text+'x'}))
  assert.throws(()=>documentBytes({type:'text',text}))
  assert.doesNotMatch(prose('![Avant](file:///exemple/02.png)'),/!<button/)
})
