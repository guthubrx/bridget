import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync, writeFileSync, symlinkSync, rmSync, mkdirSync,realpathSync} from 'node:fs'
import {randomUUID} from 'node:crypto'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {execFileSync} from 'node:child_process'
import { Store } from '../main/store.mjs'
import { Workspace } from '../main/workspace.mjs'
import { Local, shortRequest } from '../main/local.mjs'

test('la voix garde son format WAV sur la liaison du bureau et du navigateur',{skip:process.platform!=='darwin'},async()=>{
  const voice=await new Local().speak({must:()=>({role:'assistant',body:'Bonjour.'}),pref:()=>({})},1)
  const {audio}=JSON.parse(JSON.stringify(voice))
  assert.equal(typeof audio,'string')
  const bytes=Buffer.from(audio,'base64')
  assert.equal(bytes.toString('ascii',0,4),'RIFF')
  assert.equal(bytes.toString('ascii',8,12),'WAVE')
  assert.ok(bytes.length>44)
})

test('la synthèse ne reçoit que la question et la réponse originale',async ()=>{
  const request=shortRequest('local','Question','Réponse','summary')
  assert.equal(request.messages.length,2)
  assert.deepEqual(JSON.parse(request.messages[1].content),{question:'Question',reponse:'Réponse'})
  assert.equal(request.think,false)
  assert.ok(!request.tools)
  const s=new Store(':memory:'),p=s.project('/projet')
  const a=s.agent(p.id,{name:'Lina',kind:'local'})
  const f=s.newThread(a.id)
  const key=randomUUID()
  s.begin({thread:f.id,key,text:'Question',kind:'local',payload:{target:a.id,question:'Question',mandate:'secret'},version:0})
  s.claim(key)
  const j=s.progress(key,'finished',{body:'Réponse complète',events:[{text:'commande confidentielle'}]})
  s.setPref('prefs',{writer:'local'})
  const model=new Local()
  model.generate=async request=>{
    assert.ok(!JSON.stringify(request).includes('secret'))
    assert.ok(!JSON.stringify(request).includes('confidentielle'))
    return {texte:'Voici la réponse courte.'}
  }
  await model.transform(s,j.result,'summary')
  const saved=s.thread(f.id).messages.at(-1)
  assert.equal(saved.body,'Réponse complète')
  assert.equal(saved.summary,'Voici la réponse courte.')
  s.editThread(f.id,{title:'Titre choisi'})
  await model.transform(s,j.result,'title')
  assert.equal(s.getThread(f.id).title,'Titre choisi')
  s.close()
})

test('lecture locale, pièce immuable, Git et refus des évasions',async t=>{
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'bridget-local-')))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const root=join(dir,'travail')
  mkdirSync(root)
  const git=(...args)=>execFileSync('/usr/bin/git',args,{cwd:root})
  git('init','-q')
  const store=new Store(':memory:')
  t.after(()=>store.close())
  const work=new Workspace(store,join(dir,'pieces'))
  const p=await work.project(root)
  writeFileSync(join(dir,'privé'),'confidentiel')
  symlinkSync(join(dir,'privé'),join(root,'lien'))
  writeFileSync(join(root,'note.txt'),'texte avant')
  git('add','note.txt')
  const f=await work.attach(p,join(root,'note.txt'))
  writeFileSync(join(root,'note.txt'),'texte après')
  assert.ok((await work.diff(p)).text.includes('texte après'))
  assert.equal((await work.content(p,[f],false))[0].text,'texte avant')
  assert.equal((await work.preview(p,'note.txt')).text,'texte après')
  assert.ok(!(await work.list(p)).some(x=>x.name==='lien'))
  await assert.rejects(work.preview(p,'../privé'))
  await assert.rejects(work.preview(p,'lien'))
  await assert.rejects(work.content(store.project(dir),[f],true))
  await assert.rejects(work.content(p,[{...f,id:'../privé'}],false))
  assert.equal(await work.head(p),null)
})

test('le modèle local respecte également le refus de transmettre un extrait',t=>{
  const s=new Store(':memory:'),p=s.project('/projet'),agent=s.agent(p.id,{kind:'local',name:'Local'})
  t.after(()=>s.close())
  const local=new Local(),f=s.newThread(agent.id)
  function message(text,version){
    const key=randomUUID()
    s.begin({thread:f.id,kind:'local',key,text,version,payload:{target:agent.id,handoff:s.getThread(f.id).handoff}})
    s.claim(key)
    s.progress(key,'finished',{body:'Réponse '+text})
  }
  message('privé',0)
  assert.equal(local.history(s,f,agent).length,2)
  s.changeTarget(f.id,agent.id,{localModel:'autre'},'')
  assert.deepEqual(local.history(s,s.getThread(f.id),agent),[])
  message('public',1)
  assert.deepEqual(local.history(s,s.getThread(f.id),agent).map(row=>row.content),['public','Réponse public'])
})

test('fermer le bureau attend la dernière notification des terminaux, même repliés',{skip:process.platform!=='darwin'},async t=>{
  const dir=mkdtempSync(join(tmpdir(),'bd-'))
  const home=process.env.HOME
  process.env.HOME=dir
  const w=new Workspace(null,dir)
  t.after(async()=>{
    process.env.HOME=home
    await w.close()
    rmSync(dir,{recursive:true,force:true})
  })
  let ready
  const output=new Promise(resolve=>{ready=resolve})
  const finished=[]
  const observe=data=>{
    if(data.type==='terminal'&&data.data.includes('prêt'))ready()
    if(data.type==='terminal-exit')finished.push(data.id)
  }
  const p={id:'test',root:dir}
  const id=w.terminal(p,80,20,observe)
  w.input(p,id,{data:'echo prêt\r'})
  await output
  await w.close()
  assert.deepEqual(finished,[id])
  assert.equal(w.terminals.size,0)
  await w.close()
  assert.equal(finished.length,1)
})
