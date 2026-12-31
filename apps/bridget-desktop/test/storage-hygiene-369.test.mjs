// Spec 369 : hygiene disque SQLite, reseau decoupe, troncature a la volee, archives paresseuses et worktrees gouvernes.
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { brotliCompressSync, constants as zlibConstants } from 'node:zlib'
import { chromium } from 'playwright-core'
import { startStation } from '../main/server.mjs'
import { isExternalFts } from '../main/store.mjs'
import { optimizeFts, reclaimFreePages, runRetention, storageStatus } from '../main/retention.mjs'
import { cleanWorktree, inspectWorktrees } from '../main/worktree-cleanup.mjs'
import { makeTlsCert, pairBrowser, startHttpsFront } from './portal-fixture.mjs'

const DAY_MS=86400*1000

function tempDir(t,prefix='hygiene-369-'){
  const dir=realpathSync(mkdtempSync(join(tmpdir(),prefix)))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  return dir
}

function brotliSize(buf){
  return brotliCompressSync(buf,{params:{[zlibConstants.BROTLI_PARAM_QUALITY]:6}}).length
}

test('SC-001 : FTS5 contenu externe sur base neuve, exclusion role=integration, et migration non bloquante depuis format ancien',async t=>{
  const dir=tempDir(t,'fts-369-')
  const station=await startStation({
    dir,
    config:{id:'h369-fts',label:'FTS 369',autoRetention:false}
  })
  t.after(()=>station.stop())
  const store=station.service.store

  // 1. Base neuve : FTS5 content='messages' sans search_content
  assert.equal(isExternalFts(store.db),true,'Une base neuve doit utiliser FTS5 content=messages')
  assert.equal(store.one("SELECT name FROM sqlite_master WHERE type='table' AND name='search_content'"),undefined,
    'search_content ne doit pas exister sur une base externe')
  const stNew=storageStatus(store)
  assert.equal(stNew.ftsLegacy,false)

  const proj=store.project(tempDir(t,'fts-proj-'))
  const ag=store.agent(proj.id,{name:'Chercheur',kind:'local'})
  const th=store.newThread(ag.id,'Fil recherche')
  const thArch=store.newThread(ag.id,'Fil archive')
  store.message(th.id,'user','Question humaine alpha-bravo')
  store.message(th.id,'assistant','Reponse modele charlie-delta')
  store.message(th.id,'integration','Bruit technique integration-only-noise')
  store.message(thArch.id,'assistant','Archive precieuse echo-foxtrot')
  store.run('UPDATE threads SET archived=1 WHERE id=?',thArch.id)

  const hitUser=store.list({query:'alpha-bravo',archived:null})
  assert.equal(hitUser.rows.length,1,'Le message utilisateur doit etre trouve')
  const hitArch=store.list({query:'echo-foxtrot',archived:null})
  assert.equal(hitArch.rows.length,1,'Le message archive doit rester trouvable')
  const hitNoise=store.list({query:'integration-only-noise',archived:null})
  assert.equal(hitNoise.rows.length,0,'Le role integration ne doit pas polluer FTS5')

  // 2. Simuler une base ancienne (sans content='messages') et verifier optimizeFts()
  store.transaction(()=>{
    store.db.exec(`
      DROP TRIGGER IF EXISTS message_search;
      DROP TRIGGER IF EXISTS message_delete;
      DROP TRIGGER IF EXISTS message_edit;
      DROP TABLE IF EXISTS search;
      CREATE VIRTUAL TABLE search USING fts5(body,tokenize='trigram');
      INSERT INTO search(rowid,body) SELECT id,body FROM messages;
    `)
  })
  assert.equal(isExternalFts(store.db),false)
  assert.equal(storageStatus(store).ftsLegacy,true)
  assert.ok(store.one("SELECT name FROM sqlite_master WHERE type='table' AND name='search_content'"),
    'L ancienne table search_content doit exister avant migration')

  const migrated=await optimizeFts(store)
  assert.equal(migrated.optimized,true)
  assert.equal(migrated.ftsLegacy,false)
  assert.equal(migrated.indexedMessages,3,'Seuls les 3 messages non-integration doivent etre reindexes')
  assert.equal(isExternalFts(store.db),true)
  assert.equal(store.one("SELECT name FROM sqlite_master WHERE type='table' AND name='search_content'"),undefined,
    'search_content doit disparaitre apres optimizeFts()')
  assert.equal(store.list({query:'charlie-delta',archived:null}).rows.length,1)
  assert.equal(store.list({query:'echo-foxtrot',archived:null}).rows.length,1)
  assert.equal(store.list({query:'integration-only-noise',archived:null}).rows.length,0)

  // Un deuxieme appel est idempotent
  const second=await optimizeFts(store)
  assert.equal(second.alreadyOptimized,true)
})

