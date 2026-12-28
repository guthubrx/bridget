import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync,rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { Store } from '../main/store.mjs'
import { Actions } from '../main/actions.mjs'
import { branchContext } from '../main/branches.mjs'
import { passageStart } from '../main/local.mjs'
import { isImage } from '../main/archive.mjs'
import { readFileSync,readdirSync } from 'node:fs'

const head='a'.repeat(40)
const tick=()=>new Promise(r=>setTimeout(r,60))
const until=async f=>{for(let i=0;i<200&&!f();i++)await new Promise(r=>setTimeout(r,5));assert.ok(f())}
function setup(t,{kind='auto'}={}){
  const s=new Store(':memory:')
  t.after(()=>s.close())
  const p=s.project('/projet')
  s.editProject(p.id,{settings:{bridget:true}})
  const a=s.agent(p.id,{name:'Pilote',kind,...(kind==='contact'?{address:randomUUID()}:{})})
  const f=s.newThread(a.id,'Barre latérale')
  const say=(role,body,time,meta={})=>Number(s.message(f.id,role,body,{time,meta}))
  return {s,p,a,f,say}
}
function engine(s,{status='running'}={}){
  const calls=[],state={status,reply:null},events=[]
  const bridge={catalogue:async()=>[],call:async(_p,name,args)=>{
    calls.push([name,args])
    if(name==='bridget_send')return typeof state.reply==='function'?state.reply(args):{id:args.id,status:'accepted'}
    if(name==='bridget_task_status')return {task_id:args.task_id,status:state.status,result:state.status==='result_available'?'Fini':null,continuable:true,child_agent_id:state.child}
    state.child??=randomUUID()
    return {task_id:args.task_id||randomUUID(),status:state.status,child_agent_id:state.child,continuable:true}
  }}
  const actions=new Actions({store:s,bridge,workspace:{head:async()=>head,content:async()=>[]},emit:e=>events.push(e)})
  const send=(f,text)=>actions.send({key:randomUUID(),thread:f.id,target:f.target,text,version:s.getThread(f.id).version})
  return {actions,calls,state,events,send}
}

test('un message préparé hors ligne admet une seule copie et conserve le brouillon du poste',async t=>{
  const {s,f}=setup(t),{actions}=engine(s)
  // Reproduire une file occupée pour observer l’admission indépendamment du départ.
  actions.release=()=>{}
  s.draft(f.id,f.version,{text:'Autre brouillon',files:[]})
  const first={key:randomUUID(),thread:f.id,target:f.target,text:'Première question'}
  const second={...first,key:randomUUID(),text:'Deuxième question'}
  const answer=await actions.queueOffline(first)
  assert.deepEqual(await actions.queueOffline(first),answer)
  await actions.queueOffline(second)
  await assert.rejects(actions.queueOffline({...first,text:'Texte changé'}),/autre message/)
  await assert.rejects(actions.queueOffline({...first,key:randomUUID(),target:999}),/destinataire/)
  assert.deepEqual(s.waiting.list(f.id).map(r=>r.text),[first.text,second.text])
  assert.equal(s.getThread(f.id).draft.text,'Autre brouillon')
  await actions.held({id:first.key,operation:'remove'})
  assert.deepEqual(await actions.queueOffline(first),answer)
  assert.deepEqual(s.waiting.list(f.id).map(r=>r.text),[second.text])
})

test('un contact hors projet exige une décision avant toute remise de la file locale',async t=>{
  const {s,a,f}=setup(t,{kind:'contact'}),{actions,calls}=engine(s)
  actions.bridge.directory=async()=>[{address:a.address,external:true}]
  const params={key:randomUUID(),thread:f.id,target:a.id,text:'Demande de revue'}
  assert.deepEqual(await actions.queueOffline(params),
    {accepted:false,key:params.key,thread:f.id,requiresReview:true})
  assert.deepEqual(s.waiting.list(f.id),[])
  assert.deepEqual(calls,[])
})

