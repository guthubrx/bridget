# Contrôle croisé du 21 décembre

Les scripts de génération et de prérequis du projet ne sont pas présents dans ce dossier. Contrôle du chemin actif et des pièces par le protocole SpecKit, avec relecture de la couverture, des règles de droits et des tests.

| Point initial | Risque | Traitement |
|---|---|---|
| Limite de détail et total | Élevé | Repli explicite sur les agrégats complets |
| Compte prévu et compte utilisé | Élevé | L'admission et l'exécution sont deux faits |
| Identité et déplacement | Élevé | Refuser la lecture et revoir la garde au clic |
| Commande de recette par défaut | Modéré | Utiliser le compagnon de livraison vérifié du dossier dédié |
| Charge sur l'historique | Modéré | Lecture hors boucle, mesure à froid et à chaud |

Lors de la planification, dix exigences et quinze tâches. FR01 correspond à T001, T006 et T014. FR02 à T002, T005, T007 et T014. FR03 à T002, T003, T005, T012 et T014. FR04 à T002, T003, T008 et T014. FR05 à T002, T003, T004, T008, T009 et T014. FR06 à T002, T004, T006, T009, T011 et T014. FR07 et FR08 à T010, T011 et T014. FR09 à T003 et T012 à T014. FR10 à T001 et T015 puis installation après audit. Aucune tâche orpheline.

Deuxième lecture. Les quatre histoires ont un scénario vérifiable. Aucun écart critique restant entre les pièces. Éviter la grille de prix parallèle, le second importateur et une copie de la base du coordinateur. Consulter et rapprocher les mesures à la demande. Les preuves attendues ne sont pas encore des résultats d'exécution.

## Rapprochement des exigences et des essais du bureau

Dossier concerné /Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-338-bureau-unifie/apps/bridget-desktop. Les preuves citent les sources et les essais exécutés, sans anticiper le déploiement.

| Exigence | Contrôle | Sources et essais |
|---|---|---|
| FR01 | Même coque, quatre destinations, réglages en surimpression et saisie préservée. | renderer/navigation.mjs:155, renderer/navigation.mjs:157, renderer/layout.mjs:92, renderer/overview.mjs:129, test/browser.mjs:243, test/desktop.mjs:622, test/journey.mjs:78, main/server.mjs:89, main/sync.mjs:124, test/network.test.mjs:489, test/sync.test.mjs:468 |
| FR02 | Association, droits propres au service, favoris et route de retour. | scripts/portal.mjs:14, renderer/routes.mjs:29, renderer/overview.mjs:183, main/web.mjs:17, test/portal.test.mjs:6, test/network.test.mjs:311, test/journey.mjs:209, main/anchors.mjs:181, test/network.test.mjs:412 |
| FR03 | Indisponibilité des mesures, des conversations et absence de résultats. | main/overview.mjs:279, renderer/overview.mjs:91, renderer/limits.mjs:67, test/browser.mjs:233, test/journey.mjs:287, test/network.test.mjs:330, test/network.test.mjs:404, test/network.test.mjs:434, main/history.mjs:105, main/archive.mjs:473, test/sync.test.mjs:488, test/sync.test.mjs:443 |
| FR04 | Barèmes comparables, périodes glissantes, filtre et clavier. | main/overview.mjs:38, main/overview.mjs:50, renderer/stats.mjs:41, renderer/plot.mjs:25, renderer/usage.mjs:55, test/overview.test.mjs:44, test/usage.test.mjs:39, test/journey.mjs:104 |
| FR05 | Mesures uniques, agrégat complet ou absence de total, tentatives distinctes. | main/overview.mjs:190, main/overview.mjs:94, main/anchors.mjs:136, renderer/mission.mjs:97, test/overview.test.mjs:67, test/overview.test.mjs:149, test/usage.test.mjs:13 |
| FR06 | Nature du lien revérifiée au clic, aucun envoi à l'aller ou au retour. | main/anchors.mjs:69, renderer/app.mjs:90, renderer/conversation.mjs:293, renderer/metrics.mjs:63, renderer/overview.mjs:154, test/overview.test.mjs:269, test/journey.mjs:309, test/journey.mjs:114, test/journey.mjs:303, main/history.mjs:23, test/overview.test.mjs:296 |
| FR07 | Une réserve partagée, état connu et vérification des brouillons. | renderer/subscriptions.mjs:39, renderer/limits.mjs:10, main/overview.mjs:245, test/journey.mjs:239, test/desktop.mjs:419, test/worklist.test.mjs:30, test/overview.test.mjs:305 |
| FR08 | Réglages hérités, prévision distincte de l'admission. | main/bridge.mjs:85, renderer/subscriptions.mjs:64, renderer/composer.mjs:39, renderer/picker.mjs:268, renderer/mission.mjs:41, test/journey.mjs:178, test/desktop.mjs:717 |
| FR09 | Mission et étapes, pièces, incidents et décisions réservées au propriétaire. | renderer/mission.mjs:26, renderer/activity.mjs:217, renderer/worklist.mjs:36, renderer/receipts.mjs:159, test/journey.mjs:205, test/worklist.test.mjs:22, test/network.test.mjs:195 |
| FR10 | Paquet privé et protections à l'installation. Activation réelle à contrôler après audit. | package.json:6, scripts/install.mjs:158, README.md:180, test/install.test.mjs:61, test/multipost.mjs:143, test/desktop.mjs:648, main/checkpoint.mjs:16, main/checkpoint.mjs:41, test/sync.test.mjs:417, test/sync.test.mjs:516 |

