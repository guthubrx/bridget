import test from 'node:test'
import assert from 'node:assert/strict'
import { statSync,mkdtempSync, realpathSync, rmSync, readdirSync, readFileSync } from 'node:fs'
import { randomBytes,randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Vault } from '../main/vault.mjs'
import { VaultBrowsers } from '../main/vault-browsers.mjs'
import { exchange,importBrowserKey,browserProof,verifyBrowser } from '../renderer/vault-packet.mjs'
import { sample,present,witness } from './vault-witness.mjs'

const context=()=>({post:'poste',thread:randomUUID(),agent:randomUUID()})
const action={kind:'get',url:'https://example.org/',header:'bearer'}
function setup(t,perform){
  const home=mkdtempSync(join(realpathSync(tmpdir()),'autorite-'))
  const during=[],effects=[]
  const broker=new Vault({home,presence:async()=>true,id:'source',peers:[{id:'poste',label:'Poste distant'}],async deliver(to,q){
    assert.equal(to,'poste')
    if(q.op==='actions')return []
    if(q.op==='prepare')return {id:q.id,ticket:randomUUID(),target:to,action:q.action}
    effects.push(q.id)
    if(perform)return perform(q)
    return {kind:'get',status:200,unexpected:q.data}
  }})
  t.after(async()=>{await broker.close();rmSync(home,{recursive:true,force:true})})
  function talk(from,device='',file=''){
    return async (p,pick)=>{
      const value=await broker.handle(from,device,p,pick?file:null)
      during.push(JSON.stringify([p,value]))
      return value
    }
  }
  return {home,broker,during,effects,talk}
}
test('Une seule fenêtre approuvée, une seule action, aucune lecture de valeur',async t=>{
  const {home,broker,during,effects,talk}=setup(t)
  const owner=await exchange(talk('source'))
  const device=randomUUID()
  const guest=await exchange(talk('poste',device))
  const key=sample(),place=context()
  await assert.rejects(guest.ask({op:'temporary'}))
  await assert.rejects(guest.ask({op:'search',query:''}))
  await owner.ask({op:'temporary'})
  await guest.ask({op:'join'})
  const {requests}=await owner.ask({op:'status'})
  assert.equal(requests[0].mark,guest.mark)
  await owner.ask({op:'decide',id:requests[0].id,yes:true})
  const request=await guest.ask({op:'prepare',mode:'use',pasted:key,context:place,target:'poste',action})
  await assert.rejects(guest.ask({op:'apply',id:request.id,context:place}))
  await assert.rejects(guest.ask({op:'decide',id:request.id,yes:true}))
  const pending=(await owner.ask({op:'status'})).requests
  assert.equal(pending[0].action.url,action.url)
  assert.equal(pending[0].target,'poste')
  assert.ok(!JSON.stringify(pending).includes(key))
  await owner.ask({op:'decide',id:request.id,yes:true})
  await assert.rejects(guest.ask({op:'apply',id:request.id,context:context()}))
  assert.equal(effects.length,0)
  const use={op:'apply',id:request.id,context:place}
  assert.deepEqual(await guest.ask(use),{kind:'get',status:200})
  await assert.rejects(guest.ask(use))
  const call=JSON.parse(during.at(-1))[0]
  await assert.rejects(broker.handle('poste',device,call))
  await assert.rejects(broker.handle('poste',randomUUID(),call))
  await assert.rejects(broker.handle('source','',call))
  assert.equal(effects.length,1)
  for(const name of readdirSync(home))assert.ok(!readFileSync(join(home,name)).includes(key))
  assert.ok(!during.some(s=>s.includes(key)||s.includes(Buffer.from(key).toString('base64'))||s.includes(guest.mark)))
  broker.forget('poste',device)
  await assert.rejects(guest.ask({op:'status'}))
  await owner.ask({op:'lock'})
  assert.equal((await owner.ask({op:'status'})).open,false)
})
test('Si la réponse disparaît, aucune seconde remise, un avertissement sans contenu',async t=>{
  const key=sample(),place=context()
  const {effects,talk}=setup(t,()=>{throw Error(key)})
  const owner=await exchange(talk('source'))
  await owner.ask({op:'temporary'})
  const {id}=await owner.ask({op:'prepare',mode:'use',pasted:key,context:place,target:'poste',action})
  const use={op:'apply',id,context:place}
  for(let n=0;n<2;n++)await assert.rejects(owner.ask(use),e=>!e.message.includes(key))
  assert.equal(effects.length,1)
  const list=(await owner.ask({op:'status'})).unknown
  assert.equal(list.length,1)
  assert.equal(list[0].id,id)
  await owner.ask({op:'ack',id})
  assert.equal((await owner.ask({op:'status'})).unknown.length,0)
})
test('Base chiffrée, recherche et confirmation sans valeur dans le portail',{skip:!present},async t=>{
  const w=witness()
  t.after(w.clean)
  let delivered=false
  const {talk,during}=setup(t,q=>{
    delivered=Buffer.from(q.data,'base64').equals(Buffer.from(w.key))
    return {kind:'get',status:204}
  })
  const src=await exchange(talk('source','',w.file))
  await src.ask({op:'unlock',password:w.password},true)
  const entries=await src.ask({op:'search',query:'exemple'})
  assert.equal(entries.length,1)
  const place=context(),request={op:'prepare',mode:'use',entry:entries[0].id,target:'poste',action,context:place}
  const {id}=await src.ask(request)
  await src.ask({op:'apply',id,context:place})
  assert.ok(delivered)
  await src.ask({op:'received',id})
  assert.ok(!during.some(s=>[w.key,w.password,w.file,entries[0].name].some(k=>s.includes(k))))
  const second=await src.ask(request)
  await src.ask({op:'lock'})
  await assert.rejects(src.ask({op:'apply',id:second.id,context:place}))
  await assert.rejects(src.ask(request))
})

