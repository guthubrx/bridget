import test from 'node:test'
import assert from 'node:assert/strict'
import {randomBytes,randomUUID} from 'node:crypto'
import {mkdtempSync,rmSync,realpathSync,mkdirSync,utimesSync,writeFileSync,existsSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setImmediate as nextTurn} from 'node:timers/promises'
import {Store} from '../main/store.mjs'
import {runRetention,storageStatus} from '../main/retention.mjs'
import {startStation} from '../main/server.mjs'
import {sendLocal} from '../main/connection.mjs'

const old=Date.now()-10*86400000
function tempDir(t){
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'stockage-')))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  return dir
}
function fixture(t,count=260,existing){
  const dir=existing?.dir??tempDir(t)
  const store=existing?.store??new Store(join(dir,'desktop.db'))
  if(!existing)t.after(()=>store.close())
  const options={cacheRoot:join(dir,'cache')}
  const project=store.project(dir)
  const agent=store.agent(project.id,{name:'Atelier',kind:'contact',address:randomUUID()})
  const thread=store.newThread(agent.id,'Relecture').id
  const output=randomBytes(7200).toString('base64')
  function step(pos,kind='command',time=old){
    store.history.saveStep(thread,'tour',{ref:String(pos),position:pos,time,kind,status:'completed',label:'Lecture',detail:{output}})
  }
  store.transaction(()=>{for(let i=1;i<=count;i++)step(i)})
  const kept=()=>store.one('SELECT count(*) AS n FROM steps s JOIN outputs o ON o.hash=s.detail WHERE octet_length(o.bytes)>4096').n
  return {store,options,step,thread,agent,project,kept,dir,count}
}

test('bornes exactes sans balayage, même avec des trous dans les identifiants',t=>{
  const {store,options,step}=fixture(t,0)
  assert.deepEqual(storageStatus(store,options).stepBounds,{minId:0,maxId:0,cursor:0})
  step(1);step(2)
  store.run('UPDATE steps SET id=id*17013')
  const rows=storageStatus(store,options)
  assert.deepEqual(rows.stepBounds,{minId:17013,maxId:34026,cursor:0})
  const sql=[...store.statements.keys()].find(q=>/\bminId\b/i.test(q)&&/\bmaxId\b/i.test(q))
  assert.ok(sql)
  const plan=store.all('EXPLAIN QUERY PLAN '+sql)
  assert.ok(!plan.some(r=>/SCAN steps (USING|AS)/i.test(r.detail)||r.detail==='SCAN steps'),JSON.stringify(plan))
})

test('lecture et brouillon entre deux tranches, sans transaction ouverte ni double entretien',async t=>{
  const {store,options,thread,count,kept,step}=fixture(t)
  const first=runRetention(store,options)
  await nextTurn()
  assert.equal(store.db.isTransaction,false)
  assert.ok(kept()>0,'Une autre demande doit passer avant la fin du nettoyage')
  store.setPref('brouillon-temoin',{thread,text:'à conserver'})
  step(count+1)
  await assert.rejects(runRetention(store,{...options,manual:true,days:1}),/entretien.*cours/i)
  const r=await first
  assert.equal(r.lastRun.expiredSteps,count)
  assert.equal(r.lastRun.scannedSteps,count)
  assert.equal(store.pref('brouillon-temoin').text,'à conserver')
  assert.equal(kept(),1,'Un résultat ajouté pendant le passage garde sa valeur partagée')
  assert.equal(store.pref('prefs').retentionDays,undefined)
  await runRetention(store,options)
  assert.equal(kept(),0)
})

