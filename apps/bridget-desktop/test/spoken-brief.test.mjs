import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, chmodSync, rmSync, readFileSync, existsSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { Store } from '../main/store.mjs'
import { Local } from '../main/local.mjs'
import { SpokenBriefService, spokenWordCount, skillsRequested } from '../main/spoken-brief.mjs'
import { AudioCache, trimWavSilence, concatWavs, parseWavPcm, applyWavTempo, normalizeTempoRate } from '../main/audio-cache.mjs'
import { desktopService } from '../main/service.mjs'
import { allowedRemote } from '../main/network.mjs'

function makeLongText(wordCount){
  const words=['Livraison','terminée','sur','les','six','machines','actives','avec','contrôle','complet','et','zéro','défaut','visible']
  const out=[]
  for(let i=0;i<wordCount;i++)out.push(words[i%words.length])
  return out.join(' ')+'.'
}

function createFakeBriefBin(dir,logFile,modeFile){
  writeFileSync(logFile,'')
  const script=join(dir,'bridget-mock')
  writeFileSync(script,`#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const mode = fs.existsSync(${JSON.stringify(modeFile)}) ? fs.readFileSync(${JSON.stringify(modeFile)}, 'utf8').trim() : 'ok';
let stdin = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => { stdin += chunk; });
process.stdin.on('end', () => {
  if (args.includes('--pronounce')) return process.stdout.write(JSON.stringify({ version: 1, status: 'ok', words: {} }));
  fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ args, stdinLen: stdin.length, stdinHead: stdin.slice(0, 60) }) + '\\n');
  if (mode === 'unknown') {
    process.stderr.write('sous-commande inconnue: brief\\n');
    process.exit(2);
  }
  if (args[0] === 'brief' && args[1] === '--list') {
    process.stdout.write(JSON.stringify({
      version: 1,
      options: [
        { id: 'auto', label: 'Automatique' },
        { id: 'claude-pro/claude-haiku-4-5', label: 'Haiku', engine: 'claude', account: 'compte-f@example.com', remaining_percent: 57, available: true },
        { id: 'codex-mac/gpt-6-luna', label: 'GPT-6 Luna', engine: 'codex', account: 'compte-b@example.com', remaining_percent: 82, available: true },
        { id: 'agy-1/gemini-3-flash', label: 'Gemini Flash', engine: 'antigravity', account: 'compte-g@example.com', remaining_percent: 0, available: false }
      ]
    }));
    return;
  }
  if (args[0] === 'brief') {
    const level = args[args.indexOf('--level') + 1] || 'court';
    const model = args[args.indexOf('--model') + 1] || 'auto';
    if (mode === 'unavailable') {
      process.stdout.write(JSON.stringify({ version: 1, status: 'unavailable', reason: 'Aucun abonnement disponible pour ce modèle.' }));
      process.exit(1);
    }
    if (mode === 'slow') {
      setTimeout(() => {
        process.stdout.write(JSON.stringify({
          version: 1,
          status: 'ok',
          text: 'Résumé ' + level + ' par ' + model + ' à 15 h 57 sur 19 postes avec Gemini.',
          engine: 'codex',
          model: model === 'auto' ? 'gpt-6-luna' : model,
          duration_ms: 120
        }));
      }, 120);
      return;
    }
    process.stdout.write(JSON.stringify({
      version: 1,
      status: 'ok',
      text: 'Résumé ' + level + ' par ' + model + ' à 15 h 57 sur 19 postes avec Gemini.',
      engine: 'codex',
      model: model === 'auto' ? 'gpt-6-luna' : model,
      duration_ms: 5600
    }));
    return;
  }
  process.exit(1);
});
`)
  chmodSync(script,0o755)
  return script
}