Le premier examen a ajouté T016. Sur une même copie de contrôle, 1 513 missions se répartissent en 220 demandes uniques, 1 278 journaux de travail et 15 fils sans passage certain. Sur les journaux, une ligne unique portant les opérations doit être retrouvée. Aucun message, nom ou identifiant privé n'est conservé dans ce résultat. Les nouvelles réceptions peuvent modifier la répartition. Un essai avec deux demandes et une seule délégation a été suivi dans les deux sens dans un navigateur associé à un poste d'essai.

Après la seconde lecture conforme, la contre-revue du code a entraîné le retour à l'implémentation pour T017. Les dix exigences sont couvertes par dix-sept tâches, dont les seize déjà contrôlées. Les contrôles supplémentaires portent sur les réponses désordonnées, les lectures simultanées, le périmètre des postes, les erreurs, les noms de comptes et la validité d'une ancienne cible. Le détail figure dans adversarial-review-implementation.md.

## Contrôle complémentaire de livraison du 21 décembre

Après convergence, une observation sur le poste réel a montré une indisponibilité des liens quand macOS retardait les appels du service de fond. Le code de la version 1.3.1 utilise la priorité standard dans scripts/install.mjs:111 et sélectionne les seuls fils concernés et leurs tours propres dans main/anchors.mjs:90. Les essais test/install.test.mjs:121 et test/overview.test.mjs:313 échouent sur la version précédente et passent après la modification. Les 1 513 destinations restent identiques sur les données du contrôle. La requête fait sortir moins de lignes vers le programme. Les durées varient avec la charge et la mémoire disponible. Aucun gain fixe de durée n’en est déduit. Le réglage du service a été essayé sur les deux Mac avec le même relevé que sur le poste de mesure. Le contrôle final de la version chargée est consigné séparément.

## Lecture des périodes et ouverture des reçus en 1.3.2

Le poste des conversations réutilise des empreintes contrôlées dans main/history.mjs:12 et main/anchors.mjs:101 entre deux consultations du même service (main/server.mjs:107, main/overview.mjs:320). À chaque demande le service revérifie le fil, les droits et les conflits. Les tests test/overview.test.mjs:338, test/overview.test.mjs:368 et test/overview.test.mjs:393 portent sur une nouvelle réponse, une copie, un retrait, une modification, une sortie incohérente ou trop volumineuse et une interruption.

