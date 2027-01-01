import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { Store } from '../main/store.mjs'
import { publicEvents } from '../main/bridge.mjs'
import { checkConnection,createReceiptReader,recentReceipts } from '../renderer/checks.mjs'

test('une liaison lente ne retarde pas les décisions des autres projets, même à la lecture suivante',async()=>{
  const read=createReceiptReader()
  const jobs=[{project:1,key:'lent'},{project:2,key:'autre'}]
  const calls=[]
  let release
  const blocked=new Promise(resolve=>{release=resolve})
  async function check(j){
    calls.push(j.key)
    if(j.project===1)await blocked
  }
  const first=read(jobs,check)
  await new Promise(resolve=>setImmediate(resolve))
  assert.deepEqual(calls,['lent','autre'])
  await read(jobs,check)
  assert.deepEqual(calls,['lent','autre','autre'])
  release()
  await first
})

test('lecture bornée, sans doublon simultané ni omission des anciennes missions',async()=>{
  const read=createReceiptReader()
  const jobs=Array.from({length:135},(_,i)=>({key:i,project:i%7}))
  const pending=new Set(),seen=new Set()
  for(let i=0;i<12;i++){
    let count=0
    await read(jobs,async({project,key})=>{
      assert.equal(pending.has(project),false)
      pending.add(project)
      assert.ok(pending.size<=3)
      seen.add(key)
      count++
      await Promise.resolve()
      pending.delete(project)
    })
    assert.ok(count<=20)
  }
  assert.equal(seen.size,jobs.length)
})

test('un projet déconnecté ne reçoit qu’une lecture et la suite reste accessible au retour',async()=>{
  const read=createReceiptReader()
  const jobs=[{project:1,key:1},{project:1,key:2},{project:1,key:3}],seen=[]
  await read(jobs,async j=>{seen.push(j.key);return false})
  assert.deepEqual(seen,[1])
  await read(jobs,async j=>{seen.push(j.key)})
  assert.deepEqual(seen,[1,2,3,1])
})

test('journal complet au-delà des cent dernières étapes, sorties longues et pages rejouées',t=>{
  const s=new Store(':memory:'),p=s.project('/projet')
  t.after(()=>s.close())
  const a=s.agent(p.id,{kind:'auto',name:'Contrôle'})
  const f=s.newThread(a.id)
  const key=randomUUID(),ref=randomUUID()
  s.begin({key,thread:f.id,kind:'mission',payload:{target:a.id},version:0,text:'Lire'})
  s.claim(key)
  const job=s.progress(key,'working',{remoteId:ref,child:randomUUID()})
  const data=Array.from({length:165},(_,index)=>({event:'update',seq:index+1,message_id:ref,ts:1700000000+index,
    payload:{kind:'command',input:'lire fichier',text:'Fichier '+index,output:index===0?'x'.repeat(200000)+'fin':'ok'}}))
  data.push({event:'update',seq:166,message_id:ref,payload:{kind:'thinking',text:'Interne'}})
  const page={next:167,events:publicEvents(data,ref)}
  assert.equal(page.events.length,165)
  s.recordJournal(job,page)
  s.recordJournal(job,page)
  const first=s.history.steps({id:f.id,turn:key})
  assert.equal(first.rows.length,50)
  assert.equal(s.history.steps({id:f.id,turn:key,offset:150}).rows.length,15)
  const begin=s.history.detail({id:f.id,event:first.rows[0].id})
  assert.equal(begin.input,'lire fichier')
  assert.equal((begin.output+s.history.detail({id:f.id,event:first.rows[0].id,offset:begin.next}).output).length,200003)
  assert.equal(s.job(key).details.steps,165)
  assert.equal(s.job(key).events.length,120)
  assert.equal(s.job(key).phase,'working')
  assert.equal(s.job(key).result,null)
})

test('un ancien reçu sans admission ne sollicite plus la liaison en continu et reste vérifiable',async()=>{
  let t=1_800_000
  const read=createReceiptReader(()=>t)
  const pending={project:1,key:'ancien',phase:'unknown',kind:'mission',started:1}
  const jobs=[pending,{...pending,key:'récent',started:t},{...pending,key:'message',kind:'message'},{...pending,key:'admis',task:randomUUID()}]
  const seen=[]
  const inspect=async j=>{seen.push(j.key)}
  await read(jobs,inspect)
  t+=6000
  await read(jobs,inspect)
  assert.deepEqual(seen,['ancien','récent','message','admis','récent','message','admis'])
  t+=900000
  await read(jobs,inspect)
  assert.equal(seen.filter(key=>key==='ancien').length,2)
  pending.task=randomUUID()
  await read(jobs,inspect)
  assert.equal(seen.filter(key=>key==='ancien').length,3)
})

