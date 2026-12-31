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
  await page.route('https://bureau.test/**',route=>{
    const file=new URL(route.request().url()).pathname
    if(file==='/')return route.fulfill({contentType:'text/html',body:'<details open data-contact="a"><summary>Fil</summary><div class="contactBody"></div></details>'})
    return route.fulfill({contentType:'text/javascript',body:readFileSync(new URL('../renderer'+file,import.meta.url))})
  })
  await page.exposeFunction('requestPage',q=>{
    calls.push(q.from||1)
    if(mode==='expired'&&q.cursor)throw Error('Repère expiré')
    if(mode==='revoked')return {unavailable:true,events:[]}
    const seq=q.from||1
    return {live:true,state:'working',more:seq<85,cursor:'suite'+seq,next:seq+1,
      earlier:seq===1?'avant':undefined,events:[{type:'note',seq,text:mode==='expired'?'Nouveau':'Point '+seq+'!'}]}
  })
  const load=async(owner='lecteur')=>{
    calls.length=0
    await page.goto('https://bureau.test/')
    await page.evaluate(async owner=>{
      const {mountContactHistory}=await import('/contact-history.mjs')
      const cache=await import('/read-cache.mjs')
      const panel=document.querySelector('details')
      const timeout=window.setTimeout
      window.setTimeout=(fn,ms,...args)=>ms===2500?0:timeout(fn,ms,...args)
      mountContactHistory(panel,{id:'a',address:'adresse',project:'p'},false,()=>true,{
        api:{subagents:window.requestPage},post:()=>({id:'Mac'}),esc:s=>s,note:s=>s,wirePublic(){},
        terminalCache:cache.terminalCache(owner,'Mac',{id:'fil'}),
        publishedSteps:rows=>rows.map(r=>r.text).join(' ')
      })
    },owner)
  }
  const body=page.locator('.contactBody')
  const visible=text=>body.getByText(text).first().waitFor({timeout:4000})
  await load()
  await visible('Point 85!')
  assert.equal(calls.length,85)
  await load()
  await visible('Point 86!')
  assert.deepEqual(calls,[86])
  assert.equal((await body.innerText()).match(/Point /g).length,86)
  assert.equal(await body.locator('.contactEarlier').count(),1)
  await load('autre')
  await visible('Point 85!')
  assert.equal(calls[0],1)
  mode='expired'
  await load()
  await visible('Nouveau')
  assert.deepEqual(calls.slice(0,2),[87,1])
  assert.doesNotMatch(await body.innerText(),/Point /)
  mode='revoked'
  await load()
  await visible('Aucun historique')
  assert.doesNotMatch(await body.innerText(),/Point |Nouveau/)
})

test('les conversations protégées et les postes sans propriétaire ne conservent pas le terminal',()=>{
  assert.equal(terminalCache(null,'Mac',{id:'fil'}),null)
  for(const key of ['archived','offline','silenioProtected','silenioActiveHandle']){
    assert.equal(terminalCache('lecteur','Mac',{id:'fil',[key]:true}),null)
  }
})
