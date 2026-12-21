# Audit de reutilisation de l'existant - Bureau unifié

## Decision

Statut: PASS
Date: 2026-12-21
Feature dir: /Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-338-bureau-unifie/specs/338-bureau-unifie

La console et le bureau disposent déjà des mesures, des mandats et du choix d'exécution. Il manque la lecture croisée, les preuves de rattachement et les parcours de retour. Aucun nouveau gestionnaire de flotte ni troisième historique.

## Synthese

| Metrique | Valeur |
|---|---:|
| Items extraits du plan | 14 |
| Items audites | 14 |
| Reutilisations deja prevues | 10 |
| Existants potentiellement pertinents | 4 |
| Duplications evidentes | 0 |
| Regles/memoires applicables | 5 |
| Specs existantes applicables | 8 |

## Reutilisations correctement identifiees

Les chemins des composants du bureau sont relatifs à /Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-338-bureau-unifie/apps/bridget-desktop. Les sources du service se trouvent dans /Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-338-bureau-unifie/crates/bridget-daemon/src.

| Item du plan | Existant reutilise | Preuve | Commentaire |
|---|---|---|---|
| Connexion navigateur | Portail | main/web.mjs:77 | Appareil, origine et identité |
| Appels entre postes | Pairs | main/peers.mjs:74 | Autorité par poste dans main/server.mjs |
| Journal et état des fils | Magasin | main/store.mjs:31 | Aucune autre base |
| Historique | Origines et tours | main/history.mjs:14 | Gardes de main/custody.mjs:51 |
| Navigation | Coque et arbre | renderer/layout.mjs:84, renderer/navigation.mjs:116 | Composer et volet conservés |
| Périmètres | Préférences | renderer/settings.mjs:377 | Modale commune |
| Demandes | Reçus et questions | main/service.mjs:99, renderer/receipts.mjs:86 | Même confirmation |
| Routage | Catalogue et sélecteur | main/bridge.mjs:77, renderer/picker.mjs:174 | Sans autre routeur |
| Abonnements | Fenêtres communes | renderer/subscriptions.mjs:35 | Même regroupement |
| Tarifs, machines et incidents | Lectures protégées existantes | convergence_metrics.rs:1783, console_activity.rs:890, console_ui.rs:1866 et 1951 | Coûts calculés à la source |

## Existant potentiellement pertinent non mentionne

| Item du plan | Existant proche | Preuve | Decision attendue |
|---|---|---|---|
| Lecture fine privée | Agrégats sans demande | convergence_metrics.rs:2100 | Créer lecture bornée en lecture seule et hors boucle |
| Attribution au message | Appel importé et travail local | main/history.mjs:35, main/store.mjs:66 | Créer résolution exacte sans copie durable |
| Vues croisées, calculs et styles | Flux du fil et graphes Web | renderer/conversation.mjs:151, console_activity.rs:890 | Créer les parcours partagés dans la coque |
| Routage des favoris et contrôles | Normalisation des vues et essais navigateur | console_ui.rs:2316, test/browser.mjs:77 | Ajouter règle d'entrée réversible et scénarios dédiés |

## Duplications evidentes

Aucune. Le calcul du prix, le lancement d'une tâche, le lecteur de l'historique, les confirmations et le gestionnaire de l'identité conservent leur propriétaire.

## Memoires et regles applicables

| Source | Regle | Impact sur le plan |
|---|---|---|
| AGENTS.md | Confidentialité spécifique au bureau et livraison | Aucun dépôt public ni redémarrage externe |
| Constitution utilisateur | Réutilisation, tests et entretien | Lecture avant ajout, preuves et retour |
| Mémoire du projet | Contrôles de livraison | Réemploi du compagnon inchangé |
| Standards utilisateur | Confidentialité et droits | Liste blanche des retours et des actions |
| Grammaire du produit | Composants communs | Mesures à plusieurs largeurs et inspection visuelle |

