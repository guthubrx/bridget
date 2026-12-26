// Deux clients du paquet parlent au vrai daemon dans un environnement privé et vide.
import { isolated } from './daemon.mjs'
import { createServer } from 'node:net'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { DatabaseSync } from 'node:sqlite'
import { existsSync, mkdtempSync, rmSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { randomUUID } from 'node:crypto'
import assert from 'node:assert/strict'
import { Store } from '../main/store.mjs'
import { Bridge } from '../main/bridge.mjs'
import { Actions } from '../main/actions.mjs'

process.umask(0o077)
const dir=realpathSync(mkdtempSync('/tmp/desktop-'))
const {start,bin,env,ready,closeChildren}=isolated(dir)
const link=resolve(process.argv[2]||'../../target/debug/bridget-desktop-link')
assert.ok(existsSync(link),'Construire la liaison avant cet essai.')
function client(key=randomUUID()) {
  const child=start(link,[])
  const queue=[]
  createInterface({input:child.stdout}).on('line',line=>queue.push(JSON.parse(line)))
  child.stdin.write(key+'\n')
  return {
    key,exited:once(child,'exit'),
    send(id,action,args){child.stdin.write(JSON.stringify({id,action,args})+'\n')},
    close(){child.stdin.end();return once(child,'close')},
    async read(predicate){
      const end=Date.now()+15000
      do {
        const pos=queue.findIndex(predicate)
        if(pos!==-1) return queue.splice(pos,1)[0]
        if(child.exitCode!==null) break
        await delay(25)
      }while(Date.now()<end)
      throw Error('Aucun événement attendu. '+child.diagnostic+' '+JSON.stringify(queue).slice(0,160))
    }
  }
}
function owner(key) {
  const db=new DatabaseSync(join(env.BRIDGET_HOME,'desktop-inbox',key+'.sqlite'),{readOnly:true})
  try {return db.prepare('SELECT id,instance FROM owner').get()}
  finally {db.close()}
}
try {
  await ready()
  const a=client(),b=client()
  const left=(await a.read(x=>x.ready)).ready,right=(await b.read(x=>x.ready)).ready
  assert.notEqual(left,right)
  const before=owner(b.key)
  assert.equal(before.id,right)
  assert.notEqual(before.id,before.instance)
  const duplicate=client('!'+b.key)
  assert.notEqual((await duplicate.exited)[0],0)
  assert.deepEqual(owner(b.key),before)
  b.send(6,'admission_receipt',{request_id:randomUUID()})
  assert.equal((await b.read(x=>x.id===6)).data,null)
  a.send(1,'bridget_status',{})
  const status=await a.read(x=>x.id===1)
  assert.ok(status.data,status.error)
  a.send(2,'bridget_send',{to:right,body:'Essai privé',id:randomUUID(),issued_at:Math.floor(Date.now()/1000),reply:false})
  const ack=await a.read(x=>x.id===2)
  assert.ok(['accepted','in_flight'].includes(ack.data?.status),JSON.stringify(ack).slice(0,320))
  console.log('Reçu immédiat',ack.data.status)
  const event=(await b.read(x=>x.incoming)).incoming
  assert.equal(event.body,'Essai privé')
  assert.equal(event.from,left)
  await b.close()
  const c=client('!'+b.key)
  assert.equal((await c.read(x=>x.ready)).ready,right)
  assert.deepEqual(owner(b.key),before)
  console.log('Double ouverture refusée, reçu absent et même instance après redémarrage vérifiés.')
  const replay=(await c.read(x=>x.incoming)).incoming
  assert.equal(replay.id,event.id)
  c.send(3,'deferred',{id:event.id})
  c.send(4,'bridget_stop',{})
  assert.equal((await c.read(x=>x.id===4)).code,'invalid_arguments')
  a.send(5,'bridget_ledger',{view:'messages',limit:5})
  const ledger=await a.read(x=>x.id===5)
  assert.ok(ledger.data,ledger.error)
  console.log('Deux présences, dépôt, reprise avant acquittement, refus et registre vérifiés.',Object.keys(ledger.data),Object.keys(ledger.data.messages?.[0]||{}))
  await c.close()
  const d=client('!'+b.key)
  assert.equal((await d.read(x=>x.ready)).ready,right)
  assert.equal((await d.read(x=>x.incoming)).incoming.id,event.id)
  d.send(7,'consumed',{id:event.id})
  d.send(8,'bridget_send',{to:left,id:randomUUID(),issued_at:1,body:'Refus attendu',intent:'interrupt'})
  assert.equal((await d.read(x=>x.id===8)).code,'invalid_arguments')
  await d.close()
  const stored=new DatabaseSync(join(env.BRIDGET_HOME,'desktop-inbox',b.key+'.sqlite'),{readOnly:true})
  try{assert.equal(stored.prepare('SELECT count(*) n FROM inbox WHERE id=?').get(event.id).n,0)}
  finally{stored.close()}
  console.log('Retour différé, reprise après fermeture, acquittement et refus d’une interruption vérifiés.')
  await a.close()
  execFileSync('/usr/bin/git',['init','-q',dir],{cwd:dir,env})
  const store=new Store(join(dir,'app.sqlite'))
  const project=store.project(dir)
  store.editProject(project.id,{settings:{bridget:true}})
  const bridge=new Bridge({store,binary:link,cli:bin,emit:()=>{},env})
  try {
    const boite=await bridge.attention(project,randomUUID())
    assert.deepEqual(boite,{rows:[],truncated:false})
    const rights=await bridge.rights(project)
    assert.ok(['same_project','root','none'].includes(rights.scope))
    assert.ok(Array.isArray(rights.editors))
    assert.equal(rights.pending,false)
    assert.equal(rights.record,null)
    assert.equal(Object.hasOwn(rights,'providers'),false)
    assert.equal(rights.mandate,null)
    await assert.rejects(bridge.authorize(project,{access:'read'}),/aucune autorisation|pas de mandat|pas encore le droit de lancer/)
    const authority=(await bridge.session(project)).address
    async function authorize(change,level){
      assert.ok(env.HOME===dir&&dir.startsWith('/private/tmp/desktop-')&&env.BRIDGET_HOME.startsWith(dir+'/'))
      const args=['delegate-grant',authority,'--cwd',dir,'--posture',change==='edit'?'development':'discovery',change==='revoke'?'--revoke':'--operator']
      const terminal=createRequire(import.meta.url)('node-pty').spawn(bin,args,{cwd:dir,env,cols:130,rows:30})
      let out=''
      terminal.onData(v=>{out+=v})
      const status=await new Promise(resolve=>terminal.onExit(resolve))
      assert.equal(status.exitCode,0,out.slice(0,480))
      const readback=await bridge.rights(project)
      assert.equal(readback.mandate,level,out.slice(0,480))
      if(level){
        assert.equal(readback.root,dir)
        await bridge.authorize(project,{access:'read'})
      }
    }
    await authorize('edit','edit')
    await bridge.authorize(project,{access:'edit'})
    await authorize('read','read')
    await assert.rejects(bridge.authorize(project,{access:'edit'}),/lecture seule/)
    await authorize('revoke',null)
    await assert.rejects(bridge.authorize(project,{access:'read'}),/aucune autorisation|pas de mandat|pas encore le droit de lancer/)
    console.log('Autorisation sur le dépôt temporaire, lecture, réduction et révocation vérifiées.')
    const target=client()
    const address=(await target.read(x=>x.ready)).ready
    // Une seconde fenêtre est un destinataire volontairement caché de l’annuaire.
    // Sur ce banc, vérifier son adresse réelle et la faire apparaître comme agent
    // de test. L’envoi et l’accusé passent par les deux vraies liaisons.
    const realDirectory=bridge.directory.bind(bridge)
    assert.ok(!(await realDirectory(project,true)).some(a=>a.address===address))
    bridge.directory=async p=>{
      const list=await bridge.read(p,['agents','--global','--json'])
      return list.filter(a=>a.agent_type==='operator'&&a.agent_id===address).map(a=>({address:a.agent_id,external:false}))
    }
    const f=store.newThread(store.agent(project.id,{name:'Réception',kind:'contact',address}).id)
    const actions=new Actions({store,bridge,workspace:{content:async()=>[]},emit:()=>{}})
    const key=randomUUID()
    await actions.send({thread:f.id,target:f.target,version:0,key,text:'Message depuis le bureau'})
    assert.equal(store.job(key).phase,'accepted',store.job(key).details.reason)
    const recv=(await target.read(x=>x.incoming)).incoming
    // Une présence de bureau ne publie pas d’outils. La commande accepte
    // sa fenêtre et indique précisément l'absence de source.
    await assert.rejects(bridge.journal(project,address,recv.id),error=>{
      assert.match(error.message,/journal de l’agent/)
      assert.match(error.cause.message,/journal_unavailable/)
      return true
    })
    await recordedJournal(bin,store,project,address,recv.id)
    target.send(101,'bridget_send',{to:recv.from,body:'Réponse du test',id:randomUUID(),issued_at:Math.floor(Date.now()/1000),in_reply_to:recv.id})
    const reply=await target.read(x=>x.id===101)
    assert.ok(['accepted','in_flight'].includes(reply.data?.status),JSON.stringify(reply))
    for(let i=0;i<60 && store.job(key).phase!=='finished';i++) await delay(50)
    assert.equal(store.thread(f.id).messages.at(-1).body,'Réponse du test')
    assert.equal(store.job(key).phase,'finished')
    await target.close()
    console.log('Saisie, adresse, envoi et réponse reliés à la base du bon fil.')
  } finally {bridge.close();store.close()}
}finally {
  await closeChildren()
  rmSync(dir,{recursive:true,force:true})
}

// Protocole public d’Attach. Le client et la validation de la fenêtre passent
// par la vraie commande. Seul le producteur du flux est une source déterministe.
async function recordedJournal(cli,store,project,address,ref){
  const home=realpathSync(mkdtempSync('/tmp/desktop-'))
  const {env}=isolated(home)
  const bridge=new Bridge({store,cli,env,emit:()=>{}})
  const windows=[]
  const server=createServer(socket=>{
    const send=data=>socket.write(JSON.stringify(data)+'\n')
    createInterface({input:socket}).on('line',line=>{
      const req=JSON.parse(line)
      if(req.type==='RoleHandshake')return send({type:'RoleAccepted',role:'attach'})
      const subscription_id='journal'
      windows.push(req.window)
      send({type:'Subscribed',subscription_id})
      if(req.window?.kind==='Tail'){
        for(const [seq,message_id] of [[11,ref],[12,randomUUID()]]){
          const entry={seq,message_id,event:'update',payload:{kind:'command',text:'git status'}}
          send({type:'JournalFragment',subscription_id,seq,offset:0,final:true,bytes:Buffer.from(JSON.stringify(entry)).toString('base64')})
        }
      }
      send({type:'SnapshotCaughtUp',subscription_id,through_seq:12})
    })
  })
  server.listen(join(env.BRIDGET_HOME,'bridget.sock'))
  try{
    await once(server,'listening')
    const excerpt=await bridge.journal(project,address,ref)
    assert.deepEqual(excerpt.events.map(e=>e.text),['git status'])
    assert.equal(excerpt.next,13)
    const next=await bridge.journal(project,address,ref,excerpt.next)
    assert.deepEqual(next.events,[])
    assert.deepEqual(windows,[{kind:'Tail',value:200},{kind:'Seq',value:13}])
    console.log('Commande journal vérifiée sur un flux local, lecture liée au message et reprise à la suite.')
  }finally{
    bridge.close()
    await new Promise(resolve=>server.close(resolve))
    rmSync(home,{recursive:true,force:true})
  }
}