test('une publication du tour final, sans aperçus ni accès depuis un autre fil',async t=>{
  const s=new Store(':memory:'),p=s.project('/projet')
  t.after(()=>s.close())
  const a=s.agent(p.id,{kind:'auto',name:'Lecture'})
  const f=s.newThread(a.id),other=s.newThread(a.id),turn='t3:run:exemple'
  const meta={turn,origin:'t3',steps:3,status:'completed'}
  const message=s.message(f.id,'assistant','Texte intact',{meta})
  for(const [position,label] of ['t3-code.html_preview','t3-code.html_preview','t3-code.html_render'].entries()){
    s.history.saveStep(f.id,turn,{ref:String(position),position,time:1,kind:'dynamic_tool',label,status:'completed',
      detail:{toolName:label,input:JSON.stringify({html:'<strong>Résultat</strong>'}),output:JSON.stringify({htmlRender:{title:'Essai',attachmentId:'exemple-html'}})}})
  }
  const page=s.thread(f.id)
  assert.equal(page.messages[0].body,'Texte intact')
  assert.equal(page.messages[0].results.length,1)
  const event=page.messages[0].results[0]
  const {Archive}=await import('../main/archive.mjs')
  const archive=new Archive({store:s,source:'/inaccessible'})
  assert.equal((await archive.publication({id:f.id,message,event})).html,'<strong>Résultat</strong>')
  await assert.rejects(archive.publication({id:other.id,message,event}))
  await assert.rejects(archive.publication({id:f.id,message,event:event-1}))
  assert.equal(archive.catalogue({id:f.id}).length,1)
  assert.equal(archive.catalogue({id:other.id}).length,0)
})

test('le contrôle périodique dépasse la fenêtre visible malgré les arrivées et les contrôles immédiats',async t=>{
  const s=new Store(':memory:'),p=s.project('/projet')
  t.after(()=>s.close())
  const a=s.agent(p.id,{kind:'auto',name:'Lecture'}),f=s.newThread(a.id)
  const add=(i,phase='accepted')=>s.run(`INSERT INTO jobs(key,thread,project,kind,phase,payload,started)
    VALUES(?,?,?,'message',?,'{}',?)`,String(i),f.id,p.id,phase,i)
  for(let i=1;i<=247;i++)add(i)
  for(const [i,phase] of ['finished','cancelled','failed','refused','emitted'].entries())add(500+i,phase)
  assert.equal(s.pendingJobs().length,200)
  const seen=new Set(),read=createReceiptReader()
  let busy=0
  for(let i=0;i<14;i++){
    const check=async j=>{
      busy++
      seen.add(Number(j.key))
      return j.key!=='15'
    }
    busy=0
    await read(s.receiptProjects(),check,{page:(...args)=>s.receiptPage(...args)})
    assert.ok(busy<=20)
    await read([{project:'autre',key:'direct'}],async()=>true,{early:true})
    add(600+i)
  }
  assert.equal([...seen].filter(n=>n<=247).length,247)
  assert.equal([...seen].filter(n=>n>=500&&n<600).length,0)
})

test('362 - une réponse tardive de connexion ne confirme que le projet demandé',async()=>{
  const s={online:new Map(),p:{id:'initial'}}
  const pending=Promise.withResolvers(),calls=[]
  const api={connect:({id})=>{calls.push(id);return pending.promise}}
  const first=checkConnection(s,api,s.p.id)
  await checkConnection(s,api,s.p.id)
  s.p={id:'suivant'}
  pending.resolve({connected:true})
  await first
  assert.deepEqual([...s.online],[['initial',true]])
  await checkConnection(s,api,s.p.id)
  assert.deepEqual(calls,['initial','suivant'])
  assert.equal(s.online.get('suivant'),true)
})

