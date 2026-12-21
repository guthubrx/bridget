# 334. Tâches du bureau multiposte

Les tâches suivent le parcours d'utilisation. Les identifiants F et C renvoient à /Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-334-multiposte/specs/334-bureau-multiposte/spec.md. Le moteur de répartition et l'application privée ont des contrats distincts. Aucune commande de publication de l'application vers le dépôt public.

## Fondation

- [x] T001 Vérifier la version de départ, les sauvegardes, les tests et l'inventaire des modules de /Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-334-multiposte/apps/bridget-desktop/modules.json. Préparer les jeux de contrôle et les comparaisons hors dépôt. F02 F11 C6.

## Retrouver les échanges, priorité 1

- [x] T002 [US1] Tester les homonymes, deux racines, la filiation et le rejeu dans /Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-334-multiposte/apps/bridget-desktop/test/archive.test.mjs et /Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-334-multiposte/apps/bridget-desktop/test/bridge.test.mjs. F01 F02 F03 C1 C2.
- [x] T003 [US1] Étendre l'annuaire et le contrôle de portée de /Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-334-multiposte/apps/bridget-desktop/main/bridge.mjs, /Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-334-multiposte/apps/bridget-desktop/main/service.mjs et /Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-334-multiposte/crates/bridget-daemon/src/desktop_link.rs. Vérifier le destinataire et le motif d'envoi entre projets. F01 F07 C1 C5.
- [x] T004 [US1] Lire sans écriture les sources choisies, préserver la bifurcation, les phases et l'identité dans /Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-334-multiposte/apps/bridget-desktop/main/archive.mjs. Réutiliser la conversion de /Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-334-multiposte/crates/bridget-daemon/src/t3code.rs et les pièces de /Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-334-multiposte/apps/bridget-desktop/main/workspace.mjs. F02 F03 F04 C1 C2.
- [x] T005 [US1] Rattacher et rechercher les messages, étapes et pièces sans doublons, conserver chaque brouillon et version dans /Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-334-multiposte/apps/bridget-desktop/main/store.mjs et /Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-334-multiposte/apps/bridget-desktop/main/history.mjs. Vérifier la réimportation et l'interruption. F02 F03 F04 C1 C2.
- [x] T006 [US1] Relier la navigation, la consultation du passé et la récupération aux écrans existants dans /Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-334-multiposte/apps/bridget-desktop/renderer/navigation.mjs, /Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-334-multiposte/apps/bridget-desktop/renderer/conversation.mjs et /Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-334-multiposte/apps/bridget-desktop/renderer/settings.mjs. Vérifier une longue conversation. F01 F03 F06 C1 C2.

## Travail natif, priorité 1

- [x] T007 [US2] Tester et conserver les résultats et les traces au-delà de la fenêtre d'affichage dans /Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-334-multiposte/apps/bridget-desktop/main/actions.mjs, /Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-334-multiposte/apps/bridget-desktop/main/bridge.mjs et /Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-334-multiposte/apps/bridget-desktop/test/receipts.test.mjs. F03 F04 F05 C2 C5.
- [x] T008 [US2] Établir la preuve de non-admission et le cas du client autorisé dans /Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-334-multiposte/crates/bridget-daemon/src/daemon/native_delegation.rs et /Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-334-multiposte/crates/bridget-daemon/src/desktop_link.rs. Vérifier absence, octroi, réduction et révocation. Isoler tout changement générique dans la livraison du seul service commun. F05 F07 F08 C4 C5.
- [x] T009 [US2] Vérifier le profil permanent, la continuité, les quotas, le choix ponctuel et le refus sans perte dans /Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-334-multiposte/apps/bridget-desktop/main/actions.mjs, /Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-334-multiposte/apps/bridget-desktop/renderer/picker.mjs et /Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-334-multiposte/apps/bridget-desktop/renderer/receipts.mjs. F05 F06 F08 C4 C5.

## Accès depuis un autre appareil, priorité 1

- [x] T010 [US3] Éprouver avant ouverture la liste des opérations, la révocation, l'origine, la taille et la concurrence dans /Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-334-multiposte/apps/bridget-desktop/test/network.test.mjs. F07 F08 C3 C4.
- [x] T011 [US3] Partager le service hors fenêtre, conserver les dialogues et les contrôles du poste dans /Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-334-multiposte/apps/bridget-desktop/main/service.mjs, /Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-334-multiposte/apps/bridget-desktop/main/server.mjs, /Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-334-multiposte/apps/bridget-desktop/main/index.mjs et /Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-334-multiposte/apps/bridget-desktop/preload.cjs. Vérifier l'absence de double ouverture. F04 F06 F07 C2 C3.
- [x] T012 [US3] Assurer la connexion personnelle, l'appairage révocable, l'ajout de pièces et la mise à jour des autres clients depuis /Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-334-multiposte/apps/bridget-desktop/main/web.mjs et /Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-334-multiposte/apps/bridget-desktop/renderer/client.mjs. Refuser les appels hors contexte. F06 F07 F08 C3 C4.
- [x] T013 [US3] Adapter le même rendu aux petites largeurs, au clavier et au toucher dans /Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-334-multiposte/apps/bridget-desktop/renderer/layout.mjs, /Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-334-multiposte/apps/bridget-desktop/renderer/shell.css et /Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-334-multiposte/apps/bridget-desktop/renderer/composer.mjs. Vérifier le menu, la saisie et le conflit de brouillons. F06 F08 C3 C4.