test('un verrouillage invalide aussi les ouvertures différées et les demandes en préparation',async t=>{
  const {talk,broker}=setup(t)
  const owner=await exchange(talk('source'))
  await owner.ask({op:'temporary'})
  const other=await exchange(talk('source'))
  const delivery=broker.deliver
  let release,started
  const pause=new Promise(r=>{release=r}),ready=new Promise(r=>{started=r})
  broker.deliver=async(to,q)=>{started();await pause;return delivery(to,q)}
  const pending=owner.ask({op:'prepare',mode:'use',pasted:sample(),target:'poste',context:context(),action})
  await ready
  await owner.ask({op:'lock'})
  release()
  await assert.rejects(pending)
  await assert.rejects(other.ask({op:'temporary'}))
  assert.equal(broker.holds.size,0)
  assert.equal(broker.owner,null)
})
test('un refus ne peut transmettre une clé placée dans un titre, un paramètre ou une adresse',async t=>{
  const {talk,broker}=setup(t)
  const owner=await exchange(talk('source'))
  await owner.ask({op:'temporary'})
  let sent=0
  broker.deliver=async()=>{sent++;throw Error('Envoi inattendu')}
  const pasted=sample(),place=context()
  for(const plan of [{...action,unexpected:pasted},{...action,url:action.url+pasted},{kind:'program',id:'ok',extra:pasted}]){
    await assert.rejects(owner.ask({op:'prepare',mode:'use',pasted,context:place,target:'poste',action:plan}))
  }
  assert.equal(sent,0)
})
test('une demande de fenêtre annulée ne peut être approuvée après fermeture',async t=>{
  const {talk}=setup(t)
  const owner=await exchange(talk('source'))
  const guest=await exchange(talk('poste',randomUUID()))
  await owner.ask({op:'temporary'})
  await guest.ask({op:'join'})
  const [{id}]=(await owner.ask({op:'status'})).requests
  await guest.ask({op:'cancel'})
  await assert.rejects(owner.ask({op:'decide',yes:true,id}))
  assert.equal((await guest.ask({op:'status'})).open,false)
})