Sur la même copie de contrôle, le lecteur de la version 1.3.1 consulte 5 733 détails de commande à chaque passage. La première lecture de la version 1.3.2 en consulte autant. Les trois suivantes n’en consultent qu’un. Les sept lectures alternées restituent exactement les mêmes 1 513 destinations. Les trois relectures de la nouvelle version durent de 150 à 215 ms sur ce poste. Les deux relectures du témoin durent 990 et 1 549 ms après une première lecture de 20 717 ms. L’état du cache disque et la charge varient. Il s’agit du calcul des liens sur la copie, avant le transport des résultats et l’affichage.

Le contrôle du navigateur a aussi reproduit le remplacement fugitif d’un reçu affiché par le texte de chargement. Trois allers-retours demandaient le reçu cinq fois. Transmettre la cible à la sélection du fil dans renderer/overview.mjs:159 et renderer/app.mjs:147 ramène ce nombre à trois, vérifié à chaque trajet dans test/journey.mjs:143. Même après la suppression de la requête double, le navigateur pouvait encore montrer l’ancien reçu entre le retour au fil et la fin de la lecture. Le contrôle test/journey.mjs:133 observe le moment où les mesures disparaissent et échoue si le reçu précédent reste visible. Le volet est maintenant vidé avant de révéler le fil (renderer/app.mjs:99). Les contrôles de date, de volume, de brouillon, de filtres et d’absence d’envoi restent en place. T019 et T020 prolongent les exigences initiales sans créer de nouvelle commande.

## Clic pendant une lecture en arrière-plan

L’essai sur deux postes a mis en évidence une ligne inchangée dont le bouton était remplacé entre l’appui et le relâchement. Le navigateur recevait les deux gestes, puis aucun clic. Le contrôle test/archive-sample.mjs:30 demande une lecture complète avant le relâchement. Le bouton doit rester présent, la conversation doit s’ouvrir et les nouveaux messages doivent apparaître. Dans renderer/navigation.mjs:13, T021 préserve chaque zone identique et remplace les résultats dès que leur contenu change. L’essai inclut le retour aux groupes après recherche et la sélection d’un résultat arrivé en retard.

## Disponibilité du poste pendant la reprise en 1.3.3

Après la mise en service précédente, deux contrôles distants n’ont pas abouti pendant la reprise. Sur une copie du poste, la plus longue interruption du service a duré 35,60 s. Une seule validation a pris 35,47 s. Les 440 échantillons de la pile d’appel relevés pendant ce blocage situaient le travail dans la recopie du journal SQLite vers le fichier principal. Après déport de cette opération, une lecture immédiate du même fichier attendait encore 31,1 s. Le service peut maintenant accepter les connexions et donner l’état du suivi pendant cette attente. Les lectures qui ont besoin du journal attendent sa disponibilité et revérifient les droits. Les envois ne sont jamais mis en file pour une répétition.

T022 conserve la validation complète des transactions. La recopie passive commence au seuil usuel de 1 000 pages et laisse les lecteurs terminer. Une limite de secours à 8 192 pages protège la connexion principale. Un fichier inaccessible ou un échec rétablit le réglage de départ. Le mécanisme natif est maintenu pour les configurations non usuelles et les versions antérieures à 3.51.3. Voir [journal SQLite](https://sqlite.org/wal.html), [modes et résultat de la recopie](https://sqlite.org/c3ref/wal_checkpoint_v2.html) et [réglages](https://sqlite.org/pragma.html#pragma_wal_checkpoint).

T023 évite aussi de reparcourir les sorties quand une étape du même tour conserve la même empreinte sous contrainte de clé étrangère. Les états restent revérifiés. À données identiques, les deux essais sur 7 320 étapes sont passés de 696 et 877 ms à 215 et 254 ms. Aucune sortie relue au lieu de 7 320, avec zéro modification des données. Une sortie modifiée reste contrôlée.

Sur la même sauvegarde de départ, avec les nouvelles écritures de la source vivante, le paquet final reprend les 598 fils et conserve les 37 références aux pièces absentes. Le contrôle observe une pause maximale de 1,58 s sur 28,65 s. La charge du poste, les caches et les apports de la source peuvent varier. Ce constat ne garantit aucun délai à distance. Le test des droits, la fermeture avec recopie en cours et la reprise ont réussi. Les dix exigences restent inchangées.
