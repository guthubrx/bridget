import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { Store } from '../main/store.mjs'
import { Bridge } from '../main/bridge.mjs'
import { refusalText } from '../main/workspace.mjs'
import { advisorMessage } from '../main/service.mjs'

test('le rôle de conseiller suit la session actuelle de chaque agent',async t=>{
  const s=new Store(':memory:')
  t.after(()=>s.close())
  const p=s.project('/projet')
  s.editProject(p.id,{settings:{bridget:true}})
  const contact=s.agent(p.id,{name:'Voix',kind:'contact',address:randomUUID()})
  const own=s.agent(p.id,{name:'Pilote',kind:'auto'})
  const fresh=s.agent(p.id,{name:'Neuf',kind:'auto'})
  const f=s.newThread(own.id,'Quai')
  const bridge=new Bridge({store:s,emit:()=>{}})
  assert.equal(bridge.addressOf(s.must('agents',contact.id)),contact.address)
  assert.equal(bridge.addressOf(s.must('agents',fresh.id)),null,'rien à nommer avant un premier travail')
  const [before,current]=[randomUUID(),randomUUID()]
  for(const [child,started] of [[before,10],[current,20]])
    s.run("INSERT INTO jobs(key,thread,project,kind,phase,payload,child,started,details) VALUES(?,?,?,'mission','finished',?,?,?,'{}')",randomUUID(),f.id,p.id,JSON.stringify({target:own.id}),child,started)
  assert.equal(bridge.addressOf(s.must('agents',own.id)),current)
  let answer={advisors:[{agent_id:current,scope:'all'},{agent_id:contact.address,scope:'project'},{agent_id:randomUUID(),scope:'all'},{agent_id:'x',scope:'all'}]}
  bridge.read=async(_p,args)=>{assert.deepEqual(args,['advisor','list','--json']);if(!answer)throw Error('commande inconnue');return answer}
  assert.deepEqual(await bridge.advisors(p),{[own.id]:'all',[contact.id]:'project'})
  answer={advisors:[{agent_id:before,scope:'all'}]}
  assert.deepEqual(await bridge.advisors(p),{})
  answer=null
  assert.equal(await bridge.advisors(p),null,'un service plus ancien ne propose pas ce rôle')
})
test('le transfert du mainteneur présente les deux titulaires et les révisions sans écriture',async t=>{
  const s=new Store(':memory:')
  t.after(()=>s.close())
  const p=s.project('/projet')
  s.editProject(p.id,{settings:{bridget:true}})
  const contact=s.agent(p.id,{name:'Nouveau mainteneur',kind:'contact',address:randomUUID()})
  const bridge=new Bridge({store:s,emit:()=>{}})
  const from=randomUUID(),role={role_id:'mainteneur-bridget'}
  const holder={display_name:'Ancien mainteneur',specialist:{agent_id:from,enabled:true,revision:4,grant:{revoked_at:null}},roles:[role]}
  const disabled={...holder,specialist:{agent_id:randomUUID(),enabled:false,revision:2,grant:{revoked_at:1}}}
  let target=null,holders=[disabled,holder]
  bridge.specialistRead=async(_p,request)=>{
    if(request.action==='search')return {status:'ok',data:{items:holders,next_cursor:null}}
    assert.deepEqual(request,{action:'get',specialist_agent_id:contact.address})
    if(!target)throw Object.assign(Error('Spécialiste absent'),{code:'specialist_not_found'})
    return {status:'ok',data:target}
  }
  assert.deepEqual(await bridge.maintainerTransfer(p,s.must('agents',contact.id)),{
    from,fromName:'Ancien mainteneur',to:contact.address,toName:'Nouveau mainteneur',generation:0,revision:4,targetRevision:0})
  target={specialist:{enabled:true,revision:2,grant:{revoked_at:null}},roles:[{role_id:'autre'}]}
  await assert.rejects(bridge.maintainerTransfer(p,s.must('agents',contact.id)),/autre mandat actif/)
  target=null
  holders=[holder,{...holder,specialist:{...holder.specialist,agent_id:randomUUID()}}]
  await assert.rejects(bridge.maintainerTransfer(p,s.must('agents',contact.id)),/unique mainteneur/)
})
test('un refus de nomination garde l’explication de Bridget',()=>{
  const refusal=JSON.stringify({version:1,status:'refused',code:'advisor_project_unknown',message:'Ouvrez-le dans son projet.'})
  // Le pseudo-terminal coupe les longues lignes et ajoute des retours chariot.
  assert.equal(refusalText('Entrée pour confirmer\r\n'+refusal.slice(0,40)+'\r\n'+refusal.slice(40)+'\r\n'),'Ouvrez-le dans son projet.')
  for(const other of ['','service injoignable','{"status":"granted","message":"x"}'])assert.equal(refusalText(other),'')
})

test('un refus écrit en toutes lettres est rendu tel quel, jamais l’invite',()=>{
  const ask='Entrée pour confirmer, Échap pour annuler.\r\n'
  assert.equal(refusalText(ask+'Mettez Bridget à jour sur ce poste, puis recommencez.\r\n'),'Mettez Bridget à jour sur ce poste, puis recommencez.')
  assert.equal(refusalText(ask),'')
  assert.equal(refusalText(ask+'bridget desktop-access : résultat non confirmé\r\n'),'')
})
test('l’avis de nomination porte la référence et la date exigées par la liaison',()=>{
  const to=randomUUID(),message=advisorMessage(to,'project')
  assert.deepEqual(Object.keys(message).sort(),['body','id','issued_at','reply','to'])
  assert.match(message.id,/^[0-9a-f-]{36}$/)
  assert.ok(Number.isSafeInteger(message.issued_at)&&message.issued_at>1.7e9&&message.issued_at<1e11,'en secondes')
  assert.match(message.body,/agents de ce projet/)
  assert.match(advisorMessage(to,'all').body,/tous les agents/)
})

test('une mission désigne son destinataire, même dans le fil d’un autre profil',async t=>{
  const s=new Store(':memory:'),p=s.project('/projet')
  t.after(()=>s.close())
  const owner=s.agent(p.id,{name:'Origine'}),other=s.agent(p.id,{name:'Relecture'})
  const f=s.newThread(owner.id),bridge=new Bridge({store:s})
  const first=randomUUID(),second=randomUUID()
  const record=(target,child,started,extra={})=>s.run(
    "INSERT INTO jobs(key,thread,project,kind,phase,payload,child,started,details) VALUES(?,?,?,'mission','finished',?,?,?,'{}')",
    randomUUID(),f.id,p.id,JSON.stringify({target,...extra}),child,started)
  record(owner.id,first,1)
  record(other.id,second,2)
  assert.equal(bridge.addressOf(owner),first)
  assert.equal(bridge.addressOf(other),second)
  bridge.read=async()=>({advisors:[{agent_id:second,scope:'project'}]})
  assert.deepEqual(await bridge.advisors(p),{[other.id]:'project'})
  record(owner.id,randomUUID(),3,{transferred:true})
  record(undefined,randomUUID(),4)
  assert.equal(bridge.addressOf(owner),first)
  record(owner.id,second,5)
  assert.equal(bridge.addressOf(owner),null)
  assert.equal(bridge.addressOf(other),null)
  assert.deepEqual(await bridge.advisors(p),{})
})

