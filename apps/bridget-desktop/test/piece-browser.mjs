// Une seule action de la fenêtre au lecteur du poste. Aucun compte réel.
import {EventEmitter} from 'node:events'
import {stopFollowed} from '../main/followed-turn.mjs'
import assert from 'node:assert/strict'
import {createHash,randomUUID} from 'node:crypto'
import {readFileSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {crc32,deflateSync} from 'node:zlib'
import {chromium} from 'playwright-core'
import {evidence} from './evidence.mjs'
import {makeTlsCert,startHttpsFront,pairBrowser} from './portal-fixture.mjs'
import {stations} from './stations.mjs'
import {imageLimit} from '../renderer/piece-limits.mjs'
import {localHost} from '../main/bridge.mjs'
import {attachSample,prefix} from './archive-sample.mjs'

const sha=bytes=>createHash('sha256').update(bytes).digest('hex')
function chunk(tag,bytes){
  const c=Buffer.alloc(12+bytes.length)
  c.writeUInt32BE(bytes.length)
  c.write(tag,4,'ascii')
  bytes.copy(c,8)
  c.writeUInt32BE(crc32(c.subarray(4,-4)),c.length-4)
  return c
}
// Image décodable même à la limite du stockage, avec un bloc auxiliaire.
function png(size){
  const header=Buffer.from('89504e470d0a1a0a','hex')
  const ihdr=chunk('IHDR',Buffer.from('00000001000000010802000000','hex'))
  const idat=chunk('IDAT',deflateSync(Buffer.from([0,44,124,201]))),end=chunk('IEND',Buffer.alloc(0))
  return Buffer.concat([header,ihdr,idat,chunk('raNd',Buffer.alloc(size-header.length-ihdr.length-idat.length-end.length-12,243)),end])
}
const cleanup=[]
const [desk,relay]=await stations({after:fn=>cleanup.push(fn)},['atelier','portable'])
const front=await startHttpsFront(makeTlsCert(relay.dir),()=>relay.station.portal.address().port)
const origin='https://127.0.0.1:'+front.address().port,base=origin+'/bureau/'
relay.config.portal={port:0,origin,requireSSO:false}
relay.config.initial=desk.id
let browser,step='préparation'
const errors=[],received=[]
try{
  await desk.open()
  await relay.open()
  const {store,station}=desk
  const p=store.project(desk.dir)
  store.editProject(p.id,{settings:{bridget:true}})
  const address=randomUUID(),agent=store.agent(p.id,{kind:'contact',name:'Relecture',address})
  const thread=store.newThread(agent.id,'Plan de travail')
  const recipient={address,root:p.root,name:agent.name,state:'connected',host:localHost,projectHost:localHost}
  const bridge=station.service.bridge
  bridge.directory=async()=>[{...recipient}]
  let projectChecks=0
  bridge.session=async project=>{
    assert.equal(project.id,p.id)
    return {address:randomUUID(),checkProject:async action=>{
      assert.equal(action,'piece')
      projectChecks++
    }}
  }
  bridge.limitInfo=async(project,q)=>{
    assert.equal(project.id,p.id)
    assert.equal(q.project,p.id)
    assert.equal(q.rule,'queue_messages')
    return {...q,effective:{source:'factory',choice:{mode:'off'}}}
  }
  bridge.cursor=async()=>null
  bridge.call=async(_p,name,args)=>{
    if(name!=='bridget_send')return {}
    const ref=JSON.parse(args.body.split('\n').at(-1))[0]
    received.push({to:args.to,digest:sha(readFileSync(ref.chemin)),name:ref.nom,text:args.body.length})
    return {status:'stored',id:args.id}
  }
  browser=await chromium.launch({headless:true,...(process.env.CHROME_BIN?{executablePath:process.env.CHROME_BIN}:{})})
  const {context,page}=await pairBrowser(browser,{station:relay.station,base})
  page.setDefaultTimeout(15000)
  page.on('pageerror',e=>errors.push(e.message))
  step='cent références dans la saisie, sur ordinateur et téléphone'
  const cited=store.newThread(agent.id,'Relecture des extraits')
  const sources=Array.from({length:100},(_,i)=>({message:store.message(cited.id,'assistant',
    'Passage '+(i+1)+' du dossier à examiner avant la réunion du groupe de travail.'+(i===0?' Texte.'.repeat(1800):''))}))
  const selection=store.references(cited.id,sources)
  store.draft(cited.id,store.getThread(cited.id).version,{text:'Compare ces passages.',files:[],refs:selection})
  const original=page.viewportSize()
  await page.goto(base+'#fil='+cited.id)
  await page.waitForFunction(()=>document.querySelectorAll('.composerRefs .refChip').length===100)
  for(const size of [original,{width:390,height:750}]){
    await page.setViewportSize(size)
    assert.equal(await page.locator('.composerRefs .refCount').innerText(),'100 références')
    assert.match(await page.locator('.composerRefs .refChip').first().innerText(),/Début uniquement/)
    if(process.env.DESKTOP_EVIDENCE)await evidence(page,process.env.DESKTOP_EVIDENCE,'web-references-'+size.width)
    const result=await page.evaluate(()=>{
      const clips=document.querySelector('.composerRefs .refChips')
      const inFrame=el=>{const r=el.getBoundingClientRect();return r.top>=0&&r.bottom<=innerHeight&&r.left>=0&&r.right<=innerWidth}
      const remove=clips.querySelector('.refDrop').getBoundingClientRect()
      return {remove:remove.width>=21,first:inFrame(clips.querySelector('.refChip')),send:inFrame(document.querySelector('#send')),
        input:inFrame(document.querySelector('#msg')),overflow:clips.scrollWidth>clips.clientWidth+1}
    })
    assert.deepEqual(result,{remove:true,first:true,send:true,input:true,overflow:false})
  }
  await page.locator('.composerRefs .refDrop').last().click()
  await page.waitForFunction(()=>document.querySelectorAll('.composerRefs .refChip').length===99)
  assert.equal(await page.locator('.composerRefs .refCount').innerText(),'99 références')
  assert.equal(await page.inputValue('#msg'),'Compare ces passages.')
  assert.equal(received.length,0)
  await page.setViewportSize(original)
  await page.goto(base+'#fil='+thread.id)
  await page.waitForSelector('#msg')
  const source=png(imageLimit),digest=sha(source),name='Capture du Bureau.png',file=join(relay.dir,name)
  writeFileSync(file,source)
  step='joindre dans la fenêtre distante'
  // Supprimer trois réponses déjà émises par le vrai portail. Ne pas
  // interrompre la requête avant que le poste distant ait répondu.
  await page.evaluate(()=>{
    const network=window.fetch
    const trace=window.uploadTrace={writes:[],reads:[]}
    window.fetch=async(url,init)=>{
      const result=await network(url,init)
      if(!String(url).endsWith('/api')||typeof init?.body!=='string')return result
      const {name,params:q}=JSON.parse(init.body)
      if(name!=='uploadPart'||q.selectionBytes!==undefined)return result
      if(q.pieceStatus){
        if('data' in q)throw Error('Une consultation contient des octets de fichier.')
        trace.reads.push(q.at)
      }else{
        trace.writes.push(q.at)
        if(result.ok&&[0,q.total/2,q.total-512*1024].includes(q.at)){
          await result.text()
          throw Error('Réponse perdue après écriture')
        }
      }
      return result
    }
  })
  const question='Que manque-t-il en bas de la colonne ?'
  await page.fill('#msg',question)
  const [dialog]=await Promise.all([page.waitForEvent('filechooser'),page.click('.composer [data-act="attach"]')])
  await dialog.setFiles(file)
  await page.waitForSelector('.pieceProgress')
  assert.equal(await page.isDisabled('#send'),true)
  await page.locator('.composerThumb img').evaluate(img=>img.decode())
  const trace=await page.evaluate(()=>window.uploadTrace)
  assert.deepEqual(trace.writes,Array.from({length:64},(_,i)=>i*512*1024))
  assert.deepEqual(trace.reads,[0,source.length/2,source.length-512*1024])
  assert.equal(store.one('SELECT count(*) n FROM files').n,1)
  await page.click('.composerThumb')
  await page.locator('.lbStage img').evaluate(img=>img.decode())
  await page.click('.lbClose')
  step='conserver après rechargement et télécharger'
  await page.reload()
  await page.locator('.composerThumb img').evaluate(img=>img.decode())
  const row=store.one('SELECT * FROM files WHERE name=?',name)
  assert.equal(row.size,imageLimit)
  assert.equal(sha(readFileSync(join(station.service.workspace.dir,row.id))),digest)
  assert.equal(relay.store.one('SELECT count(*) n FROM files').n,0)
  const [download]=await Promise.all([page.waitForEvent('download'),page.evaluate(async r=>
    (await import('./client.mjs')).client.savePiece({id:r.project,file:r.id}),row)])
  assert.equal(sha(readFileSync(await download.path())),digest)
  assert.equal(await page.inputValue('#msg'),question)
  step='le sélecteur contrôle le total avant le premier transfert'
  const countFiles=()=>store.one('SELECT count(*) n FROM files').n
  const previousFiles=countFiles()
  const [tooMany]=await Promise.all([page.waitForEvent('filechooser'),page.click('.composer [data-act="attach"]')])
  await tooMany.setFiles(Array.from({length:100},(_,i)=>({name:'Note-'+i+'.txt',mimeType:'text/plain',buffer:Buffer.from('note')})))
  await page.locator('#toast').filter({hasText:'100 pièces'}).waitFor()
  assert.equal(countFiles(),previousFiles)
  assert.equal(await page.locator('.composerThumb img').count(),1)
  assert.equal(await page.inputValue('#msg'),question)
  step='espace insuffisant pour la sélection complète sur le poste du fil'
  const destination=station.service.workspace.delivery
  const room=destination.availableBytes
  let probes=0
  destination.availableBytes=async()=>{probes++;return 6}
  try{
    const [batch]=await Promise.all([page.waitForEvent('filechooser'),page.click('.composer [data-act="attach"]')])
    await batch.setFiles(['un','deux'].map(n=>({name:n+'.txt',mimeType:'text/plain',buffer:Buffer.from('note')})))
    await page.waitForFunction(()=>document.querySelector('#toast')?.textContent.includes('espace libre')||
      document.querySelectorAll('.attachments [data-act]').length>2)
    assert.equal(countFiles(),previousFiles,'La place du lot se vérifie avant la copie de la première pièce')
    assert.equal(probes,1)
    await page.locator('#toast').filter({hasText:'espace libre'}).waitFor()
    assert.equal(await page.inputValue('#msg'),question)
    assert.deepEqual(store.getThread(thread.id).draft.files.map(f=>f.id),[row.id])
  }finally{destination.availableBytes=room}
  step='poste incertain, brouillon intact'
  recipient.host='indisponible'
  await page.click('#send')
  await page.getByText(/Le poste de cet agent n’est pas confirmé/).first().waitFor()
  assert.ok(projectChecks>0)
  const checksBeforeSend=projectChecks
  assert.equal(received.length,0)
  assert.equal(store.getThread(thread.id).draft.files[0].id,row.id)
  assert.equal(await page.inputValue('#msg'),question)
  step='remise à l’agent'
  recipient.host=localHost
  const [submitted]=await Promise.all([
    page.waitForResponse(r=>r.url().endsWith('/api')&&r.request().postDataJSON()?.name==='send'),
    page.click('#send')
  ])
  assert.equal((await submitted.json()).ok,true)
  await page.waitForSelector('.mine .msgThumb img')
  assert.ok(projectChecks>checksBeforeSend)
  assert.equal(received.length,1)
  const [result]=received
  assert.ok(result.text<2048)
  assert.equal(result.to,address)
  assert.equal(result.digest,digest)
  assert.equal(result.name,name)
  assert.equal(store.one('SELECT count(*) n FROM jobs').n,1)
  assert.deepEqual(errors,[])
  console.log('Image de 32 Mio, deux postes, agrandissement, téléchargement, refus, brouillon, une remise et lecture intégrale vérifiés.')
  step='transmettre une consigne à un seul agent depuis le portail'
  const sample=attachSample(desk)
  cleanup.push(()=>sample.db.close())
  sample.db.prepare('UPDATE projection_projects SET workspace_root=?').run(p.root)
  sample.ids.a=address
  sample.turn('a',4,[sample.user],'running')
  sample.db.exec("UPDATE "+prefix+"runs SET completed_at=NULL WHERE run_id='a4'")
  store.run("INSERT INTO origins (thread,source,remote,address,originRoot) VALUES (?,'t3','a',?,?)",thread.id,address,p.root)
  store.setPref('synchronisation:t3','on')
  recipient.transport='t3code'
  recipient.state='busy'
  const directed=[]
  bridge.call=async(_p,name,args)=>{
    if(name!=='bridget_send')return {}
    directed.push(args)
    return {status:'accepted',id:args.id}
  }
  await page.reload()
  await page.waitForSelector('.stopTurn')
  assert.equal(await page.isVisible('#send'),false)
  await page.fill('#msg','Prends aussi la hauteur')
  assert.equal(await page.getAttribute('#send','aria-label'),'Compléter la consigne en cours')
  assert.equal(await page.locator('[data-act=sendNow]').count(),0)
  await page.press('#msg','Enter')
  await page.locator('.mine[data-message]').filter({hasText:'Prends aussi la hauteur'}).waitFor()
  assert.deepEqual(directed.map(r=>[r.intent,r.to]),[['steer',address]])
  assert.equal(store.waiting.list(thread.id).length,0)
  directed.length=0
  // Une file déjà préparée doit garder son ordre. Sans texte, aucun choix
  // implicite entre deux messages. Avec une seule ligne le raccourci reste utile.
  await station.service.actions.send({key:randomUUID(),thread:thread.id,target:agent.id,
    text:'Premier en attente',version:store.getThread(thread.id).version})
  await page.reload()
  await page.waitForSelector('.heldRow')
  await page.fill('#msg','Vérifie aussi le plan')
  assert.equal(await page.isVisible('#send'),true)
  assert.equal(await page.isVisible('.stopTurn'),true)
  await page.press('#msg','Enter')
  await page.waitForFunction(()=>document.querySelectorAll('[data-act=heldNow]').length===2)
  await page.press('#msg','Meta+Enter')
  await page.getByText('Plusieurs messages attendent.',{exact:false}).first().waitFor()
  assert.deepEqual(store.waiting.list(thread.id).map(r=>r.text),['Premier en attente','Vérifie aussi le plan'])
  await page.locator('[data-act=heldRemove]').first().click()
  await page.waitForFunction(()=>document.querySelectorAll('[data-act=heldNow]').length===1)
  await page.waitForFunction(()=>document.querySelector('#msg').value==='Premier en attente')
  await page.fill('#msg','')
  assert.equal(directed.length,0)
  const id=await page.getAttribute('.heldRow','data-held')
  const actions=station.service.actions,interruptions=[],stop=actions.stop
  actions.stop=(thread,expected,reserve)=>stopFollowed(actions,thread,expected,async()=>{
    const socket=new EventEmitter()
    socket.send=packet=>{
      const command=JSON.parse(packet)
      interruptions.push(command.payload)
      socket.emit('message',JSON.stringify({_tag:'Exit',requestId:command.id,exit:{_tag:'Success',value:{sequence:42}}}))
    }
    socket.terminate=()=>{}
    return socket
  },reserve)
  assert.equal(await page.inputValue('#msg'),'')
  await page.press('#msg','Meta+Enter')
  await page.waitForFunction(()=>document.querySelector('.heldRow')&&!document.querySelector('[data-act=heldNow]'))
  actions.stop=stop
  assert.deepEqual(interruptions.map(x=>[x.type,x.runId]),[['run.interrupt','a4']])
  assert.equal(directed.length,0)
  sample.db.prepare("UPDATE "+prefix+"runs SET completed_at='2026-01-02T18:35:12Z',status='interrupted' WHERE run_id='a4'").run()
  await actions.release(thread.id)
  await page.waitForSelector('.heldRow',{state:'detached'})
  assert.equal(directed.length,1)
  assert.equal(directed[0].to,address)
  assert.equal(directed[0].id,id)
  assert.equal(directed[0].intent,undefined)
  const instruction=page.locator('.mine').filter({hasText:'Vérifie aussi le plan'})
  await instruction.waitFor()
  assert.equal(await instruction.count(),1)
  assert.equal(await instruction.locator('.mineActions small').count(),0)
  step='survol des pièces en attente sans déclencher la remise'
  sample.turn('a',5,[sample.user],'running')
  sample.db.exec("UPDATE "+prefix+"runs SET completed_at=NULL WHERE run_id='a5'")
  await page.reload()
  await page.waitForSelector('.stopTurn')
  const [picker]=await Promise.all([page.waitForEvent('filechooser'),page.click('.composer [data-act="attach"]')])
  const print=await context.newPage()
  await print.setContent('<h1>Plan du quartier</h1><p style="break-before:page">Cour intérieure</p>')
  const pdf=await print.pdf()
  await print.close()
  await picker.setFiles([...['Façade.png','Plan.png'].map(name=>({name,mimeType:'image/png',buffer:png(512)})),
    {name:'Relevé de la cour.PDF',mimeType:'application/pdf',buffer:pdf}])
  await page.waitForFunction(()=>document.querySelectorAll('.composerThumb img').length===2)
  await page.fill('#msg','Vérifie les deux dessins')
  await page.click('#send')
  const files=page.locator('.heldRow [data-held-image]')
  await files.first().locator('img').evaluate(img=>img.decode())
  assert.doesNotMatch(await page.innerText('.heldRow'),/Après la réponse|Relevé de la cour|Façade.png|Plan.png/)
  await files.first().click()
  await page.locator('dialog.lightbox img[alt="Façade.png"]').evaluate(img=>img.decode())
  await page.keyboard.press('Escape')
  const documentButton=page.getByRole('button',{name:'Ouvrir Relevé de la cour.PDF'})
  await documentButton.click()
  await page.waitForSelector('dialog.lightbox .pdfPages canvas')
  await page.getByRole('button',{name:'Page suivante',exact:true}).click()
  await page.locator('.lbReader [role=status]').filter({hasText:'2 / 2'}).waitFor()
  await page.locator('.lbClose').click()
  await page.waitForSelector('dialog.lightbox',{state:'detached'})
  assert.equal(await documentButton.evaluate(b=>b===document.activeElement),true)
  await files.first().hover()
  await page.locator('.filePeek img[alt="Façade.png"]').evaluate(img=>img.decode())
  await page.keyboard.press('Tab')
  await files.last().focus()
  await page.locator('.filePeek img[alt="Plan.png"]').evaluate(img=>img.decode())
  await page.keyboard.press('Escape')
  await page.waitForSelector('.filePeek',{state:'detached'})
  assert.equal(await files.last().evaluate(el=>el===document.activeElement),true)
  assert.equal(directed.length,1)
  assert.equal(store.waiting.list(thread.id).length,1)
  await page.click('[data-act=heldRemove]')
  await page.waitForSelector('.heldRow',{state:'detached'})
  step='demande d’arrêt et brouillon, depuis un navigateur sur un autre poste'
  const writer=store.agent(p.id,{kind:'local',name:'Rédaction'})
  const work=store.newThread(writer.id),key=randomUUID()
  store.begin({key,thread:work.id,kind:'local',payload:{target:writer.id,options:{}},text:'Première version',version:work.version})
  store.claim(key)
  store.progress(key,'working')
  const local=station.service.actions.local,abort=new AbortController()
  local.active.set(key,abort)
  abort.signal.addEventListener('abort',()=>station.service.actions.update(key,'cancelled'))
  await page.goto(base+'#fil='+work.id)
  await page.reload()
  await page.waitForSelector('.stopTurn')
  await page.fill('#msg','Arrêt sans confirmation')
  await page.click('.stopTurn')
  await page.waitForSelector('.stopTurn',{state:'hidden',timeout:4000})
  assert.equal(abort.signal.aborted,true)
  assert.equal(await page.inputValue('#msg'),'Arrêt sans confirmation')
  await page.evaluate(async()=>(await import('./ui.mjs')).go('settings','general'))
  const askStop=page.getByRole('switch',{name:'Confirmer l’arrêt d’une réponse'})
  const delay=page.locator('select[name=contactDelay]')
  assert.equal(await delay.inputValue(),'0')
  await delay.selectOption('20')
  await page.waitForFunction(async()=>(await import('./ui.mjs')).state.prefs.contactDelay===20)
  const relayQuota=page.getByRole('switch',{name:'Relais en cas de quota épuisé'})
  assert.equal(await relayQuota.isChecked(),false)
  await relayQuota.click()
  await page.waitForFunction(async()=>(await import('./ui.mjs')).state.prefs.quotaRelay===true)
  assert.equal(await askStop.isChecked(),false)
  await askStop.click()
  await page.waitForFunction(async()=>(await import('./ui.mjs')).state.prefs.confirmStop===true)
  assert.equal(store.pref('prefs').confirmStop,true)
  assert.equal(store.pref('prefs').contactDelay,20)
  assert.equal(store.pref('prefs').quotaRelay,true)
  await page.evaluate(async()=>(await import('./ui.mjs')).state.settings.fermer())
  await page.evaluate(async()=>(await import('./ui.mjs')).go('settings','shortcuts'))
  const shortcut=page.locator('select[name=sendNow]')
  assert.equal(await shortcut.inputValue(),'cmd')
  await shortcut.selectOption('ctrl')
  await page.waitForFunction(async()=>(await import('./ui.mjs')).state.prefs.shortcuts?.sendNow==='ctrl')
  assert.equal(store.pref('prefs').shortcuts.sendNow,'ctrl')
  const next=store.newThread(writer.id),second=randomUUID(),other=new AbortController()
  store.begin({key:second,thread:next.id,kind:'local',payload:{target:writer.id,options:{}},text:'Autre version',version:next.version})
  store.claim(second)
  store.progress(second,'working')
  local.active.set(second,other)
  other.signal.addEventListener('abort',()=>station.service.actions.update(second,'cancelled'))
  await page.goto(base+'#fil='+next.id)
  await page.reload()
  await page.waitForSelector('.stopTurn')
  await page.fill('#msg','Ce texte doit rester')
  await page.click('.stopTurn')
  await page.click('[data-no]')
  assert.equal(other.signal.aborted,false)
  await page.click('.stopTurn')
  await page.click('[data-yes]')
  await page.waitForSelector('.stopTurn',{state:'hidden'})
  assert.equal(other.signal.aborted,true)
  assert.equal(store.job(second).phase,'cancelled')
  assert.equal(await page.inputValue('#msg'),'Ce texte doit rester')
  assert.equal(store.one('SELECT count(*) n FROM jobs WHERE thread=?',next.id).n,1)
  assert.deepEqual(errors,[])
  console.log('Un envoi prioritaire et un arrêt confirmé sur le bon poste. Aucun message répété. Brouillon intact.')
  await context.close()
}catch(e){
  console.error(step,errors)
  throw e
}finally{
  await browser?.close()
  front.closeAllConnections()
  front.close()
  for(const stop of cleanup.reverse())await stop()
}
