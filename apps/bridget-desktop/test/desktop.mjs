// Essai de la fenêtre Electron, sans session, compte ou mission de production.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { join } from 'node:path'
import { readFileSync,writeFileSync,mkdirSync,rmSync } from 'node:fs'
import { isolated } from './daemon.mjs'
import { windowTest,dir,profile } from './window.mjs'
import { fixtures,populate,draft,answer,brief,local } from './fixtures.mjs'

const daemon=isolated(dir)
const {root,other,compare}=fixtures(dir)
const output=process.env.DESKTOP_EVIDENCE
const runModel=process.env.DESKTOP_TEST_LOCAL
if(output)mkdirSync(output,{recursive:true})
let app,page,errors
const click=(action,id,selector='')=>page.locator(selector+'[data-act="'+action+'"]'+(id===undefined?'':'[data-id="'+id+'"]')).first().click()
const modalSelect=(name,value)=>page.selectOption('#modal [name="'+name+'"]',value)
const settings=async label=>{
  if(!await page.locator('.sk-overlay').count())await page.click('#btnSettings')
  await page.locator('.sk-nav').getByText(label,{exact:true}).click()
}
async function escape(){
  await page.keyboard.press('Escape')
}
async function step(name){
  console.log('Contrôle · '+name)
  assert.deepEqual(errors,[])
  assert.equal(await page.locator('#toast.bad:visible').count(),0,await page.locator('#toast').innerText())
}
async function launch(){
  const session=await windowTest()
  ;({app,page,errors}=session)
  await page.waitForFunction(()=>document.querySelector('.emptyHome,#msg,.closed'))
  await app.evaluate(({dialog,BrowserWindow})=>{
    dialog.showMessageBox=async()=>({response:0})
    BrowserWindow.getAllWindows()[0].webContents.setAudioMuted(true)
  })
  // Seul le processus du test utilise ce double. Aucune option dans l’application.
  if(!runModel)await app.evaluate((_,model)=>{
    const original=globalThis.fetch
    globalThis.fetch=async (url,args)=>{
      if(!String(url).startsWith('http://127.0.0.1:11434/api/'))return original(url,args)
      if(globalThis.modelDisconnected)return Response.json({error:'mkdir models: ensure path elements are traversable'},{status:500})
      if(url.endsWith('/tags'))return Response.json({models:[{name:model,size:512}]})
      if(url.endsWith('/show'))return Response.json({capabilities:[]})
      if(url.endsWith('/chat')&&JSON.parse(args.body).stream){
        globalThis.calls=(globalThis.calls||0)+1
        return new Response('{"message":{"content":"La capitale est "}}\n{"message":{"content":"Athènes."},"done":true}')
      }
      return Response.json({error:'Appel imprévu'},{status:400})
    }
  },local)
  const safety=await page.evaluate(()=>[typeof require,typeof process,typeof window.desktop,location.protocol])
  assert.deepEqual(safety,['undefined','undefined','object','file:'])
}
async function close(){
  if(!app)return
  await app.close()
  app=null
  assert.deepEqual(errors,[])
}
async function choose(path){
  await app.evaluate(({dialog},file)=>{dialog.showOpenDialog=async()=>({filePaths:[file]})},path)
}
async function shot(name){
  if(!output)return
  await page.mouse.move(72,10)
  await page.evaluate(async()=>{
    await document.fonts.ready
    await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))
    document.querySelector('#hint').hidden=true
    document.querySelector('#toast').hidden=true
  })
  await page.screenshot({path:join(output,name+'.png'),scale:'css',animations:'disabled'})
  // Les explications suivent les commandes réellement visibles de la capture.
  const map=await page.evaluate(()=>{
    const zones=[]
    for(const node of document.querySelectorAll('[data-tip]')){
      if(!node.dataset.tip||node.closest('[inert]')||!node.checkVisibility({opacityProperty:true,visibilityProperty:true}))continue
      const {x,y,width,height}=node.getBoundingClientRect()
      const top=document.elementFromPoint(x+width/2,y+height/2)
      if(!top||!node.contains(top)||width<4||height<4)continue
      zones.push([...[x/innerWidth,y/innerHeight,width/innerWidth,height/innerHeight].map(v=>Math.round(v*10000)/100),node.dataset.tip])
    }
    return zones.sort((a,b)=>a[2]*a[3]-b[2]*b[3])
  })
  writeFileSync(join(output,name+'.json'),JSON.stringify(map))
  const doc=await page.evaluate(()=>{
    const clone=document.documentElement.cloneNode(true)
    clone.querySelectorAll('script,meta[http-equiv]').forEach(n=>n.remove())
    clone.querySelectorAll('link[href]').forEach(link=>link.href=new URL(link.getAttribute('href'),location.href).href)
    clone.querySelectorAll('img[src]').forEach(img=>img.src=new URL(img.getAttribute('src'),location.href).href)
    for(const selector of ['input','textarea','select']){
      const original=document.querySelectorAll(selector)
      clone.querySelectorAll(selector).forEach((el,i)=>{
        const src=original[i]
        if(el.tagName==='TEXTAREA')el.textContent=src.value
        else if(el.tagName==='SELECT'){
          Array.from(el.options).forEach((opt,n)=>opt.toggleAttribute('selected',n===src.selectedIndex))
        }else{el.setAttribute('value',src.value);el.toggleAttribute('checked',src.checked)}
      })
    }
    const live=Array.from(document.documentElement.querySelectorAll('*')).filter(n=>!n.matches('script,meta[http-equiv]'))
    clone.querySelectorAll('*').forEach((el,i)=>{
      const source=live[i]
      if(source?.scrollTop)el.dataset.auditScroll=String(source.scrollTop)
      if(source?.scrollLeft)el.dataset.auditLeft=String(source.scrollLeft)
    })
    const script=document.createElement('script')
    script.textContent=`addEventListener('load',async()=>{
      await document.fonts.ready
      document.querySelectorAll('dialog[open]').forEach(el=>{el.removeAttribute('open');el.showModal()})
      document.querySelectorAll('[data-audit-scroll]').forEach(el=>el.scrollTop=Number(el.dataset.auditScroll))
      document.querySelectorAll('[data-audit-left]').forEach(el=>el.scrollLeft=Number(el.dataset.auditLeft))
    })`
    clone.querySelector('body').append(script)
    return '<!doctype html>\n'+clone.outerHTML
  })
  writeFileSync(join(output,name+'.html'),doc)
}
async function dragGrip(id,distance){
  const handle=page.locator('#'+id)
  const horizontal=id==='termResize'
  const box=await handle.boundingBox()
  assert.ok(box?.width&&box.height,id)
  const x=box.x+box.width/2,y=box.y+box.height/2
  await page.mouse.move(x,y)
  await page.mouse.down()
  await page.mouse.move(x+(horizontal?0:distance),y+(horizontal?distance:0),{steps:6})
  await page.mouse.up()
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))))
}
async function checkGrips(){
  for(const [id,panel,attribute,sign] of [
    ['sidebarResizer','#appSidebar','width',1],['rightResize','#right','width',-1],['termResize','#terminal','height',-1]
  ]){
    const value=async()=>Math.round((await page.locator(panel).boundingBox())[attribute])
    const initial=await value()
    await dragGrip(id,40)
    assert.equal(await value(),initial+sign*40,id+' vers la droite ou le bas')
    await dragGrip(id,-40)
    assert.equal(await value(),initial,id+' vers la gauche ou le haut')
    const handle=page.locator('#'+id)
    const keys=id==='termResize'?['ArrowDown','ArrowUp']:['ArrowRight','ArrowLeft']
    await handle.press(keys[0])
    assert.equal(await value(),initial+sign*20,id+' au clavier')
    await handle.press(keys[1])
    assert.equal(await value(),initial,id+' retour au clavier')
    await handle.dblclick()
  }
  await step('trois séparateurs, souris et clavier dans les deux sens')
}
async function height(w,h,terminal=false){
  await app.evaluate(({BrowserWindow},[width,height])=>{BrowserWindow.getAllWindows()[0].setContentSize(width,height)},[w,h])
  await page.waitForFunction(([w,h])=>innerWidth===w&&innerHeight===h,[w,h])
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))))
  const dims=await page.evaluate(terminal=>{
    const nodes=['#appSidebar','#right',terminal?'#terminal':'.foot','#appShell']
    return nodes.map(sel=>{
      const r=document.querySelector(sel).getBoundingClientRect()
      return [sel,Math.round(r.bottom),Math.round(r.width),Math.round(r.top)]
    })
  },terminal)
  for(const [name,bottom,width,top] of dims){
    assert.equal(bottom,h,name+' atteint le bas de la fenêtre')
    assert.ok(width>0&&top>=0&&top<h,'dimensions de '+name)
  }
  assert.equal(await page.evaluate(()=>document.documentElement.scrollHeight),h)
  if(terminal){
    await page.waitForFunction(()=>{
      const view=document.querySelector('#terminal .console')
      const screen=view?.querySelector('.xterm-screen')?.getBoundingClientRect()
      if(!screen?.width||!screen.height)return false
      const r=view.getBoundingClientRect()
      return screen.left>=r.left&&screen.top>=r.top&&screen.right<=r.right+0.5&&screen.bottom<=r.bottom+0.5&&
        Array.from(view.querySelectorAll('.xterm-rows>div')).every(line=>line.scrollWidth<=line.clientWidth+1)
    },null,{timeout:3500})
  }
  console.log('Hauteur conforme',w,h)
}
async function addGroup(name,parent){
  if(parent)await page.locator('.team>.gRow').filter({hasText:parent}).first().click({button:'right'})
  else await page.locator('.project>.gRow .plus').first().click()
  await click('newGroup')
  await page.fill('#modal [name=name]',name)
  await page.click('#modal [type=submit]')
  await page.waitForSelector('#modal',{state:'detached'})
  assert.ok(await page.locator('.gRow .nm').filter({hasText:name}).count())
}
async function localScenario(){
  await launch()
  await shot('01-accueil')
  await choose(root)
  await click('project',undefined,'.emptyHome ')
  await page.locator('#heading').getByText('Twinz').waitFor()
  await addGroup('Direction 3D')
  await addGroup('Voirie','Direction 3D')
  await addGroup('Vérifications','Voirie')
  await click('newAgent',undefined,'.emptyHome ')
  await page.fill('#modal [name=name]','Carnet local')
  await page.fill('#modal [name=mandate]','Répondre brièvement en français.')
  await page.waitForSelector('#agentChoice select,#agentChoice .problem')
  await modalSelect('groupId',{label:'Direction 3D / Voirie / Vérifications'})
  if(await page.locator('#agentChoice select').count()){
    const available=await page.locator('#agentChoice option').allTextContents()
    await modalSelect('localModel',runModel|| (available.includes(local)?local:available[1]))
  }
  await page.click('#modal [type=submit]')
  await page.waitForSelector('#msg')
  assert.equal(await page.evaluate(()=>document.activeElement.id),'msg')
  await page.fill('#msg',draft)
  await choose(join(root,'Relevé de voirie.txt'))
  await click('attach')
  await page.waitForSelector('.chip')
  await page.locator('.aRow .person').first().click({button:'right'})
  await click('new')
  await page.waitForFunction(()=>document.querySelector('#msg')?.value==='')
  assert.equal(await page.locator('.aRow .person').count(),1)
  await click('previous')
  await page.waitForFunction(v=>document.querySelector('#msg')?.value===v,draft)
  assert.equal(await page.locator('.chip').count(),1)
  await page.mouse.move(72,10)
  await page.waitForSelector('.aRow .hasdraft')
  assert.equal(await page.isVisible('.aRow .ctx svg'),false)
  await page.locator('.aRow .person').first().hover()
  assert.equal(await page.isVisible('.aRow .ctx svg'),true)
  assert.equal(await page.isVisible('.aRow .hasdraft'),false)
  await page.mouse.move(72,10)
  await click('attachment')
  await page.waitForSelector('.fileText')
  await height(1440,900)
  await step('trois groupes, deux fils, une pièce et restauration de la saisie')
  await click('detach')
  await page.locator('.aRow .person').first().click({button:'right'})
  await click('profile')
  await page.waitForSelector('.profile [name=mandate]')
  await page.fill('.profile [name=mandate]','Répondre en français.')
  await page.check('.profile [name=favorite]')
  await page.click('.profile [type=submit]')
  await page.waitForFunction(()=>document.querySelectorAll('.person').length>=2)
  await click('closePanel')
  await page.locator('#heading .topic').click()
  await click('archive')
  await page.waitForSelector('.closed')
  await click('history')
  await page.selectOption('#modal select','archives')
  await page.waitForSelector('.results .hit')
  await click('open',undefined,'#modal ')
  await click('archive',undefined,'.closed ')
  await page.waitForFunction(v=>document.querySelector('#msg')?.value===v,draft)
  await step('clic droit, fiche modifiable, favori et archive rouverte')
  if(!runModel){
    await app.evaluate(()=>{globalThis.modelDisconnected=true})
    await page.press('#msg','Enter')
    await page.waitForSelector('#toast.bad:visible')
    assert.match(await page.locator('#toast').innerText(),/dossier de modèles/)
    assert.equal(await page.inputValue('#msg'),draft)
    assert.equal(await page.locator('.mine').count(),0)
    await app.evaluate(()=>{globalThis.modelDisconnected=false})
    await page.evaluate(()=>{document.querySelector('#toast').hidden=true})
    await step('disque indisponible avant envoi, aucun message émis et brouillon conservé')
  }
  {
    await page.fill('#msg','Quelle est la capitale de la Grèce ? Réponds en une phrase.')
    await page.press('#msg','Enter')
    await page.waitForSelector('.responseText,.jobLine.issue,#toast.bad:visible',{timeout:runModel?360000:10000}).catch(async e=>{
      console.error('État',await page.evaluate(async()=> {
        const {jobs,view}=await window.desktop.tree()
        const f=await window.desktop.thread({id:view.thread})
        return {jobs:jobs.map(j=>j.phase),phases:f.jobs.map(j=>j.phase),messages:f.messages.map(m=>m.role),visible:document.visibilityState}
      }))
      throw e
    })
    await step('fin de la réponse locale')
    assert.equal(await page.locator('.jobLine.issue').count(),0,await page.locator('.reason').first().textContent({timeout:200}).catch(()=>'non disponible'))
    const response=await page.locator('.responseText').textContent()
    assert.match(response,/Athènes/i)
    assert.equal(await page.locator('.mine').count(),1)
    if(runModel)await shot('02-local')
    else assert.equal(await app.evaluate(()=>globalThis.calls),1)
    await click('receipt')
    await page.waitForSelector('.receiptState .finished')
    await click('closePanel')
    await step((runModel?'inférence réalisée sur le Mac':'moteur de test')+', réponse et reçu de fin')
  }
  await page.fill('#msg',draft)
  await choose(other)
  await click('project')
  await page.locator('#heading').getByText('Atelier').waitFor()
  await page.locator('.person').first().click()
  await page.waitForFunction(v=>document.querySelector('#msg')?.value===v,draft)
  await page.locator('#sidebarResizer').press('ArrowRight')
  const savedWidth=(await page.locator('#appSidebar').boundingBox()).width
  assert.equal(savedWidth,300)
  await page.fill('#msg',draft+' Dernière frappe.')
  await close()
  await launch()
  assert.equal(await page.inputValue('#msg'),draft+' Dernière frappe.')
  assert.equal((await page.locator('#appSidebar').boundingBox()).width,savedWidth)
  await page.locator('#sidebarResizer').dblclick()
  assert.equal(await page.locator('.project').count(),2)
  await step('deux projets et fermeture juste après la dernière frappe')
  await close()
}