for(const late of ['succès','refus']){
  test('362 - un ancien contrôle ne remplace jamais celui du retour en ligne, '+late,async()=>{
    const s={online:new Map(),p:{id:'projet'}}
    const first=Promise.withResolvers(),next=Promise.withResolvers(),requests=[first,next],errors=[]
    const check=()=>checkConnection(s,{connect:()=>requests.shift().promise},s.p.id,e=>errors.push(e))
    const old=check()
    s.online.clear()
    s.offline=true
    await check()
    assert.equal(requests.length,1)
    s.offline=false
    const active=check()
    if(late==='succès')first.resolve({connected:true})
    else first.reject(Error('Ancien refus'))
    await old
    assert.deepEqual(errors,[])
    assert.ok(s.online.has(s.p.id))
    assert.notEqual(s.online.get(s.p.id),true)
    next.resolve({connected:false})
    await active
    assert.equal(s.online.has(s.p.id),false)
  })
}

test('362 - un refus de connexion du projet précédent ne perturbe pas le nouveau fil',async()=>{
  const s={online:new Map(),p:{id:'initial'}}
  const errors=[]
  const failed=id=>checkConnection(s,{connect:async()=>{throw Error('refus')}},id,e=>errors.push(e.message))
  const first=failed(s.p.id)
  s.p={id:'suivant'}
  await first
  assert.deepEqual(errors,[])
  await failed(s.p.id)
  assert.deepEqual(errors,['refus'])
  assert.equal(s.online.size,0)
})

test('362 - la version du poste ne vient ni du portail ni d’une autre destination',async()=>{
  const {versionsFor}=await import('../renderer/checks.mjs')
  const reply={desktop:{id:'atelier',version:'1.4.100'},runningBuild:'530243748e8a'}
  assert.deepEqual(versionsFor('1.4.109','atelier',reply),
    {view:'1.4.109',owner:'1.4.100',different:true,build:'530243748e8a'})
  assert.deepEqual(versionsFor('1.4.109','autre',reply),
    {view:'1.4.109',owner:null,different:false,build:null})
  assert.equal(versionsFor('1.4.100','atelier',reply).different,false)
  assert.equal(versionsFor('1.4.100','atelier',null).owner,null)
  assert.equal(versionsFor('1.4.100','atelier',{...reply,runningBuild:'profil privé'}).build,null)
})

test('362 - le reçu en vol reste prioritaire malgré les pages anciennes et une liaison occupée',async()=>{
  const recent=recentReceipts(),read=createReceiptReader()
  const gate=Promise.withResolvers(),seen=[]
  const busy=read([{key:'ancien',project:'p'}],()=>gate.promise)
  const lookup=key=>({key,project:'p',kind:'message',phase:'accepted'})
  recent.add('récent',0)
  async function step(t){
    const jobs=recent.take(t,lookup)
    await read(jobs,j=>seen.push(j.key),{early:true})
  }
  await step(75)
  assert.deepEqual(seen,[])
  gate.resolve()
  await busy
  await step(225)
  assert.deepEqual(seen,['récent'])
  recent.add('récent',230)
  await step(300)
  await step(525)
  assert.deepEqual(seen,['récent','récent'])
  recent.take(1125,key=>({...lookup(key),phase:'delivered'}))
  assert.equal(recent.size,0)
})

test('362 - le suivi rapide reste borné même sans preuve et laisse la pagination intacte',async()=>{
  const recent=recentReceipts()
  for(let i=0;i<80;i++)recent.add(i,0)
  assert.equal(recent.size,20)
  const lookup=key=>({key,kind:'message',phase:'unknown'})
  const rows=[]
  for(let t=75;t<=2400;t+=75)rows.push(...recent.take(t,lookup))
  assert.equal(recent.size,0)
  assert.equal(rows.length,100)
  assert.equal(rows.filter(j=>j.key===79).length,5)
  recent.add('clôturé',2500)
  recent.add('mission',2500)
  recent.add('disparu',2500)
  recent.add('activité',2500)
  const phases={clôturé:'finished',mission:'working',activité:'delivered'}
  assert.deepEqual(recent.take(2575,key=>phases[key]?{...lookup(key),phase:phases[key]}:null).map(j=>j.key),['activité'])
  assert.equal(recent.size,0)
  recent.add('fin',3000)
  assert.deepEqual(recent.take(3100,null),[])
  assert.equal(recent.size,1)
  assert.deepEqual(recent.take(6500,null),[])
  assert.equal(recent.size,0)
})

