// Exécuté uniquement par les processus des essais portables. Le banc complet
// charge les bibliothèques réelles. Toute tentative de les utiliser ici fait
// échouer le contrôle, même si le service intercepte l'exception.
import {registerHooks} from 'node:module'

const excluded=new Set(['ws/wrapper.mjs','tts-kit.cjs','targets.mjs','ipaddr.js/lib/ipaddr.js','http-guard-kit.cjs']
  .map(path=>new URL('../main/vendor/'+path,import.meta.url).href))
const source=`
function refused(){
  process.exitCode=1
  throw Error("Cette dépendance requiert la recette complète du Bureau.")
}
export const resolveSubscriptionMachineTargets=refused,verifyPreparedConnections=refused
export default new Proxy(refused,{get:()=>refused})
`
registerHooks({
  resolve(specifier,context,next){
    if(specifier.startsWith('.')&&context.parentURL){
      const url=new URL(specifier,context.parentURL).href
      if(excluded.has(url))return {url,shortCircuit:true}
    }
    return next(specifier,context)
  },
  load(url,context,next){
    if(excluded.has(url))return {format:'module',source,shortCircuit:true}
    return next(url,context)
  }
})