test('un accord tardif ne peut pas accepter une nouvelle invitation de la même fenêtre',async t=>{
  const {talk}=setup(t)
  const owner=await exchange(talk('source')),guest=await exchange(talk('poste',randomUUID()))
  await owner.ask({op:'temporary'})
  await guest.ask({op:'join'})
  const [a]=(await owner.ask({op:'status'})).requests
  await guest.ask({op:'cancel'})
  await guest.ask({op:'join'})
  const [b]=(await owner.ask({op:'status'})).requests
  assert.notEqual(a.id,b.id)
  await assert.rejects(owner.ask({op:'decide',id:a.id,yes:true}))
  assert.equal((await guest.ask({op:'status'})).open,false)
  await owner.ask({op:'decide',id:b.id,yes:true})
  assert.equal((await guest.ask({op:'status'})).open,true)
})

test('un résultat perdu après exécution reste signalé à la fenêtre suivante sans rejouer la commande',async t=>{
  const {talk,broker,effects}=setup(t)
  const owner=await exchange(talk('source'))
  await owner.ask({op:'temporary'})
  const device=randomUUID()
  const visit=async()=>{
    const guest=await exchange(talk('poste',device))
    await guest.ask({op:'join'})
    const [{id}]=(await owner.ask({op:'status'})).requests
    await owner.ask({op:'decide',yes:true,id})
    return guest
  }
  const guest=await visit()
  const place=context(),request={op:'prepare',mode:'use',pasted:sample(),target:'poste',action,context:place}
  const offer=await guest.ask(request)
  await owner.ask({op:'decide',yes:true,id:offer.id})
  await guest.ask({op:'apply',id:offer.id,context:place})
  broker.forget('poste',device)
  const next=await visit()
  const list=(await next.ask({op:'status'})).unknown
  assert.equal(list.length,1)
  assert.equal(list[0].id,offer.id)
  await assert.rejects(next.ask({op:'received',id:offer.id}))
  await assert.rejects(next.ask({op:'ack',id:offer.id}))
  await assert.rejects(next.ask(request))
  assert.equal(effects.length,1)
  await owner.ask({op:'ack',id:offer.id})
  assert.equal((await next.ask({op:'status'})).unknown.length,0)
})
test('pendant la remise, même le propriétaire ne peut pas effacer l’avertissement',async t=>{
  let ready,finish
  const started=new Promise(resolve=>{ready=resolve}),pause=new Promise(resolve=>{finish=resolve})
  const {talk}=setup(t,async()=>{ready();await pause;return {kind:'get',status:200}})
  const owner=await exchange(talk('source')),guest=await exchange(talk('poste',randomUUID()))
  await owner.ask({op:'temporary'})
  await guest.ask({op:'join'})
  const [{id:join}]=(await owner.ask({op:'status'})).requests
  await owner.ask({op:'decide',yes:true,id:join})
  const place={...context(),agentName:'Vérification',threadName:'Livraison du jour'}
  const {id}=await guest.ask({op:'prepare',mode:'use',pasted:sample(),target:'poste',action,context:place})
  const [detail]=(await owner.ask({op:'status'})).requests
  assert.equal(detail.context.threadName,place.threadName)
  assert.equal(detail.context.agentName,place.agentName)
  await owner.ask({op:'decide',yes:true,id})
  const result=guest.ask({op:'apply',id,context:place})
  await started
  try{
    await assert.rejects(owner.ask({op:'ack',id}))
    assert.equal((await owner.ask({op:'status'})).unknown.length,0)
  }finally{finish();await result}
  assert.equal((await owner.ask({op:'status'})).unknown.length,1)
  await guest.ask({op:'received',id})
  assert.equal((await owner.ask({op:'status'})).unknown.length,0)
})
test('un appareil ne peut prendre toutes les places réservées au propriétaire',async t=>{
  const {broker}=setup(t)
  const device=randomUUID()
  for(let n=0;n<8;n++)await broker.handle('poste',device,{op:'begin'})
  await assert.rejects(broker.handle('poste',device,{op:'begin'}))
  assert.ok((await broker.handle('source','',{op:'begin'})).publicKey)
})

