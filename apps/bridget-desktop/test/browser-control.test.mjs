import test from 'node:test'
import assert from 'node:assert/strict'
import { stations } from './stations.mjs'

test('le Mac autorise une seule association du portail, jamais son nom ou son voisin',async t=>{
  const [web,host]=await stations(t,['portail','mac'])
  const origin='https://bureau.example.test'
  web.config.portal={port:0,origin,requireSSO:true}
  web.config.tools=true
  host.config.portal={port:0,origin:'https://mac.example.test',requireSSO:false}
  host.config.peers[0].control=false
  await web.open()
  await host.open()
  const url='http://127.0.0.1:'+web.station.portal.address().port+'/bureau/'
  const headers={origin,'x-authenticated-sub':'titulaire'}
  async function associate(){
    const {code}=await web.call('deviceCode',{})
    const reply=await fetch(url+'pair',{method:'POST',redirect:'manual',headers,body:new URLSearchParams({code,name:'Navigateur'})})
    assert.equal(reply.status,303)
    const cookie=reply.headers.get('set-cookie').split(';')[0]
    return async(name,params={},station=host.id,extra={})=>{
      const r=await fetch(url+'api',{method:'POST',headers:{...headers,cookie,'content-type':'application/json'},
        body:JSON.stringify({name,station,params,...extra})})
      const res=await r.json()
      if(!res.ok)throw Error(res.error)
      return res.value
    }
  }
  const first=await associate(),other=await associate()
  const id=(await first('stations',{},'')).outboxOwner
  const grant={station:web.id,id,enabled:true}
  const project=host.store.project(host.dir)
  const agent=host.store.agent(project.id,{name:'Atelier',kind:'local'}).id
  const keys=[]
  const bind=()=>{
    host.station.service.commands.silenioSetKey=({key})=>{keys.push(key);return true}
    host.station.service.commands.silenioClearKey=()=>{keys.push('retrait');return true}
  }
  bind()
  const value={key:'essai-fictif'}
  await assert.rejects(first('silenioSetKey',value),/contrôle/i)
  assert.equal((await first('browserAccess')).enabled,false)
  await assert.rejects(first('browserControl',grant))
  await assert.rejects(first('browserControl',grant,''))
  await assert.rejects(web.call('browserControl',grant,host.id))
  assert.equal((await host.call('browserControl',grant)).enabled,true)
  assert.equal((await first('browserAccess')).enabled,true)
  assert.equal((await other('browserAccess')).enabled,false)
  await assert.rejects(other('silenioSetKey',{...value,device:id},host.id,{device:id}))
  await assert.rejects(other('silenioClearKey'))
  assert.equal((await first('transferInfo',{agent})).agent,agent)
  await assert.rejects(other('transferInfo',{agent}),/contrôle/i)
  const listed=await first('devices',{},'')
  assert.ok(!listed.unavailable.includes(host.config.label))
  assert.ok(listed.devices.every(d=>!('proof' in d)&&!('control' in d)))
  await assert.rejects(first('browserControl',grant))
  await assert.rejects(first('terminal',{}))
  await assert.rejects(first('vaultOpen',{}))
  await assert.rejects(first('silenioSetKey',{...value,_expectedStation:web.id}))
  await assert.rejects(other('deviceCode',{station:host.id},''),/contrôle/i)
  assert.equal((await first('deviceCode',{station:host.id},'')).code.length,9)
  assert.equal(await first('silenioSetKey',value),true)
  await host.close()
  await host.open()
  bind()
  assert.equal(await first('silenioClearKey'),true)
  await host.call('browserControl',{...grant,enabled:false})
  await assert.rejects(first('silenioClearKey'),/contrôle/i)
  await host.call('browserControl',grant)
  await web.call('deviceRevoke',{id})
  await assert.rejects(first('silenioSetKey',value))
  const again=await associate()
  await assert.rejects(again('silenioSetKey',value),/contrôle/i)
  await assert.rejects(host.call('browserControl',grant))
  assert.deepEqual(keys,['essai-fictif','retrait'])
})

test('accorder le contrôle exige la présence locale, la révocation prime',async t=>{
  const [web,host]=await stations(t,['portail','mac'])
  let count=0,ask=async()=>false
  host.presence=async purpose=>{count++;assert.equal(purpose,'browser');return ask()}
  web.config.portal={port:0,origin:'https://bureau.example.test',requireSSO:true}
  web.config.tools=true
  await web.open()
  await host.open()
  const {code}=await web.call('deviceCode',{})
  const reply=await fetch('http://127.0.0.1:'+web.station.portal.address().port+'/bureau/pair',{method:'POST',redirect:'manual',
    headers:{origin:web.config.portal.origin,'x-authenticated-sub':'titulaire'},body:new URLSearchParams({code,name:'Navigateur'})})
  assert.equal(reply.status,303)
  const id=web.store.one('SELECT id FROM devices').id
  const grant={station:web.id,id,enabled:true}
  await assert.rejects(host.call('browserControl',grant),/validation.*Mac/i)
  assert.equal(count,1)
  assert.equal(host.store.one('SELECT count(*) n FROM browser_grants').n,0)
  let signal,finish
  const started=new Promise(resolve=>{signal=resolve})
  ask=()=>new Promise(resolve=>{finish=resolve;signal()})
  const pending=host.call('browserControl',grant)
  await started
  await host.call('browserControl',{...grant,enabled:false})
  finish(true)
  await assert.rejects(pending)
  assert.equal(count,2)
  assert.equal(host.store.one('SELECT count(*) n FROM browser_grants').n,0)
})
