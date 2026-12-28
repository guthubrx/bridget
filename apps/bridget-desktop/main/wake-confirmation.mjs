// Le Bureau autonome et la fenêtre reliée au service doivent présenter
// exactement le même geste avant de transmettre une décision locale.
export function wakeConfirmation({name,due,label,action}){
  const when=new Date(due*1000).toLocaleString('fr-FR',{dateStyle:'long',timeStyle:'long'})
  const identity=name+' · '+when
  if(action==='withdraw')return ['Annuler ce rappel ?',identity,'Annuler le rappel',true]
  if(action!==undefined)throw Error('Action de rappel inconnue.')
  return ['Programmer un seul rappel en lecture seule ?',identity+'\n'+label,'Programmer']
}