## Specs livrees applicables

| Spec | Pattern deja etabli | Impact |
|---|---|---|
| 318 | Estimation par modèle | Réutilisation |
| 319 | Activité et graphes | Lien par référence |
| 321 | Choix du compte | Pas de bascule après admission |
| 326 | Héritage | Choix ponctuel explicite |
| 333 | Bureau privé | Conserver l'interface et les outils |
| 334 | Postes | Respect de la garde |
| 335 | Mandats | Aucune confirmation depuis une mesure |
| 337 | Historique | Origines et copies héritées |

## Journal de recherche

| Requete | Portee | Resultat |
|---|---|---|
| rg overview, measurement, usage_samples, admission, activity, incident | bureau | Pas de lecture des mesures |
| rg usage_attribution, query_usage_analytics, estimate_tokens_cost_breakdown | service | Attribution agent et montants agrégés |
| rg console, normalize_console_view, embed, createPortal, allowedRemote | service et bureau | Deux autorisations |
| rg subscriptionSummary, catalogue, questions, controls, renderConversation, origins | bureau | Points d'extension existants |

## Arbitrages

| Sujet | Decision | Justification | Date |
|---|---|---|---|
| Données de consommation | Créer | convergence_metrics.rs:1783 perd la mission à l'agrégation. Lectures locales bornées en complément du prix. | 21/12 |
| Liens | Créer | main/history.mjs:35 conserve les appels et non les relations avec les mesures. | 21/12 |
| Navigation et tableaux | Créer | renderer/navigation.mjs:116 présente l'arbre sans mesures. Utiliser ses actions et le thème. | 21/12 |
| Favoris et tests | Créer | console_ui.rs:2316 ignore les conversations. test/browser.mjs:77 ne couvre pas le trajet d'une mesure. | 21/12 |

## Gate avant tasks

- [x] Aucune duplication evidente non arbitree
- [x] Chaque item extrait du plan a une ligne d'audit
- [x] Les regles projet applicables ont ete lues
- [x] Les specs existantes proches ont ete verifiees
- [x] Le plan.md a ete refactore ou les divergences sont justifiees

## Contrôle au moment du développement

- REUTILISER. main/source-reader.mjs:5 lit les tours d'une archive donnée, avec un lecteur natif voué à cette source. Conserver son isolation et son absence d'arguments d'exécution. main/history.mjs:10 décompresse les détails, main/store.mjs:280 relit une page autour du message, renderer/history.mjs:143 situe déjà un passage.
- CREER. Recherche par nom et rôle de readOverview, readMeasures, readAnchors, linkMissions, usage_samples, admission_receipts, pricing et incidents dans les sources et tests du bureau. Créer main/overview.mjs pour la lecture comptable hors boucle, main/anchors.mjs pour les preuves locales, test/overview.test.mjs pour des données strictement isolées. Le lecteur d'archive existant n'ouvre ni la source des mesures ni les étapes du bureau. Aucun paquet ajouté. Réutiliser test/network.test.mjs:18 pour les droits et la révocation.

- REUTILISER. Vérification des opérations de main/server.mjs:90, main/peers.mjs:85, main/network.mjs:16 et main/web.mjs:135. La vue d'un pair n'a jamais un deuxième saut. Ajouter une lecture coordonnée au service d'entrée et deux opérations de consultation strictement contrôlées dans le canal existant. Un délai de lecture des mesures ne change pas le délai réservé à une cession.

- CREER. Recherche by_delegation, by_turn et index de steps. main/history.mjs:38 localise les étapes par tour, sans sélectionner la petite part des admissions. Sur la copie d'essai de 4 036 537 étapes, le balayage complet a pris 42,019 s contre 0,049 s avec l'index des 65 898 candidates. Coût unique de création 37,472 s sur cette copie et environ 12 Mo. L'index ne conserve aucun nouveau texte de mission.

