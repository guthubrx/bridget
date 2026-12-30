import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync, writeFileSync, symlinkSync, rmSync, mkdirSync,realpathSync} from 'node:fs'
import {randomUUID} from 'node:crypto'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {execFileSync} from 'node:child_process'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { Store } from '../main/store.mjs'
import { Workspace } from '../main/workspace.mjs'
import { Local, shortRequest, speechText, speechSegments } from '../main/local.mjs'

import { allowedRemote } from '../main/network.mjs'

test('speechText nettoie le code, les liens bruts et les chemins longs',()=>{
  const raw='### Titre\nVoici **le bilan** avec [Kairn](https://roadmap.cartae.app), `/Volumes/8TB2/projet/a.txt` et /Users/moi/secret/fichier.txt.\n```js\nconst x = 1\n```\nSuite après le code.'
  const cleaned=speechText(raw)
  assert.ok(!cleaned.includes('const x'))
  assert.ok(!cleaned.includes('/Users/moi'))
  assert.ok(!cleaned.includes('/Volumes/8TB2'))
  assert.ok(!cleaned.includes('https://'))
  assert.ok(cleaned.includes('le bilan'))
  assert.ok(cleaned.includes('Kèrne'))
  assert.ok(cleaned.includes('Suite après le code.'))
  assert.equal(speechText('```sh\necho ok\n```'),'Réponse technique uniquement.')
  assert.equal(speechText('En service depuis 15 h 57 sur `gemini-4-neon`.'),'En service depuis quinze heures cinquante-sept sur Gémini quatre néon.')
  assert.equal(speechText('Build 1.4.12 at 15:57.','en'),'Build 1.4.12 at 15:57.')
})

test('speechSegments découpe une longue réponse avec un premier passage court',()=>{
  const long='Première phrase claire sur le déploiement complet des trois postes et du service vocal local. '+
    'Deuxième paragraphe plus long qui détaille les six machines, le contrôle de version et la vérification finale. '.repeat(6)
  const segments=speechSegments(long)
  assert.ok(segments.length>=3)
  assert.ok(segments[0].length<=95)
  assert.ok(segments.every(s=>s.length<=320))
})

test('voicePrefs reste autorisé à distance sans ouvrir settings',()=>{
  assert.equal(allowedRemote('voicePrefs',{}),true)
  assert.equal(allowedRemote('settings',{}),true)
})

