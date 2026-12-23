import test from 'node:test'
import assert from 'node:assert/strict'
import { accountManager } from '../main/accounts.mjs'
import { stations } from './stations.mjs'

const email='contact@example.test',engine='codex',machine='atelier'
const subject={email,engine}
function fixture(reply=()=>undefined){
  const writes=[]
  const account={engine,id:'source',account_email:email,logged_in:true,connection_ids:['source']}
  const usage={machines:[{machine_id:machine,online:true}],subscriptions:[account,{...account,id:'ancien',logged_in:false}]}
  const status={known_machines:[machine],connections:[{machine_id:machine,connection_id:'base',engine,auth_state:'authenticated',account_email:'autre@example.test'}]}
  const arb={machines:[machine],policies:{},subscription_profiles:{}}
  const request=async (path,body)=>{
    const own=reply(path,body)
    if(own)return own
    if(!body)return ({usage,status,'accounts/arbitrage':arb})[path]??{running:true,auth_url:'https://auth.openai.com/device',device_code:'test'}
    writes.push({path,body})
    if(path==='accounts/switch'){
      arb.policies[engine]=body
      return {...body,status:'ok'}
    }
    if(path==='accounts/profile')arb.subscription_profiles[engine+':'+email]=body
    if(path==='accounts/prepare-fleet'){
      const id='account-codex-'+body.slot+'-'+machine
      status.connections.push({engine,machine_id:machine,connection_id:id,managed:true,auth_state:'unauthenticated'})
      return {prepared:[{connection_id:id,machine_id:machine,status:'prepared'}]}
    }
    return {session_id:'private',status:'ok'}
  }
  const call=accountManager(request)
  return {call,writes,usage,status,arb}
}
test('profil exact, aucune écriture sur un doublon actif ou une édition périmée',async()=>{
  const {call,writes,usage}=fixture()
  const {profile}=await call('a',{op:'details',...subject})
  const q={op:'save',...subject,before:profile,profile:{...profile,plan:'Studio',price:80}}
  await assert.rejects(call('a',{...q,profile:{...q.profile,cancelled:true}}))
  await assert.rejects(call('a',{...q,profile:{...q.profile,url:'https://example.test/usage'}}))
  await call('a',q)
  await assert.rejects(call('a',q))
  usage.subscriptions[1].logged_in=true
  await assert.rejects(call('a',{op:'refresh',...subject}))
  assert.equal(writes.length,1)
  assert.equal(writes[0].body.account_key,email)
})
test('connexion isolée sans déconnexion préalable, session réservée au demandeur',async()=>{
  const {call,writes}=fixture()
  const q={op:'connect',machine,...subject}
  await assert.rejects(call('a',{...q,machine:'ailleurs'}))
  await assert.rejects(call('a',{...q,op:'replace'}))
  const {ticket}=await call('a',q)
  assert.ok(ticket&&ticket!=='private')
  assert.deepEqual(writes.map(r=>r.path),['accounts/prepare-fleet','login/start'])
  assert.deepEqual(writes[0].body.machines,[machine])
  assert.equal(writes[1].body.logout_first,false)
  await assert.rejects(call('b',{op:'poll',ticket}))
  assert.equal((await call('a',{op:'poll',ticket})).code,'test')
  await call('a',{op:'cancel',ticket})
  await assert.rejects(call('a',{op:'poll',ticket}))
})
test('mot de passe du trousseau vérifié, conservé sur demande et jamais rejoué',async()=>{
  const sent=[]
  let phase='locked'
  const {call}=fixture((path,body)=>{
    if(path.startsWith('login/poll?'))return phase==='failed'?{running:false,exit_code:1,keychain_failed:true}:{running:true,keychain_locked:phase==='locked'}
    if(path!=='login/input'&&path!=='machines/keychain')return
    sent.push({path,...body})
    if((body.text||body.password)==='faux')return {status:'refused'}
    return {status:path==='login/input'?'sent':'saved'}
  })
  const {ticket}=await call('a',{op:'connect',machine,...subject})
  const unlock={op:'unlock',ticket,password:'bon',remember:true}
  await assert.rejects(call('a',unlock),/n’attend plus/)
  assert.equal((await call('a',{op:'poll',ticket})).locked,true)
  await assert.rejects(call('b',unlock),/autre appareil/)
  for(const password of ['','a\nb',null])await assert.rejects(call('a',{...unlock,password}),/illisible/)
  assert.equal((await call('a',{...unlock,password:'faux'})).refused,true)
  assert.equal((await call('a',{op:'poll',ticket})).locked,true)
  assert.equal((await call('a',{...unlock,remember:'oui'})).refused,false)
  assert.equal((await call('a',{op:'poll',ticket})).locked,false)
  await assert.rejects(call('a',unlock),/n’attend plus/)
  assert.deepEqual(sent.map(r=>r.remember_password),[true,false])
  phase='failed'
  assert.equal((await call('a',{op:'poll',ticket})).refused,true)
  const direct={op:'keychain',machine,password:'bon',remember:true}
  await assert.rejects(call('a',{...direct,remember:false}),/conservation/)
  await assert.rejects(call('a',{...direct,machine:'ailleurs'}),/inconnue/)
  assert.equal(sent.length,2)
  assert.equal((await call('a',{...direct,password:'faux'})).refused,true)
  assert.equal((await call('a',direct)).refused,false)
  assert.deepEqual(sent.at(-1),{path:'machines/keychain',machine_id:machine,password:'bon'})
})
test('le mode manuel exige un compte connecté et le parc relu',async()=>{
  const {call,writes}=fixture()
  const {policy}=await call('a',{op:'policy',engine})
  const q={op:'switch',engine,before:policy,mode:'manual'}
  await assert.rejects(call('a',q))
  await assert.rejects(call('a',{...q,email:'autre@example.test'}))
  await assert.rejects(call('a',{...q,email,before:{...policy,machines:['ailleurs']}}))
  assert.equal(writes.length,0)
})
test('aucune administration sur un simple lecteur ni via un poste sans contrôle',async t=>{
  const [a,b]=await stations(t)
  a.config.measurements=b.config.measurements=b.id
  b.config.peers[0].control=false
  b.config.tools=true
  b.config.portal={origin:'https://bureau.example.test',port:0,requireSSO:true}
  b.accountRequest=()=>{throw Error('Appel non attendu')}
  await b.open()
  await a.open()
  await assert.rejects(a.call('subscription',{op:'policy',engine}),/contrôle|gestion/)
  await assert.rejects(Promise.resolve().then(()=>a.station.invoke({name:'subscription',params:{op:'policy',engine}},'lecteur')),/gestion/)
})

