import test from 'node:test'
import assert from 'node:assert/strict'
import {Store} from '../main/store.mjs'

const full='é漢🌍'.repeat(50000)
test('150 000 caractères multilingues restent intacts dans le brouillon et la file',t=>{
  const store=new Store(':memory:')
  t.after(()=>store.close())
  const p=store.project('/atelier')
  const a=store.agent(p.id,{name:'Atelier',kind:'auto'})
  const f=store.newThread(a.id)
  const {version}=store.draft(f.id,f.version,{text:full,files:[]})
  assert.equal(store.getThread(f.id).draft.text,full)
  const msg=store.waiting.add({thread:f.id,target:a.id,text:'Initial'})
  store.waiting.mark(msg.id,"held")
  store.waiting.edit(msg.id,full)
  for(const text of [full+'a','texte\ud83c','\udffftexte']){
    assert.throws(()=>store.draft(f.id,version,{text,files:[]}),/caractère/)
    assert.throws(()=>store.waiting.edit(msg.id,text),/caractère/)
    assert.throws(()=>store.waiting.add({thread:f.id,target:a.id,text}),/caractère/)
    assert.equal(store.getThread(f.id).draft.text,full)
    assert.equal(store.waiting.one(msg.id).text,full)
    assert.equal(store.waiting.list(f.id).length,1)
  }
})

test('les décomptes de la saisie et de la remise respectent les caractères complets',async()=>{
  const {checkDraft,checkLocalContext,characters}=await import('../renderer/text-size.mjs')
  const {checkTransport}=await import('../main/text-transport.mjs')
  assert.equal(characters(full),150000)
  checkDraft(full)
  checkLocalContext([{content:full}])
  assert.throws(()=>checkLocalContext([{content:'a'},{content:full}]),/limite locale/)
  for(const s of ['a'.repeat(65536),'é'.repeat(32768),'🌍'.repeat(16384)]){
    checkTransport(s)
    assert.throws(()=>checkTransport(s+'a'),/64 Kio.*1 octet\./)
    assert.throws(()=>checkTransport(s+'🟧',true),/4 octets.*Aucune pièce transférée/)
  }
  assert.throws(()=>checkTransport('🌍'.slice(0,1)),/caractère/)
})

test('les extraits du contexte local et des citations conservent les caractères entiers',async()=>{
  const {localExcerpt}=await import('../renderer/text-size.mjs')
  const {referenceText}=await import('../main/branches.mjs')
  const suffix='🌍'+'é'.repeat(4999)
  const prior=localExcerpt
  assert.ok(prior(suffix)===suffix)
  const shortened=prior('a'+suffix)
  assert.ok(shortened.isWellFormed()&&shortened.endsWith(suffix))
  assert.match(shortened,/début.*non recopié/u)
  const full='a'.repeat(11999)+'🌍'
  const quote=body=>referenceText({one:()=>({body})},[{message:1,role:'user',time:0}])
  assert.ok(quote(full).endsWith(full))
  const excerpt=quote(full+'z')
  assert.ok(excerpt.isWellFormed()&&excerpt.includes(full))
  assert.match(excerpt,/fin du message non recopiée/u)
})

test('la citation de 4 000 caractères accepte les caractères sur deux unités et refuse le suivant',async()=>{
  const {references}=await import('../main/branches.mjs')
  const quote='é'.repeat(159)+'🌍'.repeat(3841)
  const store={one:()=>({role:'user',body:quote+'x'})}
  const [ref]=references(store,'fil',[{message:1,quote}])
  assert.ok(ref.quote===quote)
  assert.equal(ref.excerpt,'é'.repeat(159)+'🌍')
  assert.throws(()=>references(store,'fil',[{message:1,quote:quote+'x'}]),/trop long/)
})

