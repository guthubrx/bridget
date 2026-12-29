// Un tour démarré, une attente et une réponse terminée ont des effets
// différents sur l'indicateur, le journal et le rythme d'actualisation.
export const working=status=>['running','starting','preparing','in_progress'].includes(status)
export const waitingStates=Object.freeze(['waiting','queued','pending'])
export const waiting=status=>waitingStates.includes(status)
export const activeTurn=status=>working(status)||waiting(status)
export const recordedTurn=status=>activeTurn(status)||['completed','failed','interrupted','cancelled','rolled_back'].includes(status)?status:'unknown'
