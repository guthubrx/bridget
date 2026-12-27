// Le service choisit le motif. Aucune valeur de la page ne peut servir de preuve.
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const helper=fileURLToPath(new URL('../../../Helpers/BridgetPresence',import.meta.url))
const run=promisify(execFile)
export const missingPresence='Validation sur le Mac requise. Utilisez Touch ID ou un appareil associé pour valider cette demande.'
export function systemPresence(verify=async purpose=>{
  if(process.platform!=='darwin')return false
  const {stdout}=await run(helper,[purpose],{encoding:'utf8',timeout:30000,maxBuffer:1024,env:{PATH:'/usr/bin:/bin'}})
  return stdout==='confirmed\n'
}){
  let pending=false
  return async purpose=>{
    if(pending||!['browser','open','remote','share','remember'].includes(purpose))return false
    pending=true
    try{return await verify(purpose)===true}
    catch{return false}
    finally{pending=false}
  }
}
