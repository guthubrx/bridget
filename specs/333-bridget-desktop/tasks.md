# Tâches de réalisation

Les chemins de l'application partent de apps/bridget-desktop. Le dossier des fonctions de communication est crates/bridget-daemon. L'ordre des tâches est l'ordre de contrôle.

## Fondations et U1 (priorité 1)

- [x] T001 [U1] Préparer package.json, scripts/build.mjs et la vérification des versions privées. Les six paquets sont utilisables hors réseau sans être suivis. F03.
- [x] T002 [U1] Décrire les régressions de classement, de doublon, de brouillon, de panne et de recherche dans test/store.test.mjs avant réalisation. F01, F02, F04.
- [x] T003 [U1] Réaliser main/store.mjs. Vérifier 2 000 fils, les dossiers de travail, la réouverture et les retours tardifs dans le bon fil. F01, F02, F04, F06.

## U2 (priorité 1)

- [x] T004 [U2] Tester puis réaliser dans crates/bridget-daemon/src/desktop_link.rs et src/bin/bridget-desktop-link.rs la session, ses droits, la réception durable et sa fermeture sans changement du daemon. F04, F07.
- [x] T005 [U2] Vérifier dans test/bridge.test.mjs la coupure entre émission et admission, les choix imposés, une permission et un quota indisponible. F04 à F07.
- [x] T006 [U2] Brancher main/bridge.mjs et main/actions.mjs aux commandes, au catalogue et à la liaison. Revoir une preuve, poursuivre la bonne mission, refuser une option incompatible et gérer le retour à l'ancien choix. F04 à F07.

## U3 et U4, fonctions du poste (priorités 1 et 2)

- [x] T007 [U3] Vérifier puis implémenter main/local.mjs et main/workspace.mjs. Une réponse locale peut être résumée et écoutée. Aucun accès de fichier hors sélection. Un terminal et un diff réels sont utilisables. F08 à F10.
- [x] T008 [U4] Tester puis implémenter main/links.mjs. Retrouver la tâche et les pièces de son projet, l'état de livraison et les cas de lien absent. F11 et F12.
- [x] T009 [U1] Construire main/index.mjs, preload.cjs et renderer/index.html avec fenêtre isolée, menu et commandes bornées. Les pages externes n'ont pas de privilèges. F03 et F10.
- [x] T010 [U1] Relier renderer/app.mjs et renderer/navigation.mjs, styles, recherche, groupes, archivage, profil modifiable et clic droit. La saisie est visible et ciblée. F01 à F03.
- [x] T011 [U2] Relier renderer/composer.mjs et renderer/picker.mjs, pièces, passation, choix des comptes et droits, délégation et gestion de la reprise. F04 à F07.
- [x] T012 [U3] Relier renderer/conversation.mjs et renderer/panels.mjs, notifications, décisions, commandes repliées, lecteur et panneaux redimensionnables. F07 à F11.
- [x] T013 [U4] Relier renderer/settings.mjs. Vérifier la superposition, le réglage de chaque portée, les liaisons et les sources des informations. F03, F05, F09, F11, F12.

## Contrôles communs

- [x] T014 [U1] Exécuter les essais de bout en bout test/desktop.mjs sur profil isolé. Contrôler C1 à C5, le clavier, les erreurs, les thèmes et l'absence de double émission.
- [x] T015 [U3] Vérifier le rendu réel, l'audit d'écran et ses bandes. Conserver les preuves autonomes hors Git. F03, F08, F10.
- [x] T016 [U4] Documenter dans README.md et vérifier la construction, la signature locale, les commandes d'installation et de retrait, la validation de dépôt et l'essai sur une copie installable. F01 à F12.

## Convergence

- [x] T017 [U4] Montrer dans le panneau du fil les livrables attendus et les preuves visuelles réellement exposées par la tâche Kairn. Ouvrir à la demande les images avant et après et les pièces de la mémoire, vérifier leur origine et le retrait du lien. Contrôler le cas réel du lot BR-333-BUREAU. F11, C3 et C5.
- [x] T018 [U2] Distinguer une intervention interrompue avant transmission d’une remise incertaine. Ne bloquer que la décision concernée et le destinataire de l’opération en cours. Tester les doubles clics et le changement de dossier. F04, F07, C2.
- [x] T019 [U2] Conserver une réponse impossible à importer sans interrompre la réception des suivantes. Vérifier la réouverture et l’identité après première initialisation interrompue. F04, C2.
- [x] T020 [U2] Borner le vocabulaire accepté par la liaison aux paramètres émis par le bureau. Montrer les limites des lectures de permissions et les échecs de cette consultation. F05, F07, C3.
- [x] T021 [U2] Rendre explicites la référence liée à la délégation, la nature d’une réponse directe et le moyen de poursuivre sans rejouer une demande incertaine. F04, F06, F07, F11, C2 et C3.