async function startFakeTts(t){
  const fakeWav=Buffer.concat([Buffer.from('RIFF'),Buffer.alloc(4),Buffer.from('WAVEfmt '),Buffer.alloc(48)])
  const calls=[]
  const server=createServer((req,res)=>{
    if(req.url==='/voices'){
      res.writeHead(200,{'Content-Type':'application/json'})
      res.end(JSON.stringify({
        ok:true,engine:'kyutai-pocket-tts',defaultVoice:'kyutai:estelle',cloning:true,pendingCustomVoices:[],
        voices:[
          {id:'kyutai:custom:sophie',label:'Sophie (voix personnelle)',lang:'fr',kind:'custom'},
          {id:'kyutai:alba',label:'Alba (Kyutai, EN)',lang:'en',kind:'builtin'}
        ]
      }))
      return
    }
    if(req.url==='/synthesize'){
      let body=''
      req.on('data',c=>{body+=c})
      req.on('end',()=>{
        const parsed=JSON.parse(body)
        calls.push(parsed)
        res.writeHead(200,{'Content-Type':'audio/wav','X-TTS-Voice':parsed.voice,'X-TTS-Duration-Ms':'1200'})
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
  return calls
}

function addAssistantMessage(store,f,a,body){
  const key=randomUUID()
  const version=store.getThread(f.id).version
  store.begin({thread:f.id,key,text:'Question',kind:'local',payload:{target:a.id,question:'Question'},version})
  store.claim(key)
  return store.progress(key,'finished',{body}).result
}

function seedAssistantMessage(store,body,{projectSettings}={}){
  const p=store.project('/tmp/projet-brief')
  if(projectSettings)store.editProject(p.id,{settings:{...p.settings,...projectSettings}})
  const a=store.agent(p.id,{name:'Assistant',kind:'local'})
  const f=store.newThread(a.id)
  const id=addAssistantMessage(store,f,a,body)
  return {p,a,f,id}
}

test('contrat CLI bridget brief --list inclut tous les abonnements et Ollama facultatif',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'bridget-brief-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const logFile=join(dir,'calls.jsonl')
  const modeFile=join(dir,'mode.txt')
  const bin=createFakeBriefBin(dir,logFile,modeFile)
  const brief=new SpokenBriefService({cli:bin,local:{models:async()=>['qwen3:8b']}})
  const listed=await brief.listOptions()
  assert.equal(listed.engineReady,true)
  assert.equal(listed.defaultLevel,'court')
  assert.equal(listed.defaultModel,'auto')
  assert.ok(listed.options.some(o=>o.id==='auto'&&o.displayLabel==='Automatique'))
  assert.ok(listed.options.some(o=>o.id==='claude-pro/claude-haiku-4-5'&&o.displayLabel.includes('Claude')&&o.displayLabel.includes('57 %')))
  assert.ok(listed.options.some(o=>o.id==='codex-mac/gpt-6-luna'&&o.displayLabel.includes('Codex')&&o.displayLabel.includes('82 %')))
  assert.ok(listed.options.some(o=>o.id==='agy-1/gemini-3-flash'&&o.available===false&&o.displayLabel.includes('indisponible')))
  assert.ok(listed.options.some(o=>o.id==='ollama:qwen3:8b'&&o.source==='ollama'))
})

test('résumé vocal : court par défaut, réponse courte sans appel, cache, invalidation, Tout lire et spokenFrench',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'bridget-brief-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const logFile=join(dir,'calls.jsonl')
  const modeFile=join(dir,'mode.txt')
  const bin=createFakeBriefBin(dir,logFile,modeFile)
  const ttsCalls=await startFakeTts(t)

  const store=new Store(':memory:')
  t.after(()=>store.close())
  const local=new Local(null,{cli:bin})
  const longBody=makeLongText(140)
  const shortBody='C’est en service sur les six machines.'
  assert.ok(spokenWordCount(longBody)>80)
  assert.ok(spokenWordCount(shortBody)<=30)

  const {p,a,f,id:longId}=seedAssistantMessage(store,longBody)
  const shortId=addAssistantMessage(store,f,a,shortBody)
  store.setPref('prefs',{voice:'kyutai:custom:sophie'})

  // 1. Réponse déjà plus courte que le cran (court = 80 mots) : lue telle quelle, zéro appel CLI.
  const shortRes=await local.speak(store,shortId,{segment:0})
  assert.equal(shortRes.mode,'short')
  assert.equal(shortRes.actualSource,'body')
  assert.equal(readFileSync(logFile,'utf8').trim(),'')

  // 2. Réponse longue : résumé préparé avec court + auto, texte envoyé par stdin uniquement, spokenFrench appliqué.
  const first=await local.speak(store,longId,{segment:0})
  assert.equal(first.mode,'brief')
  assert.equal(first.briefLevel,'court')
  assert.equal(first.briefEngine,'codex')
  assert.equal(first.briefModel,'gpt-6-luna')
  assert.equal(first.actualSource,'brief')
  assert.equal(first.text,longBody) // Texte affiché intact.
  assert.ok(ttsCalls.at(-1).text.includes('quinze heures cinquante-sept'))
  assert.ok(ttsCalls.at(-1).text.includes('dix-neuf'))
  assert.ok(ttsCalls.at(-1).text.includes('Gémini'))
  const logs1=readFileSync(logFile,'utf8').trim().split('\n').map(l=>JSON.parse(l))
  assert.equal(logs1.length,1)
  assert.deepEqual(logs1[0].args,['brief','--level','court','--model','auto'])
  assert.equal(logs1[0].stdinLen,longBody.length)

  // 3. Deuxième lecture même cran + même modèle : cache SQLite, zéro appel CLI supplémentaire.
  const cached=await local.speak(store,longId,{segment:0})
  assert.equal(cached.mode,'brief')
  assert.equal(readFileSync(logFile,'utf8').trim().split('\n').length,1)

  // 4. Voix anglaise : spokenFrench non appliqué sur le résumé.
  await local.speak(store,longId,{segment:0,voice:'kyutai:alba'})
  assert.ok(ttsCalls.at(-1).text.includes('15 h 57'))
  assert.ok(ttsCalls.at(-1).text.includes('Gemini'))

  // 5. Changement de cran (essentiel) : régénère un nouveau résumé.
  store.setPref('prefs',{voice:'kyutai:custom:sophie',briefLevel:'essentiel',briefModel:'auto'})
  const ess=await local.speak(store,longId,{segment:0})
  assert.equal(ess.mode,'brief')
  assert.equal(ess.briefLevel,'essentiel')
  assert.equal(readFileSync(logFile,'utf8').trim().split('\n').length,2)

  // 6. Changement de modèle : régénère aussi.
  store.setPref('prefs',{voice:'kyutai:custom:sophie',briefLevel:'essentiel',briefModel:'claude-pro/claude-haiku-4-5'})
  await local.speak(store,longId,{segment:0})
  const logs3=readFileSync(logFile,'utf8').trim().split('\n').map(l=>JSON.parse(l))
  assert.equal(logs3.length,3)
  assert.deepEqual(logs3[2].args,['brief','--level','essentiel','--model','claude-pro/claude-haiku-4-5'])

  // 7. Bouton « Tout lire » (source: 'body') : lit le texte complet sans appel CLI.
  const full=await local.speak(store,longId,{segment:0,source:'body'})
  assert.equal(full.mode,'full')
  assert.equal(full.actualSource,'body')
  assert.equal(readFileSync(logFile,'utf8').trim().split('\n').length,3)

  // 8. Désactivation par projet : lit le texte complet sans appel CLI.
  store.editProject(p.id,{settings:{...p.settings,spokenBriefDisabled:true}})
  const disabled=await local.speak(store,longId,{segment:0})
  assert.equal(disabled.mode,'full')
  assert.equal(disabled.briefLevel,'complet')
  assert.equal(readFileSync(logFile,'utf8').trim().split('\n').length,3)
})

test('préparation anticipée dédupliquée et repli propre sur échec ou commande absente',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'bridget-brief-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const logFile=join(dir,'calls.jsonl')
  const modeFile=join(dir,'mode.txt')
  const bin=createFakeBriefBin(dir,logFile,modeFile)
  await startFakeTts(t)

  const store=new Store(':memory:')
  t.after(()=>store.close())
  const local=new Local(null,{cli:bin})
  const {a,f,id}=seedAssistantMessage(store,makeLongText(130))

  // Déduplication entre prepareBrief et speak simultanés.
  writeFileSync(modeFile,'slow')
  const [prep,spoken]=await Promise.all([local.prepareBrief(store,id),local.speak(store,id,{segment:0})])
  assert.equal(prep.status,'ready')
  assert.equal(spoken.mode,'brief')
  assert.equal(readFileSync(logFile,'utf8').trim().split('\n').length,1)

  // Repli sur status: unavailable -> lit le texte complet et expose la raison.
  const id2=addAssistantMessage(store,f,a,makeLongText(130))
  writeFileSync(modeFile,'unavailable')
  const fb=await local.speak(store,id2,{segment:0})
  assert.equal(fb.mode,'fallback')
  assert.equal(fb.actualSource,'body')
  assert.equal(fb.fallbackReason,'Aucun abonnement disponible pour ce modèle.')
  assert.ok(fb.total>=2)
  // Segment suivant avec actualSource='body' ne relance pas le CLI en échec.
  const countBefore=readFileSync(logFile,'utf8').trim().split('\n').length
  await local.speak(store,id2,{segment:1,source:fb.actualSource})
  assert.equal(readFileSync(logFile,'utf8').trim().split('\n').length,countBefore)

  // Commande bridget brief pas encore installée : message lisible en --list et repli en lecture.
  writeFileSync(modeFile,'unknown')
  const listUnknown=await local.briefModels()
  assert.equal(listUnknown.engineReady,false)
  assert.match(listUnknown.reason,/pas encore installée/i)
  const id3=addAssistantMessage(store,f,a,makeLongText(130))
  const fbUnknown=await local.speak(store,id3,{segment:0})
  assert.equal(fbUnknown.mode,'fallback')
  assert.match(fbUnknown.fallbackReason,/pas encore installée/i)
})

test('délai dépassé (28 s), Cursor lent, --list --all, engine null et une seule préparation par conversation',async t=>{
  const store=new Store(':memory:')
  t.after(()=>store.close())
  const {p,a,f,id}=seedAssistantMessage(store,makeLongText(130))
  const seenArgs=[]
  const brief=new SpokenBriefService({
    cli:'/fake/bridget',
    runner:async(_bin,args)=>{
      seenArgs.push(args)
      if(args[1]==='--list'){
        return {ok:true,data:{version:1,options:[
          {id:'auto',label:'Automatique',available:true},
          {id:'cursor/gpt-5.3-codex-low-fast',label:'Cursor Codex 5.3',engine:'cursor',account:null,remaining_percent:73,available:true},
          {id:'glm/glm-5.4',label:'GLM 5.4',engine:'glm',account:null,remaining_percent:99,available:true},
          ...(args.includes('--all')?[{id:'antigravity/claude-opus-5-5-high@compte-b@example.com',label:'claude-opus-5-5-high',engine:'antigravity',account:'compte-b@example.com',remaining_percent:100,available:true}]:[])
        ]}}
      }
      return {ok:false,data:null,timedOut:true,stderr:''}
    }
  })
  const shortList=await brief.listOptions()
  assert.ok(shortList.options.some(o=>o.id==='cursor/gpt-5.3-codex-low-fast'&&o.slow===false&&!o.displayLabel.includes('lent')))
  assert.ok(shortList.options.some(o=>o.id==='glm/glm-5.4'&&o.account===''))
  const fullList=await brief.listOptions({all:true})
  assert.ok(seenArgs.some(a=>a.includes('--all')))
  assert.ok(fullList.options.some(o=>o.id==='antigravity/claude-opus-5-5-high@compte-b@example.com'))

  const res=await brief.resolve(store,id)
  assert.equal(res.mode,'fallback')
  assert.match(res.fallbackReason,/28 s/)

  // Réponse engine: null et duration_ms: 0 (texte déjà court côté Bridget)
  const shortEngineBrief=new SpokenBriefService({
    cli:'/fake/bridget',
    runner:async()=>({ok:true,data:{version:1,status:'ok',text:'Déjà court.',engine:null,model:null,duration_ms:0}})
  })
  const shortRes=await shortEngineBrief.resolve(store,id)
  assert.equal(shortRes.mode,'short')

  // Une seule préparation à la fois par conversation
  let releaseFirst
  const id2=addAssistantMessage(store,f,a,makeLongText(130))
  const serialBrief=new SpokenBriefService({
    cli:'/fake/bridget',
    runner:()=>new Promise(resolve=>{
      releaseFirst=()=>resolve({ok:true,data:{version:1,status:'ok',text:'Résumé prêt.',engine:'claude',model:'claude-haiku-5-5',label:'Claude Haiku',account:'compte-e@example.com',id:'claude/claude-haiku-5-5@compte-e@example.com',duration_ms:3000}})
    })
  })
  const firstPrep=serialBrief.prepare(store,id)
  const secondPrep=await serialBrief.prepare(store,id2)
  assert.equal(secondPrep.status,'skipped')
  assert.equal(secondPrep.mode,'busy')
  releaseFirst()
  const doneFirst=await firstPrep
  assert.equal(doneFirst.status,'ready')

  // Vérifier que les réglages par projet et globaux se combinent correctement.
  assert.equal(brief.effectiveConfig(store,store.must('messages',id)).level,'court')
  store.setPref('prefs',{briefLevel:'detaille',briefModel:'claude/claude-haiku-5-5@compte-e@example.com'})
  assert.deepEqual(brief.effectiveConfig(store,store.must('messages',id)),{
    level:'detaille',
    modelPref:'claude/claude-haiku-5-5@compte-e@example.com',
    projectDisabled:false
  })
  store.editProject(p.id,{settings:{...p.settings,spokenBriefDisabled:true}})
  assert.deepEqual(brief.effectiveConfig(store,store.must('messages',id)),{
    level:'complet',
    modelPref:'claude/claude-haiku-5-5@compte-e@example.com',
    projectDisabled:true
  })
})

test('voix dédiée et lecture automatique par agent (Mac et Web)',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'bridget-brief-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const logFile=join(dir,'calls.jsonl')
  const modeFile=join(dir,'mode.txt')
  const bin=createFakeBriefBin(dir,logFile,modeFile)
  const ttsCalls=await startFakeTts(t)

  const store=new Store(':memory:')
  t.after(()=>store.close())
  const local=new Local(null,{cli:bin})
  const p=store.project('/tmp/projet-voix')
  const a1=store.agent(p.id,{name:'Agent Sophie',kind:'local'})
  const a2=store.agent(p.id,{name:'Agent Yves',kind:'local'})
  const a3=store.agent(p.id,{name:'Agent Défaut',kind:'local'})
  store.setPref('prefs',{voice:'kyutai:estelle',briefLevel:'complet'})

  store.agentVoice(a1.id,{voice:'kyutai:custom:sophie',autoSpeak:true})
  store.agentVoice(a2.id,{voice:'kyutai:custom:yves',autoSpeak:false})
  const tree=store.tree()
  assert.equal(tree.agents.find(x=>x.id===a1.id).voice,'kyutai:custom:sophie')
  assert.equal(tree.agents.find(x=>x.id===a1.id).auto_speak,1)
  assert.equal(tree.agents.find(x=>x.id===a2.id).voice,'kyutai:custom:yves')
  assert.equal(tree.agents.find(x=>x.id===a2.id).auto_speak,0)

  const f1=store.newThread(a1.id),m1=addAssistantMessage(store,f1,a1,'Bonjour depuis le premier agent.')
  const f2=store.newThread(a2.id),m2=addAssistantMessage(store,f2,a2,'Bonjour depuis le second agent.')
  const f3=store.newThread(a3.id),m3=addAssistantMessage(store,f3,a3,'Bonjour depuis le troisième agent.')

  await local.speak(store,m1,{segment:0})
  assert.equal(ttsCalls.at(-1).voice,'kyutai:custom:sophie')
  await local.speak(store,m2,{segment:0})
  assert.equal(ttsCalls.at(-1).voice,'kyutai:custom:yves')
  await local.speak(store,m3,{segment:0})
  assert.equal(ttsCalls.at(-1).voice,'kyutai:estelle')
})

test('cache audio : réécoute sans résumé ni synthèse, effacé sans régénération au changement de voix',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'bridget-audio-cache-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const logFile=join(dir,'calls.jsonl')
  const modeFile=join(dir,'mode.txt')
  const bin=createFakeBriefBin(dir,logFile,modeFile)
  const ttsCalls=await startFakeTts(t)

  const svc=desktopService({dir,binary:'/bin/true',emit:()=>{},pick:async()=>[],confirm:async()=>false,cli:bin})
  t.after(()=>svc.close())
  const s=svc.store
  const p=s.project('/tmp/projet-cache-audio')
  const a1=s.agent(p.id,{name:'Agent 1',kind:'local'})
  const a2=s.agent(p.id,{name:'Agent 2',kind:'local'})
  const aDefault=s.agent(p.id,{name:'Agent Défaut',kind:'local'})
  await svc.commands.voicePrefs({voice:'kyutai:custom:sophie',briefLevel:'court',briefModel:'auto'})
  await svc.commands.agentVoice({id:a1.id,voice:'kyutai:custom:sophie'})
  await svc.commands.agentVoice({id:a2.id,voice:'kyutai:custom:yves'})

  const f1=s.newThread(a1.id),m1=addAssistantMessage(s,f1,a1,makeLongText(130))
  const f2=s.newThread(a2.id),m2=addAssistantMessage(s,f2,a2,makeLongText(130))
  const fDef=s.newThread(aDefault.id),mDef=addAssistantMessage(s,fDef,aDefault,makeLongText(130))

  // 1. Première lecture : 1 appel bridget brief + 1 appel Kyutai, fichier écrit dans audio-cache/<agentId>.
  const first=await svc.commands.speak({id:m1,segment:0})
  assert.equal(first.mode,'brief')
  assert.equal(first.audioCached,false)
  assert.equal(ttsCalls.length,1)
  const briefCount1=readFileSync(logFile,'utf8').trim().split('\n').filter(Boolean).length
  assert.equal(briefCount1,1)
  const dir1=join(dir,'audio-cache',a1.id)
  assert.ok(existsSync(dir1)&&readdirSync(dir1).some(f=>f.endsWith('.wav')))

  // 2. Réécoute du même message : 0 appel bridget brief, 0 appel Kyutai !
  const replay=await svc.commands.speak({id:m1,segment:0})
  assert.equal(replay.audioCached,true)
  assert.equal(replay.audio,first.audio)
  assert.equal(ttsCalls.length,1)
  assert.equal(readFileSync(logFile,'utf8').trim().split('\n').filter(Boolean).length,1)

  // Mettre aussi en cache Agent 2 (Yves) et Agent Défaut (hérite de Sophie).
  await svc.commands.speak({id:m2,segment:0})
  await svc.commands.speak({id:mDef,segment:0})
  assert.equal(ttsCalls.length,3)
  const dir2=join(dir,'audio-cache',a2.id)
  const dirDef=join(dir,'audio-cache',aDefault.id)
  assert.ok(existsSync(dir2)&&existsSync(dirDef))

  // 3. Activer auto_speak sans changer la voix ne vide PAS le cache audio.
  await svc.commands.agentVoice({id:a1.id,autoSpeak:true})
  assert.ok(existsSync(dir1))

  // 4. Changer la voix de Agent 1 (Sophie -> Yves) efface uniquement son cache, sans rien régénérer.
  const ttsBeforeChange=ttsCalls.length
  const briefBeforeChange=readFileSync(logFile,'utf8').trim().split('\n').filter(Boolean).length
  await svc.commands.agentVoice({id:a1.id,voice:'kyutai:custom:yves'})
  assert.equal(existsSync(dir1),false,'Le cache audio de la conversation doit être effacé')
  assert.equal(existsSync(dir2),true,'Le cache des autres agents reste intact')
  assert.equal(existsSync(dirDef),true)
  assert.equal(ttsCalls.length,ttsBeforeChange,'Aucune régénération audio ne doit avoir lieu')
  assert.equal(readFileSync(logFile,'utf8').trim().split('\n').filter(Boolean).length,briefBeforeChange,'Aucune régénération de résumé')

  // 5. Changer la voix globale efface seulement les agents héritant de la voix par défaut, pas Agent 2 (voix dédiée).
  await svc.commands.voicePrefs({voice:'kyutai:estelle'})
  assert.equal(existsSync(dirDef),false,'L’agent héritant de la voix globale doit voir son cache effacé')
  assert.equal(existsSync(dir2),true,'L’agent avec voix dédiée garde son cache')
  assert.equal(ttsCalls.length,ttsBeforeChange)

  // 6. Contrôle LRU de plafond de taille disque.
  const tiny=new AudioCache(join(dir,'lru'),{maxBytes:200})
  const wav=Buffer.concat([Buffer.from('RIFF'),Buffer.alloc(4),Buffer.from('WAVEfmt '),Buffer.alloc(100)]).toString('base64')
  await tiny.write('a','k1',wav)
  await tiny.write('a','k2',wav)
  await tiny.write('a','k3',wav)
  await tiny.prune()
  const remaining=readdirSync(join(dir,'lru','a')).filter(f=>f.endsWith('.wav'))
  assert.ok(remaining.length<3,'Le ménage LRU doit ramener sous le plafond')
})

