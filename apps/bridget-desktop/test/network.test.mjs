import test from 'node:test'
import { connectPeers } from '../main/peers.mjs'
import { stations } from './stations.mjs'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createConnection, createServer } from 'node:net'
import { setTimeout as wait } from 'node:timers/promises'
import { mkdtempSync, readFileSync, rmSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { startStation } from '../main/server.mjs'
import { ArchiveSync } from '../main/sync.mjs'
import { connectWindow, sendLocal } from '../main/connection.mjs'
import { Store } from '../main/store.mjs'
import { createPortal, Devices } from '../main/web.mjs'
import { allowedRemote, deviceCommands, handleRemote, exclusive } from '../main/network.mjs'

const origin='https://bureau.example.test'
function fixture(t){
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'bureau-')))
  const store=new Store(join(dir,'desktop.db'))
  const devices=new Devices(store)
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true})})
  return {dir,store,devices}
}
test('le Bureau propose une installation autonome sans exposer de données privées',async t=>{
  const {request,pair,calls}=await portal(t)
  const manifest=await request('bridget.webmanifest')
  assert.equal(manifest.status,200)
  assert.equal(manifest.headers.get('content-type'),'application/manifest+json')
  assert.match(manifest.headers.get('content-security-policy'),/manifest-src 'self'/)
  const install=await manifest.json()
  assert.equal(install.display,'standalone')
  assert.equal(install.start_url,'/bureau/')
  assert.equal(install.scope,'/bureau/')
  for(const image of install.icons){
    const response=await request(image.src)
    assert.equal(response.status,200)
    assert.equal(response.headers.get('content-type'),'image/png')
    const bytes=Buffer.from(await response.arrayBuffer())
    const size=image.sizes.split('x').map(Number)
    assert.deepEqual([bytes.readUInt32BE(16),bytes.readUInt32BE(20)],size)
  }
  assert.equal((await request('bridget.webmanifest',{},{'X-Authenticated-Sub':''})).status,403)
  assert.equal((await request('app.mjs')).status,401)
  const entry=await request(''),{cookie}=await pair()
  assert.match(await entry.text(),/rel="manifest" href="\.\/bridget\.webmanifest" crossorigin="use-credentials"/)
  const bureau=await (await request('',{},{cookie})).text()
  assert.match(bureau,/rel="manifest" href="\.\/bridget\.webmanifest" crossorigin="use-credentials"/)
  assert.match(bureau,/interactive-widget=resizes-content/)
  assert.equal(calls.length,0)
})

test('le portail distingue une association active, retirée ou absente sans contacter le poste',async t=>{
  const {request,post,pair,devices,store,calls}=await portal(t)
  const {cookie}=await pair()
  const check=headers=>request('session',{},headers).then(r=>r.json())
  assert.deepEqual(await check({}),{associated:false})
  assert.deepEqual(await check({cookie,'X-Authenticated-Sub':'autre'}),{associated:false})
  assert.deepEqual(await check({cookie}),{associated:true})
  assert.match(await (await request('',{},{'sec-fetch-site':'cross-site'})).text(),/check-session.js/)
  assert.doesNotMatch(await (await request('',{},{'sec-fetch-site':'same-origin'})).text(),/check-session.js/)
  assert.equal((await request('deconnecte',{},{cookie})).status,303)
  assert.equal(calls.length,0)
  store.run('UPDATE devices SET last=?',Date.now()-120000)
  const active=await post('api',JSON.stringify({name:'tree',params:{}}),{cookie})
  assert.equal(active.status,200)
  assert.match(active.headers.get('set-cookie'),/Max-Age=2592000; Path=\/bureau\/; HttpOnly; Secure; SameSite=Strict/)
  devices.revoke(devices.list()[0].id)
  assert.deepEqual(await check({cookie}),{associated:false})
  assert.match(await (await request('deconnecte',{},{cookie})).text(),/Navigateur non reconnu/)
})

async function portal(t,options={}){
  const {devices,...rest}=fixture(t)
  const calls=[]
  const server=createPortal({origin,devices,requireSSO:true,invoke:async (q,device)=>{
    calls.push({q,device})
    return {name:'Atelier'}
  },...options})
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>server.close())
  const url='http://127.0.0.1:'+server.address().port+'/bureau/'
  const request=(path,init={},headers={})=>fetch(url+path,{...init,redirect:'manual',headers:{'X-Authenticated-Sub':'test',...headers}})
  const post=(path,body,more={})=>request(path,{method:'POST',body},{origin,'content-type':path==='pair'?'application/x-www-form-urlencoded':'application/json',...more})
  const pair=async (more={})=>{
    const token=devices.issue()
    const result=await post('pair',new URLSearchParams({code:token.code,name:'Téléphone'}),more)
    return {token,result,cookie:result.headers.get('set-cookie')?.split(';')[0]}
  }
  return {...rest,devices,calls,request,post,pair}
}

for(const reprise of [false,true])test('arrêt du bureau avec une lecture en cours'+(reprise?' et une seconde requête sur la même connexion':''),{timeout:5000},async t=>{
  const {devices}=fixture(t)
  const code=devices.issue()
  const token=devices.use(code.code,'Téléphone','test')
  const entered=Promise.withResolvers(),release=Promise.withResolvers()
  let calls=0
  const server=createPortal({origin,devices,invoke:async()=>{
    calls++
    entered.resolve()
    await release.promise
    return 'lecture terminée'
  }})
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  const socket=createConnection(server.address().port,'127.0.0.1')
  const closed=once(server,'close',{signal:AbortSignal.timeout(2000)})
  t.after(()=>{release.resolve();socket.destroy();if(server.listening)server.close()})
  let received=''
  socket.setEncoding('utf8')
  socket.on('data',data=>{received+=data})
  const body=JSON.stringify({name:'changes',params:{}})
  const query=['POST /bureau/api HTTP/1.1','Host: bureau.example.test','Origin: '+origin,
    'X-Authenticated-Sub: test','Cookie: __Secure-BridgetBureau='+token,'Connection: keep-alive',
    'Content-Type: application/json','Content-Length: '+Buffer.byteLength(body),'',body].join('\r\n')
  socket.write(query)
  await entered.promise
  server.close()
  if(reprise){
    const pending=once(server,'request')
    socket.write(query)
    await pending
  }
  release.resolve()
  await Promise.all([closed,once(socket,'end')])
  assert.equal(calls,1)
  assert.match(received,/200 OK[\s\S]*lecture terminée/)
  if(reprise)assert.match(received,/503 Service Unavailable[\s\S]*pas été transmise/)
})