test('une branche garde sa copie jusqu’à la réponse choisie, sans toucher au fil d’origine',t=>{
  const {s,a,f,say}=setup(t,{kind:'contact'})
  say('user','Refais la barre',10)
  const cut=say('assistant','Barre refaite',20,{turn:'t1',steps:4,status:'completed'})
  say('user','Et les réglages',30)
  const branch=s.fork({thread:f.id,message:cut})
  const own=s.must('agents',branch.agent)
  assert.equal(own.kind,'auto','un fil synchronisé donne un agent propre à Bridget')
  assert.equal(own.address,null)
  assert.equal(own.parent,a.id)
  assert.equal(own.relation,'fork')
  const copy=s.thread(branch.id)
  assert.deepEqual(copy.messages.map(m=>m.body),['Refais la barre','Barre refaite'])
  assert.equal(copy.messages[1].meta.turn,undefined)
  assert.equal(s.all("SELECT rowid FROM search WHERE search MATCH '\"refaite\"'").length,1,'la recherche ne montre pas le texte deux fois')
  assert.equal(copy.forkedFrom.title,'Barre latérale')
  assert.equal(copy.forkedFrom.last,copy.messages[1].id)
  assert.equal(s.thread(f.id).messages.length,3)
  assert.notEqual(s.must('agents',s.fork({thread:f.id,message:cut}).agent).name,own.name)
})

test('une branche refuse une demande, une réponse en cours ou un message d’un autre fil',t=>{
  const {s,a,f,say}=setup(t)
  const ask=say('user','Question',10),partial=say('assistant','Début',20,{status:'running'})
  const other=s.newThread(a.id),foreign=Number(s.message(other.id,'assistant','Ailleurs'))
  for(const message of [ask,partial,foreign,'x'])assert.throws(()=>s.fork({thread:f.id,message}))
  assert.equal(s.tree().agents.length,1)
})

test('la question annexe reste en lecture et vise le passage choisi',t=>{
  const {s,f,say}=setup(t)
  const id=say('assistant','Le registre des appareils est complet.',20)
  const side=s.fork({thread:f.id,message:id,side:true,quote:'registre des appareils'})
  assert.equal(s.must('agents',side.agent).options.access,'read')
  assert.equal(s.must('agents',side.agent).relation,'side')
  assert.equal(side.draft.refs[0].quote,'registre des appareils')
  assert.equal(side.forkedFrom.side,true)
})

test('le premier message d’une branche transmet les échanges récents et la référence',async t=>{
  const {s,f,say}=setup(t)
  say('user','Refais la barre',10)
  const id=say('assistant','Barre refaite',20)
  const branch=s.fork({thread:f.id,message:id}),e=engine(s)
  s.draft(branch.id,branch.version,{text:'Continue',files:[],refs:s.references(branch.id,[{message:branch.forkedFrom.last,quote:'refaite'}])})
  await e.send(branch,'Continue')
  const task=e.calls[0][1].task
  assert.match(task,/Refais la barre/)
  assert.match(task,/Passage cité \(réponse de Pilote · bifurcation[^\n]*\)\n> refaite/)
  assert.ok(task.endsWith('Continue'))
  assert.equal(s.thread(branch.id).messages.at(-1).meta.refs[0].quote,'refaite')
  assert.equal(s.must('agents',branch.agent).name,'Continue','la branche prend le nom de sa demande')
})

test('un long historique tient dans la limite et le dit',t=>{
  const {s,f,say}=setup(t)
  for(let i=0;i<40;i++)say('assistant','é'.repeat(1500)+' n'+i,i+1)
  const text=branchContext(s,f.id,40000)
  assert.ok(Buffer.byteLength(text)<=40200)
  assert.match(text,/n39/)
  assert.doesNotMatch(text,/n2\b/)
  assert.match(text,/^Les échanges plus anciens/)
  say('assistant','é'.repeat(60000),100)
  assert.ok(Buffer.byteLength(branchContext(s,f.id,40000))<=40200)
})

