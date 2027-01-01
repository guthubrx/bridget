import {setTimeout as delay} from 'node:timers/promises'
import {personalThread} from './profile-addresses.mjs'
import {writable} from './custody.mjs'
import {requireThat,uuid} from './validation.mjs'

const changed='Le fil ou son destinataire a changé. Vérifiez le message avant de l’envoyer.'
const unavailable='Impossible de vérifier le seuil de la file. Vérifiez la liaison du projet. Votre texte est conservé.'

// La portée vient du fil sur le poste, jamais des paramètres de l’envoi.
// Sans adresse personnelle le projet reste la portée la plus précise.
export function queueSelection(store,thread){
  const f=store.getThread(thread)
  const p=store.must('projects',f.project)
  const a=store.must('agents',f.target)
  requireThat(!f.archived&&a.project===p.id,changed)
  const query={project:p.id,rule:'queue_messages',level:'project'}
  const {generation}=writable(store,a.id)
  const saved=store.pref('personalAddress:'+a.id,null)
  // Une adresse peut avoir été fermée pendant l'archivage du fil.
  // Une fois ce fil rouvert, attendre sa restauration au lieu de passer
  // provisoirement à la règle plus large du projet.
  if(a.kind==='auto'&&saved?.receipt?.archived===true&&personalThread(store,p.id,a.id)===thread)
    throw Error('Restauration de l’adresse du profil en cours. Vérifiez la liaison avant de reprendre cet envoi. Votre texte est conservé.')
  if(a.kind==='auto'&&saved?.receipt?.archived!==true&&saved){
    requireThat(uuid(saved.receipt?.address)&&saved.receipt.generation===generation,unavailable)
    Object.assign(query,{level:'work',profile:a.id,generation,work:f.id})
  }
  return {query,project:p,address:saved?.receipt?.address,owner:saved?.owner,revision:saved?.receipt?.revision,recipient:store.waiting.recipient(thread,a.id)}
}

// Garder la preuve originale dans la demande. Seul le maître choisit la
// durée à appliquer, après avoir contrôlé à nouveau la boîte du profil.
export function workTarget(store,thread,target){
  const saved=store.pref('personalAddress:'+target,null)
  if(!saved)return
  const {query,project,revision}=queueSelection(store,thread)
  const receipt=saved.receipt
  requireThat(query.profile===target&&query.level==='work'&&receipt?.profile===target&&receipt.archived===false&&
    saved.project===project.id&&saved.root===project.root&&saved.identity===project.identity&&
    uuid(saved.owner)&&saved.owner===store.pref('owner:'+project.identity,null)&&
    Number.isSafeInteger(revision)&&revision>0,changed)
  return {level:'profile',profile:target,generation:query.generation,address:receipt.address,revision,work:thread}
}

// Le relais peut encore avoir la preuve de la connexion précédente pendant
// la reconnexion. Refaire uniquement la lecture, jamais le dépôt ou l’arrêt.
const reconnectErrors=new Set([
  'Vérifiez la liaison du projet et le profil avant de consulter les limites.',
  'La liaison du projet a changé. Actualisez ses limites.',
  'Vérifiez la version de la liaison et le projet. Le projet reste à vérifier. Aucune limite confirmée.',
  'Liaison Bridget fermée. Vérifiez le reçu sans renvoyer la demande.',
  'Session Bridget interrompue.'
])
async function readQueueLimit(bridge,initial,check){
  const waits=[150,450,1000,1800]
  const until=performance.now()+4000
  for(let i=0;;i++){
    try{return await bridge.limitInfo(initial.project,initial.query)}
    catch(error){
      if(!reconnectErrors.has(error?.message))throw error
      if(i===waits.length||performance.now()+waits[i]>until)
        throw Error('Envoi impossible pour le moment. Votre brouillon est conservé. Réessayez quand le projet sera reconnecté.',{cause:error})
      await delay(waits[i])
      check()
    }
  }
}

// Le comptage a lieu dans la transaction d’insertion, après la lecture distante.
// Le seuil concerne les nouveaux messages. Un reçu, une reprise ou un rappel
// déjà accepté ne doivent jamais être refusés à cause d'un nouveau plafond.
export async function queuePolicy(store,bridge,thread){
  const initial=queueSelection(store,thread)
  const {query,project,revision,recipient,address,owner}=initial
  const check=()=>{
    const current=queueSelection(store,thread)
    requireThat(current.recipient===recipient&&current.query.level===query.level&&current.revision===revision&&
      current.address===address&&current.owner===owner&&current.query.profile===query.profile&&
      current.query.generation===query.generation&&current.project.id===project.id&&
      current.project.identity===project.identity&&current.project.root===project.root,changed)
  }
  const result=await readQueueLimit(bridge,initial,check)
  const choice=result?.effective?.choice
  requireThat(result?.rule===query.rule&&result.level===query.level&&result.project===query.project&&
    result.profile===query.profile&&result.generation===query.generation&&result.work===query.work&&
    (choice?.mode==='off'||['warn','limit'].includes(choice?.mode)&&Number.isSafeInteger(choice.value)&&choice.value>0),unavailable)
  return ()=>{
    check()
    requireThat(query.level!=='work'||address===result.scope?.agent,changed)
    if(choice.mode==='off')return {}
    const reached=!!store.one('SELECT 1 FROM waiting WHERE thread=? LIMIT 1 OFFSET ?',thread,choice.value-1)
    if(!reached)return {}
    return choice.mode==='limit'?{queueFull:choice.value}:{queueWarning:choice.value}
  }
}
