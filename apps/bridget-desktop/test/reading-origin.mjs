// Le lecteur et la saisie réels sont testés dans des fenêtres isolées.
// Le service fictif compte les demandes vocales et ne produit aucun son.
import { strict as assert } from 'node:assert'
import { readFileSync,statSync,writeFileSync } from 'node:fs'
import { join,resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'

const renderer=process.argv[2]?resolve(process.argv[2]):fileURLToPath(new URL('../renderer/',import.meta.url))
const scenario=process.argv[3]||'all'
const address='https://bridget.test/'
const fixture=`
import {api,state,go,events,register} from './ui.mjs'
import {renderConversation,startConversation} from './conversation.mjs'
import {mountComposer,reconcileDraft} from './composer.mjs'
const owner={id:1,name:'Carnet de test',kind:'local',auto_speak:true}
state.agents.push(owner)
state.prefs.briefLevel='complet'
state.prefs.runtime={localModel:'Modèle témoin'}
state.p={id:1,settings:{}}
state.f={id:'lecture',project:1,agent:1,target:1,messages:[],jobs:[],waiting:[],history:[],
  version:1,generation:0,draft:{text:'Le brouillon',files:[],refs:[]}}
document.querySelector('.chat').style.minHeight='100dvh'
events()
startConversation()
if(!location.search)register({insert:text=>{window.added=text}})
window.publish=body=>{
  owner.auto_speak=false
  state.f.messages=[{id:7,thread:state.f.id,role:'assistant',body,results:[12],time:Date.now(),meta:{},files:[]}]
  renderConversation()
}
renderConversation()
window.sendHere=key=>api.send({key,thread:state.f.id,text:'Une question de test'})
window.reply=(id,job,partial=false)=>{
  const m={id,thread:state.f.id,job,role:'assistant',body:'Réponse de test',time:Date.now(),meta:{partial},files:[]}
  state.f.messages=state.f.messages.filter(row=>row.id!==id).concat(m)
  renderConversation()
}
window.synchronized=(key)=>{
  const thread=state.f.id, time=Date.now(), turn='tour-synchronisé'
  state.f.jobs.push({key,thread,kind:'message',phase:'finished',result:5,details:{},
    payload:{name:'Carnet de test'},started:time-2000,ended:time})
  state.f.messages.push(
    {id:4,thread,role:'integration',body:'💬 Message Bridget de Bureau (id '+key+')',time,meta:{turn},files:[]},
    {id:5,thread,role:'assistant',body:'Réponse synchronisée',time,job:key,meta:{},files:[]},
    {id:6,thread,role:'assistant',body:'Réponse synchronisée',time,meta:{turn},files:[]}
  )
  renderConversation()
}
window.manual=id=>go('listen',id,document.querySelector('[data-act="listen"][data-id="'+id+'"]')).catch(()=>{})
window.repaint=()=>renderConversation()
window.draftFocus=()=>{
  mountComposer()
  const field=document.querySelector('#msg')
  field.focus()
  field.setSelectionRange(3,6)
  const before={focus:document.activeElement===field,text:field.value}
  state.f={...state.f,version:2,draft:{...state.f.draft,text:'Le brouillon partagé'}}
  reconcileDraft(state.f)
  reconcileDraft({...state.f,version:1,draft:{...state.f.draft,text:'Copie périmée'}})
  const current=document.querySelector('#msg')
  return {before,same:current===field,focus:document.activeElement===current,text:current.value,
    selection:[current.selectionStart,current.selectionEnd]}
}
document.body.dataset.ready='true'
`
const html=readFileSync(join(renderer,'index.html'),'utf8').replace("connect-src 'none'","connect-src 'self'")
  .replace('src="app.mjs"','src="/repro.mjs"')
  .replace('<div id="app"></div>','<div id="app"><div class="chat"><div class="feed"></div><div class="foot"></div></div></div>')
const browser=await chromium.launch({executablePath:process.env.CHROME_BIN||
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true})

async function windowOf(native){
  const page=await browser.newPage({viewport:native?{width:1400,height:800}:{width:390,height:844},isMobile:!native,hasTouch:!native})
  const errors=[]
  page.on('pageerror',error=>errors.push(error.message))
  await page.addInitScript(isNative=>{
    const fetchRemote=fetch.bind(window)
    window.reads=[]
    window.fetch=(url,options)=>{
      if(url==='./api'&&options?.body){
        const q=JSON.parse(options.body)
        if(q.name==='speak')window.reads.push(q.params.id)
      }
      return fetchRemote(url,options)
    }
    if(!isNative)return
    async function call(name,params){
      const res=await fetch('./api',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name,params})})
      const data=await res.json()
      if(!data.ok)throw Error(data.error)
      return data.value
    }
    window.desktop={catalogue:q=>call('catalogue',q),changeTarget:q=>call('changeTarget',q),stations:()=>null,resultCatalogue:q=>call('resultCatalogue',q),thread:q=>call('thread',q),publication:q=>call('publication',q),send:q=>call('send',q),speak:q=>call('speak',q)}
  },native)
  await page.route(address+'**',async route=>{
    const path=new URL(route.request().url()).pathname
    if(path==='/')return route.fulfill({body:html,contentType:'text/html'})
    if(path==='/repro.mjs')return route.fulfill({body:fixture,contentType:'text/javascript'})
    if(path==='/api'){
      const {name,params}=route.request().postDataJSON()
      if(name==='resultCatalogue')return route.fulfill({json:{ok:true,value:[{message:7,time:1,excerpt:'Essai'}]}})
      if(name==='thread'){
        const body='| Version | Temps |\n| --- | --- |\n| B | '+(params.id==='lecture'?'20':'18')+' ms |\n| A | 12 ms |'
        return route.fulfill({json:{ok:true,value:{id:params.id,title:'Essai '+params.id,custody:'active',
          messages:[{role:'assistant',id:params.around,time:params.around*1000,body}]}}})
      }
      if(name==='publication'){
        assert.equal(params.event,12)
        const value=process.env.RESULT_FILE?JSON.parse(readFileSync(process.env.RESULT_FILE,'utf8')):
          {title:'Essai',height:160,html:'<strong>Résultat</strong><script>parent.compromis=true</script><img src="https://invalid.test/leak"><a href="https://invalid.test">Lien</a>'}
        return route.fulfill({json:{ok:true,value}})
      }
      if(name==='catalogue')return route.fulfill({json:{ok:true,value:[{engine:'codex',machine:'mac',model:'m',efforts:['high'],services:['priority'],windows:[],account:'a',here:true}]}})
      if(name==='changeTarget')return route.fulfill({json:{ok:true,value:{options:params.options,choice:params.expectedChoice+1}}})
      if(name==='speak'){
        return route.fulfill({status:503,json:{ok:false,error:'Pas de synthèse dans cette recette.'}})
      }
      return route.fulfill({json:{ok:true,value:{key:params.key,thread:params.thread}}})
    }
    const file=join(renderer,path)
    if(!statSync(file,{throwIfNoEntry:false})?.isFile())return route.fulfill({status:404,body:''})
    return route.fulfill({path:file,...(path.endsWith('.mjs')?{contentType:'text/javascript'}:{})})
  })
  await page.goto(address+(scenario.startsWith('speed')?'?speed':''))
  await page.locator('body[data-ready=true]').waitFor()
  return {page,errors}
}

