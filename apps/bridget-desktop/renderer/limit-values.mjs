// Ne pas arrondir un réglage existant lors d'un changement d'unité.
export const units=[['3600','Heures'],['60','Minutes'],['1','Secondes']]

export const LIMIT_RUBRICS=Object.freeze([
  {
    id:'conversations',
    title:'Conversations et exécution',
    keywords:'durée mission tour sommeil titre résumé local',
    rules:[
      {id:'work_seconds',label:'Durée des missions',kind:'duration',
        help:'Par tour des nouvelles missions. Un délai explicite plus court ou la date de fin du parent reste prioritaire.'},
      {id:'local_chat_seconds',label:'Durée d’une réponse locale',kind:'duration',
        help:'Pour les échanges locaux (Ollama). Sans plafond par défaut ; l’arrêt volontaire reste immédiat.'},
      {id:'local_title_seconds',label:'Rédaction de titre ou résumé',kind:'duration',
        help:'Délai d’une génération automatique de titre ou résumé. Le travail principal continue même si le titre échoue.'},
    ],
    consult:[
      {label:'Maintien d’une session au repos',value:'Sommeil adaptatif au repos uniquement',origin:'Moteur'},
      {label:'Arrêt volontaire (bouton Arrêter)',value:'Immédiat, sans délai imposé',origin:'Sécurité'},
    ]
  },
  {
    id:'models',
    title:'Modèles et consommation',
    keywords:'modèle quota fast standard repli changement classe',
    rules:[
      {id:'quota_wait_attempts',label:'Attentes de renouvellement quota',kind:'count',singular:'attente',plural:'attentes',
        help:'Nombre d’attentes automatiques sur quota épuisé. Attendre ne change jamais de modèle sans accord.'},
      {id:'graph_model_retries',label:'Changements de modèle par étape',kind:'count',singular:'changement',plural:'changements',
        help:'Nombre de replis de modèle autorisés sur une étape de plan avant échec.'},
    ],
    consult:[
      {label:'Substitution tacite de modèle',value:'Interdite sur refus de capacité ou de compte',origin:'Sécurité'},
      {label:'Fraîcheur d’affinité cache',value:'5 min (préférence non bloquante)',origin:'Catalogue'},
    ]
  },
  {
    id:'messages',
    title:'Messages et files',
    keywords:'file message attente envoi intervention reçu',
    rules:[
      {id:'queue_messages',label:'Messages en attente',kind:'count',singular:'message',plural:'messages',
        help:'Le seuil s’applique à chaque fil. Les messages déjà enregistrés restent dans la file.'},
    ],
    consult:[
      {label:'Pagination d’affichage en mémoire',value:'20 entrées par page (sans plafond de dépôts)',origin:'Bureau'},
      {label:'Reçu incertain',value:'Lecture du reçu obligatoire avant tout renvoi',origin:'Sécurité'},
    ]
  },
  {
    id:'context',
    title:'Images, fichiers et contexte',
    keywords:'brouillon texte caractère référence pièce image transfert taille',
    rules:[
      {id:'draft_characters',label:'Longueur du brouillon',kind:'count',singular:'caractère',plural:'caractères',
        help:'Points de code Unicode conservés dans la zone de saisie. Défaut : 150 000 caractères.'},
      {id:'reference_count',label:'Références jointes par message',kind:'count',singular:'référence',plural:'références',
        help:'Nombre de messages cités ou référencés dans un même envoi. Défaut : 100 références.'},
      {id:'piece_count',label:'Pièces jointes par message',kind:'count',singular:'pièce',plural:'pièces',
        help:'Inclut les pièces déjà jointes avant copie. Défaut : 100 pièces.'},
    ],
    consult:[
      {label:'Enveloppe conservée dans le journal',value:'1 Mio (960 Kio utiles en liaison compatible, 64 Kio en liaison ancienne)',origin:'Transport'},
      {label:'Transfert direct par blocs / Web',value:'2 Gio en transfert direct compatible ; 50 Mio/fichier et 32 Mio/image sur Web',origin:'Transport'},
      {label:'Fenêtre de contexte du modèle',value:'Fixée par le modèle choisi (indépendante de la saisie)',origin:'Fournisseur'},
    ]
  },
  {
    id:'agents',
    title:'Agents et délégations',
    keywords:'agent délégation mission plan étape lot concurrence profondeur budget',
    rules:[
      {id:'active_missions_per_owner',label:'Missions actives par parent',kind:'count',singular:'mission',plural:'missions',
        help:'Nombre maximal de missions simultanées pour un même parent. Défaut : 16.'},
      {id:'active_missions_total',label:'Missions actives sur le parc',kind:'count',singular:'mission',plural:'missions',
        help:'Plafond global d’admissions actives sur l’instance. Défaut : 128.'},
      {id:'delegation_depth',label:'Profondeur de délégation',kind:'count',singular:'niveau',plural:'niveaux',
        help:'Nombre maximal de sous-délégations imbriquées. Défaut : 32 niveaux.'},
      {id:'graph_steps',label:'Étapes par plan',kind:'count',singular:'étape',plural:'étapes',
        help:'Nombre maximal d’étapes dans un plan de délégation. Défaut : 256.'},
      {id:'graph_map_items',label:'Éléments par lot de plan',kind:'count',singular:'élément',plural:'éléments',
        help:'Taille maximale d’un lot (map). Défaut : 1 000 éléments (64 Kio par élément).'},
      {id:'graph_map_concurrency',label:'Exécutions simultanées par lot',kind:'count',singular:'exécution',plural:'exécutions',
        help:'Parallélisme maximal d’un lot. Sans plafond : adapté automatiquement aux postes disponibles.'},
      {id:'graph_budget_rounds',label:'Départs et reprises par plan',kind:'count',singular:'tour',plural:'tours',
        help:'Budget total de tours d’un plan. Défaut : 4 096 tours.'},
    ],
    consult:[
      {label:'Taille d’un élément de lot',value:'64 Kio UTF-8 après encodage',origin:'Transport'},
      {label:'Capacité physique des postes',value:'Borne effective des départs simultanés',origin:'Poste'},
    ]
  },
  {
    id:'wakes',
    title:'Réveils et automatisations',
    keywords:'réveil rappel sonde collectif fil membre préparation',
    rules:[
      {id:'wakes_per_author',label:'Rappels actifs par auteur',kind:'count',singular:'rappel',plural:'rappels',
        help:'Nombre de rappels programmés simultanément par un même auteur. Défaut : 16.'},
      {id:'wakes_total',label:'Rappels actifs au total',kind:'count',singular:'rappel',plural:'rappels',
        help:'Nombre total de rappels actifs sur l’instance. Défaut : 128.'},
      {id:'wake_preparations_24h',label:'Préparations de rappels sur 24 h',kind:'count',singular:'préparation',plural:'préparations',
        help:'Budget de préparations par auteur sur 24 h glissantes. Les sondes sans modèle restent comptées à part.'},
      {id:'thread_members',label:'Membres par fil collectif',kind:'count',singular:'membre',plural:'membres',
        help:'Nombre maximal de participants dans un fil collectif. Défaut : 256 membres.'},
    ],
    consult:[
      {label:'Intervalle minimal d’un rappel',value:'60 s entre deux déclenchements',origin:'Sécurité'},
      {label:'Rappels déjà programmés',value:'Conservés lors d’un changement de règle',origin:'Moteur'},
    ]
  },
  {
    id:'storage',
    title:'Stockage et conservation',
    keywords:'stockage pièce sortie rétention purge voix parole dictionnaire disque',
    rules:[
      {id:'piece_retention_days',label:'Conservation des pièces remises',kind:'days',singular:'jour',plural:'jours',
        help:'Durée avant retrait automatique des copies remises non utilisées. Désactiver désactive la suppression automatique.'},
      {id:'output_retention_days',label:'Conservation des sorties techniques',kind:'days',singular:'jour',plural:'jours',
        help:'Purge des sorties brutes anciennes. Les messages et réponses de la conversation ne sont jamais supprimés.'},
      {id:'speech_characters',label:'Longueur de lecture vocale',kind:'count',singular:'caractère',plural:'caractères',
        help:'Texte maximal envoyé à la synthèse vocale en une lecture. Défaut : 20 000 caractères.'},
    ],
    consult:[
      {label:'Copies en cours d’utilisation',value:'Protégées contre toute purge tant qu’un message ou travail les référence',origin:'Sécurité'},
      {label:'Réserve disque minimale',value:'17 Gio sur Mac, 5 Gio sur Linux (affichée avant copie)',origin:'Poste'},
    ]
  },
  {
    id:'network',
    title:'Réseau et connexions',
    keywords:'portail web session inactivité flux renouvellement association liaison',
    rules:[
      {id:'portal_inactivity_minutes',label:'Inactivité du portail Web',kind:'minutes',singular:'minute',plural:'minutes',
        help:'Délai sans geste avant verrouillage de la session Web. N’interrompt jamais un travail en cours.'},
      {id:'portal_session_hours',label:'Durée d’une session Web',kind:'hours',singular:'heure',plural:'heures',
        help:'Durée d’une session Web authentifiée avant reconnexion. Défaut : 8 h.'},
      {id:'portal_stream_minutes',label:'Renouvellement d’un flux Web',kind:'minutes',singular:'minute',plural:'minutes',
        help:'Durée d’un flux d’événements avant renouvellement transparent. Défaut : 60 min.'},
    ],
    consult:[
      {label:'Code et protection d’association',value:'Code valable 5 min, 8 tentatives/min, association 30 jours',origin:'Sécurité'},
      {label:'Exécution active lors d’un renouvellement',value:'Jamais interrompue par l’expiration d’un appel ou d’un flux',origin:'Transport'},
    ]
  },
])

