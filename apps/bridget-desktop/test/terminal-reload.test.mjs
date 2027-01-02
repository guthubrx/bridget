import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {terminalCache} from '../renderer/read-cache.mjs'
import {chromium} from 'playwright-core'

test('un rechargement du terminal reprend uniquement la suite après validation du poste',async t=>{
  const browser=await chromium.launch({headless:true,...(process.env.CHROME_BIN?{executablePath:process.env.CHROME_BIN}:{})})
  t.after(()=>browser.close())
  const page=await browser.newPage()
  const calls=[]
  let mode='normal'
  const delayed=Promise.withResolvers(),reply=Promise.withResolvers()
  await page.route('https://bureau.test/**',route=>{
    const file=new URL(route.request().url()).pathname
    if(file==='/')return route.fulfill({contentType:'text/html',body:'<details open data-contact="a"><summary>Fil</summary><div class="contactBody"></div></details>'})
    return route.fulfill({contentType:'text/javascript',body:readFileSync(new URL('../renderer'+file,import.meta.url))})
  })
  await page.exposeFunction('requestPage',async q=>{
    calls.push(q.from||1)
    if(mode==='delayed'){delayed.resolve();await reply.promise}
    if(mode==='expired'&&q.cursor==='suite88')throw Error('La source de cet historique a changé. Rouvrez la fiche.')
    if(mode==='denied')throw Error('Accès refusé')
    if(mode==='revoked')return {unavailable:true,events:[]}
    const seq=q.from||1
    return {live:true,sourceId:'session',state:'working',more:seq<85,cursor:'suite'+seq,next:seq+1,
      earlier:seq===1?'avant':undefined,events:[{type:'note',seq,text:(mode==='expired'?'Nouveau ':'Point ')+seq+'!'}]}
  })
  const load=async(owner='lecteur',preload=false)=>{
    calls.length=0
    await page.goto('https://bureau.test/')
    await page.evaluate(async ([owner,preload])=>{
      const {mountContactHistory}=await import('/contact-history.mjs')
      const cache=await import('/read-cache.mjs')
      const panel=document.querySelector('details')
      const timeout=window.setTimeout
      window.setTimeout=(fn,ms,...args)=>ms===2500?(window.refresh=fn,1):timeout(fn,ms,...args)
      window.renders=0
      const agent={id:'a',address:'adresse',project:'p',kind:'contact'}
      const mark=preload&&await cache.terminalResume(owner,'Mac','fil',agent)
      if(preload&&(!mark||Object.keys(mark).sort().join()!=='cursor,from'))throw Error('Repère incomplet')
      mountContactHistory(panel,agent,false,()=>true,{
        terminalPage:mark?{...await window.requestPage(mark),resumeFrom:mark.from}:undefined,
        api:{subagents:async q=>{
          if(window.interrupted)throw Object.assign(Error('Coupure'),{code:'desktop_read_unavailable'})
          return window.requestPage(q)
        }},
        post:()=>({id:'Mac'}),esc:s=>s,note:s=>s,wirePublic(){window.renders++},
        terminalCache:cache.terminalCache(owner,'Mac',{id:'fil'}),
        publishedSteps:rows=>rows.map(r=>r.text).join(' ')
      })
    },[owner,preload])
  }
  const body=page.locator('.contactBody')
  const visible=text=>body.getByText(text).first().waitFor({timeout:4000})
  await load()
  await visible('Point 85!')
  assert.equal(calls.length,85)
  assert.ok(await page.evaluate(()=>window.renders<85),'regrouper les rafales')
  mode='delayed'
  await load()
  await visible('Lecture de l’historique')
  await delayed.promise
  assert.doesNotMatch(await body.innerText(),/Point /)
  mode='normal'
  reply.resolve()
  await visible('Point 86!')
  assert.deepEqual(calls,[86])
  assert.equal((await body.innerText()).match(/Point /g).length,86)
  assert.equal(await body.locator('.contactEarlier').count(),1)
  await page.evaluate(()=>{window.interrupted=true;window.refresh()})
  await visible('Reconnexion')
  await page.evaluate(()=>{window.interrupted=false;window.dispatchEvent(new Event('online'))})
  await visible('Point 87!')
  assert.deepEqual(calls,[86,87])
  assert.equal((await body.innerText()).match(/Point /g).length,87)
  await load('lecteur',true)
  await visible('Point 88!')
  assert.deepEqual(calls,[88])
  assert.equal((await body.innerText()).match(/Point /g).length,88)
  await load('autre')
  await visible('Point 85!')
  assert.equal(calls[0],1)
  mode='expired'
  await load()
  await visible('Nouveau 85!')
  assert.equal(calls.length,86)
  assert.deepEqual(calls.slice(0,2),[89,1])
  assert.doesNotMatch(await body.innerText(),/Point /)
  mode='revoked'
  await page.locator('summary').click()
  await page.locator('summary').click()
  await visible('Aucun historique')
  assert.doesNotMatch(await body.innerText(),/Point |Nouveau/)
  mode='normal'
  await load()
  await visible('Point 85!')
  assert.equal(calls[0],1)
  mode='denied'
  await page.evaluate(()=>window.refresh())
  await visible('Lecture interrompue')
  assert.doesNotMatch(await body.innerText(),/Point /)
  assert.equal(calls.at(-1),86)
})

