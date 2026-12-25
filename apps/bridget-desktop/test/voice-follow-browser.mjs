// Deux appareils isolés utilisent le vrai routage et un lecteur sans son.
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {readFileSync,statSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {chromium} from 'playwright-core'
import {Store} from '../main/store.mjs'
import {evidence} from './evidence.mjs'

const renderer=process.argv[2]?resolve(process.argv[2]):fileURLToPath(new URL('../renderer/',import.meta.url))
const before=process.argv.includes('--avant')
const output=process.env.DESKTOP_EVIDENCE
const address='https://bridget.test/bureau/'
const html=readFileSync(join(renderer,'index.html'),'utf8').replace("connect-src 'none'","connect-src 'self'")
  .replace('src="app.mjs"','src="./repro.mjs"')
const fixture=`
import {state,events,go,register} from './ui.mjs'
import {mount} from './layout.mjs'
import {header,navigation} from './navigation.mjs'
import {renderConversation,startConversation} from './conversation.mjs'
import {mountComposer,startComposer} from './composer.mjs'
${before?'':"import {startFollowVoice} from './follow-voice.mjs'"}
const {f,other,tree}=await fetch('./fixture').then(r=>r.json())
Object.assign(state,tree,{p:tree.projects[0],f,trail:[f.id],index:0})
document.body.classList.toggle('browser',typeof window.desktop?.stations!=='function')
register({header})
events()
mount()
header()
navigation()
startConversation()
startComposer()
mountComposer()
renderConversation()
window.otherThread=()=>{state.f=other;mountComposer();renderConversation()}
${before?'':'startFollowVoice()'}
document.body.dataset.ready='true'
`
const s=new Store(':memory:'),p=s.project('/projet')
const agent=s.agent(p.id,{name:'Rapporteur',kind:'local'})
const id=s.newThread(agent.id).id,other=s.newThread(agent.id).id
s.message(id,'user','Quels changements ont été vérifiés ?')
s.message(id,'assistant','La dernière vérification est terminée. Je te dirai ce qui change au prochain rapport.')
const browser=await chromium.launch({executablePath:process.env.CHROME_BIN||
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true})
const safePage=()=>({args:{},ok:true,value:{}})
const response=(route,value)=>route.fulfill({json:{ok:true,value}})
const transcript=async page=>page.evaluate(()=>window.played.slice())
const actions=(page,name)=>page.locator('[data-act="'+name+'"]')
async function start(native){
  const device=randomUUID()
  const page=await browser.newPage({viewport:native?{width:1280,height:800}:{width:390,height:844},isMobile:!native,hasTouch:!native})
  const errors=[]
  page.on('pageerror',error=>errors.push(error.message))
  await page.addInitScript(native=>{
    window.played=[]
    window.Audio=class{
      play(){window.played.push(window.audioAnswer);setTimeout(()=>this.onended?.(),20);return Promise.resolve()}
      pause(){}
      removeAttribute(){}
    }
    const original=fetch.bind(window)
    window.fetch=(url,options)=>{
      if(url==='./api'&&options?.body){
        const q=JSON.parse(options.body)
        if(q.name==='speak')window.audioAnswer=q.params.id
      }
      return original(url,options)
    }
    if(!native)return
    const call=(name,params)=>fetch('./api',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({name,params})}).then(r=>r.json()).then(data=>{if(!data.ok)throw Error(data.error);return data.value})
    window.desktop={stations:()=>null,voiceFollow:q=>call('voiceFollow',q),speak:q=>call('speak',q),agentVoice:q=>call('agentVoice',q)}
  },native)
  await page.route(address+'**',async route=>{
    const path=new URL(route.request().url()).pathname.slice('/bureau/'.length)
    if(!path)return route.fulfill({body:html,contentType:'text/html'})
    if(path==='repro.mjs')return route.fulfill({body:fixture,contentType:'text/javascript'})
    if(path==='fixture')return route.fulfill({json:{f:s.thread(id),other:s.thread(other),tree:s.tree()}})
    if(path==='api'){
      const {name,params}=route.request().postDataJSON()
      if(name==='voiceFollow')return response(route,s.voiceFollow.request({...params,device}))
      if(name==='speak')return response(route,{audio:'AA==',speedApplied:true,total:1,segment:params.segment})
      return route.fulfill({json:safePage()})
    }
    const file=join(renderer,path)
    if(!statSync(file,{throwIfNoEntry:false})?.isFile())return route.fulfill({status:404,body:''})
    return route.fulfill({path:file,...(path.endsWith('.mjs')?{contentType:'text/javascript'}:{})})
  })
  await page.goto(address)
  await page.locator('body[data-ready=true]').waitFor()
  return {page,errors}
}
async function waitForRead(page,id){
  await page.waitForFunction(id=>window.played.includes(id),id,{timeout:9000})
}
try{
  const {page:mac,errors:macErrors}=await start(true),{page:phone,errors:phoneErrors}=await start(false)
  if(before){
    if(output){await evidence(phone,output,'avant-mobile');await evidence(mac,output,'avant-mac')}
  }else{
    await actions(mac,'toggleAutoSpeak').click()
    await mac.waitForSelector('[data-act="toggleAutoSpeak"][aria-pressed="true"]')
    // Un autre onglet et un autre fil ne prennent pas la place de l’écoute.
    await mac.evaluate(()=>{
      Object.defineProperty(document,'hidden',{value:true,configurable:true})
      dispatchEvent(new Event('visibilitychange'))
      window.otherThread()
    })
    s.message(id,'integration','Réveil de Bridget')
    const one=s.message(id,'assistant','Rapport après un réveil.')
    await waitForRead(mac,one)
    assert.deepEqual(await transcript(phone),[])
    await actions(phone,'voiceRouteMenu').click()
    if(output)await evidence(phone,output,'apres-mobile')
    await phone.getByRole('button',{name:'Transférer l’écoute ici'}).click()
    await phone.waitForSelector('[data-act="toggleAutoSpeak"][aria-pressed="true"]')
    const two=s.message(id,'assistant','Deuxième rapport.')
    await waitForRead(phone,two)
    assert.deepEqual(await transcript(mac),[one])
    await mac.evaluate(()=>location.reload())
    await actions(mac,'voiceRouteMenu').click()
    if(output)await evidence(mac,output,'apres-mac')
    await mac.getByRole('button',{name:'Écouter aussi sur cet appareil'}).click()
    await mac.waitForSelector('[data-act="toggleAutoSpeak"][aria-pressed="true"]')
    const three=s.message(id,'assistant','Rapport demandé par un autre agent.')
    await Promise.all([waitForRead(mac,three),waitForRead(phone,three)])
    assert.deepEqual(await transcript(phone),[two,three])
    assert.deepEqual(await transcript(mac),[three])
    console.log('Réveil, autre onglet, autre fil, transfert, écoute à deux et absence de doublon vérifiés.')
  }
  assert.deepEqual([...macErrors,...phoneErrors],[])
}finally{
  await browser.close()
  s.close()
}
