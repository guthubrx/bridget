import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, mkdirSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { Store, isTerminalSpace } from '../main/store.mjs'
import { Bridge } from '../main/bridge.mjs'
import { contactHistory } from '../main/contact-history.mjs'
import { desktopService } from '../main/service.mjs'

function makeEnv(){
  const dir=mkdtempSync(join(tmpdir(),'bridget-terminaux-381-'))
  const projDir=join(dir,'projet-a')
  mkdirSync(projDir,{recursive:true})
  return {dir,projDir,cleanup:()=>rmSync(dir,{recursive:true,force:true})}
}

test('US1 & US2 : ensureTerminalSpace cree un espace prive 0700 et refuse les agents auto (US4)',()=>{
  const {dir,projDir,cleanup}=makeEnv()
  try{
    const s=new Store(join(dir,'desktop.db'))
    const spaceRoot=join(dir,'terminaux')
    const space=s.ensureTerminalSpace(spaceRoot)
    assert.equal(space.name,'Terminaux')
    assert.equal(isTerminalSpace(space),true)
    assert.equal(space.settings.bridget,true)
    assert.equal(space.settings.readOnly,true)
    assert.equal(statSync(spaceRoot).mode&0o077,0,'dossier Terminaux doit etre en mode 0700')
    // Idempotent
    const same=s.ensureTerminalSpace(spaceRoot)
    assert.equal(same.id,space.id)
    // US4 : un agent auto/local est refuse dans l'espace Terminaux
    assert.throws(()=>s.agent(space.id,{name:'Interdit',kind:'auto'}),/espace Terminaux/)
    assert.throws(()=>s.agent(space.id,{name:'LocalInterdit',kind:'local'}),/espace Terminaux/)
    // Un contact CLI avec UUID est accepte
    const addr=randomUUID()
    const c=s.agent(space.id,{name:'Mon codex',kind:'contact',address:addr})
    assert.equal(c.project,space.id)
    assert.equal(c.address,addr)
    // US3 : deplacement depuis Terminaux vers un vrai projet conserve fil, messages et jobs
    const target=s.project(projDir,projDir,'Projet A')
    const f=s.newThread(c.id,'Discussion CLI')
    const msg=s.message(f.id,'user','Salut terminal')
    s.run("INSERT INTO jobs(key,thread,project,kind,phase,payload,started,ended) VALUES(?,?,?,?,?,?,?,?)",
      randomUUID(),f.id,space.id,'message','delivered','{}',Date.now(),Date.now())
    const moved=s.attachTerminal(target.id,{address:addr,name:'Mon codex'})
    assert.equal(moved.id,c.id)
    assert.equal(moved.project,target.id)
    const threadAfter=s.getThread(f.id)
    assert.equal(threadAfter.project,target.id)
    const msgsAfter=s.all('SELECT id,body FROM messages WHERE thread=?',f.id)
    assert.equal(msgsAfter.length,1)
    assert.equal(msgsAfter[0].id,msg)
    assert.equal(msgsAfter[0].body,'Salut terminal')
    const jobsAfter=s.all('SELECT project FROM jobs WHERE thread=?',f.id)
    assert.equal(jobsAfter.length,1)
    assert.equal(jobsAfter[0].project,target.id)
    s.db.close()
  }finally{cleanup()}
})

