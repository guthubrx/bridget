// Un tour démarré, une attente et une réponse terminée ont des effets
// différents sur l'indicateur, le journal et le rythme d'actualisation.
export const working=status=>['running','starting','preparing','in_progress'].includes(status)
export const waitingStates=Object.freeze(['waiting','queued','pending'])
export const waiting=status=>waitingStates.includes(status)
export const activeTurn=status=>working(status)||waiting(status)
export const recordedTurn=status=>activeTurn(status)||['completed','failed','interrupted','cancelled','rolled_back'].includes(status)?status:'unknown'

// Une mission native ne permet pas de limiter l’arrêt à la réponse en cours.
export function interruptionQuestion(expected){
  return expected?.stopMission===true?
    ['Arrêter la mission en cours ?', 'La mission entière s’arrêtera. Les fichiers déjà écrits seront conservés. Une fois l’arrêt confirmé, ce message passera en premier avec le modèle choisi.', 'Arrêter et envoyer',false]:
    ['Interrompre cette réponse ?', 'Le message sélectionné partira après confirmation de l’arrêt.', 'Interrompre et envoyer',true]
}