test('la fenêtre fermée ne permet pas une seconde ouverture de la même base',t=>{
  const {dir}=fixture(t)
  const release=exclusive(dir)
  assert.throws(()=>exclusive(dir),/déjà/)
  release()
  exclusive(dir)()
})

test('le logo officiel identifie le bureau avant et après association sans exposer les autres actifs',async t=>{
  const {request,pair}=await portal(t)
  const file='vendor/bridget-logo.svg'
  const source=readFileSync(new URL('../../../assets/branding/bridget-logo.svg',import.meta.url),'utf8')
  const check=async (headers={})=>{
    const page=await request('',{},headers)
    assert.ok((await page.text()).includes('rel="icon" type="image/svg+xml" href="'+file+'"'))
    const logo=await request(file,{},headers)
    assert.equal(logo.status,200)
    assert.equal(logo.headers.get('content-type'),'image/svg+xml')
    assert.equal(await logo.text(),source)
  }
  assert.equal((await request(file,{},{'X-Authenticated-Sub':''})).status,403)
  assert.equal((await request('vendor/openai.svg')).status,401)
  await check()
  await check({cookie:(await pair()).cookie})
})

test('portail, accès aux ressources et aux données, code à usage unique et révocation immédiate',async t=>{
  const {request,post,pair,devices,calls}=await portal(t)
  assert.equal((await request('')).status,200)
  assert.equal((await request('',{},{'X-Authenticated-Sub':''})).status,403)
  assert.equal((await request('app.mjs')).status,401)
  const body=JSON.stringify({name:'tree',params:{}})
  assert.equal((await post('api',body)).status,401)
  const {token,result,cookie}=await pair()
  assert.equal(result.status,303)
  assert.ok(cookie)
  const set=result.headers.get('set-cookie')
  assert.match(set,/HttpOnly/)
  assert.match(set,/Secure/)
  assert.match(set,/SameSite=Strict/)
  const refused=await post('pair',new URLSearchParams({code:token.code,name:'Autre'}))
  assert.equal(refused.status,403)
  const retry=await refused.text()
  assert.match(retry,/role="alert"/)
  assert.match(retry,/name="code"/)
  assert.equal(retry.includes(token.code),false)
  assert.equal((await request('app.mjs',{},{cookie})).status,200)
  const auth=await request('',{},{cookie})
  assert.match(auth.headers.get('set-cookie'),/Max-Age=2592000/,'chaque visite prolonge l’association')
  assert.match(auth.headers.get('cache-control'),/no-store/)
  assert.match(await auth.text(),/connect-src 'self'/)
  assert.equal((await request('main/server.mjs',{},{cookie})).status,404)
  assert.equal((await post('api',body,{cookie,origin:'http://bureau.example.test'})).status,403)
  assert.equal((await post('api',body,{cookie,origin:''})).status,403)
  assert.equal((await post('api',body,{cookie,'sec-fetch-site':'cross-site'})).status,403)
  assert.equal((await post('api',body,{cookie,'X-Authenticated-Sub':'autre'})).status,401)
  assert.equal((await post('api',body,{cookie})).status,200)
  assert.equal(calls.length,1)
  const [device]=devices.list()
  assert.equal(device.name,'Téléphone')
  assert.equal(JSON.stringify(device).includes(cookie.split('=')[1]),false)
  devices.revoke(device.id)
  assert.equal((await post('api',body,{cookie})).status,401)
  assert.equal((await request('app.mjs',{},{cookie})).status,401)
  assert.equal(calls.length,1)
})

test('la page indique la ligne exacte du poste, même après un code refusé',async t=>{
  const {request,post,devices}=await portal(t,{label:'Mac & <atelier>'})
  const landing=await request('')
  const rejected=await post('pair',new URLSearchParams({code:'invalide',name:'Téléphone'}))
  assert.equal(rejected.status,403)
  for(const response of [landing,rejected]){
    const html=await response.text()
    assert.match(html,/ligne <strong>Mac &amp; &lt;atelier&gt;<\/strong>/)
    assert.match(html,/Afficher un code/)
    assert.doesNotMatch(html,/pour cette adresse|<atelier>|invalide/)
  }
  const {code}=devices.issue()
  assert.equal((await post('pair',new URLSearchParams({name:'Ordinateur',code:code.match(/.{3}/g).join(' ')}))).status,303)
})

test('le retrait pendant la lecture verrouille la page sans restituer de contenu',async t=>{
  const started=Promise.withResolvers(),wait=Promise.withResolvers()
  const {pair,post,devices}=await portal(t,{invoke:async()=>{started.resolve();await wait.promise;return {secret:'donnée tardive'}}})
  const {cookie}=await pair()
  const res=post('api',JSON.stringify({name:'tree',params:{}}),{cookie})
  await started.promise
  devices.revoke(devices.list()[0].id)
  wait.resolve()
  const reply=await res
  assert.equal(reply.status,401)
  assert.equal((await reply.text()).includes('donnée tardive'),false)
})

test('accès expiré, taille des requêtes, cadence et aucun contournement par un autre statut',async t=>{
  const {devices,post,pair}=await portal(t)
  const token=devices.issue()
  assert.throws(()=>devices.use(token.code,'écran','test',token.expires+1))
  const {cookie}=await pair()
  assert.equal((await post('api','{',{cookie})).status,400)
  assert.equal((await post('api','x'.repeat(1100000),{cookie})).status,413)
  assert.equal((await post('api','{}',{cookie,'content-type':'text/plain'})).status,415)
  let response
  for(let n=0;n<10;n++)response=await post('pair','code=inutile&name=essai')
  assert.equal(response.status,429)
  assert.match(await response.text(),/une minute/)
})