- REUTILISER. renderer/ui.mjs:86 distribue les actions. renderer/layout.mjs:84 construit la coque commune. renderer/navigation.mjs:372 gère les conversations et archives. renderer/panels.mjs:71 gère les reçus. renderer/app.mjs:69 garde le brouillon. renderer/workspace.mjs:47 contrôle la vue native à masquer.
- CREER. Recherche overview, usage, actionable, plot, consommation et pendingJobs. Le mot overview de renderer/history.mjs:5 ne sert qu'à traduire les états de copie. renderer/settings.mjs:195 ne contient qu'un sous-ensemble des quotas. Ajouter renderer/overview.mjs et renderer/overview.css pour la destination dans la coque, ses retours et la lecture partagée. Les actions de lecture de mission et les contrôles de calcul seront enregistrés par les vues correspondantes.

- REUTILISER. Vérifier les noms et le rôle de console, toolURL, portal, initialUrlParams, bootstrap et embed. Les alias de crates/bridget-daemon/src/console_ui.rs:2316 et la lecture de crates/bridget-daemon/assets/console/app.js:4102 donnent les favoris. Le mode drawer renvoie toujours à Activité, y compris si on indique un autre outil. Garder la route complète des outils pour les autres vues. Réutiliser renderer/workspace.mjs:77 sur Mac et main/web.mjs:75 pour l'association.
- CREER. renderer/routes.mjs limite les champs et destinations sans interpréter de commande. renderer/portal-entry.js assure seulement la redirection d'amorçage existante, sans stocker le fragment. scripts/portal.mjs vérifie et réécrit le seul bloc d'adresse concerné. Dans test/network.test.mjs et test/portal.test.mjs vérifier les paramètres et le retour, le refus et la conservation des routes de service.

- REUTILISER. Vérifier les noms et la fonction de plot, series, tokenCount, stats, chart et breakdown. Reprendre renderer/picker.mjs:13 et :138 pour les noms et icônes de moteurs et de modèles, renderer/ui.mjs:56 pour le filtrage, main/overview.mjs:175 pour la mesure. T006 a passé la recette historique de test/browser.mjs sur deux formats avant les essais croisés.
- CREER. renderer/stats.mjs pour les opérations de calcul sans DOM (clés UTC et tarifs manquants compris), renderer/usage.mjs pour les vues et la courbe au clavier, test/usage.test.mjs pour les combinaisons et les montants. La page autonome validée n'est pas chargée, ses données d'exemple ne sont pas un contrat.

- CREER. Recherche human, money, plural, segments, number, compact, chart et tabs. renderer/panels.mjs:35 gère uniquement les onglets du volet de travail. Réutiliser renderer/ui.mjs:52 pour les boutons. Les montants, périodes et liens de preuve sont partagés entre les deux destinations et le fil dans renderer/metrics.mjs. Isoler la courbe au clavier dans renderer/plot.mjs.

- REUTILISER. Vérifier paint-receipts, permissions, nativeConfirmation, questions, showPassage, missionArgs, job.task et subagent. renderer/receipts.mjs:158 vérifie déjà le projet et la demande avant les interventions. renderer/conversation.mjs:110 et renderer/panels.mjs:71 donnent l'accès au reçu. main/actions.mjs:89 et :147 confirment les deux types de travail porteurs d'une mission, y compris les délégations temporaires. Couvrir les deux dans main/anchors.mjs:53.
- CREER. renderer/mission.mjs présente les preuves comptables et l'admission dans le volet de la conversation et depuis l'activité. Les gestes de réponse et de confirmation restent dans le reçu existant, le contrôle du transfert dans le service.

- REUTILISER. Vérifier les scénarios du portail et des familles de droits dans test/browser.mjs:65, test/stations.mjs:18, test/evidence.mjs:6 et test/fixtures.mjs:87. Ils créent des postes, un projet, les questions et un profil isolés. Les laisser propriétaires du cycle de vie.
- CREER. test/journey.mjs injecte les relevés sur la source de ces deux postes et exécute les gestes croisés avec le vrai bureau, sans inclure les données d'essai dans le paquet. Les relevés réels sont contrôlés séparément en lecture seule.

