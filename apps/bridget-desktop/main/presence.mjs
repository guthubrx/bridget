import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const helper=fileURLToPath(new URL('../../../Helpers/BridgetPresence',import.meta.url))
const purposes=['browser','open','remote','share','remember']
export const missingPresence='Validation requise sur le Mac. Utilisez Touch ID ou le mot de passe de votre session macOS.'
function start(purpose){
  if(process.platform!=='darwin')return null
  return spawn(helper,[purpose],{stdio:['pipe','pipe','ignore'],env:{PATH:'/usr/bin:/bin'}})
}

// Seul le processus macOS garde la validation. Le service l’interroge à
// chaque opération, après les contrôles propres au navigateur et au coffre.
export function systemPresence(launch=start){
  let session,pending,closed=false
  function stop(child){
    if(!child||session!==child)return
    session=null
    child.stdin.end()
    pending?.(false)
  }
  async function verify(purpose){
    if(closed||pending||!purposes.includes(purpose))return false
    const fresh=!session
    if(fresh){
      try{session=launch(purpose)}catch{return false}
      if(!session)return false
      const child=session
      const end=()=>stop(child)
      child.once('error',end)
      child.once('exit',end)
      child.stdin.once('error',end)
      child.stdout.once('error',end)
      child.stdout.once('end',end)
    }
    const child=session
    return new Promise(resolve=>{
      let buffer=''
      const receive=chunk=>{
        buffer+=chunk
        if(buffer==='confirmed\n')pending(true)
        else if(!'confirmed\n'.startsWith(buffer))stop(child)
      }
      const timer=setTimeout(()=>stop(child),fresh?60000:3000)
      pending=ok=>{
        clearTimeout(timer)
        child.stdout.off('data',receive)
        pending=null
        resolve(ok)
      }
      child.stdout.on('data',receive)
      if(!fresh)child.stdin.write('check\n')
    })
  }
  verify.close=()=>{closed=true;stop(session)}
  return verify
}