test('le navigateur a les commandes de la fenêtre, sauf le terminal',async()=>{
  for(const name of ['terminal','input','openFiles','openDocument','revealDocument','vault','vaultOpen','vaultClosed','diffusion','console','page','deviceCode','devicePolicy','deviceRevoke','devices','peer','constructor','__proto__',
    'transferInfo','prepareTransfer','commitTransfer','abortTransfer']){
    assert.equal(allowedRemote(name,{}),false,name)
    await assert.rejects(handleRemote({commands:{[name]:()=>true}},{name,params:{}}),/poste/)
  }
  assert.equal(allowedRemote('decision'),true)
  // Un pair ne gère jamais les appareils d'un autre poste par ce chemin.
  assert.deepEqual([...deviceCommands].sort(),['deviceCode','devicePolicy','deviceRevoke','devices'])
  for(const name of ['confirm','decisionResult','agent','project','folders','editProject','settings','spawn','preview','folder','diff','link','syncControl','pieceData'])
    assert.equal(allowedRemote(name,{}),true,name)
  // Toute commande de la fenêtre absente du navigateur est un choix écrit ici.
  const window=readFileSync(new URL('../preload.cjs',import.meta.url),'utf8').match(/const methods = \[([\s\S]*?)\]/)[1].match(/'(\w+)'/g).map(x=>x.slice(1,-1))
  assert.deepEqual(window.filter(n=>!allowedRemote(n,{})).sort(),['abortTransfer','browser','browserControl','closeReady','commitTransfer','copy','deviceCode','devicePolicy','deviceRevoke','devices','diffusion','displayPosts','external','input','limitChange',
    'openDocument','openFiles','overview','page','pageBounds','prepareTransfer','profileWake','profileWakeInfo','ready','resumeTransfer','revealDocument','savePiece','stations','subscription','terminal','transferInfo','vault','vaultOpen','version'])
  for(const name of ['label','unlabel','setAgentLabels','reorderTree','setQuickAccess']){
    assert.equal(allowedRemote(name,{}),true,name)
  }
  // Un client distant ne peut jamais usurper source='t3' (manual:false)
  const seenRemote=[]
  await handleRemote({commands:{setAgentLabels:p=>{seenRemote.push(p);return {updated:1}}}},{name:'setAgentLabels',params:{agents:['a1'],add:['l1'],manual:false}})
  assert.equal(seenRemote[0].manual,true)
  assert.equal(allowedRemote('intervene',{operation:'respond',args:{decision:'accept'}}),true)
  assert.equal(allowedRemote('draft',{}),true)
  const service={commands:{tree:()=>({view:{private:true},prefs:{},projects:[]}),draft:q=>q}}
  await assert.rejects(handleRemote(service,{name:'tree',station:'autre',params:{}}),/relais/)
  const q={name:'draft',params:{id:randomUUID(),text:'une note'}}
  assert.deepEqual(await handleRemote(service,q),q.params)
})

test('un service hors fenêtre conserve le même fil et arbitre deux éditeurs concurrents',async t=>{
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'bureau-')))
  const config={id:'atelier',label:'Atelier'}
  const station=await startStation({dir,config})
  t.after(async()=>{await station.stop();rmSync(dir,{recursive:true,force:true})})
  const call=(name,params={})=>sendLocal(dir,{name,params})
  const store=station.service.store
  const p=store.project(dir),a=store.agent(p.id,{name:'Alice',kind:'local'})
  const f=await call('newThread',{agent:a.id})
  const first=await call('tree')
  assert.equal(first.station.id,'atelier')
  const q={name:'draft',params:{id:f.id,version:0,text:'local'}}
  const results=await Promise.allSettled([sendLocal(dir,q),station.invoke({...q,params:{...q.params,text:'mobile'}},'mobile')])
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1)
  await call('windowClosed')
  assert.equal((await call('thread',{id:f.id})).version,1)
  assert.notEqual((await call('changes')).revision,first.revision)
  assert.equal((await call('health')).busy,false)
  await assert.rejects(station.invoke({name:'input',params:{}},'mobile'),/poste/)
  await assert.rejects(startStation({dir,config}),/déjà/)
  await station.stop()
  const back=await startStation({dir,config})
  try{assert.equal((await call('thread',{id:f.id})).version,1)}
  finally{await back.stop()}
})

test('clé Silenio : appareil associé et origine du portail requis', async t=>{
  const {post,pair,calls}=await portal(t)
  const {cookie}=await pair()
  for(const name of ['silenioSetKey','silenioClearKey']){
    const body=JSON.stringify({name,params:name==='silenioSetKey'?{key:'fictive-uniquement'}:{}})
    assert.equal((await post('api',body)).status,401)
    assert.equal((await post('api',body,{cookie,origin:'https://autre.example'})).status,403)
    assert.equal((await post('api',body,{cookie})).status,200)
  }
  assert.deepEqual(calls.map(c=>c.q.name),['silenioSetKey','silenioClearKey'])
})

test('un pair sans droit de contrôle ne peut pas gérer la clé Silenio',async t=>{
  const [a,b]=await stations(t)
  b.config.peers.find(p=>p.id===a.id).control=false
  await a.open()
  await b.open()
  for(const name of ['silenioSetKey','silenioClearKey']){
    await assert.rejects(a.call(name,{},b.id),/poste de contrôle/)
  }
})

test('deux postes communiquent directement et refusent les commandes locales ou un second saut',async t=>{
  const [a,b]=await stations(t)
  b.config.portal={port:0,origin,requireSSO:true}
  await a.open()
  await b.open()
  const p=b.store.project(b.dir)
  const person=b.store.agent(p.id,{name:'Alice',kind:'local'})
  const f=await b.call('newThread',{agent:person.id})
  assert.equal((await a.call('tree',{},b.id)).station.id,b.id)
  assert.equal((await a.call('tree')).agents.length,0)
  await a.call('draft',{id:f.id,version:0,text:'sur le bon poste'},b.id)
  assert.equal((await b.call('thread',{id:f.id})).draft.text,'sur le bon poste')
  await assert.rejects(a.call('terminal',{id:p.id},b.id),/poste/)
  await assert.rejects(a.station.invoke({station:b.id,name:'deviceCode',params:{}},'web'),/poste/)
  assert.equal((await a.call('deviceCode',{station:b.id})).code.length,9)
  assert.ok(!(await a.call('thread',{id:f.id},b.id)).offline)
  await b.close()
  const copy=await a.call('thread',{id:f.id},b.id)
  assert.ok(copy.offline&&copy.offline<=Date.now())
  assert.equal(copy.draft.text,'sur le bon poste')
  assert.ok((await a.call('tree',{},b.id)).offline)
  await assert.rejects(a.station.invoke({station:b.id,name:'tree',params:{}},'web'),/injoignable/)
  await assert.rejects(a.call('draft',{id:f.id,version:1,text:'ne pas renvoyer'},b.id),/injoignable/)
  assert.equal((await a.call('health')).id,a.id)
  await b.open()
  assert.equal((await a.call('thread',{id:f.id},b.id)).draft.text,'sur le bon poste')
})

