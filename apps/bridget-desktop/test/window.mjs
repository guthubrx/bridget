import { _electron as electron } from 'playwright-core'
import { join } from 'node:path'
import { mkdtempSync, writeFileSync, realpathSync,mkdirSync } from 'node:fs'
export const dir=realpathSync(mkdtempSync('/tmp/bd-'))
export const profile=join(dir,'profil')
mkdirSync(profile)
writeFileSync(join(profile,'.bridget-verification'),'')
export async function windowTest(){
  const bin=process.env.DESKTOP_EXECUTABLE
  const debug=process.env.DESKTOP_TRACE==='1'
  const errors=[]
  const args=[...bin?[]:['.'],'--verification','--profil-essai='+profile,'--lang=fr']
  const app=await electron.launch({executablePath:bin||join(process.cwd(),'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron'),args,
    env:{...process.env,HOME:dir,ELECTRON_RUN_AS_NODE:undefined},timeout:25000})
  const proc=app.process()
  proc.once('exit',(code,signal)=>{
    if(code!==0)errors.push('Arrêt inattendu du processus principal ('+(signal||code)+')')
  })
  const page=await app.firstWindow()
  page.on('pageerror',err=>{errors.push(err.message);console.error(err.message,err.stack)})
  page.on('console',m=>{if(m.type()==='error'||debug)console.error(m.text().slice(0,200))})
  page.setDefaultTimeout(7500)
  await page.waitForSelector('#appShell')
  const home=await app.evaluate(()=>process.getBuiltinModule('node:os').homedir())
  if(home!==dir){await app.close();throw Error('Profil de test non isolé.')}
  return {app,page,errors}
}