for(const reason of ['working','delivered','unknown','frozen']){
  test('nouvel état entre deux tranches, puis reprise après '+reason,async t=>{
    const {store,options,thread,agent,project,kept,count}=fixture(t)
    const current=runRetention(store,options)
    await nextTurn()
    const before=kept()
    assert.ok(before>0&&before<count)
    if(reason==='frozen'){
      store.run("INSERT OR REPLACE INTO custody(agent,generation,state,peer,move) VALUES(?,1,'frozen','autre',?)",agent.id,randomUUID())
    }else{
      store.run('INSERT INTO jobs(key,thread,project,kind,phase,payload,started) VALUES(?,?,?,?,?,?,?)',
        randomUUID(),thread,project.id,'delegate',reason,'{}',Date.now())
    }
    await current
    assert.equal(kept(),before)
    if(reason==='frozen')store.run("UPDATE custody SET state='active' WHERE agent=?",agent.id)
    else store.run("UPDATE jobs SET phase='finished' WHERE thread=?",thread)
    await runRetention(store,options)
    assert.equal(kept(),0)
  })
}

test('un transfert commencé au milieu interrompt la suite et préserve le point de reprise',async t=>{
  const {store,options,kept}=fixture(t)
  let transferring=false
  const current=runRetention(store,{...options,isTransferActive:()=>transferring})
  await nextTurn()
  const before=kept()
  assert.ok(before>0)
  transferring=true
  assert.equal((await current).skipped,'transfer_active')
  assert.equal(kept(),before)
  assert.equal(store.pref('retention:cursor',0),0)
  assert.equal((await runRetention(store,options)).lastRun.expiredSteps,before)
  assert.equal(kept(),0)
})

test('un changement de durée protège immédiatement les sorties désormais récentes',async t=>{
  const {store,options,kept}=fixture(t)
  const current=runRetention(store,{...options,manual:true})
  await nextTurn()
  const before=kept()
  assert.ok(before>0)
  store.setPref('prefs',{retentionDays:30})
  await assert.rejects(current,/durée de conservation/i)
  assert.equal(kept(),before)
  assert.equal((await runRetention(store,options)).lastRun.expiredSteps,0)
  assert.equal(kept(),before)
  store.setPref('prefs',{retentionDays:1})
  await runRetention(store,options)
  assert.equal(kept(),0)
})

test('fermeture entre deux tranches, reprise sur le disque sans faux succès',async t=>{
  const {store,options,dir,kept}=fixture(t)
  const current=runRetention(store,options)
  await nextTurn()
  const before=kept()
  assert.ok(before>0)
  store.close()
  await assert.rejects(current,/ferm|arrêt/i)
  const reopened=new Store(join(dir,'desktop.db'))
  try{
    const r=await runRetention(reopened,options)
    assert.equal(r.lastRun.expiredSteps,before)
    assert.equal(reopened.db.prepare('PRAGMA integrity_check').get().integrity_check,'ok')
  }finally{reopened.close()}
})

test('un bloc récent suspend la passe sans masquer une importation ancienne',async t=>{
  const {store,options,kept}=fixture(t,251)
  store.run('UPDATE steps SET time=? WHERE id<=250',Date.now())
  const first=(await runRetention(store,options)).lastRun
  assert.equal(first.scannedSteps,250)
  assert.equal(first.expiredSteps,0)
  assert.equal(first.morePending,true)
  const second=(await runRetention(store,options)).lastRun
  assert.equal(second.scannedSteps,1)
  assert.equal(second.expiredSteps,1)
  assert.equal(second.cursor,0)
  assert.equal(kept(),250)
  store.run('UPDATE steps SET time=? WHERE id<=250',old)
  assert.equal((await runRetention(store,options)).lastRun.expiredSteps,250)
})

test('après un changement de durée, revoir aussi les premières sorties encore présentes',async t=>{
  const {store,options,kept}=fixture(t,251)
  store.setPref('prefs',{retentionDays:30})
  assert.equal((await runRetention(store,options)).lastRun.cursor,250)
  const r=await runRetention(store,{...options,manual:true,days:7})
  assert.equal(r.lastRun.expiredSteps,251)
  assert.equal(kept(),0)
})

test('refus avant écriture pendant une fermeture ou une autre transaction',async t=>{
  const {store,options,kept}=fixture(t,10)
  const opt={...options,manual:true,days:1}
  await assert.rejects(runRetention(store,{...opt,isClosing:()=>true}),/ferme/i)
  await assert.rejects(store.transaction(()=>runRetention(store,opt)),/écriture/i)
  assert.equal(store.pref('prefs').retentionDays,undefined)
  assert.equal(kept(),10)
})

