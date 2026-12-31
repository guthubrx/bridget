# Tâches du fil fidèle

Les chemins partent de la racine du dépôt. Les huit maquettes définissent le résultat visuel. Le contrat réseau s’applique à chaque histoire. Une case de conception cochée ne certifie pas la mise en production.

## Préparation

- [x] T001 Comparer les lots 366 à 369 et consigner dans specs/370-fil-terminal-fidele/research.md les deux révisions, les témoins locaux et leurs limites.
- [x] T002 Rechercher les fonctions réutilisables et vérifier specs/370-fil-terminal-fidele/reuse-audit.md avant de définir les travaux.
- [ ] T003 Instrumenter apps/bridget-desktop/test/portal-fixture.mjs et apps/bridget-desktop/test/mobile-bandwidth.test.mjs sur les deux liaisons. Relever HTTP, appels métier, trames, contenu et latence sans journal privé. Rejouer le témoin courant et la combinaison 369. FR-10, FR-11, SC-03 à SC-05, R1 à R10.

## US1 (P1) Chronologie et reprise

- [x] T004 [US1] Ajouter dans apps/bridget-desktop/test/contact-history.test.mjs les cas de fragments, appels simultanés, homonymes, client muet, compression, révocation et reprise au milieu d’une page. Exiger une séquence exacte. FR-01, FR-02, FR-03, SC-01, R8.
- [x] T005 [US1] Qualifier les champs publics par client avec apps/bridget-desktop/main/contact-history.mjs et apps/bridget-desktop/main/terminal-title.mjs. Consigner les capacités vérifiées dans specs/370-fil-terminal-fidele/contracts/lecture.md. Montrer ordre, identités d’appel et titre attesté sans journal brut. FR-01, FR-02, FR-05, SC-01, R10.
- [x] T006 [US1] Dans apps/bridget-desktop/renderer/contact-history.mjs, apps/bridget-desktop/renderer/story.mjs et apps/bridget-desktop/renderer/navigation.mjs, préserver le titre, la durée du tour, le modèle, le repère de reprise et le dépliage après actualisation. FR-01, FR-02, FR-03, SC-01, SC-06, R8.

## US2 (P1) Commandes et résultats

- [x] T007 [US2] Tester dans apps/bridget-desktop/test/contact-history.test.mjs et apps/bridget-desktop/test/history.mjs l’affichage public, les tentatives liées ou indépendantes, une sortie longue, un refus et une expiration entre deux portions. FR-04, FR-05, SC-02, R5, R10.
- [x] T008 [US2] Prolonger la lecture bornée et vérifiée de apps/bridget-desktop/main/contact-history.mjs et apps/bridget-desktop/main/service.mjs en distinguant les étapes de apps/bridget-desktop/main/history.mjs. Vérifier chaque portion sur le poste source sans recopier une sortie privée. FR-04, FR-05, FR-12, SC-02, R5, R9, R10.
- [x] T009 [US2] Dans apps/bridget-desktop/renderer/history.mjs et apps/bridget-desktop/renderer/story.mjs, permettre ouverture, copie, défilement, lecture du résultat, durée et retour à l’essai correspondant. Une ouverture n’exécute rien. FR-04, FR-05, SC-02, R5.

## US3 (P1) Fichiers et images

- [ ] T010 [US3] Couvrir dans apps/bridget-desktop/test/mobile-bandwidth.test.mjs et apps/bridget-desktop/test/piece-browser.mjs le pair ancien, la conversion impossible, la galerie, le cache et le déplacement du comparateur. Vérifier les octets sur chaque liaison. FR-06, FR-07, FR-10, SC-03, R2 à R4.
- [x] T011 [US3] Dans apps/bridget-desktop/main/workspace.mjs, apps/bridget-desktop/main/server.mjs et apps/bridget-desktop/main/web.mjs, garantir un aperçu léger ou l’icône, sans bascule silencieuse vers un original lourd. Préserver les anciens appels explicites d’ouverture. FR-07, FR-10, SC-03, R2, R3, R4.
- [x] T012 [US3] Dans apps/bridget-desktop/renderer/conversation.mjs, apps/bridget-desktop/renderer/story.mjs et apps/bridget-desktop/renderer/lightbox.mjs, ouvrir à la demande les modifications versionnées et les comparaisons associées. Vérifier le retour au bon appel, le tactile et le clavier. FR-06, FR-07, SC-02, SC-03, SC-06, R4, R5.