test('un navigateur associé transfère le suivi vocal vers lui via un autre poste',async t=>{
  const [web,host]=await stations(t,['portail','salon'])
  web.config.portal={port:0,origin,requireSSO:true}
  await web.open()
  await host.open()
  const p=host.store.project(host.dir)
  const agent=host.store.agent(p.id,{name:'Rapporteur',kind:'local'})
  const thread=(await host.call('newThread',{agent:agent.id})).id
  const url='http://127.0.0.1:'+web.station.portal.address().port+'/bureau/'
  const device=randomUUID()
  function request(params,headers={}){
    return fetch(url+'api',{method:'POST',headers:{origin,'x-authenticated-sub':'titulaire',
      'content-type':'application/json',...headers},body:JSON.stringify({name:'voiceFollow',
        station:host.id,params:{device,...params}})})
  }
  async function associate(name){
    const {code}=await web.call('deviceCode',{})
    const reply=await fetch(url+'pair',{method:'POST',redirect:'manual',
      headers:{origin,'x-authenticated-sub':'titulaire'},body:new URLSearchParams({code,name})})
    assert.equal(reply.status,303)
    const cookie=reply.headers.get('set-cookie').split(';')[0]
    return async params=>{
      const response=await request(params,{cookie})
      const {value,error}=await response.json()
      assert.equal(response.status,200,error)
      return value
    }
  }
  const phone=await associate('Téléphone')
  assert.equal((await request({action:'poll'})).status,401)
  const transferred=await phone({action:'set',mode:'transfer',thread})
  assert.deepEqual(transferred.threads,[thread])
  const tablet=await associate('Tablette')
  assert.deepEqual((await tablet({action:'poll'})).threads,[])
  assert.deepEqual((await tablet({action:'set',mode:'also',thread})).threads,[thread])
  assert.deepEqual((await phone({action:'poll'})).threads,[thread])

  const remote=(params)=>web.call('voiceFollow',{device,...params},host.id)
  assert.deepEqual((await remote({action:'poll'})).threads,[])
  assert.deepEqual((await remote({action:'set',mode:'transfer',thread})).threads,[thread])
  assert.deepEqual((await phone({action:'poll'})).threads,[])
  assert.deepEqual((await tablet({action:'poll'})).threads,[])
  await assert.rejects(web.call('voiceFollow',{action:'poll',device:'portail:desktop:'+device},host.id),
    /reconnaître cet appareil/)
})

test('un autre poste, même de confiance, ne répond pas pour le destinataire demandé',async t=>{
  const [a,b,c]=await stations(t,['atelier','maison','calcul'])
  a.config.peers.find(p=>p.id===b.id).port=c.config.port
  c.config.peers=c.config.peers.filter(p=>p.id!==a.id)
  await a.open()
  await b.open()
  await c.open()
  await assert.rejects(a.call('tree',{},b.id),/identité|injoignable/)
  await assert.rejects(a.call('tree',{},c.id),/identité|injoignable/)
  await assert.rejects(a.call('tree',{},'inconnu'),/associé/)
})

test('fermer la fenêtre sur un flux vivant et la rouvrir sans erreur ni nouvelle commande',async t=>{
  const [a]=await stations(t,['atelier'])
  await a.open()
  const open=async()=>{
    const {promise,resolve}=Promise.withResolvers()
    const w=connectWindow({dir:a.dir,emit:resolve})
    assert.equal((await promise).type,'service-ready')
    return w
  }
  for(let i=0;i<2;i++){
    const window=await open()
    window.close()
    await a.call('health')
  }
  assert.equal(a.store.one('select count(*) n from jobs').n,0)
})

test('un port de pair indisponible au démarrage laisse le poste local ouvert et revient sans renvoi',async t=>{
  const [a,b]=await stations(t)
  const occupied=createServer()
  occupied.listen(a.config.port,a.config.bind)
  await once(occupied,'listening')
  t.after(()=>{if(occupied.listening)occupied.close()})
  await a.open()
  const profile=a.store.project(a.dir)
  assert.equal((await a.call('health')).incoming,false)
  assert.equal((await a.call('tree')).projects[0].id,profile.id)
  await b.open()
  await new Promise(resolve=>occupied.close(resolve))
  for(let i=0;i<60&&!(await a.call('health')).incoming;i++)await wait(100)
  assert.equal((await a.call('health')).incoming,true)
  const result=await b.call('tree',{},a.id)
  assert.equal(result.projects[0].id,profile.id)
  assert.equal(result.jobs.length,0)
})

test('un favori ou une connexion au site ne suffit pas pour lire la consommation',async t=>{
  const entered=Promise.withResolvers(),release=Promise.withResolvers()
  const {post,pair,devices}=await portal(t,{invoke:async(q,d)=>{
    entered.resolve(d)
    await release.promise
    return {confidential:'valeur privée'}
  }})
  const body=JSON.stringify({name:'overview',params:{days:7}})
  assert.equal((await post('api',body)).status,401)
  const {cookie}=await pair()
  assert.equal((await post('api',body,{cookie,'x-authenticated-sub':'autre'})).status,401)
  const running=post('api',body,{cookie})
  devices.revoke(await entered.promise)
  release.resolve()
  const res=await running
  assert.equal(res.status,401)
  assert.doesNotMatch(await res.text(),/valeur privée/)
})

test('mesures réservées au contrôle, sans relais et sans effet sur les échanges si une version manque',async t=>{
  const [source,viewer,guest]=await stations(t,['centre','poste','visite'])
  source.config.peers.find(p=>p.id===guest.id).control=false
  for(const node of [source,viewer,guest])node.config.measurements=source.id
  let reads=0
  source.measure=async({days})=>{reads++;return {days,now:1234,samples:[],missions:[]}}
  await source.open()
  await viewer.open()
  await guest.open()
  assert.equal(allowedRemote('overview',{}),false)
  assert.equal(allowedRemote('anchors',{}),false)
  assert.equal((await viewer.call('overview',{days:7})).now,1234)
  assert.equal(reads,1)
  await assert.rejects(guest.call('overview',{days:7}),/contrôle|autoris|indisponible/i)
  await assert.rejects(viewer.call('overview',{days:7,host:'ailleurs'}))
  await assert.rejects(viewer.call('overview',{days:365}))
  assert.equal(reads,1)
  await source.close()
  await assert.rejects(viewer.call('overview',{days:1}),/injoignable|indisponible/i)
  assert.ok((await viewer.call('tree')).agents)
})

