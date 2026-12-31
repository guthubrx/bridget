import { mkdirSync, readFileSync, writeFileSync, copyFileSync, chmodSync, existsSync, cpSync, rmSync, readdirSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const releases = JSON.parse(readFileSync(join(root, 'modules.json'), 'utf8'))
const sibling = resolve(root, '../../../77.modules-prives')
const repo = resolve(process.env.BRIDGET_MODULES || (existsSync(sibling) ? sibling : join(homedir(),'Nextcloud/10.Scripts/77.modules-prives')))
const vendor = join(root, 'renderer/vendor')
mkdirSync(vendor, { recursive: true })
copyFileSync(resolve(root, '../../assets/branding/bridget-logo.svg'),join(vendor,'bridget-logo.svg'))
const digest = file => createHash('sha256').update(readFileSync(file)).digest('hex')

for (const [name, expected] of Object.entries(releases)) {
  const pkg = join(repo, 'packages', name)
  if (!existsSync(join(pkg, 'package.json'))) {
    throw Error('Distribution privée absente. Définir BRIDGET_MODULES avec le chemin du dépôt modules-prives.')
  }
  const meta = JSON.parse(readFileSync(join(pkg,'package.json'), 'utf8'))
  if (meta.name !== '@guthubrx/' + name || meta.version !== expected.version) {
    throw Error(name + ' nécessite la version ' + expected.version)
  }
  if (expected.voix) {
    const browser=name==='voice-kit'
    const src=join(pkg,'dist',browser?'navigateur-esm/index.mjs':'serveur/resume.js')
    if(digest(src)!==expected.voix)throw Error('Module vocal modifié, vérifier '+name)
    const folder=browser?vendor:join(root,'main','vendor')
    mkdirSync(folder,{recursive:true})
    copyFileSync(src,join(folder,name+(browser?'.mjs':'.cjs')))
    continue
  }
  if (expected.serveur) {
    const src = join(pkg,'dist','serveur','securite.js')
    if (digest(src) !== expected.serveur) throw Error('Distribution serveur modifiée, vérifier '+name)
    const folder=join(root,'main','vendor')
    mkdirSync(folder,{recursive:true})
    copyFileSync(src,join(folder,name+'.cjs'))
    continue
  }
  for (const suffix of ['css', 'iife.js']) {
    const file = name + '.' + suffix
    const src = join(pkg, 'dist', file)
    if (digest(src) !== expected[suffix]) throw Error('Distribution modifiée, vérifier ' + file)
    copyFileSync(src, join(vendor, file))
  }
}

const deps = join(root, 'node_modules')
// Le navigateur partagé tourne dans le service du poste. La page du Bureau
// ne reçoit ni pilote, ni bibliothèque réseau, ni accès au protocole.
for(const name of ['playwright-core','ws','ipaddr.js']){
  const dest=join(root,'main/vendor',name)
  rmSync(dest,{recursive:true,force:true})
  cpSync(join(deps,name),dest,{recursive:true,dereference:false,filter:p=>!p.includes('/types/')})
}
const assets = {
  'pdf.mjs':'pdfjs-dist/build/pdf.min.mjs',
  'pdf.worker.mjs':'pdfjs-dist/build/pdf.worker.min.mjs',
  'pdf-license.txt':'pdfjs-dist/LICENSE',
  'diff.js':'diff/dist/diff.min.js',
  'lucide.js': 'lucide/dist/umd/lucide.min.js',
  'inter.woff2':'@fontsource-variable/inter/files/inter-latin-wght-normal.woff2',
  'inter-ext.woff2':'@fontsource-variable/inter/files/inter-latin-ext-wght-normal.woff2',
  'xterm.js':'@xterm/xterm/lib/xterm.js',
  'fit.js':'@xterm/addon-fit/lib/addon-fit.js',
  'xterm.css':'@xterm/xterm/css/xterm.css'
}
for (const [name, path] of Object.entries(assets)) copyFileSync(join(deps,path), join(vendor,name))
for (const icon of ['openai','claude-color','gemini-color','antigravity-color','cursor','ollama','qwen-color','mistral-color']) {
  copyFileSync(join(deps,'@lobehub/icons-static-svg/icons', icon + '.svg'), join(vendor,icon+'.svg'))
}
// La bibliothèque s'exécute dans le même cadre opaque que le diagramme.
// La page principale ne donne aucun droit de script supplémentaire au document.
const engine=readFileSync(join(deps,'mermaid/dist/mermaid.min.js'),'utf8')
if(/<\/script/i.test(engine))throw Error('Le moteur contient une fin de balise inattendue.')
const documentSource=readFileSync(join(root,'renderer/render.html'),'utf8').replace('<html lang=', '<html data-diagram lang=')
writeFileSync(join(vendor,'diagram.html'),documentSource.replace('<!-- moteur de diagrammes -->',()=>'<script>\n'+engine+'\n</script>'))
const panes=join(root,'renderer/direct.html')
if(existsSync(panes)){
  const lexer=readFileSync(join(deps,'es-module-lexer/dist/lexer.asm.js'),'utf8')
  if(/<\/script/i.test(lexer))throw Error('Vérifier le lecteur de modules.')
  writeFileSync(join(vendor,'direct.html'),readFileSync(panes,'utf8').replace('/* lecteur */',()=>lexer))
}
const notices = []
for (const name of ['playwright-core','ws','ipaddr.js','es-module-lexer','diff','mermaid','lucide','@fontsource-variable/inter','@lobehub/icons-static-svg','@xterm/xterm','@xterm/addon-fit','node-pty']) {
  const pkg = join(deps, name)
  const lic = join(pkg, 'LICENSE')
  const meta = JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8'))
  notices.push(name + ' ' + meta.version + ' ' + meta.license + '\n' +
    (existsSync(lic) ? readFileSync(lic,'utf8') : '© LobeHub. https://github.com/lobehub/lobe-icons'))
}
writeFileSync(join(vendor,'NOTICE.txt'),notices.join('\n\n'))
if (process.platform === 'darwin') {
  chmodSync(join(deps, 'node-pty/prebuilds/darwin-' + process.arch, 'spawn-helper'), 0o755)
}
console.log('Distributions locales vérifiées et prêtes pour le bureau.')

// Même graphique, mêmes interactions et mêmes calculs que dans la console.
// Seuls la barre de navigation et le thème sont fournis par le Bureau.
const consoleAssets=resolve(root,'../../crates/bridget-daemon/assets/console')
const panel=readFileSync(join(consoleAssets,'views/efficiency_cockpit.js'),'utf8')
const style=readFileSync(join(consoleAssets,'styles.css'),'utf8')
const start=style.indexOf('.ef-controls-bar {')
const end=style.indexOf('}',style.indexOf('.ef-sim-note {',start))
if(start<0||end<=start||!panel.includes('from "./usage_analytics.js"')||!panel.includes('getAttribute("data-theme")'))
  throw Error('Vérifier la compatibilité des graphiques de la console avec le Bureau.')
writeFileSync(join(vendor,'efficiency.css'),style.slice(start,end+1))
writeFileSync(join(vendor,'efficiency.mjs'),panel
  .replace('from "./usage_analytics.js"','from "../efficiency-bar.mjs"')
  .replace('getAttribute("data-theme")','getAttribute("data-mode")')
  // Les deux séries gardent les couleurs de la légende pour chaque classe.
  .replace('const col = cols[c.class_code] || cols.other;', 'const col = cols.S;')
  .replace(/\$\{(r\.cls_[sabc]|s\.tasks|d\.events_count|d\.buckets_count)\}/g,(_,key)=>'${esc('+key+')}')
  .replace('qRows.slice(0, 12).map','qRows.map'))

// Les règles de préparation ciblée proviennent de la révision qualifiée du service.
// Le dépôt privé a été créé avant cette correction du service public.
const {execFileSync}=await import('node:child_process')
const app=execFileSync('git',['show','5688e6171b64482a8d8b1b1994b714783a485a9a:crates/bridget-daemon/assets/console/app.js'],{cwd:root,encoding:'utf8'})
const targets=app.slice(app.indexOf('function resolveSubscriptionMachineTargets('),app.indexOf('async function handleManageUsageAccount('))
if(!targets.startsWith('function resolveSubscriptionMachineTargets(')||!targets.includes('function verifyPreparedConnections('))
  throw Error('Règles de connexion ciblée introuvables.')
writeFileSync(join(root,'main/vendor/targets.mjs'),targets+'\nexport {resolveSubscriptionMachineTargets,verifyPreparedConnections}\n')

const {services}=await import('./services.mjs')
// Les réglages et leur feuille de style évoluent avec l'API du maître.
// Les règles des comptes restent sur leur révision qualifiée.
services(vendor,file=>{
  if(file==='app.js')return app
  if(file==='views/settings.js')return readFileSync(join(consoleAssets,file),'utf8')
  if(file==='styles.css')return style
  return execFileSync('git',['show','5688e6171b64482a8d8b1b1994b714783a485a9a:crates/bridget-daemon/assets/console/'+file],{cwd:root,encoding:'utf8'})
})

// Regrouper les feuilles CSS et les bibliothèques IIFE de index.html pour le portail web.
// Les fichiers d'origine restent intacts pour l'application Electron et les tests unitaires.
const indexHtml=readFileSync(join(root,'renderer/index.html'),'utf8')

// 1. Extraire uniquement les icônes Lucide réellement utilisées pour le portail web (~37 Ko vs 528 Ko).
const req=createRequire(import.meta.url)
const lucidePkg=req(join(deps,'lucide/dist/cjs/lucide.js'))
const allLucideKeys=new Set(Object.keys(lucidePkg.icons||{}))
const usedLucide=new Set()
const scanIconsInText=text=>{
  for(const m of text.matchAll(/['"]([A-Z][A-Za-z0-9]{0,32})['"]/g)){
    if(allLucideKeys.has(m[1]))usedLucide.add(m[1])
  }
}
for(const ent of readdirSync(join(root,'renderer'),{withFileTypes:true})){
  if(!ent.isFile()||!/\.(mjs|js|html)$/.test(ent.name))continue
  scanIconsInText(readFileSync(join(root,'renderer',ent.name),'utf8'))
}
for(const kit of ['theme-kit.iife.js','grammaire-kit.iife.js','app-shell-kit.iife.js','settings-kit.iife.js','notifications-kit.iife.js','draft-kit.iife.js']){
  const kitPath=join(vendor,kit)
  if(existsSync(kitPath))scanIconsInText(readFileSync(kitPath,'utf8'))
}
const slimIcons={}
for(const name of [...usedLucide].sort())slimIcons[name]=lucidePkg.icons[name]
const lucideSlimCode=`(function(g){
var NS="http://www.w3.org/2000/svg";
var icons=${JSON.stringify(slimIcons)};
function createElement(nodes,attrs){
  var svg=document.createElementNS(NS,"svg");
  var base={xmlns:NS,width:24,height:24,viewBox:"0 0 24 24",fill:"none",stroke:"currentColor","stroke-width":2,"stroke-linecap":"round","stroke-linejoin":"round"};
  if(attrs){for(var k in attrs)if(attrs[k]!=null)base[k]=attrs[k];}
  for(var a in base)svg.setAttribute(a,String(base[a]));
  if(Array.isArray(nodes)){
    for(var i=0;i<nodes.length;i++){
      var child=document.createElementNS(NS,nodes[i][0]);
      var ca=nodes[i][1]||{};
      for(var ck in ca)if(ca[ck]!=null)child.setAttribute(ck,String(ca[ck]));
      svg.appendChild(child);
    }
  }
  return svg;
}
g.lucide={icons:icons,createElement:createElement};
})(typeof window!=="undefined"?window:globalThis);`
writeFileSync(join(vendor,'lucide-slim.js'),lucideSlimCode)

// 2. Regrouper les CSS du portail web (sans xterm.css, réservé au terminal natif Electron).
const cssFiles=[...indexHtml.matchAll(/<link\s+rel="stylesheet"\s+href="([^"]+)">/g)]
  .map(m=>m[1]).filter(rel=>rel!=='vendor/xterm.css')
if(cssFiles.length){
  const mergedCss=cssFiles.map(rel=>{
    let text=readFileSync(join(root,'renderer',rel),'utf8')
    if(!rel.startsWith('vendor/'))text=text.replace(/url\(\s*(['"]?)vendor\/([A-Za-z0-9_.-]+)\1\s*\)/g,(_m,q,name)=>{
      const full=join(vendor,name)
      const v=existsSync(full)?'?v='+digest(full).slice(0,12):''
      return `url(${q}${name}${v}${q})`
    })
    return '/* '+rel+' */\n'+text
  }).join('\n')
  writeFileSync(join(vendor,'app-bundle.css'),mergedCss)
}

// 3. Regrouper les scripts IIFE du portail web (sans xterm.js, fit.js ni diff.js chargé à la demande, et avec lucide-slim.js).
const skipWebScripts=new Set(['vendor/xterm.js','vendor/fit.js','vendor/diff.js'])
const vendorScripts=[...indexHtml.matchAll(/<script\s+src="(vendor\/[^"]+\.js)"><\/script>/g)]
  .map(m=>m[1])
  .filter(rel=>!skipWebScripts.has(rel))
  .map(rel=>rel==='vendor/lucide.js'?'vendor/lucide-slim.js':rel)
if(vendorScripts.length){
  const mergedJs=vendorScripts.map(rel=>'/* '+rel+' */\n'+readFileSync(join(root,'renderer',rel),'utf8')).join('\n;\n')
  writeFileSync(join(vendor,'vendor-bundle.js'),mergedJs)
}

// 4. Empaqueter et minifier le cœur ESM du portail web en un seul fichier immuable (0 revalidation 304).
// Conserve les modules sources intacts pour Electron et les tests, et expose des ré-exports live-binding pour les tests Playwright.
const esbuildCandidates=[
  process.env.BRIDGET_ESBUILD,
  join(deps,'.bin/esbuild'),
  resolve(root,'../../../73.parix/node_modules/esbuild/bin/esbuild'),
  join(homedir(),'Nextcloud/10.Scripts/73.parix/node_modules/esbuild/bin/esbuild'),
  join(homedir(),'Nextcloud/10.Scripts/81.smala/node_modules/esbuild/bin/esbuild'),
  join(homedir(),'Nextcloud/10.Scripts/32.sophie/node_modules/esbuild/bin/esbuild')
].filter(Boolean)
const esbuildBin=esbuildCandidates.find(p=>existsSync(p))
const appCoreOut=join(vendor,'app-core.mjs')
const appCoreMeta=join(vendor,'app-core.json')
const appCoreDir=join(vendor,'core')
if(esbuildBin){
  const {init,parse}=await import(join(deps,'es-module-lexer/dist/lexer.js'))
  await init
  const shimmedFiles=[
    'ui.mjs','client.mjs','composer.mjs','composer-tools.mjs','conversation.mjs',
    'follow-voice.mjs','mission.mjs','outbox.mjs','picker.mjs','speaker.mjs',
    'timings.mjs','typography.mjs','navigation.mjs','read-cache.mjs'
  ]
  const entryLines=[`import ${JSON.stringify(join(root,'renderer/app.mjs'))};`]
  const modulesMeta={}
  shimmedFiles.forEach((file,idx)=>{
    const full=join(root,'renderer',file)
    if(!existsSync(full))return
    const [,exps]=parse(readFileSync(full,'utf8'))
    const names=[...new Set(exps.map(e=>typeof e==='string'?e:(e?.name||e?.n)).filter(n=>n&&n!=='default'))]
    if(!names.length)return
    const prefix=`__m${idx}_`
    modulesMeta[file]={prefix,exports:names}
    entryLines.push(`export { ${names.map(n=>`${n} as ${prefix}${n}`).join(', ')} } from ${JSON.stringify(full)};`)
  })
  const tmpEntry=join(tmpdir(),`bridget-app-core-entry-${process.pid}.mjs`)
  try{
    rmSync(appCoreDir,{recursive:true,force:true})
    mkdirSync(appCoreDir,{recursive:true})
    writeFileSync(tmpEntry,entryLines.join('\n'))
    execFileSync(esbuildBin,[
      `app-core=${tmpEntry}`,
      '--bundle',
      '--splitting',
      '--format=esm',
      '--minify',
      '--platform=browser',
      '--target=es2022',
      '--entry-names=[name]',
      '--chunk-names=chunk-[name]-[hash]',
      '--out-extension:.js=.mjs',
      '--external:./vendor/pdf.mjs',
      '--external:./vendor/pdf.worker.mjs',
      '--external:./vendor/service-controls.mjs',
      '--outdir='+appCoreDir
    ],{cwd:join(root,'renderer'),stdio:['ignore','pipe','inherit']})
    const builtCore=join(appCoreDir,'app-core.mjs')
    copyFileSync(builtCore,appCoreOut)
    const hash12=digest(appCoreOut).slice(0,12)
    const chunks=readdirSync(appCoreDir).filter(f=>f.startsWith('chunk-')&&f.endsWith('.mjs')).sort()
    writeFileSync(appCoreMeta,JSON.stringify({hash12,chunks,modules:modulesMeta}))
    console.log(`Cœur portail empaqueté : app-core.mjs (${Math.round(readFileSync(appCoreOut).length/1024)} Ko, ${chunks.length} morceaux différés, ${usedLucide.size} icônes Lucide).`)
  }finally{
    rmSync(tmpEntry,{force:true})
  }
}else{
  rmSync(appCoreOut,{force:true})
  rmSync(appCoreMeta,{force:true})
  rmSync(appCoreDir,{recursive:true,force:true})
}
