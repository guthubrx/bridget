// Deux postes réels isolés et un navigateur vierge, sans identifiant personnel.
import assert from 'node:assert/strict'
import { makeTlsCert, startHttpsFront, pairBrowser } from './portal-fixture.mjs'
import { chromium } from 'playwright-core'
import { stations } from './stations.mjs'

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
  const s=post.store,p=s.project(post.dir,post.dir,'Atelier')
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
  const secondFolder=desk.store.label({name:'Autre classement'})
  // La branche retrouve le dossier de son parent, même si sa propre
  // étiquette est différente et si le dossier a été refermé entre-temps.
  desk.store.run('UPDATE agents SET parent=?,relation=? WHERE id=?',lead.agent,'side',check.agent)
  desk.store.setAgentLabels({agents:[check.agent],replace:[secondFolder.id],manual:true})
  desk.store.setAgentLabels({agents:[pilot.agent,lead.agent],add:[secondFolder.id]})
  desk.store.setQuickAccess({agents:[pilot.agent],value:true})
  desk.store.message(lead.id,'assistant','Contrôle achevé.',{meta:{status:'completed',ended:Date.now()}})
  for(let n=0;n<10;n++)desk.store.message(pilot.id,'assistant','## Étape '+n+'\n\n**Validé** avec [le plan](/plan.md).')
  desk.store.message(pilot.id,'assistant','## Bilan\n\n'+('Point vérifié. '.repeat(165))+
    '\n\n| Point | État |\n| --- | --- |\n| Pente | Conforme |\n\n```js\nconst limite = 2\n```\n\n**Fin du relevé**')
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
  step='ajout depuis la colonne et conservation du brouillon à l’annulation'
  await page.fill('#msg','Revenir au plan')
  const initialSize=page.viewportSize()
  await page.setViewportSize({width:390,height:844})
  await page.click('#mobileMenuBtn')
  const space=await page.locator('.gRow:has(>.ctx)>.folderCount:visible').evaluateAll(counts=>
    counts.map(count=>count.parentElement.querySelector('.ctx').getBoundingClientRect().left-count.getBoundingClientRect().right))
  assert.ok(space.length&&space.every(gap=>gap>=0),'le bouton du groupe recouvre le compteur')
  await page.click('#links [data-id=projects]')
  await page.click('#popup [data-act=addProject]')
  await page.click('.sources button:first-child')
  await page.waitForSelector('form .projectParent:enabled')
  await page.selectOption('#modal [name=station]',relay.id)
  await page.waitForSelector('form .projectParent:enabled')
  await page.fill('#modal [name=name]','Projet à annuler')
  await page.keyboard.press('Escape')
  await page.waitForSelector('#modal',{state:'detached'})
  assert.equal(await input(),'Revenir au plan')
  await page.setViewportSize(initialSize)
  await page.fill('#msg','')
  await page.click('.find [data-id=posts]')
  await page.click('#popup [data-filter=pin]')
  await page.click('#popup [data-filter=working]')
  await page.keyboard.press('Escape')
  assert.equal(await page.locator('#navChips button').count(),2)
  await page.click('#navChips [data-id=pin]')
  await page.click('#navChips [data-id=working]')
  step='épinglés présents aussi dans leur classement, groupes et projets mémorisés'
  const localRow=row=>page.locator('.as-nav-stack [data-actor="'+row.agent+'"]')
  const toggle=page.locator('[data-act=foldLabel][data-id="'+secondFolder.id+'"]')
  const quick=page.locator('[data-act=foldQuick]')
  const mode=id=>page.locator('[data-act=navView][data-id="'+id+'"]')
  const one=async(pins=0)=>{
    assert.equal(await localRow(pilot).count(),1+pins)
    assert.equal(await localRow(lead).count(),1)
    assert.equal(await localRow(lead).locator('.threadState.ok').getAttribute('aria-label'),'Terminé')
  }
  await one(1)
  await toggle.click()
  await quick.click()
  assert.equal(await localRow(pilot).count(),1)
  await mode('projects').click()
  assert.equal(await localRow(pilot).count(),1)
  await page.reload()
  await page.waitForSelector('article[data-message]')
  assert.equal(await mode('projects').getAttribute('aria-pressed'),'true')
  assert.equal(await quick.getAttribute('aria-expanded'),'false')
  await quick.click()
  await one(1)
  await mode('labels').click()
  assert.equal(await toggle.getAttribute('aria-expanded'),'false')
  assert.equal(desk.store.must('labels',secondFolder.id).collapsed,false)
  await toggle.click()
  await one(1)
  assert.equal(await quick.textContent(),'Épinglés')
  await localRow(pilot).first().locator('.person').click({button:'right'})
  assert.equal(await page.locator('#popup [data-act=toggleQuickAccess]').count(),0)
  await page.locator('#popup [data-act=pinAgent]').click()
  await page.waitForSelector('[data-act=foldQuick]',{state:'detached'})
  await one()
  step='retirer le raccourci d’une branche après repli du dossier parent'
  assert.equal(await localRow(check).count(),1)
  await localRow(check).locator('.person').click({button:'right'})
  await page.locator('#popup [data-act=pinAgent]').click()
  await page.waitForSelector('.quickSection [data-actor="'+check.agent+'"]')
  const parentFolder=page.locator('[data-act=foldLabel]').filter({hasText:'Atelier'})
  await parentFolder.click()
  assert.equal(await localRow(lead).count(),0)
  await localRow(check).locator('.person').click({button:'right'})
  await page.locator('#popup [data-act=pinAgent]').click()
  await page.waitForSelector('[data-act=foldQuick]',{state:'detached'})
  assert.equal(await parentFolder.getAttribute('aria-expanded'),'true')
  assert.equal(await localRow(check).count(),1)
  await one()
  await page.fill('#find','Autre classement')
  await page.waitForSelector('[data-act=foldLabel]',{state:'detached'})
  assert.equal(await page.locator('.as-nav-stack :is(.menuTitle,.hit)').count(),0)
  await one()
  await page.press('#find','Escape')
  await page.waitForSelector('[data-act=foldLabel]')
  assert.equal(await page.locator('#station').count(),0)
  assert.ok(await page.locator('.as-sidebar-bottom').evaluate(el=>el.clientHeight<70))
  assert.ok(await page.locator('#usageLink [data-id=usage]').isVisible())
  step='consommation dans une zone déplaçable'
  const usageLink=page.locator('#usageLink [data-id=usage]')
  await usageLink.click()
  await page.waitForSelector('.usagePane .ovPage')
  await usageLink.click()
  assert.equal(await page.locator('.tileHead .tileTab').filter({hasText:'Consommation'}).count(),1)
  for(let n=0;n<2;n++){
    await page.locator('.tileHead [data-act=tileFocus]').first().click()
    await page.waitForSelector('#msg')
    await usageLink.click()
    await page.waitForSelector('.usagePane .ovPage')
  }
  await page.locator('.tileHead [aria-label="Fermer Consommation"]').click()
  await page.waitForSelector('#msg')
  await page.locator('.find [data-id=posts]').click()
  assert.ok(await page.locator('#popup [data-act=stations]').isVisible())
  await page.keyboard.press('Escape')
  step='le dernier clic dans la colonne passe devant une lecture lente'
  const switchWhileBusy=async kind=>page.evaluate(async({kind,first,last})=>{
    const {state,go}=await import('./ui.mjs')
    const raw=window.fetch,blocked=Promise.withResolvers(),release=Promise.withResolvers()
    let count=0
    window.fetch=async (url,options)=>{
      const q=url==='./api'&&typeof options?.body==='string'?JSON.parse(options.body):null
      if(kind==='send'&&q?.name==='send'){
        count++
        blocked.resolve()
        await release.promise
        return Response.json({ok:false,error:'Refus simulé'})
      }
      const result=await raw(url,options)
      if(kind==='thread'&&q?.name==='thread'&&q.params.id===first.id){
        blocked.resolve()
        await release.promise
      }
      return result
    }
    try{
      const prior=kind==='thread'?go('agent',first.agent):go('send')
      await Promise.race([blocked.promise,new Promise((_,reject)=>setTimeout(()=>reject(Error('requête attendue')),3500))])
      const next=kind==='thread'?go('agent',last.agent):go('open',last.id)
      await Promise.race([next,new Promise((_,reject)=>setTimeout(()=>reject(Error('navigation bloquée')),3000))])
      if(state.f.id!==last.id||document.querySelector('#msg').readOnly)throw Error('saisie bloquée')
      release.resolve()
      await Promise.all([prior,next])
      return {id:state.f.id,count,error:kind==='send'?document.querySelector('.sendProblem [role=alert] span')?.textContent??null:null}
    }finally{release.resolve();window.fetch=raw}
  },{kind,first:lead,last:check})
  await page.fill('#msg',txt(pilot))
  assert.deepEqual(await switchWhileBusy('thread'),{id:check.id,count:0,error:null})
  await page.evaluate(async id=>(await import('./ui.mjs')).go('open',id),pilot.id)
  assert.equal(await input(),txt(pilot))
  step='un clic pendant un envoi est conservé sans double envoi ni perte du brouillon'
  assert.deepEqual(await switchWhileBusy('send'),{id:check.id,count:1,error:null})
  assert.equal(await input(),'')
  await page.evaluate(async id=>(await import('./ui.mjs')).go('open',id),pilot.id)
  assert.equal(await input(),txt(pilot))
  assert.equal(await page.locator('.sendProblem [role=alert] span').textContent(),'Refus simulé')
  step='quatre polices distinctes, mémorisées au rechargement'
  const size=key=>page.locator('.fontChoice[data-font='+key+'] select[data-size]')
  const font=key=>page.locator('.fontChoice[data-font='+key+'] select:not([data-size])')
  const fonts=async()=>{
    await page.click('#btnSettings')
    await page.locator('.sk-nav').getByText('Polices',{exact:true}).click()
    await size('ui').waitFor()
  }
  await fonts()
  assert.equal(await size('ui').inputValue(),'115')
  await font('ui').selectOption('system-ui')
  await size('ui').selectOption('150')
  await size('prompt').selectOption('19')
  await size('code').selectOption('16')
  await size('terminal').selectOption('18')
  await page.keyboard.press('Escape')
  const currentFonts=()=>page.evaluate(async()=>[
    getComputedStyle(document.documentElement).fontSize,
    getComputedStyle(document.querySelector('#msg')).fontSize,
    getComputedStyle(document.querySelector('.gk-codeblock pre code')).fontSize,
    (await import('./typography.mjs')).terminalFonts().fontSize
  ])
  await page.waitForSelector('.gk-codeblock pre code')
  assert.deepEqual(await currentFonts(),['24px','19px','16px',18])
  await page.reload()
  await page.waitForSelector('.gk-codeblock pre code')
  assert.deepEqual(await currentFonts(),['24px','19px','16px',18])
  assert.equal(await input(),txt(pilot))
  await fonts()
  assert.equal(await font('ui').inputValue(),'system-ui')
  for(const name of ['ui','prompt','code','terminal'])await page.click('.fontChoice[data-font='+name+'] [data-reset]')
  await page.keyboard.press('Escape')
  assert.deepEqual(await currentFonts(),['18.4px','17px','14px',14])
  step='résultat d’un entretien limité'
  const previousSize=page.viewportSize()
  await page.setViewportSize({width:1440,height:1100})
  desk.store.transaction(()=>{
    for(let i=1;i<=251;i++)desk.store.history.saveStep(pilot.id,'entretien',{
      ref:String(i),position:i,time:Date.now(),kind:'command',status:'completed',label:'Lecture',detail:{output:'Lu'}
    })
  })
  await page.evaluate(async()=>(await import('./ui.mjs')).go('settings','execution'))
  await page.locator('[data-run-retention]').click()
  await page.locator('#toast').filter({hasText:'prochain passage'}).waitFor()
  const result=await page.innerText('#toast')
  assert.equal(desk.store.pref('retention:last').morePending,true)
  assert.ok(await page.locator('.sk-body:has(.retentionBlock)').evaluate(n=>n.scrollTop===0&&n.scrollWidth===n.clientWidth))
  assert.ok(await page.locator('[data-settings-tab=apparence] span').evaluateAll(nodes=>nodes.length>0&&nodes.every(n=>n.scrollWidth<=n.clientWidth)))
  if(process.env.DESKTOP_EVIDENCE){
    const {evidence}=await import('./evidence.mjs')
    await page.mouse.move(2,2)
    await evidence(page,process.env.DESKTOP_EVIDENCE,'screen-entretien')
  }
  assert.match(result,/prochain passage/)
  await page.locator('[data-run-retention]').click()
  await page.waitForFunction(()=>document.querySelector('#toast').innerText==='Aucun élément retiré.')
  assert.equal(desk.store.pref('retention:last').morePending,false)
  assert.equal(await page.innerText('[data-run-retention]'),'Nettoyer maintenant')
  await page.keyboard.press('Escape')
  await page.waitForSelector('[data-run-retention]',{state:'hidden'})
  await page.setViewportSize(previousSize)
  assert.equal(await input(),txt(pilot))
  step='glisser depuis le groupe'
  const actor=(item)=>page.locator('[data-actor="'+item.agent+'"]').first()
  await page.waitForSelector('.actorRow')
  const root=page.locator('.mosaic')
  const bounds=await root.boundingBox()
  await actor(lead).dragTo(root,{targetPosition:{x:bounds.width-22,y:bounds.height/2}})
  await active(lead)
  await localRow(lead).locator('.threadState.ok').waitFor({state:'detached'})
  assert.equal(desk.store.thread(lead.id).unseenReply,undefined)
  assert.equal(await input(),'')
  await page.fill('#msg',txt(lead))
  step='lecture de toute la page, y compris après un clic dans une réponse mise en forme'
  const passive=page.locator('.tileRead .tileHistory')
  await passive.locator('table').waitFor()
  assert.equal(await passive.locator('.tileLine').count(),13)
  assert.equal(await passive.locator('button,[data-act]').count(),0)
  assert.match(await passive.locator('strong').last().innerText(),/Fin du relevé/)
  assert.equal(await passive.locator('h2').count(),11)
  assert.match(await passive.locator('pre').innerText(),/const limite/)
  const anchor=page.locator('h2').filter({hasText:'Étape 5'})
  await anchor.evaluate(el=>el.scrollIntoView({block:'start'}))
  const atTop=()=>anchor.evaluate(el=>el.getBoundingClientRect().top-el.closest('.feed,.tileHistory').getBoundingClientRect().top)
  step='la dernière ligne reste visible sans entraîner le volet en cours de lecture'
  const leftPane=await passive.elementHandle()
  await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(0)))))
  const original=page.viewportSize()
  await page.setViewportSize({width:original.width+80,height:original.height-100})
  await page.waitForFunction(()=>{const feed=document.querySelector('.feed');return feed.scrollHeight-feed.clientHeight-feed.scrollTop<=2})
  assert.ok(await leftPane.evaluate(el=>el.isConnected&&el.scrollHeight-el.scrollTop-el.clientHeight>50))
  await page.setViewportSize(original)
  await anchor.evaluate(el=>el.scrollIntoView({block:'start'}))
  const y=await atTop()
  const paragraph=await anchor.elementHandle()
  await anchor.click()
  await active(pilot)
  assert.ok(await paragraph.evaluate(el=>!!el.closest('.feed')&&el.isConnected))
  assert.ok(Math.abs((await atTop())-y)<3)
  assert.equal(await input(),txt(pilot))
  await passive.locator('.tileLine').last().click()
  await active(lead)
  assert.ok(await paragraph.evaluate(el=>!!el.closest('.tileHistory')&&el.isConnected))
  assert.ok(Math.abs((await atTop())-y)<3)
  assert.equal(await input(),txt(lead))
  assert.equal(await page.locator('#msg').count(),1)
  step='le passage entre deux saisies déjà visibles ne dépend pas du réseau'
  assert.equal(await page.locator('.tile textarea:visible').count(),2)
  const beside=page.locator('.paneDraft textarea')
  assert.equal(await beside.inputValue(),txt(pilot))
  await page.evaluate(()=>{
    const get=window.fetch
    let resume
    const hold=new Promise(resolve=>{resume=resolve})
    window.fetch=async (url,options)=>{
      const q=typeof options?.body==='string'&&url==='./api'?JSON.parse(options.body):null
      if(['thread','tree','view'].includes(q?.name))await hold
      return get(url,options)
    }
    window.unblockPane=()=>{window.fetch=get;resume()}
  })
  try{
    await beside.click()
    await page.waitForFunction(text=>document.activeElement?.id==='msg'&&document.activeElement.value===text,txt(pilot))
  }finally{await page.evaluate(()=>window.unblockPane())}
  assert.equal(await beside.inputValue(),txt(lead))
  await beside.click()
  await active(lead)
  assert.equal(await input(),txt(lead))
  step='le clic sur le nom d’une tuile visible agit dès le premier clic et conserve le renommage'
  const nameOf=row=>page.locator('.person[data-act=agent][data-id="'+row.agent+'"] .nm').first()
  // Un vrai clic a un compteur positif, contrairement à HTMLElement.click().
  assert.ok(await nameOf(pilot).evaluate(async el=>{
    const api=await import('./client.mjs')
    const before=api.viewEpoch
    el.dispatchEvent(new MouseEvent('click',{bubbles:true,cancelable:true,detail:1}))
    return api.viewEpoch!==before
  }))
  await active(pilot)
  assert.equal(await input(),txt(pilot))
  await nameOf(lead).dblclick()
  await page.locator('.inlineName').waitFor()
  await active(lead)
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))))
  assert.equal(await page.evaluate(()=>document.activeElement?.className),'inlineName')
  await page.keyboard.press('Escape')
  await page.locator('.inlineName').waitFor({state:'detached'})
  assert.equal(await input(),txt(lead))
  await passive.evaluate(el=>{el.scrollTop=el.scrollHeight})
  step='déplacer la séparation et prendre le focus'
  const grip=page.locator('.tileGrip').first()
  await grip.press('ArrowLeft')
  assert.equal(await grip.getAttribute('aria-valuenow'),'45')
  await page.keyboard.press('Meta+1')
  await active(pilot)
  assert.equal(await input(),txt(pilot))
  step='deux envois simultanés, refus en ordre inverse et reprise de lecture'
  await page.evaluate(()=>{
    const raw=window.fetch
    window.restoreFetch=()=>{window.fetch=raw}
    window.envois=[]
    window.fetch=async (url,options)=>{
      const q=url==='./api'&&typeof options?.body==='string'?JSON.parse(options.body):null
      if(q?.name==='send'){
        const wait=Promise.withResolvers()
        window.envois.push({wait,q})
        return wait.promise
      }
      return raw(url,options)
    }
  })
  for(const [index,row] of [pilot,lead].entries()){
    await active(row)
    assert.equal(await input(),txt(row))
    await page.click('#send',{timeout:2000})
    await page.waitForFunction(n=>window.envois.length===n,index+1,{timeout:3500})
    await page.keyboard.press(index?'Meta+1':'Meta+2')
  }
  await active(pilot)
  assert.deepEqual(await page.evaluate(()=>window.envois.map(e=>e.q.params.thread)),[pilot.id,lead.id])
  await page.evaluate(()=>window.envois[1].wait.resolve(Response.json({ok:false,error:'Second refus'})))
  await page.waitForFunction(async()=>!(await import('./ui.mjs')).pendingSends.has(window.envois[1].q.params.thread),null,{timeout:3000})
  assert.equal(await input(),'')
  await page.evaluate(()=>window.envois[0].wait.resolve(Response.json({ok:false,error:'Premier refus'})))
  await page.waitForFunction(()=>!document.querySelector('#msg').readOnly,null,{timeout:3000})
  assert.equal(await input(),txt(pilot))
  assert.equal(await page.locator('.sendProblem [role=alert] span').textContent(),'Premier refus')
  await page.keyboard.press('Meta+2')
  await active(lead)
  assert.equal(await input(),txt(lead))
  assert.equal(await page.locator('.sendProblem [role=alert] span').textContent(),'Second refus')
  assert.equal(await page.evaluate(async()=>{
    window.restoreFetch()
    const {api}=await import('./ui.mjs')
    const raw=window.fetch
    let reads=0
    window.fetch=async(url,options)=>{
      if(url==='./api'&&JSON.parse(options.body).name==='changes'&&++reads===1)
        return Response.json({ok:false,error:'Poste injoignable. La liaison avec le poste du fil a été interrompue.'})
      return raw(url,options)
    }
    try{await api.changes();return reads}finally{window.fetch=raw}
  }),2)
  await page.keyboard.press('Meta+1')
  await active(pilot)
  await choose(check,'bottom')
  await page.fill('#msg',txt(check))
  await page.waitForSelector('.tileRead .tileLine')
  const neighbour=await page.locator('.tileRead').filter({hasText:lead.name}).locator('.tileHistory').elementHandle()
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
  assert.ok(await neighbour.evaluate(node=>node.isConnected),'Le troisième fil doit rester en place pendant la bascule')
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
  // Un changement de titre modifie la signature de l’auteur distant, mais pas la question.
  const oldLine=await page.locator('.tileRead').filter({hasText:'Réponse de Pilote'}).locator('.tileLine.fromMe').first().elementHandle()
  const readingArea=await oldLine.evaluateHandle(el=>el.closest('.tileHistory'))
  desk.store.message(pilot.id,'assistant','Nouvelle ligne.\n\n```js\nconst x = 1\n```')
  const note=pilot.id+':nouveau'
  desk.store.notify(note,pilot.id,'Nouveau message')
  await desk.call('editThread',{id:pilot.id,patch:{title:'Nouveau titre reçu',manual:true}})
  await page.waitForFunction(()=>[...document.querySelectorAll('.tileTab [data-caption]')].some(el=>el.title==='Nouveau titre reçu'))
  assert.equal(await page.locator('.tileRead header').count(),0,'pas de titre dupliqué sous les onglets de tuile')
  await page.locator('.tileRead .tileLine').filter({hasText:'Nouvelle ligne.'}).waitFor()
  assert.ok(await readingArea.evaluate(el=>el.isConnected),'zone de lecture remplacée')
  assert.match(await readingArea.evaluate(el=>el.querySelector('.tileLine:not(.fromMe) small').textContent),/Nouveau titre reçu/)
  assert.ok(await oldLine.evaluate(el=>el.isConnected),'message inchangé remplacé')
  assert.equal(await readingArea.evaluate(el=>el.querySelectorAll('button,[data-act]').length),0)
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
  step='une actualisation commencée durant le changement de fil ne remplace ni le texte ni la cible'
  const afterReload=await page.evaluate(async next=>{
    const {go,state}=await import('./ui.mjs')
    const raw=window.fetch,previous=state.f.id
    const target=Promise.withResolvers(),old=Promise.withResolvers()
    const continueOpen=Promise.withResolvers(),continueRead=Promise.withResolvers()
    let armed=false
    window.fetch=async (url,options)=>{
      const q=typeof options?.body==='string'&&url==='./api'?JSON.parse(options.body):null
      const response=await raw(url,options)
      if(q?.name==='thread'){
        if(q.params.id===next&&!armed){target.resolve();await continueOpen.promise}
        if(q.params.id===previous&&armed){armed=false;old.resolve();await continueRead.promise}
      }
      return response
    }
    const reached=d=>Promise.race([d.promise,new Promise((_,reject)=>setTimeout(()=>reject(Error('lecture attendue')),3500))])
    try{
      const open=go('open',next)
      await reached(target)
      armed=true
      const read=go('reload',{background:true})
      await reached(old)
      continueOpen.resolve();await open
      continueRead.resolve();await read
      return {id:state.f.id,agent:state.f.agent}
    }finally{window.fetch=raw;continueOpen.resolve();continueRead.resolve()}
  },lead.id)
  assert.deepEqual(afterReload,{id:lead.id,agent:lead.agent})
  await active(lead)
  assert.equal(await input(),txt(lead))
  await page.evaluate(async id=>(await import('./ui.mjs')).go('open',id),pilot.id)
  await active(pilot)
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
  step='les opérations et le texte du volet voisin arrivent pendant la rédaction'
  await page.setViewportSize(original)
  await page.waitForFunction(()=>document.querySelectorAll('.paneDraft textarea').length===3)
  const key=crypto.randomUUID(),actions=desk.station.service.actions
  desk.store.begin({key,thread:check.id,kind:'local',payload:{target:check.agent},
    version:desk.store.thread(check.id).version,text:'Comparer les mesures'})
  desk.store.claim(key)
  desk.store.history.saveStep(check.id,key,{ref:'outil-2',position:2,time:Date.now(),kind:'command_execution',
    status:'completed',label:'Vérifier le dossier',detail:{text:'Contrôle terminé.'}})
  actions.update(key,'working',{events:[{type:'note',seq:1,time:Date.now(),text:'Je compare les mesures.'},
    {type:'tool',seq:2,time:Date.now(),text:'Vérifier le dossier',kind:'tool'},
    {type:'note',seq:3,time:Date.now(),text:'Mesures relevées.'},
    {type:'tool',seq:4,time:Date.now(),text:'Contrôler les accès',kind:'command'}],details:{machine:'monordinateur',steps:4}})
  await page.locator('.tileHistory .storySay').filter({hasText:'Je compare les mesures.'}).waitFor()
  await page.locator('.tileHistory .storyOps > summary').filter({hasText:'1 outil'}).waitFor()
  // L'aperçu garde le compteur des groupes fermés sans recréer leurs lignes.
  assert.equal(await page.locator('.tileHistory .storyOps .publicStep').count(),0)
  await page.locator('.tileHistory .liveStatus').waitFor()
  await page.locator('.tileHistory details[data-live-ops][open] .publicStep').filter({hasText:'Contrôler les accès'}).waitFor()
  actions.update(key,'working',{events:[{type:'note',seq:1,time:Date.now(),text:'Je compare les mesures.'},
    {type:'tool',seq:2,time:Date.now(),text:'Vérifier le dossier',kind:'tool'},
    {type:'note',seq:3,time:Date.now(),text:'Mesures relevées.'},
    {type:'tool',seq:4,time:Date.now(),text:'Contrôler les accès',kind:'command'},
    {type:'tool',seq:5,time:Date.now(),text:'Lire les relevés',kind:'read'}],details:{machine:'monordinateur',steps:5}})
  await page.locator('.tileHistory details[data-live-ops][open] .publicStep').filter({hasText:'Lire les relevés'}).waitFor()
  await page.locator('.tileHistory .liveStatus').filter({hasText:'2 opérations'}).waitFor()
  actions.emit({type:'chunk',key,thread:check.id,text:'Deux accès côté cour.'})
  const partial=page.locator('.tileHistory .partial').filter({hasText:'Deux accès côté cour.'})
  await partial.waitFor()
  await active(lead)
  assert.equal(await input(),txt(lead))
  step='cliquer sur une ligne d’outil, à sa droite ou dans l’en-tête d’une tuile inactive donne le focus'
  await page.locator('.tileRead .storyOps > summary').filter({hasText:'1 outil'}).click()
  await active(check)
  assert.equal(await page.evaluate(()=>document.activeElement?.id),'msg')
  const firstGroup=page.locator('.feed details[data-record][data-from="2"]')
  await firstGroup.locator(':scope > summary').click()
  await firstGroup.locator('.activityBody').filter({hasText:'Vérifier le dossier'}).waitFor()
  await firstGroup.locator(':scope > summary').click()
  // Une sélection restée dans une autre tuile ne bloque pas la bascule.
  await page.evaluate(()=>{
    const node=document.querySelector('.tile.focused .feed')
    if(node?.firstChild){const r=document.createRange();r.selectNodeContents(node.firstChild);const sel=window.getSelection();sel.removeAllRanges();sel.addRange(r)}
  })
  const headNav=await page.locator('.tile:not(.focused) .tileHead nav').filter({hasText:lead.name}).boundingBox()
  await page.mouse.click(headNav.x+headNav.width-4,headNav.y+headNav.height/2)
  await active(lead)
  assert.equal(await page.evaluate(()=>document.activeElement?.id),'msg')
  const toolBand=await page.locator('.tileRead .storyOps').filter({hasText:'1 outil'}).boundingBox()
  await page.mouse.click(toolBand.x+toolBand.width-4,toolBand.y+toolBand.height/2)
  await active(check)
  assert.equal(await page.evaluate(()=>document.activeElement?.id),'msg')
  const leadHead=await page.locator('.tile:not(.focused) .tileHead nav').filter({hasText:lead.name}).boundingBox()
  await page.mouse.click(leadHead.x+leadHead.width-4,leadHead.y+leadHead.height/2)
  await active(lead)
  actions.update(key,'finished',{body:'Deux accès confirmés.'})
  await partial.waitFor({state:'detached'})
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