try{
  const mac=await windowOf(true),phone=await windowOf(false)
  async function reply(id,key,partial=false){
    for(const {page} of [mac,phone])await page.evaluate(([i,k,p])=>window.reply(i,k,p),[id,key,partial])
  }
  async function assertReads(expected){
    assert.deepEqual(await Promise.all([mac,phone].map(({page})=>page.evaluate(()=>window.reads))),expected)
  }
  if(scenario==='speed'||scenario==='speed-before'){
    for(const {page,errors} of [mac,phone]){
      page.setDefaultTimeout(2400)
      await page.evaluate(async()=>{
        const {state}=await import('./ui.mjs')
        const {startComposer,mountComposer}=await import('./composer.mjs')
        const {startPicker}=await import('./picker.mjs')
        startPicker()
        startComposer()
        state.agents[0].kind='auto'
        state.launch=true
        state.p.settings.bridget=true
        state.f.options={engine:'codex',model:'m',effort:'high'}
        state.f.choice=1
        window.serviceChoisi=()=>state.f.options.service||''
        mountComposer()
        window.repaint()
      })
      const width=page.viewportSize().width
      if(width<600){
        await page.evaluate(async()=>{
          const {button}=await import('./ui.mjs')
          document.body.classList.add('browser')
          const chat=document.querySelector('.chat')
          chat.style.minHeight='0'
          chat.insertAdjacentHTML('beforebegin','<div id="appShell" class="as-main-col"><header class="as-topbar">'+
            button('mobileComposerTools','SlidersHorizontal','','Options de ce fil.','mobileComposerTools',null,
              'id="mobileComposerTools" data-popup="true" aria-haspopup="true"')+'</header></div>')
          document.querySelector('#appShell').append(chat)
        })
      }
      const select=page.locator('.routeSpeed select')
      if(scenario==='speed'){
        await select.waitFor({state:'visible'})
        assert.equal(await select.inputValue(),'')
        if(width>600)await select.press('f')
        else await select.selectOption('priority')
        await page.waitForFunction(()=>window.serviceChoisi()==='priority')
        assert.equal(await page.locator('#msg').inputValue(),'Le brouillon')
        assert.equal(await select.inputValue(),'priority')
      }
      if(process.env.RESULT_DIR){
        const path=join(process.env.RESULT_DIR,scenario+'-'+width)
        await page.screenshot({path:path+'.png'})
        writeFileSync(path+'.html',await page.content())
      }
      if(scenario==='speed'){
        if(width>600){
          assert.ok(await select.evaluate(el=>document.activeElement===el))
          await page.keyboard.press('s')
        }
        else{
          await page.locator('#mobileComposerTools').click()
          await page.locator('[data-act=mobilePicker]').click()
          const option=page.locator('.speedSlot select')
          assert.equal(await option.inputValue(),'priority')
          await option.selectOption('')
        }
        await page.waitForFunction(()=>window.serviceChoisi()==='')
        assert.equal(await page.locator('#msg').inputValue(),'Le brouillon')
        assert.equal(await select.inputValue(),'')
        assert.deepEqual(errors,[])
      }
    }
  }else if(scenario==='duration'||scenario==='duration-before'){
    for(const {page} of [mac,phone]){
      await page.evaluate(async()=>{
        const {state}=await import('./ui.mjs')
        const end=Date.now(),key=crypto.randomUUID()
        state.agents[0].auto_speak=false
        state.f.jobs.push({key,thread:state.f.id,kind:'mission',phase:'finished',result:8,
          details:{duration:9429},events:[],payload:{name:'Carnet de test'},started:end-3685807,ended:end})
        window.reply(8,key)
      })
      const width=page.viewportSize().width
      if(process.env.RESULT_DIR){
        const path=join(process.env.RESULT_DIR,scenario+'-'+width)
        await page.screenshot({path:path+'.png'})
        writeFileSync(path+'.html',await page.content())
      }
      const text=await page.locator('.feed').innerText()
      if(scenario==='duration-before')assert.match(text,/2 h 37 min 9 s/)
      else{
        assert.match(text,/1 h 1 min 25 s/)
        assert.doesNotMatch(text,/2 h 37 min 9 s/)
      }
    }
  }else if(scenario==='results'||scenario==='before'){
    for(const {page} of [mac,phone]){
      const width=page.viewportSize().width
      page.setDefaultTimeout(4000)
      const body='**Le dictionnaire automatique personnalise les résultats.** Les deux essais sont distincts.\n\n| Version | Temps |\n| --- | --- |\n| B | 20 ms |\n| A | 12 ms |'
      await page.evaluate(text=>window.publish(text),body)
      if(scenario==='results'){
        const frame=page.frameLocator('.publishedResult iframe')
        await frame.locator('strong').first().waitFor()
        assert.equal(await frame.locator('script,[href],img[src^=http]').count(),0)
        assert.equal(await page.locator('.publishedResult iframe').count(),1)
        assert.equal(await page.locator('.publishedResult iframe').getAttribute('sandbox'),'')
        await page.evaluate(()=>window.repaint())
        assert.equal(await page.locator('.publishedResult iframe').count(),1)
        assert.equal(await page.evaluate(()=>document.body.scrollWidth<=innerWidth),true)
      }
      if(process.env.RESULT_DIR){
        const path=join(process.env.RESULT_DIR,scenario+'-'+width)
        await page.screenshot({path:path+'.png',fullPage:true})
        writeFileSync(path+'.html',(await page.content()).replace(/<script[^>]*>[^<]*<\/script>/g,'').replaceAll('href="','href="file://'+renderer+'/'))
      }
      if(scenario==='before')continue
      await page.getByText('Agrandir',{exact:true}).click()
      await page.locator('dialog iframe').waitFor()
      await page.keyboard.press('Escape')
      await page.getByLabel('Trier le tableau').selectOption('1')
      assert.equal(await page.locator('tbody td').first().innerText(),'A')
      await page.getByLabel('Trier le tableau').selectOption('')
      assert.equal(await page.locator('tbody td').first().innerText(),'B')
      const downloading=page.waitForEvent('download')
      await page.getByText('CSV',{exact:true}).click()
      assert.match(readFileSync(await (await downloading).path(),'utf8'),/20 ms/)
      await page.getByText('Épingler',{exact:true}).first().click()
      assert.equal(await page.getByText('Désépingler',{exact:true}).count(),2)
      assert.deepEqual(await page.evaluate(()=>window.reads),[])
      await page.locator('.publishedResult').getByText('Plus…').click()
      await page.getByText('Préparer une question').click()
      assert.match(await page.evaluate(()=>window.added),/À propos/)
      await page.evaluate(()=>{
        const key=Object.keys(localStorage).find(k=>k.startsWith('bureau.resultats.'))
        const refs=JSON.parse(localStorage.getItem(key))
        if(JSON.stringify(refs)!=='[{"id":"lecture","message":7}]')throw Error('Épingle incorrecte')
        localStorage.setItem(key,JSON.stringify([...refs,{id:'autre',message:8}]))
      })
      await page.locator('.publishedResult').getByText('Plus…').click()
      await page.getByText('Résultats du fil').click()
      await page.getByText('Épinglés sur cet appareil').click()
      await page.getByLabel('Comparer Essai lecture').check()
      await page.getByLabel('Comparer Essai autre').check()
      await page.getByText('Comparer les tableaux').click()
      assert.equal(await page.locator('.resultSeries progress').count(),4)
      assert.match(await page.locator('.resultSeries').innerText(),/20 ms[\s\S]*18 ms/)
      console.log(width,'publication unique, isolement, zoom, tri réversible, export, épingle')
    }
  }else if(scenario!=='focus'){
    await phone.page.evaluate(()=>window.sendHere(crypto.randomUUID()).then(r=>window.key=r.key))
    const fromPhone=await phone.page.evaluate(()=>window.key)
    await reply(1,fromPhone,true)
    await assertReads([[],[]])
    await reply(1,fromPhone)
    await assertReads([[],[1]])
    await mac.page.evaluate(()=>window.sendHere(crypto.randomUUID()).then(r=>window.key=r.key))
    await reply(2,await mac.page.evaluate(()=>window.key))
    await assertReads([[2],[1]])
    await reply(3,null)
    await phone.page.evaluate(()=>window.repaint())
    await assertReads([[2],[1]])
    await phone.page.evaluate(()=>window.manual(2))
    await assertReads([[2],[1,2]])
    const synced=await phone.page.evaluate(()=>window.sendHere(crypto.randomUUID()).then(r=>r.key))
    for(const {page} of [mac,phone])await page.evaluate(key=>window.synchronized(key),synced)
    await assertReads([[2],[1,2,6]])
    console.log('Envois dans les deux sens, réponse partielle, retour synchronisé et lecture manuelle vérifiés.')
  }
  if(scenario==='all'||scenario==='focus'){
    const result=await phone.page.evaluate(()=>window.draftFocus())
    if(process.env.DESKTOP_EVIDENCE)await phone.page.screenshot({path:process.env.DESKTOP_EVIDENCE})
    console.log('Saisie pendant une actualisation distante',result)
    assert.deepEqual(result,{before:{focus:true,text:'Le brouillon'},same:true,focus:true,
      text:'Le brouillon partagé',selection:[3,6]})
  }
  assert.deepEqual([...mac.errors,...phone.errors],[])
}finally{await browser.close()}