## Postes et pannes, priorité 1

- [x] T014 [US4] Tester puis établir les connexions réciproques entre pairs connus dans /Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-334-multiposte/apps/bridget-desktop/main/peers.mjs et /Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-334-multiposte/apps/bridget-desktop/test/network.test.mjs. Vérifier l'identité, le refus du relais et l'arrêt indépendant. F07 F08 C3 C4.
- [x] T015 [US4] Relier le choix d'un poste, la lecture hors ligne datée, le refus d'écrire et le retour du poste à /Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-334-multiposte/apps/bridget-desktop/renderer/app.mjs et /Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-334-multiposte/apps/bridget-desktop/main/peers.mjs. F06 F08 C3 C4.

## Passation, priorité 1

- [x] T016 [US5] Décrire par essais les incidents avant et après le retrait, les pièces, le retour et les doubles envois dans /Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-334-multiposte/apps/bridget-desktop/test/transfer.test.mjs. F08 F09 C4.
- [x] T017 [US5] Appliquer l'unicité des écritures, l'export borné, la préparation, le retrait durable et l'activation dans /Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-334-multiposte/apps/bridget-desktop/main/transfer.mjs et /Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-334-multiposte/apps/bridget-desktop/main/store.mjs. Vérifier les changements de génération et le refus des dépendances manquantes. F02 F07 F08 F09 C4.
- [x] T018 [US5] Montrer l'aperçu, le dossier et les droits locaux, les contraintes d'un contact externe, les preuves et la reprise de la même opération dans /Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-334-multiposte/apps/bridget-desktop/renderer/navigation.mjs et /Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-334-multiposte/apps/bridget-desktop/renderer/transfer.mjs. F06 F09 C4 C5.

## Sources facultatives, priorité 2

- [x] T019 [US6] Vérifier depuis les différentes interfaces la disponibilité et la provenance des pièces, du suivi et des contrôles dans /Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-334-multiposte/apps/bridget-desktop/main/links.mjs et /Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-334-multiposte/apps/bridget-desktop/renderer/integrations.mjs. F10 C5.

## Qualification

- [x] T020 Construire et tester la distribution privée des postes dans /Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-334-multiposte/apps/bridget-desktop/scripts/package.mjs et /Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-334-multiposte/apps/bridget-desktop/scripts/install.mjs. Prévoir sauvegarde, protection de la console, retour arrière et révocation. F07 F11 C3 C6.
- [x] T021 Vérifier la migration et son deuxième passage sur une copie de contrôle du profil pour les neuf agents, puis les preuves de contenu et de volume dans /Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-334-multiposte/specs/334-bureau-multiposte/quickstart.md. F01 F02 F03 C1 C2.
- [x] T022 Exécuter les vérifications de /Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-334-multiposte/apps/bridget-desktop/test/desktop.mjs et les essais web, le contrôle des bandes, les tests de coupure et les contrôles du paquet sur profils isolés. F06 F07 F08 F09 F10 C3 C4 C5 C6.
- [x] T023 Relire tous les changements, retirer les doublons et les chemins morts, vérifier entrées et dépendances, documenter l'exploitation réelle dans /Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-334-multiposte/apps/bridget-desktop/README.md. F11 C6.

## Après les tâches

Convergence, contre-revue, audit et correction avant intégration. Livraison vérifiée séparément selon /Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-334-multiposte/specs/334-bureau-multiposte/quickstart.md, uniquement sur les cibles autorisées. La qualification ne vaut pas activation. Nettoyage et preuves à la fin.

## Convergence

- [x] T024 Conserver sur le seul poste de retour un état complet de l’ancienne copie avant son remplacement, avec contrôle d’intégrité et refus avant retrait si impossible. Vérifier le retour répété et les références de résultats. /Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-334-multiposte/apps/bridget-desktop/main/parcel.mjs et /Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-334-multiposte/apps/bridget-desktop/test/transfer.test.mjs. F08 F09 C4.
- [x] T025 Invalider les écritures anciennes après annulation, rattacher une seule fois les réponses tardives certaines et conserver les cas ambigus. /Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-334-multiposte/apps/bridget-desktop/main/transfer.mjs et /Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-334-multiposte/apps/bridget-desktop/main/store.mjs. F08 F09 C4.
- [x] T026 Séparer la preuve de retrait du profil restaurable du service installé. Borner les demandes de passation des postes sans droit de contrôle. Tester la restauration et l’absence du registre. /Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-334-multiposte/apps/bridget-desktop/scripts/install.mjs et /Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-334-multiposte/apps/bridget-desktop/main/server.mjs. F07 F08 F09 C4.
