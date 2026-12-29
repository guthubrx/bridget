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
  return {query,project:p,revision:saved?.receipt?.revision,recipient:store.waiting.recipient(thread,a.id)}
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

// Le comptage a lieu dans la transaction d’insertion, après la lecture distante.
// Le seuil concerne les nouveaux messages. Un reçu, une reprise ou un rappel
// déjà accepté ne doivent jamais être refusés à cause d'un nouveau plafond.
export async function queuePolicy(store,bridge,thread){
  const {query,project,revision,recipient}=queueSelection(store,thread)
  const result=await bridge.limitInfo(project,query)
  const choice=result?.effective?.choice
  requireThat(result?.rule===query.rule&&result.level===query.level&&result.project===query.project&&
    result.profile===query.profile&&result.generation===query.generation&&result.work===query.work&&
    (choice?.mode==='off'||['warn','limit'].includes(choice?.mode)&&Number.isSafeInteger(choice.value)&&choice.value>0),unavailable)
  return ()=>{
    const current=queueSelection(store,thread)
    requireThat(current.recipient===recipient&&current.query.level===query.level&&current.revision===revision&&
      (query.level!=='work'||store.pref('personalAddress:'+query.profile,null)?.receipt?.address===result.scope?.agent),changed)
    if(choice.mode==='off')return {}
    const reached=!!store.one('SELECT 1 FROM waiting WHERE thread=? LIMIT 1 OFFSET ?',thread,choice.value-1)
    if(!reached)return {}
    return choice.mode==='limit'?{queueFull:choice.value}:{queueWarning:choice.value}
  }
}