function personalFixture(t){
  const s=new Store(':memory:')
  t.after(()=>s.close())
  const project=s.project('/projet')
  s.editProject(project.id,{settings:{bridget:true}})
  const p=s.must('projects',project.id)
  const owner=randomUUID()
  s.setPref('owner:'+p.identity,owner)
  const agent=s.agent(p.id,{kind:'auto',name:'Conseil'})
  const f=s.newThread(agent.id)
  const bridge=new Bridge({store:s,emit:()=>{}})
  const receipt={profile:agent.id,generation:0,address:randomUUID(),revision:1,archived:false}
  return {s,p,agent,f,bridge,receipt,owner}
}

test('la réservation d’une adresse personnelle ne confère aucun rôle et ne remplace jamais une session',async t=>{
  const {s,p,agent,f,bridge,receipt}=personalFixture(t)
  const calls=[]
  bridge.call=async(project,action,args,guard)=>{
    guard()
    assert.equal(project.id,p.id)
    assert.equal(action,'desktop_address')
    calls.push(args)
    return {...receipt}
  }
  assert.deepEqual(await bridge.personalAddress(p,agent.id,'reserve'),receipt)
  assert.equal(bridge.addressOf(agent),null)
  assert.equal(s.must('agents',agent.id).address,null)
  s.agent(p.id,{id:agent.id,name:'Conseil renommé'})
  assert.deepEqual(await bridge.personalAddress(p,agent.id,'read'),receipt)
  assert.deepEqual(calls.map(c=>c.operation.action),['reserve','read'])
  const next=s.newThread(agent.id)
  s.editThread(f.id,{archived:true})
  await assert.rejects(bridge.personalAddress(p,agent.id,'archive'),/fil ouvert/)
  s.editThread(next.id,{archived:true})
  Object.assign(receipt,{archived:true,revision:2})
  assert.deepEqual(await bridge.personalAddress(p,agent.id,'archive'),receipt)
  assert.deepEqual(calls.at(-1).operation,{action:'archive',revision:1,address:receipt.address})
  s.editThread(f.id,{archived:false})
  Object.assign(receipt,{archived:false,revision:3})
  assert.deepEqual(await bridge.personalAddress(p,agent.id,'restore'),receipt)
  assert.deepEqual(calls.at(-1).operation,{action:'restore',revision:2,address:receipt.address})
})

test('une adresse personnelle refuse les réponses tardives, les substitutions et les transferts non attestés',async t=>{
  const {s,p,agent,bridge,receipt,owner}=personalFixture(t)
  const reserve=()=>bridge.personalAddress(p,agent.id,'reserve')
  bridge.call=async()=>receipt
  await reserve()
  for(const changes of [{address:owner},{address:randomUUID()},{generation:1},{profile:randomUUID()},{archived:true},{revision:0}]){
    bridge.call=async()=>({...receipt,...changes})
    await assert.rejects(reserve(),/adresse|rattachement/)
  }
  bridge.call=async()=>{
    s.setPref('owner:'+p.identity,randomUUID())
    return receipt
  }
  await assert.rejects(reserve(),/rattachement/)
  let writes=0
  bridge.call=async()=>{writes++;return receipt}
  await assert.rejects(reserve(),/rattachement/)
  s.setPref('owner:'+p.identity,owner)
  s.run("INSERT INTO custody(agent,generation,state,peer,move) VALUES(?,1,'active','poste','passation')",agent.id)
  await assert.rejects(reserve(),/rattachement/)
  assert.equal(writes,0)
})

test('le premier envoi et la réservation attendent le projet, la lecture du reçu passe immédiatement',async t=>{
  const {mkdtempSync,writeFileSync,rmSync}=await import('node:fs')
  const {tmpdir}=await import('node:os')
  const {join}=await import('node:path')
  const root=mkdtempSync(join(tmpdir(),'bridget-projet-'))
  const binary=join(root,'liaison')
  const s=new Store(':memory:'),b=new Bridge({store:s,binary})
  t.after(()=>{b.close();s.close();rmSync(root,{recursive:true,force:true})})
  const p=s.editProject(s.project(root).id,{settings:{bridget:true}})
  const a=s.agent(p.id,{kind:'auto',name:'Conseil'})
  writeFileSync(binary,'#!'+process.execPath+'\n'+`
    const out=v=>console.log(JSON.stringify(v))
    let open=false,checked=false
    require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
      if(!open){open=true;out({ready:'${randomUUID()}',projectCheck:true});return}
      const {id,action,args}=JSON.parse(line)
      if(action==='bridget_send'){
        if(!checked)return out({id,error:'Message transmis avant la confirmation du projet.'})
        out({id,data:{id:args.id,status:'in_flight'}})
      }else if(action==='desktop_address'){
        if(!checked)return out({id,error:'Adresse transmise avant la confirmation du projet.'})
        out({id,data:{profile:args.profile,generation:0,address:'${randomUUID()}',revision:1,archived:false}})
      }else{
        out({id,data:'reçu consulté'})
        checked=true
        out({projectChecked:true})
      }
    })\n`,{mode:0o700})
  await b.session(p)
  const pending=b.personalAddress(p,a.id,'reserve')
  const id=randomUUID()
  const send=b.call(p,'bridget_send',{id,to:randomUUID(),body:'Essai'})
  const [reservation,sent,read]=await Promise.all([pending,send,b.call(p,'admission_receipt',{request_id:randomUUID()})])
  assert.deepEqual(sent,{id,status:'in_flight'})
  assert.equal(read,'reçu consulté')
  assert.equal(reservation.profile,a.id)
})