test('un message écrit pendant le travail attend, puis repart vers la même mission',async t=>{
  const {s,f}=setup(t),e=engine(s)
  const first=await e.send(f,'Refais la barre')
  assert.equal(first.phase,'working')
  const held=await e.send(f,'Puis les réglages')
  await e.send(f,'Puis les tests')
  assert.ok(held.waiting)
  assert.deepEqual(s.thread(f.id).waiting.map(w=>w.text),['Puis les réglages','Puis les tests'])
  assert.equal(s.getThread(f.id).draft.text,'')
  assert.equal(e.calls.length,1,'aucun second agent')
  e.state.status='result_available'
  await e.actions.inspect(first.key)
  e.state.status='running'
  await until(()=>s.waiting.list(f.id).length===1)
  assert.deepEqual(e.calls.at(-1)[0],'bridget_task_continue')
  assert.equal(e.calls.at(-1)[1].task_id,s.job(first.key).task)
  assert.deepEqual(s.thread(f.id).waiting.map(w=>w.text),['Puis les tests'],'un seul message repart à la fois')
  assert.equal(e.calls.filter(c=>c[0]==='bridget_auto_delegate').length,1)
})

test('envoyer maintenant guide l’agent au travail, un refus garde le message en attente',async t=>{
  const {s,f}=setup(t),e=engine(s)
  await e.send(f,'Refais la barre')
  const {waiting}=await e.send(f,'Ne touche pas aux couleurs')
  e.state.reply=a=>({id:a.id,status:'refused'})
  await assert.rejects(e.actions.held({id:waiting,operation:'now'}),/fin du travail/)
  assert.equal(s.waiting.one(waiting).state,'held')
  e.state.reply=a=>({id:a.id,status:'accepted',delivery_mode:'queued_next_turn'})
  assert.deepEqual(await e.actions.held({id:waiting,operation:'now'}),{sent:true,later:true})
  assert.equal(s.thread(f.id).waiting.length,0)
  assert.equal(s.thread(f.id).messages.at(-1).meta.during,'next')
  const call=e.calls.findLast(c=>c[0]==='bridget_send')[1]
  assert.notEqual(call.id,waiting)
  assert.equal(s.thread(f.id).messages.at(-1).meta.submission,waiting)
  assert.equal(call.intent,'steer')
  assert.equal(call.to,e.state.child)
})

test('une remise incertaine n’est jamais renvoyée seule',async t=>{
  const {s,f}=setup(t),e=engine(s)
  const first=await e.send(f,'Refais la barre')
  const {waiting}=await e.send(f,'Stop')
  e.state.reply=()=>{throw Error('coupure')}
  await assert.rejects(e.actions.held({id:waiting,operation:'now'}),/coupure/)
  assert.equal(s.waiting.one(waiting).state,'unknown')
  assert.throws(()=>s.waiting.edit(waiting,'Autre'),/incertaine/)
  const before=e.calls.length
  e.state.status='result_available'
  await e.actions.inspect(first.key)
  await tick()
  assert.equal(e.calls.slice(before).filter(c=>c[0]!=='bridget_task_status').length,0)
  await e.actions.held({id:waiting,operation:'remove'})
  assert.equal(s.waiting.list(f.id).length,0)
})

test('modifier, réordonner et retirer un message en attente',async t=>{
  const {s,f}=setup(t),e=engine(s)
  await e.send(f,'Travail')
  const [a,b]=[(await e.send(f,'A')).waiting,(await e.send(f,'B')).waiting]
  await e.actions.held({id:a,operation:'edit',text:'A corrigé'})
  await e.actions.held({id:b,operation:'move',before:a})
  assert.deepEqual(s.waiting.list(f.id).map(w=>w.text),['B','A corrigé'])
  await assert.rejects(e.actions.held({id:a,operation:'edit',text:' '}),/Écrivez/)
  await e.actions.held({id:b,operation:'remove'})
  assert.deepEqual(s.waiting.list(f.id).map(w=>w.text),['A corrigé'])
})

test('un arrêt pendant l’envoi laisse une trace à vérifier après redémarrage',t=>{
  const dir=mkdtempSync(join(tmpdir(),'bridget-branches-')),file=join(dir,'desktop.db')
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const s=new Store(file),p=s.project('/projet'),a=s.agent(p.id,{name:'Pilote',kind:'auto'}),f=s.newThread(a.id)
  const row=s.waiting.add({thread:f.id,target:a.id,text:'Suite'})
  s.waiting.mark(row.id,'sending')
  s.close()
  const next=new Store(file)
  assert.equal(next.waiting.one(row.id).state,'unknown')
  next.close()
})

