import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,writeFileSync,readFileSync,symlinkSync,rmSync,readdirSync,mkdirSync,realpathSync} from 'node:fs'
import {tmpdir,homedir} from 'node:os'
import {join} from 'node:path'
import {desktopService} from '../main/service.mjs'
import {allowedRemote} from '../main/network.mjs'

function setup(t){
  const dir=mkdtempSync(join(tmpdir(),'bridget-projet-'))
  const parent=realpathSync(mkdtempSync(join(homedir(),'.bridget-projet-test-')))
  const service=desktopService({dir,binary:'/bin/true',emit:()=>{},pick:async()=>[],confirm:async()=>false})
  t.after(async()=>{
    await service.close()
    for(const root of [dir,parent])rmSync(root,{recursive:true,force:true})
  })
  return {parent,dir,store:service.store,create:service.commands.createProject}
}
test('nouveau projet du Bureau, fil vide et ouverture explicite sans doublon',async t=>{
  const {create,parent,store}=setup(t)
  assert.equal(allowedRemote('createProject'),true)
  const name='Les façades',path=join(parent,name)
  const [a,b]=await Promise.all([create({parent,name}),create({parent,name})])
  const first=a.exists?b:a
  assert.deepEqual(a.exists?a:b,{exists:true,path})
  const project=store.must('projects',first.project)
  assert.equal(project.root,path)
  assert.equal(project.name,name)
  assert.equal(project.settings.bridget,true)
  assert.equal(project.settings.readOnly,true)
  assert.equal(project.collapsed,false)
  assert.deepEqual(readdirSync(path),[])
  const thread=store.thread(first.thread)
  assert.equal(thread.messages.length,0)
  assert.equal(store.all('SELECT * FROM jobs').length,0)
  assert.deepEqual(await create({parent,name,openExisting:true}),first)
  assert.equal(store.all('SELECT * FROM threads').length,1)
})
test('un dossier existant attend un choix et garde son contenu',async t=>{
  const {create,parent,store}=setup(t)
  const name='Archives',path=join(parent,name),file=join(path,'notes.txt')
  mkdirSync(path)
  writeFileSync(file,'original')
  assert.deepEqual(await create({parent,name}),{exists:true,path})
  assert.equal(store.all('SELECT * FROM projects').length,0)
  await assert.rejects(create({parent,name,openExisting:'false'}))
  store.setPref('launch',{time:Date.now()})
  const opened=await create({parent,name,openExisting:true})
  assert.equal(store.must('projects',opened.project).root,path)
  assert.equal(store.must('projects',opened.project).settings.readOnly,undefined)
  store.editProject(opened.project,{settings:{bridget:false,readOnly:true}})
  await create({parent,name,openExisting:true})
  assert.deepEqual(store.must('projects',opened.project).settings,{bridget:false,readOnly:true})
  assert.equal(readFileSync(file,'utf8'),'original')
  await assert.rejects(create({parent,name:'Inconnu',openExisting:true}))
  assert.deepEqual(readdirSync(parent),[name])
})
test('le nom reste un seul dossier, sans traversée, lien ni écrasement',async t=>{
  const {create,parent,dir,store}=setup(t)
  writeFileSync(join(parent,'Fichier'),'intact')
  symlinkSync(dir,join(parent,'Lien'))
  for(const name of ['',' ','.','..','../hors','a/b','a\\b','Fichier','Lien','a\nnom','🌍'.repeat(65)]){
    await assert.rejects(create({parent,name}))
  }
  await assert.rejects(create({parent,name:'Lien',openExisting:true}))
  await assert.rejects(create({parent:dir,name:'hors'}))
  assert.deepEqual(readdirSync(parent).sort(),['Fichier','Lien'])
  assert.equal(store.all('SELECT * FROM projects').length,0)
})