test('la voix utilise Kyutai en priorité par segments sans Ollama, avec repli macOS',async t=>{
  const fakeWav=Buffer.concat([Buffer.from('RIFF'),Buffer.alloc(4),Buffer.from('WAVEfmt '),Buffer.alloc(48)])
  const calls=[]
  const server=createServer((req,res)=>{
    if(req.url==='/voices'){
      res.writeHead(200,{'Content-Type':'application/json'})
      res.end(JSON.stringify({ok:true,engine:'kyutai-pocket-tts',defaultVoice:'kyutai:estelle',cloning:false,
        pendingCustomVoices:['Sophie'],voices:[{id:'kyutai:estelle',label:'Estelle (Kyutai, FR)',lang:'fr',kind:'builtin'}]}))
      return
    }
    if(req.url==='/synthesize'){
      let body=''
      req.on('data',c=>{body+=c})
      req.on('end',()=>{
        const parsed=JSON.parse(body)
        calls.push(parsed)
        if(parsed.voice==='kyutai:custom:sophie'){
          res.writeHead(403,{'Content-Type':'application/json'})
          res.end(JSON.stringify({ok:false,error:'Clonage non activé.'}))
          return
        }
        res.writeHead(200,{'Content-Type':'audio/wav','X-TTS-Voice':parsed.voice,'X-TTS-Duration-Ms':'1800'})
        res.end(fakeWav)
      })
      return
    }
    res.writeHead(404);res.end()
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>server.close())
  const prevUrl=process.env.BRIDGET_TTS_URL
  process.env.BRIDGET_TTS_URL='http://127.0.0.1:'+server.address().port
  t.after(()=>{if(prevUrl===undefined)delete process.env.BRIDGET_TTS_URL;else process.env.BRIDGET_TTS_URL=prevUrl})

  const local=new Local()
  const catalog=await local.voices()
  assert.equal(catalog.engine,'kyutai')
  assert.equal(catalog.defaultVoice,'kyutai:estelle')
  assert.deepEqual(catalog.pendingCustomVoices,['Sophie'])
  assert.ok(catalog.voices.some(v=>v.id==='kyutai:estelle'))

  const longBody=('Voici un bilan complet de la livraison sur les six machines actives. ').repeat(12)
  const fakeStore={must:()=>({role:'assistant',body:longBody}),pref:()=>({})}
  const first=await local.speak(fakeStore,1,{segment:0,source:'body'})
  assert.equal(first.engine,'kyutai')
  assert.equal(first.voice,'kyutai:estelle')
  assert.equal(first.segment,0)
  assert.ok(first.total>=2)
  assert.equal(Buffer.from(first.audio,'base64').toString('ascii',0,4),'RIFF')
  const second=await local.speak(fakeStore,1,{segment:1,source:'body'})
  assert.equal(second.segment,1)
  assert.equal(calls.length,2)
  assert.notEqual(calls[0].text,calls[1].text)
  const spoken={getThread:()=>({agent:'a'}),must:table=>table==='agents'?{name:'Pilote'}:{thread:'t',role:'assistant',body:longBody},pref:()=>({})}
  await local.speak(spoken,1,{segment:0,source:'body',announce:true})
  assert.match(calls.at(-1).text,/^Pilote\. /)
  await local.speak(spoken,1,{segment:1,source:'body',announce:true})
  assert.doesNotMatch(calls.at(-1).text,/^Pilote\. /)
  const frStore={must:()=>({role:'assistant',body:'À 15 h 57 sur 19 endroits avec Gemini.'}),pref:()=>({voice:'kyutai:estelle'})}
  const frRes=await local.speak(frStore,1,{segment:0,source:'body'})
  assert.equal(frRes.text,'À 15 h 57 sur 19 endroits avec Gemini.')
  assert.equal(calls.at(-1).text,'À quinze heures cinquante-sept sur dix-neuf endroits avec Gémini.')
  const enStore={must:()=>({role:'assistant',body:'Build 1.4.12 ready at 15:57.'}),pref:()=>({voice:'kyutai:alba'})}
  const enRes=await local.speak(enStore,1,{segment:0,source:'body'})
  assert.equal(enRes.text,'Build 1.4.12 ready at 15:57.')
  assert.equal(calls.at(-1).text,'Build 1.4.12 ready at 15:57.')
  await assert.rejects(local.speak({must:()=>({role:'assistant',body:'Bonjour.'}),pref:()=>({voice:'kyutai:custom:sophie'})},1),/Clonage non activé/)
})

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

test('le modèle local respecte également le refus de transmettre un extrait',async t=>{
  const s=new Store(':memory:'),p=s.project('/projet'),agent=s.agent(p.id,{kind:'local',name:'Local'})
  t.after(()=>s.close())
  const {prepareLocalHistory}=await import('../main/branches.mjs')
  const f=s.newThread(agent.id)
  function message(text,version){
    const key=randomUUID()
    s.begin({thread:f.id,kind:'local',key,text,version,payload:{target:agent.id,handoff:s.getThread(f.id).handoff}})
    s.claim(key)
    s.progress(key,'finished',{body:'Réponse '+text})
  }
  message('privé',0)
  assert.equal((await prepareLocalHistory(s,f,agent)).messages.length,2)
  s.changeTarget(f.id,agent.id,{localModel:'autre'},'')
  assert.deepEqual((await prepareLocalHistory(s,s.getThread(f.id),agent)).messages,[])
  message('public',1)
  assert.deepEqual((await prepareLocalHistory(s,s.getThread(f.id),agent)).messages.map(row=>row.content),['public','Réponse public'])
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

test('rapports publiés : fil et citation exacts, image de plus de 4 Mio, aucun accès par un lien interne',async t=>{
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'rapports-')))
  const s=new Store(':memory:'),p=s.project(join(dir,'projet'))
  t.after(()=>{s.close();rmSync(dir,{recursive:true,force:true})})
  const a=s.agent(p.id,{kind:'auto',name:'Pilote'}),f=s.newThread(a.id,'Suivi')
  const work=new Workspace(s,join(dir,'pieces')),root=join(dir,'rapports'),alias=join(dir,'alias')
  mkdirSync(root)
  const size=5*1024*1024,path=join(alias,'photo.png')
  const image=Buffer.alloc(size)
  image.writeUInt32BE(0x89504e47)
  writeFileSync(join(root,'photo.png'),image)
  const mention='`'+path+'`'
  s.message(f.id,'user',mention)
  s.message(f.id,'assistant',mention.replace('photo.png','photo.png.jpg'))
  const rules=join(dir,'published-reports.json')
  writeFileSync(rules,JSON.stringify({[p.id]:{alias,root}}))
  await assert.rejects(work.preview(p,path,f.id),/hors du projet/)
  s.history.saveStep(f.id,'session',{ref:'1',position:1,time:Date.now(),kind:'note',status:'completed',label:'Photo',detail:{text:mention}})
  assert.equal((await work.preview(p,path,f.id)).src.length,Math.ceil(size/3)*4+22)
  await assert.rejects(work.preview(p,path,s.newThread(a.id,'Autre').id))
  await assert.rejects(work.preview(p,path))
  await assert.rejects(work.preview(p,path.replace('photo','../photo'),f.id))
  symlinkSync(join(root,'photo.png'),join(root,'copie.png'))
  const copy=join(alias,'copie.png')
  s.message(f.id,'assistant','[Photo]('+copy+')')
  await assert.rejects(work.preview(p,copy,f.id))
  rmSync(rules)
  await assert.rejects(work.preview(p,path,f.id))
})

