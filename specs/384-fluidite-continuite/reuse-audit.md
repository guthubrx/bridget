# Audit préalable
## Decision
Statut: PASS
Date: 2027-01-02
Feature dir: /Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-20270102-fluidite-continuite/specs/384-fluidite-continuite

## Synthese
Douze exigences auditées, douze parcours à réutiliser. Aucune nouvelle base, dépendance, route ni identité.

## Reutilisations correctement identifiees
Les preuves sont relatives à /Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-20270102-fluidite-continuite. Pour le Bureau, la racine est apps/bridget-desktop.
| Parcours | Preuve | Décision |
|---|---|---|
| 01, 02 | crates/bridget-daemon/src/wrapper/shared_terminal.rs:181,450 | Réutiliser la session et son verrou. |
| 03, 04, 06 | main/terminal-turns.mjs:48,115,185, main/contact-history.mjs:158, main/service.mjs:246, renderer/read-cache.mjs:309, renderer/contact-history.mjs:31 | Étendre les événements ciblés, le cache et le curseur. |
| 05 | main/actions.mjs:1940, test/permanent-dialogue.test.mjs:45 | Conserver les clés et vérifier les reçus. |
| 07, 08 | main/workspace.mjs:444, main/archive.mjs:608, main/store.mjs:134, test/storage-hygiene-369.test.mjs | Garder références, aperçus et rétention. |
| 09 | specs/378-messages-directs/spec.md, main/transfer.mjs:154 | Réutiliser le format compact et la passation. |
| 10, 11, 12 | main/bridge.mjs:295, main/actions.mjs:2150, main/transfer.mjs:154, crates/bridget-daemon/src/daemon/native_graphs.rs:8276 | Réutiliser les contrôles de reprise et de disponibilité. |
| Mesures | renderer/timings.mjs:11 | Réutiliser les mesures sans texte. |

## Existant potentiellement pertinent non mentionne
Les pages initiales des tuiles dans renderer/tiles.mjs:186 passent également par la lecture du fil.

## Duplications evidentes
Aucune à créer. La lecture native différée ne sert pas au chemin du journal public.

## Memoires et regles applicables
AGENTS.md, constitution et standards du dépôt. Dossier Iris, branche dédiée, droits vérifiés, pas de changement dans les clients externes.
## Specs livrees applicables
369 rétention, 377 et 378 coordination, 380 à 383 continuité et pièces. Les tests isolés ne prouvent pas la mise en service.
## Journal de recherche
Recherches terminalCache, terminalPage, terminalView, terminalCursor, terminalFollow, terminal-change, inspectJournal, deferImages, thread/items, reprise, images, quotas et rétention dans les sources, tests, manifestes et décisions.
## Gate avant tasks
- [x] Toutes les responsabilités ont été recherchées et tranchées.
- [x] Aucun arbitrage de duplication en attente.

## Arbitrages
- renderer/read-cache.mjs:155, 275 et 320. Ajouter une clé de tri à la table existante. La première version désérialisait 20 historiques à chaque écriture. Le nouveau repère relit la même entrée sans créer de stockage concurrent.
- main/terminal-turns.mjs:12 et 58. Partager le calcul de l’empreinte uniquement pendant la lecture. Étendre l’observateur existant aux lecteurs distants. La relève périodique reste disponible.
- main/terminal-presence.mjs:15. Le transport ACP possède une preuve distincte. Garder les contrôles de projet de main/bridge.mjs:242 et le contrôle de mission de main/contact-history.mjs:204.
- renderer/conversation.mjs:582. L’import en tête de module rendait inutile la seconde demande du même module pour les branches.
- main/retention.mjs:444. Revenir aux tranches automatiques de 8 000 vérifiées dans test/retention-slices.test.mjs:254 et 426. Ce choix réduit le travail par passage par rapport au plafond de 40 000 de la spécification 369. Le curseur conserve la suite. La passe manuelle reste à 200 000.
