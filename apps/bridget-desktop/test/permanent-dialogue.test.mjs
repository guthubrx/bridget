import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {randomUUID,createHash} from 'node:crypto'
import {Actions} from '../main/actions.mjs'
import {permission} from '../main/service.mjs'
import {Store} from '../main/store.mjs'
import {messageCaption} from '../renderer/message-state.mjs'

function session(t){
  const dir=mkdtempSync(join(tmpdir(),'bridget-dialogue-'))
  const file=join(dir,'bureau.db')
  const b={s:new Store(file),task:randomUUID(),child:randomUUID(),owner:randomUUID(),calls:[],state:'working'}
  t.after(()=>{if(b.s.db.isOpen)b.s.close();rmSync(dir,{recursive:true,force:true})})
  const p=b.s.project(dir)
  b.s.editProject(p.id,{settings:{bridget:true}})
  b.p=b.s.must('projects',p.id)
  b.s.setPref('owner:'+p.identity,b.owner)
  const a=b.s.agent(p.id,{kind:'auto',name:'Pilote'})
  b.f=b.s.newThread(a.id,'Quai')
  const bridge={catalogue:async()=>[],call:async(p,name,args,check)=>{
    check?.()
    b.calls.push(name)
    if(name==='bridget_send'){
      b.sent=args
      throw Error('Coupure après transmission')
    }
    if(name==='bridget_ledger'){
      assert.deepEqual(args,{action:'read',id:b.sent.id,target:b.child,digest:createHash('sha256').update(b.sent.body).digest('hex')})
      return {id:b.sent.id,status:'ok',sender:b.owner,target:b.child,digest:args.digest,
        body_bytes:Buffer.byteLength(b.sent.body),delivery_status:'recu',...b.proof?.()}
    }
    if(name==='bridget_task_cancel')return {task_id:b.task,child_agent_id:b.cancelChild??b.child,round:1,status:'cancelling'}
    return {task_id:b.task,child_agent_id:b.child,status:b.state,round:1,factual_summary:{stop_confirmed:b.stopped}}
  }}
  const open=()=>new Actions({store:b.s,workspace:{content:async()=>[],head:async()=>null},bridge,emit:()=>{}})
  b.actions=open()
  b.reopen=()=>{b.s.close();b.s=new Store(file);b.actions=open()}
  b.send=text=>b.actions.send({key:randomUUID(),thread:b.f.id,target:b.f.target,text,version:b.s.getThread(b.f.id).version})
  return b
}

test('la précision perdue est rapprochée par clé et empreinte après redémarrage, sans second envoi',async t=>{
  const b=session(t),job=await b.send('Première étape')
  const {waiting}=await b.send('Précision')
  await assert.rejects(b.actions.held({operation:'now',id:waiting}),/Coupure/)
  const {waiting:next}=await b.send('Suite')
  b.reopen()
  assert.equal(b.s.waiting.one(waiting).state,'unknown')
  const read=()=>b.actions.checkNoticeReceipts([b.p],Date.now()+3600000)
  await Promise.all([read(),read()])
  assert.equal(b.s.waiting.first(b.f.id).id,next)
  const messages=b.s.thread(b.f.id).messages.filter(m=>m.meta.receipt===waiting)
  assert.equal(messages.length,1)
  assert.equal(messages[0].job,job.key)
  assert.equal(messages[0].meta.confirmedCopy,1)
  await read()
  assert.deepEqual(b.calls,['bridget_auto_delegate','bridget_send','bridget_ledger'])
})