test('lire d’ici retrouve le passage malgré la mise en forme et choisit la bonne répétition',()=>{
  const body='Le **registre** est long.\n\n- Le registre des `appareils` affiche 12 lignes.'
  assert.equal(body.slice(passageStart(body,{text:'registre des appareils',prefix:30})).slice(0,8),'registre')
  assert.equal(passageStart(body,{text:'registre',prefix:3}),body.indexOf('registre'))
  assert.equal(passageStart(body,{text:'registre',prefix:30}),body.lastIndexOf('registre'))
  assert.equal(passageStart(body,{text:'absent',prefix:0}),-1)
  assert.equal(passageStart(body,{text:' … ',prefix:0}),-1)
})

test('envoyer maintenant part avec le bon message quand l’agent vient de finir',async t=>{
  const {s,f}=setup(t),e=engine(s)
  const first=await e.send(f,'Travail')
  const {waiting:a}=await e.send(f,'A')
  await e.send(f,'B')
  // Retenir la file par une note, comme après un refus, puis finir le travail.
  s.waiting.mark(a,'held','Refus précédent')
  e.state.status='result_available'
  await e.actions.inspect(first.key)
  await tick()
  e.state.status='running'
  assert.deepEqual(s.waiting.list(f.id).map(w=>w.text),['A','B'])
  await e.actions.held({id:a,operation:'now'})
  assert.deepEqual(s.waiting.list(f.id).map(w=>w.text),['B'])
  assert.ok(e.calls.at(-1)[1].task.endsWith('A'))
})

test('un refus reçu juste après la fin du travail ne bloque pas le message',async t=>{
  const {s,f}=setup(t),e=engine(s)
  const first=await e.send(f,'Travail')
  const {waiting}=await e.send(f,'Suite')
  e.state.reply=async a=>{
    e.state.status='result_available'
    await e.actions.inspect(first.key)
    await tick()
    e.state.status='running'
    return {id:a.id,status:'refused'}
  }
  await assert.rejects(e.actions.held({id:waiting,operation:'now'}))
  await until(()=>s.waiting.list(f.id).length===0)
  assert.equal(e.calls.filter(c=>c[0]==='bridget_task_continue').length,1)
})

test('la fenêtre Mac expose chaque commande appelée par l’interface',()=>{
  const read=p=>readFileSync(new URL(p,import.meta.url),'utf8')
  const exposed=new Set(read('../preload.cjs').match(/const methods = \[([\s\S]*?)\]/)[1].match(/[a-zA-Z]+/g).concat('listen'))
  const used=new Set(readdirSync(new URL('../renderer/',import.meta.url)).filter(f=>f.endsWith('.mjs')&&f!=='client.mjs')
    .flatMap(f=>[...read('../renderer/'+f).matchAll(/\bapi\.([a-zA-Z]+)/g)].map(m=>m[1])))
  assert.deepEqual([...used].filter(name=>!exposed.has(name)),['queueOffline'])
})

test('un travail interrompu met la file en pause au lieu de la vider',async t=>{
  const {s,f}=setup(t),e=engine(s)
  const first=await e.send(f,'Travail')
  const {waiting}=await e.send(f,'Suite')
  await e.send(f,'Fin')
  e.state.status='cancelled'
  await e.actions.inspect(first.key)
  await until(()=>s.waiting.one(waiting).note)
  assert.equal(e.calls.filter(c=>/delegate|continue/.test(c[0])).length,1)
  e.state.status='running'
  await e.actions.held({id:waiting,operation:'now'})
  assert.deepEqual(s.waiting.list(f.id).map(w=>w.text),['Fin'])
})

test('une remise incertaine en milieu de file retient toute la suite',async t=>{
  const {s,f}=setup(t),e=engine(s)
  const first=await e.send(f,'Travail')
  const {waiting:a}=await e.send(f,'A'),{waiting:b}=await e.send(f,'B')
  s.waiting.mark(b,'unknown','À vérifier')
  e.state.status='result_available'
  await e.actions.inspect(first.key)
  await tick()
  assert.equal(s.waiting.list(f.id).length,2)
  await assert.rejects(e.actions.held({id:a,operation:'now'}),/à vérifier/)
})

