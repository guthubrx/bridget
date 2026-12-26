import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync,copyFileSync,mkdirSync,existsSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { stations } from './stations.mjs'
import { sample } from './vault-witness.mjs'
import { setupVault } from './vault-lab.mjs'
import { provision,connectPeers } from '../main/peers.mjs'
import { receiveOnly } from '../main/vault-host.mjs'
import { exchange } from '../renderer/vault-packet.mjs'
const scope=()=>({post:'atelier',thread:randomUUID(),agent:randomUUID()})
const cli=node=>exchange(packet=>node.call('vault',{owner:'atelier',packet}))
const action={kind:'program',id:'controle'}

test('Deux postes et un portail, consentement par opération, révocation, aucun secret sur disque',async t=>{
  const [a,b]=await stations(t)
  setupVault(t,a,{owner:a.id,users:[b.id]})
  const home=setupVault(t,b,{owner:a.id},true)
  b.config.tools=true
  b.config.portal={port:0,origin:'https://test.example.org',requireSSO:true}
  await a.open()
  await b.open()
  assert.equal((await a.call('stations')).vault.local,true)
  const owner=await cli(a)
  await owner.ask({op:'temporary'})
  const device=randomUUID()
  const visit=packet=>b.station.invoke({name:'vault',params:{owner:a.id,packet}},device)
  const web=await exchange(visit)
  assert.equal(web.local,false)
  await web.ask({op:'join'})
  const invite=(await owner.ask({op:'status'})).requests[0]
  assert.equal(invite.mark,web.mark)
  await owner.ask({op:'decide',id:invite.id,yes:true})
  const key=sample(),context=scope()
  const request=await web.ask({op:'prepare',mode:'use',pasted:key,context,action,target:b.id})
  assert.equal(request.approved,false)
  assert.equal(request.action.name,'Contrôle de remise')
  assert.equal(existsSync(join(home,'total')),false)
  await owner.ask({op:'decide',id:request.id,yes:true})
  const result=await web.ask({op:'apply',id:request.id,context})
  assert.deepEqual(result,{kind:'program',status:0,hidden:true})
  assert.equal(readFileSync(join(home,'total'),'utf8'),'x')
  for(const node of [a,b]){
    for(const n of ['desktop.db','desktop.db-wal','desktop.db-shm']){
      const path=join(node.dir,n)
      if(existsSync(path))assert.ok(!readFileSync(path).includes(key))
    }
  }
  await assert.rejects(b.call('vault',{owner:b.id,packet:{op:'begin'}}))
  await assert.rejects(b.call('vault',{owner:a.id,packet:{op:'begin'}},a.id))
  await assert.rejects(b.call('vaultOpen',{owner:a.id},a.id))
  await owner.ask({op:'remove',id:invite.id})
  await assert.rejects(web.ask({op:'status'}))
  await a.call('windowClosed')
  await assert.rejects(owner.ask({op:'status'}))
  const again=await cli(a)
  assert.equal((await again.ask({op:'status'})).open,false)
})
test('Le destinataire de remise ne peut accéder aux fils, aux pages ou aux réglages',async t=>{
  const [a,b]=await stations(t)
  const isolated=a.dir+'.coffre'
  mkdirSync(isolated,{mode:0o700})
  const cert=provision(isolated,a.id)
  copyFileSync(b.certificate,join(isolated,'pairs',b.id+'.pem'))
  copyFileSync(cert,join(b.dir,'pairs',a.id+'.pem'))
  const home=setupVault(t,b,{...b.config,owner:a.id},true,b.dir)
  setupVault(t,a,{owner:a.id,users:[],receivers:[...a.config.peers]})
  a.config.peers=[]
  const host=await receiveOnly(home)
  t.after(()=>host.close())
  assert.equal(host.network.incoming(),true)
  await a.open()
  const client=await cli(a)
  await client.ask({op:'temporary'})
  const context=scope(),req=await client.ask({op:'prepare',mode:'use',target:b.id,action,pasted:sample(),context})
  assert.equal(req.approved,true)
  assert.equal((await client.ask({op:'apply',id:req.id,context})).status,0)
  assert.equal(readFileSync(join(home,'total'),'utf8'),'x')
  await assert.rejects(host.network.manage(a.id,{action:'list'}))
  const adversary=await connectPeers({dir:isolated,config:{...a.config,peers:[{...b.config, address:'127.0.0.1'}]}})
  t.after(()=>adversary.close())
  for(const name of ['tree','browser','readCode','vault'])await assert.rejects(adversary.call(b.id,{name,params:{}},'desktop'))
  await assert.rejects(adversary.manage(b.id,{action:'list'}))
  // La décision change pendant la négociation. La cible ne doit même pas
  // avoir reçu la préparation, donc le même identifiant reste disponible.
  const offer={action:'vaultDeliver',delivery:{op:'prepare',target:b.id,id:randomUUID(),action}}
  let allowed=true,checks=0
  const refused=adversary.manage(b.id,offer,()=>{++checks;return allowed})
  allowed=false
  await assert.rejects(refused)
  assert.equal(checks,1)
  assert.equal((await adversary.manage(b.id,offer,()=>true)).id,offer.delivery.id)
})
test('Pas de coffre sur un portail sans identification, même après association',async t=>{
  const [a]=await stations(t,['atelier'])
  setupVault(t,a,{owner:a.id})
  a.config.portal={port:0,origin:'https://test.example.org',requireSSO:false}
  a.config.tools=true
  await a.open()
  const device=randomUUID()
  assert.equal((await a.station.invoke({name:'stations',params:{}},device)).vault,undefined)
  await assert.rejects(Promise.resolve().then(()=>a.station.invoke({name:'vault',params:{owner:a.id,packet:{op:'begin'}}},device)))
})
