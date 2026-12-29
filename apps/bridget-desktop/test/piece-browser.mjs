// Une seule action de la fenêtre au lecteur du poste. Aucun compte réel.
import {EventEmitter} from 'node:events'
import {stopFollowed} from '../main/followed-turn.mjs'
import assert from 'node:assert/strict'
import {createHash,randomUUID} from 'node:crypto'
import {readFileSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {crc32,deflateSync} from 'node:zlib'
import {chromium} from 'playwright-core'
import {makeTlsCert,startHttpsFront,pairBrowser} from './portal-fixture.mjs'
import {stations} from './stations.mjs'
import {storedLimit} from '../renderer/piece-limits.mjs'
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
  bridge.session=async()=>({address:randomUUID(),checkProject:async action=>assert.equal(action,'piece')})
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
  await page.goto(base+'#fil='+thread.id)
  await page.waitForSelector('#msg')
  const source=png(storedLimit),digest=sha(source),name='Capture du Bureau.png',file=join(relay.dir,name)
  writeFileSync(file,source)
  step='joindre dans la fenêtre distante'
  const question='Que manque-t-il en bas de la colonne ?'
  await page.fill('#msg',question)
  const [dialog]=await Promise.all([page.waitForEvent('filechooser'),page.click('.composer [data-act="attach"]')])
  await dialog.setFiles(file)
  await page.waitForSelector('.pieceProgress')
  assert.equal(await page.isDisabled('#send'),true)
  await page.locator('.composerThumb img').evaluate(img=>img.decode())
  await page.click('.composerThumb')
  await page.locator('.lbStage img').evaluate(img=>img.decode())
  await page.click('.lbClose')
  step='conserver après rechargement et télécharger'
  await page.reload()
  await page.locator('.composerThumb img').evaluate(img=>img.decode())
  const row=store.one('SELECT * FROM files WHERE name=?',name)
  assert.equal(row.size,storedLimit)
  assert.equal(sha(readFileSync(join(station.service.workspace.dir,row.id))),digest)
  assert.equal(relay.store.one('SELECT count(*) n FROM files').n,0)
  const [download]=await Promise.all([page.waitForEvent('download'),page.evaluate(async r=>
    (await import('./client.mjs')).client.savePiece({id:r.project,file:r.id}),row)])
  assert.equal(sha(readFileSync(await download.path())),digest)
  assert.equal(await page.inputValue('#msg'),question)
  step='poste incertain, brouillon intact'
  recipient.host='indisponible'
  await page.click('#send')
  await page.getByText(/Le poste de cet agent n’est pas confirmé/).first().waitFor()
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
  await page.fill('#msg','Vérifie aussi le plan')
  assert.equal(await page.isVisible('#send'),true)
  assert.equal(await page.isVisible('.stopTurn'),true)
  await page.press('#msg','Enter')
  await page.waitForSelector('[data-act=heldNow]')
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
  await picker.setFiles(['Façade.png','Plan.png'].map(name=>({name,mimeType:'image/png',buffer:png(512)})))
  await page.waitForFunction(()=>document.querySelectorAll('.composerThumb img').length===2)
  await page.fill('#msg','Vérifie les deux dessins')
  await page.click('#send')
  const files=page.locator('.heldRow [data-held-image]')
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
  assert.equal(await askStop.isChecked(),false)
  await askStop.click()
  await page.waitForFunction(async()=>(await import('./ui.mjs')).state.prefs.confirmStop===true)
  assert.equal(store.pref('prefs').confirmStop,true)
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
