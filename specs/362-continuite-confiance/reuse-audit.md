# Réutilisation, 28 décembre 2026

Statut PASS. Douze parcours, aucune duplication évidente.

## Réutilisations correctement identifiées

| Parcours | Existant et preuve | Décision |
|---|---|---|
| 01 | apps/bridget-desktop/main/store.mjs:995, waiting.mjs:11 | Réutiliser enregistrement et file |
| 02 | apps/bridget-desktop/main/tracer.mjs:132 | Étendre les mesures bornées |
| 03 | apps/bridget-desktop/main/piece-delivery.mjs:19, actions.mjs:49 | Vérifier les reçus et la pièce |
| 04 | apps/bridget-desktop/main/actions.mjs:664, test/sleep.test.mjs:82 | Rendre la reprise atomique |
| 05 | apps/bridget-desktop/main/actions.mjs:811, renderer/conversation.mjs:319 | Distinguer tour et sous-agent |
| 06 | apps/bridget-desktop/main/branches.mjs:53 | Conserver identité de fork, étudier le lien au registre |
| 07 | crates/bridget-daemon/src/daemon/specialist_requests.rs:517 | Réutiliser les profils, séparer fonctions et droits |
| 08 | apps/bridget-desktop/main/bridge.mjs:254 | Étendre la décision avant départ |
| 09 | crates/bridget-daemon/src/daemon/native_graphs.rs:83 | Conserver l'état des dépendances |
| 10 | apps/bridget-desktop/main/branches.mjs:126 | Réutiliser le contexte exportable et les droits |
| 11 | crates/bridget-daemon/src/wake_schedules.rs:97 | Réutiliser les échéances et propriétaires |
| 12 | scripts/deploy-fleet.py:1532 | Conserver les gardes et la reprise par cible |

## Existant potentiellement pertinent non mentionné

La réconciliation des livraisons existe dans crates/bridget-daemon/src/delivery_spool.rs:55. L'utiliser pour le transport, sans lui confier les brouillons.

## Duplications évidentes

Aucune nouvelle file, base, commande ou dépendance prévue. Pas de second service de traces.

## Mémoires et règles applicables

AGENTS.md, constitution et standards synchronisés. Dossier Iris, comparaison au premier parent, pas de déploiement pendant le gel. Aucun transfert de mandat par simple copie.

## Specs livrées applicables

194 admission, 248 en cours de tour, 339 reprise, 341 projets, 360 historique, 361 réveils. Préserver les comportements existants sauf modification explicitement demandée.

## Journal de recherche

Recherche par nom et responsabilité dans main, renderer, test, daemon, scripts et specs. begin, progress, releaseNext, again, inspectOnce, fork, deliveryPlan, markJobPhase, WakeSchedule et specialist_requests existent. Aucun dossier 362 avant ce lot.

## Arbitrages

Créer uniquement les artefacts du programme dans specs/362-continuite-confiance. La spécification 347 désignée par le pointeur du dépôt concerne les jetons et reste intacte. Aucune duplication de manifeste.

## Gate avant tasks

- [x] Aucune duplication évidente non arbitrée
- [x] Chaque item extrait du plan a une ligne d'audit
- [x] Règles projet lues
- [x] Specs proches vérifiées
- [x] Divergences justifiées

Réexamen après contre-revue. Priorité à Store.transaction (store.mjs:249), à la clé de la ligne waiting et aux champs de détail existants. Pas de seconde file ni nouvelle table. Étendre le contrat de routage à la destination initiale. La preuve du refus, le contrôle des pièces et la résolution de rôle ont été précisés.

Intégrité. Le 28 décembre, la recherche digest et verifiedBytes a identifié history.mjs:10 et piece-delivery.mjs:42. Réutiliser digest, étendre la table files de store.mjs:96 par une colonne facultative et appliquer la lecture contrôlée dans Workspace aux envois locaux, distants et transferts. Les anciens fichiers sans empreinte conservent leur contrôle de taille. Le bilan ne leur attribue aucune garantie rétroactive. Réutiliser le traceur et son calcul de centiles pour mesurer les opérations réellement observées.

## Relecture des premiers changements du 28 décembre

- Conserver les données après une coupure exige que la création de la reprise et la clôture partagent la transaction déjà disponible. Pas de deuxième file. Les essais rouvrent le fichier, contrôlent le nombre de départs, la saturation et les reçus tardifs. Le changement de titulaire d'un rôle reste à couvrir.
- La clé seule peut désigner une enveloppe différente. Les deux côtés réutilisent le module envelope et le service calcule sa propre empreinte. Une ancienne ligne sans empreinte ne suffit pas pour conclure après une coupure. Les deux gestes volontaires gardent des clés distinctes.
- L'intégrité des nouvelles pièces repose sur le calcul existant et la vérification des octets avant transfert. Les anciennes pièces sans empreinte restent une limite. Les essais couvrent le retrait de l'autorisation et un remplacement de même taille.
- Réutiliser Tracer et ses centiles. Mesures bornées, sans texte. Distinguer une mesure manquante d'un délai nul. Les délais sur le parc restent inconnus.
- Réutiliser les agents de connexion de peers.mjs. Réserver deux des six connexions de consultation au fil. Les écritures gardent leur connexion dédiée et ne sont jamais répétées par cette optimisation. Vérification sur deux postes fictifs, sans extrapolation au réseau réel.
- Réutiliser le contrôle avant écriture de Link.call pour relire le tour ciblé. Après refus explicite, retenir le message avec une explication, même si le travail vient de finir. Cela ne démontre pas encore l'interruption.