test('un lien de maquette externe ne lit que la copie publiée pour ce projet',async t=>{
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'exposition-')))
  const s=new Store(':memory:'),p=s.project(join(dir,'a')),other=s.project(join(dir,'b'))
  t.after(()=>{s.close();rmSync(dir,{recursive:true,force:true})})
  const work=new Workspace(s,join(dir,'pieces')),path=join(dir,'maquette.html')
  writeFileSync(path,'privé')
  await assert.rejects(work.preview(p,path))
  const {createHash}=await import('node:crypto')
  await work.saveBytes(p,'maquette.html',Buffer.from('publication'),'citation:'+createHash('sha256').update(path).digest('hex'))
  assert.equal((await work.preview(p,path)).text,'publication')
  await assert.rejects(work.preview(other,path))
  await assert.rejects(work.preview(p,join(dir,'autre.html')))
})

test('les annonces de méthode sont exclues du résumé automatique sauf demande explicite',()=>{
  const consigne=kind=>shortRequest('local','Question','Réponse',kind).messages[0].content
  assert.match(consigne('summary'),/Omets les annonces.*sauf si la question demande explicitement/)
  assert.doesNotMatch(consigne('title'),/compétences/)
})

test('une conversation locale garde la main sur son arrêt, sans minuterie de dix minutes',async t=>{
  const local=new Local({imageData:async()=>[]})
  const timeouts=[]
  const timeout=AbortSignal.timeout.bind(AbortSignal)
  t.mock.method(AbortSignal,'timeout',ms=>{timeouts.push(ms);return timeout(ms)})
  const started=Promise.withResolvers()
  t.mock.method(globalThis,'fetch',async(_url,{signal})=>{
    started.resolve()
    return new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}))
  })
  const pending=local.chat('discussion',{messages:[{role:'user',content:'Travail long'}]},[],()=>{})
  await started.promise
  local.cancel('discussion')
  await assert.rejects(pending,{name:'AbortError'})
  assert.equal(local.active.size,0)
  assert.deepEqual(timeouts,[])
})