test('un clone fermé avant le reçu retrouve sa réservation sans recréer l’adresse ni toucher au parent',async t=>{
  const {mkdtempSync,rmSync}=await import('node:fs')
  const {tmpdir}=await import('node:os')
  const {join}=await import('node:path')
  const dir=mkdtempSync(join(tmpdir(),'bridget-profils-')),file=join(dir,'bureau.db')
  let s=new Store(file)
  t.after(()=>{s.close();rmSync(dir,{recursive:true,force:true})})
  const p=s.editProject(s.project(dir).id,{settings:{bridget:true}})
  s.setPref('owner:'+p.identity,randomUUID())
  const f=s.startConversation({project:p.id})
  const anchor=Number(s.message(f.id,'assistant','Réponse',{time:Date.now()}))
  const clone=s.fork({thread:f.id,message:anchor})
  const remote=new Map(),calls=[]
  let lost=true
  function connect(){
    const b=new Bridge({store:s})
    b.call=async(_p,action,{profile,generation,operation},guard)=>{
      assert.equal(action,'desktop_address')
      guard()
      calls.push([profile,operation.action])
      if(!remote.has(profile)){
        assert.equal(operation.action,'reserve')
        remote.set(profile,{profile,generation,address:randomUUID(),revision:1,archived:false})
      }
      const record=remote.get(profile)
      if(profile===clone.agent&&lost){lost=false;throw Error('reçu perdu')}
      if(['archive','restore'].includes(operation.action)){
        assert.equal(operation.revision,record.revision)
        record.archived=operation.action==='archive'
        record.revision++
      }
      return {...record}
    }
    return b
  }
  let b=connect()
  await b.syncAddresses(p)
  assert.equal(remote.size,2)
  const address=remote.get(clone.agent).address
  assert.notEqual(address,remote.get(f.agent).address)
  s.close()
  s=new Store(file)
  b=connect()
  await b.syncAddresses(p)
  assert.equal(s.pref('personalAddress:'+clone.agent).receipt.address,address)
  assert.equal(calls.filter(([id,action])=>id===f.agent&&action==='reserve').length,1)
  const packet={...remote.get(clone.agent),sender:randomUUID(),delivery:randomUUID(),reference:'avis',body:'Document prêt'}
  assert.deepEqual(b.receivePersonal(p,packet),{thread:clone.id,inserted:true})
  s.close()
  s=new Store(file)
  b=connect()
  assert.deepEqual(b.receivePersonal(p,packet),{thread:clone.id,inserted:false})
  assert.equal(s.one("SELECT count(*) AS n FROM messages WHERE body='Document prêt'").n,1)
  assert.equal(s.one("SELECT count(*) AS n FROM messages WHERE body='Document prêt' AND thread=?",f.id).n,0)
  s.editThread(clone.id,{archived:true})
  await b.syncAddresses(p)
  assert.equal(remote.get(clone.agent).archived,true)
  assert.equal(remote.get(f.agent).archived,false)
  s.editThread(clone.id,{archived:false})
  await b.syncAddresses(p)
  assert.deepEqual(remote.get(clone.agent),{profile:clone.agent,generation:0,address,revision:3,archived:false})
  const count=calls.length
  await b.syncAddresses(p)
  assert.equal(calls.length,count)
})

test('un archivage pendant une réservation attend sa preuve puis réconcilie le dernier état',async t=>{
  const {s,p,agent,f,bridge,receipt}=personalFixture(t)
  const {resolve, promise}=Promise.withResolvers()
  const calls=[]
  bridge.call=async(_p,_action,{operation},guard)=>{
    guard()
    calls.push(operation.action)
    if(calls.length===1)await promise
    return operation.action==='archive'?{...receipt,revision:2,archived:true}:receipt
  }
  const first=bridge.syncAddresses(p)
  s.editThread(f.id,{archived:true})
  const last=bridge.syncAddresses(p)
  resolve()
  await Promise.all([first,last])
  assert.equal(s.pref('personalAddress:'+agent.id,null)?.receipt.archived,true)
  assert.equal(calls.filter(action=>action==='archive').length,1)
  assert.equal(s.one('SELECT profile FROM profile_address_changes'),undefined)
})

test('une remise personnelle interrompue garde un seul reçu, même si deux auteurs réutilisent leur référence',async t=>{
  const {s,p,f,agent,bridge,receipt}=personalFixture(t)
  bridge.call=async()=>receipt
  await bridge.syncAddresses(p)
  const packet={...receipt,delivery:randomUUID(),sender:randomUUID(),reference:'même-référence',body:'Question du pilote'}
  const accept=data=>bridge.receivePersonal(p,data)
  const count=()=>s.one('SELECT count(*) AS n FROM incoming').n
  const write=s.message
  s.message=()=>{throw Error('Écriture interrompue')}
  assert.throws(()=>accept(packet),/Écriture interrompue/)
  assert.equal(count(),0)
  s.message=write
  assert.deepEqual(accept(packet),{thread:f.id,inserted:true})
  assert.deepEqual(accept(packet),{thread:f.id,inserted:false})
  for(const delta of [{body:'autre'}, {sender:randomUUID()}, {reference:'autre'}])
    assert.throws(()=>accept({...packet,...delta}))
  assert.equal(count(),1)
  assert.equal(accept({...packet,delivery:randomUUID(),sender:randomUUID()}).inserted,true)
  assert.equal(count(),2)
  assert.equal(s.one('SELECT count(*) AS n FROM messages WHERE thread=?',f.id).n,2)
  assert.equal(s.one('SELECT count(*) AS n FROM jobs').n,0)
  assert.equal(s.must('agents',agent.id).kind,'auto')
  assert.deepEqual(s.contextHistory(f,agent.id,10,true),[],'Le courrier d’un tiers ne devient pas une réponse de l’agent dans un clone.')
})

test('aucune réception personnelle sur une adresse retirée, transférée, ambiguë ou liée à un autre projet',async t=>{
  const {s,p,agent,f,bridge,receipt}=personalFixture(t)
  bridge.call=async()=>receipt
  await bridge.syncAddresses(p)
  const packet={...receipt,delivery:randomUUID(),sender:randomUUID(),reference:'message',body:'Question du pilote'}
  for(const delta of [{profile:randomUUID()},{address:randomUUID()},{revision:2},{generation:1},{archived:true}])
    assert.throws(()=>bridge.receivePersonal(p,{...packet,...delta}),/destinataire/)
  assert.throws(()=>bridge.receivePersonal({...p,root:'/autre'},packet),/destinataire/)
  const second=s.newThread(agent.id)
  await bridge.syncAddresses(p)
  assert.throws(()=>bridge.receivePersonal(p,packet),/destinataire/)
  s.editThread(second.id,{archived:true})
  await bridge.syncAddresses(p)
  s.editThread(f.id,{archived:true})
  assert.throws(()=>bridge.receivePersonal(p,packet),/destinataire/)
  s.editThread(f.id,{archived:false})
  await bridge.syncAddresses(p)
  s.run("INSERT INTO custody VALUES(?,1,'active','','')",agent.id)
  assert.throws(()=>bridge.receivePersonal(p,packet),/destinataire/)
  assert.equal(s.one('SELECT count(*) AS n FROM incoming').n,0)
})

