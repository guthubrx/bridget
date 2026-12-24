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
    s.run("INSERT INTO jobs(key,thread,project,kind,phase,payload,child,started,details) VALUES(?,?,?,'mission','finished','{}',?,?,'{}')",randomUUID(),f.id,p.id,child,started)
  assert.equal(bridge.addressOf(s.must('agents',own.id)),current)
  let answer={advisors:[{agent_id:current,scope:'all'},{agent_id:contact.address,scope:'project'},{agent_id:randomUUID(),scope:'all'},{agent_id:'x',scope:'all'}]}
  bridge.read=async(_p,args)=>{assert.deepEqual(args,['advisor','list','--json']);if(!answer)throw Error('commande inconnue');return answer}
  assert.deepEqual(await bridge.advisors(p),{[own.id]:'all',[contact.id]:'project'})
  answer={advisors:[{agent_id:before,scope:'all'}]}
  assert.deepEqual(await bridge.advisors(p),{})
  answer=null
  assert.equal(await bridge.advisors(p),null,'un service plus ancien ne propose pas ce rôle')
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