test('les adresses de quota restent réservées à la fenêtre locale et au portail de gestion associé',async t=>{
  const [source,management,guest]=await stations(t,['centre','gestion','simple'])
  for(const node of [source,management,guest])node.config.measurements=source.id
  for(const node of [management,guest])node.config.portal={origin,port:0,requireSSO:true}
  management.config.tools=true
  source.measure=async()=>({now:1234,placementsAvailable:true,accounts:[{email:'compte@example.test',label:'Studio',
    placements:[{id:'poste-cible',state:'connect'}]}]})
  const params={days:7,limits:true}
  async function web(node){
    const url='http://127.0.0.1:'+node.station.portal.address().port+'/bureau/'
    const {code}=await node.call('deviceCode',{})
    const response=await fetch(url+'pair',{method:'POST',redirect:'manual',body:new URLSearchParams({code,name:'Téléphone'}),
      headers:{origin,'x-authenticated-sub':'titulaire'}})
    assert.equal(response.status,303)
    const cookie=response.headers.get('set-cookie').split(';')[0]
    return async (principal='titulaire',extra={})=>fetch(url+'api',{method:'POST',headers:{origin,cookie,
      'x-authenticated-sub':principal,'content-type':'application/json'},
      body:JSON.stringify({name:'overview',params,withAccountEmail:true,...extra})})
  }
  await source.open()
  await management.open()
  await guest.open()
  const owner=await web(management),simple=await web(guest)
  // Vérifier aussi l'ordre des lectures dans les deux sens : aucun relevé
  // réutilisé côté source ne doit franchir la frontière d'accès.
  for(const get of [simple,owner,owner,simple]){
    const response=await get()
    assert.equal(response.status,200)
    assert.match(response.headers.get('cache-control'),/no-store/)
    const {value}=await response.json()
    assert.equal(value.accounts[0].email,get===owner?'compte@example.test':undefined)
    assert.equal(value.placementsAvailable,get===owner?true:undefined)
    assert.equal(value.accounts[0].placements?.[0]?.id,get===owner?'poste-cible':undefined)
  }
  assert.equal((await owner('autre')).status,401)
  assert.equal((await simple('titulaire',{params:{...params,withAccountEmail:true}})).status,400)
  const efficiency={step:'day',machine:'all',provider:'all',project:'all',offset:60}
  assert.equal((await simple('titulaire',{params:{days:7,efficiency}})).status,400)
  const directed={params:{...params,connections:true}}
  assert.equal((await simple('titulaire',directed)).status,400)
  assert.equal((await (await owner('titulaire',directed)).json()).value.accounts[0].placements[0].id,'poste-cible')
  assert.equal((await guest.call('overview',params)).accounts[0].email,'compte@example.test')
})

test('un lecteur ancien ne masque pas les mesures et les références restent dans le service',async t=>{
  const [source,viewer,older]=await stations(t,['centre','poste','ancien'])
  source.config.measurements=source.id
  viewer.config.measurements=source.id
  older.config.peers.find(p=>p.id===source.id).control=false
  const secret=randomUUID()
  source.measure=async({days})=>({days,now:1234,samples:[],missions:[{id:randomUUID(),request:secret,owner:secret,child:secret}]})
  await source.open()
  await viewer.open()
  await older.open()
  const incomplete=await source.call('overview',{days:7},older.id)
  assert.equal(incomplete.linksAvailable,false)
  assert.doesNotMatch(JSON.stringify(incomplete),new RegExp(secret))
  const read=()=>source.call('overview',{days:7},viewer.id)
  const [a,b]=await Promise.all([read(),read()])
  assert.equal(a.linksAvailable,true)
  assert.deepEqual(a,b)
  assert.equal(a.missions[0].link,null)
  await assert.rejects(older.call('overview',{days:7}),/indisponibles/)
  assert.ok((await older.call('tree')).agents)
})

test('un favori survit à la première association sans élargir le droit de lecture',async t=>{
  const {request,post,devices}=await portal(t,{tools:true})
  const target='?view=energy&tab=cost&window=30'
  const head=await request(target,{method:'HEAD'})
  assert.equal(head.status,200)
  assert.equal(await head.text(),'')
  assert.equal((await request('overview.mjs',{method:'HEAD'})).status,401)
  const html=await (await request(target+'&token=SECRET&return=https://ailleurs')).text()
  assert.match(html,/Ouvrir mon bureau/)
  assert.doesNotMatch(html,/outils/)
  assert.match(html,/manageOnly/)
  assert.equal((await request('vendor/service-controls.mjs')).status,200)
  assert.equal((await request('vendor/service-../overview.mjs')).status,401)
  assert.equal((await request('account-admin.mjs')).status,401)
  assert.doesNotMatch(html,/SECRET|ailleurs|app\.mjs/)
  assert.equal((await request('portal-entry.js')).status,200)
  assert.equal((await request('overview.mjs')).status,401)
  const response=await post('pair',new URLSearchParams({code:devices.issue().code,name:'Téléphone',favorite:target+'&token=SECRET'}))
  assert.equal(response.headers.get('location'),'/bureau/'+target)
  const cookie=response.headers.get('set-cookie').split(';')[0]
  const inbox=await request(target,{},{cookie})
  assert.equal(inbox.status,200)
  const policy=inbox.headers.get('content-security-policy')
  assert.match(policy,/frame-src https:\/\/[^/]+\/bureau\/render\.html https:\/\/[^/]+\/bureau\/vendor\/diagram\.html https:\/\/[^/]+\/bureau\/vendor\/direct\.html(?:;|$)/)
  assert.match(policy,/script-src 'self';/)
  const direct=await request('vendor/direct.html',{},{cookie})
  assert.equal(direct.status,200)
  const isolation=direct.headers.get('content-security-policy')
  assert.match(isolation,/^sandbox allow-scripts; default-src 'none'/)
  assert.doesNotMatch(isolation,/allow-same-origin|allow-popups|connect-src|unsafe-eval/)
  const preview=await request('render.html',{},{cookie})
  assert.match(preview.headers.get('content-security-policy'),/^sandbox allow-scripts; default-src 'none'/)
  assert.doesNotMatch(preview.headers.get('content-security-policy'),/allow-same-origin|allow-popups/)
  assert.match(await inbox.text(),/portal-entry\.js/)
  assert.equal((await request('index.html?view=energy',{},{cookie})).status,404)
  assert.equal((await post('api?view=energy','{}',{cookie})).status,404)
})
test('un autre portail ne donne pas accès aux outils de gestion',async t=>{
  const {request,pair}=await portal(t,{tools:true,requireSSO:false})
  assert.doesNotMatch(await (await request('?view=settings')).text(),/outils\?|portal-entry\.js/)
  const {cookie}=await pair()
  assert.equal((await request('vendor/service-controls.mjs',{},{cookie})).status,404)
  const auth=await request('?view=settings',{},{cookie})
  assert.match(await auth.text(),/frame-src https:\/\/[^/]+\/bureau\/render\.html https:\/\/[^/]+\/bureau\/vendor\/diagram\.html https:\/\/[^/]+\/bureau\/vendor\/direct\.html;/)
})