test('une confirmation perdue ne duplique pas la remise et un changement de titulaire bloque le départ',async t=>{
  const {s,p,f,agent,bridge,receipt}=personalFixture(t)
  bridge.call=async()=>receipt
  await bridge.syncAddresses(p)
  const packet={delivery:randomUUID(),sender:randomUUID(),reference:'avis',body:'Document prêt'}
  let deposits=0,confirmations=0
  bridge.emit=()=>deposits++
  bridge.call=async(_p,name,{operation},guard)=>{
    guard()
    assert.equal(name,'desktop_address')
    assert.equal(operation.address,receipt.address)
    if(operation.action==='collect')return {...receipt,packet}
    assert.equal(operation.action,'confirm')
    assert.equal(operation.delivery,packet.delivery)
    assert.equal(s.one('SELECT count(*) AS n FROM incoming WHERE thread=?',f.id).n,1)
    if(++confirmations===1)throw Error('Coupure après dépôt')
    return {...receipt,confirmed:packet.delivery}
  }
  await assert.rejects(bridge.collectPersonal(p,agent.id),/Coupure après dépôt/)
  assert.equal(await bridge.collectPersonal(p,agent.id),true)
  assert.equal(deposits,1)
  assert.equal(confirmations,2)
  assert.equal(s.one('SELECT count(*) AS n FROM messages WHERE thread=?',f.id).n,1)
  bridge.call=async(_p,_name,_q,guard)=>{
    s.setPref('owner:'+p.identity,randomUUID())
    guard()
    assert.fail()
  }
  await assert.rejects(bridge.collectPersonal(p,agent.id),/destinataire/)
})

test('deux signaux simultanés relisent les profils prêts, sans bloquer le second derrière un refus',async t=>{
  const {s,p,f,agent,bridge,receipt,owner}=personalFixture(t)
  const hidden="00000000-0000-4000-8000-000000000001",seen=[],pending=Promise.withResolvers()
  bridge.call=async()=>receipt
  await bridge.syncAddresses(p)
  let calls=0
  bridge.call=async(_p,name,{operation,profile},guard)=>{
    guard()
    assert.equal(name,'desktop_address')
    assert.equal(profile,owner)
    assert.equal(operation.action,'pending')
    if(++calls===1)await pending.promise
    return {profiles:[hidden,agent.id],more:false}
  }
  bridge.collectPersonal=async(_p,profile)=>{
    seen.push(profile)
    if(profile===hidden)throw Error('Profil indisponible')
    return false
  }
  const link={address:owner,project:p,closed:false}
  bridge.links.set(p.identity,link)
  const one=bridge.collectPending(p,link)
  const two=bridge.collectPending(p,link)
  pending.resolve()
  await Promise.all([one,two])
  assert.equal(calls,2)
  assert.deepEqual(seen,[hidden,agent.id,hidden,agent.id])
  assert.equal(s.getThread(f.id).agent,agent.id)
  link.closed=true
  await bridge.collectPending(p,link)
  assert.equal(calls,2)
})

test('un Bureau antérieur ne rattache que ses profils durables attestés, une seule fois',async t=>{
  const {mkdtempSync,rmSync}=await import('node:fs')
  const {tmpdir}=await import('node:os')
  const {join}=await import('node:path')
  const dir=mkdtempSync(join(tmpdir(),'bridget-migration-')),file=join(dir,'bureau.db')
  let s=new Store(file)
  t.after(()=>{s.close();rmSync(dir,{recursive:true,force:true})})
  const p=s.editProject(s.project(dir).id,{settings:{bridget:true}})
  s.setPref('owner:'+p.identity,randomUUID())
  const a=s.startConversation({project:p.id})
  const b=s.fork({thread:a.id,message:Number(s.message(a.id,'assistant','Réponse'))})
  const archived=s.startConversation({project:p.id})
  s.editThread(archived.id,{archived:true})
  const moved=s.startConversation({project:p.id})
  s.run("INSERT INTO custody VALUES(?,2,'retired','autre','passation')",moved.agent)
  const tmp=s.agent(p.id,{kind:'auto',lifetime:'temporary',name:'Temporaire'})
  s.newThread(tmp.id)
  const other=s.project(join(dir,'autre'))
  s.startConversation({project:other.id})
  s.run('DELETE FROM profile_address_changes')
  s.close()
  s=new Store(file)
  const expected=[a.agent,b.agent].sort()
  const pending=()=>s.all('SELECT profile FROM profile_address_changes ORDER BY profile').map(r=>r.profile)
  assert.deepEqual(pending(),expected)
  const bridge=new Bridge({store:s})
  const calls=[]
  bridge.call=async(_p,name,{profile,generation,operation},guard)=>{
    guard()
    if(operation.action==='publish_contact')return {profile,generation,revision:1,archived:false,address:operation.address}
    assert.equal(operation.action,'reserve')
    calls.push(profile)
    return {profile,generation,revision:1,archived:false,address:randomUUID()}
  }
  await bridge.syncAddresses(p)
  assert.deepEqual(calls.sort(),expected)
  assert.deepEqual(pending(),[])
  s.close()
  s=new Store(file)
  assert.deepEqual(pending(),[])
  s.agent(p.id,{id:tmp.id,lifetime:'persistent'})
  assert.deepEqual(pending(),[tmp.id])
})

test('une remise différée reste à vérifier sans nouveau signal ni boucle de lecture',async t=>{
  const {p,agent,bridge,receipt,owner}=personalFixture(t)
  bridge.call=async()=>receipt
  await bridge.syncAddresses(p)
  const link={address:owner,project:p,closed:false}
  bridge.links.set(p.identity,link)
  let calls=0,reads=0,remaining=true
  bridge.call=async(_p,name,{operation},guard)=>{
    guard()
    assert.equal(operation.action,'pending')
    calls++
    return {profiles:remaining?[agent.id]:[],more:false}
  }
  bridge.collectPersonal=async()=>{
    if(++reads===1)return false
    remaining=false
    return true
  }
  const start=Date.now()
  await bridge.collectPending(p,link)
  assert.equal(calls,1)
  assert.ok(link.mailRetry>=start+2000)
  assert.equal(link.mailIssue,undefined)
  await bridge.collectPending(p,link)
  assert.equal(calls,3)
  assert.equal(reads,2)
  assert.equal(link.mailRetry,0)
})

