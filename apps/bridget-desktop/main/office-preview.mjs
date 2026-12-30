import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {existsSync} from 'node:fs'
import {mkdir,mkdtemp,realpath,rm,writeFile} from 'node:fs/promises'
import {homedir,tmpdir} from 'node:os'
import {extname,join} from 'node:path'
import {pathToFileURL} from 'node:url'

const run=promisify(execFile)
const policy=`<?xml version="1.0" encoding="UTF-8"?>
<oor:items xmlns:oor="http://openoffice.org/2001/registry">
<item oor:path="/org.openoffice.Office.Common/Security/Scripting"><prop oor:name="MacroSecurityLevel" oor:op="fuse"><value>3</value></prop></item>
<item oor:path="/org.openoffice.Office.Common/Security/Scripting"><prop oor:name="DisableMacrosExecution" oor:op="fuse"><value>true</value></prop></item>
</oor:items>`

function command(dir){
  if(process.platform==='darwin'){
    const app=['/Applications',join(homedir(),'Applications')].map(base=>join(base,'LibreOffice.app'))
      .find(base=>existsSync(join(base,'Contents/MacOS/soffice')))
    if(!app)throw Error('LibreOffice manque sur le Mac du document.')
    const rules=`(version 1)
      (allow default)
      (deny network-outbound (remote ip "*:*"))
      (deny network-inbound (local ip "*:*"))
      (deny file-read-data (require-all (subpath "/Users") (require-not (subpath (param "APP")))) (subpath "/Volumes") (subpath "/private/var/folders"))
      (deny file-write*)
      (allow file-write* (literal "/private/tmp") (regex #"^/private/tmp/OSL_PIPE_[0-9]+_SingleOfficeIPC_[a-f0-9]+$"))
      (allow file-read* file-read-data (subpath (param "APP")) (subpath "/Library/Fonts"))
      (allow file-read* file-write* (subpath (param "WORK")) (literal "/dev/null"))`
    return ['/usr/bin/sandbox-exec',['-D','WORK='+dir,'-D','APP='+app,'-p',rules,join(app,'Contents/MacOS/soffice')],dir]
  }
  if(!existsSync('/usr/bin/soffice')||!existsSync('/usr/bin/bwrap'))throw Error('Le poste du document doit disposer de LibreOffice et de Bubblewrap.')
  const args=['--unshare-all','--die-with-parent','--new-session','--ro-bind','/usr','/usr','--proc','/proc','--dev','/dev','--tmpfs','/tmp']
  for(const name of ['bin','lib','lib64'])if(existsSync('/usr/'+name))args.push('--symlink','usr/'+name,'/'+name)
  for(const path of ['/etc/fonts','/etc/libreoffice','/etc/ld.so.cache','/var/cache/fontconfig'])if(existsSync(path))args.push('--ro-bind',path,path)
  return ['/usr/bin/bwrap',[...args,'--bind',dir,'/work','--chdir','/work','/usr/bin/soffice'],'/work']
}

// Convertir une copie privée, hors réseau, sans ouvrir de session bureautique
// personnelle. Seul le PDF passe dans le lecteur du Bureau.
export async function officePreview(name,bytes,read){
  const dir=await realpath(await mkdtemp(join(process.platform==='darwin'?'/private/tmp':tmpdir(),'bridget-office-')))
  try{
    const [bin,prefix,work]=command(dir)
    const suffix=extname(name).toLowerCase()
    const file='document'+suffix
    await mkdir(join(dir,'profile/user'),{recursive:true})
    await writeFile(join(dir,'profile/user/registrymodifications.xcu'),policy,{mode:0o600})
    await writeFile(join(dir,file),bytes,{mode:0o600})
    const format=/^\.(xlsx?|ods)$/.test(suffix)?'pdf:calc_pdf_Export:{"SinglePageSheets":{"type":"boolean","value":"true"}}':'pdf'
    const env={PATH:'/usr/bin:/bin',HOME:work,TMPDIR:work+'/',LANG:'en_US.UTF-8',SAL_USE_VCLPLUGIN:'svp'}
    await run(bin,[...prefix,'-env:UserInstallation='+pathToFileURL(join(work,'profile')).href,'--headless','--nologo','--nodefault',
      '--nolockcheck','--norestore','--convert-to',format,'--outdir',work,join(work,file)],{env,cwd:dir,timeout:40000,maxBuffer:65536})
    const pdf=await read(join(dir,'document.pdf'))
    if(!pdf.subarray(0,5).equals(Buffer.from('%PDF-')))throw Error()
    return {name,mime:'application/pdf',pdf:pdf.toString('base64')}
  }catch(error){
    if(!error.cmd&&(error.message.includes('LibreOffice')||error.message.includes('Mio au maximum')))throw error
    throw Error('Aperçu impossible sur ce poste. Vérifiez que le document s’ouvre sans mot de passe.')
  }finally{await rm(dir,{recursive:true,force:true})}
}
