// Seul l'outil d'origine consomme le fragment d'amorçage. Ne jamais le
// copier dans une requête, un formulaire, le stockage ou une trace du bureau.
if(location.hash.startsWith('#bt=')){
  location.replace('/outils'+location.search+location.hash)
}else if(location.pathname==='/bureau/'&&location.hash){
  // Après identification, une arrivée depuis la console peut revenir par
  // l’accueil du bureau. L’outil de gestion conserve sa propre autorisation.
  const intent=new URLSearchParams(location.hash.slice(1))
  const email=intent.get('compte')||''
  if(intent.size===4&&email.length<=254&&/^[a-z0-9.!#$%&'*+=?^_`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(email)&&
    ['antigravity','claude','codex'].includes(intent.get('moteur'))&&
    /^[a-z0-9._-]{1,80}$/i.test(intent.get('machine')||'')&&['connecter','changer'].includes(intent.get('action'))){
    location.replace('/outils?view=energy&tab=limits#'+intent.toString())
  }
}