test('une confirmation contradictoire ou reçue après révocation ne débloque pas la suite',async t=>{
  const b=session(t)
  await b.send('Première étape')
  const {waiting}=await b.send('Précision')
  await assert.rejects(b.actions.held({operation:'now',id:waiting}),/Coupure/)
  let time=Date.now()
  for(const proof of [{digest:''},{body_bytes:1},{id:randomUUID()},{sender:randomUUID()},{target:randomUUID()},{delivery_status:'en_vol'},null]){
    b.proof=()=>{if(!proof)b.s.setPref('owner:'+b.p.identity,randomUUID());return proof}
    await b.actions.checkNoticeReceipts([b.p],time+=3600000)
    assert.equal(b.s.waiting.one(waiting).state,'unknown')
  }
  assert.equal(b.calls.filter(x=>x==='bridget_ledger').length,7)
  assert.equal(b.calls.filter(x=>x==='bridget_send').length,1)
})
test('un arrêt portant un autre agent ne donne aucun droit de poursuivre',async t=>{
  const b=session(t),job=await b.send('Vérifier')
  b.cancelChild=randomUUID()
  await assert.rejects(b.actions.stop(b.f.id,job.key),/incertaine/)
  assert.equal(b.s.pref('action:'+job.key+':cancel').stage,'emitted')
  await assert.rejects(b.actions.stop(b.f.id,job.key))
  assert.equal(b.calls.filter(x=>x==='bridget_task_cancel').length,1)
})
test('une annulation déclarée sans confirmation de fin garde le tour en observation',async t=>{
  const b=session(t),job=await b.send('Vérifier')
  await b.actions.stop(b.f.id,job.key)
  const {waiting}=await b.send('Nouvelle demande')
  b.state='cancelled'
  b.stopped=false
  const pending=await b.actions.inspect(job.key)
  assert.equal(messageCaption(pending),'Arrêt à confirmer')
  await b.actions.release(b.f.id)
  assert.equal(b.s.waiting.one(waiting).state,'held')
  assert.equal(b.calls.filter(x=>x==='bridget_auto_delegate').length,1)
  b.stopped=true
  assert.equal((await b.actions.inspect(job.key)).phase,'cancelled')
})
test('le dialogue distingue enregistrement, transmission, prise en charge et remise',()=>{
  const captions=['prepared','emitted','accepted','delivered'].map(phase=>messageCaption({kind:'message',phase,details:{receipt:phase}}))
  assert.equal(new Set(captions).size,4)
  assert.match(captions[0],/Enregistré/)
  assert.match(captions[1],/Transmission/)
  assert.match(captions[2],/Pris en charge/)
  assert.match(captions[3],/Remis/)
})
test('une autorisation humaine échue après affichage ne peut plus être confirmée',()=>{
  const id=randomUUID(),request=randomUUID(),now=Math.floor(Date.now()/1000)
  const facts={duration:'once',command:'pwd',cwd:'/projet',effects:{command:true,file_write:false,network:false}}
  const human={id,request,facts,options:['accept','decline']}
  const question={request_id:request,verdict:'human',deadline_at:now+60}
  const job={phase:'decision',details:{human:[human],pending:[question]}}
  const shown=permission(job,id,'accept',human)
  for(const at of [now,now-1,'demain',1.5,Number.MAX_SAFE_INTEGER]){
    question.deadline_at=at
    assert.throws(()=>permission(job,id,'accept',shown),/échéance/)
    assert.match(messageCaption(job),/Délai à vérifier/)
  }
  delete question.deadline_at
  assert.match(messageCaption(job),/Décision attendue/)
  assert.equal(permission(job,id,'accept',shown).id,id)
})
test('un accord expiré avant ou pendant la liaison ne transmet aucune décision',async t=>{
  for(const late of [false,true]){
    const b=session(t),job=await b.send('Contrôle'),id=randomUUID()
    const question={request_id:id,verdict:'parent',offered:['accept','decline'],deadline_at:Math.floor(Date.now()/1000)+(late?90:-1)}
    const call=b.actions.bridge.call
    let written=0
    b.actions.bridge.call=async(p,name,args,check)=>{
      if(name==='bridget_task_status')return {...await call(p,name,args),pending_requests:[question]}
      if(name==='bridget_task_respond'){
        b.s.progress(job.key,'decision',{details:{pending:[{...question,deadline_at:1}]}})
        try{check()}catch(error){throw Object.assign(error,{notWritten:true})}
        written++
      }
    }
    await assert.rejects(b.actions.intervene(job.key,'respond',{id,decision:'accept'}),/échéance/)
    assert.equal(written,0)
    assert.equal(b.s.pref('action:'+job.key+':respond:'+id,null),null)
  }
})
test('deux fenêtres sur le même terminal, la deuxième attend le reçu perdu sans doubler le premier message',async t=>{
  const b=session(t),s=b.s,address=randomUUID()
  const a=s.agent(b.p.id,{kind:'contact',name:'Terminal',address})
  const f=s.newThread(a.id,'Travail au terminal')
  const ask=text=>({key:randomUUID(),thread:f.id,target:a.id,text,version:s.getThread(f.id).version})
  const sent=[]
  const started=Promise.withResolvers(),pending=Promise.withResolvers()
  b.actions.bridge.directory=async()=>[{address,state:'connected',mode:'cli'}]
  b.actions.bridge.call=async(_p,name,args)=>{
    if(name==='bridget_ledger')return {messages:[{id:sent[0].id,body:sent[0].body,from:b.owner,to:address,delivery_status:'recu'}]}
    assert.equal(name,'bridget_send')
    sent.push(args)
    if(sent.length===1){started.resolve();return pending.promise}
    return {id:args.id,to:args.to,status:'accepted'}
  }
  const first=ask('Étape 1'),one=b.actions.send(first)
  await started.promise
  const second=ask('Étape 2'),two=b.actions.send(second)
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(sent.length,1)
  pending.reject(Error('Coupure'))
  assert.equal((await one).phase,'unknown')
  await assert.rejects(two,/reçu/)
  assert.equal(sent.length,1)
  const [read1,read2]=await Promise.all([b.actions.inspect(first.key),b.actions.inspect(first.key)])
  assert.equal(read1.phase,'delivered')
  assert.equal(read2.phase,'delivered')
  await b.actions.send(second)
  await assert.rejects(b.actions.send(first))
  assert.deepEqual(sent.map(r=>r.id),[first.key,second.key])
  assert.deepEqual(sent.map(r=>r.body),['Étape 1','Étape 2'])
})
test('un arrêt enregistré pendant le raccordement empêche la transmission tardive d’une précision',async t=>{
  const b=session(t),job=await b.send('Contrôle')
  const call=b.actions.bridge.call
  let written=false
  b.actions.bridge.call=async(p,name,args,check)=>{
    if(name!=='bridget_send')return call(p,name,args,check)
    await b.actions.stop(b.f.id,job.key)
    try{check()}catch(error){throw Object.assign(error,{notWritten:true})}
    written=true
    return {id:args.id,status:'accepted'}
  }
  await assert.rejects(b.actions.intervene(job.key,'guide',{text:'Suite'}),/arrêt/i)
  assert.equal(written,false)
})