test('les conversations protégées et les postes sans propriétaire ne conservent pas le terminal',()=>{
  assert.equal(terminalCache(null,'Mac',{id:'fil'}),null)
  for(const key of ['archived','offline','silenioProtected','silenioActiveHandle']){
    assert.equal(terminalCache('lecteur','Mac',{id:'fil',[key]:true}),null)
  }
})

test('le terminal et les messages du Bureau partagent le fil, les rappels et le retour depuis un passage',async t=>{
  const browser=await chromium.launch({headless:true,...(process.env.CHROME_BIN?{executablePath:process.env.CHROME_BIN}:{})})
  t.after(()=>browser.close())
  const page=await browser.newPage()
  await page.setContent('<main class="feed"><div class="transcript">'+
    '<section class="contactHistory" data-contact="a"><div class="contactBody"></div></section>'+
    '<article data-message="56">Message direct</article><div class="terminalTurn terminalSlot" data-terminal-after="300"></div>'+
    '</div></main>')
  await page.addStyleTag({content:readFileSync(new URL('../renderer/conversation.css',import.meta.url),'utf8')})
  const src=readFileSync(new URL('../renderer/contact-history.mjs',import.meta.url)).toString('base64')
  await page.evaluate(async src=>{
    const {mountContactHistory}=await import('data:text/javascript;base64,'+src)
    const panel=document.querySelector('section')
    const evt=(type,seq,text)=>({type,seq,time:100*seq,text})
    const first={live:true,next:6,cursor:'six',earlier:'début',state:'working',sourceId:'session',
      events:[evt('question',2,'Même question'),evt('note',4,'Après la demande'),
        {...evt('tool',5,'Vérifier le plan'),detailRef:'opération'}]}
    window.requests=[]
    window.saved=[]
    window.follow=()=>panel.dispatchEvent(new Event('terminal-refresh'))
    window.search=(sourceId='session')=>panel.dispatchEvent(new CustomEvent('terminal-search',{detail:{
      page:{live:true,next:2,sourceId,events:[evt('question',1,'Résultat de recherche')]},seq:1}}))
    window.mount=(initial=first)=>mountContactHistory(panel,{id:'a',address:'session',project:'p'},false,()=>true,{
      terminalPage:initial,
      terminalCache:{scope:'ici',async read(){window.requests.push('cache')},save(source,row){window.saved.push(row.from)},clear(){window.cleared=true}},
      api:{subagents:async q=>{
        window.requests.push(q.cursor)
        if(window.denied)return {unavailable:true,events:[]}
        if(q.cursor==='début')return {next:2,events:[evt('question',1,'Même question')]}
        return {live:true,state:'idle',sourceId:'session',cursor:'sept',next:7,events:[evt('note',6,'Résultat confirmé')]}
      }},
      post:()=>({id:'Mac'}),esc:s=>s,note:s=>s,userProse:s=>s,messageTime:()=>'',wirePublic(){},
      publishedSteps:rows=>rows.map(r=>r.detailRef?'<details data-public-ref="opération"><summary>'+r.text+'</summary>Fichier</details>':'<p>'+r.text+'</p>').join('')
    })
    window.mount()
    window.mount()
    window.immediate=panel.innerText
  },src)
  const feed=page.locator('.feed')
  assert.match(await page.evaluate(()=>window.immediate),/Même question/)
  assert.deepEqual(await page.evaluate(()=>window.requests),[])
  assert.match(await feed.innerText(),/Même question[\s\S]*Message direct[\s\S]*Après la demande[\s\S]*Vérifier le plan[\s\S]*En cours/)
  assert.doesNotMatch(await feed.innerText(),/Lecture seule|Historique de l’agent/)
  await feed.locator('summary').click()
  await feed.getByText('Échanges précédents').click()
  assert.equal((await feed.innerText()).match(/Même question/g)?.length,2)
  await page.evaluate(()=>window.follow())
  await feed.getByText('Résultat confirmé').waitFor({timeout:2000})
  assert.equal(await feed.locator('details[open]').count(),1)
  assert.equal((await feed.innerText()).match(/Après la demande/g)?.length,1)
  assert.deepEqual(await page.evaluate(()=>window.requests),['début','six'])
  await page.evaluate(()=>window.search('autre'))
  assert.equal(await feed.locator('.terminalSearch').count(),0)
  await page.evaluate(()=>window.search())
  assert.match(await feed.innerText(),/Résultat de recherche/)
  assert.doesNotMatch(await feed.innerText(),/Même question|Message direct/)
  await feed.getByText('Revenir au fil').click()
  assert.deepEqual(await page.evaluate(()=>window.saved),[6,7])
  assert.match(await feed.innerText(),/Résultat confirmé/)
  await page.evaluate(()=>{window.denied=true;window.follow()})
  await feed.getByText('Aucun historique',{exact:false}).waitFor({timeout:2000})
  assert.equal(await page.evaluate(()=>window.cleared),true)
  await page.evaluate(()=>window.search())
  assert.equal(await feed.locator('.terminalSearch').count(),0)
  assert.doesNotMatch(await feed.innerText(),/Même question|Après la demande|Résultat confirmé|Vérifier le plan/)
  assert.match(await feed.innerText(),/Message direct/)
  // Le défilement vers le haut ne charge qu'une question antérieure et ne
  // dépend ni du suivi de l'activité ni d'un clic.
  await page.evaluate(async()=>{
    window.denied=false
    const host=document.querySelector('.feed')
    host.style.cssText='height:72px;overflow:auto'
    window.mount({live:true,sourceId:'session',state:'idle',cursor:'six',next:6,earlier:'début',events:[
      {type:'question',text:'Question récente',seq:4,time:400},
      {type:'note',text:'Résultat '.repeat(400),seq:5,time:500}]})
    host.scrollTop=host.scrollHeight
    await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))
    host.scrollTop=0
  })
  await feed.getByText('Même question').waitFor({timeout:2000})
  assert.deepEqual(await page.evaluate(()=>window.requests),['début','six','sept','début'])
  await page.evaluate(()=>window.mount({live:true,sourceId:'nouvelle',cursor:'autre',next:2,events:[
    {type:'question',text:'Autre session',seq:1,time:100}]}))
  assert.doesNotMatch(await feed.innerText(),/Question récente|Même question|Résultat/)
  assert.match(await feed.innerText(),/Autre session/)
  await page.evaluate(()=>window.follow())
  await feed.getByText('Aucun historique',{exact:false}).waitFor({timeout:2000})
  assert.doesNotMatch(await feed.innerText(),/Autre session|Résultat confirmé/)
  await page.evaluate(()=>window.mount({closed:true,question:'Mission vérifiée',events:[],answer:'Travail achevé'}))
  assert.match(await feed.innerText(),/Mission terminée[\s\S]*Mission vérifiée[\s\S]*Travail achevé/)
})

