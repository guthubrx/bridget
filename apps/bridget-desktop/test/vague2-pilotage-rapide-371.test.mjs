// Spec 371 (Vague 2) : E2E Chromium palette Cmd+K, recherche fil Cmd+F avec compteur, vues enregistrees et triage rapide.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { startStation } from '../main/server.mjs'
import { makeTlsCert, pairBrowser, startHttpsFront } from './portal-fixture.mjs'

function tempDir(t,prefix='vague2-371-'){
  const dir=realpathSync(mkdtempSync(join(tmpdir(),prefix)))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  return dir
}

test('Vague 2 : E2E Chromium (Cmd+K multi-agents, vues enregistrees prefs.savedViews, Cmd+F compteur 1/3 et triage rapide J/K)',async t=>{
  const dir=tempDir(t,'v2-e2e-')
  const front=await startHttpsFront(makeTlsCert(dir),()=>station.portal.address().port)
  const origin='https://127.0.0.1:'+front.address().port
  const base=origin+'/bureau/'
  const station=await startStation({
    dir,
    config:{id:'v2-e2e',label:'V2 E2E',autoRetention:false,portal:{port:0,origin,requireSSO:false}}
  })
  let browser
  t.after(async()=>{
    try{await browser?.close()}
    finally{
      await station.stop()
      front.closeAllConnections?.()
      await new Promise(r=>front.close(r))
    }
  })

  const store=station.service.store
  const projA=store.project(tempDir(t,'v2-projA-'),undefined,'Projet Alpha')
  const projB=store.project(tempDir(t,'v2-projB-'),undefined,'Projet Beta')
  const a1=store.agent(projA.id,{name:'Pilote Alpha',kind:'local'})
  const a2=store.agent(projB.id,{name:'Expert Zeta',kind:'local'})
  const th1=store.newThread(a1.id,'Fil Alpha')
  const th2=store.newThread(a2.id,'Fil Zeta')
  store.message(th1.id,'assistant','Premier passage avec motcle-unique ici.\n\nDeuxieme ligne motcle-unique encore.\n\nTroisieme motcle-unique final.')
  store.message(th2.id,'assistant','Reponse de Expert Zeta prete.')

  // Creer 2 jobs en attente de decision pour tester le triage rapide J/K dans A traiter
  const now=Date.now()
  store.run('INSERT INTO jobs(key,thread,project,kind,phase,payload,started,details,events) VALUES(?,?,?,?,?,?,?,?,?)',
    'job-triage-1',th1.id,projA.id,'delegate','decision',JSON.stringify({question:'Valider le plan A',owner:a1.id}),now-5000,'{}','[]')
  store.run('INSERT INTO jobs(key,thread,project,kind,phase,payload,started,details,events) VALUES(?,?,?,?,?,?,?,?,?)',
    'job-triage-2',th2.id,projB.id,'delegate','decision',JSON.stringify({question:'Valider le plan B',owner:a2.id}),now-2000,'{}','[]')

  browser=await chromium.launch({headless:true,...(process.env.CHROME_BIN?{executablePath:process.env.CHROME_BIN}:{})})
  const {page}=await pairBrowser(browser,{station,base})
  const errors=[]
  page.on('pageerror',e=>errors.push(e.message))

  await page.goto(base+'#fil='+th1.id)
  await page.getByText('Premier passage avec motcle-unique').waitFor({timeout:5000})

  // 1. Recherche dans le fil (Cmd+F / Ctrl+F) : 3 occurrences, navigation Entree -> 2 / 3, fermeture Echap nettoie le DOM
  await page.keyboard.press('Control+f')
  const tfInput=page.locator('.threadFindBar .tfInput')
  await tfInput.waitFor({timeout:5000})
  await tfInput.fill('motcle-unique')
  await page.locator('.threadFindBar .tfCount').filter({hasText:'1 / 3'}).waitFor({timeout:5000})
  assert.equal(await page.locator('mark.tfHit').count(),3)
  await tfInput.press('Enter')
  await page.locator('.threadFindBar .tfCount').filter({hasText:'2 / 3'}).waitFor({timeout:5000})
  await tfInput.press('Escape')
  await page.locator('.threadFindBar').waitFor({state:'detached',timeout:5000})
  assert.equal(await page.locator('mark.tfHit').count(),0,'Les balises mark.tfHit doivent disparaitre a la fermeture')

  // 2. Palette universelle Cmd+K : sauter directement vers Expert Zeta au clavier
  await page.keyboard.press('Control+k')
  const cmdInput=page.locator('.cmdPalette .cmdInput')
  await cmdInput.waitFor({timeout:5000})
  await cmdInput.fill('zeta')
  await page.locator('.cmdRow.isActive').filter({hasText:'Expert Zeta'}).waitFor({timeout:5000})
  await cmdInput.press('Enter')
  await page.getByText('Reponse de Expert Zeta prete.').waitFor({timeout:5000})

  // 3. Enregistrer une vue de travail via Cmd+K, verifier persistance dans prefs.savedViews, puis la rappeler
  await page.keyboard.press('Control+k')
  await cmdInput.waitFor({timeout:5000})
  await cmdInput.fill('Enregistrer la vue')
  await cmdInput.press('Enter')
  const nameField=page.locator('#modal input[name="name"]')
  await nameField.waitFor({timeout:5000})
  await nameField.fill('Vue Chantier Zeta')
  await page.locator('#modal button[type="submit"]').click()
  await page.locator('#toast').filter({hasText:'Vue enregistrée'}).waitFor({timeout:5000})
  const saved=store.pref('prefs').savedViews
  assert.ok(Array.isArray(saved)&&saved.some(v=>v.name==='Vue Chantier Zeta'),'La vue doit etre persistee dans prefs.savedViews')

  // Revenir sur Fil Alpha puis rappeler la vue via Cmd+K
  await page.locator(`button.person[data-act="agent"][data-id="${a1.id}"]`).click()
  await page.getByText('Premier passage avec motcle-unique').waitFor({timeout:5000})
  await page.keyboard.press('Control+k')
  await cmdInput.waitFor({timeout:5000})
  await cmdInput.fill('Chantier Zeta')
  await page.locator('.cmdRow.isActive').filter({hasText:'Vue Chantier Zeta'}).waitFor({timeout:5000})
  await cmdInput.press('Enter')
  await page.getByText('Reponse de Expert Zeta prete.').waitFor({timeout:5000})

  // 4. Triage rapide dans A traiter : compteur 1 / 2, touche J -> 2 / 2
  await page.keyboard.press('Control+k')
  await cmdInput.waitFor({timeout:5000})
  await cmdInput.fill('triage rapide')
  await cmdInput.press('Enter')
  await page.locator('.triageBar .triageCount').filter({hasText:'1 / 2'}).waitFor({timeout:5000})
  await page.keyboard.press('j')
  await page.locator('.triageBar .triageCount').filter({hasText:'2 / 2'}).waitFor({timeout:5000})

  assert.deepEqual(errors,[])
})
