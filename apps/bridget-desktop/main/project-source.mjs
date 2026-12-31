import {environment,run} from './system.mjs'
import {requireThat} from './store.mjs'

// Les données du champ ne sont jamais interprétées comme une commande.
export function repository(value){
  const invalid='Indiquez une URL Git HTTPS ou SSH sans secret, ou un dépôt GitHub de la forme propriétaire/dépôt.'
  requireThat(typeof value==='string'&&value.length<=2048&&!/[\s\\?#]/u.test(value),invalid)
  if(/^[a-z0-9][a-z0-9-]*\/[a-z0-9_][a-z0-9_.-]*$/i.test(value))return 'https://github.com/'+value
  if(/^git@[\w.-]+:[\w.-]+\/[\w./-]+$/u.test(value))return value
  let url
  try{url=new URL(value)}catch{throw Error(invalid)}
  requireThat(/^(https|ssh):\/\//.test(value)&&!url.password&&(!url.username||url.protocol==='ssh:'&&url.username==='git')&&
    url.hostname&&url.pathname!=='/'&&!/^https:\/\/[^/]*@/i.test(value),invalid)
  return url.href
}
export async function initializeGit(path,origin){
  const env={...environment(),GIT_ALLOW_PROTOCOL:'https:ssh',GIT_TERMINAL_PROMPT:'0',
    GIT_SSH_COMMAND:'ssh -o BatchMode=yes -o StrictHostKeyChecking=yes'}
  const args=origin?['clone','--',origin,'.']:['init','.']
  try{
    await run('/usr/bin/git',['-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false',
      '-c','submodule.recurse=false',...args],{cwd:path,env,timeout:110000})
  }catch{
    throw Error((origin?'Clonage impossible. Vérifiez l’adresse et les accès Git du poste.':'Initialisation Git impossible. Vérifiez Git sur ce poste.')+
      ' Avant de recommencer, vérifiez le dossier créé dans '+path+'.')
  }
}

// Le service du poste Mac ouvre le sélecteur système dans la session graphique.
// Une page web ne dispose pas du chemin absolu du dossier choisi.
const choose=`on run argv
  activate
  try
    set baseFolder to POSIX file (item 1 of argv) as alias
    set chosen to choose folder with prompt "Bridget · Choisir le dossier" default location baseFolder
    return POSIX path of chosen
  on error number -128
    return ""
  end try
end run`
let selecting=false
export async function selectFolder(path){
  requireThat(process.platform==='darwin','Le Finder est disponible sur un Mac. Utilisez la saisie du chemin sur ce poste.')
  requireThat(!selecting,'Une fenêtre de choix est déjà ouverte sur ce Mac.')
  selecting=true
  try{
    return (await run('/usr/bin/osascript',['-e',choose,path],{timeout:110000})).replace(/\n$/,'')
  }catch{
    throw Error('Sélection indisponible sur ce Mac. Vérifiez la session ouverte ou saisissez le chemin.')
  }finally{selecting=false}
}