test('384 le cache existant conserve les fils récents, limite chaque poste et purge après une mise à niveau bloquée',async t=>{
  const browser=await chromium.launch({headless:true,...(process.env.CHROME_BIN?{executablePath:process.env.CHROME_BIN}:{})})
  t.after(()=>browser.close())
  const page=await browser.newPage()
  await page.route('https://bureau.test/**',r=>r.fulfill(r.request().url().endsWith('/')?
    {body:'<p>Test</p>',contentType:'text/html'}:
    {body:readFileSync(new URL('../renderer/read-cache.mjs',import.meta.url)),contentType:'text/javascript'}))
  for(const purge of [false,true]){
    await page.goto(purge?'https://bureau.test/ancien/':'https://bureau.test/')
    const data=await page.evaluate(async purge=>{
      const req=q=>new Promise((resolve,reject)=>{q.onsuccess=()=>resolve(q.result);q.onerror=()=>reject(q.error)})
      const name='bridget-bureau-cache-v1'
      await req(indexedDB.deleteDatabase(name))
      const q=indexedDB.open(name,1)
      q.onupgradeneeded=()=>{
        q.result.createObjectStore('trees',{keyPath:'key'})
        q.result.createObjectStore('threads',{keyPath:'key'}).createIndex('by_scope','scope')
      }
      const db=await req(q)
      const table=db.transaction('threads','readwrite').objectStore('threads')
      await req(table.put({key:'moi:ici:ancien',scope:'moi:ici',savedAt:Date.now(),data:{id:'ancien'}}))
      const m=await import('/cache.mjs')
      if(purge)await m.purgeReadCache()
      db.close()
      const current=await req(indexedDB.open(name))
      current.close()
      const found=(await m.readCachedThread('moi','ici','ancien'))?.id
      await m.writeCachedThread('moi','ailleurs',{id:'ancien'})
      for(let i=0;i<22;i++)await m.writeCachedThread('moi','ici',{id:String(i)})
      const counts=await req(indexedDB.open(name))
      const index=counts.transaction('threads').objectStore('threads').index('by_scope')
      const count=await req(index.count('moi:ici'))
      counts.close()
      return [found||null,count,(await m.readCachedThread('moi','ici','21'))?.id,
        (await m.readCachedThread('moi','ailleurs','ancien'))?.id]
    },purge)
    assert.deepEqual(data,[purge?null:'ancien',20,'21','ancien'])
  }
})