test('la boîte accepte les avis seulement avec un fil personnel unique et un profil durable',async t=>{
  const {s,p,agent,f,bridge,receipt}=personalFixture(t)
  const other=s.agent(p.id,{kind:'contact',name:'Relais',address:randomUUID()})
  let current=receipt
  bridge.call=async(_p,name,{profile,operation},guard)=>{
    guard()
    assert.equal(profile,agent.id)
    if(['archive','restore'].includes(operation.action)){
      assert.equal(operation.revision,current.revision)
      current={...current,revision:current.revision+1,archived:operation.action==='archive'}
    }
    return current
  }
  async function check(archived,revision){
    await bridge.syncAddresses(p)
    assert.equal(current.archived,archived)
    assert.equal(current.revision,revision)
    assert.equal(current.address,receipt.address)
    assert.equal(s.one('SELECT profile FROM profile_address_changes'),undefined)
  }
  await check(false,1)
  s.changeTarget(f.id,other.id)
  await check(true,2)
  s.changeTarget(f.id,agent.id)
  await check(false,3)
  const duplicate=s.newThread(agent.id)
  await check(true,4)
  s.editThread(duplicate.id,{archived:true})
  await check(false,5)
  s.agent(p.id,{id:agent.id,lifetime:'temporary'})
  await check(true,6)
  s.agent(p.id,{id:agent.id,lifetime:'persistent'})
  await check(false,7)
})

test('une remise différée sur un dossier isolé reprend sur la liaison vérifiée de ce dossier',async t=>{
  const {s,p,bridge,owner}=personalFixture(t)
  const other=s.project('/copie-du-projet',p.common)
  const second=s.editProject(other.id,{settings:{bridget:true}})
  assert.equal(p.identity,second.identity)
  const link={address:owner,project:second,closed:false,mailRetry:1}
  bridge.links.set(p.identity,link)
  const calls=[]
  bridge.session=async()=>assert.fail('Aucun changement de liaison attendu')
  bridge.collectPending=async(project,caller)=>calls.push([project.id,caller===link])
  bridge.resumeInboxes([p,second])
  assert.deepEqual(calls,[[second.id,true]])
  bridge.resumeInboxes([p])
  link.mailWork=Promise.resolve()
  bridge.resumeInboxes([p,second])
  assert.equal(calls.length,1)
  link.mailWork=null
  link.mailRetry=Date.now()+60000
  bridge.resumeInboxes([second,p])
  assert.equal(calls.length,1)
})

test('une autorisation de réveil reste personnelle, bornée et à usage unique',async t=>{
  const {approvePersonalWake,admitPersonalWake}=await import('../main/personal-wake.mjs')
  const {s,p,f,bridge,receipt}=personalFixture(t)
  bridge.call=async()=>receipt
  await bridge.syncAddresses(p)
  bridge.authorize=async()=>({scope:'project',root:p.root,mandate:'read'})
  const due=2_000_000_000, now=due-60
  const request={...receipt,schedule:randomUUID(),thread:f.id,due,label:'Vérifier le bilan'}
  const count=()=>s.waiting.list(f.id).length
  const grant=await approvePersonalWake(bridge,p,request,()=>now)
  assert.equal(count(),0)
  const packet={...request,stamp:grant.stamp}
  for(const delta of [{profile:randomUUID()},{thread:randomUUID()},{due:due+1},{generation:1},
    {revision:2},{label:'Autre bilan'},{address:randomUUID()},{stamp:'inventé'}]){
    await assert.rejects(admitPersonalWake(bridge,p,{...packet,...delta},()=>due))
  }
  for(const when of [due-1,due+600])await assert.rejects(admitPersonalWake(bridge,p,packet,()=>when))
  assert.equal(count(),0)
  const first=await admitPersonalWake(bridge,p,packet,()=>due)
  assert.equal(first.inserted,true)
  assert.equal(first.id,request.schedule)
  assert.equal(count(),1)
  assert.equal(s.waiting.one(first.id).text,request.label)
  assert.equal((await admitPersonalWake(bridge,p,packet,()=>due+1)).inserted,false)
  assert.equal(count(),1)
  s.waiting.remove(first.id)
  await assert.rejects(admitPersonalWake(bridge,p,packet,()=>due+2),/autorisation/)
  assert.equal(count(),0)
})

test('un retrait suivi du retour au mandat précédent ne réactive pas un rappel',async t=>{
  const {approvePersonalWake,admitPersonalWake}=await import('../main/personal-wake.mjs')
  const {s,p,agent,f,bridge,receipt}=personalFixture(t)
  bridge.call=async()=>receipt
  await bridge.syncAddresses(p)
  bridge.authorize=async()=>({full:true})
  const request={...receipt,schedule:randomUUID(),thread:f.id,due:2_000_000_000,label:'Bilan'}
  const grant=await approvePersonalWake(bridge,p,request,()=>request.due-60)
  bridge.authorize=async()=>{
    s.run("UPDATE agents SET mandate='Autre' WHERE id=?",agent.id)
    s.run("UPDATE agents SET mandate=? WHERE id=?",agent.mandate||'',agent.id)
    return {full:true}
  }
  await assert.rejects(admitPersonalWake(bridge,p,{...request,stamp:grant.stamp},()=>request.due))
  assert.equal(s.waiting.list(f.id).length,0)
})

test('un reçu de rappel perdu après admission ne double pas le travail local',async t=>{
  const {schedulePersonalWake,collectPersonalWake}=await import('../main/personal-wake.mjs')
  const {s,p,f,bridge,receipt}=personalFixture(t)
  bridge.call=async()=>receipt
  await bridge.syncAddresses(p)
  bridge.authorize=async()=>({scope:'project',root:p.root,mandate:'read'})
  const due=2_000_000_000,schedule=randomUUID(),label='Vérifier le bilan'
  const request={...receipt,schedule,thread:f.id,due,label}
  const actions=[]
  let confirmed=false,wrong=false
  bridge.call=async(project,method,{operation},guard)=>{
    guard()
    assert.equal(method,'desktop_address')
    actions.push(operation.action)
    const response={...receipt,schedule,due}
    if(operation.action==='schedule_wake')return {...response,status:'scheduled'}
    if(operation.action==='confirm_wake'){
      confirmed=true
      throw Error('Coupure simulée')
    }
    return confirmed?{...response,schedule:wrong?randomUUID():schedule,status:'confirmed'}:{...response,status:'ready',label}
  }
  await schedulePersonalWake(bridge,p,request,()=>due-30)
  const collect=()=>collectPersonalWake(bridge,p,schedule,()=>due)
  await assert.rejects(collect(),/Coupure simulée/)
  const proof=()=>s.one('SELECT confirmed FROM profile_wake_grants WHERE schedule=?',schedule).confirmed
  assert.equal(proof(),0)
  wrong=true
  await assert.rejects(collect())
  assert.equal(proof(),0)
  wrong=false
  assert.equal(await collect(),true)
  assert.equal(await collect(),false)
  assert.equal(proof(),1)
  assert.equal(s.waiting.list(f.id).length,1)
  assert.deepEqual(actions,['schedule_wake','collect_wake','confirm_wake','collect_wake','collect_wake'])
})