Stockage local. Étendre Store et private_connection, utilisés aussi par la récupération et les réponses en attente. Contrôler le propriétaire, le type, les liens multiples et les fichiers de récupération avant ouverture. Le contrôle initial acceptait une base portant plusieurs noms dans un essai sur répertoire privé. Après correction les deux essais du Bureau passent et conservent le journal orphelin. Pas de nouvelle base de suivi.

Interruption. Utiliser la commande d'arrêt du tour suivi et la file existante. Vérifier les deux preuves, confirmation de commande et fin du tour ciblé. Une modification du texte ou un nouveau tour invalide la priorité. Un moteur limité à l'annulation de mission ne peut tenir cet engagement. Le refuser sans annuler la mission. Les contrôles ciblés et les essais sur données fictives couvrent ces transitions. Une réponse de commande seule ne prouve aucune prise en charge.

Actualisation. Conserver la lecture du fil existante. Une rafale de 50 événements sur horloge simulée reportait le début à 1 080 ms. La fenêtre fixe de 100 ms et la conservation du dernier changement limitent à dix lectures par seconde sans chevauchement. Le délai réseau réel reste à mesurer.

Identité et réception. Deux essais ont reproduit une attribution au propriétaire du fil au lieu de sa cible et une copie de mandat lors de la bifurcation. Réutiliser agents.id et custody.generation. Un identifiant reste réservé après archivage. Les essais sur disque contrôlent le renommage, la réouverture et un homonyme. La destination enregistrée dans jobs sert à vérifier la session. Une session partagée entre deux cibles, un profil transféré ou un historique sans cible ne peuvent conférer une fonction. La réservation locale ne vaut aucune annonce de présence. Le mécanisme de rôle distant reste à réaliser.

La boîte existante conserve le retour tant que son auteur manque. Réconcilier par référence de message ou de mission lors de la progression, indépendamment de la page des cent derniers retours. Comparer les retours avec la première écriture. La boîte du moteur réutilise private_connection et les mêmes règles de comparaison que le débordement durable. La lecture de l'identité exige un seul propriétaire. Qualification du moteur en cours.

Qualification. Le premier lancement local sans le module facultatif du Bureau rendait sept succès en excluant les deux nouveaux cas. Le contrôle automatique distant activait déjà ce module. Partager la recette de remise entre le poste et le contrôle distant, réutiliser l'environnement privé de test-fiabilite et le lanceur d'entretien. Vérifier les noms des essais essentiels en plus du statut. Sur le journal incomplet, le garde a refusé la validation. Réutiliser la comparaison d'enveloppe pour les réponses sortantes, y compris les références, et conserver la première en cas de divergence.

Pour les reçus, garder le lecteur existant, ses trois liaisons et son plafond de vingt contrôles. Un seul instantané par projet, dossier et identité pendant un passage. Les opérations continuent d'être suivies après confirmation. La requête du moteur utilise l'index existant et contrôle la correspondance avec le message conservé. Le test de plan d'accès exécute la requête du moteur. Une projection sans enveloppe ne donne aucune preuve. Il reste à qualifier le coût sur contenu long et la reprise au-delà des deux cents messages récents.

Pour dépasser la fenêtre de 200 messages, réutiliser la lecture ciblée du registre avec contrôle de participation, permis de lecture et nouvelle vérification de l'identité. Le champ facultatif de statut provient de la même transaction que le texte et de la même expression SQL que les messages récents. Aucune nouvelle commande. Le Bureau exige une référence, une cible et l'empreinte complète. Une page contenant une preuve contradictoire ne déclenche pas la recherche d'une copie. Le suivi périodique réutilise le lecteur borné avec une position par projet, uniquement en mémoire. La perte d'une position fait répéter une lecture et ne crée aucune émission.

## Transmission sous charge, vérification intermédiaire

- La position du journal est un enrichissement, jamais une condition d'autorisation. Le scénario avant correction retient la demande jusqu'à la réponse tardive. La lecture bornée réutilise le parcours de journal partiel. Les tests de remise stricte couvrent aussi la décision périmée après une intervention.
- Le banc isolé a identifié deux refus supplémentaires dans le moteur que les tests simulant un reçu ne pouvaient pas révéler. La vérification des deux intentions identiques est rouverte jusqu'au contrôle du moteur. La réservation du maître et le contrôle de présence existants font autorité.
- Les délais du banc local incluent deux liaisons et un moteur privé. La liste des contacts est fictive, les projets et les messages sont jetables. Une réception observée par le destinataire et la confirmation du maître sont deux observations distinctes. Les résultats ne mesurent ni un fournisseur, ni un trajet entre deux machines réelles.

Deux clés différentes pour le même texte constituent deux intentions. Sur le parcours de consigne en cours de réponse, les essais ont reproduit une suppression injustifiée avec le reçu de la première intention. Réutilisation de ledgerReceipt, checkTurn et de l’écriture de message existante. Le reçu doit correspondre à la tentative présente. L'échange précédent reste inchangé. Le cas de deux preuves contradictoires, la révocation ou une consultation impossible conservent le texte sans renvoi. La restitution des anciens reçus garde son format.