test('un marqueur devenu illisible interdit le retrait des noms',async t=>{
  const {store,options}=fixture(t,0)
  const pids=join(options.cacheRoot,'agent-pids'),names=join(options.cacheRoot,'agent-names')
  mkdirSync(pids,{recursive:true,mode:0o700})
  mkdirSync(names,{recursive:true,mode:0o700})
  const name=join(names,'instance-temoin')
  writeFileSync(name,'valeur')
  utimesSync(name,old/1000,old/1000)
  writeFileSync(join(pids,String(process.pid)),'{')
  const result=await runRetention(store,options)
  assert.equal(result.lastRun.purgedAgentNames,0)
  assert.ok(existsSync(name))
})

test('une vraie requête du Bureau obtient les agents pendant les écritures sur disque',async t=>{
  const dir=tempDir(t)
  const station=await startStation({dir,config:{id:'atelier',label:'Atelier',autoRetention:false}})
  t.after(()=>station.stop())
  const {store,agent,kept,count}=fixture(t,1250,{dir,store:station.service.store})
  const call=(name,params={})=>sendLocal(dir,{name,params:{...params,_expectedStation:'atelier'}})
  await call('tree')
  let resolve
  const started=new Promise(done=>{resolve=done})
  const transaction=store.transaction.bind(store)
  store.transaction=fn=>{
    const value=transaction(fn)
    resolve()
    return value
  }
  const maintenance=call('storageMaintenance',{action:'run',retentionDays:7})
  await Promise.race([started,maintenance])
  store.transaction=transaction
  const tree=await call('tree')
  const remaining=kept()
  assert.ok(tree.agents.some(row=>row.id===agent.id))
  assert.ok(remaining>0&&remaining<count,'Le service doit répondre après les premières écritures et avant les dernières')
  const r=await maintenance
  assert.equal(r.lastRun.expiredSteps,count)
  assert.equal(kept(),0)
  assert.equal(store.db.prepare('PRAGMA integrity_check').get().integrity_check,'ok')
  assert.deepEqual(store.db.prepare('PRAGMA foreign_key_check').all(),[])
})


test('un réglage inconnu ne raccourcit jamais la durée conservée',async t=>{
  const {store,options,kept}=fixture(t,3)
  store.setPref('prefs',{retentionDays:30})
  for(const days of [90,0,false,true,'inconnu',null,[1]]){
    await assert.rejects(runRetention(store,{...options,days,manual:true}),/durée/i)
    assert.equal(store.pref('prefs').retentionDays,30)
    assert.equal(kept(),3)
  }
  store.setPref('prefs',{retentionDays:90})
  await assert.rejects(runRetention(store,options),/durée/i)
  assert.equal(kept(),3)
  // Désactivation explicite ('off') : conserve les sorties sans erreur et sans purge.
  const disabled=await runRetention(store,{...options,days:'off',manual:true})
  assert.equal(disabled.lastRun.disabled,true)
  assert.equal(disabled.lastRun.expiredSteps,0)
  assert.equal(kept(),3)
})

test('la disparition du plafond ne bloque ni la prochaine importation ni le retour aux premières lignes',async t=>{
  const {store,options,step,kept}=fixture(t,251)
  store.run('UPDATE steps SET time=? WHERE id<=250',Date.now())
  assert.equal((await runRetention(store,options)).lastRun.cursor,250)
  step(252)
  store.run('DELETE FROM steps WHERE id=251')
  store.run('UPDATE steps SET time=?',old)
  await runRetention(store,options)
  assert.equal((await runRetention(store,options)).lastRun.expiredSteps,251)
  assert.equal(kept(),0)
})