test('362 - le réveil mesure la première admission locale même si le reçu se perd',async t=>{
  const {schedulePersonalWake,wakeReader}=await import('../main/personal-wake.mjs')
  const {Tracer}=await import('../main/tracer.mjs')
  const {checkDelays}=await import('./delais.mjs')
  const {s,p,f,bridge,receipt}=personalFixture(t)
  bridge.call=async()=>receipt
  await bridge.syncAddresses(p)
  bridge.authorize=async()=>({scope:'project',root:p.root,mandate:'read'})
  const due=2_000_000_000,label='Relire le bilan'
  let time=due*1000-777,ready=false
  const confirm=new Set(),pending=new Set(),releases=[]
  const tracer=new Tracer({dir:':memory:'})
  const scan=wakeReader({bridge,store:s,actions:{tracer,emit(){},release:id=>releases.push(id)}},()=>time)
  const clock=()=>Math.floor(time/1000)
  const flush=()=>new Promise(resolve=>setImmediate(resolve))
  bridge.call=async(project,method,{operation},guard)=>{
    guard()
    const {action,schedule}=operation
    const response={...receipt,schedule,due}
    if(action==='schedule_wake')return {...response,status:'scheduled'}
    if(action==='confirm_wake'){
      confirm.add(schedule)
      throw Error('Coupure après admission')
    }
    pending.add(schedule)
    if(!ready)return {...response,status:'pending'}
    return confirm.has(schedule)?{...response,status:'confirmed'}:{...response,status:'ready',label}
  }
  for(let i=0;i<5;i++)
    await schedulePersonalWake(bridge,p,{...receipt,schedule:randomUUID(),thread:f.id,due,label},clock)
  assert.equal(scan([p],clock()),777)
  time=due*1000
  assert.ok(scan([p],clock())<=250)
  scan([p],clock())
  await flush()
  assert.equal(pending.size,4)
  assert.equal(tracer.snapshot().summary.stages.wakeStart,undefined)
  ready=true
  for(let n=0;n<3;n++){
    time+=250
    scan([p],clock())
    await flush()
  }
  const stages=()=>tracer.snapshot().summary.stages
  checkDelays(stages(),{wakeStart:2000},5)
  assert.equal(stages().wakeStart.p99Ms,500)
  assert.equal(stages().workStart,undefined)
  assert.deepEqual(releases,[])
  assert.equal(s.waiting.list(f.id).length,5)
  time+=16000
  scan([p],clock())
  await flush()
  scan([p],clock())
  await flush()
  assert.equal(releases.length,5)
  assert.equal(stages().wakeStart.count,5)
  assert.equal(s.waiting.list(f.id).length,5)
  // Tous les reçus sont confirmés mais le fil est encore occupé.
  const remaining=due*1000+600000-time
  assert.equal(scan([p]),remaining)
  time+=remaining
  assert.equal(scan([p]),undefined)
  assert.equal(s.waiting.list(f.id).length,0)
  assert.equal(stages().wakeStart.count,5)
})

test('362 - copier une adresse vérifie le profil après la lecture et exclut la session',async t=>{
  const {verifiedMailbox}=await import('../main/personal-inbox.mjs')
  const {s,p,f,agent,bridge,receipt,owner}=personalFixture(t)
  const q={profile:agent.id,project:p.id,name:agent.name,generation:0}
  bridge.call=async()=>receipt
  await bridge.syncAddresses(p)
  bridge.addressOf=()=>{throw Error('Une session ne fait pas foi.')}
  const check=()=>verifiedMailbox(bridge,p,q)
  assert.deepEqual(await check(),{address:receipt.address,thread:f.id})
  await assert.rejects(verifiedMailbox(bridge,p,{...q,generation:1}))
  await assert.rejects(verifiedMailbox(bridge,p,{...q,project:randomUUID()}))
  await assert.rejects(verifiedMailbox(bridge,p,{...q,name:'Autre profil'}))
  for(const forged of [owner,agent.id,randomUUID()]){
    bridge.call=async()=>({...receipt,address:forged})
    await assert.rejects(check())
  }
  bridge.call=async()=>{
    s.run("UPDATE agents SET name='Autre' WHERE id=?",agent.id)
    return receipt
  }
  await assert.rejects(check())
  s.run("UPDATE agents SET name=? WHERE id=?",q.name,agent.id)
  bridge.call=async()=>{
    s.editThread(f.id,{archived:true})
    return receipt
  }
  await assert.rejects(check())
})

test('362 - le rappel du profil conserve la demande incertaine sans créer une seconde échéance',async t=>{
  const {requestProfileWake,profileReminders}=await import('../main/personal-wake.mjs')
  const {s,p,f,agent,bridge,receipt}=personalFixture(t)
  bridge.call=async()=>receipt
  await bridge.syncAddresses(p)
  const due=Math.floor(Date.now()/1000)+3600
  const q={...receipt,name:agent.name,project:p.id,thread:f.id,schedule:randomUUID(),label:'Relire le bilan',due}
  bridge.authorize=async()=>({scope:'project',root:p.root,mandate:'read'})
  let sends=0
  bridge.call=async(project,method,{operation},guard)=>{
    guard()
    if(operation.action==='read')return receipt
    assert.equal(operation.action,'schedule_wake')
    sends++
    throw Error('Coupure simulée')
  }
  const go=(params,confirm)=>requestProfileWake(bridge,p,params,confirm)
  assert.equal(await go(q,async()=>false),null)
  assert.equal(sends,0)
  assert.deepEqual(profileReminders(s,agent.id),[])
  await assert.rejects(go({...q,address:randomUUID()},async()=>true))
  await assert.rejects(go({...q,thread:randomUUID()},async()=>true))
  await assert.rejects(go(q,async()=>true),/non confirmée/)
  assert.equal(sends,1)
  assert.deepEqual(profileReminders(s,agent.id),[{due,state:'unknown'}])
  await assert.rejects(go({...q,schedule:randomUUID()},async()=>true),/même heure/)
  assert.equal(sends,1)
  s.run("UPDATE agents SET mandate='Autre' WHERE id=?",agent.id)
  assert.deepEqual(profileReminders(s,agent.id),[{due,state:'revoked'}])
})

