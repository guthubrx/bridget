import {randomUUID} from 'node:crypto'
import {isDeepStrictEqual as same} from 'node:util'
import {requireThat,uuid} from './validation.mjs'

const refresh='Actualisez les limites et vérifiez de nouveau le réglage avant de le confirmer.'
const uncertain='Enregistrement non confirmé. Relisez la règle avant toute nouvelle modification.'
const fields=(obj,keys)=>obj&&typeof obj==='object'&&!Array.isArray(obj)&&
  Object.keys(obj).length===keys.length&&keys.every(k=>Object.hasOwn(obj,k))

// La fenêtre désigne la sélection. Seule la liaison du projet donne la portée
// enregistrable. Le poste de gestion contrôle les droits à chaque opération.
export function limitChanges(){
  const pending=new Map()
  return async function change({actor,station,manager,params,inspect,manage}){
    if(params.action==='prepare'){
      requireThat(fields(params,['action','selection'])&&fields(params.selection?.preview,['revision','choice']),refresh)
      const selection=structuredClone(params.selection)
      const item={station,manager,selection}
      pending.set(actor,item)
      try{
        const {preview,...query}=selection
        const before=await inspect(query)
        requireThat(before.revision===preview.revision&&before.rule===query.rule,refresh)
        requireThat(!same(before.local,preview.choice),'Cette valeur est déjà enregistrée.')
        const view=await inspect(selection)
        requireThat(same(before.scope,view.scope)&&view.revision===before.revision&&view.rule===before.rule,refresh)
        const {scope,...display}=view
        const {rule}=selection
        const command={section:'limits',action:'preview',scope,rule,...preview}
        const checked=await manage(command)
        requireThat(pending.get(actor)===item&&checked?.rule===rule&&same(checked.scope,scope)&&
          checked.revision===preview.revision&&same(checked.local,preview.choice)&&
          same(view.local,checked.local)&&same(view.effective,checked.effective),refresh)
        item.view=view
        item.confirmation=randomUUID()
        return {confirmation:item.confirmation,view:display}
      }catch(error){
        if(pending.get(actor)===item)pending.delete(actor)
        throw error
      }
    }
    const item=pending.get(actor)
    requireThat(fields(params,['action','confirmation'])&&params.action==='apply'&&uuid(params.confirmation)&&
      item?.station===station&&item.manager===manager&&params.confirmation===item.confirmation,refresh)
    // Consommer la confirmation avant le premier appel asynchrone.
    pending.delete(actor)
    const {selection,view}=item
    const {preview,...query}=selection
    const current=await inspect(selection)
    requireThat(same(current,view)&&!pending.has(actor),refresh)
    let refusal
    try{
      await manage({section:'limits',action:'set',rule:query.rule,scope:view.scope,...preview})
    }catch(error){
      refusal=error?.message
    }
    // Une coupure après écriture ne justifie jamais un second envoi.
    let saved
    try{saved=await inspect(query)}catch{throw Error(uncertain)}
    const {scope,...display}=saved
    requireThat(same(scope,view.scope)&&saved.rule===view.rule&&
      saved.revision===view.revision+1&&
      same(saved.local,view.local)&&same(saved.effective,view.effective),refusal||uncertain)
    return {view:display}
  }
}

// Seul le poste qui détient la session privée contacte la console. L'adresse
// de la route et le nom de la section ne viennent jamais d'un pair.
export async function administerLimit(request,command){
  const msg='Vérifiez la portée et le seuil du réglage.'
  requireThat(fields(command,['section','action','rule','scope','revision','choice'])&&
    command.section==='limits'&&['preview','set'].includes(command.action)&&
    ['work_seconds','queue_messages'].includes(command.rule)&&
    Number.isSafeInteger(command.revision)&&command.revision>=0,msg)
  const {scope,choice}=command
  const keys=['project','agent','work']
  requireThat(scope&&fields(scope,keys.slice(0,Object.keys(scope).length))&&
    (!('project' in scope)||typeof scope.project==='string'&&/^[a-f0-9]{64}$/.test(scope.project))&&
    (!('agent' in scope)||uuid(scope.agent))&&(!('work' in scope)||uuid(scope.work)),msg)
  requireThat(fields(choice,['mode'])&&['off','inherit'].includes(choice.mode)||
    fields(choice,['mode','value'])&&['limit','warn'].includes(choice.mode)&&Number.isSafeInteger(choice.value)&&choice.value>0,msg)
  try{return await request('settings/instance',command)}
  catch(e){throw Error(e?.refusal||uncertain)}
}
