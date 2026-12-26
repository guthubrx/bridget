import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {Store} from '../main/store.mjs'
import {handleRemote} from '../main/network.mjs'

function sample(t){
  const s=new Store(':memory:'),now=Date.now()
  t.after(()=>s.close())
  const project=s.project('/projet')
  const agent=s.agent(project.id,{kind:'contact',name:'Rapporteur',address:randomUUID()})
  const thread=s.newThread(agent.id).id,other=s.newThread(agent.id).id
  const mac=randomUUID(),phone=randomUUID()
  const send=(device,action,params={},time=now)=>s.voiceFollow.request({device,action,...params},time)
  const set=(device,mode,id=thread)=>send(device,'set',{thread:id,mode})
  const poll=device=>send(device,'poll',{},now+500)
  const claim=(device,id)=>send(device,'claim',{thread,id},now+500)
  const message=(text,meta={},time=now+100,id=thread)=>s.message(id,'assistant',text,{meta,time})
  return {s,now,thread,other,mac,phone,send,set,poll,claim,message}
}

test('le transfert vise un seul appareil, l’ajout permet deux écoutes indépendantes',t=>{
  const {s,now,thread,other,mac,phone,set,poll,claim,message}=sample(t)
  const ancienne=message('Conservée dans le fil',{},now-1000)
  assert.ok(ancienne)
  assert.equal(s.voiceFollow.managed(thread),false)
  set(mac,'transfer')
  set(mac,'also',other)
  assert.equal(s.voiceFollow.managed(thread),true)
  assert.equal(poll(mac).next,null)
  const first=message('Nouveau rapport')
  assert.deepEqual(poll(mac).next,{id:first,thread})
  assert.equal(poll(phone).next,null)
  set(phone,'transfer')
  assert.equal(claim(mac,first).claimed,false)
  assert.deepEqual(poll(mac).threads,[other])
  assert.deepEqual(poll(phone).threads,[thread])
  set(mac,'also')
  assert.equal(claim(phone,first).claimed,true)
  assert.equal(claim(phone,first).claimed,false)
  assert.equal(claim(mac,first).claimed,true)
  assert.equal(poll(mac).next,null)
  set(phone,'stop')
  const second=message('Rapport suivant',{},now+200)
  assert.deepEqual(poll(mac).next,{id:second,thread})
  assert.deepEqual(poll(phone).threads,[])
})

test('lecture d’un réveil ou d’un autre agent, une seule conclusion par tour',t=>{
  const {s,now,thread,mac,set,poll,claim,message}=sample(t)
  set(mac,'transfer')
  s.message(thread,'integration','Réveil programmé par Bridget',{time:now+5})
  s.message(thread,'agent','Demande d’un autre agent',{time:now+10})
  message('Travail en cours',{turn:'t3:1',status:'running',partial:true},now+11)
  message('Hérité de la branche',{inherited:true},now+12)
  message('Ce tour a échoué',{status:'failed'},now+13)
  assert.equal(poll(mac).next,null)
  const done=message('Conclusion du rapporteur',{turn:'t3:1',status:'completed'},now+14)
  message('Même conclusion synchronisée',{turn:'t3:1',status:'completed'},now+15)
  assert.deepEqual(poll(mac).next,{id:done,thread})
  assert.equal(claim(mac,done).claimed,true)
  assert.equal(poll(mac).next,null)
  const peer=message('Résultat demandé par un autre agent',{turn:'t3:2',status:'completed'},now+16)
  assert.deepEqual(poll(mac).next,{id:peer,thread})
})

test('une fin de réponse en cours devient lisible et un fil archivé arrête l’écoute',t=>{
  const {s,now,thread,mac,set,poll,message}=sample(t)
  const id=message('Réponse en cours',{partial:true},now-10)
  set(mac,'transfer')
  assert.equal(poll(mac).next,null)
  s.run('UPDATE messages SET meta=? WHERE id=?',JSON.stringify({status:'completed',ended:now+10}),id)
  assert.deepEqual(poll(mac).next,{id,thread})
  s.run('UPDATE threads SET archived=1 WHERE id=?',thread)
  assert.deepEqual(poll(mac),{threads:[],next:null})
  assert.throws(()=>set(mac,'also'),/Rouvrez/)
})

test('le portail impose son identité associée pour l’écoute',async t=>{
  const {s,thread,mac,phone,poll}=sample(t)
  const service={store:s,commands:{voiceFollow:q=>s.voiceFollow.request(q)}}
  await handleRemote(service,{name:'voiceFollow',params:{device:mac,action:'set',mode:'transfer',thread}},phone)
  assert.deepEqual(poll(mac).threads,[])
  assert.deepEqual(poll(phone).threads,[thread])
})

test('la mosaïque limite le sondage du poste distant et sait nommer la prochaine voix',t=>{
  const {s,now,thread,other,mac,set,send,message}=sample(t)
  set(mac,'also')
  set(mac,'also',other)
  message('Fil hors écran',{},now+1)
  const id=message('Fil dans la mosaïque',{},now+2,other)
  const poll=send(mac,'poll',{scope:[other],detail:true},now+500)
  assert.equal(poll.next.id,id)
  assert.deepEqual(poll.threads,[other])
  assert.equal(poll.next.agent,s.getThread(other).agent)
  assert.equal(poll.next.time,now+2)
  assert.notEqual(thread,other)
  assert.throws(()=>send(mac,'poll',{scope:[null]}),/de lecture/)
})
