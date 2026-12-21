import { execFile } from 'node:child_process'
import { homedir, userInfo } from 'node:os'
import { join } from 'node:path'
import { existsSync } from 'node:fs'

export function environment() {
  const HOME=homedir()
  return {HOME,USER:userInfo().username,LOGNAME:userInfo().username,
    PATH:[join(HOME,'.local/bin'),'/opt/homebrew/bin','/usr/local/bin','/usr/bin','/bin','/usr/sbin','/sbin'].join(':'),
    LANG:'fr_FR.UTF-8', LC_CTYPE:'UTF-8', TMPDIR:process.env.TMPDIR||'/tmp'}
}

export function program(name) {
  const path=environment().PATH.split(':').map(dir=>join(dir,name)).find(candidate=>existsSync(candidate))
  if (!path) throw Error('Programme absent du poste ('+name+').')
  return path
}

export function run(file,args,{cwd,env=environment(),timeout=15000,maxBuffer=4*1024*1024,input,structured=false}={}) {
  return new Promise((resolve,reject)=>{
    const child=execFile(file,args,{cwd,timeout,maxBuffer,encoding:'utf8',env,shell:false,windowsHide:true},(error,stdout,stderr)=>{
      if(error?.killed || error?.code==='ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
        reject(Error('Délai ou limite de lecture dépassé. Vérifiez le reçu avant toute nouvelle action.'));return
      }
      if(structured && stdout.trim()) {
        try {
          const result=JSON.parse(stdout)
          if(!error && result?.status!=='error') {resolve(result);return}
          const issue=Error(String(result?.message||result?.next_action||result?.error||result?.code||'Opération refusée.').slice(0,1000))
          issue.code=result?.code
          reject(issue);return
        } catch { /* Une sortie non structurée ne vaut pas confirmation. */ }
      }
      if(error||structured) reject(Error(stderr.trim().slice(0,900)||'Réponse du programme illisible.'))
      else resolve(stdout)
    })
    child.stdin.on('error',()=>{})
    child.stdin.end(input)
  })
}

// Ces appels consultent une source. Ils ne représentent jamais l'issue d'un
// envoi. Le détail du programme reste dans le processus principal.
export async function readService(name,subject,read){
  try{return await read()}
  catch(cause){
    const detail=String(cause.message||'')
    const late=/timed?\s*out|délai.*dépass|time_?out|expiration du délai/i.test(detail)
    const absent=cause.code==='ENOENT'||detail.startsWith('Programme absent')
    const message=absent?'Vérifiez l’installation de '+name+' et le dossier du projet avant de consulter '+subject+'.':
      late?name+' n’a pas répondu à temps pour afficher '+subject+'. Actualisez la vue quand la liaison revient.':
      'Impossible de lire '+subject+' dans '+name+'. Vérifiez la liaison et le projet, puis actualisez.'
    throw Object.assign(Error(message,{cause}),{code:cause.code})
  }
}