test('une longue plage récente ne ralentit pas chaque passage suivant',async t=>{
  const {store,options,kept}=fixture(t,1)
  store.run('UPDATE steps SET time=?',Date.now())
  store.run('WITH RECURSIVE n(i) AS (VALUES(2) UNION ALL SELECT i+1 FROM n WHERE i<10000) '+
    'INSERT INTO steps(thread,turn,ref,position,time,kind,status,label,detail) '+
    'SELECT thread,turn,cast(i AS TEXT),i,time,kind,status,label,detail FROM steps,n WHERE id=1')
  const first=(await runRetention(store,options)).lastRun
  assert.equal(first.scannedSteps,250)
  const next=(await runRetention(store,options)).lastRun
  assert.equal(next.scannedSteps,8000)
  assert.equal(next.expiredSteps,0)
  assert.equal(kept(),10000)
  store.run('UPDATE steps SET time=?',old)
  assert.equal((await runRetention(store,options)).lastRun.cursor,0)
  assert.equal((await runRetention(store,options)).lastRun.scannedSteps,8000)
  assert.equal(kept(),250)
})

test('le premier tour avec un ancien curseur revoit les étapes écartées sans raison enregistrée',async t=>{
  const {store,options,kept}=fixture(t,10)
  store.setPref('retention:cursorState',{cursor:7,retentionDays:7,updatedAt:Date.now()})
  await runRetention(store,options)
  await runRetention(store,options)
  assert.equal(kept(),0)
})

test('ni opération en attente ni état inconnu ne valent fin du travail',async t=>{
  const {store,options,kept}=fixture(t,2)
  store.run("UPDATE steps SET status=CASE WHEN id=1 THEN 'waiting' ELSE 'future' END")
  await runRetention(store,options)
  assert.equal(kept(),2)
  store.run("UPDATE steps SET status='completed'")
  await runRetention(store,options)
  assert.equal(kept(),0)
})

test('attendre la recopie en cours puis revérifier la fermeture avant d’écrire',async t=>{
  const {store,options,kept}=fixture(t,260)
  let checkpoint,done,closing=false
  const run=runRetention(store,{...options,checkpoint:()=>checkpoint,isClosing:()=>closing})
  const left=kept()
  checkpoint=new Promise(resolve=>{done=resolve})
  await new Promise(resolve=>setTimeout(resolve,16))
  closing=true
  done()
  await assert.rejects(run,/ferme/i)
  assert.equal(kept(),left)
})


test('un tour encore en cours conserve aussi ses commandes déjà terminées',async t=>{
  const {store,thread,kept,options}=fixture(t,5)
  store.run('INSERT INTO turns(thread,turn,stamp,meta) VALUES(?,?,?,?)',thread,'tour','version',JSON.stringify({status:'running'}))
  await runRetention(store,options)
  assert.equal(kept(),5)
  store.run('UPDATE turns SET meta=? WHERE thread=?',JSON.stringify({status:'completed'}),thread)
  await runRetention(store,options)
  assert.equal(kept(),0)
})

test('relire les références apparues pendant le retrait d’un marqueur',async t=>{
  const {store,options}=fixture(t,0)
  const pids=join(options.cacheRoot,'agent-pids'),names=join(options.cacheRoot,'agent-names')
  mkdirSync(pids,{recursive:true,mode:0o700})
  mkdirSync(names,{recursive:true,mode:0o700})
  const name=join(names,'instance-temoin')
  const former=join(pids,'999992')
  writeFileSync(name,'valeur')
  writeFileSync(former,JSON.stringify({pid:999992,instance_id:'temoin',name_file:name}))
  for(const f of [name,former])utimesSync(f,old/1000,old/1000)
  const {default:fs}=await import('node:fs')
  const {syncBuiltinESMExports}=await import('node:module')
  const remove=fs.unlinkSync
  const mock=t.mock.method(fs,'unlinkSync',path=>{
    remove(path)
    if(path===former){
      writeFileSync(join(pids,String(process.pid)),JSON.stringify({pid:process.pid,instance_id:'temoin',name_file:name}))
    }
  })
  syncBuiltinESMExports()
  try{
    const r=await runRetention(store,options)
    assert.equal(r.lastRun.purgedAgentPids,1)
    assert.equal(r.lastRun.purgedAgentNames,0)
    assert.ok(existsSync(name))
  }finally{mock.mock.restore();syncBuiltinESMExports()}
})

