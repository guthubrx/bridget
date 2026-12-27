// Une fenêtre réelle et un navigateur associé à un second service local.
// Tout le scénario utilise une base jetable et des valeurs aléatoires.
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {join} from 'node:path'
import {existsSync,mkdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {once} from 'node:events'
import {chromium} from 'playwright-core'
import {makeTlsCert,startHttpsFront,pairBrowser} from './portal-fixture.mjs'
import {windowTest,profile,dir} from './window.mjs'
import {stations} from './stations.mjs'
import {configuration} from '../main/connection.mjs'
import {setupVault} from './vault-lab.mjs'
import {sample,witness} from './vault-witness.mjs'
import {evidence} from './evidence.mjs'

const output=process.env.DESKTOP_EVIDENCE
const snapshot=async(p,id)=>{
  if(!output)return
  mkdirSync(output,{recursive:true})
  await p.evaluate(()=>document.fonts.ready)
  assert.ok(await p.evaluate(()=>![...document.querySelectorAll('input[type=password]')].some(n=>n.value)))
  await evidence(p,output,'screen-'+id)
}
const choose=(p,k)=>p.locator('[data-v="'+k+'"]').first().click()
const tool=(p,k)=>p.locator('#tools [data-act="'+k+'"]').click()
const wait=(p,selector)=>p.locator(selector).first().waitFor({state:'visible'})
async function paste(p,text,event='paste'){
  const inserted=await p.evaluate(([text,event])=>{
    const f=document.querySelector('#msg')
    f.focus()
    f.setSelectionRange(f.value.length,f.value.length)
    const data=new DataTransfer()
    data.setData('text/plain',text)
    const options={bubbles:true,cancelable:true}
    return f.dispatchEvent(event==='paste'?new ClipboardEvent(event,{...options,clipboardData:data}):new DragEvent(event,{...options,dataTransfer:data}))
  },[text,event])
  assert.equal(inserted,false)
  await wait(p,'.protectedToken')
  await wait(p,'.vaultDialog')
}
const submit=(p,id)=>p.locator('[data-form="'+id+'"] [type=submit]').click()

const cleanup=[]
const t={after:fn=>cleanup.push(fn)}
const [desk,relay]=await stations(t,['atelier','mobile'],{atelier:profile})
const front=await startHttpsFront(makeTlsCert(relay.dir),()=>relay.station.portal.address().port)
const origin='https://127.0.0.1:'+front.address().port
const base=origin+'/bureau/'
desk.config.label=relay.config.peers[0].label='Mac du bureau'
relay.config.label=desk.config.peers[0].label='Poste de calcul'
relay.config.portal={origin,port:0,requireSSO:true}
relay.config.tools=true
relay.config.initial=desk.id
writeFileSync(configuration(profile),JSON.stringify(desk.config),{mode:0o600})
const w=witness()
const key='s'+'k-'+sample(),check=[w.password,w.key,key]
let session,browser,page
const errors=[]
const bodySafe=text=>!check.some(v=>text?.includes(v)||text?.includes(Buffer.from(v).toString('base64')))
try{
  setupVault(t,desk,{owner:desk.id,users:[relay.id]})
  const home=setupVault(t,relay,{owner:desk.id},true)
  await desk.open()
  await relay.open()
  const s=desk.store
  const root=join(dir,'Atlas')
  mkdirSync(root)
  const project=s.project(root)
  const group=s.group(project.id,{name:'Exploitation'})
  const agent=s.agent(project.id,{kind:'local',name:'Suivi des livraisons',groupId:group.id})
  const f=s.newThread(agent.id,'Contrôle du service')
  s.message(f.id,'user','Vérifie que la mise à jour est terminée.')
  s.message(f.id,'assistant','La dernière vérification a réussi.\nLe compte temoin@example.org utilise 35 % du quota.\nFichier /tmp/rapport.txt')
  s.setPref('launch',{time:Date.now()})
  s.setPref('view',{thread:f.id,project:project.id})
  session=await windowTest()
  const p=session.page
  await session.app.evaluate(({dialog},file)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[file]})},w.file)
  await p.fill('#msg','Vérifie le service. /secret')
  await wait(p,'[data-form=unlock]')
  assert.equal(await p.inputValue('#msg'),'Vérifie le service. ')
  await snapshot(p,'coffre')
  await p.fill('[data-form=unlock] input',w.password)
  await submit(p,'unlock')
  await wait(p,'[data-v=entry]')
  await snapshot(p,'entrees')
  await choose(p,'entry')
  await p.selectOption('[name=target]',relay.id)
  await p.selectOption('[name=program]','controle')
  await submit(p,'use')
  await wait(p,'[data-v=apply]')
  await snapshot(p,'destination')
  assert.equal(existsSync(join(home,'total')),false)
  await choose(p,'apply')
  await wait(p,'.vaultSuccess')
  assert.ok((await p.textContent('.vaultSuccess')).includes('masquée'))
  await choose(p,'close')
  assert.equal(readFileSync(join(home,'total'),'utf8'),'x')
  await paste(p,'Authorization: Bearer '+key)
  await wait(p,'[data-v=save]')
  assert.ok(bodySafe(await p.inputValue('#msg')))
  await snapshot(p,'collage')
  await choose(p,'save')
  await p.fill('[name=titleEntry]','Accès aux rapports')
  await submit(p,'save')
  await choose(p,'apply')
  await wait(p,'.vaultSuccess')
  await choose(p,'close')
  await tool(p,'vault')
  await p.fill('[name=find]','Accès aux rapports')
  await wait(p,'[data-v=entry]:has-text("Accès aux rapports")')
  await p.keyboard.press('Escape')
  const original=await p.inputValue('#msg')
  await tool(p,'diffusion')
  await wait(p,'#diffusion')
  const visible=async()=>p.evaluate(()=>[...document.querySelectorAll('body *')].filter(el=>el.checkVisibility({visibilityProperty:true,opacityProperty:true})&&!el.closest('#diffusion')&&el.getBoundingClientRect().width>0).map(e=>e.id))
  assert.deepEqual(await visible(),['desktop'])
  await p.locator('[data-share=text]').click()
  assert.match(await p.textContent('#diffusion'),/dernière vérification/)
  assert.doesNotMatch(await p.textContent('.broadcastLog'),/example|quota|rapport|livraisons|@|35|\/tmp/i)
  await snapshot(p,'diffusion')
  await p.keyboard.press('Escape')
  assert.equal(await p.locator('#diffusion').isVisible(),true)
  await p.locator('[data-share=leave]').click()
  assert.equal(await p.inputValue('#msg'),original)
  browser=await chromium.launch({headless:true,...(process.env.CHROME_BIN?{executablePath:process.env.CHROME_BIN}:{})})
  const paired=await pairBrowser(browser,{station:relay.station,base,principal:randomUUID()})
  await paired.page.close()
  page=await paired.context.newPage()
  page.setDefaultTimeout(11000)
  page.on('pageerror',()=>errors.push('Erreur du navigateur'))
  page.on('request',req=>{if(!bodySafe(req.postData()||''))errors.push('Texte brut dans un envoi')})
  await page.setViewportSize({width:390,height:844})
  await page.goto(base+'#fil='+f.id+'&poste='+desk.id)
  await wait(page,'#msg')
  for(const width of [320,375,430,390]){
    await page.setViewportSize({width,height:844})
    const accessible=await page.evaluate(()=>['findMessages','diffusion','mobileComposerTools','mobileWork'].every(act=>{
      const control=document.querySelector('#tools [data-act="'+act+'"]')
      if(!control)return false
      const b=control.getBoundingClientRect()
      return b.left>=0&&b.width>0&&b.right<=innerWidth&&control.contains(document.elementFromPoint(b.left+b.width/2,b.top+b.height/2))
    }))
    assert.ok(accessible,'Commandes inaccessibles à '+width+' pixels')
  }
  await snapshot(page,'lien-mobile')
  await paste(page,key,'drop')
  await wait(page,'[data-v=join]')
  assert.equal(await page.locator('[data-form=unlock]').count(),0)
  await snapshot(page,'navigateur')
  await choose(page,'join')
  await wait(page,'.vaultPair')
  await tool(p,'vault')
  await wait(p,'.vaultReview code')
  assert.equal(await page.textContent('.vaultPair'),await p.textContent('.vaultReview code'))
  await choose(p,'approve')
  await wait(page,'[data-v=use]')
  await snapshot(page,'cle-mobile')
  await choose(page,'use')
  await page.selectOption('[name=target]',relay.id)
  await page.selectOption('[name=program]','controle')
  await submit(page,'use')
  await wait(page,'.vaultPair')
  assert.equal(await page.locator('[data-v=apply]').count(),0)
  await wait(p,'[data-v=approve]')
  const review=await p.textContent('.vaultReview')
  assert.match(review,/Contrôle du service/)
  assert.match(review,/Suivi des livraisons/)
  await snapshot(p,'accord')
  await choose(p,'approve')
  await choose(page,'apply')
  await wait(page,'.vaultSuccess')
  await choose(page,'close')
  assert.equal(readFileSync(join(home,'total'),'utf8'),'xx')
  await page.setViewportSize({width:320,height:600})
  const headerState=await page.evaluate(async()=>{
    const {state}=await import(new URL('ui.mjs',location.href).href)
    const {header}=await import(new URL('navigation.mjs',location.href).href)
    const {f,screen,screenTitle}=state
    try{
      const visible=selector=>{
        const el=document.querySelector(selector)
        if(!el)return false
        const rect=el.getBoundingClientRect()
        return rect.width>0&&rect.left>=0&&rect.right<=innerWidth&&el.contains(document.elementFromPoint(rect.left+rect.width/2,rect.top+rect.height/2))
      }
      state.f=null
      header()
      const project=['#mobileMenuBtn','#tools .shareTool','#tools .vaultLock'].every(visible)
        &&(visible('#tools .vaultTool')||visible('#tools .moreWork'))
      state.screen='usage'
      state.screenTitle='Consommation'
      header()
      const overview=['#mobileMenuBtn','#tools .shareTool','#tools .vaultLock','#tools .vaultTool','#tools .workBack'].every(visible)
      return {project,overview}
    }finally{Object.assign(state,{f,screen,screenTitle});header()}
  })
  assert.deepEqual(headerState,{project:true,overview:true})
  await page.setViewportSize({width:390,height:844})
  await choose(p,'lock')
  await tool(page,'diffusion')
  await wait(page,'#diffusion')
  await snapshot(page,'diffusion-mobile')
  await page.reload()
  await wait(page,'#diffusion')
  assert.ok(!(await page.textContent('#diffusion')).includes('Vérifie que'))
  await page.locator('[data-share=leave]').click()
  await wait(page,'#msg')
  await tool(p,'vault')
  await wait(p,'[data-form=unlock]')
  await choose(p,'temporary')
  await wait(p,'[data-v=new]')
  // Simuler un rechargement sans coopération de la page qui disparaît.
  await p.evaluate(()=>window.addEventListener('pagehide',e=>e.stopImmediatePropagation(),true))
  await p.reload()
  await wait(p,'#msg')
  await tool(p,'vault')
  await wait(p,'[data-form=unlock]')
  // Un accès ponctuel ne vaut jamais autorisation durable.
  await p.fill('[data-form=unlock] input',w.password)
  await submit(p,'unlock')
  await wait(p,'[data-v=entry]')
  await page.setViewportSize({width:1240,height:710})
  await tool(page,'vault')
  await wait(page,'[data-v=enroll]')
  assert.equal(await page.locator('[data-form=webUnlock]').count(),0)
  await choose(page,'enroll')
  await wait(page,'.vaultPair')
  await wait(p,'[data-v=remember]')
  assert.equal(await page.textContent('.vaultPair'),await p.textContent('.vaultReview code'))
  await snapshot(p,'autorisation')
  await choose(p,'remember')
  await wait(p,'[data-v=revoke]')
  await wait(page,'[data-v=match]')
  await choose(page,'match')
  await wait(page,'[data-v=reconnect]')
  await choose(p,'lock')
  await page.reload()
  await wait(page,'#msg')
  await tool(page,'vault')
  await wait(page,'[data-form=webUnlock]')
  await snapshot(page,'ouverture-web')
  await page.fill('[data-form=webUnlock] input',w.password)
  await submit(page,'webUnlock')
  await wait(page,'[data-v=entry]')
  await choose(page,'entry')
  await page.selectOption('[name=target]',relay.id)
  await page.selectOption('[name=program]','controle')
  await submit(page,'use')
  await wait(page,'[data-v=apply]')
  assert.equal(readFileSync(join(home,'total'),'utf8'),'xx')
  await choose(page,'apply')
  await wait(page,'.vaultSuccess')
  assert.equal(readFileSync(join(home,'total'),'utf8'),'xxx')
  await choose(page,'close')
  await tool(p,'vault')
  await wait(p,'[data-v=revoke]')
  await choose(p,'revoke')
  await p.locator('[data-v=revoke]').waitFor({state:'detached'})
  await page.reload()
  await wait(page,'#msg')
  await tool(page,'vault')
  await wait(page,'[data-v=enroll]')
  assert.equal(await page.locator('[data-form=webUnlock]').count(),0)
  for(const node of [desk,relay]){
    for(const n of ['desktop.db','desktop.db-wal','desktop.db-shm']){
      const path=join(node.dir,n)
      if(existsSync(path))assert.ok(check.every(v=>!readFileSync(path).includes(v)))
    }
  }
  assert.equal(desk.store.one('select count(*) n from messages where thread=?',f.id).n,2)
  for(const win of [page,p]){
    const state=await win.evaluate(()=>JSON.stringify([localStorage,sessionStorage,document.documentElement.outerHTML]))
    assert.ok(bodySafe(state))
  }
  assert.deepEqual(errors,[])
  assert.deepEqual(session.errors,[])
  console.log('Coffre, enregistrement et remise uniques, deux services, appareil associé, mobile, diffusion et verrouillage vérifiés.')
}finally{
  await browser?.close()
  await session?.app.close()
  front.close()
  front.closeAllConnections()
  if(front.listening)await once(front,'close')
  for(const fn of cleanup)await fn()
  w.clean()
  rmSync(dir,{recursive:true,force:true})
}