test('deux ajouts autorisés de même titre ne créent qu’une entrée',{skip:!present},async t=>{
  const w=witness()
  t.after(w.clean)
  const {talk}=setup(t)
  const owner=await exchange(talk('source','',w.file))
  await owner.ask({op:'unlock',password:w.password},true)
  const guest=await exchange(talk('poste',randomUUID()))
  await guest.ask({op:'join'})
  const [{id}]=(await owner.ask({op:'status'})).requests
  await owner.ask({op:'decide',yes:true,id})
  const place=context(),request={op:'prepare',mode:'save',name:'Accès de secours',pasted:w.other,context:place}
  const a=await owner.ask(request),b=await guest.ask({...request,pasted:sample()})
  await owner.ask({op:'decide',id:b.id,yes:true})
  const apply=h=>({op:'apply',id:h.id,context:place})
  assert.equal((await owner.ask(apply(a))).kind,'saved')
  await owner.ask({op:'received',id:a.id})
  await assert.rejects(guest.ask(apply(b)),/titre/i)
  assert.equal((await owner.ask({op:'status'})).unknown.length,0)
  assert.equal((await owner.ask({op:'search',query:request.name})).length,1)
  await owner.ask({op:'lock'})
  w.clear(w.root)
})


test('un accord expiré après émission ne change pas la réponse en échec',async t=>{
  let approval
  const {talk,broker}=setup(t,()=>{approval.expires=Date.now()-1;return {kind:'get',status:204}})
  const owner=await exchange(talk('source'))
  await owner.ask({op:'temporary'})
  const place=context()
  const {id}=await owner.ask({op:'prepare',mode:'use',pasted:sample(),target:'poste',action,context:place})
  approval=broker.holds.get(id)
  assert.equal((await owner.ask({op:'apply',id,context:place})).status,204)
  await owner.ask({op:'received',id})
})
test('un ajout réussi reste confirmé même si la liste des titres ne peut être actualisée',{skip:!present},async t=>{
  const w=witness()
  t.after(w.clean)
  const {talk,broker}=setup(t)
  const owner=await exchange(talk('source','',w.file))
  await owner.ask({op:'unlock',password:w.password},true)
  broker.index=()=>{throw Error('Index indisponible')}
  const place=context()
  const request={op:'prepare',mode:'save',name:'Accès de secours',pasted:w.other,context:place}
  const {id}=await owner.ask(request)
  assert.deepEqual(await owner.ask({op:'apply',id,context:place}),{kind:'saved',reopen:true})
  await owner.ask({op:'received',id})
  assert.equal((await owner.ask({op:'status'})).unknown.length,0)
  await assert.rejects(owner.ask({op:'search',query:''}),/rouvrez/i)
  await owner.ask({op:'lock'})
})


test('un groupe vide réserve son nom avant la confirmation d’ajout',{skip:!present},async t=>{
  const w=witness()
  t.after(w.clean)
  w.edit('Équipe')
  const {talk}=setup(t)
  const owner=await exchange(talk('source','',w.file))
  await owner.ask({op:'unlock',password:w.password},true)
  const request={op:'prepare',mode:'save',name:'équipe',pasted:w.other,context:context()}
  await assert.rejects(owner.ask(request),/titre/i)
  assert.equal((await owner.ask({op:'search',query:'Équipe'})).length,0)
  assert.equal((await owner.ask({op:'status'})).unknown.length,0)
  await owner.ask({op:'lock'})
})
test('un fichier déjà modifié avant publication ne crée pas de faux reçu en attente',{skip:!present},async t=>{
  const w=witness()
  t.after(w.clean)
  const {talk,broker}=setup(t)
  const owner=await exchange(talk('source','',w.file))
  await owner.ask({op:'unlock',password:w.password},true)
  const place=context()
  const {id}=await owner.ask({op:'prepare',mode:'save',name:'Accès de secours',pasted:w.other,context:place})
  w.edit('Modification simultanée')
  await assert.rejects(owner.ask({op:'apply',id,context:place}),/changé/)
  assert.equal(broker.log.unknown().length,0)
  assert.equal(broker.owner,null)
})

