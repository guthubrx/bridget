// Deux postes réels isolés et un navigateur vierge, sans identifiant personnel.
import assert from 'node:assert/strict'
import { createServer as createHttpsServer } from 'node:https'
import { request as httpRequest } from 'node:http'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { chromium } from 'playwright-core'
import { stations } from './stations.mjs'

function makeTlsCert(dir) {
  const key = join(dir, 'tls.key'), cert = join(dir, 'tls.crt')
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-nodes', '-keyout', key, '-out', cert, '-days', '1',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost'
  ], { stdio: 'ignore' })
  return { key: readFileSync(key), cert: readFileSync(cert) }
}

async function startHttpsFront(tlsOpts, getBackendPort) {
  const srv = createHttpsServer(tlsOpts, (req, res) => {
    const upstream = httpRequest({
      host: '127.0.0.1',
      port: getBackendPort(),
      method: req.method,
      path: req.url,
      headers: req.headers
    }, upRes => {
      res.writeHead(upRes.statusCode, upRes.headers)
      upRes.on('error',()=>res.destroy())
      upRes.pipe(res)
    })
    upstream.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end() })
    res.on('close',()=>upstream.destroy())
    req.pipe(upstream)
  })
  srv.listen(0, '127.0.0.1')
  await once(srv, 'listening')
  return srv
}

async function pairBrowser(browser, env) {
  const { code } = await env.station.invoke({ name: 'deviceCode', params: {} }, 'setup')
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 1,
    ignoreHTTPSErrors: true
  })
  const page = await context.newPage()
  await page.goto(env.base, { waitUntil: 'domcontentloaded' })
  await page.fill('input[name="name"]', 'Contrôle du bureau')
  await page.fill('input[name="code"]', code)
  await Promise.all([
    page.waitForURL(u => u.pathname.endsWith('/bureau/') && !u.pathname.endsWith('/pair')),
    page.click('button[type="submit"]')
  ])
  return { context, page }
}