test('le relais exige un ordre complet sans doublon et relit le résultat',async()=>{
  const {call,writes,usage}=fixture()
  const other='secours@example.test'
  usage.subscriptions.push({engine,logged_in:true,account_email:other})
  const {policy}=await call('a',{op:'policy',engine})
  const q={op:'switch',engine,before:policy,mode:'relay'}
  for(const order of [[email],[email,email],[email,'tiers@example.test']])await assert.rejects(call('a',{...q,order}))
  await call('a',{...q,order:[other,email]})
  assert.deepEqual(writes.map(r=>r.body.relay_order),[[other,email]])
  await assert.rejects(call('a',{...q,order:[email,other]}))
})
test('un remplacement vise une seule connexion, choisie quand l’adresse en a plusieurs',async()=>{
  const {call,writes,status}=fixture()
  const q={op:'replace',machine,...subject}
  await assert.rejects(call('a',q),/n’est plus connecté/)
  const link={machine_id:machine,engine,auth_state:'authenticated',account_email:email}
  status.connections.push({...link,connection_id:'source'},{...link,connection_id:'account-codex-studio-'+machine,managed:true})
  assert.deepEqual(await call('a',q),{choices:[['source','Connexion principale'],['account-codex-studio-'+machine,'Profil studio']]})
  await assert.rejects(call('a',{...q,connection:'base'}),/a changé/)
  assert.equal(writes.length,0,'Aucune déconnexion avant le choix.')
  const {ticket}=await call('a',{...q,connection:'account-codex-studio-'+machine})
  assert.equal(writes.length,1)
  assert.equal(writes[0].body.logout_first,true)
  assert.equal(writes[0].body.connection_id,'account-codex-studio-'+machine)
  await assert.rejects(call('a',{op:'code',ticket,text:'test'}))
})
test('une connexion mise de côté ne demande pas de choix',async()=>{
  const {call,writes,status}=fixture()
  const link={machine_id:machine,engine,auth_state:'authenticated',account_email:email}
  status.connections.push({...link,connection_id:'source',enabled:true},{...link,connection_id:'reserve',enabled:false})
  assert.ok((await call('a',{op:'replace',machine,...subject})).ticket)
  assert.equal(writes[0].body.connection_id,'source')
})
test('un compte déjà connecté est annoncé, même avec deux connexions, sans rien ouvrir',async()=>{
  const {call,writes,status}=fixture()
  const link={machine_id:machine,engine,auth_state:'authenticated',account_email:email}
  status.connections.push({...link,connection_id:'source'},{...link,connection_id:'doublon'})
  assert.deepEqual(await call('a',{op:'connect',machine,...subject}),{connected:true})
  assert.equal(writes.length,0)
})
test('une mesure de quota manquée ne rend pas la machine hors ligne',async()=>{
  const {call,usage,writes}=fixture()
  usage.machines[0].online=false
  assert.deepEqual((await call('a',{op:'hosts',engine})).machines,[machine])
  await call('a',{op:'connect',machine,...subject})
  assert.equal(writes[0].path,'accounts/prepare-fleet')
})
test('chaque refus de connexion nomme sa cause',async()=>{
  const q={op:'connect',machine,...subject}
  const limite='atelier : le registre contient 506 modèles, la limite est 512.'
  const refus=fixture(path=>path==='accounts/prepare-fleet'?{prepared:[],errors:[limite+'\n']}:undefined)
  await assert.rejects(refus.call('a',q),new Error(limite))
  const http=fixture(path=>{if(path==='accounts/prepare-fleet')throw Object.assign(Error('Lecture indisponible.'),{refusal:'Nom de compte invalide.'})})
  await assert.rejects(http.call('a',q),new Error('Nom de compte invalide.'))
  const panne=fixture(path=>{if(path==='accounts/prepare-fleet')throw Error('interne')})
  await assert.rejects(panne.call('a',q),/Action non confirmée/)
  const absente=fixture()
  absente.status.connections[0].auth_state='machine_unreachable'
  await assert.rejects(absente.call('a',q),/hors ligne/)
  await assert.rejects(fixture().call('a',{...q,machine:'ailleurs'}),/pas connue/)
  const vide=fixture()
  vide.status.connections[0].auth_state='binary_missing'
  await assert.rejects(vide.call('a',q),/connexion principale/)
  const verrou=fixture()
  verrou.status.connections.push({machine_id:machine,engine,connection_id:'source',auth_state:'keychain_locked',account_email:email})
  await assert.rejects(verrou.call('a',q),/trousseau/)
})
test('retrait multi-machines : filtre unauthenticated, empreinte sha256, confirmation et cas partiel/absent/refusé',async()=>{
  const admin='account-codex-admin-'+machine
  const autre='account-codex-studio-'+machine
  const inconnu='account-codex-unknown-'+machine
  const disparu='account-codex-disparu-'+machine
  const shaA='a'.repeat(64)
  const shaB='b'.repeat(64)
  const {call,writes,status}=fixture((path,body)=>{
    if(path!=='accounts/remove-fleet')return
    writes.push({path,body})
    if(!body.apply){
      return {applied:false,freed_models:3,files:'preserved',items:[
        {connection_id:admin,machine_id:machine,status:'removable',freed_models:3,sha256:shaA,reason:null},
        {connection_id:autre,machine_id:machine,status:'kept',freed_models:0,reason:'Ce profil est connecté.'},
        {connection_id:disparu,status:'absent',reason:'Connexion absente du registre.'}
      ]}
    }
    return {applied:true,freed_models:3,files:'preserved',items:[
      {connection_id:admin,machine_id:machine,status:'removed',freed_models:3,sha256:shaA,reason:null},
      {connection_id:autre,machine_id:machine,status:'partial',freed_models:0,sha256:shaB,reason:'Retiré de sa machine, mais pas encore partout. Relancez le retrait : il reprend où il s\'est arrêté.'},
      {connection_id:disparu,status:'absent',reason:'Connexion absente du registre.'}
    ]}
  })
  status.connections.push(
    {machine_id:machine,connection_id:admin,engine,managed:true,auth_state:'unauthenticated'},
    {machine_id:machine,connection_id:autre,engine,managed:true,auth_state:'authenticated',account_email:email},
    {machine_id:machine,connection_id:inconnu,engine,managed:true,auth_state:'unknown'}
  )
  // Seuls les profils isolés confirmés « unauthenticated » sont proposés au retrait.
  const {profiles}=await call('a',{op:'removable'})
  assert.deepEqual(profiles.map(p=>p.id),[admin])
  assert.equal(profiles[0].label,'Profil admin')
  assert.equal(profiles[0].state,'unauthenticated')

  for(const bad of [[],['base'],[admin,admin],Array.from({length:17},(_,i)=>'account-codex-p'+i+'-'+machine)]){
    await assert.rejects(call('a',{op:'removePreview',connections:bad}),/seize/)
    await assert.rejects(call('a',{op:'removeApply',connections:bad,expected:{}}),/seize/)
  }
  await assert.rejects(call('a',{op:'removeApply',connections:[admin]}),/Empreintes/)
  await assert.rejects(call('a',{op:'removeApply',connections:[admin],expected:{[admin]:'invalide'}}),/invalide/)
  assert.equal(writes.length,0)

  const preview=await call('a',{op:'removePreview',connections:[admin,autre,disparu]})
  assert.equal(preview.applied,false)
  assert.equal(preview.freedModels,3)
  assert.equal(preview.files,'preserved')
  assert.deepEqual(preview.items.map(i=>[i.connection_id,i.status,i.sha256,i.reason]),[
    [admin,'removable',shaA,''],
    [autre,'kept','','Ce profil est connecté.'],
    [disparu,'absent','','Connexion absente du registre.']
  ])
  assert.equal(writes[0].body.apply,false)

  const applied=await call('a',{op:'removeApply',connections:[admin,autre],expected:{[admin]:shaA,[autre]:shaB}})
  assert.equal(applied.applied,true)
  assert.equal(applied.freedModels,3)
  assert.equal(applied.items[0].status,'removed')
  assert.equal(applied.items[1].status,'partial')
  assert.equal(applied.items[2].status,'absent')
  assert.equal(writes[1].body.apply,true)
  assert.deepEqual(writes[1].body.expected,{[admin]:shaA,[autre]:shaB})

  const missingSha=fixture(path=>path==='accounts/remove-fleet'?{applied:false,freed_models:3,files:'preserved',items:[
    {connection_id:admin,machine_id:machine,status:'removable',freed_models:3}
  ]}:undefined)
  await assert.rejects(missingSha.call('a',{op:'removePreview',connections:[admin]}),/Empreinte/)

  const refusal=fixture(path=>{
    if(path==='accounts/remove-fleet')throw Object.assign(Error('Lecture indisponible.'),{refusal:'Profil introuvable sur cette machine.'})
  })
  await assert.rejects(refusal.call('a',{op:'removePreview',connections:[admin]}),new Error('Profil introuvable sur cette machine.'))
})