export const LIMIT_RULES=new Map(
  LIMIT_RUBRICS.flatMap(rubric=>rubric.rules.map(r=>[r.id,{...r,rubricId:rubric.id,rubricTitle:rubric.title}]))
)

export function isDurationRule(rule){
  return LIMIT_RULES.get(rule)?.kind==='duration'||rule==='work_seconds'
}

export function durationField(seconds){
  if(seconds==null)return {unit:'3600',value:''}
  const unit=units.find(([n])=>seconds%Number(n)===0)[0]
  return {unit,value:seconds/Number(unit)}
}

export function asSeconds(value,unit){
  const seconds=value*Number(unit)
  if(!units.some(([n])=>n===unit)||!Number.isSafeInteger(value)||value<1||!Number.isSafeInteger(seconds))
    throw Error('Indiquez une durée entière positive. Pour retirer la limite, choisissez Désactiver.')
  return seconds
}

export function describeLimit(choice,rule){
  if(choice.mode==='inherit')return 'Hériter'
  const meta=LIMIT_RULES.get(rule)
  if(choice.mode==='off'){
    if(meta?.kind==='days')return 'Conservation sans suppression automatique'
    return 'Sans plafond'
  }
  const n=choice.value
  if(isDurationRule(rule)){
    const label=choice.mode==='limit'?'Limiter à ':'Prévenir après '
    return label+secondsLabel(n)
  }
  const label=choice.mode==='limit'?'Limiter à ':'Prévenir au-delà de '
  const singular=meta?.singular||(rule==='queue_messages'?'message':'unité')
  const plural=meta?.plural||(rule==='queue_messages'?'messages':'unités')
  return label+n.toLocaleString('fr-FR')+' '+(n===1?singular:plural)
}

export function secondsLabel(n){
  return [n>=3600?Math.floor(n/3600).toLocaleString('fr-FR')+' h':'',
    n%3600>=60?Math.floor(n%3600/60)+' min':'',n%60?n%60+' s':''].filter(Boolean).join(' ')
}
