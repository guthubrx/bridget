# Fluidité et continuité de l’agent

Statut In Progress, 2 janvier 2027. Dépendances 366 à 369, 374, 377 à 383.

Demande initiale de François. Reprendre le meilleur sur toutes les optimisations discutées. Un agent lancé en terminal doit être aussi fluide dans le Bureau que celui créé dans le Bureau.

## Demande reformulée

Démarrer sur l’une ou l’autre surface, retrouver immédiatement les mêmes événements publics, agir depuis les deux et fermer une vue sans perdre le travail. Maîtriser données, délais et coût dès le premier échange et après coupure. Éprouver le tout sur des fils de plusieurs jours, avec pièces, délégations et échanges concurrents. Aucun accès nouveau, aucune approbation automatique, aucune écriture dans les journaux privés du fournisseur. Conserver les originaux, même hors Kairn. Aucun redémarrage de T3.

## Parcours et résultats

- FR01 P0 Un agent interactif compatible survit à la fermeture de sa vue. Un arrêt explicite reste distinct.
- FR02 P0 Les deux fenêtres partagent l’exécution, les messages, les interruptions et les questions autorisées. Une réponse ou une décision ne produit qu’un effet.
- FR03 P0 Afficher le texte, les étapes publiques et les détails autorisés en direct, y compris dans deux tuiles. Réparer les trous dans l’ordre sans exposer de contenu privé.
- FR04 P0 Retrouver la fin du fil dès validation des droits, même après rechargement, sans attendre la recherche historique. Un changement de poste, de session ou de droit invalide la lecture concernée.
- FR05 P0 Enregistrer avant remise, laisser naviguer, réconcilier une remise incertaine sans réexécuter à l’aveugle.
- FR06 P1 Après une déconnexion, reprendre au dernier événement validé. Ouvrir les échanges antérieurs sur demande, interdire les ruptures silencieuses.
- FR07 P1 Une seule pièce par contenu et périmètre autorisé dans le stockage partagé. Une miniature sert à naviguer. L’original intègre reste accessible pour décider. Aucun ancien original ne transite à la simple réouverture.
- FR08 P1 Conserver les conversations et reçus. Nettoyer selon les délais configurés uniquement les données reconstructibles. Distinguer stockage natif, stockage du Bureau et octets transférés.
- FR09 P1 Conserver le sens des messages et la traçabilité, livrer les passations une seule fois. Comparer les jetons sur un même corpus de messages directs, cible sous 40 jetons techniques moyens.
- FR10 P1 Sur incident, reprendre selon les comptes, budgets, délais et fournisseurs autorisés. Toute exécution dont l’issue est inconnue reste en vérification, sans nouvelle exécution concurrente.
- FR11 P1 Distinguer travail du pilote et des enfants. Détecter les attentes anormales selon le réglage utilisateur, garder les enfants et leurs résultats accessibles lors d’une reprise.
- FR12 P2 Transférer au poste autorisé si disponible après preuve d’arrêt, avec les pièces, décisions, tâches et droits nécessaires. Si la preuve manque, préserver la demande.

## Acceptation

Sur 20 passages minimum par parcours, comparer le 95e centile du même scénario, avec délais réseau décrits. Cibles en ms pour changement de tuile 50, affichage autorisé en cache 100, première page froide 1000, opération visible 250, enregistrement 300, remise au moteur disponible 750 et retour de liaison 2000. Séparer moteur, modèle, poste, réseau et peinture. Compter les octets et les doubles effets. Les essais isolés ne qualifient pas le parc. Les capacités indisponibles restent signalées.

### Consommation dans l’espace de travail

Depuis une conversation du Bureau, ouvrir Consommation dans un onglet unique. Un nouveau clic le sélectionne. Déplacer cet onglet à côté du dialogue, changer de période et revenir à la saisie conserve le fil et son brouillon. Garder la page autonome pour un lien direct, le mode compact et la consultation hors ligne.

Le Bureau suit aussi les tours déclenchés par une sollicitation Bridget, un réveil ou un fil partagé. Il indique leur origine, leur progression et leur fin, sans exposer les textes privés du fil.
