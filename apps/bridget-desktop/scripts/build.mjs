import { mkdirSync, readFileSync, writeFileSync, copyFileSync, chmodSync, existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { createHash } from 'node:crypto'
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
const assets = {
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
const notices = []
for (const name of ['lucide','@fontsource-variable/inter','@lobehub/icons-static-svg','@xterm/xterm','@xterm/addon-fit','node-pty']) {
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