test('362 - un écran lent ou une mesure absente ne valide pas les délais',async()=>{
  const {checkDelays,screenLimits}=await import('./delais.mjs')
  assert.deepEqual(screenLimits,{reaction:50,visual:250,open:200,online:3000})
  const frames=Object.fromEntries(Object.entries(screenLimits).map(([name,value])=>
    [name,{count:100,failed:0,p95Ms:value,p99Ms:value+1}]))
  checkDelays(frames,screenLimits)
  for(const [stage,row] of Object.entries(frames)){
    for(const patch of [{count:0},{failed:1},{p95Ms:null},{p99Ms:NaN},{p95Ms:row.p95Ms+1},{p99Ms:row.p95Ms-1}]){
      assert.throws(()=>checkDelays({...frames,[stage]:{...row,...patch}},screenLimits),new RegExp(stage))
    }
    assert.throws(()=>checkDelays({...frames,[stage]:undefined},screenLimits),new RegExp(stage))
  }
  assert.throws(()=>checkDelays(frames,screenLimits,101),/incomplet/)
})

test('une seule étape publique du plan suit la mission, même après rotation et relecture',t=>{
  const s=new Store(':memory:'),p=s.project('/projet')
  t.after(()=>s.close())
  const a=s.agent(p.id,{kind:'auto',name:'Contrôle'}),f=s.newThread(a.id)
  const key=randomUUID(),ref=randomUUID()
  s.begin({key,thread:f.id,kind:'mission',payload:{target:a.id},version:0,text:'Lire'})
  s.claim(key)
  const job=s.progress(key,'working',{remoteId:ref,child:randomUUID(),details:{round:1}})
  const step={status:'in_progress',title:'Vérifier les ombres'}
  const entry=(seq,steps,extra={})=>({event:'update',seq,message_id:ref,payload:{
    kind:'tool',name:'update_steps',text:'Run update_steps',detail:JSON.stringify({steps,other:'Privé'}),...extra}})
  const read=(...rows)=>s.recordJournal(job,{events:publicEvents(rows,ref),next:rows.at(-1).seq+1})
  const title=()=>s.job(key).details.planStep?.title
  read(entry(1,[step,{status:'pending',title:'Privé'}]))
  assert.equal(title(),step.title)
  assert.doesNotMatch(JSON.stringify(s.job(key)),/Privé/)
  read(...Array.from({length:122},(_,i)=>entry(i+2,[step],{name:'read',text:'Lecture'})))
  assert.equal(title(),step.title)
  read(entry(124,[{...step,status:'completed'}]))
  read(entry(1,[step]))
  assert.equal(title(),'')
  for(const [i,row] of [entry(125,[step,step]),entry(126,[step],{detail:'{'}),entry(127,[{...step,title:'Privé\ntexte'}]),
    entry(128,[step],{kind:'thinking'}),{...entry(129,[step]),message_id:randomUUID()}].entries()){
    read(row)
    assert.equal(title(),'',String(i))
  }
  read(entry(130,[step]))
  assert.equal(title(),step.title)
  s.progress(key,'working',{details:{round:2}})
  assert.equal(title(),undefined)
})

test('les trois formats de plan, les descriptions des outils et les contenus privés restent distincts',()=>{
  const read=p=>publicEvents([{event:'update',seq:7,message_id:'m',payload:{kind:'tool',text:'Action',...p}}],'m')[0]
  assert.equal(read({kind:'plan',active_step:'Comparer les images'}).step,'Comparer les images')
  assert.equal(read({kind:'plan',active_step:null}).step,'')
  assert.equal(read({name:'update_steps',public_title:'Contrôle du rendu'}).step,'Contrôle du rendu')
  assert.equal(read({tool:'TodoWrite',detail:JSON.stringify({todos:[{status:'in_progress',activeForm:'Relecture'}]})}).step,'Relecture')
  assert.equal(read({name:'run_command',detail:'{"toolSummary":"Check the wall"}'}).text,'Check the wall')
  assert.equal(read({tool:'Bash',detail:'{"description":"Mesurer","command":"privé"}'}).text,'Mesurer')
  assert.equal(read({tool:'Bash',public_title:'Mesurer',detail:'{'}).text,'Mesurer')
  assert.equal(read({name:'run_command',text:'pwd',public_title:'Dossier'}).input,'pwd')
  assert.ok(!read({name:'run_command',text:'token=12345678',public_title:'Dossier'}).input.includes('12345678'))
  assert.equal(read({kind:'thinking',public_title:'privé'}),undefined)
  assert.equal(read({tool:'Bash',private:true,public_title:'privé'}),undefined)
  assert.equal(read({tool:'Bash',public_title:'token=12345678'}).text,'Action')
})
