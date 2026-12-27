// Construit un paquet privé local. Aucun exemplaire compilé n’entre dans Git.
import { writeFileSync, chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { homedir } from 'node:os'
import { join,resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root=fileURLToPath(new URL('../',import.meta.url))
const repo=resolve(root,'../..')
const manifest=JSON.parse(readFileSync(join(root,'package.json'),'utf8'))
const trial=process.argv.includes('--verification')
const meta='app.cartae.bridget.bureau'+(trial?'.verification':'')
const product=manifest.productName
const output=join(root,'dist',trial?'verification':'')
const target=join(output,product+'.app')
const run=(bin,args,cwd=root)=>execFileSync(bin,args,{cwd,stdio:'inherit'})
const verify=path=>run('/usr/bin/codesign',['--verify','--strict','--deep',path])
const distribution=join(root,'node_modules/electron/dist')
if(process.platform!=='darwin')throw Error('La construction du paquet Mac requiert macOS.')
if(!existsSync(join(distribution,'Electron.app')))throw Error('Electron manque. Exécuter node node_modules/electron/install.js.')
if(readFileSync(join(distribution,'version'),'utf8').trim()!==manifest.devDependencies.electron)throw Error('Version Electron différente du manifeste.')
const rust=join(repo,'target',trial?'debug':'release','bridget-desktop-link')
if(!process.argv.includes('--assembler')){
  run('python3',['scripts/build.py','cargo','--local','build',...(trial?[]:['--release']),'--locked','-p','bridget-daemon','--features','desktop-link','--bin','bridget-desktop-link'],repo)
}
if(!existsSync(rust))throw Error('Liaison native absente. Relancer npm run build.')
mkdirSync(output,{recursive:true})
const staging=mkdtempSync(join(output,'.assemblage-'))
const previous=join(staging,'ancien.app')
let installed=false
const bundle=join(staging,product+'.app')
const info=join(bundle,'Contents/Info.plist')
const resources=join(bundle,'Contents/Resources')
const app=join(resources,'app')
const set=(key,value)=>run('/usr/bin/plutil',['-replace',key,'-string',value,info])
function icon(){
  const folder=join(staging,'Bridget.iconset')
  const svg=join(repo,'assets/branding/bridget-logo.svg')
  mkdirSync(folder)
  if(!readFileSync(svg).equals(readFileSync(join(root,'renderer/vendor/bridget-logo.svg')))){
    throw Error('Le logo du bureau diffère de la marque Bridget. Relancer npm run assets.')
  }
  for(const n of [16,32,128,256,512])for(const scale of [1,2]){
    const size=String(n*scale),out='icon_'+n+'x'+n+(scale===2?'@2x':'')+'.png'
    run('rsvg-convert',['--width',size,'--height',size,'-o',join(folder,out),svg])
  }
  run('/usr/bin/iconutil',['-c','icns',folder,'-o',join(resources,'Bridget.icns')])
  set('CFBundleIconFile','Bridget.icns')
  rmSync(join(resources,'electron.icns'),{force:true})
}
try{
  run('/usr/bin/ditto',[join(distribution,'Electron.app'),bundle])
  rmSync(join(resources,'default_app.asar'),{force:true})
  const binary=join(bundle,'Contents/MacOS')
  renameSync(join(binary,'Electron'),join(binary,product))
  for(const [k,v] of Object.entries({CFBundleDisplayName:product,CFBundleName:product,CFBundleIdentifier:meta,
    CFBundleExecutable:product,CFBundleShortVersionString:manifest.version,CFBundleVersion:manifest.version}))set(k,v)
  icon()
  mkdirSync(app)
  for(const item of ['main','renderer','preload.cjs','package.json','modules.json','scripts/install.mjs'])cpSync(join(root,item),join(app,item),{recursive:true})
  for(const item of ['LICENSE','LICENSES.chromium.html'])cpSync(join(distribution,item),join(resources,item))
  const pty='node_modules/node-pty'
  for(const item of ['package.json','LICENSE','lib','prebuilds/darwin-'+process.arch]){
    cpSync(join(root,pty,item),join(app,pty,item),{recursive:true})
  }
  if(process.arch==='arm64'){
    const kit=join(root,'dist','voix')
    const modules=process.env.BRIDGET_MODULES||join(homedir(),'Nextcloud/10.Scripts/77.modules-prives')
    if(!process.argv.includes('--assembler'))run('/bin/bash',[join(modules,'scripts/integrer-voix-mac.sh'),kit])
    const native=join(kit,'Vocabulaire.app')
    verify(native)
    const version=execFileSync('/usr/bin/plutil',['-extract','CFBundleShortVersionString','raw',join(native,'Contents/Info.plist')],{encoding:'utf8'}).trim()
    if(version!=='3.1.0')throw Error('Le kit Voix 3.1.0 est requis.')
    const out=join(resources,'voix')
    mkdirSync(out)
    // Les fichiers .js privés restent CommonJS même sous un projet de type module.
    writeFileSync(join(out,'package.json'),'{"private":true,"type":"commonjs"}\n')
    for(const item of ['client','Vocabulaire.app','voix.cjs'])cpSync(join(kit,item),join(out,item),{recursive:true,verbatimSymlinks:true})
    verify(join(out,'Vocabulaire.app'))
  }
  const helpers=join(bundle,'Contents','Helpers')
  mkdirSync(helpers,{recursive:true})
  const presence=join(helpers,'BridgetPresence')
  run('/usr/bin/xcrun',['swiftc','-O',join(root,'scripts','presence.swift'),'-o',presence])
  const link=join(resources,'bridget-desktop-link')
  cpSync(rust,link)
  chmodSync(link,0o755)
  for(const part of [presence,link,...['pty.node','spawn-helper'].map(file=>join(app,pty,'prebuilds/darwin-'+process.arch,file))]){
    run('/usr/bin/codesign',['--force','--sign','-',part])
  }
  run('/usr/bin/codesign',['--force','--deep','--sign','-',bundle])
  verify(bundle)
  if(existsSync(target)){
    const id=execFileSync('/usr/bin/plutil',['-extract','CFBundleIdentifier','raw',join(target,'Contents/Info.plist')],{encoding:'utf8'}).trim()
    if(id!==meta)throw Error('Le dossier de sortie contient une autre application.')
    renameSync(target,previous)
  }
  renameSync(bundle,target)
  installed=true
  console.log((trial?'Paquet de vérification':'Paquet local contrôlé')+' · '+target)
}finally{
  if(!installed&&existsSync(previous)&&!existsSync(target))renameSync(previous,target)
  if(installed||!existsSync(previous))rmSync(staging,{recursive:true,force:true})
  else console.error('Paquet précédent conservé dans '+previous)
}