test('Le navigateur exige une base ouverte et un accord distinct de la fenêtre',async t=>{
  const {talk,broker}=setup(t)
  const owner=await exchange(talk('source'))
  const web=await exchange(talk('poste',randomUUID()))
  const token=randomBytes(32).toString('base64')
  await owner.ask({op:'temporary'})
  await assert.rejects(owner.ask({op:'enroll',token}))
  const pending=await web.ask({op:'enroll',token})
  const id=pending.invite
  await assert.rejects(owner.ask({op:'remember',yes:true,id}),/base KeePassXC/)
  await assert.rejects(owner.ask({op:'decide',yes:true,id}))
  await assert.rejects(web.ask({op:'remember',yes:true,id}))
  await owner.ask({op:'decide',yes:false,id})
  assert.equal((await web.ask({op:'status'})).refused,true)
  await assert.rejects(web.ask({op:'identify'}))
  assert.equal(broker.browsers.rows.length,0)
})

test('KeePassXC depuis le Web après fermeture, liaison vérifiée, base imposée et révocation',{skip:!present},async t=>{
  const w=witness()
  t.after(w.clean)
  const {talk,broker,during,effects,home}=setup(t)
  const token=randomBytes(32).toString('base64'),device=randomUUID()
  const key=await importBrowserKey(token)
  assert.equal(key.extractable,false)
  const owner=await exchange(talk('source','',w.file))
  await owner.ask({op:'unlock',password:w.password},true)
  const visitor=await exchange(talk('poste',device))
  const {invite:id}=await visitor.ask({op:'enroll',token})
  const [{mark,enroll}]=(await owner.ask({op:'status'})).requests
  assert.ok(enroll)
  assert.equal(mark,visitor.mark)
  broker.presence=async purpose=>{assert.equal(purpose,'remember');return false}
  await assert.rejects(owner.ask({op:'remember',yes:true,id}),/validation.*Mac/i)
  assert.equal(broker.browsers.rows.length,0)
  broker.presence=async()=>true
  await owner.ask({op:'remember',yes:true,id})
  await assert.rejects(visitor.ask({op:'search',query:''}))
  await assert.rejects(visitor.ask({op:'revoke',id}))
  const file=join(home,'navigateurs.json')
  assert.equal(statSync(file).mode&0o777,0o600)
  assert.equal(new VaultBrowsers(home).rows[0].id,id)
  broker.forget('source','')
  await broker.closing
  const another=await exchange(talk('poste',randomUUID()))
  assert.equal((await another.ask({op:'status'})).grant,undefined)
  await assert.rejects(another.ask({op:'identify'}))
  const web=await exchange(talk('poste',device,'/inexistant.kdbx'))
  const status=await web.ask({op:'status'})
  assert.equal(status.grant,id)
  assert.ok(!JSON.stringify(status).includes(w.file))
  await assert.rejects(web.ask({op:'unlock',password:w.password}))
  const mac=await web.ask({op:'identify'})
  assert.ok(await verifyBrowser(key,'mac',web.binding,mac))
  await assert.rejects(web.ask({op:'authenticate',proof:mac}))
  const proof=await browserProof(key,'web',web.binding)
  await web.ask({op:'authenticate',proof})
  await assert.rejects(web.ask({op:'temporary'}))
  const next=await exchange(talk('poste',device))
  await assert.rejects(next.ask({op:'authenticate',proof}))
  await assert.rejects(next.ask({op:'unlock',password:w.password}))
  broker.presence=async purpose=>{assert.equal(purpose,'remote');return false}
  await assert.rejects(web.ask({op:'unlock',password:w.password},true),/validation.*Mac/i)
  assert.ok(!broker.reader&&!broker.owner)
  broker.presence=async()=>true
  await web.ask({op:'unlock',password:w.password,file:'/inexistant.kdbx'},true)
  const [{id:entry}]=await web.ask({op:'search',query:'exemple'})
  const place=context()
  const hold=await web.ask({op:'prepare',mode:'use',entry,context:place,target:'poste',action})
  assert.equal(effects.length,0)
  assert.equal(hold.approved,true)
  await assert.rejects(web.ask({op:'apply',id:hold.id,context:context()}))
  await web.ask({op:'apply',id:hold.id,context:place})
  await web.ask({op:'received',id:hold.id})
  assert.deepEqual(effects,[hold.id])
  const macWindow=await exchange(talk('source'))
  assert.equal((await macWindow.ask({op:'status'})).webOpen,true)
  await assert.rejects(macWindow.ask({op:'search',query:''}))
  await macWindow.ask({op:'revoke',id})
  await assert.rejects(web.ask({op:'search',query:''}))
  assert.equal(broker.owner,null)
  assert.equal(new VaultBrowsers(home).rows.length,0)
  assert.ok(!during.some(s=>[token,w.password,w.key,w.file].some(value=>s.includes(value))))
  w.clear(home)
})

