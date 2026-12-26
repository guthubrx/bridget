// Détailler une erreur sans recopier l'adresse complète, un jeton ou un
// argument d'authentification. Aucun en-tête ou corps de requête.
export function cleanReport(input){
  return String(input||'').slice(0,2000)
    .replace(/[\p{Cc}\p{Cf}]/gu,' ')
    .replace(/\b(?:password|passwd|secret|auth(?:orization)?|bearer|clef?|clé|access[_-]?key|token|key|cookie|mot de passe|session|signature|api[_-]?key|passphrase)\b.*$/i,'[valeur masquée]')
    .replace(/(?:https?|wss?):\/\/[^\s]+/gi,s=>{
      try{const u=new URL(s);return u.hostname+u.pathname}catch{return '[adresse]'}
    })
    .replace(/[?#][^\s]*/g,'')
    .replace(/(?:\/(?:home|Users|private|var)\/)[^\s]+/gi,'[chemin]')
    .replace(/[^\s]+@[^\s]+/g,'[adresse]')
    .replace(/\b[A-Za-z0-9_+/=-]{20,}\b/g,'[identifiant]')
    .replace(/\s+/g,' ').trim().slice(0,280)
}
export function eventReport(label,detail){
  const prefix=label==='network'?'Réseau':label==='error'?'Erreur de la page':'Console'
  return prefix+' · '+(cleanReport(detail)||'Détail indisponible')
}
