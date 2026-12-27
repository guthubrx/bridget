import {test} from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {Store} from '../main/store.mjs'
import {Actions} from '../main/actions.mjs'
import {SilenioClient} from '../main/silenio.mjs'
import {createMockSilenio} from './silenio-fixture.mjs'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

async function scenario(t){
  const dir=mkdtempSync(join(tmpdir(),'bridget-protege-'))
  const mock=createMockSilenio()
  const store=new Store(':memory:')
  await mock.start()
  t.after(async()=>{store.close();await mock.stop();rmSync(dir,{recursive:true,force:true})})
  const silenio=new SilenioClient({dir,store,socketPath:mock.socketPath})
  await silenio.setKey(mock.apiKey)
  const p=store.project('/tmp/original-interdit')
  store.editProject(p.id,{settings:{bridget:true}})
  const a=store.agent(p.id,{name:'Réunion',kind:'contact',address:randomUUID()})
  const f=store.newThread(a.id)
  const lab=store.ensureLabelPath(['Protégé'])
  store.setAgentLabels({agents:[a.id],add:[lab.id],manual:true})
  const scope='label:'+lab.id
  store.setSilenioScope(scope,{enabled:true,mode:'jetons'})
  const text='Prépare le compte rendu pour Jean Dupont.'
  store.draft(f.id,0,{text,files:[{id:randomUUID(),name:'Original privé.txt',mime:'text/plain',size:24}]})
  const q={model:'sonnet',key:randomUUID(),thread:f.id,target:a.id,version:1}
  const out=[],blocked=[]
  const trip=()=>{blocked.push(true);throw Error('agent interdit')}
  const workspace={deliverParts:trip,content:async(_p,files,local,opts)=>{
    assert.equal(files.length,1);assert.equal(opts.masked,true)
    return [{name:files[0].name,text:'Jean Dupont chez Acme Corp.'}]
  }}
  const actions=new Actions({store,silenio,workspace,bridge:{call:trip,directory:trip},local:{active:new Map()},emit:()=>{}})
  actions.protectedReply=async input=>{out.push(input);return 'Réponse pour [PERSONNE_1].'}
  return {actions,q,out,store,silenio,workspace,scope,blocked}
}

test('la réponse directe reçoit exactement le texte relu, sans nom de fichier ni accès à l’agent',async t=>{
  const {actions,q,out,store,blocked}=await scenario(t)
  const preview=await actions.previewProtected(q)
  assert.equal(out.length,0)
  assert.match(preview.text,/PERSONNE_1/)
  assert.match(preview.text,/ORGANISATION_1/)
  assert.doesNotMatch(preview.text,/Dupont|Acme|Original privé|original-interdit/)
  const receipt=await actions.sendProtected({...q,ticket:preview.ticket,text:'injection'})
  await actions.running.get(q.key)
  assert.equal(receipt.key,q.key)
  assert.deepEqual(out,[preview.text]);assert.deepEqual(blocked,[])
  assert.match(store.one("SELECT body FROM messages WHERE role='assistant'").body,/Jean Dupont/)
  await assert.rejects(actions.sendProtected({...q,ticket:preview.ticket}))
  assert.equal(out.length,1)
})

test('brouillon, fil ou protection modifiés invalident l’aperçu sans envoi',async t=>{
  for(const change of ['draft','thread','policy','ticket']){
    const {actions,q,store,out,scope}=await scenario(t)
    const preview=await actions.previewProtected(q)
    if(change==='draft')store.draft(q.thread,1,{text:'Autre',files:[]})
    if(change==='thread')q.thread=randomUUID()
    if(change==='policy')store.setSilenioScope(scope,{enabled:false})
    await assert.rejects(actions.sendProtected({...q,ticket:change==='ticket'?randomUUID():preview.ticket}))
    assert.equal(out.length,0);assert.equal(store.job(q.key),undefined)
  }
})

test('ni pièce brute, ni défaut du masqueur, ni secret ne déclenchent un envoi de secours',async t=>{
  const {actions,q,workspace,silenio,store,out,blocked}=await scenario(t)
  const content=workspace.content
  for(const part of [{source:{path:'/original'}},{reference:{}},{text:'password=mot-test-1234'}]){
    workspace.content=async()=>[part]
    await assert.rejects(actions.previewProtected(q))
  }
  workspace.content=content
  for(const answer of [{protected:false,text:'original'},{protected:true,text:''},{protected:true,text:'original',mode:'jetons',reversible:true}]){
    silenio.maskForThread=async()=>answer
    await assert.rejects(actions.previewProtected(q))
  }
  assert.equal(out.length,0);assert.deepEqual(blocked,[])
  assert.equal(store.job(q.key),undefined)
})

