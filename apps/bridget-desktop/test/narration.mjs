// Lecture des phrases pendant le travail, avec le vrai lecteur du navigateur.
// Le service fictif rend un son muet. Aucun haut-parleur n'est sollicité.
import { strict as assert } from 'node:assert'
import { readFileSync,statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'

const renderer=fileURLToPath(new URL('../renderer/',import.meta.url))
const address='https://bridget.test/'
function silence(ms){
  const size=Math.round(24*ms)*2,b=Buffer.alloc(44+size)
  b.write('RIFF');b.writeUInt32LE(36+size,4);b.write('WAVEfmt ',8);b.writeUInt32LE(16,16);b.writeUInt16LE(1,20);b.writeUInt16LE(1,22)
  b.writeUInt32LE(24000,24);b.writeUInt32LE(48000,28);b.writeUInt16LE(2,32);b.writeUInt16LE(16,34);b.write('data',36);b.writeUInt32LE(size,40)
  return b.toString('base64')
}
const fixture=`
import {api,state,go,theme} from './ui.mjs'
import {renderConversation,startConversation} from './conversation.mjs'
const owner={id:1,name:'Carnet de test',kind:'contact',auto_speak:true}
state.agents.push(owner)
state.prefs.briefLevel='court'
state.p={id:1,settings:{}}
const now=()=>Date.now()
state.f={id:'fil',project:1,agent:1,target:1,messages:[],jobs:[],waiting:[],history:[],version:1,generation:0,draft:{text:'',files:[],refs:[]}}
document.querySelector('.chat').style.minHeight='100dvh'
startConversation()
renderConversation()
let n=0
window.ask=async(kind='message')=>{
  const key=crypto.randomUUID(),t=now(),id=++n*100
  await api.send({key,thread:'fil',text:'Question'})
  state.f.messages.push({id,thread:'fil',role:'user',job:key,body:'Pourquoi les courbes ne bougent plus ?',time:t,meta:{},files:[]})
  state.f.jobs.push({key,thread:'fil',kind,phase:kind==='message'?'delivered':'working',started:t,events:[],details:{},payload:{name:owner.name}})
  if(kind==='message')state.f.messages.push(
    {id:id+1,thread:'fil',role:'integration',body:'💬 Message Bridget de Bureau (id '+key+')',time:t,meta:{turn:key},files:[]},
    {id:id+2,thread:'fil',role:'event',body:'',time:t,meta:{turn:key,status:'running',started:t,steps:1,story:[]},files:[]})
  renderConversation()
  return {key,id}
}
window.tell=({key,id},...parts)=>{
  const j=state.f.jobs.find(j=>j.key===key)
  if(j.kind==='mission')j.events=parts.map((p,i)=>p?{type:'note',seq:i+1,time:now(),text:p}:{type:'tool',kind:'command',seq:i+1,time:now(),text:'git status'})
  else state.f.messages.find(m=>m.id===id+2).meta.story=parts.map((p,i)=>p?{type:'say',id:id+i,text:p,time:now()}:
    {type:'work',id:id+i,from:i,to:i,n:1,counts:{command:1},failed:0,images:[],last:{kind:'command',label:'git status',running:true}})
  renderConversation()
}
window.answer=({key,id},body)=>{
  const j=state.f.jobs.find(j=>j.key===key)
  Object.assign(j,{phase:'finished',ended:now(),result:id+5})
  state.f.messages=state.f.messages.filter(m=>m.id!==id+2)
  state.f.messages.push({id:id+5,thread:'fil',role:'assistant',job:key,body,time:now(),meta:{turn:key,steps:3,status:'completed',started:now()-9000,ended:now()},files:[]})
  renderConversation()
}
window.setTheme=mode=>{theme.definirMode(mode);theme.appliquer()}
window.act=name=>go(name)
window.listen=id=>go('listen',id,document.createElement('button'))
document.body.dataset.ready='true'
`
const html=readFileSync(join(renderer,'index.html'),'utf8').replace("connect-src 'none'","connect-src 'self'")
  .replace('src="app.mjs"','src="/repro.mjs"')
  .replace('<div id="app"></div>','<div id="app"><div class="chat"><div class="feed"></div><div class="foot"></div></div></div>')
const browser=await chromium.launch({executablePath:process.env.CHROME_BIN||'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  headless:true,args:['--mute-audio','--autoplay-policy=no-user-gesture-required']})
const errors=[]
async function open({dark=false,phone=false,length=450,refuse=()=>false}={}){
  const page=await browser.newPage({viewport:phone?{width:390,height:844}:{width:1000,height:720},colorScheme:dark?'dark':'light'})
  page.on('pageerror',error=>errors.push(error.message))
  page.said=[]
  await page.addInitScript(()=>{
    // Compter les voix qui parlent en même temps, quel que soit le lecteur.
    window.voices=0;window.most=0
    const up=()=>{window.most=Math.max(window.most,++window.voices)},down=()=>{window.voices--}
    const play=HTMLMediaElement.prototype.play
    HTMLMediaElement.prototype.play=function(){
      if(!this.counted){this.counted=true;this.addEventListener('playing',up);this.addEventListener('pause',down)}
      return play.call(this)
    }
  })
  await page.route(address+'**',async route=>{
    const path=new URL(route.request().url()).pathname
    if(path==='/')return route.fulfill({body:html,contentType:'text/html'})
    if(path==='/repro.mjs')return route.fulfill({body:fixture,contentType:'text/javascript'})
    if(path==='/api'){
      const {name,params}=route.request().postDataJSON()
      if(name==='speak'){
        const total=params.text?.startsWith('Longue')?3:1
        page.said.push((params.text||'réponse '+params.id)+(params.segment?' #'+params.segment:''))
        if(refuse(params))return route.fulfill({status:503,json:{ok:false,error:'Voix absente.'}})
        return route.fulfill({json:{ok:true,value:{audio:silence(length),segment:params.segment,total,speedApplied:true,
          mode:params.text?'selection':'brief',actualSource:params.text?'selection':'brief',briefLevel:'court'}}})
      }
      return route.fulfill({json:{ok:true,value:{key:params.key,thread:params.thread}}})
    }
    const file=join(renderer,path)
    if(!statSync(file,{throwIfNoEntry:false})?.isFile())return route.fulfill({status:404,body:''})
    return route.fulfill({path:file,...(path.endsWith('.mjs')?{contentType:'text/javascript'}:{})})
  })
  await page.goto(address)
  await page.evaluate(mode=>window.setTheme(mode),dark?'dark':'light')
  await page.locator('body[data-ready=true]').waitFor()
  return page
}
const until=async(page,expected,label)=>{
  for(let i=0;i<100&&page.said.length<expected.length;i++)await page.waitForTimeout(50)
  await page.waitForTimeout(250)
  assert.deepEqual(page.said,expected,label)
}
const quiet=page=>page.waitForFunction(()=>window.voices===0&&!document.querySelector('.storyVoice'))
try{
  for(const kind of ['message','mission']){
    const page=await open()
    const q=await page.evaluate(k=>window.ask(k),kind)
    const tell=(...parts)=>page.evaluate(([a,b])=>window.tell(a,...b),[q,parts])
    await tell('Je regarde la page.')
    await until(page,[],'phrase encore en cours')
    await tell('Je regarde la page.',null)
    await until(page,['Je regarde la page.'])
    assert.equal(await page.locator('.storyVoice .audioPlayer').count(),1,'commandes sous la phrase')
    assert.equal(await page.locator('.audioPlayer').count(),1)
    await tell('Je regarde la page.',null,'Longue phrase en trois passages.',null,'Voilà la cause.',null)
    await page.evaluate(([a,b])=>window.answer(a,b),[q,'Voici la réponse finale.'])
    // La phrase suivante peut être en préparation : ses commandes se limitent alors à l'arrêt.
    assert.equal(await page.locator('.feed [data-act="stop"]').count(),1,'un seul lecteur quand la réponse arrive')
    assert.equal(await page.locator('.storyVoice').count(),0,'les commandes passent sous la réponse')
    const long='Longue phrase en trois passages.'
    await until(page,['Je regarde la page.',long,long+' #1',long+' #2','Voilà la cause.','réponse '+(q.id+5)],kind)
    await page.waitForTimeout(600)
    assert.ok(await page.evaluate(()=>window.most)<=1,'jamais deux voix')
    await page.close()
  }
  console.log('Phrases dans l’ordre puis réponse, une seule voix à la fois : fil synchronisé et mission.')

  let page=await open({length:1500})
  let q=await page.evaluate(()=>window.ask())
  await page.evaluate(a=>window.tell(a,'Première.',null,'Deuxième.',null),q)
  await until(page,['Première.'])
  await page.evaluate(()=>window.act('stop'))
  await page.evaluate(a=>window.tell(a,'Première.',null,'Deuxième.',null,'Troisième.',null),q)
  await until(page,['Première.'],'arrêt respecté jusqu’à la réponse')
  await page.evaluate(a=>window.answer(a,'Fin.'),q)
  await until(page,['Première.','réponse '+(q.id+5)])
  await page.close()

  page=await open({length:900})
  q=await page.evaluate(()=>window.ask())
  await page.evaluate(a=>window.tell(a,'Un.',null,'Deux.',null,'Trois.',null,'Quatre.',null,'Cinq.',null,'Six.',null),q)
  await until(page,['Quatre.'],'le retard est abandonné')
  await page.evaluate(()=>window.act('play'))
  await page.waitForTimeout(1200)
  assert.deepEqual(page.said,['Quatre.'],'la pause retient la suite')
  await page.evaluate(()=>window.act('play'))
  await until(page,['Quatre.','Cinq.','Six.'])
  await quiet(page)
  await page.close()

  page=await open({refuse:p=>Boolean(p.text)})
  q=await page.evaluate(()=>window.ask())
  await page.evaluate(a=>window.tell(a,'Un.',null,'Deux.',null),q)
  await page.evaluate(a=>window.answer(a,'Fin.'),q)
  await until(page,['Un.','réponse '+(q.id+5)],'une panne ne prive pas de la réponse')
  await page.close()
  console.log('Arrêt, pause, retard et panne de la voix vérifiés.')

  if(process.env.DESKTOP_EVIDENCE)for(const [name,look] of Object.entries({clair:{},sombre:{dark:true},mobile:{phone:true,dark:true}})){
    page=await open({...look,length:20000})
    q=await page.evaluate(()=>window.ask())
    await page.evaluate(a=>window.tell(a,'Je regarde d’abord ce que ta page affiche vraiment, avant de t’expliquer.',null,
      'Ta remarque est juste : plus rien de nouveau n’est entré dans la page depuis 4 h 08. Je l’ouvre sur l’autre Mac pour voir exactement les graphes que tu regardes.',null),q)
    await page.locator('.storyVoice .audioPlayer').waitFor()
    await page.waitForTimeout(900)
    await page.screenshot({path:join(process.env.DESKTOP_EVIDENCE,name+'.png')})
    await page.close()
  }
  assert.deepEqual(errors,[])
}finally{await browser.close()}
