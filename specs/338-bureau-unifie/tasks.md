# Travail prévu pour le bureau unifié

Racine des fichiers applicatifs ci-dessous : /Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-338-bureau-unifie/apps/bridget-desktop. Exécuter dans l'ordre. Toutes les histoires P1 s'appuient sur les contrôles du socle. Leurs essais peuvent être relus séparément. Aucune exécution sur les données personnelles pour les scénarios d'écriture.

## Préparation

- [x] T001 Comparer la base privée installée et les distributions de scripts/build.mjs, recueillir les témoins de test/browser.mjs et la taille réelle de l'historique avant modification (FR01, FR10).

## Contrats de lecture

- [x] T002 Dans test/overview.test.mjs et test/network.test.mjs couvrir les périodes, la projection fermée, les sommes, les preuves contradictoires, l'identité, les refus et les indisponibilités avant le raccordement (FR02 à FR06).
- [x] T003 Dans main/overview.mjs lire les mesures et les missions du coordinateur hors boucle principale, sans écrire. Réutiliser la tarification, l'état des machines et les incidents de la console, avec plafond et erreurs indépendantes (FR03 à FR05, FR09).
- [x] T004 Dans main/history.mjs et main/anchors.mjs rapprocher les travaux du bureau et les admissions importées sans copie durable des contenus. Vérifier la priorité, les reprises, les groupes, le propriétaire, le tour, la garde et la durée sur un historique dense (FR05, FR06).
- [x] T005 Dans main/server.mjs, main/network.mjs, main/web.mjs, preload.cjs et renderer/client.mjs réserver les lectures aux postes et appareils admis. Tester le refus d'un pair, une révocation, une version décalée et les deux pannes séparément (FR02, FR03).

## US1 P1 Reprendre son travail

- [x] T006 [US1] Dans renderer/layout.mjs, renderer/navigation.mjs, renderer/app.mjs et renderer/overview.mjs intégrer les destinations, le retour et la conservation du brouillon, sans perdre le terminal ni l'accès aux préférences (FR01, FR06).
- [x] T007 [US1] Dans main/web.mjs, renderer/overview.mjs et scripts/portal.mjs relier les anciens favoris et les outils avancés. Vérifier une entrée sans association, les deux adresses et la réversibilité de la règle (FR02).

## US2 P1 Expliquer un pic

- [x] T008 [US2] Dans test/usage.test.mjs puis renderer/usage.mjs et renderer/overview.css produire les filtres croisés, courbes accessibles, détail d'un jour, coûts, limites et répartition. Tester les périodes, tarifs absents et totaux, sans doubler une mission (FR04, FR05).
- [x] T009 [US2] Dans renderer/conversation.mjs, renderer/receipts.mjs, renderer/panels.mjs et renderer/overview.mjs relier passage, reçu et graphique au niveau prouvé. Refaire trois allers-retours avec sélection et filtre conservés (FR05, FR06).

## US3 P1 Préparer la suite

- [x] T010 [US3] Dans renderer/picker.mjs, renderer/composer.mjs et renderer/subscriptions.mjs montrer les limites et le choix compatible, sa portée et sa fraîcheur. Vérifier compte imposé, compte partagé, inconnu et reprise (FR07, FR08).
- [x] T011 [US3] Dans renderer/overview.mjs et renderer/settings.mjs relier les abonnements aux agents concernés puis à leur échange. Préserver la sélection en cours et la distinction entre décision et exécution. Vérifier l'absence de renvoi (FR06 à FR08).

## US4 P1 Intervenir au bon endroit

- [x] T012 [US4] Dans renderer/activity.mjs et renderer/overview.mjs réunir missions, dépendances, reçus, incidents, machines et liens de suivi. Tester machine en panne, historique clos et accès sans intégration (FR03, FR09).
- [x] T013 [US4] Dans renderer/activity.mjs et renderer/receipts.mjs présenter les décisions et blocages actionnables. Vérifier le refus à distance, la confirmation propriétaire et la fin distincte de l'accord (FR09).

## Vérification transversale

- [x] T014 Dans test/browser.mjs et les essais du bureau exécuter les quatre parcours et les refus sur profils isolés. Contrôler thèmes, bandes, clavier, mobile, erreurs, tailles et captures, corriger la grappe des défauts avec renderer/overview.css (FR01 à FR09).
- [x] T015 Documenter la procédure privée et le retour dans README.md. Valider version de package.json, fabrication signée, contrôles statiques, ensemble des tests et absence de contenus privés dans les destinations publiques (FR10).

L'intégration, les installations et leurs preuves de fonctionnement suivent les contrôles de convergence et d'audit. Elles ne sont jamais déduites des coches.

## Convergence

- [x] T016 (FR05, FR06) Distinguer dans main/anchors.mjs et renderer/metrics.mjs une demande unique d'un passage identifié par son journal de travail. Dans renderer/app.mjs et renderer/mission.mjs vérifier la nature du passage au retour, rendre les liens des journaux accessibles dans les deux sens y compris pour les messages des intégrations. Ajouter des contre-exemples dans test/overview.test.mjs et le trajet dans le navigateur. En l'absence de passage certain, rester au fil. Premier examen du 21 décembre, une attribution de travail peut viser un message sans demande unique.