test('un poste ancien ne renvoie pas une erreur technique de lecture',async t=>{
  const [a]=await stations(t,['centre'])
  a.config.measurements=a.id
  a.measure=()=>({now:1234,samples:[]})
  await a.open()
  await assert.rejects(a.call('overview',{days:7}),/Mettez à jour le service de mesures/)
})

test('le droit de rapprochement est explicite et ne donne aucun droit de gestion',async t=>{
  const [a,b,c]=await stations(t,['centre','poste','visite'])
  b.config.measurements=a.id
  const centre=b.config.peers.find(p=>p.id===a.id)
  for(const p of b.config.peers)p.control=false
  let admin
  b.network=context=>{
    admin=context.admin
    return connectPeers(context)
  }
  await b.open()
  const run=(from,action='anchors')=>Promise.resolve().then(()=>admin(from,{action,refs:[],nonce:randomUUID()}))
  for(const from of [c.id,a.id]){
    await assert.rejects(run(from),/ne peut pas consulter/)
    await assert.rejects(run(from,'anchorScope'),/ne peut pas consulter/)
  }
  centre.readLinks=true
  assert.deepEqual(await run(a.id),[])
  await assert.rejects(run(a.id,'issue'),/contrôle/)
  await assert.rejects(run(c.id),/ne peut pas consulter/)
})

test('deux périodes concurrentes, références minimales et liens reçus incomplets ou décalés',async t=>{
  const [a,b]=await stations(t,['centre','archives'])
  a.config.measurements=a.id
  b.config.measurements=a.id
  b.config.peers[0].control=false
  b.config.peers[0].readLinks=true
  const owners=[randomUUID(),randomUUID(),randomUUID()]
  const missions=owners.map(owner=>({id:randomUUID(),owner,child:randomUUID(),request:randomUUID()}))
  const hidden=missions[2]
  a.measure=({days})=>({now:1234,days,samples:[],missions:days===7?missions.slice(0,1):missions})
  let damage,reads=0,passed
  a.network=async context=>{
    const mesh=await connectPeers(context)
    return {...mesh,async manage(to,q){
      const res=await mesh.manage(to,q)
      if(q.action!=='anchors')return res
      reads++
      passed=q.refs
      return damage?damage(res):res
    }}
  }
  await a.open()
  await b.open()
  const p=b.store.project(b.dir)
  const expected=owners.slice(0,2).map((owner,index)=>{
    const agent=b.store.agent(p.id,{name:'Équipe '+index,address:owner,kind:'contact'})
    const f=b.store.newThread(agent.id)
    b.store.run("INSERT INTO origins(thread,source,remote,address,originRoot) VALUES(?,'t3',?,?,'/projet')",f.id,randomUUID(),owner)
    return f.id
  })
  const read=(days=30)=>a.call('overview',{days},b.id)
  const [first,second]=await Promise.all([read(7),read(30)])
  assert.ok(first.linksAvailable&&second.linksAvailable)
  assert.equal(reads,2)
  assert.equal(first.missions[0].link.thread,expected[0])
  assert.deepEqual(second.missions.map(m=>m.link?.thread),[...expected,undefined])
  await read()
  assert.equal(passed.length,2)
  for(const v of Object.values(hidden))assert.ok(!JSON.stringify(passed).includes(v))
  for(const modify of [r=>r.toReversed(),r=>r.slice(1),()=>({}),r=>[{...r[0],link:{...r[0].link,extra:'SECRET'}},r[1]],
    r=>[{...r[0],link:{...r[0].link,proof:'both',message:-1}},r[1]]]){
    damage=modify
    const bad=await read()
    assert.equal(bad.linksAvailable,false)
    assert.ok(bad.missions.every(m=>m.link===null))
    assert.ok(!JSON.stringify(bad).includes('SECRET'))
  }
  damage=null
  assert.ok((await read()).linksAvailable)
  a.config.peers[0].control=false
  const sent=reads
  assert.equal((await read()).linksAvailable,false)
  assert.equal(reads,sent)
})

test('un autre poste peut entrer et consulter le suivi pendant la recopie du journal',async t=>{
  const [a,b]=await stations(t)
  await a.open()
  await b.open()
  const p=b.store.project(b.dir)
  const person=b.store.agent(p.id,{name:'Alice',kind:'local'})
  const f=await b.call('newThread',{agent:person.id})
  const copy=Promise.withResolvers(),pending=Promise.withResolvers()
  let finished=false
  t.mock.getter(ArchiveSync.prototype,'checkpoint',function(){
    if(this.dir!==b.dir||finished)return
    pending.resolve(true)
    return copy.promise
  })
  const read=a.call('thread',{id:f.id},b.id)
  try{
    assert.equal(await Promise.race([pending.promise,read.then(()=>false)]),true)
    assert.equal((await b.call('health')).id,b.id)
    assert.equal((await a.call('syncStatus',{},b.id)).mode,'off')
    assert.ok((await a.call('changes',{},b.id)).revision)
    const list=a.call('tree',{},b.id)
    const found=await Promise.race([Promise.all([list,read]),wait(700,null)])
    assert.ok(found,'La liste et le fil doivent rester accessibles avant la fin de la recopie')
    assert.ok(found[0].agents.some(agent=>agent.id===person.id))
    assert.equal(found[1].id,f.id)
    assert.equal(b.store.writes.size,0)
  }finally{finished=true;copy.resolve()}
  const result=await read
  assert.ok(!result.offline)
  assert.equal(result.id,f.id)
  assert.equal(result.messages.length,0)
})

test('les lectures Efficacité partagent le cache par filtre, sans confondre période, actualisation et simulation',async t=>{
  const [a]=await stations(t,['centre'])
  a.config.measurements=a.id
  let calls=0
  a.measure=({efficiency,days,simulation})=>{
    calls++
    if(simulation)return {now:1234,simulation:{simulated_api_usd:2,window_days:days}}
    return {now:1234,window_days:days,step:efficiency.step,series:[],kpis:{total_tasks:0}}
  }
  await a.open()
  const efficiency={step:'day',machine:'all',provider:'all',project:'all',offset:60}
  const read=(extra={})=>a.call('overview',{days:7,efficiency,...extra})
  await Promise.all([read(),read()])
  await read()
  assert.equal(calls,1)
  await read({days:30})
  await read({efficiency:{...efficiency,project:'studio'}})
  await read({refresh:true})
  assert.equal(calls,4)
  const simulation={produce_s_to_a_pct:80,standalone_s_to_a_pct:50,verify_s_to_a_pct:100,escalation_to_s_pct:20,preverify_a_to_b:true}
  assert.equal((await read({simulation})).simulation.simulated_api_usd,2)
  assert.equal((await read()).kpis.total_tasks,0)
  assert.equal(calls,5)
})