test('362 - la confirmation personnelle ne survit pas à un changement de mandat',async t=>{
  const {requestProfileWake,profileReminders}=await import('../main/personal-wake.mjs')
  const {s,p,f,agent,bridge,receipt}=personalFixture(t)
  bridge.call=async()=>receipt
  await bridge.syncAddresses(p)
  const due=Math.floor(Date.now()/1000)+3600
  const q={...receipt,name:agent.name,project:p.id,thread:f.id,schedule:randomUUID(),label:'Relire le bilan',due}
  bridge.authorize=async()=>({scope:'project',root:p.root,mandate:'read'})
  let sends=0
  bridge.call=async(project,method,{operation},guard)=>{
    guard()
    if(operation.action==='read')return receipt
    sends++
    return {...receipt,schedule:q.schedule,due,status:'scheduled'}
  }
  await assert.rejects(requestProfileWake(bridge,p,q,async()=>{
    s.run("UPDATE agents SET mandate='Nouveau mandat' WHERE id=?",agent.id)
    return true
  }))
  assert.equal(sends,0)
  assert.deepEqual(profileReminders(s,agent.id),[])
  assert.deepEqual(await requestProfileWake(bridge,p,q,async()=>true),{schedule:q.schedule,due})
  assert.deepEqual(profileReminders(s,agent.id),[{due,state:'scheduled'}])
  assert.equal(sends,1)
})

test('362 - un rappel sans confirmation laisse passer les saisies, jamais une remise incertaine',async t=>{
  const {Actions}=await import('../main/actions.mjs')
  const {approvePersonalWake,admitPersonalWake}=await import('../main/personal-wake.mjs')
  const {s,p,f,bridge,receipt}=personalFixture(t)
  bridge.call=async()=>receipt
  await bridge.syncAddresses(p)
  bridge.authorize=async()=>({scope:'project',root:p.root,mandate:'read'})
  const due=2_000_000_000
  const actions=new Actions({store:s,bridge,emit:()=>{}})
  const sent=[]
  actions.submit=async q=>{sent.push(q.key)}
  for(const label of ['Premier bilan','Dernier bilan']){
    const request={...receipt,schedule:randomUUID(),thread:f.id,due,label}
    const grant=await approvePersonalWake(bridge,p,request,()=>due-30)
    await admitPersonalWake(bridge,p,{...request,stamp:grant.stamp},()=>due)
  }
  const [wake,other]=s.waiting.list(f.id)
  const add=text=>s.waiting.add({thread:f.id,target:f.target,text})
  const first=add('Première question'),second=add('Deuxième question')
  s.waiting.mark(second.id,'sending')
  await actions.releaseNext(f.id)
  assert.deepEqual(sent,[])
  s.waiting.mark(second.id,'held')
  s.waiting.mark(first.id,'held','En cours de modification')
  await actions.releaseNext(f.id)
  assert.deepEqual(sent,[])
  s.waiting.mark(first.id,'held')
  await actions.releaseNext(f.id)
  assert.deepEqual(sent,[first.id])
  assert.deepEqual(s.waiting.list(f.id).map(r=>r.id),[wake.id,other.id,first.id,second.id])
  s.run('UPDATE profile_wake_grants SET confirmed=1 WHERE schedule=?',wake.id)
  await actions.releaseNext(f.id)
  assert.deepEqual(sent,[first.id])
  s.waiting.mark(first.id,'held')
  await actions.releaseNext(f.id)
  assert.deepEqual(sent,[first.id,wake.id])
})

test('362 - le retrait d’un seul rappel résiste à la perte du reçu et à une autre révision',async t=>{
  const {requestProfileWake,withdrawProfileWake,reminderControls,collectPersonalWake}=await import('../main/personal-wake.mjs')
  const {s,p,f,agent,bridge,receipt}=personalFixture(t)
  bridge.call=async()=>receipt
  await bridge.syncAddresses(p)
  bridge.authorize=async()=>({scope:'project',root:p.root,mandate:'read'})
  const due=Math.floor(Date.now()/1000)+3600
  const q={...receipt,name:agent.name,project:p.id,thread:f.id,schedule:randomUUID(),label:'Relire le bilan',due}
  const sibling={...q,schedule:randomUUID(),due:due+60}
  const cancelled=[]
  bridge.call=async(project,method,{operation},guard)=>{
    guard()
    assert.equal(method,'desktop_address')
    if(operation.action==='read')return receipt
    const reply={...receipt,schedule:operation.schedule,due:operation.due}
    if(operation.action==='schedule_wake')return {...reply,status:'scheduled'}
    assert.equal(operation.action,'cancel_wake')
    cancelled.push(operation)
    if(cancelled.length===1)throw Error('Coupure après retrait')
    if(cancelled.length===2)return {...reply,status:'cancelled',schedule:sibling.schedule}
    return {...reply,status:'cancelled'}
  }
  const yes=async()=>true
  for(const item of [q,sibling])await requestProfileWake(bridge,p,item,yes)
  const rows=()=>reminderControls(s,agent.id,f.id)
  assert.deepEqual(rows().map(r=>r.schedule),[q.schedule,sibling.schedule])
  assert.equal(await withdrawProfileWake(bridge,p,q,async()=>false),null)
  for(const mismatch of [{revision:2},{schedule:sibling.schedule},{due:due+2},{thread:randomUUID()}]){
    await assert.rejects(withdrawProfileWake(bridge,p,{...q,...mismatch},yes))
  }
  await assert.rejects(withdrawProfileWake(bridge,p,q,yes,()=>due))
  assert.equal(cancelled.length,0)
  for(let i=0;i<2;i++){
    await assert.rejects(withdrawProfileWake(bridge,p,q,yes),/Départ bloqué/)
    assert.equal(await collectPersonalWake(bridge,p,q.schedule,()=>due),false)
    assert.deepEqual(rows().map(r=>r.state),['withdrawing','scheduled'])
  }
  assert.deepEqual(await withdrawProfileWake(bridge,p,q,yes),{schedule:q.schedule,due,cancelled:true})
  assert.deepEqual(rows(),[{due,state:'cancelled'},{due:sibling.due,state:'scheduled',schedule:sibling.schedule}])
  await assert.rejects(withdrawProfileWake(bridge,p,q,yes))
  assert.equal(cancelled.length,3)
  for(const op of cancelled)assert.deepEqual(op,{action:'cancel_wake',address:q.address,revision:q.revision,schedule:q.schedule,due})
  assert.equal(s.waiting.list(f.id).length,0)
})