const cleanup=[]
const [desk,relay]=await stations({after:fn=>cleanup.push(fn)},['atelier','portable'])
const front=await startHttpsFront(makeTlsCert(relay.dir),()=>relay.station.portal.address().port)
const origin='https://127.0.0.1:'+front.address().port
const base=origin+'/bureau/'
relay.config.portal={port:0,origin,requireSSO:false}
relay.config.initial=desk.id
const errors=[]
let browser,step='préparation'
async function seed(post,names,common){
  await post.open()
  const s=post.store,p=s.project(post.dir)
  const label=s.label({name:'Atelier'})
  return names.map((name,i)=>{
    const a=s.agent(p.id,{name,kind:'local'})
    s.setAgentLabels({agents:[a.id],add:[label.id],manual:true})
    const t=s.newThread(a.id,'Les décisions de '+name)
    if(!i&&common){s.run('UPDATE threads SET id=? WHERE id=?',common,t.id);t.id=common}
    s.message(t.id,'user','Peux-tu continuer ?')
    s.message(t.id,'assistant','Réponse de '+name)
    s.notify(t.id+':finished',t.id,'Travail fini')
    return {name,id:t.id,agent:a.id}
  })
}
try{
  const [pilot,lead,check,backup]=await seed(desk,['Pilote','Réalisation','Contrôle','Renfort'])
  const [other]=await seed(relay,['Portable'],pilot.id)
  browser=await chromium.launch({headless:true,...(process.env.CHROME_BIN?{executablePath:process.env.CHROME_BIN}:{})})
  const {context,page}=await pairBrowser(browser,{station:relay.station,base})
  page.setDefaultTimeout(7500)
  page.on('pageerror',e=>errors.push(e.message))
  const active=async row=>page.waitForFunction(label=>document.querySelector('.tile.focused .tileTab.selected')?.innerText.includes(label),row.name)
  const choose=async (row,side='right')=>{
    await page.click('[data-act=mosaic]')
    await page.selectOption('[name=position]',side)
    await page.locator('.tileChoices .tileChoice b').filter({hasText:row.name}).first().click()
    await active(row)
  }
  const input=()=>page.inputValue('#msg')
  const txt=who=>'Brouillon de '+who.name
  step='démarrage'
  await page.goto(base+'#fil='+pilot.id)
  await page.waitForSelector('article[data-message]')
  await page.fill('#msg',txt(pilot))
  step='glisser depuis le groupe'
  const actor=(item)=>page.locator('[data-actor="'+item.agent+'"]').first()
  await page.waitForSelector('.actorRow')
  const root=page.locator('.mosaic')
  const bounds=await root.boundingBox()
  await actor(lead).dragTo(root,{targetPosition:{x:bounds.width-22,y:bounds.height/2}})
  await active(lead)
  assert.equal(await input(),'')
  await page.fill('#msg',txt(lead))
  step='déplacer la séparation et prendre le focus'
  const grip=page.locator('.tileGrip').first()
  await grip.press('ArrowLeft')
  assert.equal(await grip.getAttribute('aria-valuenow'),'45')
  await page.keyboard.press('Meta+1')
  await active(pilot)
  assert.equal(await input(),txt(pilot))
  await choose(check,'bottom')
  await page.fill('#msg',txt(check))
  await page.waitForSelector('.tileRead .tileLine')
  step='dictée sur la saisie active puis annulation par changement de fil'
  await page.evaluate(async()=>{
    const {registerDictation}=await import('./composer-tools.mjs')
    window.detachSpeech=registerDictation(({signal})=>new Promise(resolve=>{window.recorded={signal,resolve}}))
  })
  await page.click('[data-act=dictate]')
  await page.evaluate(()=>window.recorded.resolve('suite'))
  await page.waitForFunction(()=>document.querySelector('#msg').value.endsWith(' suite'))
  await page.click('[data-act=dictate]')
  await page.keyboard.press('Meta+1')
  await active(pilot)
  assert.ok(await page.evaluate(()=>{window.recorded.resolve('ignoré');return window.recorded.signal.aborted}))
  assert.equal(await input(),txt(pilot))
  await page.evaluate(()=>window.detachSpeech())
  step='le refus de mémoriser le poste ne remplace pas la disposition actuelle'
  const layout=()=>page.evaluate(()=>Object.entries(sessionStorage).filter(([k])=>k.includes('bridget.disposition')))
  const previousLayout=await layout()
  assert.equal(previousLayout.length,1)
  await page.evaluate(()=>{
    const put=Storage.prototype.setItem
    Storage.prototype.setItem=function(key,value){
      if(this===sessionStorage&&key==='bridget.poste'){
        Storage.prototype.setItem=put
        window.storageDenied=true
        throw new DOMException('Écriture refusée','QuotaExceededError')
      }
      return put.call(this,key,value)
    }
  })
  await page.click('[data-act=mosaic]')
  await page.selectOption('[name=position]','bottom')
  await page.locator('.tileChoices .tileChoice b').filter({hasText:other.name}).first().click()
  await page.waitForFunction(()=>window.storageDenied)
  assert.deepEqual(await layout(),previousLayout)
  await active(pilot)
  assert.equal(await input(),txt(pilot))
  step='deux postes avec le même identifiant de fil'
  await choose(other,'bottom')
  assert.equal(await input(),'')
  await page.fill('#msg',txt(other))
  assert.equal(await page.locator('.tile').count(),4)
  assert.equal(await page.locator('#msg').count(),1)
  await page.waitForSelector('.tileRead .tileLine')
  assert.equal(await page.locator('.tileRead').filter({hasText:'Réponse de Pilote'}).count(),1)
  const note=pilot.id+':nouveau'
  desk.store.notify(note,pilot.id,'Nouveau message')
  await desk.call('editThread',{id:pilot.id,patch:{title:'Nouveau titre reçu',manual:true}})
  await page.waitForFunction(()=>[...document.querySelectorAll('.tileRead header')].some(el=>el.innerText.includes('Nouveau titre reçu')))
  assert.ok(desk.store.unread(pilot.id).includes(note))
  step='rappel'
  await page.click('[data-act=mosaic]')
  await page.click('.layouts summary')
  await page.fill('.saveBoard [name=label]','Suivi direct')
  await page.click('.saveBoard [type=submit]')
  await page.waitForSelector('.saveBoard',{state:'hidden'})
  await page.reload()
  await active(other)
  assert.equal(await page.locator('.tile').count(),4)
  assert.equal(await input(),txt(other))
  await page.keyboard.press('Meta+1')
  await active(pilot)
  assert.equal(await input(),txt(pilot))
  assert.equal(relay.store.thread(other.id).draft.text,txt(other))
  assert.equal(desk.store.thread(lead.id).draft.text,txt(lead))
  assert.equal(desk.store.thread(check.id).draft.text,txt(check)+' suite')
  step='un dépôt pendant la sauvegarde empêche le départ'
  assert.match(await page.evaluate(async()=>{
    const {go}=await import('./ui.mjs')
    const get=window.fetch
    let unblock,detected,end,started
    const reached=new Promise(resolve=>{detected=resolve})
    const pause=new Promise(resolve=>{unblock=resolve})
    const uploading=new Promise(resolve=>{started=resolve})
    const content=new Promise(resolve=>{end=resolve})
    window.fetch=async (url,options)=>{
      const q=typeof options?.body==='string'&&url==='./api'?JSON.parse(options.body):null
      const response=await get(url,options)
      if(q?.name==='draft'){detected();await pause}
      return response
    }
    const field=document.querySelector('#msg')
    field.value+=' en attente'
    field.dispatchEvent(new Event('input',{bubbles:true}))
    const writing=go('save').then(()=>'accepté',e=>e.message)
    try{
      await Promise.race([reached,new Promise((_,reject)=>setTimeout(()=>reject(Error('écriture attendue')),3500))])
      const transfer=go('attachPiece',()=>{started();return content})
      await uploading
      unblock()
      const result=await writing
      end([])
      await transfer
      return result
    }finally{window.fetch=get;unblock();end([])}
  }),/pièce/)
  await page.fill('#msg',txt(pilot))
  step='la dernière sélection subsiste malgré les réponses tardives'
  const race=async (first,last,until='thread')=>page.evaluate(async({first,last,until})=>{
    const {go,state}=await import('./ui.mjs')
    const get=window.fetch
    let unblock,detected
    const reached=new Promise(resolve=>{detected=resolve})
    const pause=new Promise(resolve=>{unblock=resolve})
    let parked=false
    window.fetch=async (url,options)=>{
      const q=typeof options?.body==='string'&&url==='./api'?JSON.parse(options.body):null
      const response=await get(url,options)
      if(!parked&&q?.name===until&&q.params.id===first){
        parked=true;detected();await pause
      }
      return response
    }
    const focus=index=>go('tileFocus',index+':0')
    try{
      const moving=typeof first==='string'&&until==='thread'?go('open',first):focus(first)
      await Promise.race([reached,new Promise((_,reject)=>setTimeout(()=>reject(Error('lecture attendue')),3500))])
      if(typeof last==='string')await go('open',last)
      else await focus(last)
      unblock()
      await moving
      return state.f.id
    }finally{window.fetch=get;unblock()}
  },{first,last,until})
  assert.equal(await race(lead.id,0),pilot.id)
  assert.equal(await input(),txt(pilot))
  step='retour au même fil pendant la relecture d’une version antérieure'
  const raceDraft=await page.evaluate(async()=>{
    const {go,state}=await import('./ui.mjs')
    await go('save')
    const get=window.fetch
    let unblock,detected
    const reached=new Promise(resolve=>{detected=resolve})
    const pause=new Promise(resolve=>{unblock=resolve})
    window.fetch=async (url,options)=>{
      const q=typeof options?.body==='string'&&url==='./api'?JSON.parse(options.body):null
      const response=await get(url,options)
      if(q?.name==='thread'&&q.params.around){detected();await pause}
      return response
    }
    const field=document.querySelector('#msg')
    try{
      const moving=go('open',{id:state.f.id,passage:state.f.messages[0].id})
      await Promise.race([reached,new Promise((_,reject)=>setTimeout(()=>reject(Error('passage attendu')),3500))])
      field.value+=' en relisant'
      field.dispatchEvent(new Event('input',{bubbles:true}))
      unblock()
      await moving
      return {text:document.querySelector('#msg').value,v:state.f.version}
    }finally{window.fetch=get;unblock()}
  })
  assert.equal(raceDraft.text,txt(pilot)+' en relisant')
  assert.equal(raceDraft.v,desk.store.thread(pilot.id).version)
  step='une coupure avant enregistrement ne fait pas perdre la pièce'
  const kept=await page.evaluate(async()=>{
    const {go,state,api}=await import('./ui.mjs')
    const get=window.fetch
    const piece=await api.upload({id:state.p.id,name:'note.txt',data:btoa('Contrôle')})
    let cut=false
    window.fetch=async(url,options)=>{
      const q=typeof options?.body==='string'&&url==='./api'?JSON.parse(options.body):null
      if(q?.name==='draft'){cut=true;throw Error('interruption simulée')}
      return get(url,options)
    }
    const field=document.querySelector('#msg')
    try{await go('attachPiece',()=>Promise.resolve([piece]))}catch{/* coupure voulue */}
    finally{window.fetch=get}
    state.offline=Date.now()
    field.value+=' avant la coupure'
    field.dispatchEvent(new Event('input',{bubbles:true}))
    const status=await go('save').then(()=>'accepté',e=>e.message)
    state.offline=null
    field.dispatchEvent(new Event('input',{bubbles:true}))
    await go('save')
    return {cut,status}
  })
  assert.equal(kept.cut,true)
  assert.match(kept.status,/pièce|brouillon/)
  assert.equal(desk.store.thread(pilot.id).draft.files[0].name,'note.txt')
  assert.ok(desk.store.thread(pilot.id).draft.text.endsWith(' avant la coupure'))
  step='onglet supplémentaire puis largeur téléphone'
  await choose(backup,'center')
  assert.equal(await page.locator('.tile').count(),4)
  assert.equal(await page.locator('.tile.focused .tileTab').count(),2)
  await page.setViewportSize({width:390,height:844})
  await page.waitForSelector('.tileStrip')
  assert.equal(await page.locator('.tile:visible').count(),1)
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),390)
  await page.locator('.tileStrip button').filter({hasText:lead.name}).click()
  await active(lead)
  assert.equal(await input(),txt(lead))
  assert.equal(desk.store.unread(pilot.id).length,0)
  assert.equal(desk.store.one('SELECT count(*) n FROM jobs').n,0)
  assert.equal(relay.store.one('SELECT count(*) n FROM jobs').n,0)
  step='deux fenêtres sur deux postes avec deux réponses à écouter'
  const second=await context.newPage()
  second.setDefaultTimeout(7500)
  second.on('pageerror',e=>errors.push(e.message))
  await second.goto(base+'#fil='+other.id+'&poste='+relay.id)
  await second.waitForSelector('article[data-message]')
  const heard=post=>post.store.one('SELECT count(*) n FROM voice_heard').n
  const output=[]
  for(const [tab,post,row] of [[page,desk,lead],[second,relay,other]]){
    post.station.service.commands.speak=p=>{
      output.push({post:post.id,announce:p.announce})
      return {audio:'AA==',speedApplied:true,total:1,segment:p.segment}
    }
    await tab.evaluate(async id=>{
      window.voices=[]
      window.Audio=class{
        play(){window.voices.push(this);return Promise.resolve()}
        pause(){}
        removeAttribute(){}
      }
      const {changeFollow}=await import('./follow-voice.mjs')
      await changeFollow(id,'also')
    },row.id)
  }
  const listen=tab=>tab.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')))
  const endReading=tab=>tab.evaluate(()=>window.voices.at(-1)?.onended?.())
  desk.store.message(lead.id,'assistant','Première annonce.')
  await listen(page)
  await page.waitForFunction(()=>window.voices.length===1)
  assert.equal(heard(desk),1)
  relay.store.message(other.id,'assistant','Deuxième annonce.')
  const reading=second.waitForResponse(r=>r.url().endsWith('/api')&&r.request().postDataJSON()?.name==='voiceFollow'&&r.request().postDataJSON().params.action==='poll')
  await listen(second)
  await (await reading).finished()
  await second.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))))
  assert.equal(heard(relay),0,'la seconde réponse attend la fin de la première')
  await endReading(page)
  await listen(page)
  await listen(second)
  await Promise.race([page.waitForFunction(()=>window.voices.length===2),second.waitForFunction(()=>window.voices.length===1)])
  assert.equal(heard(relay),1)
  assert.equal(heard(desk),1)
  assert.deepEqual(output.map(x=>x.post),[desk.id,relay.id])
  assert.equal(output[0].announce,true)
  await endReading(page)
  await endReading(second)
  step='les deux fils de même identifiant gardent leur brouillon hors ligne'
  const offline=async(tab,id,text)=>tab.evaluate(async({id,text})=>{
    const {keepOutboxDraft,outboxDraft}=await import('./outbox.mjs')
    if(text)keepOutboxDraft({id,version:0,generation:0},text)
    return outboxDraft(id)?.text
  },{id,text})
  assert.equal(await offline(page,pilot.id,'Premier poste'),'Premier poste')
  assert.equal(await offline(second,other.id,'Autre poste'),'Autre poste')
  assert.equal(await offline(page,pilot.id),'Premier poste')
  assert.deepEqual(await second.evaluate(async()=>{
    const {takeSpeaker,freeSpeaker}=await import('./speaker.mjs')
    const entry={}
    Object.defineProperty(navigator,'locks',{value:null,configurable:true})
    const auto=await takeSpeaker(entry,true),manual=await takeSpeaker(entry)
    freeSpeaker(entry)
    return [auto,manual]
  }),[false,true])
  await second.close()
  assert.deepEqual(errors,[])
  await context.close()
  console.log('Quatre zones, deux postes, quatre brouillons, glissement, dictée, lecture visible, téléphone et absence d’envoi vérifiés.')
}catch(error){
  console.error(step,errors)
  throw error
}finally{
  await browser?.close()
  front.closeAllConnections()
  front.close()
  for(const stop of cleanup.reverse())await stop()
}