test('depuis un navigateur : ouvrir un projet, arrêter avec accord, relire une décision, sans rien accorder par défaut',async t=>{
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'bureau-'))),station=await startStation({dir,config:{id:'atelier',label:'Atelier'}})
  t.after(async()=>{await station.stop();rmSync(dir,{recursive:true,force:true})})
  const web=(name,params={})=>station.invoke({name,params},'téléphone')
  const home=await web('folders')
  assert.equal(home.parent,null,'on ne remonte pas au-dessus des dossiers personnels')
  assert.ok(home.entries.every(e=>!e.name.startsWith('.')&&e.path.startsWith(home.path)))
  for(const path of ['/etc','..','/',home.path+'/../..'])await assert.rejects(web('folders',{path}),/dossier/i,path)
  await assert.rejects(web('project',{path:'/etc'}),/accessible|dossier/)
  assert.equal(await web('project'),null,'aucun dossier choisi, aucun projet')
  const p=station.service.store.project(dir),a=station.service.store.agent(p.id,{name:'Alice',kind:'local'}),f=await web('newThread',{agent:a.id})
  assert.ok(f.id)
  // Sans accord explicite de la page, l'arrêt ne part pas.
  let stopped=0
  station.service.actions.intervene=async()=>{stopped++;return {key:'k',details:{},payload:{}}}
  assert.equal(await web('intervene',{key:'k',operation:'cancel'}),null)
  assert.equal(stopped,0)
  await web('intervene',{key:'k',operation:'cancel',confirmed:true})
  assert.equal(stopped,1)
  assert.equal(await web('decisionResult',{id:'inconnue'}),null)
  await web('group',{project:p.id,data:{name:'Façades'}})
  assert.ok((await web('tree')).groups.some(g=>g.name==='Façades'))
})

test('un navigateur associé gère les appareils et reste associé tant qu’il sert',async t=>{
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'bureau-')))
  const station=await startStation({dir,config:{id:'atelier',label:'Atelier',portal:{port:0,origin,requireSSO:false}}})
  t.after(async()=>{await station.stop();rmSync(dir,{recursive:true,force:true})})
  const web=(name,params={})=>station.invoke({name,params},'téléphone')
  const {code}=await web('deviceCode')
  assert.match(code,/^\d{9}$/)
  const url='http://127.0.0.1:'+station.portal.address().port+'/bureau/pair',day=86400000
  const paired=await fetch(url,{method:'POST',redirect:'manual',headers:{origin},body:new URLSearchParams({code,name:'Tablette'})})
  const cookie=paired.headers.get('set-cookie').split(';')[0]
  const [device]=(await web('devices')).devices
  assert.equal(device.name,'Tablette')
  // Vingt-neuf jours plus tard, une visite rend un mois entier.
  station.service.store.run('UPDATE devices SET last=?,expires=? WHERE id=?',Date.now()-29*day,Date.now()+day,device.id)
  assert.equal((await fetch(url.replace(/pair$/,''),{headers:{cookie}})).status,200)
  assert.ok((await web('devices')).devices[0].expires>Date.now()+29*day)
  await web('deviceRevoke',{id:device.id})
  assert.deepEqual((await web('devices')).devices,[])
  assert.throws(()=>station.invoke({name:'deviceCode',params:{},station:'ailleurs'},'téléphone'),/inaccessible/)
})

test('les durées restent dans le profil et une consultation de la passerelle ne prolonge rien',async t=>{
  const {request,pair,devices,store}=await portal(t)
  const {cookie}=await pair()
  const defaults={days:30,idle:1800,maximum:28800}
  assert.deepEqual({...devices.policy()},defaults)
  const now=Date.now()
  store.run('UPDATE devices SET last=?',now-120000)
  const read=async()=>await (await request('session-policy',{},{cookie})).json()
  assert.deepEqual(await read(),{associated:true,idle:1800,maximum:28800})
  assert.equal(devices.list()[0].last,now-120000)
  const unlimited={days:0,idle:0,maximum:0}
  devices.configure(unlimited)
  assert.deepEqual({...new Devices(store).policy()},unlimited)
  assert.equal(devices.list()[0].expires,Number.MAX_SAFE_INTEGER)
  assert.deepEqual(await read(),{associated:true,idle:0,maximum:0})
  assert.match((await request('',{},{cookie})).headers.get('set-cookie'),/Max-Age=34560000/)
  for(const key of Object.keys(defaults))assert.throws(()=>devices.configure({...defaults,[key]:-1}),/invalide/)
  assert.deepEqual({...devices.policy()},unlimited)
  devices.configure({days:7,idle:900,maximum:86400})
  assert.equal(devices.list()[0].expires,devices.list()[0].last+7*86400000)
  store.run('UPDATE devices SET expires=?',now-1)
  devices.configure(unlimited)
  assert.equal((await read()).associated,false)
  const second=await pair()
  devices.revoke(devices.list()[0].id)
  assert.equal((await (await request('session-policy',{},{cookie:second.cookie})).json()).associated,false)
  devices.configure(defaults)
  assert.deepEqual({...devices.policy()},defaults)
})

test('les consultations longues laissent passer la conversation et son envoi sans répétition',async t=>{
  const [a,b]=await stations(t)
  const release=Promise.withResolvers(),occupied=Promise.withResolvers()
  let running=0,peak=0,writes=0
  const samples=[]
  const receiver=await connectPeers({config:b.config,dir:b.dir,receive:async q=>{
    if(q.name==='changes'){
      peak=Math.max(peak,++running)
      if(running===4)occupied.resolve()
      await release.promise
      running--
    }
    if(q.name==='send')writes++
    return {name:q.name}
  }})
  const client=await connectPeers({config:a.config,dir:a.dir,tracer:{recordPeer:s=>samples.push(s)}})
  const call=name=>client.call(b.id,{name,params:{id:'conversation'}},'poste')
  const readers=Array.from({length:6},()=>call('changes'))
  try{
    await occupied.promise
    const interactive=Promise.all([call('thread'),call('send'),call('receipt')])
    const result=await Promise.race([interactive,wait(1000,null,{ref:false})])
    release.resolve()
    await interactive
    assert.deepEqual(result,[{name:'thread'},{name:'send'},{name:'receipt'}])
    assert.equal(peak,4)
    await Promise.all([call('thread'),call('receipt')])
    for(const name of ['thread','receipt'])assert.equal(samples.filter(s=>s.name===name&&s.reused).length,1)
    assert.equal(writes,1)
    assert.equal(samples.find(s=>s.name==='send').reused,false)
  }finally{
    release.resolve()
    await Promise.allSettled(readers)
    await client.close()
    await receiver.close()
  }
})

