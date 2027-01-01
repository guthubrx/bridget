# Vérifications avant activation

Les emplacements suivent l’arborescence du dépôt. Les mesures sur le parc actif seront consignées dans le suivi de livraison.

| Exigence | Réalisation | Vérification |
|---|---|---|
| FR01 | crates/bridget-daemon/src/wrapper/shared_terminal.rs:181, crates/bridget-daemon/src/cli.rs:5218 | shared_terminal.rs:489, 503, 545, 556 et 576, vérification du transport et de la fin de session |
| FR02 | crates/bridget-transport/src/journal.rs:187, apps/bridget-desktop/main/contact-history.mjs:158, apps/bridget-desktop/renderer/contact-history.mjs:99 | journal_tests.rs:827 et 916, test/permanent.test.mjs:31, 54, 126 et 134, test/terminal-reload.test.mjs:105 |
| FR03 | apps/bridget-desktop/main/actions.mjs:1940 | test/permanent-dialogue.test.mjs:45, 85, 142 et 174, perte de reçu, arrêt et double fenêtre |
| FR04 | apps/bridget-desktop/main/bridge.mjs:1186 et renderer/agent-peek.mjs | test/permanent-presence.test.mjs:21, 46 et 66, supervision et révocation |
| FR05 | apps/bridget-desktop/main/transfer.mjs:154, main/bridge.mjs:295 | test/transfer.test.mjs:468, test/sleep.test.mjs:1545 et test/permanent.test.mjs:80. Une adresse personnelle réservée par un autre propriétaire impose un refus |
| FR06 | apps/bridget-desktop/main/store.mjs et renderer/worklist.mjs | test/incident-followup.test.mjs:35, 59, 75, 87 et 102, aucune approbation sans intervention |
| FR07 | crates/bridget-daemon/src/wrapper_reconnect_tests.rs:2977, apps/bridget-desktop/main/contact-history.mjs:158 | test/terminal-reload.test.mjs:7 et 105, journal_tests.rs:827 et mesures de rendu sur vingt passages |

Sur le journal d’essai, la lecture au 95e centile passe de 94 303 à 36 microsecondes avec index. Le rendu isolé en navigateur approche 34 ms au 95e centile pour les changements de vue. Ces essais excluent le temps de contrôle des droits sur le réseau. L’ouverture initiale et une modification locale peuvent exiger de vérifier le contenu du fichier journal. Une recherche intégrale initiale exige aussi une indexation locale. Les essais de bascule utilisent des postes isolés. La reprise reste bornée aux transports qui confirment l’identité et les droits. Aucun objectif de temps sur le parc ne peut se déduire du seul rendu.

La vérification sur un grand journal a révélé deux anciens messages de plus de 7 Mio. Le lecteur de recherche refusait toute ligne supérieure à 2 Mio. La régression test/permanent.test.mjs:144 contrôle un ancien message de 8 700 000 caractères de pièce jointe. Le service lit une ligne ancienne jusqu’à 16 Mio en local et ne place dans la recherche que le texte public. Au-delà, il interrompt cette lecture. Le contrôle sur le journal réel a retrouvé 20 670 entrées publiques dans la projection temporaire, sans envoi et sans conserver les pièces dans l’index.