test('un message en attente laisse intact l’extrait préparé pour le suivant',async t=>{
  const {s,a,f}=setup(t),e=engine(s)
  const first=await e.send(f,'Travail')
  await e.send(f,'Suite')
  s.changeTarget(f.id,a.id,{},'Contexte du prochain')
  e.state.status='result_available'
  await e.actions.inspect(first.key)
  await until(()=>s.waiting.list(f.id).length===0)
  assert.equal(s.getThread(f.id).handoff,'Contexte du prochain')
  assert.doesNotMatch(e.calls.at(-1)[1].task,/Contexte du prochain/)
})

test('le modèle et les droits choisis valent pour toute la conversation et pour ses branches',async t=>{
  const {s,p,a,f,say}=setup(t),e=engine(s)
  const choice={engine:'claude',model:'claude-opus-5-6',effort:'high',access:'edit'}
  const seen=(await import('../main/bridge.mjs')).catalogue({options:['compte','autre'].map(connection_id=>({engine:'claude',model:choice.model,machine_id:'serveur',connection_id,supported_efforts:['high','max']}))},{})
  e.actions.bridge.catalogue=async()=>seen
  s.changeTarget(f.id,a.id,choice,null)
  assert.equal(s.getThread(f.id).handoff,null,'la conversation se poursuit')
  assert.deepEqual(s.getThread(f.id).history,[],'un choix de modèle ne s’annule pas comme un relais')
  assert.throws(()=>s.changeTarget(f.id,s.agent(p.id,{name:'Autre'}).id,{},null),/Contexte/)
  const first=await e.send(f,'Premier')
  assert.deepEqual(s.getThread(f.id).options,choice)
  e.state.status='result_available'
  await e.actions.inspect(first.key)
  await e.send(f,'Second')
  assert.equal(e.calls.at(-1)[0],'bridget_task_continue','même modèle, même travail')
  const [,start]=e.calls.find(c=>c[0]==='bridget_auto_delegate')
  assert.equal(start.model,choice.model)
  assert.equal(start.posture,'development')
  const cut=say('assistant','Réponse',Date.now())
  assert.deepEqual(s.must('agents',s.fork({thread:f.id,message:cut}).agent).options,choice)
  assert.equal(s.must('agents',s.fork({thread:f.id,message:cut,side:true}).agent).options.access,'read')
  // Un autre modèle reçoit les échanges sans aucune case à cocher.
  const job=s.all("SELECT key FROM jobs WHERE phase<>'finished'")
  for(const {key} of job)s.progress(key,'finished',{})
  s.changeTarget(f.id,a.id,{...choice,effort:'max'},null)
  await e.send(f,'Troisième')
  assert.equal(e.calls.at(-1)[0],'bridget_auto_delegate')
  assert.match(e.calls.at(-1)[1].task,/Premier[\s\S]*Troisième/)
})

test('une conversation neuve reprend le dernier modèle, reste visible et prend le nom de sa demande',async t=>{
  const {s,p,a,f}=setup(t),e=engine(s)
  assert.deepEqual(s.startConversation({project:p.id}).options,{})
  s.changeTarget(f.id,a.id,{engine:'codex',model:'gpt-6.3-astra',effort:'high',access:'read',account:'c1'},null)
  const label=s.label({name:'Atelier'})
  const next=s.startConversation({project:p.id,label:label.id})
  assert.deepEqual(next.options,{engine:'codex',model:'gpt-6.3-astra',effort:'high'},'ni le compte ni les droits ne sont repris')
  assert.ok(s.tree().agentLabels.some(l=>l.agent===next.agent&&l.label===label.id))
  assert.notEqual(s.must('agents',s.startConversation({project:p.id}).agent).root_order,null)
  s.run("UPDATE threads SET options='{}' WHERE id=?",next.id)
  await e.send(next,'Vérifie le raccord du quai nord')
  assert.equal(s.must('agents',next.agent).name,'Vérifie le raccord du quai nord')
})

