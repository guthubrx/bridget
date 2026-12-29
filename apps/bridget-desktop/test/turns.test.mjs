import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import { mkdirSync,mkdtempSync,realpathSync,rmSync,symlinkSync,writeFileSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { once } from 'node:events'
import { WebSocketServer } from '../main/vendor/ws/wrapper.mjs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { desktopService } from '../main/service.mjs'
import { Store } from '../main/store.mjs'
import { Actions } from '../main/actions.mjs'
import { Archive } from '../main/archive.mjs'
import { localHost } from '../main/bridge.mjs'
import { followedTurn,stopFollowed } from '../main/followed-turn.mjs'
import { guardCommand } from '../main/custody.mjs'
import { archiveSample,prefix } from './archive-sample.mjs'

function sample(t,confirm){
  const dir=mkdtempSync(join(tmpdir(),'suivi-direct-')),src=archiveSample(dir)
  const service=confirm&&desktopService({dir,binary:'/bin/true',emit:()=>{},pick:async()=>[],confirm})
  const store=service?.store??new Store(':memory:'),p=store.project('/atelier')
  store.editProject(p.id,{settings:{bridget:true}})
  t.after(async()=>{if(service)await service.close();else store.close();src.db.close();rmSync(dir,{recursive:true,force:true})})
  const address=src.ids.a
  const a=store.agent(p.id,{kind:'contact',name:'Pilote',address}),f=store.newThread(a.id)
  store.run("INSERT INTO origins (thread,source,remote,address,originRoot) VALUES (?,'t3','a',?,'/atelier')",f.id,address)
  store.setPref('synchronisation:t3','on')
  const archive=new Archive({store,source:src.source,identify:async keys=>keys.map(k=>src.ids[k])})
  const active=n=>{
    src.turn('a',n,[src.user],'running')
    src.db.prepare("UPDATE "+prefix+"runs SET completed_at=NULL WHERE run_id=?").run('a'+n)
  }
  active(3)
  const end=(status='completed')=>src.db.prepare("UPDATE "+prefix+"runs SET completed_at='2026-01-02T18:35:12Z',status=? WHERE completed_at IS NULL").run(status)
  const recipient={address,root:'/atelier',external:false,host:localHost,projectHost:localHost,state:'busy',transport:'t3code'}
  const calls=[]
  const bridge={directory:async()=>[recipient],call:async(p,action,args)=>{
    calls.push({action,args});return {id:args.id,status:'accepted'}
  }}
  const events=[]
  const adapters={store,archive,bridge,workspace:{content:async()=>[]},emit:e=>events.push(e)}
  const actions=service?Object.assign(service.actions,adapters):new Actions(adapters)
  const send=text=>actions.send({key:randomUUID(),thread:f.id,target:a.id,text,version:store.getThread(f.id).version})
  const control=()=>actions.control(store.thread(f.id))
  const opened=control()
  assert.ok(opened?.followed)
  const stop=(open=accepted)=>stopFollowed(actions,f.id,opened.id,open)
  const commands=[]
  function openSocket(answer){
    const ws=new EventEmitter()
    ws.send=data=>{
      const req=JSON.parse(data)
      commands.push(req.payload)
      if(!answer)return ws.emit('close')
      ws.emit('message',JSON.stringify([{_tag:'Exit',requestId:'xx',exit:{_tag:'Failure'}},
        {_tag:'Exit',requestId:req.id,exit:{_tag:'Success',value:{sequence:42}}}]))
    }
    ws.terminate=()=>ws.emit('close')
    return ws
  }
  const accepted=async()=>openSocket(true)
  return {api:service?.commands,active,end,control,opened,stop,openSocket,commands,calls,events,actions,store,bridge,archive,send,recipient,f,a,p,src}
}

test('arrêt confirmé par un geste, ciblé sur une réponse, sans relance ni perte de la file ou du brouillon',async t=>{
  const {control,opened,stop,commands,actions,store,send,f,end,active}=sample(t)
  const {waiting}=await send('À traiter après ma question')
  store.draft(f.id,store.getThread(f.id).version,{text:'Autre brouillon',files:[]})
  const attempts=await Promise.allSettled([stop(),stop()])
  assert.equal(attempts.filter(x=>x.status==='fulfilled').length,1)
  assert.equal(commands.length,1)
  const [command]=commands
  assert.deepEqual(command,{type:'run.interrupt',commandId:command.commandId,threadId:'a',runId:'a3',holdQueue:true})
  assert.equal(control().requested,true)
  assert.equal(store.getThread(f.id).draft.text,'Autre brouillon')
  await assert.rejects(actions.held({operation:'now',id:waiting}),/changé/)
  end('interrupted')
  await actions.release(f.id)
  assert.match(store.waiting.one(waiting).note,/interrompue/)
  assert.equal(control(),null)
  active(4)
  assert.notEqual(control().id,opened.id)
  assert.equal(control().requested,false)
  await assert.rejects(actions.stop(f.id,opened.id),/changé/)
  await assert.rejects(actions.held({id:waiting,operation:'now'}),/changé/)
  assert.equal(commands.length,1)
})
test('arrêt refusé si la session, le poste, le projet ou la garde ont changé',async t=>{
  const {recipient,stop,actions,commands,control,store,f,src,opened,active,openSocket,end}=sample(t)
  recipient.host='autre'
  await assert.rejects(stop(),/ne confirme plus/)
  recipient.host=localHost
  store.setPref('synchronisation:t3','off')
  assert.equal(control(),null)
  store.setPref('synchronisation:t3','on')
  assert.throws(()=>guardCommand(store,{name:'intervene',params:{control:opened.id,thread:f.id,generation:99}},()=>assert.fail()))
  src.db.exec("UPDATE projection_projects SET workspace_root='/autre' WHERE project_id='one'")
  assert.equal(control(),null)
  src.db.exec("UPDATE projection_projects SET workspace_root='/atelier' WHERE project_id='one'")
  await assert.rejects(stop(async()=>{end();active(4);return openSocket(true)}),/ne confirme plus/)
  assert.equal(commands.length,0)
  assert.equal(actions.decisions.size,0)
  active(5)
  assert.equal(control(),null)
})
test('annuaire sur le dossier Git commun, racine de la source accessible via son lien local',async t=>{
  const {p,f,recipient,stop,store,control,src,commands,actions,openSocket}=sample(t)
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'dossier-lie-')))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const root=join(dir,'atelier'),git=join(root,'.git'),alias=join(dir,'courant')
  mkdirSync(git,{recursive:true})
  symlinkSync(root,alias)
  store.run('UPDATE projects SET root=?,common=? WHERE id=?',root,git,p.id)
  store.run('UPDATE origins SET originRoot=? WHERE thread=?',alias,f.id)
  src.db.prepare("UPDATE projection_projects SET workspace_root=? WHERE project_id='one'").run(alias)
  assert.ok(control()?.followed)
  const freshStop=()=>stopFollowed(actions,f.id,control().id,async()=>openSocket(true))
  recipient.root=join(dir,'autre','.git')
  await assert.rejects(freshStop(),/ne confirme plus/)
  assert.equal(commands.length,0)
  recipient.root=git
  await assert.rejects(stop(),/ne confirme plus/)
  await freshStop()
  assert.equal(commands.length,1)
  rmSync(alias)
  symlinkSync(dir,alias)
  assert.equal(control(),null)
})
test('une fin reçue juste après le geste d’arrêt ne déclenche pas la file',async t=>{
  const {send,actions,store,stop,calls,f,end}=sample(t)
  const {waiting}=await send('Après')
  await stop()
  end('completed')
  await actions.release(f.id)
  assert.equal(calls.length,0)
  assert.match(store.waiting.one(waiting).note,/interrompue/)
  await actions.held({operation:'now',id:waiting})
  assert.equal(calls.length,1)
})
test('un échec de remise sur le premier message retient les suivants',async t=>{
  const {send,actions,store,bridge,calls,f,end}=sample(t)
  await send('Premier')
  const {waiting}=await send('Deuxième')
  end()
  bridge.call=async(p,method,args)=>{calls.push(args);return {id:args.id,status:'refused'}}
  await actions.release(f.id)
  for(const arg of calls)if(store.job(arg.id)?.phase==='emitted')await actions.running.get(arg.id)
  await actions.release(f.id)
  assert.equal(calls.length,1)
  assert.match(store.waiting.one(waiting).note,/précédent/)
})
test('arrêt sur un serveur local fictif, ni redirection ni arrêt de la réponse suivante',
  {skip:process.platform!=='darwin',timeout:15000},async t=>{
  const home=realpathSync(mkdtempSync(join(tmpdir(),'poste-fictif-')))
  const root=join(home,'.t3/userdata'),link=join(home,'.cache/bridget-core/t3code')
  mkdirSync(root,{recursive:true})
  mkdirSync(link,{recursive:true})
  const src=archiveSample(root)
  const server=new WebSocketServer({host:'127.0.0.1',port:0})
  t.after(()=>{
    for(const ws of server.clients)ws.terminate()
    server.close()
    src.db.close()
    rmSync(home,{recursive:true,force:true})
  })
  await once(server,'listening')
  const token=randomUUID(),requests=[]
  const path=join(root,'server-runtime.json')
  writeFileSync(path,JSON.stringify({host:'127.0.0.1',port:server.address().port,pid:process.pid}),{mode:0o600})
  writeFileSync(join(link,'token.json'),JSON.stringify({token}),{mode:0o600})
  server.on('connection',(ws,http)=>{
    assert.equal(http.url,'/ws?orchestrationProtocol=2')
    assert.equal(http.headers.authorization,'Bearer '+token)
    ws.on('message',raw=>{
      const request=JSON.parse(raw.toString())
      requests.push(request)
      ws.send(JSON.stringify({_tag:'Exit',requestId:request.id,exit:{_tag:'Success',value:{sequence:2}}}))
    })
  })
  const child=`
    import {homedir} from 'node:os'
    import {join} from 'node:path'
    import {stopFollowed,followedTurn} from './main/followed-turn.mjs'
    import {Store} from './main/store.mjs'
    import {Archive} from './main/archive.mjs'
    import {localHost} from './main/bridge.mjs'
    import {randomUUID} from 'node:crypto'
    import {DatabaseSync} from 'node:sqlite'
    import {prefix} from './test/archive-sample.mjs'
    if(homedir()!==process.env.TEST_ROOT)throw Error('Profil inattendu')
    const source=join(homedir(),'.t3/userdata/statev2.sqlite')
    const db=new DatabaseSync(source)
    const id=db.prepare("SELECT run_id FROM "+prefix+"runs WHERE thread_id='a' ORDER BY ordinal DESC LIMIT 1").get().run_id
    db.prepare("UPDATE "+prefix+"runs SET completed_at=NULL,status='running' WHERE run_id=?").run(id)
    db.close()
    const store=new Store(':memory:'),p=store.project('/atelier')
    store.editProject(p.id,{settings:{bridget:true}})
    const address=randomUUID(),a=store.agent(p.id,{kind:'contact',name:'Pilote',address}),f=store.newThread(a.id)
    store.run("INSERT INTO origins (thread,source,remote,address,originRoot) VALUES (?,'t3','a',?,'/atelier')",f.id,address)
    store.setPref('synchronisation:t3','on')
    const archive=new Archive({store,source,identify:async()=>[address]})
    const bridge={directory:async()=>[{address,root:'/atelier',external:false,host:localHost,projectHost:localHost,state:'busy',transport:'t3code'}]}
    await stopFollowed({store,archive,bridge,emit(){}},f.id,followedTurn(archive,f).id)
    store.close()
  `
  await promisify(execFile)(process.execPath,['--input-type=module','-e',child],
    {env:{HOME:home,TEST_ROOT:home,PATH:process.env.PATH},cwd:new URL('../',import.meta.url),timeout:12000})
  assert.equal(requests.length,1)
  assert.equal(requests[0].payload.type,'run.interrupt')
  assert.equal(requests[0].payload.holdQueue,true)
  assert.equal(requests[0].payload.threadId,'a')
})
test('coupure après demande d’arrêt, pas de nouvel essai du même arrêt',async t=>{
  const {commands,stop,control,openSocket}=sample(t)
  await assert.rejects(stop(async()=>openSocket(false)),/vérifier/)
  assert.equal(control().requested,true)
  await assert.rejects(stop(),/déjà demandé/)
  assert.equal(commands.length,1)
})
test('le message attendu va une seule fois à l’agent présent, sans démarrer une deuxième mission',async t=>{
  const {send,actions,store,calls,recipient,f}=sample(t)
  const {waiting}=await send('Prends aussi le plan')
  assert.equal(calls.length,0)
  const thread=store.thread(f.id),row=store.waiting.one(waiting)
  const expected={thread:f.id,target:f.target,control:actions.control(thread).id,text:row.text}
  for(const stale of [{control:null},{control:randomUUID()},{text:'ancienne version'},{target:randomUUID()},{thread:randomUUID()}]){
    await assert.rejects(actions.held({id:waiting,operation:'now',expected:{...expected,...stale}}),/changé/)
  }
  assert.equal(calls.length,0)
  const params={id:waiting,operation:'now',expected}
  const results=await Promise.allSettled([actions.held(params),actions.held(params)])
  assert.equal(results.filter(x=>x.status==='fulfilled').length,1)
  assert.equal(calls.length,1)
  assert.equal(calls[0].action,'bridget_send')
  const {args}=calls[0]
  assert.equal(args.intent,'steer')
  assert.equal(args.reply,false)
  assert.equal(args.to,recipient.address)
  assert.equal(args.id,waiting)
  assert.match(args.body,/Prends aussi le plan/)
  assert.equal(store.thread(f.id).waiting.length,0)
  assert.equal(store.thread(f.id).messages.at(-1).meta.during,'now')
})
test('le message repart normalement à une fin attestée et reste bloqué quand la source est en pause',async t=>{
  const {send,actions,store,calls,f,end,archive}=sample(t)
  const {waiting}=await send('Après')
  assert.equal(followedTurn(archive,f,'a3').previous,'working')
  store.setPref('synchronisation:t3','off')
  end()
  await actions.release(f.id)
  assert.equal(calls.length,0)
  assert.equal(store.waiting.one(waiting).state,'held')
  store.setPref('synchronisation:t3','on')
  await actions.release(f.id)
  assert.equal(calls.length,1)
  assert.equal(calls[0].args.id,waiting)
  assert.equal(calls[0].args.reply,true)
  assert.equal(calls[0].args.intent,undefined)
  assert.equal(store.thread(f.id).waiting.length,0)
})
test('le texte modifié pendant le contrôle et le destinataire périmé ne sont jamais guidés',async t=>{
  const {send,actions,store,bridge,calls,recipient}=sample(t)
  const {waiting}=await send('Première version')
  bridge.directory=async()=>{store.waiting.edit(waiting,'Deuxième version');return [recipient]}
  await assert.rejects(actions.held({id:waiting,operation:'now'}),/changé/)
  assert.equal(store.waiting.one(waiting).text,'Deuxième version')
  recipient.external=true
  await assert.rejects(actions.held({id:waiting,operation:'now'}),/ne confirme plus/)
  assert.equal(calls.length,0)
})