test('SC-002 & SC-003 : suppression reelle des vieilles etapes, expiration pre-compaction, protection stricte et anti-reimport',async t=>{
  const dir=tempDir(t,'ret-369-')
  const station=await startStation({
    dir,
    config:{id:'h369-ret',label:'Retention 369',autoRetention:false}
  })
  t.after(()=>station.stop())
  const store=station.service.store
  const proj=store.project(tempDir(t,'ret-proj-'))

  const mainAg=store.agent(proj.id,{name:'Principal',kind:'local'})
  const subAg=store.agent(proj.id,{name:'Renfort',kind:'local'})
  store.run('UPDATE agents SET parent=?,relation=? WHERE id=?',mainAg.id,'side',subAg.id)

  const thActive=store.newThread(mainAg.id,'Fil actif')
  const thArchived=store.newThread(mainAg.id,'Fil archive')
  const thSub=store.newThread(subAg.id,'Fil sous-agent')
  store.run('UPDATE threads SET archived=1 WHERE id=?',thArchived.id)

  const now=Date.now()
  const bigOut=randomBytes(6000).toString('base64') // > 4 Kio meme compresse (DEFLATE)

  // Enregistrer un tour importe avec un stamp pour verifier que turns.stamp survit
  store.run('INSERT INTO turns(thread,turn,stamp,meta) VALUES(?,?,?,?)',
    thActive.id,'turn-old','stamp-origine-intact','{"status":"completed"}')
  store.run('INSERT INTO turns(thread,turn,stamp,meta) VALUES(?,?,?,?)',
    thArchived.id,'turn-arch','stamp-archive-intact','{"status":"completed"}')
  store.run('INSERT INTO turns(thread,turn,stamp,meta) VALUES(?,?,?,?)',
    thSub.id,'turn-sub','stamp-sub-intact','{"status":"completed"}')

  // 1. Etape technique > 30 j dans un fil actif -> doit etre supprimee (stepDeleteDays=30)
  store.history.saveStep(thActive.id,'turn-old',{
    ref:'old-cmd',position:1,time:now-40*DAY_MS,kind:'command_execution',status:'completed',label:'ls',detail:{output:bigOut}
  })
  // 2. Etapes protegees > 40 j -> jamais supprimees
  store.history.saveStep(thActive.id,'turn-old',{
    ref:'old-note',position:2,time:now-40*DAY_MS,kind:'note',status:'completed',label:'Note',detail:{output:bigOut}
  })
  store.history.saveStep(thActive.id,'turn-old',{
    ref:'old-failed',position:3,time:now-40*DAY_MS,kind:'command_execution',status:'failed',label:'Echec',detail:{output:bigOut}
  })
  store.history.saveStep(thActive.id,'turn-old',{
    ref:'old-delegate',position:4,time:now-40*DAY_MS,kind:'dynamic_tool',status:'completed',label:'bridget_delegate',detail:{output:bigOut}
  })
  store.history.saveStep(thActive.id,'turn-old',{
    ref:'old-render',position:5,time:now-40*DAY_MS,kind:'dynamic_tool',status:'completed',label:'t3-code.html_render',detail:{output:bigOut}
  })
  store.history.saveStep(thActive.id,'turn-old',{
    ref:'old-img-step',position:6,time:now-40*DAY_MS,kind:'command_execution',status:'completed',label:'Capture',detail:{output:bigOut}
  })
  // Attacher une image a old-img-step pour tester la protection galerie
  store.run('INSERT INTO files(id,project,name,mime,size) VALUES(?,?,?,?,?)',
    'img-1',proj.id,'capture.png','image/png',128)
  store.run('INSERT INTO step_images(thread,turn,ref,file) VALUES(?,?,?,?)',
    thActive.id,'turn-old','old-img-step','img-1')

  // 3. Etape dans un fil archive > 7 j -> supprimee
  store.history.saveStep(thArchived.id,'turn-arch',{
    ref:'arch-cmd',position:1,time:now-10*DAY_MS,kind:'command_execution',status:'completed',label:'grep',detail:{output:bigOut}
  })

  // 4. Etape dans un sous-agent inactif > 2 j -> supprimee
  store.history.saveStep(thSub.id,'turn-sub',{
    ref:'sub-cmd',position:1,time:now-3*DAY_MS,kind:'command_execution',status:'completed',label:'rg',detail:{output:bigOut}
  })
  store.run('UPDATE threads SET updated=? WHERE id=?',now-3*DAY_MS,thSub.id)

  // 5. Etape recente (4 j) AVANT une compaction vieille de 3 j -> sortie > 4 Kio expiree en stub, ligne conservee
  store.history.saveStep(thActive.id,'turn-comp',{
    ref:'before-comp',position:1,time:now-4*DAY_MS,kind:'command_execution',status:'completed',label:'build',detail:{output:bigOut}
  })
  store.history.saveStep(thActive.id,'turn-comp',{
    ref:'the-compaction',position:2,time:now-3*DAY_MS,kind:'compaction',status:'completed',label:'Compaction',detail:{summary:'ok'}
  })

  const res=await runRetention(store,{manual:true,days:7,stepDeleteDays:30})
  const r=res.lastRun
  assert.ok(r.deletedSteps>=3,`Au moins 3 vieilles etapes doivent etre supprimees, observe ${r.deletedSteps}`)
  assert.ok(r.compactedPreCompaction>=1,`Au moins 1 sortie pre-compaction doit etre expiree, observe ${r.compactedPreCompaction}`)

  const hasStep=(thread,ref)=>Boolean(store.one('SELECT 1 FROM steps WHERE thread=? AND ref=?',thread,ref))
  assert.equal(hasStep(thActive.id,'old-cmd'),false,'Etape > 30 j doit etre supprimee')
  assert.equal(hasStep(thArchived.id,'arch-cmd'),false,'Etape archivee > 7 j doit etre supprimee')
  assert.equal(hasStep(thSub.id,'sub-cmd'),false,'Etape sous-agent > 2 j doit etre supprimee')

  // Protections strictes
  assert.equal(hasStep(thActive.id,'old-note'),true,'note doit etre protegee')
  assert.equal(hasStep(thActive.id,'old-failed'),true,'failed doit etre protegee')
  assert.equal(hasStep(thActive.id,'old-delegate'),true,'bridget_delegate doit etre protegee')
  assert.equal(hasStep(thActive.id,'old-render'),true,'t3-code.html_render doit etre protegee')
  assert.equal(hasStep(thActive.id,'old-img-step'),true,'etape liee a step_images doit etre protegee')
  assert.equal(hasStep(thActive.id,'the-compaction'),true,'compaction doit etre protegee')

  // Pre-compaction : etape conservee mais sortie expiree en stub
  assert.equal(hasStep(thActive.id,'before-comp'),true)
  const compRow=store.one('SELECT id,detail FROM steps WHERE thread=? AND ref=?',thActive.id,'before-comp')
  assert.equal(store.history.detail({id:thActive.id,event:compRow.id}).expired,true,'La sortie pre-compaction doit pointer sur le stub expire')

  // Anti-reimportation : turns.stamp conserve + prunedSteps enregistre dans turns.meta
  const turnRow=store.one('SELECT stamp,meta FROM turns WHERE thread=? AND turn=?',thActive.id,'turn-old')
  assert.equal(turnRow.stamp,'stamp-origine-intact','turns.stamp doit rester intact pour eviter toute reimportation')
  assert.ok(turnRow.meta.prunedSteps>=1,'turns.meta.prunedSteps doit etre renseigne')

  // reclaimFreePages s'execute sans erreur
  const pages=reclaimFreePages(store,{maxPages:64})
  assert.ok(Number.isInteger(pages)&&pages>=0)
})