test('US2 : bridge.directory et contactHistory fonctionnent pour terminaux locaux hors projet et distants dans Terminaux',async()=>{
  const {dir,cleanup}=makeEnv()
  try{
    const s=new Store(join(dir,'desktop.db'))
    const space=s.ensureTerminalSpace(join(dir,'terminaux'))
    const remoteAddr=randomUUID()
    const card=s.agent(space.id,{name:'Codex Cartae',kind:'contact',address:remoteAddr})
    const b=new Bridge({store:s,binary:'/bin/true',cli:'/bin/true',emit:()=>{}})
    const roster=[{
      agent_id:remoteAddr,
      display_name:'Codex Cartae',
      host:'cartae',
      mode:'cli',
      agent_type:'codex',
      transport:'codex_app_server',
      state:'connected',
      connection_id:'conn-remote-1',
      communication_project:{host:'cartae',root:'/home/moi/autre-repo'}
    }]
    b.rosterRows=async()=>roster
    b.read=async(_p,args)=>{
      if(args[0]==='task'&&args[1]==='history')return {agent:remoteAddr,unassigned:true}
      if(args[0]==='journal')return {
        agent:remoteAddr,
        complete:true,
        next_seq:3,
        through_seq:2,
        entries:[
          {seq:1,ts:1798800000,session_id:'sess-1',event:'turn_start',payload:{from:'human',body:'Analyse ce bug'}},
          {seq:2,ts:1798800005,session_id:'sess-1',event:'update',payload:{kind:'text',content:'Voici le diagnostic.'}}
        ]
      }
      return {}
    }

    // 1. bridge.directory resout le terminal distant avec external=false (pas de cross_project_reason)
    const dirRows=await b.directory(space,true,0,remoteAddr)
    const hit=dirRows.find(r=>r.address===remoteAddr)
    assert.ok(hit,'le terminal distant doit etre resolu dans l espace Terminaux')
    assert.equal(hit.external,false)
    assert.equal(hit.terminalCli,true)
    assert.equal(hit.host,'cartae')

    // 2. contactHistory lit son journal en direct malgre un dossier distant hors projet
    const page=await contactHistory(b,space,{contact:card.id,from:1},()=>({}))
    assert.equal(page.unavailable,undefined)
    assert.equal(page.events.length,2)
    assert.equal(page.events[0].text,'Analyse ce bug')
    assert.equal(page.events[1].text,'Voici le diagnostic.')
    s.db.close()
  }finally{cleanup()}
})

test('US1 & US2 : service.agent autoPlace ouvre un terminal connu dans son projet et un terminal hors projet dans Terminaux sans modale',async()=>{
  const {dir,projDir,cleanup}=makeEnv()
  try{
    const svc=desktopService({dir,binary:'/bin/true',cli:'/bin/true',emit:()=>{},pick:async()=>null,confirm:async()=>true,isClosing:()=>false})
    const known=svc.store.project(projDir,projDir,'Projet A')
    svc.store.editProject(known.id,{settings:{bridget:true}})

    const addrKnown=randomUUID()
    const addrFree=randomUUID()
    const liveRows=[
      {address:addrKnown,name:'Claude Projet A',host:'monordinateur',busy:false,project:known.id},
      {address:addrFree,name:'Codex Cartae',host:'cartae',busy:true,project:null}
    ]
    svc.bridge.terminalNames=async()=>liveRows

    // US1 : projet deja connu -> rattache automatiquement au projet A
    const a1=await svc.commands.agent({project:null,data:{kind:'contact',address:addrKnown,name:'Claude Projet A',terminalHost:'monordinateur',terminalAttach:true,autoPlace:true}})
    assert.equal(a1.project,known.id)
    assert.equal(a1.address,addrKnown)

    // US2 : projet inconnu / distant -> cree/reutilise l'espace Terminaux
    const a2=await svc.commands.agent({project:null,data:{kind:'contact',address:addrFree,name:'Codex Cartae',terminalHost:'cartae',terminalAttach:true,autoPlace:true}})
    const space=svc.store.one('SELECT * FROM projects WHERE id=?',a2.project)
    assert.equal(isTerminalSpace(space),true)
    assert.equal(space.name,'Terminaux')
    assert.equal(a2.address,addrFree)

    // US3 : classement ulterieur explicite depuis Terminaux vers Projet A
    const moved=await svc.commands.agent({project:known.id,data:{kind:'contact',address:addrFree,name:'Codex Cartae',moveFromTerminalSpace:true,activate:true}})
    assert.equal(moved.id,a2.id)
    assert.equal(moved.project,known.id)

    await svc.close()
  }finally{cleanup()}
})
