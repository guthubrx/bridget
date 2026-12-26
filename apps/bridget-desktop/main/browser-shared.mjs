import { existsSync,readdirSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { exitFilter,restrict,publicUrl } from './browser-network.mjs'
import { cleanReport,eventReport } from '../renderer/browser-info.mjs'

const dimension=(size,min,max)=>Number.isInteger(size)?Math.max(min,Math.min(max,size)):max
const check=(ok,message='Le contrôle a changé. Vérifiez qui a la main sur cette page.')=>{if(!ok)throw Error(message)}
const buttons=new Set(['left','middle','right'])
const keys=/^(?:(?:Shift|Control|Alt|Meta)\+){0,3}(?:Arrow(?:Up|Right|Down|Left)|PageUp|PageDown|Home|End|Backspace|Tab|Space|Enter|Escape|Delete|Insert|[a-zA-Z0-9])$/
const finite=(n,limit,low=0)=>Number.isFinite(n)&&n>=low&&n<limit

function browserPath(){
  if(process.platform==='darwin'){
    const mac='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
    if(existsSync(mac))return mac
  }
  for(const path of ['/opt/google/chrome/chrome','/usr/bin/chromium','/usr/bin/chromium-browser'])if(existsSync(path))return path
  const root=join(homedir(),'.cache/ms-playwright')
  if(existsSync(root))for(const name of readdirSync(root).sort((a,b)=>b.localeCompare(a,'en',{numeric:true}))){
    if(!/^chromium_headless_shell-\d+$/.test(name))continue
    const path=join(root,name,'chrome-headless-shell-linux64/chrome-headless-shell')
    if(existsSync(path))return path
  }
}

// Ce garde est installé avant la première application, y compris dans les cadres.
// Une saisie réservée requiert une action humaine dans le document courant.
function protectFields(pass){
  const roots=new WeakMap()
  const get=roots.get.bind(roots),set=roots.set.bind(roots)
  const method=fn=>Function.prototype.call.bind(fn)
  const original=method(Element.prototype.attachShadow)
  const child=method(Object.getOwnPropertyDescriptor(Element.prototype,'shadowRoot').get)
  const match=method(Element.prototype.matches)
  const scan=type=>({
    query:method(type.prototype.querySelector),all:method(type.prototype.querySelectorAll),
    focus:method(Object.getOwnPropertyDescriptor(type.prototype,'activeElement').get)
  })
  const doc=scan(Document),sub=scan(ShadowRoot)
  Element.prototype.attachShadow=function(options){
    const root=original(this,options)
    set(this,root)
    return root
  }
  const sensitive='input[type="password" i],[autocomplete*="password" i],[autocomplete*="one-time-code" i],[autocomplete*="cc-" i],'+
    'input[name*="password" i],input[id*="password" i],input[name="cvc" i],input[name="cvv" i]'
  const privateArea=root=>{
    const {query,all,focus:active}=root===document?doc:sub
    if(query(root,sensitive))return true
    const focus=active(root)
    if(focus&&match(focus,'iframe,frame,object,embed'))return true
    const elements=all(root,'*')
    for(let i=0;i<elements.length;i++){
      const element=elements[i]
      const shadow=get(element)||child(element)
      if(shadow&&privateArea(shadow))return true
    }
    // Un composant déclaratif fermé ne rend pas sa cible de saisie observable.
    return focus&&focus.localName.includes('-')&&!child(focus)&&!get(focus)
  }
  let until=0
  const now=performance.now.bind(performance),hasFocus=document.hasFocus.bind(document)
  Object.defineProperty(window,'__bridgetInspectFields',{value:(proof,manual)=>{
    if(proof!==pass)return false
    until=manual&&hasFocus()?now()+1400:0
    return !privateArea(document)
  }})
  for(const name of ['keydown','keypress','beforeinput','paste','drop'])addEventListener(name,event=>{
    if(now()>=until&&privateArea(document)){
      event.preventDefault()
      event.stopImmediatePropagation()
    }
  },true)
}

export class Controller{
  epoch=1
  serial=0
  driver=null
  current=null
  closing=false
  closed=false
  invalidate(){
    if(this.closed)return
    this.closed=this.closing=true
    this.driver=null
    this.epoch++
  }
  async grant(expected,next=null){
    check(!this.closing&&expected===this.epoch)
    this.closing=true
    // Le retrait prend effet avant l'attente. La main n'est accordée à
    // personne tant que le dernier geste admis n'a pas rendu son résultat.
    this.epoch++
    this.driver=null
    this.serial=0
    await this.current?.catch(()=>{})
    check(!this.closed)
    this.driver=next
    this.closing=false
    return this.epoch
  }
  async run(actor,{epoch,serial},callback){
    const verify=()=>check(!this.closing&&actor===this.driver&&this.epoch===epoch)
    verify()
    check(!this.current&&serial===this.serial+1,'Geste déjà reçu, hors ordre ou en cours. Vérifiez l’état de la page.')
    this.serial=serial
    let timer
    const abort=new Promise((_,reject)=>{
      timer=setTimeout(()=>{
        this.invalidate()
        this.onTimeout?.()
        reject(Error('Page figée. Le navigateur a été fermé sans répéter le geste. Rouvrez l’application.'))
      },this.deadline??(actor?4000:8000))
    })
    const work=this.current=Promise.race([Promise.resolve().then(()=>{verify();return callback(verify)}),abort])
    try{
      const data=await work
      verify()
      return data
    }finally{clearTimeout(timer);this.current=null}
  }
}

export class SharedPage{
  controller=new Controller()
  image=0
  frame=''
  errors=[]
  closed=false
  pending=false
  constructor({local,banned=[],viewport}){
    // Dimensions fixes pour la durée de la page. Ni le panneau de diagnostic
    // ni le clavier ne doivent déplacer une cible entre lecture et clic.
    this.width=dimension(viewport?.width,320,1280)
    this.height=dimension(viewport?.height,240,800)
    this.local=local
    this.banned=banned
    this.pass=randomUUID()
    this.controller.onTimeout=()=>this.close()
  }
  async open(url){
    const {width,height}=this
    const target=this.local?this.local.origin+url:publicUrl(url,this.banned).href
    this.filter=await exitFilter(!this.local,this.banned)
    try{
      const {chromium}=await import('./vendor/playwright-core/index.mjs')
      check(!this.closed)
      this.browser=await chromium.launch({
        headless:true,chromiumSandbox:true,executablePath:browserPath(),timeout:16000,
        proxy:this.filter.settings,downloadsPath:undefined,
        env:{HOME:homedir(),PATH:'/usr/bin:/bin:/usr/sbin:/sbin',LANG:'en_US.UTF-8'},
        args:['--disable-quic','--disable-extensions','--disable-background-networking',
          '--force-webrtc-ip-handling-policy=disable_non_proxied_udp','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']
      })
      if(this.closed){await this.browser.close();throw Error()}
      const context=await this.browser.newContext({viewport:{width,height},locale:'fr-FR',serviceWorkers:'block',
        permissions:[],acceptDownloads:false,ignoreHTTPSErrors:false})
      await restrict(context,this.local,this.banned)
      await context.addInitScript(()=>{
        for(const k of ['RTCPeerConnection','webkitRTCPeerConnection','WebTransport'])
          try{Object.defineProperty(window,k,{value:undefined,writable:false,configurable:false})}catch{}
      })
      await context.addInitScript(protectFields,this.pass)
      const page=this.page=await context.newPage()
      page.setDefaultTimeout(3000)
      context.on('page',p=>{if(p!==page)p.close().catch(()=>{})})
      page.on('close',()=>{this.offline=true})
      page.on('crash',()=>{this.offline=true})
      page.on('dialog',d=>d.dismiss().catch(()=>{}))
      page.on('console',message=>{if(message.type()==='error')this.note('console',message.text())})
      page.on('pageerror',error=>this.note('error',error.message))
      page.on('requestfailed',req=>this.note('network','Échec '+req.method()+' '+req.url()))
      page.on('response',res=>{if(res.status()>=400)this.note('network',res.status()+' '+res.url())})
      const cdp=this.cdp=await context.newCDPSession(page)
      cdp.on('Page.screencastFrame',({data,sessionId})=>{
        if(!this.closed&&data.length<=2500000){this.frame=data;this.image++}
        cdp.send('Page.screencastFrameAck',{sessionId}).catch(()=>{})
      })
      await cdp.send('Page.startScreencast',{format:'jpeg',quality:78,maxWidth:width,maxHeight:height,everyNthFrame:1})
      await page.goto(target,{waitUntil:this.local?'domcontentloaded':'commit',timeout:15000})
      if(!this.frame){
        this.frame=(await page.screenshot({type:'jpeg',quality:78,timeout:4000})).toString('base64')
        this.image++
      }
      return this.state()
    }catch{
      const launched=!!this.browser
      await this.close()
      throw Error(launched?'Page inaccessible. Vérifiez l’adresse, la disponibilité de l’application et le réseau du poste.':
        'Le navigateur isolé ne démarre pas sur ce poste. Vérifiez l’installation de Chrome ou de Chromium et son isolation système.')
    }
  }
  note(kind,text){
    if(this.closed||this.privateInput||!this.local)return
    const line=eventReport(kind,text)
    if(this.errors.at(-1)!==line)this.errors=this.errors.slice(-11).concat(line)
  }
  state(since){
    check(!this.closed&&!this.offline,'Le navigateur s’est fermé sur le poste. Rouvrez l’application.')
    const {width,height}=this
    const {epoch,serial,driver,closing}=this.controller
    let site
    try{site=new URL(this.page.url()).origin}catch{site=''}
    return {image:this.image,...(since===this.image?{}:{frame:this.frame}),width,height,site,
      errors:this.errors,epoch,serial,transition:closing,agent:!!driver,moving:!!this.controller.current,blocked:!!this.blocked}
  }
  async change({epoch,agent}){
    if(agent)check(!this.controller.driver&&/^[a-f0-9-]{36}$/i.test(agent),'Choisissez un agent connecté au Bureau.')
    await this.controller.grant(epoch,agent||null)
    check(!this.closed)
    this.blocked=false
    this.command=agent?randomUUID():null
    return {...this.state(),command:this.command}
  }
  async perform(actor,action,present=()=>true){
    const {page,pass}=this
    if(actor)check(typeof actor==='string'&&actor===this.controller.driver&&action.command===this.command)
    else check(actor===null)
    return this.controller.run(actor,action,async current=>{
      const verify=()=>{current();check(present())}
      const {kind,x,y,key,text,button='left',dx=0,dy=0}=action
      const manual=!actor&&(kind==='text'||kind==='key')
      const privateMessage='Cette page demande une intervention privée. Rendez la main.'
      const permit=ok=>{
        if(!ok)this.blocked=true
        check(!this.blocked,privateMessage)
      }
      if(actor){
        const safe=await page.evaluate(pass=>window.__bridgetInspectFields(pass,false),pass).catch(()=>false)
        verify()
        permit(safe)
      }else if(manual){
        // Chaque cadre est un document distinct, y compris si l'origine diffère.
        // Seuls le cadre ciblé et ses parents ont le focus du clavier.
        const frames=page.frames()
        check(frames.length<=64,'Trop de cadres pour confirmer la saisie. Ouvrez la page de connexion seule.')
        const results=await Promise.all(frames.map(frame=>frame.evaluate(pass=>
          window.__bridgetInspectFields(pass,true),pass).catch(()=>null)))
        verify()
        if(!results.every(Boolean))this.privateInput=true
        check(!results.includes(null),'La page a changé pendant la saisie. Vérifiez le champ avant de continuer.')
      }
      if(actor&&kind==='read'){
        const rows=await page.evaluate(pass=>{
          if(!window.__bridgetInspectFields(pass,false))return null
          return Array.from(document.querySelectorAll('h1,h2,button,a[href],label,input:not([type=hidden]),[role=button]'))
            .map(e=>{
              const r=e.getBoundingClientRect()
              const x=Math.floor(r.x+r.width/2),y=Math.floor(r.y+r.height/2)
              if(e.matches(':disabled,[aria-disabled=true]')||!r.width||!r.height||x<0||x>=innerWidth||y<0||y>=innerHeight||
                !e.contains(document.elementFromPoint(x,y)))return null
              return {name:(e.getAttribute('aria-label')||e.placeholder||e.innerText||e.tagName).slice(0,140),x,y}
            }).filter(Boolean).slice(0,60)
        },pass).catch(()=>null)
        verify()
        permit(Array.isArray(rows))
        return rows.map(({x,y,name})=>({x,y,name:cleanReport(name)}))
      }
      if(['move','click','wheel'].includes(kind))check(finite(x,this.width)&&finite(y,this.height)&&buttons.has(button))
      verify()
      try{
        if(kind==='click')await page.mouse.click(x,y,{button})
        else if(kind==='move')await page.mouse.move(x,y)
        else if(kind==='wheel'&&finite(dx,3000,-3000)&&finite(dy,3000,-3000)){
          await page.mouse.move(x,y)
          verify()
          await page.mouse.wheel(dx,dy)
        }else if(kind==='text'&&typeof text==='string'&&text.length<=2000){
          await page.keyboard.insertText(text)
        }else if(kind==='key'&&typeof key==='string'&&keys.test(key)&&(!actor||!/(Control|Alt|Meta)\+/.test(key))){
          await page.keyboard.press(key)
        }else if(!actor&&['reload','forward','back'].includes(kind)){
          await page[{reload:'reload',forward:'goForward',back:'goBack'}[kind]]({waitUntil:'commit',timeout:6000})
        }else throw Error()
        return true
      }catch{throw Error('Interaction non confirmée. Relisez la page ou reprenez la main avant de continuer.')}
    })
  }
  async close(){
    if(this.closed)return
    this.closed=true
    this.command=null
    this.frame=''
    this.errors=[]
    this.controller.invalidate()
    this.filter?.close()
    await this.browser?.close().catch(()=>{})
  }
}
