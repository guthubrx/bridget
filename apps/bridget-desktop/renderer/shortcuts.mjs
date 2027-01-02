// Les touches de saisie (composition, suggestions et saut de ligne) restent à l’éditeur.
export const bindings=[
  ['enter','Entrée'],['cmd','⌘ Entrée'],['ctrl','Ctrl + Entrée'],
  ['cmdShift','⌘ Maj + Entrée'],['ctrlShift','Ctrl + Maj + Entrée'],['off','Désactivé']
]
export const defaults={send:'enter',sendNow:'cmd'}
export function shortcuts(value){
  const {send=defaults.send,sendNow=defaults.sendNow}=value||{}
  if(![send,sendNow].every(key=>bindings.some(([id])=>id===key))||send===sendNow&&send!=='off')
    throw Error('Choisissez un raccourci différent pour chaque action.')
  return {send,sendNow}
}
export function keyboardAction(e,value){
  if(e.key!=='Enter'||e.isComposing||e.keyCode===229||e.defaultPrevented||e.altKey||e.ctrlKey&&e.metaKey)return
  const modifier=e.metaKey?'cmd':e.ctrlKey?'ctrl':''
  if(e.shiftKey&&!modifier)return
  const key=modifier?modifier+(e.shiftKey?'Shift':''):'enter'
  const keys=shortcuts(value)
  if(keys.sendNow===key)return 'sendNow'
  if(keys.send===key)return 'send'
}
export function shortcutHint(action,value){
  const key=shortcuts(value)[action]
  return key==='off'?'':' '+bindings.find(([id])=>id===key)[1]+'.'
}
export const immediateGesture=(name,p)=>name==='held'&&p.operation==='interrupt'&&!!p.expected?.control||
  name==='send'&&!!p.immediate||name==='promoteMessage'&&!!p.thread&&!!p.key

export function stopQuestion(args){
  return args?.stopTree===true?
    ['Arrêter aussi les sous-agents ?','L’agent a répondu. Si vous arrêtez la mission, ses sous-agents s’arrêteront aussi.','Tout arrêter']:
    ['Annuler le travail en cours ?','Les messages et les reçus resteront disponibles.','Demander l’arrêt']
}
