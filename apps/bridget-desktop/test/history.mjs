// Récupération par la fenêtre complète, à partir d'une source indépendante factice.
import { evidence } from './evidence.mjs'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { mkdirSync,rmSync } from 'node:fs'
import { windowTest,dir,profile } from './window.mjs'
import { archiveSample,prefix } from './archive-sample.mjs'
import { Store } from '../main/store.mjs'

const output=process.env.DESKTOP_EVIDENCE
if(output)mkdirSync(output,{recursive:true})
const folder=join(dir,'.t3/userdata')
mkdirSync(folder,{recursive:true})
const {db,turn,user,final}=archiveSample(folder)
db.prepare('UPDATE '+prefix+'threads SET title=? WHERE thread_id=?').run('★ Pilote 3D','a')
db.exec('BEGIN')
for(let i=3;i<1900;i++){
  turn('a',i,[{...user,text:'Vérification du passage '+i},{...final,text:'Relevé disponible pour le passage '+i+'.'}])
}
db.exec('COMMIT')
db.close()
const path=join(profile,'desktop.db')
const root=join(dir,'Twinz')
mkdirSync(root)
const store=new Store(path)
store.project(root)
store.close()
let window
try{
  window=await windowTest()
  const {page,errors}=window
  const shot=async n=>{
    if(output)await evidence(page,output,'historique-'+n)
  }
  await page.click('[data-act=foldProject]',{button:'right'})
  await page.click('#popup [data-act=archiveList]')
  await page.locator('#archiveRows label').filter({hasText:'Pilote 3D'}).locator('input').check()
  const source=await page.locator('.archiveFilters select').boundingBox()
  const search=await page.locator('.archiveFilters [type=search]').boundingBox()
  assert.ok(source.height>=36 && Math.abs(search.height-source.height)<=2 && search.width>source.width,
    'Filtre et recherche alignés, avec la place nécessaire pour le nom')
  await shot('01-choix')
  await page.click('#recover')
  await page.waitForFunction(()=>document.querySelector('#recover')?.textContent==='Ouvrir',null,{timeout:30000})
  await page.click('#recover')
  await page.waitForSelector('#msg')
  await page.getByText('Relevé disponible pour le passage 1899.',{exact:true}).waitFor()
  assert.ok(await page.locator('[data-message]').count()<=100)
  await page.fill('#msg','Reprendre après vérification.')
  await page.click('[data-act=findMessages]')
  await page.fill('#modal [type=search]','question initiale')
  const hit=await page.waitForSelector('#modal button[data-row]')
  assert.ok((await hit.boundingBox()).height<=36)
  await shot('02-recherche')
  await page.click('#modal button[data-row]')
  await page.waitForSelector('[data-act=attachment]')
  await page.click('[data-journal] > summary')
  const journal=page.locator('[data-journal][open]')
  await journal.getByText('Je compare les fichiers.',{exact:true}).waitFor()
  await journal.locator('.storyOps > summary').filter({hasText:'1 commande'}).click()
  await page.locator('.archivedStep > summary').filter({hasText:'Commande'}).click()
  await page.waitForFunction(()=>document.querySelector('.archivedStep[open] .stepText')?.textContent.includes('xyz'))
  await page.locator('.archivedStep > summary').filter({hasText:'Commande'}).click()
  await page.click('[data-act=attachment]')
  await page.getByText('PLAN',{exact:true}).waitFor()
  await shot('03-piece')
  assert.equal(await page.inputValue('#msg'),'Reprendre après vérification.')
  await window.app.close()
  window=null
  assert.deepEqual(errors,[])
  const check=new Store(path)
  assert.equal(check.one('SELECT count(*) n FROM jobs').n,0)
  assert.equal(check.one('SELECT count(*) n FROM agents').n,1)
  assert.equal(check.one('SELECT count(*) n FROM messages').n,3797)
  assert.equal(check.one('SELECT * FROM threads').draft.text,'Reprendre après vérification.')
  check.close()
  console.log('Import natif, recherche sur 3 797 messages, détail complet, pièce et brouillon vérifiés sans envoi.')
}catch(error){
  if(window){
    console.error(await window.page.locator('.problem,#toast,.lockedScreen').allTextContents().catch(()=>[]))
    if(output)await window.page.screenshot({path:join(output,'erreur.png'),scale:'css'}).catch(()=>{})
  }
  throw error
}finally{
  if(window)await window.app.close()
  rmSync(dir,{recursive:true,force:true})
}