test('un fil archivé garde sa file et la reprend à la réouverture',async t=>{
  const {s,f}=setup(t),e=engine(s)
  const first=await e.send(f,'Travail')
  const {waiting}=await e.send(f,'Suite')
  s.editThread(f.id,{archived:true})
  e.state.status='result_available'
  await e.actions.inspect(first.key)
  await tick()
  assert.equal(s.waiting.one(waiting).note,'')
  s.editThread(f.id,{archived:false})
  await e.actions.release(f.id)
  assert.equal(s.waiting.list(f.id).length,0)
})

test('deux envois au même instant ne lancent qu’un travail',async t=>{
  const {s,f}=setup(t),e=engine(s)
  const q=text=>({key:randomUUID(),thread:f.id,target:f.target,text,version:0})
  const done=await Promise.allSettled([e.actions.send(q('Un')),e.actions.send(q('Deux'))])
  assert.equal(done.filter(r=>r.status==='fulfilled').length,1)
  assert.equal(e.calls.filter(c=>c[0]==='bridget_auto_delegate').length,1)
})

test('les références copiées visent les messages de la branche',t=>{
  const {s,f,say}=setup(t)
  const a=say('assistant','Première',10)
  say('user','Sur ce point',20,{refs:[{message:a,quote:'',role:'assistant',name:'Pilote',time:10,excerpt:'Première'}]})
  const end=say('assistant','Seconde',30)
  const copy=s.thread(s.fork({thread:f.id,message:end}).id).messages
  assert.equal(copy[1].meta.refs[0].message,copy[0].id)
})

test('seul un vrai contenu d’image est copié',()=>{
  assert.ok(isImage(Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),Buffer.alloc(8)])))
  assert.equal(isImage(Buffer.from('Notes personnelles renommées en .png')),false)
})

test('deux messages rapprochés à un agent partent tous les deux, dans l’ordre',async t=>{
  const {s,f}=setup(t,{kind:'contact'}),sent=[]
  const address=s.must('agents',f.agent).address
  const bridge={directory:async()=>[{address}],call:async(_p,_n,args)=>{
    await new Promise(r=>setTimeout(r,20))
    sent.push(args.body)
    return {id:args.id,status:'accepted'}
  }}
  const actions=new Actions({store:s,bridge,workspace:{head:async()=>head,content:async()=>[]},emit:()=>{}})
  const send=text=>actions.send({key:randomUUID(),thread:f.id,target:f.target,text,version:s.getThread(f.id).version},false)
  await send('Un')
  await send('Deux')
  await until(()=>sent.length===2)
  assert.deepEqual(sent,['Un','Deux'])
})
function changeModel(s,f,e,context=null){
  const next={model:'gemini-4-neon-high',engine:'antigravity'}
  e.actions.bridge.catalogue=async()=>[next]
  s.changeTarget(f.id,f.target,next,context)
  return next
}

test('changer de modèle réserve la suite et refuse même un clic immédiat devenu périmé',async t=>{
  const {s,f}=setup(t),e=engine(s)
  const first=await e.send(f,'Travail')
  const next=changeModel(s,f,e)
  const {waiting}=await e.send(f,'Reprends la correction')
  assert.ok(waiting)
  assert.equal(e.actions.control(s.thread(f.id)).now,false)
  await assert.rejects(e.actions.held({id:waiting,operation:'now'}),/modèle/)
  assert.equal(e.calls.length,1)
  e.state.status='result_available'
  await e.actions.inspect(first.key)
  e.state.status='running'
  await until(()=>!!s.job(waiting))
  assert.equal(s.job(waiting).payload.args.model,next.model)
  assert.equal(s.job(waiting).payload.call,'bridget_auto_delegate')
  assert.equal(e.calls.filter(([name])=>name==='bridget_send').length,0)
})

test('Stop attend la fin effective puis transmet une seule fois au nouveau modèle',async t=>{
  const {s,f}=setup(t),e=engine(s)
  const first=await e.send(f,'Travail')
  const next=changeModel(s,f,e)
  const {waiting}=await e.send(f,'Reprends la correction')
  const call=e.actions.bridge.call
  e.actions.bridge.call=async(p,name,args)=>name==='bridget_task_cancel'?
    {task_id:args.task_id,status:'cancelling'}:call(p,name,args)
  await e.actions.stop(f.id,first.key)
  await tick()
  assert.equal(s.job(waiting),undefined)
  assert.equal(s.waiting.one(waiting).state,'held')
  e.state.status='cancelled'
  await e.actions.inspect(first.key)
  e.state.status='running'
  await Promise.all([e.actions.release(f.id),e.actions.release(f.id)])
  assert.equal(s.job(waiting)?.payload.args.model,next.model)
  assert.equal(s.job(waiting).payload.args.engine,next.engine)
  assert.equal(s.waiting.list(f.id).length,0)
  assert.equal(e.calls.filter(([,a])=>a.request_id===waiting).length,1)
})