- [x] T017 (FR03, FR05, FR06, FR07, FR10) Vérifier les réponses des postes et les droits des deux côtés, limiter les références aux dossiers connus, accepter deux périodes à la fois et exclure les refus. Contrôler les cas de main/server.mjs, main/anchors.mjs, main/overview.mjs et renderer/mission.mjs avec test/network.test.mjs et test/overview.test.mjs.

- [x] T018 (FR01, FR05, FR06, FR10) Maintenir la consultation des conversations et le calcul des liens sous charge. Dans scripts/install.mjs réserver au service la priorité standard de macOS. Dans main/anchors.mjs filtrer les seuls tours propres aux fils sélectionnés dès la lecture. Contrôler test/install.test.mjs, test/overview.test.mjs, l’identité de toutes les cibles sur la même copie de contrôle, le chargement effectif et les trois accès.

- [x] T019 (FR04, FR05, FR06, FR10) Réduire les lectures répétées du journal lors d’un changement de période. Dans main/anchors.mjs, main/overview.mjs et main/server.mjs, réutiliser seulement les empreintes des identifiants de délégation sur le poste du fil. Prouver par test/overview.test.mjs et sur le même historique que les liens, les conflits, les refus et les retraits restent vérifiés à chaque lecture.

- [x] T020 (FR01, FR06, FR09) Ouvrir le reçu demandé une seule fois depuis la consommation dans renderer/app.mjs et renderer/overview.mjs. Dans test/journey.mjs, vérifier trois allers-retours sur le même passage. Chaque visite doit afficher la date, les jetons et le brouillon, une seule requête de reçu doit partir et les filtres doivent rester présents au retour.

- [x] T021 (FR01, FR06) Préserver le clic sur un agent quand la synchronisation actualise une liste inchangée. Réutiliser les éléments de navigation dans renderer/navigation.mjs. Dans test/archive-sample.mjs, forcer une vraie lecture entre appui et relâchement sur le Mac et dans le navigateur, puis vérifier l’ouverture, le nouveau message et la recherche.

- [x] T022 (FR01, FR03, FR10) Maintenir l’accueil des postes pendant la recopie du journal local. Dans main/sync.mjs et main/checkpoint.mjs, isoler la recopie sans toucher aux garanties d’écriture. Vérifier l’ancienne pause, le maintien des lecteurs, la fermeture, le retour aux réglages d’origine en cas d’erreur et la reprise sur une copie du poste. Couvrir le parcours dans test/sync.test.mjs.

- [x] T023 (FR01, FR03, FR10) Rendre la main avant de reprendre les lectures sur le fichier du poste. Dans main/server.mjs, main/sync.mjs et main/history.mjs, vérifier la disponibilité du statut pendant la recopie et éviter de rechercher les sorties déjà avérées lors d’une longue reprise. Tester la même étape, le statut modifié, la sortie corrigée et la découverte d’une autre étape avec test/sync.test.mjs et test/network.test.mjs.

- [x] T024 (FR11) Hiérarchiser fournisseur, abonnement et connexions par machine. Contrôler les fenêtres de quota, les largeurs réduites et les deux thèmes.
- [x] T025 (FR12) Intégrer la fiche, le relevé ciblé et les modes de répartition. Tester le refus d'une écriture périmée, les doublons et la relecture.
- [x] T026 (FR13) Vérifier le poste demandeur et la cible, isoler la connexion, réserver le remplacement à la confirmation et tester la fermeture de la fenêtre sur des données fictives.
- [x] T027 (FR14) Supprimer la fenêtre intégrée et les raccourcis vers la console. Vérifier la connexion fictive, un favori après association et le refus des cibles ambiguës.
- [x] T028 (FR15) Composer les six rubriques à partir des composants du service et tester la consultation séparée des droits sur les fils.

- [x] T029 (FR16) Vérifier le cycle expiré à côté du cycle courant, deux échéances de recharge, le zéro confirmé et le détail des relevés. Contrôler les deux thèmes et la visibilité des deux repères sur 390 pixels.

- [x] T030 (FR17) Contrôler 29 % consommés en cinq heures et 52 % sur la semaine, avec une pause récente. Simuler une coupure pendant la lecture de la réponse et vérifier le message et le retour du bouton.

- [x] T031 (FR18) Vérifier un cycle normal et un épuisement anticipé, le dépliage sur mobile et le refus simulé du trousseau distant.

- [x] T032 (FR19) Vérifier un mot de passe refusé, accepté, conservé et oublié, sur ordinateur et téléphone, avec des machines fictives.

- [x] T033 (FR20) Vérifier dans le navigateur un compte déjà connecté, deux connexions pour une adresse et un refus expliqué par le service.

- [x] T034 (FR21) Vérifier une machine joignable sans relevé, une machine injoignable, un programme absent et une durée retirée par Codex.

- [x] T035 (FR22) Vérifier le refus sans accord, les trois fournisseurs, le curseur, la transmission, une conversation neuve et la conservation du modèle.