test('un arrêt après la première écriture permet de reprendre depuis la dernière position garantie',async t=>{
  const {store,dir,options,count}=fixture(t,130)
  store.close()
  const {spawnSync}=await import('node:child_process')
  const result=spawnSync(process.execPath,['--input-type=module','-e',[
    'import {Store} from "'+new URL('../main/store.mjs',import.meta.url).href+'"',
    'import {runRetention} from "'+new URL('../main/retention.mjs',import.meta.url).href+'"',
    'const store=new Store(process.argv[1])',
    'const tx=store.transaction.bind(store)',
    'store.transaction=fn=>{tx(fn);process.exit(0)}',
    'await runRetention(store,{cacheRoot:process.argv[2]})',
    'process.exitCode=2'
  ].join('\n'),join(dir,'desktop.db'),options.cacheRoot],{timeout:10000,encoding:'utf8'})
  assert.equal(result.status,0,result.stderr)
  const reopened=new Store(join(dir,'desktop.db'))
  try{
    const left=reopened.one('SELECT count(*) AS n FROM steps s JOIN outputs o ON o.hash=s.detail WHERE octet_length(o.bytes)>4096').n
    assert.ok(left>0&&left<count)
    assert.equal(reopened.pref('retention:cursor',0),0)
    assert.equal(reopened.pref('retention:last',null),null)
    assert.equal((await runRetention(reopened,options)).lastRun.expiredSteps,left)
    assert.equal(reopened.one('SELECT count(*) AS n FROM steps').n,count)
    assert.equal(reopened.db.prepare('PRAGMA integrity_check').get().integrity_check,'ok')
    assert.deepEqual(reopened.db.prepare('PRAGMA foreign_key_check').all(),[])
  }finally{reopened.close()}
})

test('événements volumineux, pause puis intervention avant la fin des écritures',async t=>{
  const {store,options,thread,project}=fixture(t,0)
  const events=JSON.stringify([{text:'x'.repeat(158000)}])
  store.transaction(()=>{
    for(let i=0;i<20;i++)store.run(
      'INSERT INTO jobs(key,thread,project,kind,phase,payload,started,ended,events) VALUES(?,?,?,?,?,?,?,?,?)',
      'job'+i,thread,project.id,'delegate','finished','{}',old,old,events)
  })
  const passage=runRetention(store,options)
  assert.ok(store.job('job0').events.length===0)
  assert.ok(store.job('job10').events.length===1)
  store.run("UPDATE jobs SET phase='working',ended=NULL WHERE key='job19'")
  assert.equal((await passage).lastRun.compactedDelegateJobs,19)
  assert.equal(store.job('job19').events[0].text.length,158000)
  assert.equal(store.one('SELECT count(*) AS n FROM jobs').n,20)
})

test('un client ancien ne raccourcit pas une règle de trente jours en enregistrant ses autres préférences',async t=>{
  const dir=tempDir(t)
  const station=await startStation({dir,config:{id:'atelier',label:'Atelier',autoRetention:false}})
  t.after(()=>station.stop())
  const {store,kept}=fixture(t,2,{dir,store:station.service.store})
  const save=prefs=>station.service.commands.settings({prefs})
  await save({retentionDays:30})
  await save({notify:true,retentionDays:undefined})
  assert.equal(store.pref('prefs').retentionDays,30)
  await sendLocal(dir,{name:'settings',params:{_expectedStation:'atelier',prefs:{notify:false}}})
  assert.equal(store.pref('prefs').retentionDays,30)
  await assert.rejects(save({retentionDays:90}),/durée/i)
  await sendLocal(dir,{name:'storageMaintenance',params:{_expectedStation:'atelier',action:'run'}})
  assert.equal(kept(),2)
})

test('le cache inaccessible n’empêche pas d’avancer dans les sorties techniques',async t=>{
  const {store,options}=fixture(t,5)
  writeFileSync(options.cacheRoot,'inaccessible')
  const result=await runRetention(store,options)
  assert.equal(result.lastRun.cacheDeferred,true)
  assert.equal(result.lastRun.expiredSteps,5)
  assert.equal(store.pref('retention:cursorState').updatedAt,result.lastRun.ranAt)
  rmSync(options.cacheRoot)
  const again=await runRetention(store,options)
  assert.equal(again.lastRun.expiredSteps,0)
  assert.equal(again.lastRun.cacheDeferred,false)
})