test('une interruption sans Stop ne lance jamais le modèle suivant',async t=>{
  const {s,f}=setup(t),e=engine(s)
  const first=await e.send(f,'Travail')
  changeModel(s,f,e)
  const {waiting}=await e.send(f,'Suite')
  e.state.status='cancelled'
  await e.actions.inspect(first.key)
  await e.actions.release(f.id)
  assert.ok(s.waiting.one(waiting).note)
  assert.equal(s.job(waiting),undefined)
})

test('un autre changement de modèle avant la fin laisse la demande à vérifier',async t=>{
  const {s,f}=setup(t),e=engine(s)
  const first=await e.send(f,'Travail')
  changeModel(s,f,e)
  const {waiting}=await e.send(f,'Suite')
  s.changeTarget(f.id,f.target,{},null)
  await assert.rejects(e.actions.held({id:waiting,operation:'now'}),/modèle/)
  e.state.status='result_available'
  await e.actions.inspect(first.key)
  await e.actions.release(f.id)
  assert.match(s.waiting.one(waiting).note,/modèle/)
  assert.equal(s.job(waiting),undefined)
})

test('le nouveau modèle reçoit son extrait une seule fois sans écraser un autre brouillon',async t=>{
  const {s,f}=setup(t),e=engine(s)
  const first=await e.send(f,'Travail')
  changeModel(s,f,e,'Extrait à transmettre')
  const {waiting}=await e.send(f,'Suite')
  assert.ok(waiting)
  const saved=s.getThread(f.id)
  assert.equal(saved.handoff,null)
  s.draft(f.id,saved.version,{text:'Autre brouillon',files:[]})
  e.state.status='result_available'
  await e.actions.inspect(first.key)
  e.state.status='running'
  await until(()=>!!s.job(waiting))
  assert.equal(s.job(waiting).payload.args.task.split('Extrait à transmettre').length,2)
  assert.equal(s.getThread(f.id).draft.text,'Autre brouillon')
})

test('un reçu de Stop perdu ne déclenche pas la relève',async t=>{
  const {s,f}=setup(t),e=engine(s)
  const first=await e.send(f,'Travail')
  changeModel(s,f,e)
  const {waiting}=await e.send(f,'Suite')
  const call=e.actions.bridge.call
  e.actions.bridge.call=async(p,name,args)=>{
    if(name!=='bridget_task_cancel')return call(p,name,args)
    e.state.status='cancelled'
    await e.actions.inspect(first.key)
    throw Error('Liaison perdue')
  }
  await assert.rejects(e.actions.stop(f.id,first.key),/incertaine/)
  await e.actions.release(f.id)
  assert.ok(s.waiting.one(waiting).note)
  assert.equal(s.job(waiting),undefined)
})

test('après un premier refus, la question récupérée ne devient pas sa propre consigne passée',async t=>{
  const {s,f,say}=setup(t,{kind:'contact'})
  const cut=say('assistant','Texte transmis par la source',10)
  const branch=s.fork({thread:f.id,message:cut}),e=engine(s)
  const call=e.actions.bridge.call
  e.actions.bridge.call=async()=>{throw Object.assign(Error('Refus'),{code:'native_delegation_refused',refusal:'routing_candidate_unavailable'})}
  const first=await e.send(branch,'Reprenons ici')
  assert.equal(first.phase,'refused')
  assert.equal(e.calls.length,0)
  e.actions.bridge.call=call
  await e.send(branch,s.job(first.key).payload.question)
  assert.equal(e.calls.length,1)
  const task=e.calls[0][1].task
  assert.match(task,/Texte transmis par la source/)
  assert.equal(task.split('Reprenons ici').length,2)
  assert.equal(s.thread(branch.id).messages.filter(m=>m.body==='Reprenons ici').length,2)
})

