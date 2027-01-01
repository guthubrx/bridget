import { desktopService } from '../main/service.mjs'
import {manualModel} from '../renderer/model-confirmation.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync,rmSync,writeFileSync,truncateSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { Bridge,localHost,childLinks } from '../main/bridge.mjs'
import { threadActivity } from '../renderer/sidebar-state.mjs'
import { Store } from '../main/store.mjs'
import { Actions } from '../main/actions.mjs'
import { branchContext,missionDialogue,missionProof } from '../main/branches.mjs'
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
  const first={key:randomUUID(),thread:f.id,target:f.target,recipient:actions.deliveryChoice(f.id),text:'Première question'}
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
  await assert.rejects(e.actions.held({id:waiting,operation:'now'}),/en pause/)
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

test('un refus immédiat reçu après la fin du travail exige un nouveau geste explicite',async t=>{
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
  await e.actions.release(f.id)
  assert.equal(e.calls.filter(c=>c[0]==='bridget_task_continue').length,0)
  assert.match(s.waiting.one(waiting).note,/en pause/)
  await e.actions.held({id:waiting,operation:'now'})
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

test('le modèle enregistré avant la mise à jour reste valable',async t=>{
  const {s,a,f}=setup(t),e=engine(s)
  const choice={engine:'claude',model:'claude-opus-5-6',effort:'high',access:'edit'}
  e.actions.bridge.catalogue=async()=>[{...choice,efforts:['high'],machine:'serveur'}]
  s.changeTarget(f.id,a.id,choice,null)
  await e.send(f,'Premier')
  assert.equal(e.calls.length,1)
  assert.equal(e.calls[0][1].pin.model,choice.model)
  assert.equal(e.calls[0][1].reply_timeout,0)
  assert.deepEqual(s.getThread(f.id).options,choice)
})

test('le modèle et le droit de modifier restent dans la bifurcation, la question annexe reste en lecture',async t=>{
  const {s,p,a,f,say}=setup(t),e=engine(s)
  const choice={engine:'claude',model:'claude-opus-5-6',effort:'high',access:'edit',reason:manualModel}
  const seen=(await import('../main/bridge.mjs')).catalogue({options:['compte','autre'].map(connection_id=>({engine:'claude',model:choice.model,machine_id:'serveur',connection_id,supported_efforts:['high','max']}))},{})
  e.actions.bridge.catalogue=async()=>seen
  s.changeTarget(f.id,a.id,choice,null)
  assert.equal(s.getThread(f.id).handoff,null,'la conversation se poursuit')
  assert.deepEqual(s.getThread(f.id).history,[],'un choix de modèle ne s’annule pas comme un relais')
  const other=s.agent(p.id,{name:'Autre'})
  const before=s.getThread(f.id)
  assert.throws(()=>s.changeTarget(f.id,other.id,{},null),/Choisissez un extrait pour changer de destinataire/)
  assert.deepEqual(s.getThread(f.id),before,'un refus conserve le destinataire, le modèle et les droits')
  const first=await e.send(f,'Premier')
  assert.deepEqual(s.getThread(f.id).options,choice)
  e.state.status='result_available'
  await e.actions.inspect(first.key)
  await e.send(f,'Second')
  assert.equal(e.calls.at(-1)[0],'bridget_task_continue','même modèle, même travail')
  const [,start]=e.calls.find(c=>c[0]==='bridget_auto_delegate')
  assert.equal(start.model,choice.model)
  assert.equal(start.pin?.model,choice.model,'le choix confirmé est transmis au moteur')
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

for(const kind of ['auto','contact'])test('Un clone de '+kind+' hérite des droits d’écriture du projet ou du parent',async t=>{
  const {s,p,a,f,say}=setup(t,{kind}),e=engine(s)
  s.editProject(p.id,{settings:{bridget:true,runtime:{access:'edit'}}})
  s.agent(p.id,{id:a.id,options:{access:'edit'},mandate:'Mandat du titulaire'})
  const cut=say('assistant','Réponse publique',1)
  const child=s.fork({thread:f.id,message:cut})
  assert.equal(e.calls.length,0)
  assert.equal(s.must('agents',f.agent).options.access,'edit')
  const run=await e.send(child,'Modifier')
  assert.equal(e.calls.length,1)
  assert.equal(e.calls[0][1].posture,'development')
  assert.doesNotMatch(e.calls[0][1].task,/Mandat du titulaire/)
  // Une question annexe (side) reste en lecture seule.
  const side=s.fork({thread:f.id,message:cut,side:true})
  assert.equal(s.must('agents',side.agent).options.access,'read')
  assert.ok(run.key)
  assert.equal(s.must('agents',f.agent).options.access,'edit')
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

test('le brouillon signale toute référence abrégée, jamais un passage cité en entier',t=>{
  const {s,f,say}=setup(t)
  const full='a'.repeat(11999)+'🌍'
  const first=say('assistant',full,10)
  const second=say('assistant',full+'z',20)
  const refs=s.references(f.id,[{message:first},{message:second},{message:second,quote:'🌍'}])
  assert.deepEqual(refs.map(r=>Boolean(r.shortened)),[false,true,false])
  assert.equal(refs[0].excerpt.length,160)
  assert.equal(refs[2].excerpt,'🌍')
})

test('100 références distinctes restent dans leur ordre, le brouillon résiste à la 101e',t=>{
  const {s,f,say}=setup(t)
  const list=Array.from({length:101},(_,i)=>({message:say('assistant','Réponse '+i,i+1)}))
  const refs=s.references(f.id,list.slice(0,100))
  s.draft(f.id,s.getThread(f.id).version,{text:'Compare',refs,files:[]})
  assert.throws(()=>s.references(f.id,list),/100 références/)
  assert.deepEqual(s.getThread(f.id).draft.refs.map(r=>r.message),list.slice(0,100).map(r=>r.message))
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

for(const variant of ['reçu','premier geste reçu','autre auteur','autre cible','texte différent','en vol','indisponible','copie','autre clé','réponse incohérente','deux reçus','profil changé']){
  test('doublon pendant une réponse, preuve '+variant,async t=>{
    const {s,f,p}=setup(t),e=engine(s),text='Même consigne',owner=randomUUID()
    s.setPref('owner:'+p.identity,owner)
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
      const id=variant==='autre clé'?randomUUID():['premier geste reçu','copie'].includes(variant)?prior:waiting
      const proof={from:variant==='autre auteur'?randomUUID():owner,id,body:variant==='texte différent'?'autre':text,
        to:variant==='autre cible'?randomUUID():e.state.child,delivery_status:variant==='en vol'?'en_vol':'recu'}
      if(variant==='profil changé')s.setPref('owner:'+p.identity,randomUUID())
      return {messages:variant==='deux reçus'?[proof,{...proof,delivery_status:'en_vol'}]:[proof]}
    }
    e.state.reply=a=>({id:variant==='réponse incohérente'?randomUUID():a.id,status:'duplicate'})
    const result=await e.actions.held({id:waiting,operation:'now'})
    if(variant==='reçu'){
      assert.equal(result.alreadyReceived,true)
      assert.equal(s.thread(f.id).messages.at(-1).meta.confirmedCopy,1)
      assert.equal(s.thread(f.id).messages.at(-1).meta.receipt,waiting)
      assert.equal(s.waiting.list(f.id).length,0)
    }else{
      const row=s.waiting.one(waiting)
      assert.equal(row.state,variant==='réponse incohérente'?'unknown':'held')
      assert.ok(row.note)
      assert.equal(row.text,text)
      assert.ok(!result.sent)
    }
    const messages=s.thread(f.id).messages.filter(m=>m.body===text)
    assert.equal(messages.length,variant==='reçu'?2:1)
    assert.equal(messages[0].meta.receipt,prior)
    assert.equal(messages[0].meta.confirmedCopy,undefined)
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

test('une mission sans arrêt ciblé ne reçoit ni annulation ni consigne immédiate à retardement',async t=>{
  const {s,f}=setup(t),e=engine(s)
  const first=await e.send(f,'Calcul en cours')
  const text='Question urgente'
  const {waiting:id}=await e.send(f,text)
  const expected={thread:f.id,target:f.target,text,control:first.key}
  await assert.rejects(e.actions.held({operation:'interrupt',id,expected}),/ne peut pas interrompre/)
  assert.match(s.waiting.one(id).note,/pause/)
  e.state.status='result_available'
  await e.actions.inspect(first.key)
  await e.actions.release(f.id)
  assert.equal(s.waiting.one(id).text,text)
  assert.equal(e.calls.filter(([op])=>['bridget_task_continue','bridget_task_cancel','bridget_send'].includes(op)).length,0)
})

test('une bifurcation ne copie ni le mandat personnel ni la fonction du titulaire',t=>{
  const {s,p,a,f,say}=setup(t)
  s.agent(p.id,{id:a.id,pilot:true,mandate:'Mandat confidentiel réservé au titulaire'})
  const cut=say('assistant','Texte partageable',100)
  for(const side of [false,true]){
    const next=s.fork({thread:f.id,message:cut,side})
    const child=s.must('agents',next.agent)
    assert.equal(child.mandate,'')
    assert.equal(child.pilot,false)
    assert.notEqual(child.id,a.id)
    assert.equal(child.address,null)
  }
  assert.equal(s.must('agents',a.id).mandate,'Mandat confidentiel réservé au titulaire')
})

for(const event of ['mandat','passation','ancienne version'])test('la file garde le message après changement de destination ou preuve absente, '+event,async t=>{
  const {s,p,a,f}=setup(t),{actions,calls}=engine(s)
  const row=s.waiting.add({thread:f.id,target:a.id,text:'Conserver',files:[],refs:[]})
  if(event==='mandat')s.agent(p.id,{id:a.id,mandate:'Autre mandat'})
  if(event==='passation')s.run("INSERT INTO custody VALUES(?,2,'active',?,?)",a.id,randomUUID(),randomUUID())
  if(event==='ancienne version')s.run("UPDATE waiting SET recipient=NULL WHERE id=?",row.id)
  await actions.release(f.id)
  assert.equal(calls.length,0)
  assert.equal(s.job(row.id)==null,true)
  assert.equal(s.waiting.one(row.id).text,'Conserver')
  assert.match(s.waiting.one(row.id).note,/destinataire|mandat/)
})

test('la passation du destinataire pendant la préparation conserve la saisie',async t=>{
  const {s,p,f}=setup(t),{actions,send,calls}=engine(s)
  const target=s.agent(p.id,{name:'Second'})
  const current=s.changeTarget(f.id,target.id,{},'')
  s.draft(f.id,current.version,{text:'Conserver',files:[]})
  actions.workspace.content=async()=>{
    s.run("INSERT INTO custody VALUES(?,2,'active',?,?)",target.id,randomUUID(),randomUUID())
    return []
  }
  await assert.rejects(send(current,'Conserver'),/destinataire|transfert|mandat/)
  assert.equal(s.getThread(f.id).draft.text,'Conserver')
  assert.equal(calls.length,0)
})

test('une passation vide ne réintroduit pas les échanges copiés dans la reprise ni dans la branche suivante',t=>{
  const {s,p,f,say}=setup(t)
  const branch=s.fork({thread:f.id,message:say('assistant','ANCIEN_PRIVE',10)})
  const other=s.agent(p.id,{name:'Relève',kind:'auto'})
  const current=s.changeTarget(branch.id,other.id,{},'')
  assert.equal(branchContext(s,branch.id),'')
  const key=randomUUID()
  s.begin({key,thread:branch.id,kind:'mission',payload:{target:other.id,handoff:''},text:'NOUVELLE_CONSIGNE',version:current.version})
  s.claim(key)
  s.progress(key,'finished',{body:'NOUVELLE_REPONSE'})
  const fork=s.fork({thread:branch.id,message:s.job(key).result})
  for(const id of [branch.id,fork.id]){
    assert.ok(s.thread(id).messages.some(m=>m.body==='ANCIEN_PRIVE'))
    const text=branchContext(s,id)
    assert.doesNotMatch(text,/ANCIEN_PRIVE/)
    assert.match(text,/NOUVELLE_CONSIGNE[\s\S]*NOUVELLE_REPONSE/)
  }
})

test('le clonage conserve un refus à l’écran sans en faire une consigne',t=>{
  const {s,f,say}=setup(t),key=randomUUID()
  s.begin({key,thread:f.id,kind:'mission',payload:{target:f.target},text:'REFUS_ANTERIEUR',version:f.version})
  s.claim(key)
  s.progress(key,'refused',{details:{code:'invalid_arguments'}})
  const branch=s.fork({thread:f.id,message:say('assistant','EXTRAIT_VALIDE',Date.now()+1)})
  assert.ok(s.thread(branch.id).messages.some(m=>m.body==='REFUS_ANTERIEUR'))
  assert.doesNotMatch(branchContext(s,branch.id),/REFUS_ANTERIEUR/)
  assert.match(branchContext(s,branch.id),/EXTRAIT_VALIDE/)
})

test('les échanges protégés ne repartent jamais en clair avec une reprise ou un clone',t=>{
  const {s,f,say}=setup(t),key=randomUUID()
  s.begin({key,thread:f.id,kind:'local',payload:{target:f.target,protectedReply:true},text:'PRIVE_DEMANDE',version:0})
  s.claim(key)
  s.progress(key,'finished',{body:'PRIVE_REPONSE'})
  const branch=s.fork({thread:f.id,message:say('assistant','OUVERT',Date.now()+1)})
  assert.doesNotMatch(branchContext(s,branch.id),/PRIVE_/)
  assert.doesNotMatch(engine(s).actions.sameAgentContext(s.getThread(f.id)),/PRIVE_/)
  assert.equal(s.thread(branch.id).messages.length,3)
})

test('le sélecteur tient compte des pièces déjà jointes avant la première lecture',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'bridget-lot-'))
  const paths=Array.from({length:100},(_,i)=>join(dir,'pièce-'+i))
  const service=desktopService({dir,binary:'/bin/true',emit:()=>{},pick:async()=>paths,confirm:async()=>false})
  t.after(async()=>{await service.close();rmSync(dir,{recursive:true,force:true})})
  const p=service.store.project(dir)
  let reads=0,active=0,peak=0
  service.workspace.attach=async(project,path)=>{
    reads++
    peak=Math.max(peak,++active)
    await Promise.resolve()
    active--
    return path
  }
  for(const existing of [1,-1,0.5,'1'])await assert.rejects(service.commands.openFiles({id:p.id,existing}),/100 pièces/)
  assert.equal(reads,0)
  for(const path of paths)writeFileSync(path,'')
  truncateSync(paths.at(-1),2*1024**3+1)
  await assert.rejects(service.commands.openFiles({id:p.id}),/2 Gio/)
  assert.equal(reads,0)
  truncateSync(paths.at(-1),30)
  truncateSync(paths[0],20)
  let available=49
  service.workspace.delivery.availableBytes=async folder=>{
    assert.equal(folder,service.workspace.dir)
    return available
  }
  await assert.rejects(service.commands.openFiles({id:p.id}),/espace libre/)
  assert.equal(reads,0)
  available=50
  assert.deepEqual(await service.commands.openFiles({id:p.id}),paths)
  assert.equal(peak,1)
  assert.equal(reads,100)
})

function localInterruption(t){
  const dir=mkdtempSync(join(tmpdir(),'bridget-local-priorite-'))
  const service=desktopService({dir,binary:'/bin/true',emit:()=>{},pick:async()=>[],confirm:async()=>true})
  t.after(async()=>{await service.close();rmSync(dir,{recursive:true,force:true})})
  const s=service.store,p=s.project(dir),a=s.agent(p.id,{name:'Pilote',kind:'local'})
  return {s,f:s.newThread(a.id,'Interruption locale'),service}
}

for(const outcome of ['interrompue','terminée','erreur','modifiée','autre modèle'])test('Maintenant sur une réponse locale '+outcome,async t=>{
  const {s,f,service}=localInterruption(t)
  s.changeTarget(f.id,f.target,{localModel:'local'},null)
  const calls=[],gate=Promise.withResolvers()
  const local={active:new Map(),history:()=>[],assert:async()=>{},cancel(key){this.active.get(key)?.abort()},
    async chat(key,input){
      const abort=new AbortController()
      this.active.set(key,abort)
      calls.push(input.messages.at(-1).content)
      try{
        if(calls.length===1){
          await gate.promise
          if(outcome==='erreur')throw Error('Panne')
          if(outcome!=='terminée')abort.signal.throwIfAborted()
        }
        return 'Fin'
      }finally{this.active.delete(key)}
    }}
  const actions=Object.assign(service.actions,{workspace:{content:async()=>[]},local})
  const send=text=>actions.submit({key:randomUUID(),thread:f.id,target:f.target,version:s.getThread(f.id).version,text})
  const first=await send('En cours')
  const text='Prioritaire'
  const {waiting:id}=await send(text)
  const expected={thread:f.id,target:f.target,text,control:first.key,recipient:actions.deliveryChoice(f.id)}
  const invoke=()=>service.commands.held({operation:'interrupt',id,expected})
  await assert.rejects(service.commands.held({operation:'interrupt',id,expected:{...expected,control:randomUUID()}}),/changé/)
  assert.equal(local.active.get(first.key).signal.aborted,false)
  assert.equal((await invoke()).requested,true)
  await assert.rejects(invoke())
  assert.equal(local.active.get(first.key).signal.aborted,true)
  if(outcome==='modifiée')s.waiting.edit(id,'Modifier')
  if(outcome==='autre modèle')s.changeTarget(f.id,f.target,{localModel:'autre'},null)
  assert.equal(calls.length,1)
  gate.resolve()
  await until(()=>!actions.running.has(first.key))
  await actions.release(f.id)
  if(outcome==='interrompue'){
    await until(()=>s.job(id)?.phase==='finished')
    assert.deepEqual(calls,['En cours',text])
    assert.equal(s.waiting.list(f.id).length,0)
  }else{
    assert.equal(calls.length,1)
    assert.equal(s.waiting.one(id).text,outcome==='modifiée'?'Modifier':text)
    assert.ok(s.waiting.one(id).note)
  }
})

test('Maintenant vérifie le contexte local complet avant de couper la réponse',async t=>{
  const {s,f,service}=localInterruption(t)
  s.changeTarget(f.id,f.target,{localModel:'local'},null)
  s.agent(f.project,{id:f.target,mandate:'Consigne propre au profil'})
  const key=randomUUID(),controller=new AbortController()
  const local={active:new Map([[key,controller]]),cancel(){controller.abort()},assert:async()=>{}}
  const actions=Object.assign(service.actions,{local,workspace:{content:async()=>[]}})
  s.begin({key,kind:'local',text:'Question',thread:f.id,version:s.getThread(f.id).version,payload:{target:f.target}})
  s.claim(key)
  s.progress(key,'working')
  const text='é'.repeat(150000),row=s.waiting.add({thread:f.id,target:f.target,text})
  const expected={thread:f.id,target:f.target,text,control:key,recipient:actions.deliveryChoice(f.id)}
  await assert.rejects(service.commands.held({operation:'interrupt',id:row.id,expected}),/150 000/)
  assert.equal(controller.signal.aborted,false)
  assert.equal(s.job(key).phase,'working')
  assert.equal(s.waiting.one(row.id).text,text)
  assert.match(s.waiting.one(row.id).note,/150 000/)
})

test('L’éclair contrôle la taille protégée sans changer la table de la réponse en cours',async t=>{
  const {s,f,service}=localInterruption(t)
  s.changeTarget(f.id,f.target,{localModel:'local'},null)
  const key=randomUUID(),controller=new AbortController(),previews=[]
  const local={active:new Map([[key,controller]]),cancel(){controller.abort()},assert:async()=>{}}
  const effective={enabled:true,maskLocal:true,mode:'jetons',profile:'privé'}
  const silenio={resolveForThread:()=>({effective}),maskForThread:async()=>assert.fail('Masquage prématuré'),
    previewForThread:async(thread,value)=>{
      assert.equal(thread,f.id)
      previews.push(value)
      return {enabled:true,texte:value==='À traiter'?'x'.repeat(150001):value,profil:effective.profile,mode:effective.mode}
    }}
  const actions=Object.assign(service.actions,{local,silenio,workspace:{content:async()=>[]}})
  s.begin({key,kind:'local',text:'Question',thread:f.id,version:s.getThread(f.id).version,payload:{target:f.target}})
  s.claim(key)
  s.progress(key,'working')
  const id=randomUUID(),text='À traiter'
  const result=await actions.submit({key:id,thread:f.id,target:f.target,version:s.getThread(f.id).version,text,
    immediate:{control:key,recipient:actions.deliveryChoice(f.id)}})
  assert.match(result.problem,/150 000/)
  assert.equal(previews.at(-1),text)
  assert.equal(controller.signal.aborted,false)
  assert.equal(s.job(key).phase,'working')
  assert.equal(s.waiting.one(id).text,text)
  assert.equal(s.waiting.list(f.id).length,1)
})

for(const reason of ['image illisible','modèle indisponible'])test('362 - Maintenant conserve la réponse locale si '+reason,async t=>{
  const {s,f,service}=localInterruption(t)
  s.changeTarget(f.id,f.target,{localModel:'local'},null)
  const key=randomUUID(),controller=new AbortController(),file={id:randomUUID(),mime:'image/png',name:'Plan.png'}
  const local={active:new Map([[key,controller]]),cancel(){controller.abort()},assert:async(model,image)=>{
    assert.equal(model,'local')
    assert.equal(image,true)
    if(reason==='modèle indisponible')throw Error(reason)
  }}
  const workspace={content:async()=>[],verifiedBytes:async id=>{assert.equal(id,file.id);throw Error('image illisible')}}
  const actions=Object.assign(service.actions,{local,workspace})
  s.begin({key,kind:'local',text:'Question',thread:f.id,version:s.getThread(f.id).version,payload:{target:f.target}})
  s.claim(key)
  s.progress(key,'working')
  const text='Question urgente',row=s.waiting.add({thread:f.id,target:f.target,text,files:[file]})
  const expected={thread:f.id,target:f.target,text,control:key,recipient:actions.deliveryChoice(f.id)}
  await assert.rejects(service.commands.held({operation:'interrupt',id:row.id,expected}),new RegExp(reason))
  assert.equal(controller.signal.aborted,false)
  assert.equal(s.job(key).phase,'working')
  assert.deepEqual(s.waiting.one(row.id),{...row,note:reason})
})

for(const state of ['en cours','annulée sans preuve','arrêt confirmé'])test('Maintenant après réouverture sur disque, réponse '+state,async t=>{
  const dir=mkdtempSync(join(tmpdir(),'bridget-priorite-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const db=join(dir,'essai.db'),s=new Store(db)
  const p=s.project('/projet'),agent=s.agent(p.id,{name:'Local',kind:'local',options:{localModel:'local'}})
  const f=s.newThread(agent.id,'Essai'),key=randomUUID()
  const controller=new AbortController(),calls=[]
  const local={active:new Map([[key,controller]]),cancel(){controller.abort()},history:()=>[],assert:async()=>{},
    chat:async(k,input)=>{calls.push(input.messages.at(-1).content);return 'Réponse'}}
  const create=store=>new Actions({store,bridge:{},emit:()=>{},local,workspace:{content:async()=>[]}})
  const actions=create(s)
  s.begin({key,kind:'local',text:'Question',thread:f.id,version:0,payload:{target:f.target}})
  s.claim(key)
  s.progress(key,'working')
  const text='Question urgente',row=s.waiting.add({thread:f.id,target:f.target,text})
  await actions.held({operation:'interrupt',id:row.id,expected:{thread:f.id,target:f.target,text,control:key,recipient:actions.deliveryChoice(f.id)}},{fromClient:true})
  assert.equal(controller.signal.aborted,true)
  if(state!=='en cours')s.progress(key,'cancelled',{details:{localInterruption:state==='arrêt confirmé'}})
  s.close()
  const reopened=new Store(db),next=create(reopened)
  t.after(()=>reopened.close())
  await next.release(f.id)
  await next.release(f.id)
  if(state==='arrêt confirmé'){
    assert.deepEqual(calls,[text])
    assert.equal(reopened.waiting.list(f.id).length,0)
  }else{
    assert.deepEqual(calls,[])
    assert.ok(reopened.waiting.one(row.id).note)
  }
})
test('362 - inventorier la bifurcation sans transmettre les consignes, le brouillon ou les droits',t=>{
  const {s,p,a,f,say}=setup(t,{kind:'contact'})
  s.run("UPDATE agents SET mandate=?,pilot=1 WHERE id=?",'consigne confidentielle',a.id)
  s.run('INSERT INTO origins(thread,source,remote,address,originRoot) VALUES (?,?,?,?,?)',f.id,'t3','externe',a.address,p.root)
  const question=say('user','privé',10,{personal:true})
  const reply=say('assistant','réponse réservée',12,{refs:[{message:question}]})
  const child=s.fork({thread:f.id,message:reply})
  say('user','après la copie',14)
  s.draft(f.id,s.getThread(f.id).version,{text:'brouillon privé',files:[]})
  const before=s.one('SELECT total_changes() n').n
  const report=s.previewMigration({thread:f.id,branch:child.id})
  assert.equal(s.one('SELECT total_changes() n').n,before)
  assert.equal(report.source.followed,true)
  assert.equal(report.source.mandate,true)
  assert.equal(report.source.draft,true)
  assert.equal(report.history.match,true)
  assert.equal(report.history.excluded,1)
  assert.equal(report.history.after,1)
  assert.equal(report.history.citations,1)
  assert.equal(report.destination.mandate,false)
  assert.equal(report.destination.addressState,'pending')
  assert.equal(report.destination.uniqueRecipient,true)
  assert.equal(report.simulation,true)
  assert.equal(report.authorized,false)
  assert.equal(report.external.memory,'unverified')
  assert.equal(report.external.roles,'unverified')
  assert.equal(report.external.wakes,'unverified')
  for(const secret of ['confidentielle','privé','réservée','après la copie',a.address,p.root,f.id,child.id]){
    assert.ok(!JSON.stringify(report).includes(secret))
  }
  assert.equal(s.getThread(f.id).draft.text,'brouillon privé')
  assert.equal(s.must('agents',child.agent).mandate,'')
})

test('362 - une copie divergente, une réponse en attente ou un rappel empêchent une passation silencieuse',t=>{
  const {s,f,say}=setup(t)
  const anchor=say('assistant','premier état',10)
  const child=s.fork({thread:f.id,message:anchor})
  const preview=()=>s.previewMigration({thread:f.id,branch:child.id})
  assert.equal(preview().history.match,true)
  s.run('UPDATE messages SET body=? WHERE thread=?','autre état',child.id)
  assert.equal(preview().history.match,false)
  s.waiting.add({thread:f.id,target:f.agent,text:'encore en attente',files:[],refs:[]})
  s.run('INSERT INTO profile_wake_grants(schedule,profile,thread,stamp,due) VALUES(?,?,?,?,?)',randomUUID(),child.agent,child.id,'preuve',Math.floor(Date.now()/1000)+3600)
  assert.equal(preview().source.queued,true)
  assert.equal(preview().destination.localGrants,1)
  assert.equal(preview().authorized,false)
  assert.equal(s.all('SELECT * FROM waiting').length,1)
})

test('362 - refuser une fausse filiation, une question annexe, un autre projet ou une garde transférée',t=>{
  const {s,f,a,say}=setup(t)
  const message=say('assistant','réponse',10)
  const child=s.fork({thread:f.id,message})
  const side=s.fork({thread:f.id,message,side:true})
  const other=s.newThread(a.id)
  const second=s.project('/projet-2')
  const outside=s.newThread(s.agent(second.id,{name:'Autre'}).id)
  for(const [thread,branch] of [[f.id,f.id],[other.id,child.id],[f.id,side.id],[outside.id,child.id],[f.id,other.id]]){
    assert.throws(()=>s.previewMigration({thread,branch}),/bifurcation/)
  }
  s.run("INSERT INTO custody(agent,generation,state,peer,move) VALUES(?,1,'frozen','autre','x')",child.agent)
  assert.throws(()=>s.previewMigration({thread:f.id,branch:child.id}),/lecture seule/)
})

test('362 - la simulation compare les citations, signale les pièces manquantes et laisse les deux histoires intactes',t=>{
  const {s,f,say}=setup(t)
  const first=say('user','question',1)
  const second=say('assistant','réponse',1,{refs:[{message:first}]})
  s.run('UPDATE messages SET files=? WHERE id=?',JSON.stringify([{id:randomUUID()}]),second)
  const child=s.fork({thread:f.id,message:second})
  const preview=()=>s.previewMigration({thread:f.id,branch:child.id})
  assert.equal(preview().history.missing,1)
  assert.equal(preview().history.match,true)
  s.message(child.id,'user','nouvelle question',{time:2})
  assert.equal(preview().history.match,true)
  s.run("UPDATE messages SET meta=json_set(meta,'$.refs[0].message',?) WHERE id=?",first,child.forkedFrom.last)
  assert.equal(preview().history.match,false)
  s.newThread(child.agent,'Autre conversation')
  assert.equal(preview().destination.uniqueRecipient,false)
  assert.equal(preview().destination.otherThreads,1)
})

test('362 - après réouverture le profil autonome traite seulement le contexte autorisé, puis le parent reste utilisable',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'passation-'))
  const db=join(dir,'essai.db')
  let s=new Store(db)
  t.after(()=>{s.close();rmSync(dir,{recursive:true,force:true})})
  const p=s.project('/projet-fictif')
  s.editProject(p.id,{settings:{bridget:true}})
  const parent=s.startConversation({project:p.id})
  const source=s.agent(p.id,{id:parent.agent,pilot:true,mandate:'PRIVE_MANDAT'})
  s.message(parent.id,'user','PRIVE_AVIS',{time:1,meta:{personal:true}})
  s.message(parent.id,'assistant','PRIVE_MEMOIRE',{time:2,meta:{silenioRestored:true}})
  const question=Number(s.message(parent.id,'user','Demande ouverte',{time:3}))
  const answer=Number(s.message(parent.id,'assistant','Décision publiée',{time:4,meta:{refs:[{message:question}]}}))
  const child=s.fork({thread:parent.id,message:answer})
  s.message(parent.id,'user','PRIVE_APRES',{time:5})
  const inspect=()=>s.previewMigration({thread:parent.id,branch:child.id})
  assert.equal(inspect().history.excluded,2)
  assert.equal(inspect().history.after,1)
  assert.equal(inspect().history.match,true)
  assert.equal(inspect().authorized,false)
  assert.equal(inspect().destination.mandate,false)
  s.agent(p.id,{id:child.agent,mandate:'Consigne propre au clone',options:{access:'read'}})
  s.editThread(parent.id,{archived:true})
  s.close()
  s=new Store(db)
  const e=engine(s),f=s.getThread(child.id)
  assert.equal(s.getThread(parent.id).archived,true)
  const run=await e.send(f,'Que reste-t-il à faire ?')
  assert.equal(run.phase,'working')
  assert.equal(e.calls.length,1)
  const request=e.calls[0][1]
  assert.match(request.task,/Consigne propre au clone/)
  assert.match(request.task,/Demande ouverte[\s\S]*Décision publiée/)
  assert.doesNotMatch(JSON.stringify(request),/PRIVE_/)
  assert.equal(s.job(run.key).payload.target,child.agent)
  assert.equal(s.job(run.key).payload.options.access,'read')
  e.state.status='result_available'
  await e.actions.inspect(run.key)
  assert.equal(s.job(run.key).phase,'finished')
  s.close()
  s=new Store(db)
  s.editThread(parent.id,{archived:false})
  assert.equal(s.must('agents',source.id).mandate,'PRIVE_MANDAT')
  assert.equal(Boolean(s.must('agents',child.agent).pilot),false)
  assert.equal(inspect().history.match,true)
  assert.equal(inspect().authorized,false)
  assert.equal(s.thread(parent.id).messages.some(m=>m.body==='Fini'),false)
  assert.equal(s.thread(child.id).messages.filter(m=>m.body==='Fini').length,1)
  const back=engine(s)
  assert.equal((await back.send(s.getThread(parent.id),'Retour')).phase,'working')
  assert.doesNotMatch(back.calls[0][1].task,/Consigne propre au clone|Que reste-t-il|Fini/)
})

test('362 - une modification des droits après le dépôt retient le message hors ligne',async t=>{
  const {s,f}=setup(t),{actions,calls}=engine(s)
  const setAccess=access=>s.run('UPDATE threads SET options=? WHERE id=?',JSON.stringify({access}),f.id)
  setAccess('read')
  const key=randomUUID(),text='Relevé sans modification'
  const first=s.waiting.add({thread:f.id,target:f.target,text:'Question précédente'})
  s.waiting.mark(first.id,'held','En pause')
  const request={thread:f.id,target:f.target,key,text,recipient:actions.deliveryChoice(f.id)}
  assert.equal((await actions.queueOffline(request)).accepted,true)
  setAccess('edit')
  s.waiting.remove(first.id)
  await actions.release(f.id)
  const row=s.waiting.one(key)
  assert.match(row.note,/réglages/)
  assert.equal(row.text,text)
  assert.equal(calls.length,0)
  assert.ok(!s.job(key))
})

test('362 - le clic immédiat du Bureau refuse un tour actif et ne passe jamais en différé',async t=>{
  const {s,f}=setup(t),e=engine(s)
  await e.send(f,'Question longue')
  const text='Consigne immédiate'
  const {waiting:id}=await e.send(f,text)
  const expected={text,thread:f.id,target:f.target,control:null,recipient:e.actions.deliveryChoice(f.id)}
  const calls=e.calls.length
  await assert.rejects(e.actions.held({operation:'now',id,expected},{fromClient:true}),/réponse/)
  assert.equal(e.calls.length,calls)
  assert.equal(s.waiting.one(id).text,text)
  assert.ok(!s.job(id))
})

test('362 - changer ensemble mandat et réglages ne crée pas une boucle de confirmations',async t=>{
  const {s,f}=setup(t),{actions,calls}=engine(s)
  const id=randomUUID(),text='Question confirmée'
  const first=s.waiting.add({thread:f.id,target:f.target,text:'En pause'})
  s.waiting.mark(first.id,'held','En pause')
  const request={thread:f.id,target:f.target,key:id,text,recipient:actions.deliveryChoice(f.id)}
  await actions.queueOffline(request)
  s.waiting.remove(first.id)
  s.run("UPDATE agents SET mandate='Autre consigne' WHERE id=?",f.target)
  s.run('UPDATE threads SET options=? WHERE id=?',JSON.stringify({access:'read'}),f.id)
  const expected={text,thread:f.id,target:f.target,control:null,recipient:actions.deliveryChoice(f.id)}
  const push=()=>actions.held({operation:'now',id,expected:{...expected,note:s.waiting.one(id).note}},{fromClient:true})
  await assert.rejects(push(),/mandat/)
  assert.equal(calls.length,0)
  assert.equal((await push()).sent,true)
  await until(()=>calls.some(c=>c[0]==='bridget_auto_delegate'))
  assert.equal(calls.filter(c=>c[0]==='bridget_auto_delegate').length,1)
  assert.equal(s.job(id).payload.options.access,'read')
})

test('le reçu du Bureau signale chaque extrait local sans divulguer le contexte',async t=>{
  const {s,f,service}=localInterruption(t)
  s.changeTarget(f.id,f.target,{localModel:'local'},null)
  const previous=randomUUID()
  s.begin({thread:f.id,kind:'local',key:previous,text:'PRIVE_DEBUT'+'🌍'.repeat(5000),version:s.getThread(f.id).version,payload:{target:f.target}})
  s.claim(previous)
  s.progress(previous,'finished',{body:'Réponse locale'})
  let supplied
  const local={active:new Map(),assert:async()=>{},async chat(key,input){
    supplied=input.messages
    return 'Fin'
  }}
  const actions=Object.assign(service.actions,{workspace:{content:async()=>[]},local})
  const key=randomUUID()
  await actions.submit({key,thread:f.id,target:f.target,version:s.getThread(f.id).version,text:'La suite'})
  await until(()=>s.job(key)?.phase==='finished')
  assert.match(supplied[0].content,/début du message non recopié/u)
  const receipt=service.commands.receipt({key})
  assert.equal(receipt.payload.coverage.messages,2)
  assert.equal(receipt.payload.coverage.shortened,1)
  assert.equal(receipt.payload.coverage.older,false)
  assert.doesNotMatch(JSON.stringify(receipt),/PRIVE_DEBUT|🌍|Réponse locale/u)
})

test('deux bifurcations gardent le texte et la date sans transporter la remise du parent',t=>{
  const {s,f,say}=setup(t)
  const receipt=randomUUID()
  say('user','Continue',10,{during:'next',receipt})
  say('assistant','Terminé',20)
  let current=s.thread(f.id)
  for(let i=0;i<2;i++){
    current=s.thread(s.fork({thread:current.id,message:current.messages.at(-1).id}).id)
    const [m]=current.messages
    assert.equal(m.body,'Continue')
    assert.equal(m.time,10)
    assert.equal(m.meta.copied,1)
    assert.equal(m.meta.during,undefined)
    assert.equal(m.meta.receipt,undefined)
    assert.equal(s.waiting.list(current.id).length,0)
  }
  assert.equal(s.thread(f.id).messages[0].meta.receipt,receipt)
})

for(const [switchModel,status] of [[true,'running'],[false,'running'],[false,'starting']]){
  const mode=status==='starting'?'avant démarrage':switchModel?'au nouveau modèle':'au même modèle'
  test('Maintenant attend la fin de la mission ciblée et envoie une fois '+mode,async t=>{
    const {s,f}=setup(t),e=engine(s,{status})
    const first=await e.send(f,'Travail initial')
    if(status==='starting'){
      assert.equal(s.job(first.key).phase,'accepted')
      const control=e.actions.control(s.thread(f.id))
      assert.equal(control.mission,true)
      assert.equal(control.supplement,null)
    }
    const next=switchModel?changeModel(s,f,e):null
    const text='Reprends la correction'
    const {waiting:id}=await e.send(f,text)
    const expected={thread:f.id,target:f.target,text,control:first.key,stopMission:true,recipient:e.actions.deliveryChoice(f.id)}
    const invoke=()=>e.actions.held({operation:'interrupt',id,expected},{fromClient:true})
    const call=e.actions.bridge.call
    const cancels=[]
    e.actions.bridge.call=async(p,name,args)=>{
      if(name!=='bridget_task_cancel')return call(p,name,args)
      cancels.push(args.task_id)
      return {task_id:args.task_id,status:'cancelling'}
    }
    assert.equal((await invoke()).requested,true)
    await assert.rejects(invoke())
    assert.deepEqual(cancels,[s.job(first.key).task])
    assert.equal(s.job(id),undefined)
    assert.equal(s.waiting.one(id).text,text)
    e.state.status='cancelled'
    await e.actions.inspect(first.key)
    e.state.status='running'
    await Promise.all([e.actions.release(f.id),e.actions.release(f.id)])
    await until(()=>!!s.job(id))
    if(next)assert.equal(s.job(id).payload.args.model,next.model)
    assert.equal(e.calls.filter(([,a])=>a.request_id===id).length,1)
    assert.equal(s.waiting.list(f.id).length,0)
  })
}

test('Maintenant ne coupe aucune mission si le choix change pendant la vérification',async t=>{
  const {s,f}=setup(t),e=engine(s)
  const first=await e.send(f,'Travail initial')
  changeModel(s,f,e)
  const text='Reprends'
  const {waiting:id}=await e.send(f,text)
  const expected={thread:f.id,target:f.target,text,control:first.key,stopMission:true,recipient:e.actions.deliveryChoice(f.id)}
  const call=e.actions.bridge.call
  e.actions.bridge.call=async(p,name,args)=>{
    if(name==='bridget_task_status')s.changeTarget(f.id,f.target,{},null)
    return call(p,name,args)
  }
  await assert.rejects(e.actions.held({id,operation:'interrupt',expected},{fromClient:true}),/changé/)
  assert.equal(e.calls.some(([name])=>name==='bridget_task_cancel'),false)
  assert.equal(s.waiting.one(id).text,text)
})

for(const incident of ['autre reçu','texte modifié','message retiré']){
  test('Maintenant ne substitue jamais un autre message après arrêt, '+incident,async t=>{
    const {s,f}=setup(t),e=engine(s)
    const first=await e.send(f,'Travail initial')
    changeModel(s,f,e)
    const older=await e.send(f,'À faire ensuite')
    const text='Question urgente'
    const {waiting:id}=await e.send(f,text)
    const expected={thread:f.id,target:f.target,text,control:first.key,stopMission:true,recipient:e.actions.deliveryChoice(f.id)}
    const call=e.actions.bridge.call
    e.actions.bridge.call=async(p,name,args)=>name==='bridget_task_cancel'?
      {task_id:incident==='autre reçu'?randomUUID():args.task_id,status:'cancelling'}:call(p,name,args)
    const attempt=e.actions.held({operation:'interrupt',id,expected},{fromClient:true})
    if(incident==='autre reçu')await assert.rejects(attempt,/incertaine/)
    else await attempt
    // Finir la lecture déclenchée par l'ordre, encore en cours d'arrêt.
    await e.actions.inspect(first.key)
    assert.equal(s.job(first.key).phase,'working')
    assert.equal(s.waiting.list(f.id)[0].id,id)
    if(incident==='texte modifié')s.waiting.edit(id,'Nouvelle consigne')
    if(incident==='message retiré')s.waiting.remove(id)
    e.state.status='cancelled'
    await e.actions.inspect(first.key)
    await e.actions.release(f.id)
    assert.equal(s.job(first.key).phase,'cancelled')
    assert.ok(s.waiting.one(older.waiting))
    assert.ok(s.waiting.list(f.id)[0].note)
    assert.equal(e.calls.filter(([name])=>name==='bridget_auto_delegate').length,1)
  })
}

for(const capture of [false,true])test('Envoi immédiat depuis la saisie avec changement de modèle, un seul arrêt et une seule remise '+(capture?'avec capture':'sans capture'),async t=>{
  const {s,f}=setup(t),e=engine(s)
  const first=await e.send(f,'Travail initial')
  const later=await e.send(f,'En file')
  const next=changeModel(s,f,e)
  let copies=0
  if(capture){
    const files=[{id:randomUUID(),name:'Capture.png',mime:'image/png',size:30}]
    s.draft(f.id,s.getThread(f.id).version,{text:'Maintenant',files})
    e.actions.bridge.catalogue=async()=>[{...next,machine:localHost}]
    e.actions.workspace.content=async(_project,entries)=>{
      assert.deepEqual(entries,files)
      return [{source:entries[0]}]
    }
    e.actions.workspace.deliverParts=async(parts,host)=>{
      assert.equal(host,localHost)
      copies++
      parts[0].reference={nom:files[0].name,chemin:'/copie/test.png',octets:30}
    }
  }
  const key=randomUUID(),cancels=[]
  const call=e.actions.bridge.call
  e.actions.bridge.call=async(p,name,args)=>{
    if(name!=='bridget_task_cancel')return call(p,name,args)
    cancels.push(args.task_id)
    return {task_id:args.task_id,status:'cancelling'}
  }
  const q={key,thread:f.id,target:f.target,version:s.getThread(f.id).version,text:'Maintenant',
    immediate:{control:first.key,stopMission:true,recipient:e.actions.deliveryChoice(f.id)}}
  await assert.rejects(e.actions.send({...q,immediate:{...q.immediate,control:randomUUID()}}),/changé/)
  assert.equal(s.waiting.list(f.id).length,1)
  const result=await e.actions.send(q)
  assert.equal(result.requested,true,result.problem)
  assert.equal(copies,0)
  assert.deepEqual(cancels,[s.job(first.key).task])
  assert.deepEqual(s.waiting.list(f.id).map(r=>r.id),[key,later.waiting])
  assert.equal(s.job(key),undefined)
  e.state.status='cancelled'
  await e.actions.inspect(first.key)
  e.state.status='running'
  await e.actions.release(f.id)
  await until(()=>!!s.job(key))
  assert.equal(copies,capture?1:0)
  if(capture)assert.match(s.job(key).payload.args.task,/Capture.png/)
  assert.equal(s.job(key).payload.args.model,next.model)
  assert.equal(e.calls.filter(([,a])=>a.request_id===key).length,1)
  assert.deepEqual(s.waiting.list(f.id).map(r=>r.id),[later.waiting])
})

for(const via of ['saisie','file']){
  test('Un arrêt refusé conserve le texte sans le renvoyer en fin de travail, '+via,async t=>{
    const {s,f}=setup(t),e=engine(s)
    const first=await e.send(f,'Travail initial')
    const call=e.actions.bridge.call
    e.actions.bridge.call=async(p,name,args)=>{
      if(name==='bridget_task_cancel')throw Object.assign(Error('Liaison fermée'),{notWritten:true})
      return call(p,name,args)
    }
    const text='Question urgente',immediate={control:first.key,stopMission:true,recipient:e.actions.deliveryChoice(f.id)}
    const key=via==='saisie'?randomUUID():(await e.send(f,text)).waiting
    if(via==='saisie'){
      const result=await e.actions.send({key,thread:f.id,target:f.target,version:s.getThread(f.id).version,text,immediate})
      assert.match(result.problem,/Liaison fermée/)
    }else{
      const expected={...immediate,thread:f.id,target:f.target,text}
      await assert.rejects(e.actions.held({operation:'interrupt',id:key,expected},{fromClient:true}),/Liaison fermée/)
    }
    assert.ok(s.waiting.one(key).note)
    e.state.status='result_available'
    await e.actions.inspect(first.key)
    await e.actions.release(f.id)
    assert.equal(s.job(key),undefined)
    assert.equal(s.waiting.one(key).text,text)
  })
}

for(const mode of ['limit','warn','off','fin pendant la lecture']){
  test('Envoi immédiat avec une deuxième page et une règle de file, '+mode,async t=>{
    const {s,f}=setup(t),e=engine(s)
    const first=await e.send(f,'Travail initial')
    for(let i=0;i<21;i++)s.waiting.add({thread:f.id,target:f.target,text:'En file '+i})
    const text='Consigne immédiate',key=randomUUID()
    s.draft(f.id,s.getThread(f.id).version,{text,files:[]})
    const version=s.getThread(f.id).version
    e.actions.bridge.limitInfo=async(_p,q)=>{
      if(mode==='fin pendant la lecture')s.progress(first.key,'finished')
      return {...q,effective:{choice:{mode:mode==='fin pendant la lecture'?'off':mode,value:21}}}
    }
    const call=e.actions.bridge.call,stops=[]
    e.actions.bridge.call=async(p,name,args)=>{
      if(name!=='bridget_task_cancel')return call(p,name,args)
      stops.push(args.task_id)
      return {task_id:args.task_id,status:'cancelling'}
    }
    const request={key,thread:f.id,target:f.target,version,text,immediate:{
      control:first.key,stopMission:true,recipient:e.actions.deliveryChoice(f.id)}}
    const attempt=e.actions.send(request)
    if(mode==='limit'||mode==='fin pendant la lecture'){
      await assert.rejects(attempt,mode==='limit'?/Limite de 21/:/changé/)
      assert.deepEqual(stops,[])
      assert.equal(s.getThread(f.id).draft.text,text)
      assert.equal(s.waiting.page(f.id,20).waitingPage.total,21)
      return
    }
    assert.equal((await attempt).requested,true)
    assert.deepEqual(stops,[s.job(first.key).task])
    const page=s.waiting.page(f.id,20)
    assert.equal(page.waitingPage.first,key)
    assert.equal(page.waitingPage.total,22)
    assert.equal(page.waiting.length,2)
  })
}

test('363 - un message trop long sur le nouveau modèle ne coupe pas la mission active',async t=>{
  const {s,f}=setup(t),e=engine(s)
  const first=await e.send(f,'Travail initial')
  changeModel(s,f,e)
  const key=randomUUID(),text='🌍'.repeat(16384)+'a'
  s.draft(f.id,s.getThread(f.id).version,{text,files:[]})
  const q={key,thread:f.id,target:f.target,version:s.getThread(f.id).version,text,
    immediate:{control:first.key,stopMission:true,recipient:e.actions.deliveryChoice(f.id)}}
  const result=await e.actions.send(q)
  assert.match(result.problem,/64 Kio|contexte du fil/)
  assert.equal(s.waiting.one(key).text,text)
  assert.ok(s.waiting.one(key).note)
  assert.equal(e.calls.some(([n])=>n==='bridget_task_cancel'),false)
  assert.equal(s.job(first.key).phase,'working')
  assert.equal(s.job(key),undefined)
})

function finishedDelegation(s,p){
  const a=s.agent(p.id,{kind:'auto',name:'Pilote',pilot:true,mandate:'Mandat confidentiel',options:{access:'edit'}})
  const f=s.newThread(a.id)
  s.message(f.id,'user','Contexte du pilote')
  const key=randomUUID(),task=randomUUID(),child=randomUUID()
  const question='Relever les fenêtres'
  s.begin({key,thread:f.id,kind:'delegate',consume:false,payload:{target:a.id,question,options:{access:'edit'},args:{task:'Contexte réservé'}},text:question})
  s.claim(key)
  s.progress(key,'working',{task,child,details:{round:1}})
  s.progress(key,'finished',{body:'Trois fenêtres.'})
  return missionProof(s,s.job(key))
}

test('363 - la discussion de mission survit à la fin du parent sans reprendre ses droits ni son travail',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'discussion-')),file=join(dir,'essai.db')
  let s=new Store(file)
  t.after(()=>{s.close();rmSync(dir,{recursive:true,force:true})})
  const p=s.editProject(s.project(dir).id,{settings:{bridget:true}})
  const q=finishedDelegation(s,p),receipt=s.job(q.job)
  const f=missionDialogue(s,q)
  assert.equal(missionDialogue(s,q).id,f.id)
  const a=s.must('agents',f.agent)
  assert.notEqual(a.id,q.parent)
  assert.notEqual(a.id,q.child)
  assert.equal(a.kind,'auto')
  assert.equal(a.lifetime,'persistent')
  assert.equal(a.mandate,'')
  assert.ok(!a.pilot)
  assert.deepEqual(a.options,{access:'read'})
  assert.equal(s.one('SELECT intent FROM profile_address_changes WHERE profile=?',a.id).intent,'restore')
  assert.equal(s.one('SELECT count(*) n FROM jobs').n,1)
  assert.deepEqual(s.all('SELECT body FROM messages WHERE thread=? ORDER BY id',f.id).map(x=>x.body),['Relever les fenêtres','Trois fenêtres.'])
  s.close()
  s=new Store(file)
  assert.equal(missionDialogue(s,q).id,f.id)
  s.editThread(q.thread,{archived:true})
  const e=engine(s)
  await e.send(s.getThread(f.id),'Et les portes ?')
  assert.equal(e.calls.length,1)
  const args=e.calls[0][1]
  assert.equal(args.resume_task_id,undefined)
  assert.match(args.task,/Relever les fenêtres[\s\S]*Trois fenêtres.[\s\S]*Et les portes/)
  assert.doesNotMatch(JSON.stringify(args),/Contexte réservé|Contexte du pilote|Mandat confidentiel/)
  assert.deepEqual(s.job(q.job),receipt)
})

test('363 - un reçu différent, privé ou incomplet ne permet pas de rouvrir la mission',async t=>{
  const {s,f}=setup(t),q=finishedDelegation(s,s.must('projects',f.project))
  const count=()=>s.one('SELECT count(*) n FROM agents').n
  const n=count()
  assert.ok(q?.digest)
  for(const field of Object.keys(q)){
    assert.throws(()=>missionDialogue(s,{...q,[field]:randomUUID()}),/mission|responsable|fil/i)
  }
  for(const meta of [{personal:true},{silenio:{masked:true}},{protectedReply:true},{silenioRestored:true},{partial:true}]){
    s.run('UPDATE messages SET meta=? WHERE id=?',JSON.stringify({target:q.parent,...meta}),q.result)
    assert.throws(()=>missionDialogue(s,q),/mission/i)
  }
  assert.equal(count(),n)
})

test('363 - une discussion a sa propre adresse et refuse la session, un autre reçu ou une seconde copie',async t=>{
  const {s,f}=setup(t),p=s.must('projects',f.project)
  const q=finishedDelegation(s,p),dialogue=missionDialogue(s,q)
  s.setPref('owner:'+p.identity,randomUUID())
  const bridge=new Bridge({store:s}),registered=new Map()
  bridge.call=async(_p,name,{profile,generation,operation},guard)=>{
    guard()
    assert.equal(name,'desktop_address')
    if(operation.action==='publish_contact')return registered.get(profile)
    assert.equal(operation.action,'reserve')
    const record={address:randomUUID(),generation,profile,revision:1,archived:false}
    registered.set(profile,record)
    return record
  }
  await bridge.syncAddresses(p)
  const record=registered.get(dialogue.agent)
  assert.ok(record)
  assert.notEqual(record.address,registered.get(q.parent).address)
  assert.notEqual(record.address,q.child)
  const packet={...record,sender:randomUUID(),delivery:randomUUID(),reference:'avis',body:'Publication disponible'}
  assert.throws(()=>bridge.receivePersonal(p,{...packet,address:q.child}),/destinataire/)
  assert.deepEqual(bridge.receivePersonal(p,packet),{thread:dialogue.id,inserted:true})
  assert.deepEqual(bridge.receivePersonal(p,packet),{thread:dialogue.id,inserted:false})
  assert.equal(s.one("SELECT count(*) n FROM messages WHERE thread=? AND body='Publication disponible'",q.thread).n,0)
  s.editThread(dialogue.id,{archived:true})
  assert.throws(()=>missionDialogue(s,q),/archivé/)
  s.editThread(dialogue.id,{archived:false})
  assert.equal(missionDialogue(s,q).id,dialogue.id)
  s.run("UPDATE messages SET body='Autre résultat' WHERE id=?",q.result)
  assert.throws(()=>missionDialogue(s,q),/reçu a changé/)
  assert.throws(()=>missionDialogue(s,missionProof(s,s.job(q.job))),/fil de cette mission/)
  assert.equal(s.one('SELECT count(*) n FROM mission_dialogues').n,1)
})

test('Palier 1 - envoi immédiat part normalement si la mission précédente finit proprement pendant les contrôles',async t=>{
  const {s,f}=setup(t),e=engine(s)
  const first=await e.send(f,'Mission initiale')
  const text='Message immédiat après fin propre',key=randomUUID()
  s.draft(f.id,s.getThread(f.id).version,{text,files:[]})
  const version=s.getThread(f.id).version
  const origCatalogue=e.actions.bridge.catalogue.bind(e.actions.bridge)
  let finishedDuringCheck=false
  e.actions.bridge.catalogue=async(p,force)=>{
    if(!finishedDuringCheck){
      finishedDuringCheck=true
      s.progress(first.key,'finished')
    }
    return origCatalogue(p,force)
  }
  const result=await e.actions.send({key,thread:f.id,target:f.target,version,text,immediate:{
    control:first.key,stopMission:true,recipient:e.actions.deliveryChoice(f.id)}})
  assert.equal(result.problem,undefined)
  assert.equal(s.waiting.list(f.id).length,0)
  assert.ok(s.job(key),'le message immédiat doit avoir été émis sans rester bloqué')
})

test('Palier 1 - envoi immédiat reste bloqué si la mission précédente échoue pendant les contrôles',async t=>{
  const {s,f}=setup(t),e=engine(s)
  const first=await e.send(f,'Mission en échec')
  const text='Message immédiat après échec',key=randomUUID()
  s.draft(f.id,s.getThread(f.id).version,{text,files:[]})
  const version=s.getThread(f.id).version
  const origCatalogue=e.actions.bridge.catalogue.bind(e.actions.bridge)
  let failedDuringCheck=false
  e.actions.bridge.catalogue=async(p,force)=>{
    if(!failedDuringCheck){
      failedDuringCheck=true
      s.progress(first.key,'failed')
    }
    return origCatalogue(p,force)
  }
  const result=await e.actions.send({key,thread:f.id,target:f.target,version,text,immediate:{
    control:first.key,stopMission:true,recipient:e.actions.deliveryChoice(f.id)}})
  assert.match(result.problem||'',/changé/)
  assert.equal(s.waiting.list(f.id).length,1)
  assert.equal(s.job(key),undefined)
})

test('Palier 1 suite - inlineDraft envoie le texte saisi sans save() préalable si version inchangée, mais bloque si version décalée',async t=>{
  const {s,f}=setup(t),e=engine(s)
  s.draft(f.id,s.getThread(f.id).version,{text:'brouillon partiel',files:[]})
  const staleVersion=s.getThread(f.id).version
  // Simule une modification depuis un autre appareil -> doit refuser même avec inlineDraft
  s.draft(f.id,staleVersion,{text:'modif autre appareil',files:[]})
  await assert.rejects(
    e.actions.send({key:randomUUID(),thread:f.id,target:f.target,version:staleVersion,text:'texte local',inlineDraft:true}),
    /changé/
  )
  // Sur la bonne version, inlineDraft accepte le nouveau texte sans save() préalable
  const currentVersion=s.getThread(f.id).version
  const key=randomUUID()
  await e.actions.send({key,thread:f.id,target:f.target,version:currentVersion,text:'texte final direct',inlineDraft:true})
  assert.ok(s.job(key))
  assert.equal(s.getThread(f.id).draft.text,'')
})

async function mailbox(t){
  const {s,f,a}=setup(t),p=s.must('projects',f.project)
  const {actions,calls,events,send}=engine(s)
  const receipt={profile:a.id,generation:0,address:randomUUID(),revision:1,archived:false}
  s.setPref('owner:'+p.identity,randomUUID())
  const bridge=new Bridge({store:s,emit:msg=>events.push(msg)})
  const names=[]
  bridge.call=async(_p,name,{operation})=>{
    if(operation.action==='publish_contact')names.push(operation.display_name)
    return receipt
  }
  await bridge.syncAddresses(p)
  Object.assign(actions.bridge,{store:s,assert:q=>bridge.assert(q)})
  bridge.preparePersonalRequest=(...args)=>actions.preparePersonalRequest(...args)
  const packet={delivery:randomUUID(),sender:randomUUID(),reference:'courrier',body:'Où est le plan ?'}
  return {s,f,p,a,actions,bridge,receipt,packet,names,calls,events,send}
}

test('fiche personnelle au premier tour et après renommage, sans ajouter de texte à la conversation',async t=>{
  const {s,f,a,p,bridge,receipt,calls,send}=await mailbox(t)
  const question='Quel est ton nom et ton identifiant Bridget ?'
  const first=await send(f,question)
  const card=name=>JSON.stringify({nom:name,adresse:receipt.address})
  assert.equal(calls[0][1].desktop_work.address,receipt.address)
  assert.ok(calls[0][1].task.includes(card(a.name)))
  assert.match(calls[0][1].task,/ferme les clients avant les serveurs/)
  assert.ok(calls[0][1].task.endsWith(question))
  assert.equal(s.thread(f.id).messages.at(-1).body,question)
  s.progress(first.key??calls[0][1].request_id,'finished',{body:'Réponse'})
  const name='Atelier "Nord"'
  s.agent(p.id,{id:a.id,name})
  await bridge.syncAddresses(p)
  await send(f,question)
  const next=calls.at(-1)[1].task
  assert.ok(next.includes(card(name)))
  assert.ok(!next.includes(card(a.name)))
  assert.equal(s.thread(f.id).messages.at(-1).body,question)
})

test('la fiche personnelle laisse la place à une demande de 64 Kio',async t=>{
  const {f,calls,send}=await mailbox(t)
  const exact='🌍'.repeat(16384)
  await send(f,exact)
  assert.equal(calls[0][1].task,exact)
})

test('la recherche conserve l’adresse du profil renommé et le courrier silencieux rejoint le tour suivant',async t=>{
  const {s,f,p,a,bridge,receipt,packet,names,calls,send}=await mailbox(t)
  s.agent(p.id,{id:a.id,name:'Pilote Nord'})
  await bridge.syncAddresses(p)
  assert.deepEqual(names,['Pilote','Pilote Nord'])
  assert.equal(s.pref('personalAddress:'+a.id).receipt.address,receipt.address)
  bridge.receivePersonal(p,{...packet,...receipt})
  assert.equal(calls.length,0)
  assert.equal(s.waiting.has(f.id),false)
  const result=await send(f,'As-tu reçu le courrier ?')
  assert.match(calls[0][1].task,/Où est le plan/)
  assert.match(calls[0][1].task,/As-tu reçu/)
  const job=s.job(result.key??calls[0][1].request_id)
  s.progress(job.key,'finished',{body:'Oui'})
  await send(f,'Merci')
  assert.doesNotMatch(calls.at(-1)[1].task,/Où est le plan/)
})

test('courrier du projet : reçu, reprise exacte et texte ressemblant restent distincts',async t=>{
  const {s,f,p,a,actions,bridge,receipt,packet}=await mailbox(t)
  const source=s.agent(p.id,{name:'Lise',kind:'contact',address:packet.sender})
  const text='Demande d’un agent du projet\n'+packet.body
  const copy=()=>s.message(f.id,'user',text,{meta:{target:a.id,during:'now',receipt:randomUUID()}})
  copy()
  assert.equal(s.thread(f.id).messages.at(-1).agentMail,undefined)
  const mail={...packet,...receipt,return_address:randomUUID()}
  bridge.call=async(_project,_name,{operation})=>operation.action==='collect'?{...receipt,packet:mail}:{...receipt,confirmed:packet.delivery}
  await bridge.collectPersonal(p,a.id)
  assert.deepEqual(s.thread(f.id).waiting[0].agentMail,{name:'Lise',copy:false})
  await actions.release(f.id)
  assert.deepEqual(s.thread(f.id).messages.at(-1).agentMail,{name:'Lise',copy:false})
  copy()
  const saved=s.thread(f.id).messages.at(-1)
  assert.deepEqual(saved.agentMail,{name:'Lise',copy:true})
  assert.equal(saved.meta.personal,undefined)
  assert.equal(saved.body,text)
  s.message(f.id,'user',text+'!',{meta:{target:a.id,during:'now'}})
  assert.equal(s.thread(f.id).messages.at(-1).agentMail,undefined)
  s.agent(p.id,{id:source.id,name:'Rose'})
  assert.equal(s.thread(f.id).messages.at(-2).agentMail.name,'Rose')
  bridge.receivePersonal(p,{...packet,...receipt,delivery:randomUUID(),sender:randomUUID()})
  assert.deepEqual(s.thread(f.id).messages.at(-1).agentMail,{name:'',copy:false,pending:true})
})

test('demande au repos, un seul départ vers le profil vérifié après perte du reçu, brouillon intact',async t=>{
  const {s,f,p,a,actions,bridge,receipt,packet,calls,events}=await mailbox(t)
  s.draft(f.id,f.version,{text:'Mon brouillon',files:[]})
  packet.return_address=randomUUID()
  let lost=true
  bridge.call=async(_p,name,{operation},guard)=>{
    guard()
    if(operation.action==='collect')return {...receipt,packet}
    if(lost){lost=false;throw Error('Confirmation perdue')}
    return {...receipt,confirmed:packet.delivery}
  }
  await assert.rejects(bridge.collectPersonal(p,a.id),/Confirmation perdue/)
  await bridge.collectPersonal(p,a.id)
  assert.equal(events.filter(x=>x.personalRequest).length,1)
  assert.equal(s.waiting.list(f.id).length,1)
  await actions.release(f.id)
  await actions.release(f.id)
  assert.equal(calls.length,1,JSON.stringify(events))
  assert.equal(calls[0][1].request_id,packet.delivery)
  assert.ok(calls[0][1].task.includes('intent=queue, reply=false et to='+packet.return_address))
  assert.equal(s.getThread(f.id).draft.text,'Mon brouillon')
  assert.equal(s.job(packet.delivery).payload.personalRequest,true)
  assert.equal(s.waiting.list(f.id).length,0)
  assert.throws(()=>bridge.receivePersonal(p,{...packet,...receipt,return_address:randomUUID()}))
})

test('un changement de titulaire ne donne aucun droit de départ au courrier en attente',async t=>{
  const {s,p,f,a,actions,bridge,receipt,packet,calls}=await mailbox(t)
  packet.return_address=randomUUID()
  bridge.call=async(_p,name,{operation})=>operation.action==='collect'?{...receipt,packet}:{...receipt,confirmed:packet.delivery}
  await bridge.collectPersonal(p,a.id)
  s.run("INSERT INTO custody VALUES(?,2,'retired','autre','passation')",a.id)
  await actions.release(f.id)
  assert.equal(calls.length,0)
  assert.equal(s.waiting.list(f.id).length,1)
})

test('la saisie complète le travail courant une seule fois sans arrêter ni changer de mission',async t=>{
  const {s,f}=setup(t),e=engine(s)
  const job=await e.send(f,'Commence')
  const supplement=e.actions.control(s.thread(f.id)).supplement
  assert.ok(supplement)
  for(const later of [false,true]){
    const text=later?'Ajoute une conclusion':'Vérifie aussi le plan'
    const key=randomUUID()
    e.state.reply=a=>({status:'accepted',id:a.id,delivery_mode:later?'queued_next_turn':'steer'})
    const result=await e.actions.send({key,thread:f.id,target:f.target,version:s.getThread(f.id).version,text,supplement})
    assert.equal(result.sent,true)
    assert.equal(result.later,later)
    assert.equal(s.waiting.has(f.id),false)
    const message=s.thread(f.id).messages.at(-1)
    assert.equal(message.meta.during,later?'next':'now')
    assert.equal(message.meta.receipt,key)
    assert.equal(message.job,job.key)
    assert.equal(message.body,text)
    assert.equal(e.calls.at(-1)[1].to,e.state.child)
    assert.equal(e.calls.at(-1)[1].intent,'steer')
  }
  assert.deepEqual(e.calls.slice(1).map(c=>c[0]),['bridget_send','bridget_send'])
  assert.equal(s.job(job.key).phase,'working')
})

test('la saisie conserve les pièces et la file existante dans l’ordre sans interrompre',async t=>{
  const {s,f}=setup(t),e=engine(s)
  await e.send(f,'Travail en cours')
  const send=(text,supplement)=>e.actions.send({key:randomUUID(),thread:f.id,target:f.target,version:s.getThread(f.id).version,text,supplement})
  const {supplement}=e.actions.control(s.thread(f.id))
  const files=[{id:randomUUID(),name:'Relevé.pdf'}]
  s.draft(f.id,s.getThread(f.id).version,{text:'Voir le relevé',files})
  await send('Voir le relevé',supplement)
  await send('Puis la façade',supplement)
  assert.deepEqual(s.waiting.list(f.id).map(r=>r.text),['Voir le relevé','Puis la façade'])
  assert.deepEqual(s.waiting.first(f.id).files,files)
  assert.equal(e.calls.length,1)
})

test('une précision ne change pas de destinataire et une remise incertaine ne repart pas',async t=>{
  const {s,f}=setup(t),e=engine(s)
  const job=await e.send(f,'Travail en cours')
  const send=supplement=>e.actions.send({key:randomUUID(),thread:f.id,target:f.target,version:s.getThread(f.id).version,text:'Ajoute le plan',supplement})
  const current=()=>e.actions.control(s.thread(f.id)).supplement
  const old=current()
  s.run('UPDATE jobs SET child=? WHERE key=?',randomUUID(),job.key)
  await assert.rejects(send(old),/changé/)
  assert.equal(e.calls.length,1)
  assert.equal(s.waiting.has(f.id),false)
  e.state.reply=()=>{throw Error('coupure')}
  const result=await send(current())
  assert.ok(result.problem)
  assert.equal(s.waiting.first(f.id).state,'unknown')
  assert.equal(s.getThread(f.id).draft.text,'')
  await e.actions.release(f.id)
  assert.equal(e.calls.length,2)
})

test('avis pendant le travail : une remise, aucune interruption, preuve vérifiée avant la double coche',async t=>{
  const {s,f,p,actions,bridge,receipt,packet,send}=await mailbox(t)
  const {key}=await send(f,'Continue')
  const j=s.job(key)
  const deliver=()=>bridge.receivePersonal(p,{...packet,...receipt})
  deliver()
  const call=actions.bridge.call
  let sent,proof
  actions.bridge.call=async(project,name,args,check)=>{
    check?.()
    if(name==='bridget_send'){
      assert.ok(!sent)
      sent=args
      return {id:args.id,status:'accepted'}
    }
    if(name==='bridget_ledger'){
      assert.equal(args.id,sent.id)
      return {status:'ok',sender:s.pref('owner:'+p.identity),id:sent.id,target:sent.to,
        digest:args.digest,body_bytes:Buffer.byteLength(sent.body),delivery_status:'recu',...proof}
    }
    return call(project,name,args)
  }
  await actions.inspect(key)
  assert.equal(sent?.to,j.child)
  assert.equal(sent.intent,'steer')
  assert.equal(sent.reply,false)
  assert.match(sent.body,/sans autorité humaine/)
  assert.match(sent.body,/Où est le plan/)
  assert.equal(s.job(key).phase,'working')
  assert.equal(deliver().inserted,false)
  const shown=()=>s.thread(f.id).messages.at(-1).agentMail.confirmed
  assert.ok(!shown())
  proof={target:randomUUID()}
  await actions.checkNoticeReceipts([p],Date.now()+60000)
  assert.ok(!shown())
  proof={}
  await actions.checkNoticeReceipts([p],Date.now()+120000)
  assert.equal(shown(),true)
  await actions.inspect(key)
  assert.equal(s.waiting.has(f.id),false)
  assert.equal(s.thread(f.id).messages.filter(m=>m.agentMail).length,1)
})

for(const incident of ['refus','coupure','changement de session']){
  test('avis en cours : '+incident+' avant la preuve de remise',async t=>{
    const {s,f,p,actions,bridge,receipt,packet,send,calls}=await mailbox(t)
    const {key}=await send(f,'Continue')
    bridge.receivePersonal(p,{...packet,...receipt})
    const call=actions.bridge.call
    let writes=0
    actions.bridge.call=async(project,name,args,check)=>{
      if(name!=='bridget_send')return call(project,name,args,check)
      if(incident==='changement de session')s.run('UPDATE jobs SET child=? WHERE key=?',randomUUID(),key)
      check()
      writes++
      if(incident==='coupure')throw Error('Liaison interrompue')
      return {id:args.id,status:'refused'}
    }
    await actions.inspect(key)
    if(incident!=='changement de session')await actions.inspect(key)
    assert.equal(writes,incident==='changement de session'?0:1)
    s.progress(key,'finished',{body:'Travail fait'})
    const confirmed=()=>s.thread(f.id).messages.find(m=>m.agentMail).agentMail.confirmed
    assert.ok(!confirmed())
    const next=await send(f,'Suite')
    assert.equal(calls.at(-1)[1].task.includes('Où est le plan'),incident!=='coupure')
    assert.ok(!confirmed())
    s.progress(next.key,'finished',{body:'Fin'})
    assert.equal(!!confirmed(),incident!=='coupure')
  })
}

for(const priority of [false,true])test('ACP garde la précision dans le Bureau jusqu’à '+(priority?'l’arrêt confirmé':'la fin du tour'),async t=>{
  const {s,f}=setup(t),e=engine(s)
  const call=e.actions.bridge.call
  let stops=0
  e.actions.bridge.call=async(p,name,args)=>{
    if(name==='bridget_task_cancel'){
      stops++
      return {task_id:args.task_id,status:'cancelling'}
    }
    const result=await call(p,name,args)
    return {...result,factual_summary:{protocol:'acp',agent_type:'profil-personnalise'}}
  }
  const first=await e.send(f,'Travail initial')
  const control=e.actions.control(s.thread(f.id))
  const key=randomUUID(),text='Vérifie le plan'
  // Un onglet ouvert avant la mise à jour peut encore demander un guidage.
  const j=s.job(first.key),supplement=JSON.stringify([first.key,j.task,j.details.round,j.child])
  const result=await e.actions.send({key,thread:f.id,target:f.target,version:s.getThread(f.id).version,text,supplement})
  assert.equal(result.waiting,key)
  assert.equal(control.queueOnly,true)
  assert.equal(s.waiting.one(key).state,'held')
  assert.equal(e.calls.some(([op])=>op==='bridget_send'),false)
  assert.equal(stops,0)
  if(priority){
    const expected={thread:f.id,target:f.target,text,control:first.key,stopMission:true,recipient:e.actions.deliveryChoice(f.id)}
    const interrupt=()=>e.actions.held({operation:'interrupt',id:key,expected},{fromClient:true})
    assert.equal((await interrupt()).requested,true)
    await assert.rejects(interrupt())
    assert.equal(stops,1)
  }
  assert.equal(s.job(key),undefined)
  e.state.status=priority?'cancelled':'result_available'
  await e.actions.inspect(first.key)
  e.state.status='running'
  await Promise.all([e.actions.release(f.id),e.actions.release(f.id)])
  await until(()=>!!s.job(key))
  assert.equal(e.calls.filter(([,a])=>a.request_id===key).length,1)
  assert.equal(s.waiting.has(f.id),false)
})

test('un arrêt rejoint une lecture saturée et revérifie la même mission avant un seul ordre',async t=>{
  const {s,f}=setup(t),e=engine(s)
  const {key}=await e.send(f,'Travail initial')
  const call=e.actions.bridge.call,blocked=Promise.withResolvers(),started=Promise.withResolvers()
  const stops=[],checks=[]
  e.actions.bridge.call=async(p,name,args,check,urgent)=>{
    if(name==='bridget_task_status'){
      checks.push(urgent)
      if(checks.length===1){
        started.resolve()
        await blocked.promise
        throw Object.assign(Error('Lecture différée'),{code:'desktop_read_busy'})
      }
    }
    if(name==='bridget_task_cancel'){
      stops.push(args.task_id)
      return {task_id:args.task_id,status:'cancelling'}
    }
    return call(p,name,args,check)
  }
  const polling=e.actions.inspect(key)
  await started.promise
  const stop=e.actions.intervene(key,'cancel')
  blocked.resolve()
  await assert.rejects(polling,/différée/)
  await stop
  assert.deepEqual(checks.slice(0,2),[false,true])
  assert.deepEqual(stops,[s.job(key).task])
})

test('Entrée avec un autre effort conserve la suite sans alerte ni remise au tour actif',async t=>{
  const {s,f}=setup(t),e=engine(s)
  const first=await e.send(f,'Travail')
  s.run("UPDATE jobs SET payload=json_set(payload,'$.options.effort','persistent') WHERE key=?",first.key)
  const {supplement}=e.actions.control(s.thread(f.id))
  assert.ok(supplement)
  const key=randomUUID()
  const result=await e.actions.send({key,thread:f.id,target:f.target,version:s.getThread(f.id).version,text:'La suite',supplement})
  assert.equal(result.problem,undefined)
  assert.equal(result.waiting,key)
  assert.equal(s.waiting.first(f.id).note,'')
  assert.equal(e.calls.length,1)
  await assert.rejects(e.actions.held({id:key,operation:'now'}),/modèle/)
  e.state.status='result_available'
  await e.actions.inspect(first.key)
  e.state.status='running'
  await until(()=>!!s.job(key))
  assert.equal(s.waiting.has(f.id),false)
  assert.equal(e.calls.filter(([name])=>name==='bridget_send').length,0)
})

async function waitingContact(t){
  const box=await mailbox(t),{s,f,p,a,bridge,receipt,packet,send}=box
  const job=await send(f,'Prépare le plan')
  packet.return_address=randomUUID()
  bridge.call=async(_p,name,{operation})=>operation.action==='collect'?{...receipt,packet}:{...receipt,confirmed:packet.delivery}
  await bridge.collectPersonal(p,a.id)
  s.run('UPDATE waiting SET created=? WHERE id=?',Date.now()-11*60000,packet.delivery)
  return {...box,job:s.job(job.key)}
}

test('continuité 380 : le rappel attend le délai et transmet une seule fois sans arrêter la mission',async t=>{
  const {s,f,job,actions,packet,calls}=await waitingContact(t)
  for(const contactDelay of [0,1,20]){
    s.setPref('prefs',{contactDelay})
    await actions.checkContinuity(job).catch(()=>{})
    assert.equal(calls.length,1)
  }
  s.setPref('prefs',{contactDelay:10})
  await Promise.all([actions.checkContinuity(job),actions.checkContinuity(job)])
  assert.equal(calls.length,2)
  const [tool,args]=calls[1]
  assert.equal(tool,'bridget_send')
  assert.equal(args.intent,'steer')
  assert.equal(args.id,packet.delivery)
  assert.equal(args.to,job.child)
  assert.ok(args.body.includes(packet.return_address))
  assert.match(args.body,/11 min.*reprends le travail/)
  assert.equal(s.waiting.has(f.id),false)
  assert.equal(s.thread(f.id).messages.at(-1).agentMail.copy,false)
  assert.equal(s.job(job.key).phase,'working')
})

test('continuité 380 : contrôle juste avant le rappel et conservation de la demande en cas de doute',async t=>{
  const {s,f,job,actions,packet}=await waitingContact(t)
  s.setPref('prefs',{contactDelay:10})
  const stop='action:'+job.key+':cancel'
  s.setPref(stop,{stage:'emitted'})
  await assert.rejects(actions.checkContinuity(job))
  s.setPref(stop,null)
  let attempts=0
  actions.bridge.call=async(_p,name,args,check)=>{
    check()
    attempts++
    throw Error('Reçu perdu')
  }
  await assert.rejects(actions.checkContinuity(job),/Reçu perdu/)
  await actions.checkContinuity(job)
  assert.equal(s.waiting.first(f.id).state,'unknown')
  assert.equal(s.waiting.first(f.id).steer_id,packet.delivery)
  assert.equal(attempts,1)
})

for(const [engine,protocol,now] of [['codex','app-server',true],['claude','sdk',true],['antigravity','acp',false]]){
  test('continuité 380 : respecter le mode de remise du moteur '+engine,async t=>{
    const {s,f,job,actions,packet,calls}=await waitingContact(t)
    s.setPref('prefs',{contactDelay:10})
    s.progress(job.key,'working',{details:{engine,protocol}})
    const current=s.job(job.key)
    if(now)await actions.checkContinuity(current)
    else await assert.rejects(actions.checkContinuity(current),/file du profil/)
    assert.equal(calls.filter(([tool])=>tool==='bridget_send').length,Number(now))
    assert.equal(s.waiting.has(f.id),!now)
    assert.equal(s.job(job.key).phase,'working')
    if(!now)assert.equal(s.waiting.first(f.id).id,packet.delivery)
  })
}

test('continuité 380 : un refus certain du rappel garde la remise ordinaire',async t=>{
  const {s,f,job,actions,packet}=await waitingContact(t)
  s.setPref('prefs',{contactDelay:10})
  let attempts=0
  actions.bridge.call=async()=>{
    attempts++
    throw Object.assign(Error('Hors ligne'),{notWritten:true})
  }
  await assert.rejects(actions.checkContinuity(job),/Hors ligne/)
  await actions.checkContinuity(job)
  const row=s.waiting.first(f.id)
  assert.equal(row.state,'held')
  assert.equal(row.steer_id,packet.delivery)
  assert.equal(row.note,'')
  assert.equal(attempts,1)
})

function parentEnAttente(t){
  const {s,f}=setup(t),e=engine(s)
  const call=e.actions.bridge.call
  e.actions.bridge.call=async(p,name,args)=>{
    const r=await call(p,name,args)
    if(name==='bridget_task_status'&&e.state.waiting)
      return {...r,status:'waiting_for_children',work_state:'waiting_for_children',factual_summary:{protocol:'acp'}}
    if(name==='bridget_task_cancel')return {task_id:args.task_id,status:'cancelling'}
    return r
  }
  return {...e,s,f,stops:()=>e.calls.filter(([name])=>name==='bridget_task_cancel').length}
}
test('Réponse rendue, dialogue direct avec le parent sans arrêter les enfants',async t=>{
  const e=parentEnAttente(t),{actions,s,f}=e
  const {key}=await e.send(f,'Délègue les contrôles')
  e.state.waiting=true
  await actions.inspect(key)
  const control=actions.control(s.thread(f.id))
  assert.equal(control.waiting,true)
  assert.equal(control.dialogue,true)
  const activity=()=>{const tree=s.tree();return threadActivity(tree.agents[0],tree.jobs)}
  assert.equal(activity(),null)
  const {waiting:id}=await e.send(f,'Où en es-tu ?')
  await until(()=>s.job(id)?.phase==='accepted')
  const msg=s.job(id)
  assert.equal(msg.kind,'message')
  assert.equal(msg.payload.address,e.state.child)
  assert.equal(msg.payload.args.to,e.state.child)
  assert.equal(msg.payload.args.reply,true)
  assert.equal(msg.payload.args.reply_timeout,0)
  assert.equal(msg.payload.args.body,'Où en es-tu ?')
  assert.equal(s.waiting.first(f.id),undefined)
  assert.equal(s.receive(msg.project,{id:randomUUID(),text:'Deux contrôles sur quatre.',from:e.state.child,replyTo:id}),f.id)
  assert.equal(s.job(id).phase,'finished')
  assert.equal(s.job(key).phase,'working')
  assert.equal(s.job(key).details.receipt,'waiting_for_children')
  assert.equal(e.calls.filter(([name])=>name==='bridget_send').length,1)
  assert.equal(e.calls.filter(([name])=>name==='bridget_auto_delegate').length,1)
  await assert.rejects(actions.stop(f.id,key),/sous-agents/)
  assert.equal(e.stops(),0)
  await actions.stop(f.id,key,undefined,true)
  assert.equal(e.stops(),1)
})
test('Fin de réponse entre le clic et le reçu, garder les sous-agents actifs',async t=>{
  const e=parentEnAttente(t),{actions,s,f}=e
  const {key}=await e.send(f,'Délègue les contrôles')
  assert.ok(!actions.control(s.thread(f.id)).waiting)
  e.state.waiting=true
  await assert.rejects(actions.stop(f.id,key),/sous-agents/)
  assert.equal(e.stops(),0)
  assert.ok(!s.pref('action:'+key+':cancel',null))
})
for(const confirmed of [false,true])test('Envoi immédiat avec sous-agents, confirmation '+confirmed,async t=>{
  const e=parentEnAttente(t),{actions,s,f}=e
  const {key}=await e.send(f,'Délègue les contrôles')
  e.state.waiting=true
  await actions.inspect(key)
  const q={key:randomUUID(),thread:f.id,target:f.target,version:s.getThread(f.id).version,text:'Maintenant',
    immediate:{control:key,stopMission:true,stopTree:confirmed,recipient:actions.deliveryChoice(f.id)}}
  if(confirmed)assert.equal((await actions.send(q)).requested,true)
  else await assert.rejects(actions.send(q),/sous-agents/)
  assert.equal(e.stops(),Number(confirmed))
  assert.equal(s.waiting.list(f.id).length,Number(confirmed))
})
test('Le chevron conserve la file et exige un accord pour arrêter aussi les sous-agents',async t=>{
  const e=parentEnAttente(t),{actions,s,f}=e
  const {key}=await e.send(f,'Délègue les contrôles')
  e.state.waiting=true
  await actions.inspect(key)
  const text='Question urgente'
  // Une ancienne ligne sans destination de dialogue ne part pas spontanément.
  const id=randomUUID()
  s.waiting.add({id,thread:f.id,target:f.target,text,files:[],refs:[]})
  const expected={thread:f.id,target:f.target,text,control:key,stopMission:true,recipient:actions.deliveryChoice(f.id)}
  const interrupt=()=>actions.held({operation:'interrupt',id,expected},{fromClient:true})
  await assert.rejects(interrupt(),/sous-agents/)
  assert.equal(e.stops(),0)
  assert.equal(s.waiting.first(f.id).id,id)
  expected.stopTree=true
  assert.equal((await interrupt()).requested,true)
  await assert.rejects(interrupt())
  assert.equal(e.stops(),1)
})

test('La question en file part dès la fin du tour, résultats et réponse restent indépendants',async t=>{
  const e=parentEnAttente(t),{actions,s,f}=e
  const {key}=await e.send(f,'Délègue')
  const {waiting:id}=await e.send(f,'Combien ?')
  assert.ok(s.waiting.first(f.id))
  e.state.waiting=true
  await actions.inspect(key)
  await until(()=>s.job(id)?.phase==='accepted')
  e.state.waiting=false
  e.state.status='result_available'
  await actions.inspect(key)
  assert.equal(s.job(key).phase,'finished')
  const msg=s.job(id)
  assert.equal(s.receive(msg.project,{id:randomUUID(),text:'Quatre.',from:e.state.child,replyTo:id}),f.id)
  assert.equal(s.job(id).phase,'finished')
  const bodies=s.thread(f.id).messages.map(m=>m.body)
  for(const body of ['Combien ?','Quatre.','Fini'])assert.equal(bodies.filter(b=>b===body).length,1)
  assert.equal(e.stops(),0)
})
test('Un réveil en attente ne retarde pas le dialogue direct et reste en file',async t=>{
  const e=parentEnAttente(t),{actions,s,f}=e
  const {key}=await e.send(f,'Délègue')
  e.state.waiting=true
  await actions.inspect(key)
  const wake=randomUUID()
  s.waiting.add({id:wake,thread:f.id,target:f.target,text:'Point prévu',files:[],refs:[],nextChoice:{wake:{schedule:wake}}})
  const {waiting:id}=await e.send(f,'Où en es-tu ?')
  await until(()=>s.job(id)?.phase==='accepted')
  assert.equal(s.job(id).payload.args.to,e.state.child)
  assert.deepEqual(s.waiting.list(f.id).map(r=>r.id),[wake])
  assert.equal(e.stops(),0)
})

test('Si la session change pendant la préparation, aucune question ne part vers un autre agent',async t=>{
  const e=parentEnAttente(t),{actions,s,f}=e
  const {key}=await e.send(f,'Délègue')
  e.state.waiting=true
  await actions.inspect(key)
  actions.workspace.content=async()=>{s.run('UPDATE jobs SET child=? WHERE key=?',randomUUID(),key);return []}
  await e.send(f,'Où en es-tu ?')
  await until(()=>s.waiting.first(f.id)?.note)
  assert.equal(s.waiting.first(f.id).text,'Où en es-tu ?')
  assert.equal(e.calls.filter(([name])=>name==='bridget_send').length,0)
  assert.equal(e.stops(),0)
})

test('Une demande vérifiée du pilote rejoint le parent disponible sans délai ni interruption',async t=>{
  const {s,f,job,actions,packet,calls,bridge,p,a}=await waitingContact(t)
  s.setPref('prefs',{contactDelay:0})
  s.run('UPDATE waiting SET created=? WHERE id=?',Date.now(),packet.delivery)
  s.draft(f.id,s.getThread(f.id).version,{text:'Mon brouillon',files:[]})
  s.progress(job.key,'working',{details:{...job.details,protocol:'acp',receipt:'waiting_for_children',waiting:true}})
  await Promise.all([actions.release(f.id),actions.release(f.id)])
  await until(()=>calls.length===2)
  const [name,args]=calls[1]
  assert.equal(name,'bridget_send')
  assert.equal(args.to,job.child)
  assert.equal(args.id,packet.delivery)
  assert.equal(args.reply,true)
  assert.ok(args.body.includes('intent=queue, reply=false et to='+packet.return_address))
  assert.match(args.body,/Aucune autorisation humaine/)
  assert.equal(s.job(packet.delivery).payload.personalRequest,true)
  assert.equal(s.thread(f.id).messages.at(-1).agentMail.copy,false)
  assert.equal(s.getThread(f.id).draft.text,'Mon brouillon')
  await bridge.collectPersonal(p,a.id)
  await actions.release(f.id)
  assert.equal(calls.length,2)
  assert.equal(s.job(job.key).phase,'working')
})

test('Un avis simple ne réveille pas un parent disponible et une adresse périmée ne reçoit rien',async t=>{
  const {s,f,job,actions,packet,calls,bridge,p,a,receipt}=await waitingContact(t)
  s.progress(job.key,'working',{details:{...job.details,protocol:'acp',receipt:'waiting_for_children',waiting:true}})
  const info={...packet,...receipt,delivery:randomUUID(),return_address:undefined}
  bridge.receivePersonal(p,info)
  assert.equal(s.waiting.list(f.id).length,1)
  s.setPref('personalAddress:'+a.id,null)
  await actions.release(f.id)
  assert.equal(calls.length,1)
  assert.ok(s.waiting.first(f.id))
})

test('Le suivi du dialogue direct distingue le tour de la session de la réponse encore en transit',async t=>{
  const {s,f}=setup(t),p=s.must('projects',f.project),address=randomUUID(),key=randomUUID()
  const b=new Bridge({store:s,emit:()=>{}})
  const actions=new Actions({store:s,bridge:b,emit:()=>{}})
  s.begin({key,thread:f.id,kind:'message',payload:{target:f.target,address},text:'Combien de dossiers ?',version:0})
  s.claim(key)
  s.progress(key,'delivered',{remoteId:key,details:{receipt:'recu'}})
  const activity=()=>{const tree=s.tree();return threadActivity(tree.agents[0],tree.jobs)}
  const read=async entries=>{
    b.read=async()=>({agent:address,entries,complete:true,next_seq:entries.at(-1).seq+1})
    await actions.activity(s.job(key))
  }
  assert.notEqual(activity()?.[1],'En cours')
  await read([{seq:1,event:'turn_start',message_id:key},
    {seq:2,event:'command',message_id:key,payload:{text:'Contrôle des dossiers'}},
    {seq:3,event:'turn_end',message_id:randomUUID()}])
  assert.equal(activity()[1],'En cours')
  assert.equal(s.job(key).details.steps,1)
  await read([{seq:4,event:'turn_end',message_id:key}])
  assert.notEqual(activity()?.[1],'En cours')
  assert.equal(s.job(key).details.turnEnded,true)
  assert.equal(s.job(key).phase,'delivered')
  b.incoming(p,{id:randomUUID(),in_reply_to:key,from:address,body:'Quatre.'})
  assert.equal(s.job(key).phase,'finished')
})

test('Une mission qui attend ses propres sous-agents reste visible sans gonfler les travaux actifs',async()=>{
  const {branchSummary}=await import('../renderer/contact-history.mjs')
  const {messageLabel}=await import('../renderer/message-state.mjs')
  const owner=randomUUID(),task=randomUUID()
  const rows=childLinks(['working','waiting_for_children','result_available'].map(state=>({
    task_id:randomUUID(),parent_task_id:task,child:randomUUID(),owner,state,age_secs:5
  })),[],[{owner:randomUUID(),task,child:owner}],[])
  assert.equal(branchSummary(rows),'Sous-agents · 1 mission en cours · 1 en attente · 1 dans l’historique')
  assert.equal(messageLabel(rows[1]),'Attend ses sous-agents')
})
