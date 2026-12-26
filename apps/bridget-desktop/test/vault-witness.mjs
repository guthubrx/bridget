// Une base de test est toujours créée à neuf. Ne jamais ouvrir de profil personnel.
import { randomBytes } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, existsSync, rmSync, readdirSync, statSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
export const cli='/opt/homebrew/bin/keepassxc-cli'
export const present=process.platform==='darwin'&&existsSync(cli)
export const sample=()=>randomBytes(31).toString('base64url')
export function witness(){
  const root=mkdtempSync(join(realpathSync(tmpdir()),'bureau-'))
  const file=join(root,'Témoin temporaire.kdbx')
  const password=sample(),key=sample(),other=sample()
  const env={PATH:'/usr/bin:/bin',HOME:root,TMPDIR:root,XDG_CONFIG_HOME:root,LANG:'en_US.UTF-8',LC_ALL:'en_US.UTF-8'}
  function run(args,input){
    try{return execFileSync(cli,args,{input,env,timeout:14000,cwd:root,stdio:'pipe'})}
    catch{throw Error('La base témoin n’a pas pu être préparée.')}
  }
  run(['db-create','-p','-t','125',file],(password+'\n').repeat(2))
  const edit=group=>run(['mkdir',file,group],password+'\n')
  edit('Test libre')
  run(['add','-p',file,'Test libre/Compte exemple'],password+'\n'+key+'\n')
  const clean=()=>rmSync(root,{recursive:true,force:true})
  const clear=(dir,needles=[password,key,other])=>{
    for(const n of readdirSync(dir)){
      const p=join(dir,n),st=statSync(p)
      if(st.isDirectory())clear(p,needles)
      else if(st.isFile()&&needles.some(value=>readFileSync(p).includes(value)))throw Error('Valeur témoin écrite en clair.')
    }
  }
  return {file,root,password,key,other,edit,clean,clear}
}