test('les derniers identifiants réutilisés sont réexaminés après une réimportation',async t=>{
  const {store,options,step,kept}=fixture(t,10)
  await runRetention(store,options)
  store.run('DELETE FROM steps WHERE id>=8')
  for(let i=8;i<=12;i++)step(i)
  await runRetention(store,options)
  await runRetention(store,options)
  assert.equal(kept(),0)
})

test('une sortie toujours réservée ne masque pas les nouveaux apports derrière la limite de lecture',async t=>{
  const {store,options,step}=fixture(t,1)
  store.run("UPDATE steps SET status='waiting' WHERE id=1")
  store.run('WITH RECURSIVE n(i) AS (VALUES(2) UNION ALL SELECT i+1 FROM n WHERE i<=20000) '+
    'INSERT INTO steps(thread,turn,ref,position,time,kind,status,label,detail) '+
    "SELECT thread,turn,cast(i AS TEXT),i,time,'note','completed',label,detail FROM steps,n WHERE id=1")
  const size=id=>store.one('SELECT octet_length(o.bytes) AS n FROM steps s JOIN outputs o ON o.hash=s.detail WHERE s.id=?',id).n
  await runRetention(store,options)
  step(20002)
  const r=await runRetention(store,options)
  assert.ok(r.lastRun.scannedSteps<=8000)
  assert.ok(size(1)>4096)
  assert.ok(size(20002)<4096)
  assert.ok(r.lastRun.cursor>8000)
})

test('un incident de recopie rend la main sans prendre une sortie ni bloquer le prochain passage',async t=>{
  const {store,options,kept}=fixture(t,1)
  await assert.rejects(runRetention(store,{...options,checkpoint:()=>Promise.reject(Error('indisponible'))}),/indisponible/)
  t.mock.timers.enable({apis:['setTimeout']})
  const pending=runRetention(store,{...options,checkpoint:()=>new Promise(()=>{})})
  const failure=assert.rejects(pending,/Recopie du journal/)
  t.mock.timers.tick(60001)
  await failure
  t.mock.timers.reset()
  assert.equal(kept(),1)
  await runRetention(store,options)
  assert.equal(kept(),0)
})

test('une recopie de trente secondes laisse l’entretien reprendre',async t=>{
  const {store,options,kept}=fixture(t,1)
  t.mock.timers.enable({apis:['setTimeout']})
  const copy=Promise.withResolvers()
  let busy=true
  const running=runRetention(store,{...options,checkpoint:()=>busy?copy.promise:null})
  t.mock.timers.tick(30000)
  assert.equal(kept(),1)
  busy=false
  copy.resolve()
  t.mock.timers.reset()
  await running
  assert.equal(kept(),0)
})

test('le passage automatique garde le reçu sans recompter la base sur le fil des messages',async t=>{
  const {store,options}=fixture(t,3)
  const one=store.one.bind(store)
  let counts=0
  store.one=(sql,...params)=>{
    if(/count\(\*\) AS n FROM (steps|outputs|messages)\b/i.test(sql))counts++
    return one(sql,...params)
  }
  const automatic={...options,reportOnly:true}
  const {lastRun}=await runRetention(store,automatic)
  assert.equal(lastRun.scannedSteps,3)
  assert.deepEqual(store.pref('retention:last'),lastRun)
  assert.equal((await runRetention(store,{...automatic,isTransferActive:()=>true})).skipped,'transfer_active')
  store.setPref('prefs',{...store.pref('prefs'),retentionDays:'off',stepDeleteDays:'off'})
  const disabled=await runRetention(store,automatic)
  assert.equal(disabled.lastRun.disabled,true)
  assert.ok(disabled.lastRun.dbBytes>0)
  assert.equal(counts,0)
  const manual=await runRetention(store,{...options,manual:true})
  assert.equal(manual.counts.steps,3)
  assert.equal(counts,3)
})
