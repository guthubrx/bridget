import test from 'node:test'
import assert from 'node:assert/strict'
import { Store } from '../main/store.mjs'
import { Local, speechText } from '../main/local.mjs'
import { Pronunciations, pronunciationRules, doubtfulWords, checkSpoken } from '../main/pronunciation.mjs'
import { allowedRemote } from '../main/network.mjs'

function conversation(body){
  const store=new Store(':memory:'),p=store.project('/projet')
  const agent=store.agent(p.id,{name:'Essai',kind:'local'})
  const thread=store.newThread(agent.id)
  const id=Number(store.run("INSERT INTO messages(thread,role,body,time) VALUES(?,'assistant',?,?)",thread.id,body,Date.now()).lastInsertRowid)
  return {store,p,id}
}

test('la liste de départ corrige FFmpeg sans toucher au reste',()=>{
  const read=speechText('J’utilise FFmpeg et `ffmpeg` 7.1.')
  assert.doesNotMatch(read,/ffmpeg/i)
  assert.match(read,/J'utilise .+ sept point un/)
  assert.equal(speechText('J’utilise FFmpeg.','en'),'J’utilise FFmpeg.')
})

test('une correction saisie passe devant la liste et devant une proposition',()=>{
  const {store}=conversation('x')
  const words=new Pronunciations()
  assert.equal(store.proposePronunciation('twinz',{word:'Twinz',spoken:'touine'}),true)
  words.save(store,{word:' Twinz ',spoken:'touinze'})
  assert.equal(store.proposePronunciation('twinz',{word:'Twinz',spoken:'touine'}),false)
  words.save(store,{word:'FFmpeg',spoken:'éfé pègue'})
  const say=words.rules(store)
  assert.equal(say('Twinz et FFMPEG, pas Twinzo'),'touinze et éfé pègue, pas Twinzo')
  assert.deepEqual(words.list(store).entries.map(row=>[row.word,row.source]),[['FFmpeg','manual'],['Twinz','manual']])
  words.remove(store,{word:'twinz'})
  assert.equal(words.rules(store)('Twinz'),'Twinz')
  assert.throws(()=>words.remove(store,{word:'twinz'}),/n’est pas dans le dictionnaire/)
  store.close()
})

test('un sigle qui ressemble à un mot français garde sa casse',()=>{
  const say=pronunciationRules([{word:'EST',spoken:'e èsse té'},{word:'SQL',spoken:'sikwel'},{word:'Node.js',spoken:'node'},{word:'Claude Code',spoken:'claude caude'},{word:'Claude',spoken:'claude'}])
  assert.equal(say('EST est sql, Node.js et Claude Code'),'e èsse té est sikwel, node et claude caude')
})

test('la prononciation refuse un code ou un texte vide',()=>{
  assert.equal(checkSpoken(' èf  èf em pègue '),'èf èf em pègue')
  for(const wrong of ['','<b>','a1','x'.repeat(121),'--'])assert.throws(()=>checkSpoken(wrong))
})

test('seuls les mots douteux et inconnus sont proposés au modèle',()=>{
  const text='Le déploiement du workflow est terminé avec GitLab, RGPD, xzt et RATP, sans FFmpeg ni Twinz. C’est la IV e version, cf plus haut.'
  assert.deepEqual(doubtfulWords(text,[{word:'Twinz',spoken:''}]),['workflow','GitLab','RATP'])
  assert.deepEqual(doubtfulWords('Une phrase française ordinaire, sans aucune difficulté de lecture pour la voix.',[]),[])
})

test('un mot nouveau est demandé une seule fois, puis appliqué ; un échec attend',async()=>{
  const {store}=conversation('x')
  const asked=[]
  const words=new Pronunciations({ask:async list=>{
    asked.push(list)
    await new Promise(resolve=>setTimeout(resolve,10))
    return {ok:true,words:{workflow:'ouorque flo',GitLab:'',RATP:'<script>',intrus:'intrus'}}
  }})
  await Promise.all([words.learn(store,'workflow GitLab RATP'),words.learn(store,'workflow GitLab RATP')])
  assert.deepEqual(asked,[['workflow','GitLab','RATP']])
  assert.equal(words.rules(store)('workflow GitLab RATP intrus'),'ouorque flo GitLab RATP intrus')
  assert.deepEqual(words.list(store).entries.map(row=>row.word),['workflow'])
  const failing=new Pronunciations({ask:async()=>{asked.push('échec');return {ok:false,reason:'Aucun abonnement.'}}})
  await failing.learn(store,'webhook')
  await failing.learn(store,'webhook')
  assert.equal(asked.filter(x=>x==='échec').length,1)
  assert.equal(failing.list(store).reason,'Aucun abonnement.')
  store.close()
})

test('rien ne part au modèle si le projet, le niveau ou un modèle local l’interdit',async()=>{
  const {store,p,id}=conversation('Le workflow est prêt.')
  const calls=[]
  const local=new Local(null,{cli:'/faux',briefRunner:async(_bin,args,{input})=>{calls.push([args,input]);return {data:{status:'ok',words:{workflow:'ouorque flo'}}}}})
  const m=store.must('messages',id)
  for(const prefs of [{briefLevel:'complet'},{briefModel:'ollama:qwen'}]){
    store.setPref('prefs',prefs)
    await local.learnWords(store,m,m.body)
  }
  store.setPref('prefs',{})
  store.editProject(p.id,{settings:{spokenBriefDisabled:true}})
  await local.learnWords(store,m,m.body)
  assert.equal(calls.length,0)
  store.editProject(p.id,{settings:{}})
  await local.learnWords(store,m,m.body)
  assert.deepEqual(calls,[[['brief','--pronounce','--model','auto'],'workflow\n']])
  assert.equal(speechText(m.body,'fr',local.pronunciations.rules(store)),'Le ouorque flo est prêt.')
  store.close()
})

test('le découpage reste stable quand un mot change pendant la lecture',()=>{
  const {store,id}=conversation('Le Twinz est prêt. '.repeat(30))
  const local=new Local(null,{})
  const m=store.must('messages',id)
  const first=local.segmentsFor(store,m,m.body,'fr',0)
  local.pronunciations.save(store,{word:'Twinz',spoken:'touinze touinze touinze'})
  assert.equal(local.segmentsFor(store,m,m.body,'fr',1),first)
  assert.match(local.segmentsFor(store,m,m.body,'fr',0)[0],/touinze/)
  store.close()
})

test('un Bridget plus ancien donne une phrase lisible, pas son mode d’emploi',async()=>{
  for(const [data,expected] of [[{status:'unavailable',reason:'Usage : bridget brief --list'},/attendent la mise à jour/],[null,/attendent la mise à jour/],
    [{status:'unavailable',reason:'Aucun abonnement connecté.'},/^Aucun abonnement connecté\.$/]]){
    const local=new Local(null,{cli:'/faux',briefRunner:async()=>({data})})
    assert.match((await local.brief.pronounce(['x'])).reason,expected)
  }
})

test('le dictionnaire est accessible depuis le Web',()=>{
  for(const name of ['pronunciations','pronounce','unpronounce','sayWord'])assert.equal(allowedRemote(name,{}),true)
})

test('un passage surligné est lu tel quel, sans résumé, même dans un message reçu',async()=>{
  const {store,id}=conversation('Une longue réponse. '.repeat(60))
  const said=[]
  const local=new Local(null,{cli:'/faux',briefRunner:async(_bin,args)=>{assert.ok(args.includes('--pronounce'),'aucun résumé');return {data:{status:'ok',words:{}}}}})
  local.speakWithKyutai=async text=>{said.push(text);return {audio:'',voice:'kyutai:estelle',engine:'kyutai',speedApplied:true}}
  const thread=store.must('messages',id).thread
  const mine=Number(store.run("INSERT INTO messages(thread,role,body,time) VALUES(?,'user','Bonjour',?)",thread,Date.now()).lastInsertRowid)
  for(const target of [id,mine]){
    const voice=await local.speak(store,target,{source:'selection',text:' Le **FFmpeg** du Mac ',segment:0})
    assert.deepEqual([voice.mode,voice.actualSource,voice.total],['selection','selection',1])
    assert.equal(said.at(-1),'Le èf-èf-ème-pègue du Mac.')
  }
  await assert.rejects(local.speak(store,id,{source:'selection',text:'  '}),/Surlignez/)
  await assert.rejects(local.speak(store,id,{source:'selection',text:'a'.repeat(20001)}),/trop long/)
  await assert.rejects(local.speak(store,mine,{segment:0}),/Sélectionnez une réponse/)
  store.close()
})

test('un mot nouveau est appris pendant le résumé, avant la première lecture',async()=>{
  const {store,id}=conversation('Le workflow est prêt et tout le monde peut continuer son travail. '.repeat(20))
  const order=[],said=[]
  const local=new Local(null,{cli:'/faux',briefRunner:async(_bin,args)=>{
    const kind=args.includes('--pronounce')?'mots':'résumé'
    order.push(kind+' demandé')
    await new Promise(resolve=>setTimeout(resolve,kind==='mots'?60:40))
    order.push(kind+' reçu')
    return {data:kind==='mots'?{status:'ok',words:{workflow:'weurk-flo'}}:{status:'ok',text:'Le workflow est prêt.',engine:'claude',model:'x',duration_ms:40}}
  }})
  local.speakWithKyutai=async text=>{order.push('voix');said.push(text);return {audio:'',voice:'kyutai:estelle',engine:'kyutai',speedApplied:true}}
  await local.speak(store,id,{segment:0})
  assert.deepEqual(order,['mots demandé','résumé demandé','résumé reçu','mots reçu','voix'])
  assert.deepEqual(said,['Le weurk-flo est prêt.'])
  store.close()
})