test('un projet parent ne masque pas les rapports cités dans le fil du projet d’origine',async t=>{
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'publications-')))
  const s=new Store(':memory:'),p=s.project(join(dir,'source')),parent=s.project(dir)
  t.after(()=>{s.close();rmSync(dir,{recursive:true,force:true})})
  const a=s.agent(p.id,{kind:'auto',name:'Pilote'}),f=s.newThread(a.id,'Suivi')
  const work=new Workspace(s,join(dir,'pieces')),root=join(dir,'rapports'),alias=join(dir,'reserve')
  mkdirSync(root)
  symlinkSync(root,alias)
  writeFileSync(join(dir,'published-reports.json'),JSON.stringify({[p.id]:{alias,root}}))
  const image=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64')
  writeFileSync(join(root,'02.png'),image)
  const citation='![Vue](file://'+alias+'/02.png)'
  s.message(f.id,'assistant',citation)
  const data=await work.preview(parent,'reserve/02.png',f.id)
  assert.equal(data.path,'reserve/02.png')
  assert.equal(data.src,'data:image/png;base64,'+image.toString('base64'))
  await assert.rejects(work.preview(parent,'reserve/02.png'))
  await assert.rejects(work.preview(parent,'reserve/02.png',s.newThread(a.id,'Autre').id))
  await assert.rejects(work.preview(parent,'reserve/../reserve/02.png',f.id))
  await assert.rejects(work.inside(parent,'reserve/02.png'))
  writeFileSync(join(root,'03.png'),image)
  await assert.rejects(work.preview(parent,'reserve/03.png',f.id))
  symlinkSync(join(root,'02.png'),join(root,'04.png'))
  s.message(f.id,'assistant',citation.replace('02.png','04.png'))
  await assert.rejects(work.preview(parent,'reserve/04.png',f.id))
  const page='<h1>Rapport</h1>'+' '.repeat(12*1024*1024-16)
  writeFileSync(join(root,'vue du jour.html'),page)
  s.message(f.id,'assistant','[Vue](file://'+alias+'/vue%20du%20jour.html)')
  const result=await work.preview(parent,'reserve/vue du jour.html',f.id)
  assert.equal(result.text.length,page.length)
  assert.ok(result.text.startsWith('<h1>Rapport</h1>'))
  writeFileSync(join(root,'vue du jour.html'),page+'x')
  await assert.rejects(work.preview(parent,'reserve/vue du jour.html',f.id),/12 Mio/)
})