test('SC-004 : code-splitting esbuild (chunks immuables, CSP stricte, reduction du poids initial)',async t=>{
  const coreDir=new URL('../renderer/vendor/core/',import.meta.url)
  const appCore=readFileSync(new URL('app-core.mjs',coreDir))
  const chunkFiles=readdirSync(coreDir).filter(f=>f.startsWith('chunk-')&&f.endsWith('.mjs'))
  assert.ok(chunkFiles.some(f=>f.startsWith('chunk-settings-')),'Un chunk differe chunk-settings-*.mjs doit exister')
  assert.ok(chunkFiles.some(f=>f.startsWith('chunk-overview-')),'Un chunk differe chunk-overview-*.mjs doit exister')

  // Verifier les poids brotli : app-core.mjs + chunks differes
  const settingsFile=chunkFiles.find(f=>f.startsWith('chunk-settings-'))
  const overviewFile=chunkFiles.find(f=>f.startsWith('chunk-overview-'))
  const brCore=brotliSize(appCore)
  const brDeferred=brotliSize(readFileSync(new URL(settingsFile,coreDir)))+brotliSize(readFileSync(new URL(overviewFile,coreDir)))
  assert.ok(brCore<90*1024,`app-core.mjs brotli trop lourd : ${brCore} o`)
  assert.ok(brDeferred>30*1024,`Les chunks differes doivent representer un vrai gain (> 30 Kio brotli), observe ${brDeferred} o`)

  // Verifier le service HTTP de ./chunk-*.mjs (immutable + CSP stricte)
  const origin='https://split.example.test'
  const dir=tempDir(t,'split-369-')
  const station=await startStation({
    dir,
    config:{id:'h369-split',label:'Split 369',autoRetention:false,portal:{port:0,origin,requireSSO:false}}
  })
  t.after(()=>station.stop())
  const port=station.portal.address().port
  const base=`http://127.0.0.1:${port}/bureau/`
  const issued=await station.invoke({name:'deviceCode',params:{}},'setup')
  const pairRes=await fetch(base+'pair',{
    method:'POST',redirect:'manual',
    headers:{origin,'content-type':'application/x-www-form-urlencoded'},
    body:new URLSearchParams({code:issued.code,name:'Test Split'})
  })
  const cookie=pairRes.headers.get('set-cookie').split(';')[0]
  const res=await fetch(`${base}${settingsFile}`,{headers:{Cookie:cookie,'Accept-Encoding':'br'}})
  assert.equal(res.status,200)
  assert.match(res.headers.get('cache-control')||'',/immutable/)
  assert.match(res.headers.get('content-security-policy')||'',/script-src 'self'/)
})

