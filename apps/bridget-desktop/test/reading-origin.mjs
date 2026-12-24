// Le lecteur et la saisie réels sont testés dans des fenêtres isolées.
// Le service fictif compte les demandes vocales et ne produit aucun son.
import { strict as assert } from 'node:assert'
import { readFileSync,statSync } from 'node:fs'
import { join,resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'

const renderer=process.argv[2]?resolve(process.argv[2]):fileURLToPath(new URL('../renderer/',import.meta.url))
const scenario=process.argv[3]||'all'
const address='https://bridget.test/'
const fixture=`
import {api,state,go} from './ui.mjs'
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
startConversation()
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
  const page=await browser.newPage({viewport:native?{width:1280,height:800}:{width:390,height:844},isMobile:!native,hasTouch:!native})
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
    window.desktop={stations:()=>null,send:q=>call('send',q),speak:q=>call('speak',q)}
  },native)
  await page.route(address+'**',async route=>{
    const path=new URL(route.request().url()).pathname
    if(path==='/')return route.fulfill({body:html,contentType:'text/html'})
    if(path==='/repro.mjs')return route.fulfill({body:fixture,contentType:'text/javascript'})
    if(path==='/api'){
      const {name,params}=route.request().postDataJSON()
      if(name==='speak'){
        return route.fulfill({status:503,json:{ok:false,error:'Pas de synthèse dans cette recette.'}})
      }
      return route.fulfill({json:{ok:true,value:{key:params.key,thread:params.thread}}})
    }
    const file=join(renderer,path)
    if(!statSync(file,{throwIfNoEntry:false})?.isFile())return route.fulfill({status:404,body:''})
    return route.fulfill({path:file,...(path.endsWith('.mjs')?{contentType:'text/javascript'}:{})})
  })
  await page.goto(address)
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
  if(scenario!=='focus'){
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
  if(scenario!=='voice'){
    const result=await phone.page.evaluate(()=>window.draftFocus())
    if(process.env.DESKTOP_EVIDENCE)await phone.page.screenshot({path:process.env.DESKTOP_EVIDENCE})
    console.log('Saisie pendant une actualisation distante',result)
    assert.deepEqual(result,{before:{focus:true,text:'Le brouillon'},same:true,focus:true,
      text:'Le brouillon partagé',selection:[3,6]})
  }
  assert.deepEqual([...mac.errors,...phone.errors],[])
}finally{await browser.close()}