- REUTILISER. Vérifier catalogue, quotaWindows, missionArgs, pool_for_model, subscriptionSummary, balance, eligible et accountView. main/bridge.mjs:77 associe une connexion avec une preuve d'abonnement. renderer/subscriptions.mjs:35 regroupe les réserves. Le service d'arbitrage dans crates/bridget-daemon/src/account_yield.rs:923 désigne le groupe de modèles, son classement est déjà dans la consultation d'usage. Réserver la mention « recommandé » au choix déclaré, unique, actif et compatible avec la sélection. Aucun reclassement dans le bureau.
- CREER. renderer/limits.mjs reprend sélecteur, jauges et abonnements du projet. Les informations de parc entier proviennent de la lecture restreinte de la console, sans les identités de connexion. Test des deux périmètres et de l'aller-retour depuis le choix ponctuel dans la recette du navigateur.

- REUTILISER. Vérifier pendingJobs, list, publicJob, receipts, questions, decisionFacts, blocked, handleRemote et data.actions. Les reçus du bureau et leurs confirmations restent dans renderer/receipts.mjs. La console distingue les signalements techniques dans les vérifications, et les demandes au support dans la rubrique des incidents. Conserver les deux destinations et leurs droits.
- CREER. Recherche drawActivity, drawAttention, worklist, draftChoices, overview et missionStatus. renderer/activity.mjs rassemble listes et interventions. renderer/worklist.mjs isole les sélections et regroupements vérifiés, avec test/worklist.test.mjs. Pour les brouillons, main/store.mjs communique à la fenêtre admise uniquement les choix d'exécution des fils actifs qui contiennent effectivement une saisie. Aucune saisie, pièce ou question ne rejoint le service des mesures.

- REUTILISER. Vérifier closeReady, service.close, windowClosed, humanTerminal, Workspace.terminal, onExit et les deux chemins de fermeture autonome et avec service. Le contrôle de fermeture a identifié une sortie du terminal livrée alors que la boucle du processus est déjà en libération. Attendre la sortie annoncée par la bibliothèque, sans signal supplémentaire, sans fermer une autre fenêtre, en gardant la confirmation manuelle et les écritures jusqu'au dernier reçu. Le test doit aussi cibler la réserve dans le panneau ouvert, indépendamment de l'indicateur de saisie.

- REUTILISER. Vérifier les libellés existants de renderer/panels.mjs:35 et les champs de l'étape de renderer/metrics.mjs:43. Extraire le libellé des onglets pour harmoniser la liste et la fenêtre, et celui des étapes pour masquer les identifiants techniques dans les dépendances, le reçu et la liste. Une série sans aucun barème reste dans la légende de renderer/usage.mjs:62 et ne dessine aucun point de coût.
- REUTILISER. scripts/install.mjs:155 contrôle les postes et le portail. Ajouter la validation du poste de mesure déclaré et du droit d'ouvrir les outils avec connexion centralisée. Vérifier au même endroit dans test/install.test.mjs:60.
- REUTILISER. La recette de test/journey.mjs comprend une perte temporaire des mesures, une sélection vide et un retour. Contrôle du même reçu, sans nouveau message, à 1 220, 1 366 et 1 420 pixels. La règle des boutons dans renderer/overview.css:54 suit le plafond du bureau de 36 pixels. Sur téléphone la liste des messages est masquée sous le choix déployé, sans perdre la position.