test('La perte du droit du portail retire la liaison et le délai ferme la base Web',{skip:!present},async t=>{
  const w=witness()
  t.after(w.clean)
  const {talk,broker,home}=setup(t)
  const token=randomBytes(32).toString('base64'),device=randomUUID()
  const owner=await exchange(talk('source','',w.file))
  await owner.ask({op:'unlock',password:w.password},true)
  const pending=await exchange(talk('poste',device))
  const {invite:id}=await pending.ask({op:'enroll',token})
  await owner.ask({op:'remember',yes:true,id})
  await owner.ask({op:'lock'})
  const visit=async()=>{
    const ch=await exchange(talk('poste',device))
    const proof=await browserProof(await importBrowserKey(token),'web',ch.binding)
    await ch.ask({op:'authenticate',proof})
    return ch
  }
  const first=await visit()
  await assert.rejects(first.ask({op:'unlock',password:sample()}))
  assert.equal(broker.owner,null)
  const web=await visit()
  await web.ask({op:'unlock',password:w.password})
  const until=broker.owner.until
  assert.ok(until<=Date.now()+1800000)
  await web.ask({op:'status'})
  assert.equal(broker.owner.until,until)
  broker.owner.until=Date.now()-1
  broker.expire()
  await broker.closing
  assert.equal(broker.reader,null)
  const fresh=await visit()
  await fresh.ask({op:'unlock',password:w.password})
  await fresh.ask({op:'lock'})
  assert.equal(broker.owner,null)
  broker.forget('poste',device)
  assert.equal(new VaultBrowsers(home).rows.length,0)
  await assert.rejects(visit())
})

test('présence refusée ou périmée : aucune ouverture ni autorisation de fenêtre',async t=>{
  const {talk,broker}=setup(t)
  const owner=await exchange(talk('source'))
  let invoked=0
  broker.presence=async()=>{invoked++;return false}
  await assert.rejects(owner.ask({op:'temporary'}),/validation.*Mac/i)
  assert.equal(invoked,1)
  assert.equal(broker.owner,undefined)
  let signal,finish
  const started=new Promise(resolve=>{signal=resolve})
  broker.presence=()=>new Promise(resolve=>{finish=resolve;signal()})
  const pending=owner.ask({op:'temporary'})
  await started
  await broker.lock()
  finish(true)
  await assert.rejects(pending)
  assert.equal(broker.owner,null)
  broker.presence=async()=>true
  await owner.ask({op:'temporary'})
  const guest=await exchange(talk('poste',randomUUID()))
  const {invite:id}=await guest.ask({op:'join'})
  broker.presence=async()=>false
  await assert.rejects(owner.ask({op:'decide',yes:true,id}),/validation.*Mac/i)
  assert.equal((await guest.ask({op:'status'})).open,false)
  await owner.ask({op:'decide',yes:false,id})
  await owner.ask({op:'lock'})
})
