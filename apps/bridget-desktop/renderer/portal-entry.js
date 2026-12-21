// Seul l'outil d'origine consomme le fragment d'amorçage. Ne jamais le
// copier dans une requête, un formulaire, le stockage ou une trace du bureau.
if(location.hash.startsWith('#bt=')){
  location.replace('/outils'+location.search+location.hash)
}
