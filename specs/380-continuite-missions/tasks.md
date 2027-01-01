# Continuité des missions

État In Progress. Base 075bb451. Les chemins sont relatifs au dossier de travail /Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-20270101-continuite-missions.

## US1 P1 Raccordement
- [x] T001 [US1] Reproduire et protéger la double ouverture de crates/bridget-daemon/src/wrapper/shared_terminal.rs. Vérifier la libération du verrou et l’identité.
- [x] T002 [US1] Vérifier la reprise de apps/bridget-desktop/test/terminal-reload.test.mjs avec retard, révocation, erreur et grand historique.
- [x] T003 [US1] Optimiser apps/bridget-desktop/main/contact-history.mjs et renderer/contact-history.mjs avec validation des pages et des événements du terminal.
## US2 P1 Effets
- [x] T004 [US2] Tester la perte du reçu de continuation Map et convergence dans crates/bridget-daemon/src/daemon/native_graphs.rs.
- [x] T005 [US2] Récupérer la ronde déjà enregistrée et protéger le remplacement dans ce même fichier. Aucun nouveau départ sans preuve.
- [x] T006 [US2] Corriger la remise incertaine du graphe dans native_graphs.rs et contrôler le retour du reçu.
## US3 P1 Continuité de mission
- [x] T007 [US3] Contrôler dans native_graphs.rs les preuves avant changement de route, préserver la clé au refus et tester les dossiers inconnus.
- [x] T008 [US3] Vérifier et relier le repli de comptes et fournisseurs de native_delegation.rs et apps/bridget-desktop/main/bridge.mjs avec contraintes explicites et renouvellement.
- [x] T009 [US3] Assurer la reprise à froid avec changement de poste admissible et passation unique via main/transfer.mjs et les contrôles du coordinateur.
## US4 P1 Attente
- [x] T010 [US4] Ajouter dans apps/bridget-desktop/renderer/settings.mjs et les préférences persistantes un délai désactivable. Vérifier les valeurs et le rendu.
- [x] T011 [US4] Activer le contrôle des contacts sans réponse dans les chemins de main/waiting.mjs et main/actions.mjs, avec arrêt sûr, rappel et retour.
## US5 P1 Pièces
- [x] T012 [US5] Étendre l’emploi des références natives, originales et externes dans apps/bridget-desktop/main/archive.mjs et la remise des pièces. Vérifier l’empreinte et la révocation.
- [x] T013 [US5] Vérifier les charges, les doublons et la résolution de l’original, y compris hors Kairn, dans les tests du Bureau.
## US6 P1 Vérifications
- [x] T014 [US6] Rendre les états de reprise et les incertitudes observables dans le Bureau et le terminal. Vérifier les écrans et les motifs.
- [x] T015 [US6] Exécuter les essais de coupure, mesurer les délais, contrôler les trois moteurs, deux postes et deux vues selon quickstart.md et conserver les résultats.

## Contrôles de réalisation

Les renvois ci-dessous partent de la racine indiquée en tête de ce document. Bureau désigne apps/bridget-desktop, moteur désigne crates/bridget-daemon/src.

| Exigences | Code | Essai |
|---|---|---|
| FR01 | moteur wrapper.rs:3179, wrapper/shared_terminal.rs:72 | wrapper/shared_terminal.rs:294,310 |
| FR02 | Bureau main/contact-history.mjs:154, renderer/contact-history.mjs:48 | test/terminal-reload.test.mjs:7,98 |
| FR03 et FR04 | moteur daemon/native_graphs.rs:10504,10589,11398,12192 | même fichier lignes 20430,21184,21207,21228,21307,21789 |
| FR05 | Bureau main/bridge.mjs:295, main/actions.mjs:1258, moteur daemon/native_delegation.rs:20612 | Bureau test/sleep.test.mjs:182,208,256,264,293 |
| FR06 | moteur daemon/native_graphs.rs:8276, Bureau main/actions.mjs:635 | daemon/native_graphs.rs:24249,24279,24333, test/sleep.test.mjs:308 |
| FR07 | moteur daemon/native_graphs.rs:3832, Bureau main/actions.mjs:1011 | daemon/native_graphs.rs:19249, test/sleep.test.mjs:182 |
| FR08 et FR09 | Bureau renderer/settings.mjs:91, main/service.mjs:70, main/actions.mjs:2150,2166 | test/branches.test.mjs:1916,1938,1959,1973, test/piece-browser.mjs:346 |
| FR10 et FR11 | Bureau main/workspace.mjs:444,643, main/archive.mjs:40,608, main/server.mjs:644, renderer/lightbox.mjs:43 | test/pieces.test.mjs:114,144, test/archive.test.mjs:23,53, test/transfer.test.mjs:345 |
| FR12 | Bureau renderer/message-state.mjs:50, renderer/contact-history.mjs:216 | test/message-state.test.mjs, test/branches.test.mjs:1959, test/terminal-reload.test.mjs:7 et contrôles natifs de reconnexion |

Essais isolés sur le Mac. Les 103 tests des graphes, les cinq contrôles des moteurs et 500 contrôles ciblés du Bureau passent. Un essai réel du portail avec deux postes locaux simulés a acheminé une image de 32 Mio. Le rappel coopératif s’adresse aux demandes avec adresse de réponse en tête de file, sur une mission du Bureau. Avec ACP le tour courant reste protégé. Le relai entre postes ne couvre pas une partition où le premier poste pourrait encore agir. Une reprise sans moteur autorisé attend le renouvellement. Le service de terminal détachable concerne les fils interactifs compatibles. Aucun essai de panne imposée sur une session réelle.

Sur 20 paires de chargements de 1 700 événements avec transport simulé, le rechargement médian passe de 79,55 à 23,85 ms, le 95e centile de 95,2 à 24,5 ms. Appels médians à chaud de 83,5 à 1. Aucun objectif réseau de production ne découle de cet essai. Les trois échecs de rétention ont été reproduits sur le parent. Le contrôle historique du nombre d’outils attend 31 pour une constante de 32 dans les deux versions.