## US4 (P1) Sous-agents et tuiles

- [ ] T013 [US4] Tester deux enfants homonymes et deux vues de la même source avec apps/bridget-desktop/test/board-browser.mjs. Vérifier le destinataire, les brouillons, la fermeture, les droits et les compteurs. FR-08, FR-09, SC-04, SC-06, R7, R10.
- [x] T014 [US4] Réutiliser les liens de apps/bridget-desktop/main/anchors.mjs et le lecteur de apps/bridget-desktop/main/bridge.mjs pour afficher des branches vérifiées dans apps/bridget-desktop/renderer/tiles.mjs et apps/bridget-desktop/renderer/contact-history.mjs. Montrer l’activité sans relancer l’enfant. FR-08, FR-09, SC-02, SC-04, R5, R7.

## US5 (P1) Fluidité et confidentialité

- [ ] T015 [US5] Étendre apps/bridget-desktop/test/instant-fluidity.test.mjs et apps/bridget-desktop/test/mobile-bandwidth.test.mjs aux doubles tuiles, changements de visibilité, interruptions, messages multioctets et retours en cache. Couvrir FR-09 à FR-12, SC-04, SC-05, R1, R6 à R10.
- [x] T016 [US5] Mutualiser le suivi dans apps/bridget-desktop/renderer/contact-history.mjs avec les abonnements de apps/bridget-desktop/renderer/client.mjs et la reprise de apps/bridget-desktop/renderer/read-cache.mjs. Garder la lecture de repli seulement si nécessaire. Vérifier qu’aucun détail protégé ne persiste. FR-03, FR-09, FR-11, FR-12, SC-04, R6 à R10.
- [x] T017 [US5] Contrôler le chargement différé avec apps/bridget-desktop/scripts/build.mjs et les invariants de apps/bridget-desktop/main/retention.mjs après intégration du lot voisin. Rejouer les tests des deux branches sans assouplir les plafonds. FR-10, FR-11, FR-12, SC-05, R1, R8, R9.

## Validation commune

- [ ] T018 Rejouer specs/370-fil-terminal-fidele/quickstart.md et specs/370-fil-terminal-fidele/contracts/reseau.md. Vérifier SC-01 à SC-06, R1 à R10 et les huit vues sur ordinateur et téléphone. Joindre mesures, preuves avant/après et limites au lot.
- [ ] T019 Vérifier les scripts de apps/bridget-desktop/package.json, les tests ciblés, la revue et la PR. Contrôler après fusion et activation la version chargée, les échanges réels, la reprise, le retour arrière et le nettoyage. Clore uniquement après preuve sur les cibles.

Ordre de vérification. T003 précède les changements de comportement. T005 conditionne les détails et les relations enfants. Les tests de T003, T010 et T015 partagent un fichier et se font successivement. Les tests de chaque histoire précèdent sa réalisation. T018 et T019 exigent toutes les histoires.

## Convergence du 31 décembre

Contrôles du candidat 1.4.163 sur la base 022f3003. Les 32 contrôles ciblés passent. Premier chargement de 424 519 à 408 632 octets pour 10 requêtes. Rechargement de 646 à 645 octets. Aucun appel HTTP au repos sur quatre secondes. Les contrôles de tuiles, galerie de pièces et historique à deux postes passent. Les trois échecs de conservation et celui du défilement dans la recette générale sont reproduits sur la base. Il reste à qualifier la matrice complète de débit contraint, les homonymes dans deux tuiles et les huit scènes avec données publiées.