try{
  await localScenario()
  const ids=populate(profile)
  await daemon.ready()
  await managedScenario(ids)
} catch(e){
  if(page&&!page.isClosed()){
    console.error((await page.locator('#toast').textContent()).slice(0,250))
    console.error('Éléments visibles',await page.locator('.problem:visible, .error:visible,#modal h2,.sk-modal h2').allTextContents())
    if(output)await page.screenshot({path:join(output,'error.png'),scale:'css'})
  }
  throw e
} finally{
  try{await close()}finally{await daemon.closeChildren()}
  rmSync(dir,{recursive:true,force:true})
}

async function managedScenario(ids){
  await launch()
  const thread=()=>page.evaluate(id=>window.desktop.thread({id}),ids.f)
  const calls=()=>readFileSync(join(dir,'calls'),'utf8')
  await page.waitForSelector('.responseText')
  assert.equal(await page.locator('.responseText').textContent(),brief)
  assert.equal((await thread()).messages[1].body,answer)
  assert.equal(calls(),'')
  await page.fill('#msg',draft)
  await choose(join(root,'Relevé de voirie.txt'))
  await click('attach')
  await page.waitForSelector('.chip')
  // Replier le projet ne doit pas faire perdre le fil qu'on est en train d'écrire.
  await click('foldProject')
  await page.waitForSelector('[data-act=foldProject][aria-expanded=false]')
  assert.equal(await page.inputValue('#msg'),draft)
  await settings('Projet et liaisons')
  for(const key of ['bridget','kairn','iris'])await page.selectOption('.linkRows [name='+key+']','on')
  await shot('03-liaisons')
  await page.click('.sk-modal [type=submit]')
  await page.waitForFunction(()=>document.querySelector('[data-id=kairn]'))
  await escape()
  await page.waitForSelector('.sk-overlay',{state:'detached'})
  assert.equal(await page.inputValue('#msg'),draft)
  await click('foldProject')
  await page.waitForSelector('[data-act=foldProject][aria-expanded=true]')
  await page.focus('#msg')
  await step('paramètres superposés et conservation du message après repli du projet')
  await shot('04-conversation')
  await click('version')
  assert.match(await page.locator('.responseText').textContent(),/8 cm/)
  assert.equal(await page.locator('.responseText strong').count(),2)
  const before=await page.screenshot({scale:'css',animations:'disabled'})
  await page.locator('.activity>summary').first().click()
  await page.locator('.ops>summary').first().click()
  await page.locator('details.publicStep>summary').first().click()
  assert.match(await page.locator('details.publicStep pre').first().innerText(),/8 cm/)
  await page.locator('article[data-message]').first().evaluate(n=>n.scrollIntoView({block:'start'}))
  await shot('05-operations')
  compare(before,await page.screenshot({scale:'css',animations:'disabled'}))
  await page.locator('.activity>summary').first().click()
  await click('version')
  await step('réponse courte, original intégral et journal public repliable')
  await click('panel','kairn')
  await page.locator('.chooseTask[data-id="D3D-07"]').first().click()
  assert.equal(await page.isChecked('#modal [name=share]'),false)
  await page.check('#modal [name=share]')
  await page.click('#modal [type=submit]')
  await page.waitForSelector('.adjustShare')
  assert.equal((await thread()).kairn.item,'D3D-07')
  await height(1440,900)
  assert.match(await page.innerText('#right'),/Profil en travers coté/)
  assert.ok(!calls().includes('roadmap source'))
  await shot('06-Kairn')
  await page.locator('.proofPair button').filter({hasText:'Après'}).first().click()
  await page.waitForFunction(()=>document.querySelector('.proofImage img')?.naturalWidth>0)
  const afterSrc=await page.getAttribute('.proofImage img','src')
  await page.click('.proofImage')
  assert.equal(await page.getAttribute('.proofImage','aria-pressed'),'true')
  await page.locator('#modal .segment button').filter({hasText:'Avant'}).click()
  await page.waitForFunction(()=>document.querySelector('.proofImage img')?.naturalWidth>0)
  assert.notEqual(await page.getAttribute('.proofImage img','src'),afterSrc)
  assert.equal(await page.getAttribute('.proofImage','aria-pressed'),'false')
  await escape()
  assert.equal(await page.inputValue('#msg'),draft)
  await step('livrables et preuves Kairn sur demande, comparaison et zoom sans transmission au fil')
  await click('kairnMode','memory')
  await page.locator('details.record summary').first().click()
  await click('source')
  await page.waitForSelector('#modal pre')
  assert.match(await page.innerText('#modal pre'),/profil/)
  await escape()
  await shot('07-memoire')
  await click('panel','iris')
  await page.getByText('voirie/ormes',{exact:true}).first().waitFor()
  await shot('08-Iris')
  for(const op of ['roadmap brief','roadmap knowledge','roadmap source','iris statut'])assert.ok(calls().includes(op),op)
  await step('lecture volontaire de la tâche, des connaissances, d’une pièce et de l’état Git')
  await click('picker')
  await page.waitForSelector('.pickBody')
  await page.waitForSelector('.modelOption')
  const later=join(dir,'interruption-delegate'),offline=join(dir,'interruption-usage')
  writeFileSync(later,'')
  await click('refreshCatalog')
  await page.waitForSelector('.picker .problem')
  assert.match(await page.innerText('.picker .problem'),/temps.*modèles.*Actualisez/)
  assert.doesNotMatch(await page.innerText('.picker'),/TimedOut|transport_failed|64\s*%/)
  assert.equal(await page.inputValue('#msg'),draft)
  assert.equal(await page.locator('.chip').count(),1)
  rmSync(later)
  writeFileSync(offline,'')
  await click('refreshCatalog')
  await page.waitForSelector('.modelOption')
  assert.match(await page.innerText('.quotaMore>summary'),/quotas indisponibles/)
  assert.equal(await page.locator('.picker meter').count(),0)
  assert.equal(await page.locator('.picker [name=account] option:disabled').count(),0)
  rmSync(offline)
  await click('refreshCatalog')
  await page.waitForSelector('.modelOption')
  await step('catalogue en panne, puis quotas indisponibles, actualisation sans perte ni nouvel envoi')
  assert.ok(await page.locator('.picker [data-pick=engine]').count()>=3)
  assert.equal(await page.inputValue('.picker [name=account]'),'')
  assert.ok(await page.locator('.picker [name=account] option:disabled').count())
  assert.equal(await page.locator('.pickOptions').evaluate(el=>el.scrollHeight<=el.clientHeight),true,
    'Les choix courants tiennent dans le sélecteur au format bureau')
  await shot('09-selecteur')
  await page.locator('.quotaMore>summary').click()
  assert.match(await page.locator('.quotaMore').innerText(),/64\s*%/)
  await shot('10-abonnements')
  assert.match(await page.innerText('.quotaMore>summary'),/3 abonnements · 1 quota épuisé/)
  assert.equal(await page.locator('.balances tbody tr').count(),3)
  await page.check('.picker [name=strict]')
  await page.click('[data-pick=apply]')
  assert.match(await page.innerText('.pickError'),/douze caractères/)
  await page.fill('.picker [name=reason]','Modèle de référence pour la mesure.')
  await page.uncheck('.picker [name=strict]')
  assert.equal(await page.locator('.picker [name=reason]').count(),0)
  await page.selectOption('.picker [name=machine]','atelier')
  assert.match(await page.innerText('.pickOptions'),/empêche la bascule/)
  await page.selectOption('.picker [name=machine]','')
  assert.equal(await page.locator('.picker [name=reason]').count(),0)
  await page.click('[data-pick=engine][data-value=cursor]')
  const labels=await page.locator('.picker [name=account] option').allTextContents()
  assert.equal(labels.length,4)
  assert.equal(new Set(labels).size,4)
  assert.equal(await page.inputValue('.picker [name=account]'),'')
  assert.equal(await page.locator('.picker meter').count(),1)
  await page.locator('.picker .sharedQuota summary').click()
  assert.equal(await page.locator('.picker .sharedQuota div:visible').count(),3)
  await page.selectOption('.picker [name=account]','cursor-Travail')
  assert.equal(await page.inputValue('.picker [name=machine]'),'')
  assert.equal(await page.locator('.picker .sharedQuota').count(),0)
  await page.selectOption('.picker [name=account]','')
  await step('trois connexions et une seule réserve, aucun choix de machine ajouté')
  await page.selectOption('.picker [name=target]',ids.first)
  await page.waitForSelector('.localList')
  await page.click('[data-pick=apply]')
  await page.check('#modal [name=include]')
  assert.match(await page.inputValue('#modal [name=context]'),/8 cm/)
  await shot('11-passation')
  await page.click('#modal [type=submit]')
  await page.waitForSelector('[data-act=backTarget]')
  const after=await thread()
  assert.equal(after.target,ids.first)
  assert.equal(after.agent,ids.profile)
  assert.equal(after.title,'Passage des Ormes')
  assert.equal(after.messages.length,4)
  assert.equal(after.draft.text,draft)
  assert.equal(after.draft.files.length,1)
  await click('backTarget')
  await page.waitForSelector('[data-act=backTarget]',{state:'detached'})
  assert.equal((await thread()).target,ids.profile)
  await step('choix de compte, quota épuisé, passation et retour sans envoi')
  await permissionScenario(thread,calls)
  await page.waitForSelector('[data-act=subagent]',{timeout:25000})
  await click('subagent')
  await page.waitForSelector('[data-act=openChild]')
  assert.match(await page.innerText('#right'),/Contrôle visuel/)
  assert.match(await page.innerText('#right'),/Alignement des façades/)
  assert.equal((await thread()).messages.length,4)
  assert.equal(await page.inputValue('#msg'),draft)
  await shot('22-sous-agent')
  await step('mission issue du collaborateur, lien de parenté et accès direct sans envoi')
  await mediaScenario()
  await workScenario()
  await settingsScenario(ids,calls)
  await close()
}