function makeToneWav({sampleRate=24000,leadMs=300,toneMs=400,trailMs=350,amplitude=6000}={}){
  const lead=Math.round(sampleRate*leadMs/1000)
  const tone=Math.round(sampleRate*toneMs/1000)
  const trail=Math.round(sampleRate*trailMs/1000)
  const total=lead+tone+trail
  const pcm=Buffer.alloc(total*2)
  for(let i=0;i<tone;i++){
    const v=Math.round(Math.sin(2*Math.PI*440*i/sampleRate)*amplitude)
    pcm.writeInt16LE(v,(lead+i)*2)
  }
  const hdr=Buffer.alloc(44)
  hdr.write('RIFF',0); hdr.writeUInt32LE(36+pcm.length,4); hdr.write('WAVEfmt ',8)
  hdr.writeUInt32LE(16,16); hdr.writeUInt16LE(1,20); hdr.writeUInt16LE(1,22)
  hdr.writeUInt32LE(sampleRate,24); hdr.writeUInt32LE(sampleRate*2,28); hdr.writeUInt16LE(2,32); hdr.writeUInt16LE(16,34)
  hdr.write('data',36); hdr.writeUInt32LE(pcm.length,40)
  return Buffer.concat([hdr,pcm])
}

test('rognage des silences WAV et fusion continue en réécoute depuis le cache',async t=>{
  // 1. trimWavSilence supprime les silences de tête et de queue sans perdre le signal.
  const raw=makeToneWav({leadMs:300,toneMs:400,trailMs:350})
  const trimmed=trimWavSilence(raw)
  const parsed=parseWavPcm(trimmed)
  assert.ok(parsed)
  const ms=Math.round(parsed.pcm.length/2/parsed.sampleRate*1000)
  assert.ok(ms>=440&&ms<=500,'Durée rognée attendue ~470 ms (400 + 15 + 55), obtenu '+ms)

  // 2. concatWavs fusionne plusieurs WAV en un seul flux continu.
  const merged=concatWavs([trimmed,trimmed,trimmed])
  const parsedMerged=parseWavPcm(merged)
  assert.equal(parsedMerged.pcm.length,parsed.pcm.length*3)

  // 3. En réécoute quand tous les segments sont en cache : le serveur renvoie un seul WAV continu (total=1).
  const dir=mkdtempSync(join(tmpdir(),'bridget-merge-replay-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const realWav=makeToneWav({leadMs:100,toneMs:300,trailMs:200})
  let synthCount=0
  const server=createServer((req,res)=>{
    if(req.url==='/synthesize'){
      req.resume()
      req.on('end',()=>{
        synthCount++
        res.writeHead(200,{'Content-Type':'audio/wav','X-TTS-Voice':'kyutai:custom:sophie','X-TTS-Duration-Ms':'300'})
        res.end(realWav)
      })
      return
    }
    res.writeHead(404); res.end()
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>server.close())
  const prevUrl=process.env.BRIDGET_TTS_URL
  process.env.BRIDGET_TTS_URL='http://127.0.0.1:'+server.address().port
  t.after(()=>{if(prevUrl===undefined)delete process.env.BRIDGET_TTS_URL;else process.env.BRIDGET_TTS_URL=prevUrl})

  const svc=desktopService({dir,binary:'/bin/true',emit:()=>{},pick:async()=>[],confirm:async()=>false})
  t.after(()=>svc.close())
  const s=svc.store
  const p=s.project('/tmp/projet-replay')
  const a=s.agent(p.id,{name:'Agent Replay',kind:'local'})
  const f=s.newThread(a.id)
  const msg=addAssistantMessage(s,f,a,makeLongText(110))
  await svc.commands.voicePrefs({voice:'kyutai:custom:sophie',briefLevel:'complet'})

  // Première lecture : plusieurs segments synthétisés un par un.
  const s0=await svc.commands.speak({id:msg,segment:0,source:'body'})
  assert.ok(s0.total>=2,'Doit avoir au moins 2 segments à la première lecture')
  assert.equal(s0.audioCached,false)
  for(let i=1;i<s0.total;i++){
    await svc.commands.speak({id:msg,segment:i,source:'body'})
  }
  const synthAfterFirst=synthCount
  assert.equal(synthAfterFirst,s0.total)

  // Réécoute : tous les segments sont en cache -> 1 seul WAV fusionné (total=1), 0 synthèse !
  const replay=await svc.commands.speak({id:msg,segment:0,source:'body'})
  assert.equal(replay.total,1,'La réécoute en cache doit renvoyer un seul flux continu')
  assert.equal(replay.audioCached,true)
  assert.equal(synthCount,synthAfterFirst,'Zéro appel synthèse en réécoute')
  const replayParsed=parseWavPcm(Buffer.from(replay.audio,'base64'))
  const singleParsed=parseWavPcm(Buffer.from(s0.audio,'base64'))
  assert.equal(replayParsed.pcm.length,singleParsed.pcm.length*s0.total)
})

test('réglage de vitesse côté serveur (atempo sans changer la hauteur) et repli si ffmpeg absent',async()=>{
  assert.equal(normalizeTempoRate(175),1)
  assert.equal(normalizeTempoRate(150),0.86)
  assert.equal(normalizeTempoRate(220),1.26)
  const wav=makeToneWav({leadMs:20,toneMs:1000,trailMs:20})
  const baseDur=parseWavPcm(wav).pcm.length/2/24000
  // À 1,00× : aucun appel ffmpeg, buffer intact.
  const same=await applyWavTempo(wav,1,{ffmpegBin:'/chemin/inexistant/ffmpeg'})
  assert.equal(same.applied,true)
  assert.equal(same.buffer,wav)
  // Si ffmpeg absent à vitesse modifiée : repli propre (applied=false, son conservé).
  const fallback=await applyWavTempo(wav,0.85,{ffmpegBin:'/chemin/inexistant/ffmpeg'})
  assert.equal(fallback.applied,false)
  assert.equal(fallback.buffer,wav)
  // Avec le vrai ffmpeg installé sur le poste : ralentir à 0,85× allonge la durée d'environ 1 / 0,85 (~1,18×).
  const hasFfmpeg=existsSync('/opt/homebrew/bin/ffmpeg')||existsSync('/usr/local/bin/ffmpeg')||existsSync('/usr/bin/ffmpeg')
  const slowed=await applyWavTempo(wav,0.85)
  if(hasFfmpeg){
    assert.equal(slowed.applied,true,'ffmpeg doit appliquer le changement de vitesse sur flux PCM')
    const slowedDur=parseWavPcm(slowed.buffer).pcm.length/2/24000
    assert.ok(slowedDur>baseDur*1.10&&slowedDur<baseDur*1.26,'Durée attendue ~1,18× ('+(baseDur/0.85).toFixed(2)+'s), obtenu '+slowedDur.toFixed(2)+'s')
  }
})

test('commandes distantes autorisées pour Web sans exposer settings',()=>{
  assert.equal(allowedRemote('briefModels',{}),true)
  assert.equal(allowedRemote('prepareBrief',{id:1}),true)
  assert.equal(allowedRemote('voicePrefs',{briefLevel:'detaille',briefModel:'auto'}),true)
  assert.equal(allowedRemote('agentVoice',{id:'a',voice:'kyutai:custom:yves',autoSpeak:true}),true)
  assert.equal(allowedRemote('settings',{}),true)
})

test('résumé vocal local et distant, méthodes omises sauf question explicite',async()=>{
  const text='texte '.repeat(100)
  const m={id:1,body:text,thread:'fil',job:'tour'}
  const prefs={briefLevel:'court'}
  let question='Fais une synthèse privée. Utilise la compétence de ton choix.'
  const store={must:()=>m,job:()=>({payload:{question}}),pref:()=>prefs}
  const appels=[]
  const brief=new SpokenBriefService({
    cli:'test',
    runner:async(_bin,args,{input})=>{
      appels.push({args,input})
      return {data:{status:'ok',text:'Fini.',engine:'test'}}
    },
    local:{generate:async body=>{
      appels.push(body)
      return {texte:'Fini.'}
    }}
  })
  for(const mention of [false,true]){
    if(mention)question='Quelles compétences as-tu utilisées pour cette synthèse privée ?'
    prefs.briefModel='auto'
    assert.equal((await brief.resolve(store,1)).mode,'brief')
    const cli=appels.pop()
    assert.equal(cli.args.includes('--inclure-competences'),mention)
    assert.equal(cli.input,text)
    prefs.briefModel='ollama:test'
    assert.equal((await brief.resolve(store,1)).mode,'brief')
    const local=appels.pop()
    assert.equal(local.messages[0].content.includes('Omets les annonces'),!mention)
    assert.equal(local.messages[0].content.includes('explicitement demandé'),mention)
    assert.equal(JSON.stringify(local).includes('synthèse privée'),false)
  }
  assert.equal((await brief.resolve(store,1,{forceFull:true})).text,text)
  assert.equal(appels.length,0)
})

test('une compétence prescrite ne signifie pas que son nom doit être lu',()=>{
  for(const q of ['Utilise la skill de ton choix','Donne le bilan avec la compétence habituelle','Ne cite pas les skills','Pas besoin de me dire quelles compétences tu utilises']){
    assert.equal(skillsRequested(q),false,q)
  }
  for(const q of ['Liste-moi les compétences utilisées','Quelles sont tes skills ?','Donne-moi la liste des compétences','Cite les noms des skills utilisées']){
    assert.equal(skillsRequested(q),true,q)
  }
})