test('retour immédiat sur le même onglet tant que la vue active reste autorisée',async t=>{
  const browser=await chromium.launch({headless:true,...(process.env.CHROME_BIN?{executablePath:process.env.CHROME_BIN}:{})})
  t.after(()=>browser.close())
  const page=await browser.newPage()
  const src=readFileSync(new URL('../renderer/contact-history.mjs',import.meta.url)).toString('base64')
  await page.setContent('<main class="feed"><section data-contact="a"><div class="contactBody"></div></section></main>')
  const times=await page.evaluate(async src=>{
    const {mountContactHistory}=await import('data:text/javascript;base64,'+src)
    const panel=document.querySelector('section'),host=panel.parentElement
    let release
    const tools={threadId:'fil',generation:3,post:()=>({id:'Mac'}),terminalCache:{scope:'ici',save(){},clear(){}},
      api:{subagents:()=>new Promise(resolve=>{release=resolve})},note:t=>t,esc:t=>t,wirePublic(){},publishedSteps:rows=>rows.map(r=>r.text).join(' ')}
    const mount=extra=>mountContactHistory(panel,{id:'a',address:'session',project:'p'},false,()=>true,{...tools,...extra})
    mount({terminalPage:{live:true,next:2,cursor:'ici',sourceId:'session',events:[{type:'note',seq:1,text:'Dernière réponse'}]}})
    const elapsed=[]
    for(let i=0;i<20;i++){
      panel.remove()
      await new Promise(resolve=>requestAnimationFrame(resolve))
      const start=performance.now()
      host.append(panel)
      mount({retained:true})
      if(!panel.innerText.includes('Dernière réponse'))throw Error('fil vide au retour')
      await new Promise(resolve=>requestAnimationFrame(resolve))
      elapsed.push(performance.now()-start)
      release({live:true,sourceId:'session',cursor:'ici',next:2,events:[]})
      await new Promise(resolve=>setTimeout(resolve,0))
    }
    panel.remove()
    await new Promise(resolve=>requestAnimationFrame(resolve))
    host.append(panel)
    mount({retained:false})
    if(panel.innerText.includes('Dernière réponse'))throw Error('contenu sans autorisation courante')
    release({unavailable:true,events:[]})
    return elapsed
  },src)
  await page.getByText('Aucun historique',{exact:false}).waitFor({timeout:2000})
  assert.doesNotMatch(await page.locator('main').innerText(),/Dernière réponse/)
  console.log('Retour au prochain cadre, p95 en ms',times.sort((a,b)=>a-b)[18])
})