async function permissionScenario(thread,calls){
  await page.locator('.sub [data-act=job]').filter({hasText:'Mesure des pentes'}).first().click()
  await page.waitForSelector('.receiptState .decision')
  assert.match(await page.innerText('.decisionFacts'),/mesures\.csv/)
  await shot('12-decision')
  // Un événement sans modification du reçu ne remplace pas le volet de décision.
  const stable=await page.evaluate(async()=>{
    const {go}=await import('./ui.mjs')
    const page=document.querySelector('#page')
    const decision=page.querySelector('[data-act=allow]')
    decision.focus()
    const offset=page.scrollTop
    await go('reload',{background:true})
    return decision.isConnected && document.activeElement===decision && page.scrollTop===offset
  })
  assert.ok(stable,'La réception d’un autre événement a déplacé le contrôle en cours de lecture.')
  await click('allow')
  await page.waitForSelector('.prompt .problem')
  assert.match(await page.innerText('.prompt'),/ne retrouve pas cette mission/)
  assert.doesNotMatch(await page.innerText('.prompt'),/task_id|\{/)
  await escape()
  await page.waitForSelector('#modal',{state:'detached'})
  assert.ok(!calls().includes('bridget inbox'))
  await click('panel','directory')
  const grantCount=()=>calls().split('\n').filter(cmd=>cmd==='bridget delegate-grant').length
  await click('rights',undefined,'#right ')
  await page.waitForSelector('[data-act=setRights]')
  await shot('24-autorisations')
  await click('setRights','edit')
  await page.waitForSelector('.prompt kbd')
  assert.match(await page.innerText('#modal'),/Lecture et modification/)
  await escape()
  await page.waitForSelector('#modal',{state:'detached'})
  assert.equal(grantCount(),0)
  await click('rights',undefined,'#right ')
  await click('setRights','read')
  await page.waitForSelector('.prompt kbd')
  await page.keyboard.press('Enter')
  await page.waitForSelector('[data-act=finishConfirmation]')
  assert.equal(grantCount(),1)
  await click('finishConfirmation')
  await page.waitForSelector('#modal',{state:'detached'})
  await step('droits du bureau, annulation de la modification et unique confirmation de lecture dans le banc isolé')
  const count=()=>calls().split('\n').filter(cmd=>cmd==='traitée').length
  const answerQuestion=async()=>{
    await page.click('.questionList .question')
    await page.locator('#modal .answerOption input').first().check()
    await page.click('#modal [type=submit]')
  }
  await answerQuestion()
  await page.waitForSelector('.prompt kbd')
  await shot('13-confirmation')
  await escape()
  await page.waitForSelector('#modal',{state:'detached'})
  assert.equal(count(),0)
  // La réponse est traitée uniquement par le double de la commande de ce dossier.
  await answerQuestion()
  await page.waitForSelector('.prompt kbd')
  await page.keyboard.press('Enter')
  await page.waitForSelector('[data-act=finishConfirmation]')
  assert.equal(count(),1)
  await click('finishConfirmation')
  await page.waitForSelector('#modal',{state:'detached'})
  assert.equal((await thread()).jobs.find(j=>j.payload.question==='Mesure des pentes').phase,'decision')
  await click('guide',undefined,'.jobActions ')
  await page.waitForSelector('#modal textarea')
  await escape()
  await click('delegate')
  await page.fill('#modal [name=task]','Vérifier la continuité avec les façades voisines.')
  assert.equal(await page.isChecked('#modal [name=taskLink]'),true)
  assert.match(await page.innerText('#modal'),/référence Kairn · Passage des Ormes/)
  await page.uncheck('#modal [name=taskLink]')
  assert.equal((await thread()).kairn.share,true)
  await page.check('#modal [name=taskLink]')
  await page.check('#modal [name=share]')
  await page.waitForFunction(()=>document.querySelector('#modal [name=context]')?.value.includes('8 cm'))
  assert.ok(!(await page.inputValue('#modal [name=context]')).includes(draft))
  await shot('14-deleguer')
  await escape()
  assert.equal((await thread()).messages.length,4)
  assert.equal(await page.inputValue('#msg'),draft)
  await step('accord caduc bloqué, annulation puis réponse unique à une question et intervention ciblée')
}

async function mediaScenario(){
  const start=Date.now()
  await click('listen')
  // La recherche de voix, la synthèse et la conversion sont trois étapes
  // bornées par le poste. Une erreur de l'application arrête le contrôle.
  await page.waitForSelector('.audioPlayer [data-act=play][data-state=Pause],#toast.bad:visible',{timeout:65000})
  assert.equal(await page.locator('#toast.bad:visible').count(),0,await page.locator('#toast').innerText())
  await step('son disponible après '+(Date.now()-start)+' ms')
  const bar=page.locator('.audioPlayer [data-act=play]')
  await bar.click()
  await page.waitForSelector('.audioPlayer [data-state=Play]')
  await bar.click()
  await page.waitForSelector('.audioPlayer [data-state=Pause]')
  await bar.click()
  await page.waitForSelector('.audioPlayer [data-state=Play]')
  // Chromium peut différer le démarrage du son. La pause de l'utilisateur
  // précède alors la résolution de play(), même sur le même tour de boucle.
  await page.evaluate(async()=>{
    const {go}=await import('./ui.mjs')
    await Promise.all([go('play'),go('play')])
  })
  await page.waitForSelector('.audioPlayer [data-state=Play]')
  await step('lecture audio du texte court, pause immédiate et reprise, sortie du banc muette')
  await shot('15-ecoute')
  const failure=await page.evaluate(async()=>{
    const {go}=await import('./ui.mjs')
    const original=HTMLMediaElement.prototype.play
    HTMLMediaElement.prototype.play=()=>Promise.reject(new DOMException('Format not supported','NotSupportedError'))
    try{await go('play');return ''}
    catch(error){return error.message}
    finally{HTMLMediaElement.prototype.play=original}
  })
  assert.match(failure,/Mac.*lecture|lire.*son/i)
  assert.doesNotMatch(failure,/Format not supported/i)
  assert.equal(await page.locator('.audioPlayer').count(),0)
  assert.ok(await page.locator('.responseText').first().isVisible())
}

async function workScenario(){
  await click('panel','diff')
  await page.waitForSelector('.patch')
  assert.match(await page.innerText('.patch'),/mesures\.csv/)
  await click('terminal')
  await page.waitForSelector('#terminal .xterm-screen')
  await page.waitForFunction(()=>document.querySelector('#terminal .xterm-rows')?.textContent.includes('Twinz'))
  await page.locator('#terminal .xterm-screen').click()
  await page.keyboard.type('printf "terminal actif" > controle.txt')
  await page.keyboard.press('Enter')
  await page.waitForFunction(async id=>(await window.desktop.tree()).projects.some(p=>p.name===id),'Twinz')
  await click('panel','files')
  await page.getByText('controle.txt',{exact:true}).first().waitFor()
  assert.equal(readFileSync(join(root,'controle.txt'),'utf8'),'terminal actif')
  await click('panel','diff')
  await height(1440,900,true)
  await checkGrips()
  await page.locator('article[data-message]').first().evaluate(n=>n.scrollIntoView({block:'start'}))
  await page.locator('#terminal .xterm-screen').click()
  await shot('16-atelier')
  await click('theme')
  await shot('17-sombre')
  await height(820,620,true)
  const rail=page.locator('.as-nav-stack')
  await rail.evaluate(n=>{n.scrollTop=n.scrollHeight})
  assert.ok(await rail.evaluate(n=>n.scrollTop>0 && n.scrollTop+n.clientHeight>=n.scrollHeight-1))
  assert.ok(await page.locator('#msg').isVisible())
  await page.locator('article[data-message]').first().evaluate(n=>n.scrollIntoView({block:'start'}))
  await shot('18-compact')
  await page.waitForSelector('.tab.sel:visible')
  assert.equal(await page.evaluate(()=>{const l=document.querySelector('.tablist');return l.scrollWidth<=l.clientWidth}),true)
  await click('allTabs')
  assert.ok(await page.locator('#popup [data-act=selectTab]').count()>1)
  await page.locator('#popup [data-act=selectTab]').filter({hasText:'Changements'}).click()
  await page.waitForSelector('.diffPage')
  await height(1500,960,true)
  await checkGrips()
  await click('theme')
  await click('terminal')
  await step('Git et terminal du projet, passage sombre et dimensions de la fenêtre')
  for(const url of ['file:///etc/hosts','javascript:alert(1)','http://exemple.fr','https://utilisateur@exemple.fr']){
    assert.ok(await page.evaluate(u=>window.desktop.page({url:u}).then(()=>false,()=>true),url))
  }
  const server=createServer((req,res)=>{
    res.setHeader('content-type','text/html')
    res.end('<!doctype html><title>Essai</title><p id="isolation"></p><script>document.getElementById("isolation").textContent=JSON.stringify([typeof require,typeof process,typeof desktop,window.opener===null])</script>')
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  try{
    await click('panel','web')
    const url='http://127.0.0.1:'+server.address().port+'/'
    await page.fill('.webControls input',url)
    await page.click('.webControls [type=submit]')
    await page.waitForSelector('.webControls:not([data-busy]) [type=submit]:enabled')
    assert.equal(await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows().length),1)
    assert.equal(await page.locator('.webMount .problem').count(),0)
    const isolated=await app.evaluate(async({webContents},u)=>{
      const contents=webContents.getAllWebContents().find(w=>w.getURL()===u)
      if(!contents)return null
      return contents.executeJavaScript('document.getElementById("isolation").textContent')
    },url)
    assert.deepEqual(JSON.parse(isolated),['undefined','undefined','undefined',true])
    await click('closePanel')
  }finally{server.closeAllConnections();server.close()}
  await step('page web indépendante, sans accès natif ni accès aux fichiers')
}

async function settingsScenario(ids,calls){
  await settings('Comptes et quotas')
  await page.getByText(/64\s*%/).first().waitFor()
  const shared=page.locator('.usageRows .subscription').filter({hasText:'Studio'})
  assert.equal(await shared.count(),1)
  assert.equal(await shared.locator('meter').count(),1)
  assert.match(await shared.innerText(),/Quota commun · 3 machines/)
  await shot('19-comptes')
  await settings('Machines')
  await shot('20-machines')
  await settings('Exécution')
  await page.waitForSelector('.defaultRow')
  await page.locator('.defaultRow').first().click()
  await page.waitForSelector('.pickBody')
  await page.locator('.picker [name=account]').click({trial:true})
  await shot('20b-reglages')
  await escape()
  await page.waitForSelector('.pickBody',{state:'detached'})
  assert.ok(await page.locator('.sk-modal').isVisible())
  // Choix globaux puis règles plus précises. Aucun test ne doit émettre une mission.
  await page.selectOption('.sk-modal [name=scope]','all')
  const changeDefault=async(selector,key,value)=>{
    await page.locator(selector+' .defaultRow').first().click()
    await page.waitForSelector('.pickBody')
    await page.selectOption('.picker [name='+key+']',value)
    await page.click('[data-pick=apply]')
    await page.waitForSelector('.picker',{state:'detached'})
  }
  await changeDefault('.sk-modal','access','edit')
  const tree=()=>page.evaluate(()=>window.desktop.tree())
  assert.equal((await tree()).prefs.runtime.access,'edit')
  await page.selectOption('.sk-modal [name=scope]','project')
  await changeDefault('.sk-modal','access','read')
  const project=(await tree()).projects.find(v=>v.name==='Twinz')
  assert.equal(project.settings.runtime.access,'read')
  assert.equal((await tree()).prefs.runtime.access,'edit')
  await escape()
  await page.waitForSelector('.sk-overlay',{state:'detached'})
  await click('profile',ids.profile,'#heading ')
  await changeDefault('.profile','account','codex-Travail')
  await page.locator('.profile [type=submit]').click()
  await page.waitForFunction(async id=>(await window.desktop.tree()).agents.find(a=>a.id===id).options.account==='codex-Travail',ids.profile)
  await shot('23-fiche')
  await click('picker')
  await page.waitForSelector('.pickBody')
  assert.equal(await page.inputValue('.picker [name=account]'),'codex-Travail')
  assert.equal(await page.inputValue('.picker [name=access]'),'read')
  await page.selectOption('.picker [name=account]','')
  await page.click('[data-pick=apply]')
  await page.click('#modal [type=submit]')
  await page.waitForSelector('[data-act=backTarget]')
  const f=await page.evaluate(id=>window.desktop.thread({id}),ids.f)
  assert.equal(f.options.account,'')
  assert.equal(f.draft.text,draft)
  assert.equal(f.messages.length,4)
  assert.equal((await tree()).agents.find(a=>a.id===ids.profile).options.account,'codex-Travail')
  await click('backTarget')
  await page.waitForSelector('[data-act=backTarget]',{state:'detached'})
  await step('réglage global, projet plus restrictif, compte dans la fiche et retour au choix automatique ponctuel')
  await settings('Réponses et écoute')
  await page.waitForSelector('.sk-modal [name=voice]')
  assert.equal(await page.isEnabled('.sk-modal [type=submit]'),true)
  await page.waitForSelector('.sk-modal .sources[aria-busy=true]',{state:'detached',timeout:20000})
  await shot('21-reponses')
  await settings('Projet et liaisons')
  await click('rights',undefined,'.sk-modal ')
  await page.waitForSelector('.scopeBody [data-act=setRights]')
  assert.match(await page.innerText('.scopeBody'),/Dernier accord du bureau/)
  await page.click('#modal [data-act=dismissDialog]')
  await page.waitForSelector('#modal',{state:'detached'})
  assert.ok(await page.locator('.sk-modal').isVisible())
  for(const key of ['bridget','kairn','iris'])await page.selectOption('.linkRows [name='+key+']','off')
  await page.click('.sk-modal [type=submit]')
  await page.waitForFunction(()=>!document.querySelector('[data-id=kairn]'))
  await escape()
  const before=calls()
  const result=await page.evaluate(async id=>{
    const f=await window.desktop.thread({id})
    const list=await Promise.allSettled(['connect','iris','items'].map(n=>window.desktop[n]({id:f.project})))
    return {link:f.kairn,item:f.draft,states:list.map(v=>v.status)}
  },ids.f)
  assert.deepEqual(result.states,['rejected','rejected','rejected'])
  assert.equal(result.link.item,'D3D-07')
  assert.equal(result.item.text,draft)
  assert.equal(result.item.files.length,1)
  assert.equal(calls(),before)
  await step('trois liaisons coupées sans requête ni perte de référence')
}
