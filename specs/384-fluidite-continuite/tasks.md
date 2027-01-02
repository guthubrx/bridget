# Tâches de continuité
Statut Implemented sur banc isolé, activation à vérifier. Les chemins Bureau partent de /Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-20270102-fluidite-continuite/apps/bridget-desktop.

## US1 P0 Agent et fenêtres
- [x] T001 [US1] FR01 FR02 Vérifier la survie et la jonction dans crates/bridget-daemon/src/wrapper/shared_terminal.rs et les réponses dans test/permanent-dialogue.test.mjs.
- [x] T002 [US1] FR03 FR04 FR06 Reproduire sur test/permanent.test.mjs et test/terminal-reload.test.mjs la relecture évitable et la révocation. Mesurer lectures et octets.
- [x] T003 [US1] FR04 FR06 Raccorder le repère à main/service.mjs, renderer/app.mjs, renderer/tiles.mjs et renderer/contact-history.mjs. Contrôler le retour à froid.
- [x] T004 [US1] FR03 Assurer le suivi direct et le rattrapage des vues dans main/terminal-turns.mjs et renderer/contact-history.mjs. Tester la perte de signal, la concurrence et les droits.
- [x] T005 [US1] FR05 Éprouver file, interruption et perte de reçu dans main/actions.mjs, test/permanent-dialogue.test.mjs et test/message-state.test.mjs.
## US2 P1 Données
- [x] T006 [US2] FR07 Vérifier les références, les originaux et les profils sur main/workspace.mjs, main/archive.mjs, test/pieces.test.mjs et test/archive.test.mjs.
- [x] T007 [US2] FR08 Démontrer les limites et la conservation des historiques dans test/storage-hygiene-369.test.mjs et test/retention-slices.test.mjs.
- [x] T008 [US2] FR09 Contrôler la passation et le coût documenté dans main/transfer.mjs et specs/378-messages-directs/spec.md.
## US3 P1 et P2 Incidents
- [x] T009 [US3] FR10 FR11 Vérifier les replis, les enfants et le rappel dans main/bridge.mjs, main/actions.mjs, test/sleep.test.mjs et test/branches.test.mjs.
- [x] T010 [US3] FR12 Contrôler refus et continuité interposte dans main/transfer.mjs et test/transfer.test.mjs.
- [x] T011 [US3] FR01 FR02 FR03 FR04 FR05 FR06 FR07 FR08 FR09 FR10 FR11 FR12 Comparer délais et octets sur les deux origines, trois moteurs et deux postes dans verification.md. Rejouer les limites observées.

- [x] Ouvrir et retrouver l’onglet de consommation. Contrôler déplacement, rangement et fermeture avec une conversation ouverte.

- [x] Vérifier une sollicitation, un réveil et un fil partagé, la pagination, les exclusions et la mise à jour sans rechargement.