test('SC-005 & SC-006 : troncature a la volee > 64 Kio + api.messageBody, et excludeArchived + api.archivedAgents',async t=>{
  const dir=tempDir(t,'net-369-')
  const station=await startStation({
    dir,
    config:{id:'h369-net',label:'Net 369',autoRetention:false}
  })
  t.after(()=>station.stop())
  const store=station.service.store
  const proj=store.project(tempDir(t,'net-proj-'))
  const agActive=store.agent(proj.id,{name:'Actif',kind:'local'})
  const agArch1=store.agent(proj.id,{name:'Archive Un',kind:'local'})
  const agArch2=store.agent(proj.id,{name:'Archive Deux',kind:'local'})
  const thActive=store.newThread(agActive.id,'Fil geant')
  const thArch1=store.newThread(agArch1.id,'Vieux fil 1')
  const thArch2=store.newThread(agArch2.id,'Vieux fil 2')
  store.run('UPDATE threads SET archived=1 WHERE id IN (?,?)',thArch1.id,thArch2.id)

  const giant='Bloc de donnees tres long. '.repeat(4500) // ~121 Kio
  const msgId=store.message(thActive.id,'assistant',giant)

  // Troncature en mode compactEvents: true
  const compact=await station.invoke({name:'thread',params:{id:thActive.id,compactEvents:true}})
  const mCompact=compact.messages.find(m=>m.id===msgId)
  assert.equal(mCompact.bodyTruncated,true,'Un message > 64 Kio doit etre tronque en mode compactEvents')
  assert.equal(mCompact.bodyLength,giant.length)
  assert.equal(mCompact.body.length,65536)

  // Sans compactEvents (Desktop natif) : corps integral
  const fullDesktop=await station.invoke({name:'thread',params:{id:thActive.id}})
  assert.equal(fullDesktop.messages.find(m=>m.id===msgId).body.length,giant.length)

  // Chargement a la demande via messageBody
  const loaded=await station.invoke({name:'messageBody',params:{thread:thActive.id,id:msgId}})
  assert.equal(loaded.body,giant)

  // Arbre allege excludeArchived: true
  const slimTree=await station.invoke({name:'tree',params:{excludeArchived:true}})
  assert.equal(slimTree.archivedAgentsCount,2)
  assert.equal(slimTree.agents.some(a=>a.id===agActive.id),true)
  assert.equal(slimTree.agents.some(a=>a.id===agArch1.id||a.id===agArch2.id),false)

  // Arbre complet par defaut
  const fullTree=await station.invoke({name:'tree',params:{}})
  assert.equal(fullTree.agents.some(a=>a.id===agArch1.id),true)

  // Pagination archivedAgents
  const page1=await station.invoke({name:'archivedAgents',params:{offset:0,limit:1}})
  assert.equal(page1.total,2)
  assert.equal(page1.rows.length,1)
  assert.equal(page1.next,1)
  const page2=await station.invoke({name:'archivedAgents',params:{offset:1,limit:10}})
  assert.equal(page2.rows.length,1)
  assert.equal(page2.next,null)
})