test('fil classé ailleurs : arrêt et consigne ciblent uniquement le dossier source confirmé',async t=>{
  const {store,src,recipient,f,a,p,control,actions,send,openSocket,commands,bridge}=sample(t)
  const root=realpathSync(mkdtempSync(join(tmpdir(),'source-pilote-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const source=store.project(root,join(root,'.git'))
  store.editProject(source.id,{settings:{bridget:true}})
  store.run('UPDATE origins SET originRoot=? WHERE thread=?',root,f.id)
  src.db.prepare("UPDATE projection_projects SET workspace_root=? WHERE project_id='one'").run(root)
  assert.equal(control(),null)
  const group={id:randomUUID(),name:'Équipe'}
  store.syncAgentProjectFromT3(a.id,group)
  const setGroup=g=>src.db.prepare("UPDATE "+prefix+"threads SET payload_json=? WHERE thread_id='a'").run(JSON.stringify({group:g}))
  setGroup(group)
  const live=control()
  assert.ok(live?.now)
  const {waiting}=await send('Vérifier la façade')
  const sent=[]
  bridge.directory=async project=>{
    assert.equal(project.id,source.id)
    return [{...recipient,root:source.common}]
  }
  bridge.call=async(project,action,args)=>{
    sent.push([project.id,action,args.intent,args.to])
    return {status:'accepted',id:args.id}
  }
  const stop=()=>stopFollowed(actions,f.id,live.id,async()=>openSocket(true))
  setGroup({...group,id:randomUUID()})
  await assert.rejects(stop(),/ne confirme plus/)
  assert.equal(commands.length,0)
  setGroup(group)
  store.editProject(source.id,{settings:{bridget:false}})
  assert.equal(control(),null)
  store.editProject(source.id,{settings:{bridget:true}})
  await actions.held({operation:'now',id:waiting})
  assert.deepEqual(sent,[[source.id,'bridget_send','steer',recipient.address]])
  await stop()
  assert.equal(commands.length,1)
  assert.equal(store.getThread(f.id).project,p.id)
})

test('une capture en attente suit uniquement la réponse vérifiée, une seule fois',async t=>{
  const {store,f,actions,send,recipient,calls,control}=sample(t)
  const files=[{id:randomUUID(),name:'Écran.png'}]
  store.draft(f.id,store.getThread(f.id).version,{text:'',files})
  const {waiting}=await send('')
  const expected={thread:f.id,target:f.target,control:control().id,text:''}
  const submit=()=>actions.held({operation:'now',id:waiting,expected})
  let copies=0
  actions.workspace.content=async(project,entries)=>{
    assert.equal(project.id,f.project)
    assert.deepEqual(entries,files)
    return [{source:entries[0]}]
  }
  actions.workspace.deliverParts=async(parts,host,permitted)=>{
    assert.equal(host,localHost)
    assert.ok(permitted())
    copies++
    parts[0].reference={nom:files[0].name,chemin:'/copie/test.png',octets:30}
  }
  recipient.host='autre'
  await assert.rejects(submit(),/ne confirme plus/)
  assert.equal(copies,0)
  assert.equal(calls.length,0)
  recipient.host=localHost
  await submit()
  assert.equal(copies,1)
  assert.equal(calls.length,1)
  assert.equal(calls[0].args.intent,'steer')
  assert.match(calls[0].args.body,/Écran.png/)
  assert.deepEqual(store.thread(f.id).messages.at(-1).files,files)
  await assert.rejects(submit(),/plus en attente/)
  assert.equal(calls.length,1)
})

test('un clic pendant la confirmation précédente conserve la file sans annoncer un échec ni une remise',async t=>{
  const {send,actions,store,calls,f,end}=sample(t)
  const first=await send('Premier')
  const second=await send('Deuxième')
  end()
  await actions.release(f.id)
  await actions.running.get(first.waiting)
  assert.equal(calls.length,1)
  assert.equal(store.job(first.waiting).phase,'accepted')
  const now=()=>actions.held({operation:'now',id:second.waiting})
  assert.deepEqual(await now(),{waitingForReceipt:true})
  assert.equal(store.waiting.one(second.waiting).state,'held')
  assert.equal(calls.length,1)
  store.run("UPDATE jobs SET phase='unknown' WHERE key=?",first.waiting)
  await assert.rejects(now(),/incertaine/)
  assert.equal(calls.length,1)
  store.run("UPDATE jobs SET phase='finished' WHERE key=?",first.waiting)
  await actions.release(f.id)
  await actions.running.get(second.waiting)
  assert.deepEqual(calls.map(c=>c.args.id),[first.waiting,second.waiting])
  assert.equal(store.waiting.list(f.id).length,0)
})

test('le crayon suspend la remise automatique jusqu’à la validation du nouveau texte',async t=>{
  const {send,actions,store,calls,f,end}=sample(t)
  const {waiting:id}=await send('Version courte')
  const expected={text:'Version courte',thread:f.id,target:f.target}
  await actions.held({operation:'beginEdit',id,expected})
  end()
  await actions.release(f.id)
  assert.equal(calls.length,0)
  assert.match(store.waiting.one(id).note,/modification/i)
  await actions.held({operation:'edit',id,expected,text:'Version complétée'})
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(calls.length,1)
  assert.equal(calls[0].args.body,'Version complétée')
  assert.equal(store.waiting.list(f.id).length,0)
})

test('annuler la modification rend le texte initial sans effacer une pause après interruption',async t=>{
  const {send,actions,store,calls,f,end}=sample(t)
  const {waiting:id}=await send('Initial')
  const expected={text:'Initial',thread:f.id,target:f.target}
  const run=operation=>actions.held({operation,id,expected})
  await run('beginEdit')
  await run('cancelEdit')
  assert.equal(store.waiting.one(id).note,'')
  end('interrupted')
  await actions.release(f.id)
  await run('beginEdit')
  await run('cancelEdit')
  assert.match(store.waiting.one(id).note,/interrompue/)
  assert.equal(calls.length,0)
})

test('une nouvelle réponse pendant la connexion ne reçoit pas la consigne du tour précédent',async t=>{
  const {send,actions,store,bridge,active,end,f,control}=sample(t)
  const text='Consigne pour cette réponse seulement'
  const {waiting:id}=await send(text)
  const expected={thread:f.id,target:f.target,control:control().id,text}
  let written=0
  bridge.call=async(_project,_action,args,beforeWrite)=>{
    end()
    active(4)
    try{beforeWrite()}catch(error){throw Object.assign(error,{notWritten:true})}
    written++
    return {status:'accepted',id:args.id}
  }
  await assert.rejects(actions.held({id,operation:'now',expected}),/changé/)
  assert.equal(written,0)
  end()
  await actions.release(f.id)
  assert.equal(store.waiting.one(id).text,text)
  assert.match(store.waiting.one(id).note,/pause/)
  assert.equal(written,0)
})

for(const outcome of ['interrupted','completed','nouveau tour','reçu absent','texte modifié']){
  test('maintenant exige le reçu et la fin du seul tour ciblé, '+outcome,async t=>{
    const {api,actions,send,store,control,end,active,commands,openSocket,calls,f}=sample(t,async()=>true)
    const earlier=await send('Ordre normal')
    const text='Traite cette question en priorité'
    const {waiting:id}=await send(text)
    const expected={thread:f.id,target:f.target,control:control().id,text}
    actions.stop=(thread,turn,reserve)=>stopFollowed(actions,thread,turn,async()=>openSocket(outcome!=='reçu absent'),reserve)
    expected.recipient=actions.deliveryChoice(f.id)
    const invoke=()=>api.held({operation:'interrupt',id,expected})
    const replies=await Promise.allSettled([invoke(),invoke()])
    assert.equal(commands.length,1)
    assert.equal(commands[0].runId,'a3')
    assert.equal(replies.filter(x=>x.status==='fulfilled').length,outcome==='reçu absent'?0:1)
    await actions.release(f.id)
    assert.equal(calls.length,0)
    if(outcome==='texte modifié')store.waiting.edit(id,'Autre intention')
    end(outcome==='completed'?'completed':'interrupted')
    if(outcome==='nouveau tour'){active(4);end()}
    await Promise.all([actions.release(f.id),actions.release(f.id)])
    if(outcome==='interrupted'){
      await actions.running.get(id)
      assert.equal(calls.length,1)
      assert.equal(calls[0].args.id,id)
      assert.equal(calls[0].args.to,store.must('agents',f.target).address)
      assert.equal(calls[0].args.intent,undefined)
      assert.deepEqual(store.waiting.list(f.id).map(r=>r.id),[earlier.waiting])
    }else{
      assert.equal(calls.length,0)
      assert.equal(store.waiting.list(f.id).length,2)
      assert.ok(store.waiting.one(id).note)
    }
  })
}

for(const mode of ['liaison','taille','pièce','poste absent','tour remplacé','annulation','accord','panne après arrêt']){
  test('362 - Maintenant via le Bureau avec pièce, '+mode,async t=>{
    let confirmations=0,copies=0,reads=0,checks=0
    const {api,store,f,actions,send,calls,control,commands,openSocket,recipient,end,active}=sample(t,async()=>{
      confirmations++
      return mode!=='annulation'
    })
    actions.stop=(thread,turn,reserve)=>stopFollowed(actions,thread,turn,async()=>openSocket(true),reserve)
    const earlier=await send('Attendre')
    const files=[{id:randomUUID(),name:'Écran.png',mime:'image/png',size:30}]
    const text=mode==='taille'?'é'.repeat(32600):'Vérifier la façade'
    store.draft(f.id,store.getThread(f.id).version,{text,files})
    const {waiting:id}=await send(text)
    const expected={thread:f.id,target:f.target,control:control().id,text,recipient:actions.deliveryChoice(f.id)}
    actions.workspace.content=async()=>[{source:files[0]}]
    actions.workspace.verifySource=async key=>{
      assert.equal(key,files[0].id)
      reads++
      if(mode==='pièce')throw Error('Copie altérée')
      if(mode==='tour remplacé'){end();active(4)}
    }
    actions.workspace.deliverParts=async parts=>{
      copies++
      parts[0].reference={nom:files[0].name,chemin:'/'+('x'.repeat(120)),octets:30}
    }
    actions.bridge.session=async()=>({checkProject:async()=>{
      checks++
      if(mode==='liaison'||mode==='panne après arrêt'&&commands.length)throw Error('Liaison indisponible')
    }})
    if(mode==='poste absent')recipient.state='offline'
    const invoke=()=>api.held({operation:'interrupt',id,expected})
    const denied={'liaison':/Liaison indisponible/,'taille':/64 Kio|trop long/,'pièce':/Copie altérée/,
      'poste absent':/poste|connexion/,'tour remplacé':/changé/}
    if(denied[mode])await assert.rejects(invoke(),denied[mode])
    else if(mode==='annulation')assert.equal(await invoke(),null)
    else assert.equal((await invoke()).requested,true)
    assert.equal(confirmations,1)
    assert.equal(copies,0)
    assert.equal(calls.length,0)
    assert.deepEqual(store.waiting.one(id).files,files)
    assert.equal(store.waiting.one(id).state,'held')
    if(!['accord','panne après arrêt'].includes(mode)){
      assert.equal(commands.length,0)
      assert.deepEqual(store.waiting.list(f.id).map(r=>r.id),[earlier.waiting,id])
      return
    }
    assert.equal(commands.length,1)
    assert.equal(commands[0].runId,'a3')
    assert.equal(reads,1)
    assert.ok(checks>0)
    end('interrupted')
    await actions.release(f.id)
    await actions.running.get(id)
    if(mode==='accord'){
      assert.equal(copies,1)
      assert.deepEqual(calls.map(c=>c.args.id),[id])
    }else{
      assert.equal(copies,0)
      assert.equal(calls.length,0)
      assert.ok(store.waiting.one(id).note)
    }
  })
}

test('363 - Maintenant en dernière page garde les autres messages et vérifie toute la file',async t=>{
  const {api,actions,send,store,control,end,commands,openSocket,calls,f}=sample(t,async()=>true)
  actions.stop=(thread,turn,reserve)=>stopFollowed(actions,thread,turn,async()=>openSocket(true),reserve)
  const ids=[]
  for(let n=1;n<=100;n++)ids.push((await send('Message '+n)).waiting)
  const page=api.thread({id:f.id,waitingOffset:80})
  assert.deepEqual(page.waiting.map(r=>r.id),ids.slice(80))
  const {id,text}=page.waiting.at(-1)
  const expected={thread:f.id,target:f.target,control:control().id,text,recipient:page.offlineRecipient}
  const interrupt=()=>api.held({operation:'interrupt',id,expected,generation:page.generation})
  // Le reçu incertain est sur une page qui n’est ni la première ni la page affichée.
  store.waiting.mark(ids[46],'unknown','Remise à vérifier')
  await assert.rejects(interrupt(),/remise reste à vérifier/i)
  assert.equal(commands.length,0)
  assert.deepEqual(store.waiting.list(f.id).map(r=>r.id),ids)
  store.waiting.mark(ids[46],'held')
  const results=await Promise.allSettled([interrupt(),interrupt()])
  assert.equal(results.filter(r=>r.status==='fulfilled'&&r.value?.requested).length,1)
  assert.deepEqual(commands.map(c=>c.runId),['a3'])
  assert.equal(calls.length,0)
  assert.equal(api.thread({id:f.id,waitingOffset:0}).waiting[0].id,id)
  end('interrupted')
  await actions.release(f.id)
  await actions.running.get(id)
  assert.deepEqual(calls.map(c=>c.args.id),[id])
  assert.deepEqual(store.waiting.list(f.id).map(r=>r.id),ids.slice(0,-1))
})