test('le reçu local indique les réductions sans transmettre les anciens textes ni leurs données privées',async t=>{
  const {prepareLocalHistory}=await import('../main/branches.mjs')
  const s=new Store(':memory:'),p=s.project('/projet'),agent=s.agent(p.id,{kind:'local',name:'Local'})
  t.after(()=>s.close())
  const f=s.newThread(agent.id)
  for(let i=0;i<6;i++){
    const key=crypto.randomUUID()
    const text=i===5?'donnée privée '+('🌍'.repeat(5000)):'question '+i
    s.begin({thread:f.id,kind:'local',key,text,version:i,payload:{target:agent.id}})
    s.claim(key)
    s.progress(key,'finished',{body:'réponse '+i})
  }
  const ordinary=await prepareLocalHistory(s,f,agent)
  assert.equal(ordinary.messages.length,10)
  assert.equal(ordinary.messages[0].content,'question 1')
  assert.equal(ordinary.coverage.messages,10)
  assert.equal(ordinary.coverage.shortened,1)
  assert.equal(ordinary.coverage.older,true)
  assert.ok(!JSON.stringify(ordinary.coverage).includes('question'))
  const seen=[]
  const protectedHistory=await prepareLocalHistory(s,f,agent,async text=>{
    seen.push(text)
    return {text:text.startsWith('donnée privée')?'[masqué]':text}
  })
  assert.equal(seen.length,10)
  assert.ok(seen[8].startsWith('donnée privée'))
  assert.equal(protectedHistory.messages[8].content,'[masqué]')
  assert.equal(protectedHistory.coverage.shortened,0)
  assert.equal(protectedHistory.coverage.older,true)
  await assert.rejects(prepareLocalHistory(s,f,agent,async()=>{throw Error('protection indisponible')}),/protection indisponible/)
})

test('363 - les consignes gardent 100 000 caractères entiers et un refus préserve la version précédente',t=>{
  const store=new Store(':memory:')
  t.after(()=>store.close())
  const p=store.project('/atelier')
  const mandate='🌍é'.repeat(50000)
  const a=store.agent(p.id,{name:'Atelier',kind:'auto',mandate})
  assert.equal(store.must('agents',a.id).mandate,mandate)
  for(const value of [mandate+'z','incomplet\udc01',123]){
    assert.throws(()=>store.agent(p.id,{id:a.id,mandate:value}),/caractère/)
    assert.equal(store.must('agents',a.id).mandate,mandate)
  }
})

test('363 - un extrait choisi conserve 100 000 caractères et ne modifie pas le destinataire en cas de refus',t=>{
  const store=new Store(':memory:')
  t.after(()=>store.close())
  const p=store.project('/atelier')
  const a=store.agent(p.id,{name:'Atelier',kind:'auto'})
  const b=store.agent(p.id,{name:'Seconde lecture',kind:'auto'})
  const f=store.newThread(a.id)
  const context='文🌍'.repeat(50000)
  assert.equal(store.changeTarget(f.id,b.id,{},context).handoff,context)
  for(const value of [context+'z','incomplet\ud83c',false,null]){
    assert.throws(()=>store.changeTarget(f.id,a.id,{},value),/caractère|extrait/)
    const current=store.getThread(f.id)
    assert.equal(current.target,b.id)
    assert.equal(current.handoff,context)
  }
  assert.equal(store.changeTarget(f.id,b.id,{},null).handoff,null)
})

test('363 - le journal prévoit aussi les octets d’échappement du texte avant la copie',async()=>{
  const {checkTransport,directBodyBytes}=await import('../main/text-transport.mjs')
  const body='🌍'.repeat(960*1024/4)
  checkTransport(body,false,directBodyBytes)
  assert.throws(()=>checkTransport(body+'a',true,directBodyBytes),/960 Kio.*1 octet.*Aucune pièce/)
  assert.throws(()=>checkTransport('\n'.repeat(480*1024)+'a',true,directBodyBytes),/960 Kio.*1 octet/)
})