test('biffure définitive avec une ancienne table, aucune restitution ni appel à un agent',async t=>{
  const {actions,q,store,scope,out,silenio,blocked}=await scenario(t)
  await actions.previewProtected(q)
  store.setSilenioScope(scope,{enabled:true,mode:'biffure'})
  const preview=await actions.previewProtected(q)
  assert.equal(preview.reversible,false)
  assert.match(preview.text,/BIFFE/)
  let restored=false
  silenio.restoreForThread=async()=>{restored=true;throw Error()}
  await actions.sendProtected({...q,model:'opus',ticket:preview.ticket})
  await actions.running.get(q.key)
  await actions.restoreThreadPending(q.thread)
  assert.equal(restored,false)
  assert.equal(store.job(q.key).phase,'finished')
  assert.equal(store.must('messages',store.job(q.key).result).meta.protectedModel,'Opus')
  assert.deepEqual(out,[preview.text]);assert.deepEqual(blocked,[])
})

test('oubli de la table, délai ou modèle non autorisé empêchent le départ',async t=>{
  for(const reason of ['forget','expired','model','key']){
    const {actions,q,store,out,silenio}=await scenario(t)
    const {ticket}=await actions.previewProtected(q)
    if(reason==='forget')await silenio.forgetThread(q.thread)
    if(reason==='expired')actions.previews.get(ticket).expires=0
    if(reason==='model')q.model='--resume'
    if(reason==='key')await silenio.clearKey()
    await assert.rejects(actions.sendProtected({...q,ticket}))
    assert.equal(store.job(q.key),undefined)
    assert.equal(out.length,0)
  }
})

test('les références de fichier ne sont jamais interprétées par le client externe',async t=>{
  const {actions,q,workspace,out}=await scenario(t)
  for(const text of ['@note.txt','file:///original','/Users/test/original','~/Documents/fichier']){
    workspace.content=async()=>[{text}]
    await assert.rejects(actions.previewProtected(q))
  }
  assert.deepEqual(out,[])
})

test('interruption et changement des listes pendant la connexion ne provoquent aucun envoi de secours',async t=>{
  for(const stop of [false,true]){
    const {actions,q,store,scope,out,blocked}=await scenario(t)
    const {ticket}=await actions.previewProtected(q)
    actions.protectedReply=async(text,signal,check)=>{
      if(stop)actions.local.active.get(q.key).abort()
      else store.setSilenioScope(scope,{enabled:true,mode:'jetons',listMode:'custom',dictionaries:['autre']})
      signal.throwIfAborted()
      check()
      out.push(text)
    }
    await actions.sendProtected({...q,ticket})
    await actions.running.get(q.key)
    assert.equal(store.job(q.key).phase,stop?'cancelled':'failed')
    assert.deepEqual(out,[]);assert.deepEqual(blocked,[])
    assert.equal(actions.local.active.size,0)
  }
})

test('le client sans outil refuse un compte rendu de session incohérent',async()=>{
  const {readProtectedResult,protectedArgs}=await import('../main/protected-reply.mjs')
  const args=protectedArgs('haiku')
  assert.equal(args[args.indexOf('--tools')+1],'')
  assert.equal(args[args.indexOf('--mcp-config')+1],'{"mcpServers":{}}')
  for(const option of ['--safe-mode','--restricted','--strict-mcp-config','--no-session-persistence','--disable-slash-commands'])assert.ok(args.includes(option))
  const init={type:'system',subtype:'init',model:'claude-haiku-test',tools:[],mcp_servers:[],skills:[]}
  const result={type:'result',subtype:'success',is_error:false,num_turns:1,result:'texte'}
  const read=(...rows)=>readProtectedResult(rows.map(row=>JSON.stringify(row)).join('\n'),'haiku')
  assert.equal(read(init,result),'texte')
  for(const change of [{tools:['Read']},{mcp_servers:['s']},{skills:['s']},{model:'claude-sonnet'},{tools:null}]){
    assert.throws(()=>read({...init,...change},result))
  }
  assert.throws(()=>read(init,{type:'assistant',message:{content:[{type:'tool_use'}]}},result))
  assert.throws(()=>read(init,{...result,num_turns:2}))
  assert.throws(()=>read(result))
})