test('SC-007 : nettoyage gouverne des worktrees Git (refuse sale, non fusionne, < 24 h ; retire propre fusionne > 24 h sans --force)',async t=>{
  const repoDir=tempDir(t,'wt-repo-')
  const git=(cwd,args)=>execFileSync('git',args,{cwd,encoding:'utf8',env:{
    ...process.env,
    GIT_AUTHOR_NAME:'Test',GIT_AUTHOR_EMAIL:'test@example.test',
    GIT_COMMITTER_NAME:'Test',GIT_COMMITTER_EMAIL:'test@example.test'
  }})
  git(repoDir,['init','-b','main'])
  writeFileSync(join(repoDir,'README.md'),'base\n')
  git(repoDir,['add','README.md'])
  git(repoDir,['commit','-m','init'])

  const wtClean=join(repoDir,'.worktrees','clean-merged')
  const wtDirty=join(repoDir,'.worktrees','dirty-merged')
  const wtUnmerged=join(repoDir,'.worktrees','unmerged')
  const wtRecent=join(repoDir,'.worktrees','recent-merged')

  git(repoDir,['worktree','add','-b','br-clean',wtClean,'main'])
  git(repoDir,['worktree','add','-b','br-dirty',wtDirty,'main'])
  writeFileSync(join(wtDirty,'dirty.txt'),'wip\n')
  git(repoDir,['worktree','add','-b','br-unmerged',wtUnmerged,'main'])
  writeFileSync(join(wtUnmerged,'extra.txt'),'unmerged\n')
  git(wtUnmerged,['add','extra.txt'])
  git(wtUnmerged,['commit','-m','unmerged commit'])
  git(repoDir,['worktree','add','-b','br-recent',wtRecent,'main'])

  // Vieillir 3 worktrees de 48 h, laisser wtRecent recent
  const oldTime=new Date(Date.now()-48*3600*1000)
  for(const p of [wtClean,wtDirty,wtUnmerged]){
    utimesSync(p,oldTime,oldTime)
    utimesSync(join(p,'.git'),oldTime,oldTime)
  }

  const dir=tempDir(t,'wt-desk-')
  const station=await startStation({dir,config:{id:'h369-wt',label:'WT 369',autoRetention:false}})
  t.after(()=>station.stop())
  const store=station.service.store
  const proj=store.project(repoDir,repoDir,'RepoWT')

  const report=await inspectWorktrees(store)
  assert.equal(report.total,4)
  assert.equal(report.eligible,1,'Un seul worktree doit etre eligible')
  const byBranch=b=>report.rows.find(r=>r.branch===b)
  assert.equal(byBranch('br-clean').eligible,true)
  assert.equal(byBranch('br-dirty').eligible,false)
  assert.match(byBranch('br-dirty').reason,/non commité/i)
  assert.equal(byBranch('br-unmerged').eligible,false)
  assert.match(byBranch('br-unmerged').reason,/non fusionnée/i)
  assert.equal(byBranch('br-recent').eligible,false)
  assert.match(byBranch('br-recent').reason,/moins de 24 h/i)

  // Refus sur worktree sale et non fusionne
  await assert.rejects(()=>cleanWorktree(store,{projectId:proj.id,path:wtDirty}),/non commité/i)
  await assert.rejects(()=>cleanWorktree(store,{projectId:proj.id,path:wtUnmerged}),/non fusionnée/i)
  await assert.rejects(()=>cleanWorktree(store,{projectId:proj.id,path:wtRecent}),/moins de 24 h/i)

  // Retrait propre du seul worktree eligible
  const cleaned=await cleanWorktree(store,{projectId:proj.id,path:wtClean})
  assert.equal(cleaned.removed,true)
  assert.equal(cleaned.branchDeleted,true)
  const after=await inspectWorktrees(store)
  assert.equal(after.total,3)
  assert.equal(after.eligible,0)
})