test('un bilan publié n’ouvre que ses liens directs, sur le poste du fil et dans la racine autorisée',async t=>{
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'bilan-')))
  const s=new Store(':memory:'),p=s.project(join(dir,'source')),other=s.project(dir)
  t.after(()=>{s.close();rmSync(dir,{recursive:true,force:true})})
  const a=s.agent(p.id,{kind:'auto',name:'Pilote'}),f=s.newThread(a.id,'Suivi')
  const work=new Workspace(s,join(dir,'pieces')),root=join(dir,'rapports'),alias=join(dir,'reserve')
  mkdirSync(join(root,'jour'),{recursive:true})
  symlinkSync(root,alias)
  const rules=join(dir,'published-reports.json')
  writeFileSync(rules,JSON.stringify({[p.id]:{alias,root}}))
  const parent=join(alias,'jour','Bilan.md'),file=join(root,'jour','Bilan.md')
  const picture=join(alias,'jour','vue 1.png'),table=join(alias,'mesures.tsv')
  const body=['# Résultat','[Vue](vue%201.png)','[Mesures]('+table+')','[Bilan](autre.md)',
    '[Lien](lien.txt)','[Hors du dossier]('+dir+'/prive.txt)','[Masqué](.prive.txt)','[Détour](../autre.tsv)'].join('\n')
  writeFileSync(file,body)
  const image=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64')
  writeFileSync(picture,image)
  writeFileSync(table,'données')
  for(const path of ['prive.txt','reserve/jour/.prive.txt','reserve/jour/autre.md','reserve/autre.tsv','reserve/jour/cache.txt'])
    writeFileSync(join(dir,path),'privé')
  symlinkSync(table,join(root,'jour','lien.txt'))
  const read=path=>work.preview(p,path,f.id,parent)
  const citation='[Bilan]('+parent+')'
  s.message(f.id,'user',citation)
  await assert.rejects(read(picture))
  s.message(f.id,'assistant',citation)
  assert.equal((await work.preview(p,parent,f.id)).text,body)
  assert.equal((await read(picture)).src,'data:image/png;base64,'+image.toString('base64'))
  assert.equal((await read(table)).text,'données')
  await assert.rejects(work.preview(p,table,f.id))
  await assert.rejects(work.preview(other,table,f.id,parent))
  await assert.rejects(work.preview(p,table,s.newThread(a.id,'Ailleurs').id,parent))
  for(const path of ['prive.txt','reserve/jour/.prive.txt','reserve/jour/autre.md','reserve/autre.tsv','reserve/jour/cache.txt','reserve/jour/lien.txt'])
    await assert.rejects(read(join(dir,path)))
  writeFileSync(file,'# Bilan révisé')
  await assert.rejects(read(table),/ne figure plus/)
  writeFileSync(file,body)
  rmSync(rules)
  await assert.rejects(read(picture))
})

test('les documents du poste suivent la citation du fil sans inscrire le dossier ni accorder la modification',async t=>{
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'liens-')))
  const s=new Store(':memory:'),p=s.project(join(dir,'source')),other=s.project(dir)
  t.after(()=>{s.close();rmSync(dir,{recursive:true,force:true})})
  const a=s.agent(p.id,{kind:'auto',name:'Pilote'}),f=s.newThread(a.id,'Suivi')
  const work=new Workspace(s,join(dir,'pieces')),rules=join(dir,'published-reports.json')
  const root=join(dir,'externe'),alias=join(dir,'documents')
  mkdirSync(root)
  symlinkSync(root,alias)
  const method=join(alias,'méthode.md'),report=join(dir,'bilan.md')
  const data=join(root,'controle.tsv')
  writeFileSync(report,'# Bilan')
  writeFileSync(method,'# Méthode\n[Données]('+data+')')
  writeFileSync(data,'mesures')
  s.message(f.id,'assistant','[Bilan]('+report+')')
  s.history.saveStep(f.id,'session',{ref:'1',position:1,time:Date.now(),kind:'note',status:'completed',label:'Méthode',detail:{text:'`'+method+'`'}})
  const read=path=>work.preview(p,path,f.id)
  await assert.rejects(read(method))
  writeFileSync(rules,JSON.stringify({linkedFiles:true}))
  assert.equal((await read(report)).text,'# Bilan')
  assert.match((await read(method)).text,/Méthode/)
  await assert.rejects(work.preview(p,method,s.newThread(a.id,'Autre').id))
  await assert.rejects(work.preview(other,method,f.id))
  await assert.rejects(work.inside(other,'documents/méthode.md'))
  await assert.rejects(read(data))
  assert.equal((await work.preview(p,data,f.id,method)).text,'mesures')
  for(const name of ['.prive.md','credentials.json','secret.txt','source.key']){
    const path=join(root,name),link=path+'.md'
    writeFileSync(path,'privé')
    symlinkSync(path,link)
    s.message(f.id,'assistant','[Copie]('+link+')')
    await assert.rejects(read(link))
  }
  writeFileSync(rules,JSON.stringify({linkedFiles:false}))
  await assert.rejects(read(method))
})