- REUTILISER. Vérifier les points de retour dans renderer/conversation.mjs:293, renderer/history.mjs:165 et renderer/metrics.mjs:54. Le journal d'un passage et le message de son auteur sont deux cibles différentes. Conserver le lecteur existant et ses preuves. Partager la reconnaissance des trois outils de délégation entre main/anchors.mjs:26 et main/history.mjs:91. Le libellé humain n'altère ni l'outil ni son détail. Reprendre le jeu d'historique de test/archive-sample.mjs et la réception au fil de l'eau de test/browser.mjs.

## Après la contre-revue du code

Les sept observations sont traitées dans le même lot. Le lecteur du journal sert également à contrôler une ancienne référence au clic. Les échanges entre postes gardent l'authentification existante, la file de lecture est bornée à quatre sélections et reste en mémoire. La lecture des mesures ne relance aucun travail. Les seuls ajouts de contrat concernent les références de consultation, leur contrôle et le droit de lecture explicite accordé à la source de mesure. Aucun mécanisme parallèle de comptes, de prix ou d'authentification.

## Lecture sous charge pendant l’installation

Le contrôle de la livraison a rouvert le point FR05. La définition de service existante dans scripts/install.mjs fournit le réglage de priorité des deux Mac. L’index partiel by_delegation et la clé composée des tours de main/history.mjs suffisent pour regrouper la lecture de main/anchors.mjs. Aucune nouvelle table de références, copie de contenu, dépendance, clé calculée ou seconde file. Les lecteurs conservent leurs délais et vérifient la preuve à chaque sélection.

## Lecture suivante

L’empreinte de chaque étape est calculée lors de son enregistrement et vérifiée à la réception d’un transfert. Une modification de contenu remplace la référence, sans modifier la sortie à cette clé. Le lecteur de main/anchors.mjs décode déjà les sorties identiques une fois par consultation. Étendre cette réutilisation aux appels consécutifs du lecteur isolé de main/overview.mjs. Sa durée de vie reste limitée à une consultation. Seules des empreintes locales déjà contrôlées passent d’un lecteur à l’autre par le service du poste. Le regroupement des quatre périodes de main/server.mjs sérialise déjà ces lectures. La circulation des données entre machines, le format de stockage et les contrats avec la fenêtre restent identiques.

## Ouverture d’un reçu déjà affiché

Dans renderer/app.mjs, la sélection du fil vérifie déjà la cible et sait quel volet rafraîchir. Dans renderer/panels.mjs, l’ouverture du volet enregistre déjà l’état et relit le reçu. Utiliser cette ouverture une seule fois lorsque renderer/overview.mjs indique une cible. Aucun délai supplémentaire, aucun reçu gardé en mémoire et aucune suppression des vérifications.

## Navigation pendant une actualisation

Les fonctions de renderer/navigation.mjs produisent déjà le contenu complet de chaque zone et renderer/ui.mjs reçoit les clics sur le document. Conserver la zone en place quand le même contenu est rendu à nouveau. L’aide et la recherche suivent les mêmes règles, la vue redessinée en cas de changement reste la seule cible. Aucun gestionnaire de geste ni système de navigation supplémentaire.

## Recopie du journal SQLite

Le bureau utilise déjà le journal SQLite avec écriture durable et un seul propriétaire des échanges. Le suivi existant rend la main entre les groupes et attend leur fin avant la fermeture. Réutiliser ces points pour déclencher et attendre la recopie, sans ajouter de planificateur. Le lecteur de la source reste strictement en lecture seule. La recopie utilise exclusivement la base de destination et les commandes natives de SQLite. Aucune copie des messages entre fils de travail, aucune nouvelle table, aucune nouvelle dépendance.

## Résultats déjà conservés

La contrainte de référence steps.detail vers outputs.hash est active à chaque ouverture et l’unicité de (thread, turn, ref) possède déjà son index. Utiliser cette référence pour une étape existante et le contrôle de contenu du lecteur pour les nouveaux rattachements. Aucune liste persistante ni cache supplémentaire. Les mises à jour de métadonnées et le traitement d’une modification dans le journal gardent leur chemin actuel.