test('deux postes isolés, dépôt et relecture sous charge puis retour du destinataire',async t=>{
  const [a,b]=await stations(t)
  const {stageSummary}=await import('../renderer/timings.mjs')
  const occupied=Promise.withResolvers(),release=Promise.withResolvers()
  const receipts=new Map(),samples=[]
  let readers=0,authorized=true
  // Les deux extrémités de test partagent une horloge monotone. Le service
  // fictif mesure uniquement le transport entre postes, sans inférence.
  const receive=async({name,params})=>{
    if(!authorized)throw Error('Accès retiré')
    if(name==='changes'){
      if(++readers===4)occupied.resolve()
      await release.promise
      return {}
    }
    const {key}=params
    if(name==='send'){
      assert.ok(!receipts.has(key))
      receipts.set(key,performance.now())
      return {key}
    }
    assert.equal(name,'receipt')
    return {key,received:receipts.has(key)}
  }
  const listen=()=>connectPeers({config:b.config,dir:b.dir,receive})
  let server=await listen()
  const client=await connectPeers({config:a.config,dir:a.dir})
  const call=(name,key)=>client.call(b.id,{name,params:{key}},'poste')
  const add=(stage,start,end)=>samples.push({kind:'stage',stage,durationMs:end-start,ok:true})
  const submit=async mode=>{
    const key=randomUUID(),start=performance.now()
    assert.deepEqual(await call('send',key),{key})
    add(mode,start,receipts.get(key))
    assert.deepEqual(await call('receipt',key),{key,received:true})
    add(mode+'Confirmation',start,performance.now())
    return key
  }
  const pending=[]
  try{
    for(let i=0;i<100;i++)await submit('repos')
    for(let i=0;i<4;i++)pending.push(call('changes'))
    await occupied.promise
    let last
    for(let i=0;i<100;i++)last=await submit('charge')
    release.resolve()
    await Promise.all(pending)
    authorized=false
    await assert.rejects(call('receipt',last),/Accès retiré/)
    await server.close()
    await assert.rejects(call('receipt',last))
    authorized=true
    const start=performance.now()
    server=await listen()
    assert.deepEqual(await call('receipt',last),{key:last,received:true})
    add('reprise',start,performance.now())
    assert.equal(receipts.size,200)
    const times=stageSummary(samples)
    t.diagnostic(JSON.stringify(times))
    for(const mode of ['repos','charge']){
      assert.equal(times[mode].count,100)
      assert.equal(times[mode+'Confirmation'].count,100)
      assert.ok(times[mode].p95Ms<1000)
      assert.ok(times[mode+'Confirmation'].p95Ms<2000)
    }
    assert.ok(times.reprise.count===1&&times.reprise.p95Ms<3000)
  }finally{
    release.resolve()
    await Promise.allSettled(pending)
    await client.close()
    await server.close()
  }
})

test('362 - le réseau peut être fermé avant la base, la nouvelle révision exige le retour du poste',async t=>{
  const [owner,relay]=await stations(t)
  await owner.open()
  await relay.open()
  const poll=()=>relay.station.invoke({station:owner.id,name:'changes',params:{}},'web')
  const before=await poll()
  assert.ok(before.revision)
  const service=owner.station.service,close=service.close.bind(service)
  let observed=false
  service.close=async()=>{
    try{
      assert.equal(owner.store.db.isOpen,true)
      await assert.rejects(poll(),/Poste injoignable/)
      observed=true
    }finally{await close()}
  }
  await owner.close()
  assert.equal(observed,true)
  await owner.open()
  const after=await poll()
  assert.ok(after.revision)
  assert.notEqual(after.revision,before.revision)
})

test('363 T024 - le renouvellement du flux Web n’interrompt ni l’appareil associé ni les échanges',async t=>{
  let subscriptions=0
  const {request,pair,devices}=await portal(t,{
    subscribe:()=>{
      subscriptions++
      return ()=>{}
    },
  })
  const {cookie}=await pair()
  const before=devices.list()
  assert.equal(before.length,1)
  const openStream=async()=>{
    const ac=new AbortController()
    const res=await request('events',{signal:ac.signal},{cookie})
    assert.equal(res.status,200)
    assert.match(res.headers.get('content-type')||'',/text\/event-stream/)
    ac.abort()
    await res.body?.cancel?.().catch(()=>{})
  }
  await openStream()
  await openStream()
  assert.equal(subscriptions,2)
  assert.equal(devices.list().length,1)
  assert.equal(devices.list()[0].id,before[0].id)
  const policy=await (await request('session-policy',{},{cookie})).json()
  assert.equal(policy.associated,true)
})

test('poste en redémarrage, attendre sa connexion avant de transmettre le brouillon une fois',async t=>{
  const [portal,host]=await stations(t)
  await host.open()
  const p=host.store.project(host.dir)
  const person=host.store.agent(p.id,{name:'Alice',kind:'local'})
  const f=await host.call('newThread',{agent:person.id})
  await host.close()
  await portal.open()
  const start=wait(140).then(()=>host.open())
  try{
    await portal.call('draft',{id:f.id,version:0,text:'une seule fois',_expectedStation:host.id},host.id)
  }finally{await start}
  const row=await host.call('thread',{id:f.id})
  assert.equal(row.draft.text,'une seule fois')
  assert.equal(row.version,1)
})

test('un retrait pendant la reconnexion interdit la transmission au retour du poste',async t=>{
  const [portal,host]=await stations(t)
  const mesh=await connectPeers(portal)
  t.after(()=>mesh.close())
  let allowed=true,received=0
  const blocked=assert.rejects(mesh.call(host.id,{name:'send',params:{}},'web',()=>allowed),/injoignable/)
  await wait(60)
  allowed=false
  const remote=await connectPeers({config:host.config,dir:host.dir,receive:()=>{received++}})
  t.after(()=>remote.close())
  await blocked
  assert.equal(received,0)
})
