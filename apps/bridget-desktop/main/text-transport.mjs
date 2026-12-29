// La limite du protocole s'applique au corps final, consignes comprises.
export const bodyBytes=64*1024
// Capacité étendue uniquement pour le courrier direct du Bureau.
// Le journal de remise accepte 1 Mio par enveloppe. Garder la place des
// identifiants, du routage et des autres champs après encodage.
export const directBodyBytes=960*1024
export function checkTransport(body,beforeCopy=false,limit=bodyBytes){
  if(!body.isWellFormed())throw Error('Le texte assemblé contient un caractère incomplet. Vérifiez le message et son contexte.')
  const bytes=limit===directBodyBytes?Buffer.byteLength(JSON.stringify(body))-2:Buffer.byteLength(body)
  const excess=bytes-limit
  if(excess<=0)return
  const size=excess.toLocaleString('fr-FR')+(excess===1?' octet.':' octets.')
  const note=beforeCopy?' Aucune pièce transférée.':''
  throw Error('Avec les consignes et les références, le message dépasse la capacité de transmission de '+(limit===bodyBytes?'64':'960')+' Kio d’au moins '+size+
    ' Raccourcissez le texte ou joignez un fichier.'+note)
}
