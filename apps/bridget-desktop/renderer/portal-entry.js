// Un lien ne peut que proposer une confirmation sur un appareil déjà associé.
if(location.pathname==='/bureau/'&&location.hash){
  const intent=new URLSearchParams(location.hash.slice(1))
  // Un lien de lecture vers une conversation ne porte aucun paramètre de
  // connexion. Le conserver pour que le Bureau sélectionne le bon poste.
  const threadLink=intent.has('fil')&&[...intent].every(([key,value])=>
    ['fil','poste','message','vue'].includes(key)&&intent.getAll(key).length===1&&
    (key==='message'?/^[1-9]\d{0,14}$/:/^[a-zA-Z0-9._:-]{1,160}$/).test(value))
  if(!threadLink)history.replaceState(history.state,'',location.pathname+location.search)
  const email=intent.get('compte')||''
  if(intent.size===4&&email.length<=254&&/^[a-z0-9.!#$%&'*+=?^_`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(email)&&
    ['antigravity','claude','codex'].includes(intent.get('moteur'))&&
    /^[a-z0-9._-]{1,80}$/i.test(intent.get('machine')||'')&&['connecter','changer'].includes(intent.get('action'))){
    window.bridgetAccountTarget={email,engine:intent.get('moteur'),machine:intent.get('machine'),action:intent.get('action')}
  }
}