test('après un refus le texte repris ne figure pas aussi dans le contexte du fil',async t=>{
  const {s,f}=setup(t),e=engine(s)
  const prior=await e.send(f,'Premier échange')
  s.progress(prior.key,'finished',{body:'Réponse précédente'})
  const refused=await e.send(f,'Question à reprendre')
  s.progress(refused.key,'refused',{details:{code:'invalid_arguments'}})
  const context=e.actions.sameAgentContext(s.getThread(f.id))
  assert.match(context,/Premier échange/)
  assert.doesNotMatch(context,/Question à reprendre/)
  assert.ok(s.one('SELECT 1 FROM messages WHERE job=?',refused.key))
})

for(const changed of [{machine:'atelier'},{workspace:'worktree'},{effort:'high'},{service:'fast'}]){
  test('la file conserve le choix de départ si le réglage change ensuite : '+Object.keys(changed)[0],async t=>{
    const {s,f}=setup(t),e=engine(s)
    const first=await e.send(f,'Travail')
    const {waiting}=await e.send(f,'Suite')
    s.changeTarget(f.id,f.target,changed,null)
    e.state.status='result_available'
    await e.actions.inspect(first.key)
    await e.actions.release(f.id)
    assert.equal(s.job(waiting),undefined)
    assert.match(s.waiting.one(waiting).note,/choix|réglage/)
  })
}

for(const variant of ['reçu','autre cible','texte différent','en vol','indisponible','copie','autre clé','réponse incohérente']){
  test('doublon pendant une réponse, preuve '+variant,async t=>{
    const {s,f}=setup(t),e=engine(s),text='Même consigne'
    const first=await e.send(f,'Travail')
    const prior=(await e.send(f,text)).waiting
    await e.actions.held({id:prior,operation:'now'})
    if(variant==='copie')s.run("UPDATE messages SET meta=json_set(meta,'$.copied',1) WHERE job=?",first.key)
    const {waiting}=await e.send(f,text)
    const call=e.actions.bridge.call,ops=[]
    e.actions.bridge.call=async(p,name,args)=>{
      ops.push(name)
      if(name!=='bridget_ledger')return call(p,name,args)
      if(variant==='indisponible')throw Error('hors ligne')
      return {messages:[{id:variant==='autre clé'?randomUUID():prior,body:variant==='texte différent'?'autre':text,
        to:variant==='autre cible'?randomUUID():e.state.child,delivery_status:variant==='en vol'?'en_vol':'recu'}]}
    }
    e.state.reply=a=>({id:variant==='réponse incohérente'?randomUUID():a.id,status:'duplicate'})
    const result=await e.actions.held({id:waiting,operation:'now'})
    if(variant==='reçu'){
      assert.equal(result.alreadyReceived,true)
      assert.equal(s.thread(f.id).messages.at(-1).meta.confirmedCopy,1)
      assert.equal(s.waiting.list(f.id).length,0)
    }else{
      const row=s.waiting.one(waiting)
      assert.equal(row.state,variant==='réponse incohérente'?'unknown':'held')
      assert.ok(row.note)
      assert.equal(row.text,text)
      assert.ok(!result.sent)
    }
    assert.equal(s.thread(f.id).messages.filter(m=>m.body===text).length,1)
    assert.equal(ops.filter(op=>op==='bridget_send').length,1)
    e.state.status='result_available'
    await e.actions.inspect(first.key)
    await tick()
    assert.equal(ops.filter(op=>op==='bridget_send'||op==='bridget_task_continue').length,1)
  })
}
for(const mode of ['queued_peer_busy','queued_until_turn_end','queued_next_turn'])test('intervention différée, '+mode,async t=>{
  const {s,f}=setup(t),e=engine(s)
  await e.send(f,'Travail')
  const {waiting}=await e.send(f,'Après')
  e.state.reply=a=>({id:a.id,status:'accepted',delivery_mode:mode})
  assert.equal((await e.actions.held({id:waiting,operation:'now'})).later,true)
  assert.equal(s.thread(f.id).messages.at(-1).meta.during,'next')
})
