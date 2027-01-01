import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Store} from '../main/store.mjs'
import {Workspace} from '../main/workspace.mjs'
import {allowedRemote} from '../main/network.mjs'
import {stations} from './stations.mjs'

// PNG valide minimal 1x1 pixel (signature + IHDR + IDAT + IEND)
const PNG_1X1=Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
)

test('previewAsset autorise les images relatives du projet et bloque traversées, faux PNG et ressources externes',async t=>{
  const base=realpathSync(mkdtempSync(join(tmpdir(),'bridget-html-assets-')))
  t.after(()=>rmSync(base,{recursive:true,force:true}))
  const dataDir=join(base,'data')
  const projectDir=join(base,'projet')
  const outsideDir=join(base,'exterieur')
  mkdirSync(join(dataDir,'files'),{recursive:true})
  mkdirSync(join(projectDir,'rapport','macbook','pas','aqjs4'),{recursive:true})
  mkdirSync(outsideDir,{recursive:true})

  const store=new Store(join(dataDir,'desktop.db'))
  t.after(()=>store.close())
  const ws=new Workspace(store,join(dataDir,'files'))
  const p=await ws.project(projectDir)

  writeFileSync(join(projectDir,'rapport','Dimensions.html'),'<img src="macbook/pas/aqjs4/fixe1.png">')
  writeFileSync(join(projectDir,'rapport','macbook','pas','aqjs4','fixe1.png'),PNG_1X1)
  writeFileSync(join(projectDir,'rapport','schema.svg'),'<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>')
  writeFileSync(join(projectDir,'rapport','bad.svg'),'<svg><script>alert(1)</script></svg>')
  writeFileSync(join(projectDir,'rapport','fake.png'),'ceci n est pas un png')
  writeFileSync(join(projectDir,'rapport','secret.json'),'{"token":"123"}')
  writeFileSync(join(outsideDir,'fuite.png'),PNG_1X1)

  const ok=await ws.previewAsset(p,'rapport/Dimensions.html',undefined,undefined,'macbook/pas/aqjs4/fixe1.png?v=2#top')
  assert.equal(ok.mime,'image/png')
  assert.equal(ok.data,PNG_1X1.toString('base64'))

  const okSvg=await ws.previewAsset(p,'rapport/Dimensions.html',undefined,undefined,'schema.svg')
  assert.equal(okSvg.mime,'image/svg+xml')
  assert.match(Buffer.from(okSvg.data,'base64').toString('utf8'),/<svg/)

  await assert.rejects(ws.previewAsset(p,'rapport/Dimensions.html',undefined,undefined,'bad.svg'),/format/)
  await assert.rejects(ws.previewAsset(p,'rapport/Dimensions.html',undefined,undefined,'fake.png'),/format/)
  await assert.rejects(ws.previewAsset(p,'rapport/Dimensions.html',undefined,undefined,'secret.json'),/Format d’image/)
  await assert.rejects(ws.previewAsset(p,'rapport/Dimensions.html',undefined,undefined,'https://exemple.test/a.png'),/externes/)
  await assert.rejects(ws.previewAsset(p,'rapport/Dimensions.html',undefined,undefined,'//exemple.test/a.png'),/externes/)
  await assert.rejects(ws.previewAsset(p,'rapport/Dimensions.html',undefined,undefined,'../../exterieur/fuite.png'),/accessible/)
})

test('previewAsset suit les rapports cités hors projet (symlinks, file:// et sibling) quand linkedFiles est actif',async t=>{
  const base=realpathSync(mkdtempSync(join(tmpdir(),'bridget-html-linked-')))
  t.after(()=>rmSync(base,{recursive:true,force:true}))
  const dataDir=join(base,'data')
  const projectDir=join(base,'projet')
  const realReports=join(base,'volume','rapports')
  const aliasReports=join(base,'alias-rapports')
  const siblingDir=join(base,'volume','captures')
  const secretDir=join(base,'volume','credentials')
  mkdirSync(join(dataDir,'files'),{recursive:true})
  mkdirSync(projectDir,{recursive:true})
  mkdirSync(join(realReports,'lot','macbook'),{recursive:true})
  mkdirSync(siblingDir,{recursive:true})
  mkdirSync(secretDir,{recursive:true})
  symlinkSync(realReports,aliasReports)

  writeFileSync(join(dataDir,'published-reports.json'),JSON.stringify({linkedFiles:true}))
  const htmlReal=join(realReports,'lot','Dimensions-paves.html')
  const htmlAlias=join(aliasReports,'lot','Dimensions-paves.html')
  const uncitedHtml=join(aliasReports,'lot','Non-cite.html')
  writeFileSync(htmlReal,'<img src="macbook/fixe1.png">')
  writeFileSync(uncitedHtml,'<img src="macbook/fixe1.png">')
  writeFileSync(join(realReports,'lot','macbook','fixe1.png'),PNG_1X1)
  writeFileSync(join(siblingDir,'autre.png'),PNG_1X1)
  writeFileSync(join(secretDir,'cle.png'),PNG_1X1)

  const store=new Store(join(dataDir,'desktop.db'))
  t.after(()=>store.close())
  const ws=new Workspace(store,join(dataDir,'files'))
  const p=await ws.project(projectDir)
  const a=store.agent(p.id,{name:'Jack',kind:'local'})
  const f=store.newThread(a.id,'Pavés')
  store.message(f.id,'assistant',`Rapport : \`${htmlAlias}\``)

  const rel=await ws.previewAsset(p,htmlAlias,f.id,undefined,'macbook/fixe1.png')
  assert.equal(rel.mime,'image/png')
  assert.equal(rel.data,PNG_1X1.toString('base64'))

  const sib=await ws.previewAsset(p,htmlAlias,f.id,undefined,'../../captures/autre.png')
  assert.equal(sib.data,PNG_1X1.toString('base64'))

  const fileUrl=await ws.previewAsset(p,htmlAlias,f.id,undefined,'file://'+join(siblingDir,'autre.png'))
  assert.equal(fileUrl.data,PNG_1X1.toString('base64'))

  await assert.rejects(ws.previewAsset(p,uncitedHtml,f.id,undefined,'macbook/fixe1.png'),/accessible/)
  await assert.rejects(ws.previewAsset(p,htmlAlias,f.id,undefined,'../../credentials/cle.png'),/accessible/)
})

test('previewAsset est exposé sur le relais inter-postes et le préchargement Electron',async t=>{
  assert.equal(allowedRemote('previewAsset'),true)
  const preload=readFileSync(new URL('../preload.cjs',import.meta.url),'utf8')
  assert.ok(preload.includes("'previewAsset'"))

  const [desk,relay]=await stations(t,['bureau','relais'])
  await desk.open()
  await relay.open()

  const p=desk.store.project(desk.dir)
  mkdirSync(join(desk.dir,'vues','sub'),{recursive:true})
  writeFileSync(join(desk.dir,'vues','page.html'),'<img src="sub/capture.png">')
  writeFileSync(join(desk.dir,'vues','sub','capture.png'),PNG_1X1)

  const res=await relay.call('previewAsset',{id:p.id,path:'vues/page.html',asset:'sub/capture.png'},desk.id)
  assert.equal(res.mime,'image/png')
  assert.equal(res.data,PNG_1X1.toString('base64'))
})
