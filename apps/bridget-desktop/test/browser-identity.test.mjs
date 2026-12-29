import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync,statSync,readFileSync,rmSync,existsSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { allowPilots } from '../main/browser-agent.mjs'
import { linkTo,relayRequest } from '../renderer/browser-link.mjs'

test('Le changement de tuile invalide une ouverture et une réponse en retard',async()=>{
  let finish
  const received=[]
  const a=linkTo('atelier',async(post,msg)=>{
    received.push(msg)
    if(msg.action==='open')return new Promise(resolve=>{finish=resolve})
  })
  const opening=a.open({mode:'shared'})
  a.close()
  const session=randomUUID()
  finish({post:'atelier',view:received[0].view,session})
  await assert.rejects(opening,/fermée/)
  assert.equal(received[1].action,'close')
  assert.equal(received[1].session,session)
  assert.equal(received[0].view,received[1].view)
  const b=linkTo('atelier',async(post,msg)=>({post,view:msg.view,session:msg.action==='open'?session:randomUUID()}))
  await b.open({})
  await assert.rejects(b.call('state'),/autre poste/)
  const c=linkTo('atelier',async(post,msg)=>({post:'ailleurs',view:msg.view,session}))
  await assert.rejects(c.open({}),/autre poste/)
  const d=linkTo('atelier',async post=>({post,view:randomUUID(),apps:[]}))
  await assert.rejects(d.list(),/autre poste/)
  for(const action of ['open','list','close','step','control','capture','disconnect','events','admin'])
    assert.throws(()=>relayRequest({action}))
  for(const action of ['resource','write','end','socket']){
    const q=relayRequest({action,path:'/',post:'autre',view:'secret',_expectedStation:'autre',session:'autre'})
    for(const key of ['action','_expectedStation','view','post','session'])assert.equal(Object.hasOwn(q,key),false)
  }
})

test('Un pilote est identifié par le processus de la connexion, la commande ne suffit pas',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'br-p-'))
  const home=process.env.HOME
  process.env.HOME=dir
  let host,image
  t.after(()=>{
    host?.close()
    if(image)assert.equal(existsSync(image),false)
    process.env.HOME=home
    rmSync(dir,{recursive:true,force:true})
  })
  const calls=[]
  const actor=randomUUID(),command=randomUUID()
  host=await allowPilots({id:'poste',folder:join(dir,'.cache/bridget-bureau'),navigation:{
    pilot:(a,body)=>{
      assert.equal(a,actor);assert.equal(body.command,command)
      calls.push(body.kind)
      if(body.kind==='capture')return {jpeg:'/9j/AA=='}
      return {next:calls.length+1,controls:[]}
    }}})
  assert.ok(host)
  const setup=[
    'from pathlib import Path','import sys, os, json, socket',
    'home=Path.home()','assert home==Path(sys.argv[1])',
    'program=home/".local/bin/bridget"',
    'program.parent.mkdir(mode=0o700,parents=True,exist_ok=True)',
    'program.unlink(missing_ok=True)',
    'source=Path("main/browser-owner.py").read_text()',
    'exec(source[:source.index("def caller()")])',
    'if sys.argv[2]=="valide": program.symlink_to(program_of(os.getpid()).resolve())',
    'if sys.argv[2]=="tiers": program.symlink_to("/bin/sh")',
    's=socket.socket(socket.AF_UNIX,socket.SOCK_STREAM)',
    's.connect(str(home/".cache/bridget-bureau/navigation.sock"))',
    's.sendall(sys.argv[3].encode()+b"\\n")',
    'print(s.makefile().readline())'
  ].join('\n')
  async function call(proof,kind,params={}){
    const body=JSON.stringify({actor,command,to:'poste',kind,...params})
    const {stdout}=await promisify(execFile)('/usr/bin/python3',['-I','-c',setup,dir,proof,body],
      {cwd:join(import.meta.dirname,'..'),timeout:8500,env:{HOME:dir,PATH:'/usr/bin:/bin'}})
    return JSON.parse(stdout)
  }
  assert.match((await call('absent','read')).error,/non confirmée/)
  assert.match((await call('tiers','read',{pid:process.pid})).error,/non confirmée/)
  assert.match((await call('valide','read',{actor:null})).error,/non confirmée/)
  assert.deepEqual(calls,[])
  const read=await call('valide','read')
  assert.deepEqual(read,{next:2,controls:[]})
  await call('valide','click',{x:100,y:55,serial:2})
  image=(await call('valide','capture')).image
  assert.equal(statSync(image).mode&0o777,0o600)
  assert.equal(readFileSync(image).toString('base64'),'/9j/AA==')
  assert.deepEqual(calls,['read','click','capture'])
})

test('la détection ignore les commandes hors projet et revérifie le processus avant publication',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'bridget-ports-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const program=String.raw`
from pathlib import Path
import sys
source=Path("main/browser-owner.py").read_text()
exec(source[:source.index("def read(query)")])
fixture=Path(sys.argv[1]).resolve()
root=fixture/"projet"
outside=fixture/"autre"
root.mkdir()
outside.mkdir()
def sockets(*flags):
    for pid in range(10,110):
        if "-iTCP" in flags:
            yield pid,"node","5","127.0.0.1:"+str(32000+pid)
        else:
            yield pid,"node","cwd",str(root if pid in (10,11,12) else HOME if pid==14 else outside)
def agent(pid):
    return pid in (13,14)
calls=[]
def identity(pid):
    return 1, (456 if pid==12 and pid in calls else 123)
def run(args,**kw):
    pid=int(args[3])
    calls.append(pid)
    return b"node --inspect server.js" if pid==11 else b"node server.js"
subprocess.check_output=run
rows=discover([str(root)])
print(json.dumps([calls,[(r["pid"],r["project"]) for r in rows]]))
`
  const {stdout}=await promisify(execFile)('/usr/bin/python3',['-I','-B','-S','-c',program,dir],
    {cwd:join(import.meta.dirname,'..'),timeout:5000})
  const [calls,rows]=JSON.parse(stdout)
  assert.equal(calls.length,4)
  assert.deepEqual(calls,[10,11,12,13])
  assert.deepEqual(rows,[[10,0],[13,-1]])
})