test('les limites du travail restent rattachées au profil et l’aperçu ne modifie rien',async t=>{
  const {s,p,agent,bridge,receipt,owner}=personalFixture(t)
  const rule='work_seconds',work=randomUUID(),scope={project:'b'.repeat(64),agent:receipt.address,work}
  const q={project:p.id,level:'work',profile:agent.id,generation:0,work,rule}
  const saved={owner,project:p.id,root:p.root,identity:p.identity,receipt}
  const key='personalAddress:'+agent.id
  let calls=0
  bridge.call=async(project,action,args,guard)=>{
    calls++
    guard()
    assert.equal(project.id,p.id)
    assert.equal(action,'desktop_limits_read')
    assert.deepEqual(args.target,{level:'profile',profile:agent.id,generation:0,address:receipt.address,revision:1,work})
    assert.ok(['read','preview'].includes(args.operation.action))
    const preview=args.operation.action==='preview'
    return {rule,revision:8,scope,history:[],history_from:1,
      local:preview?args.operation.choice:{mode:'inherit'},
      effective:preview?{source:'work',choice:args.operation.choice}:{source:'project',choice:{mode:'off'}}}
  }
  await assert.rejects(bridge.limitInfo(p,q),/portée/)
  s.setPref(key,saved)
  for(const delta of [{action:'set'},{work:null},{level:'agent'},{rule:'permissions'},{level:'instance'},{generation:1},
    {preview:{revision:8,choice:{mode:'off',value:2}}}]){
    await assert.rejects(bridge.limitInfo(p,{...q,...delta}),/portée/)
  }
  assert.equal(calls,0)
  assert.equal((await bridge.limitInfo(p,q)).effective.source,'project')
  const preview={revision:8,choice:{mode:'warn',value:43200}}
  assert.deepEqual((await bridge.limitInfo(p,{...q,preview})).effective.choice,preview.choice)
  assert.equal((await bridge.limitInfo(p,q)).local.mode,'inherit')
  const call=bridge.call
  for(const delta of [{rule:'queue_messages'},{scope:{...scope,agent:randomUUID()}},{revision:null},{history:[{rule,scope:{}}]},
    {effective:{source:'work',choice:{mode:'limit',value:1}}}]){
    bridge.call=async(...args)=>({...await call(...args),...delta})
    await assert.rejects(bridge.limitInfo(p,q),/portée/)
  }
  bridge.call=async(...args)=>{
    const seen=await call(...args)
    s.setPref(key,{...saved,receipt:{...receipt,revision:2}})
    return seen
  }
  await assert.rejects(bridge.limitInfo(p,q),/portée/)
})

test('la liaison refuse un ancien relais ou une réponse provenant d’un autre projet',async t=>{
  const {p,bridge}=personalFixture(t)
  const q={project:p.id,level:'project',rule:'work_seconds'}
  const link={limitScope:'b'.repeat(64),call:async(action,args,check)=>{
    check()
    return {rule:q.rule,scope:{project:'a'.repeat(64)}}
  }}
  bridge.session=async()=>link
  bridge.links.set(p.identity,link)
  await assert.rejects(bridge.limitInfo(p,q),/liaison/)
  link.limitScope=null
  await assert.rejects(bridge.limitInfo(p,q),/liaison/)
  bridge.links.clear()
})

test('les vérifications avant envoi et arrêt passent devant le suivi sans retarder les écritures',async t=>{
  const {bridge,p}=personalFixture(t)
  const calls=[],gate=Promise.withResolvers(),started=Promise.withResolvers()
  const link={limitScope:'b'.repeat(64),async call(action,args,check){
    check?.()
    calls.push(args.task_id||action)
    if(args.task_id==='premier'){started.resolve();await gate.promise}
    return {scope:{project:this.limitScope}}
  }}
  bridge.session=async()=>link
  bridge.links.set(p.identity,link)
  const status=(task_id,urgent=false)=>bridge.call(p,'bridget_task_status',{task_id},undefined,urgent)
  const first=status('premier')
  await started.promise
  const background=status('suivi')
  const limit=bridge.call(p,'desktop_limits_read',{target:{level:'project'}})
  const stop=status('avant arrêt',true)
  await bridge.call(p,'bridget_send',{})
  gate.resolve()
  await Promise.all([first,background,limit,stop])
  assert.deepEqual(calls,['premier','bridget_send','desktop_limits_read','avant arrêt','suivi'])
  bridge.links.clear()
})

test('après un refus de lecture le contrôle suivant revérifie le profil avant émission',async t=>{
  const {bridge,p}=personalFixture(t)
  const first=Promise.withResolvers(),started=Promise.withResolvers()
  let valid=true,writes=0
  const link={limitScope:'b'.repeat(64),async call(action,args,check){
    check?.()
    if(action==='bridget_ledger'){started.resolve();await first.promise;throw Error('lecture interrompue')}
    writes++
    return {scope:{project:this.limitScope}}
  }}
  bridge.session=async()=>link
  bridge.links.set(p.identity,link)
  const ledger=bridge.call(p,'bridget_ledger')
  await started.promise
  const limit=bridge.call(p,'desktop_limits_read',{target:{level:'project'}},()=>{if(!valid)throw Error('profil modifié')})
  await new Promise(resolve=>setImmediate(resolve))
  valid=false
  first.resolve()
  await assert.rejects(ledger,/interrompue/)
  await assert.rejects(limit,/profil modifié/)
  assert.equal(writes,0)
  await bridge.call(p,'bridget_task_status')
  assert.equal(writes,1)
  bridge.links.clear()
})

test('un auto-réveil d’agent permanent via la boîte personnelle est mis en file et vérifié sans return_address',async t=>{
  const {s,bridge,p,agent,f,receipt}=personalFixture(t)
  bridge.call=async()=>receipt
  await bridge.syncAddresses(p)
  const {assertPersonalRequest,receivePersonal}=await import('../main/personal-inbox.mjs')
  const delivery=randomUUID(),sender=randomUUID()
  const queued=[]
  const packet={...receipt,delivery,sender,reference:'wake:sched:100',body:'Réveil programmé par '+sender+'\nPoursuivre la vague',self_wake:true}
  const res=receivePersonal(bridge,p,packet,text=>queued.push(text))
  assert.deepEqual(res,{thread:f.id,inserted:true})
  assert.equal(queued.length,1)
  assert.match(queued[0],/Poursuivre la vague/)
  assert.doesNotMatch(queued[0],/Demande d’un agent du projet/)
  s.waiting.add({id:delivery,thread:f.id,target:agent.id,text:queued[0],nextChoice:{mail:{...receipt,self_wake:true}}})
  assert.doesNotThrow(()=>assertPersonalRequest(bridge,p,s.waiting.one(delivery)))
  // Un paquet combinant self_wake et return_address est toujours refusé.
  assert.throws(()=>receivePersonal(bridge,p,{...packet,delivery:randomUUID(),return_address:randomUUID()},()=>{}),/destinataire/)
})
