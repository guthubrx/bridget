// Ce motif distingue un clic explicite pour les départs automatiques.
// En conversation, le modèle enregistré dans le profil ou le fil suffit.
export const manualModel='Le modèle a été choisi manuellement dans le sélecteur. Une substitution ne respecterait pas ce choix.'

// La fraîcheur du relevé de consommation et celle des capacités sont indépendantes.
export function serviceAvailable(row,now=Date.now()/1000){
  return row.serviceUntil!=null?row.serviceUntil>now:row.fresh??!row.stale
}