test('SC-008 : E2E Chromium (chunk settings a la demande, Lire la suite, tiroir Archives et classement Au calme)',async t=>{
  const dir=tempDir(t,'e2e-369-')
  const front=await startHttpsFront(makeTlsCert(dir),()=>station.portal.address().port)
  const origin='https://127.0.0.1:'+front.address().port
  const base=origin+'/bureau/'
  const station=await startStation({
    dir,
    config:{id:'h369-e2e',label:'E2E 369',autoRetention:false,portal:{port:0,origin,requireSSO:false}}
  })
  let browser
  t.after(async()=>{
    try{await browser?.close()}
    finally{
      await station.stop()
      front.closeAllConnections?.()
      await new Promise(r=>front.close(r))
    }
  })

  const store=station.service.store
  const proj=store.project(tempDir(t,'e2e-proj-'))
  const now=Date.now()

  // Agent actif avec message geant (> 64 Kio)
  const agMain=store.agent(proj.id,{name:'Actif Principal',kind:'local'})
  const thMain=store.newThread(agMain.id,'Fil principal')
  const tailMarker='MARQUEUR_FIN_MESSAGE_GEANT_369'
  const giant='Paragraphe detaille de verification. '.repeat(2200)+tailMarker
  store.message(thMain.id,'assistant',giant)

  // Agent temporaire inactif > 14 j -> doit aller dans Au calme quand autoSettleDays=7
  const agTemp=store.agent(proj.id,{name:'Temporaire Calme',kind:'local',lifetime:'temporary'})
  const thTemp=store.newThread(agTemp.id,'Ancien fil temporaire')
  store.run('UPDATE threads SET updated=? WHERE id=?',now-20*DAY_MS,thTemp.id)

  // Agent permanent (lifetime=persistent) inactif > 14 j -> doit rester dans les actifs
  const agPerm=store.agent(proj.id,{name:'Permanent Protege',kind:'local',lifetime:'persistent'})
  const thPerm=store.newThread(agPerm.id,'Fil permanent ancien')
  store.run('UPDATE threads SET updated=? WHERE id=?',now-20*DAY_MS,thPerm.id)

  // Agent archive -> masque du bootstrap, charge a la demande dans Archives (1)
  const agArch=store.agent(proj.id,{name:'Ancien Archive',kind:'local'})
  const thArch=store.newThread(agArch.id,'Fil ferme')
  store.run('UPDATE threads SET archived=1 WHERE id=?',thArch.id)

  // Activer autoSettleDays=7
  store.setPref('prefs',{...store.pref('prefs'),autoSettleDays:7})

  browser=await chromium.launch({headless:true,...(process.env.CHROME_BIN?{executablePath:process.env.CHROME_BIN}:{})})
  const {page}=await pairBrowser(browser,{station,base})

  const chunkReqs=[]
  page.on('request',req=>{
    const u=req.url()
    if(u.includes('/chunk-'))chunkReqs.push(u)
  })

  await page.goto(base+'#fil='+thMain.id)
  await page.waitForSelector('article[data-message]')

  // 1. chunk-settings-*.mjs ne doit pas etre charge au demarrage
  assert.equal(chunkReqs.some(u=>u.includes('chunk-settings-')),false,'chunk-settings-*.mjs ne doit pas charger au demarrage')

  // 2. Bouton Lire la suite sur le message geant -> charge le texte complet
  const expandBtn=page.locator('button[data-act="expandMessageBody"]')
  await expandBtn.waitFor({timeout:5000})
  assert.equal(await page.locator('.feed').innerText().then(x=>x.includes(tailMarker)),false)
  await expandBtn.click()
  await page.waitForFunction(m=>document.querySelector('.feed')?.textContent?.includes(m),tailMarker,{timeout:5000})

  // 3. Section Au calme : Temporaire Calme est replie dedans, Permanent Protege reste visible dans les actifs
  await page.locator('button[data-act="foldSettled"]').waitFor({timeout:5000})
  const sidebarText=()=>page.locator('aside').innerText()
  assert.equal((await sidebarText()).includes('Permanent Protege'),true)
  assert.equal((await sidebarText()).includes('Temporaire Calme'),false)
  await page.locator('button[data-act="foldSettled"]').click()
  await page.getByText('Temporaire Calme').waitFor({timeout:5000})

  // 4. Tiroir Archives (1) charge a la demande via api.archivedAgents
  const archBtn=page.locator('button[data-act="foldArchivedAgents"]')
  await archBtn.waitFor({timeout:5000})
  assert.equal((await sidebarText()).includes('Ancien Archive'),false)
  await archBtn.click()
  await page.getByText('Ancien Archive').waitFor({timeout:5000})

  // 5. Ouvrir Parametres charge settings-*.mjs paresseusement et affiche Stockage et hygiene
  await page.click('#btnSettings')
  await page.locator('.sk-nav').getByText('Exécution',{exact:true}).click()
  await page.locator('.retentionBlock select[name="stepDeleteDays"]').waitFor({timeout:5000})
  await page.locator('.retentionBlock select[name="autoSettleDays"]').waitFor({timeout:5000})
  assert.equal(chunkReqs.some(u=>u.includes('chunk-settings-')),true,'chunk-settings-*.mjs doit se charger a l ouverture des parametres')
})
