// Le journal peut contenir des chemins, des clés et des sorties privées.
// Seuls des libellés fixes traversent la liaison avec le Bureau.
function reading(args){
  if(/\.(png|jpe?g|webp|avif)\b/i.test(args))return 'Lecture d’une image'
  if(/\.(jsonl?|csv|tsv|ya?ml)\b/i.test(args))return 'Lecture de données'
  if(/\.(m?js|tsx?|jsx|rs|py|css|html|vue|go|sh)\b/i.test(args))return 'Lecture du code'
  if(/\.(md|txt|rst)\b/i.test(args))return 'Lecture d’un document'
  if(/\.log\b/i.test(args))return 'Lecture du journal'
  return 'Lecture de fichier'
}

const actions={
  rg:'Recherche de texte',grep:'Recherche de texte',find:'Recherche de fichiers',ls:'Liste des fichiers',
  wc:'Comptage des lignes et des mots',du:'Mesure de l’espace utilisé',df:'Vérification de l’espace libre',
  diff:'Comparaison de fichiers',cmp:'Comparaison de fichiers',shasum:'Vérification des empreintes',
  ps:'Liste des processus',lsof:'Vérification des fichiers ouverts',mkdir:'Création de dossier',
  cp:'Copie de fichiers',mv:'Déplacement de fichiers',rm:'Suppression de fichiers',
  scp:'Transfert de fichiers',rsync:'Synchronisation des fichiers',ssh:'Commande à distance',
  curl:'Requête réseau',wget:'Téléchargement',sleep:'Temporisation',sqlite3:'Accès à la base de données',
  ffmpeg:'Traitement audio ou vidéo',ffprobe:'Inspection du média',pytest:'Exécution des tests',
  eslint:'Vérification du code',oxlint:'Vérification du code',playwright:'Pilotage du navigateur',
  iris:'Suivi de la livraison',roadmap:'Suivi du projet dans Kairn',bridget:'Opération dans Bridget',
  gh:'Opération sur GitHub',vite:'Lancement du serveur de développement'
}
const gitActions={status:'Vérification de l’état du dépôt',diff:'Comparaison des modifications',log:'Lecture de l’historique Git',
  fetch:'Actualisation des références Git',push:'Publication Git',commit:'Enregistrement des modifications',show:'Lecture d’une révision'}
function describe(part){
  const words=part.trim().replace(/['"]+$/,'').split(/\s+/,64)
  while(words.length&&/^(?:\w+=|env$|nice$|-n$|\d+$|command$)/.test(words[0]))words.shift()
  const name=words.shift()?.split('/').pop()
  const args=words.join(' ')
  if(!name)return
  if(name==='cat'&&/(?:^|\s)>>?/.test(args))return 'Écriture de fichier'
  if(name==='sed'&&words.includes('-i'))return 'Modification de fichier'
  if(['cat','head','tail','less','more'].includes(name)||name==='sed')return reading(args)
  if(name==='git'){
    const sub=words[0]==='-C'?words[2]:words[0]
    return Object.hasOwn(gitActions,sub)?gitActions[sub]:'Opération Git'
  }
  if(['magick','convert','identify'].includes(name)){
    if(name==='identify'||words[0]==='identify')return 'Inspection d’une image'
    if(words[0]==='compare')return 'Comparaison d’images'
    if(words.includes('-resize'))return 'Redimensionnement d’une image'
    return 'Traitement d’image'
  }
  if(['npm','pnpm','npx','yarn','bun','cargo','make','node','deno'].includes(name)){
    const task=words[0]==='run'?words[1]:words[0]
    if(task==='playwright')return actions.playwright
    if(/^(?:--test|test|vitest|jest|e2e)(?:$|:|-)/.test(task))return 'Exécution des tests'
    if(['build','release'].includes(task))return 'Construction du projet'
    if(['check','lint','clippy','typecheck'].includes(task))return 'Vérification du code'
    if(['install','ci'].includes(task))return 'Installation des dépendances'
    if(name==='node')return 'Exécution d’un script JavaScript'
    return 'Exécution d’une tâche du projet'
  }
  if(/^python(?:3(?:\.\d+)?)?$/.test(name)){
    if(words[0]==='-m'&&['pytest','unittest'].includes(words[1]))return 'Exécution des tests'
    return 'Exécution d’un script Python'
  }
  if(Object.hasOwn(actions,name))return actions[name]
}

export function terminalActivity(p){
  if(p.kind==='file')return 'Modification de fichier'
  if(p.kind==='tool'){
    const type=String(p.tool_type||p.tool_name||p.text||'').split(/\s+/,1)[0].toLowerCase()
    const tools={context_compaction:'Résumé de la conversation',read:'Lecture de fichier',grep:'Recherche de texte',
      glob:'Recherche de fichiers',edit:'Modification de fichier',write:'Écriture de fichier',
      view_image:'Inspection d’une image',websearch:'Recherche sur le Web',webfetch:'Consultation d’une page web'}
    return Object.hasOwn(tools,type)?tools[type]:'Utilisation d’un outil'
  }
  if(typeof p.text!=='string')return 'Commande'
  // Limiter la lecture à la ligne de lancement. Ignorer le corps des scripts.
  const line=p.text.slice(0,4096).split(/\r?\n/,1)[0]
    .replace(/^\s*(?:\S*\/)?(?:zsh|bash|sh|fish)\s+-[il]*c\s+['"]?/,'')
  let fallback
  for(const part of line.split(/&&|;|\|\|/)){
    const label=describe(part.split('|',1)[0])
    if(label===actions.mkdir)fallback=label
    else if(label)return label
  }
  return fallback||'Commande du terminal'
}
