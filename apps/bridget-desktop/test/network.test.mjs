import test from 'node:test'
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
import { connectWindow, sendLocal } from '../main/connection.mjs'
import { Store } from '../main/store.mjs'
import { createPortal, Devices } from '../main/web.mjs'
import { allowedRemote, handleRemote, exclusive } from '../main/network.mjs'

const origin='https://bureau.example.test'
function fixture(t){
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'bureau-')))
  const store=new Store(join(dir,'desktop.db'))
  const devices=new Devices(store)
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true})})
  return {dir,store,devices}
}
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

test('le navigateur et les pairs ne peuvent ni ouvrir un terminal, ni accorder des droits, ni choisir une adresse réseau',async()=>{
  for(const name of ['terminal','input','project','openFiles','attach','preview','folder','settings','editProject','spawn',
    'archiveImport','archiveList','console','page','deviceCode','deviceRevoke','peer','confirm','decision','constructor','__proto__']){
    assert.equal(allowedRemote(name,{}),false,name)
    await assert.rejects(handleRemote({commands:{[name]:()=>true}},{name,params:{}}),/poste/)
  }
  assert.equal(allowedRemote('intervene',{operation:'respond',args:{decision:'accept'}}),false)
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
