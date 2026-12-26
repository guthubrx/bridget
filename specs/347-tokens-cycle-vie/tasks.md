# Tâches : Lot 2 (BR-347-TOKENS-CYCLE-VIE)

## Phase 1 : Socle MCP compact universel et `bridget_tool_schema` (US1, P1)
- [X] T001 [US1] Ajouter l'outil local `bridget_tool_schema` (`query`, `names`, `include_schema`) dans `crates/bridget-daemon/src/mcp.rs` et l'autoriser dans `crates/bridget-daemon/src/mcp_scopes.rs`, puis activer les schémas compacts par défaut dans `discovery_tools()` (repli `BRIDGET_MCP_FULL_SCHEMAS=1` / `BRIDGET_MCP_COMPACT_SCHEMAS=0`).
- [X] T002 [US1] Adapter `spec256` sur `full_discovery_tools()` et ajouter dans `crates/bridget-daemon/src/mcp_tests.rs` les tests `spec347` vérifiant la réduction >= 80 % de `tools/list`, la recherche exacte/par mot-clé via `bridget_tool_schema` et l'appelabilité complète des outils hors liste compacte.

## Phase 2 : Extinction des `bridget_wake` sur résultat natif et purge d'identité worker (US2, P1)
- [X] T003 [US2] Activer `auto_cancel_when_idle = true` par défaut sur les surveillances `watch` de missions/graphes sans chemins et annuler immédiatement à 0 jeton les `WakeSchedule` satisfaits lors d'un `native-result-*`, `native-failure-*` ou `bridget_task_ack` dans `crates/bridget-daemon/src/mcp.rs`, `crates/bridget-daemon/src/wake_schedules.rs` et `crates/bridget-daemon/src/daemon.rs`.
- [X] T004 [US2] Étendre `purge_stale_identity_files` à `DelegatedPidMarker` dans `crates/bridget-daemon/src/mcp_identity.rs` et l'appeler dans la maintenance horaire des workers dans `crates/bridget-daemon/src/remote_worker.rs`, avec tests unitaires dédiés.

## Phase 3 : Compaction préventive Claude au repos et pools nommés mémoire/concurrence (US3, P1)
- [X] T005 [US3] Implémenter la compaction préventive unique au repos (`/compact` entre 210 s et 270 s lorsque les jetons d'entrée du dernier tour dépassent le seuil, sans réveil parent) dans `crates/bridget-transport/src/claude_stream_json.rs` + tests avec faux processus Claude stream-json.
- [X] T006 [US3] Ajouter `max_concurrent_missions` sur `RoutingMachinePolicy` et `concurrency_pools` (`ConcurrencyPoolPolicy`) sur `RoutingPolicy` dans `crates/bridget-daemon/src/registry.rs` et `crates/bridget-daemon/src/daemon/native_delegation.rs` + tests de saturation mémoire/concurrence et bascule inter-postes.

## Phase 4 : Cycle de vie unifié à 3 états (`Actif`, `En veille`, `Archivé = gel serveur`) dans Bridget Desktop (US4, P1)
- [X] T007 [US4] Ajouter `snoozed_until` sur `threads` dans `apps/bridget-desktop/main/store.mjs`, suspendre `VoiceFollow.routes` pendant la veille dans `apps/bridget-desktop/main/voice-follow.mjs`, lever automatiquement la veille sur `decision | failed | refused`, et brancher `bridge.setAgentDormant` (`bridget agents sleep|wake --local-only --json`) lors de l'archivage/désarchivage dans `apps/bridget-desktop/main/bridge.mjs` et `apps/bridget-desktop/main/service.mjs`.
- [X] T008 [US4] Exposer la section repliable `En veille (N)`, le menu `Mettre en veille` (`2 h`, `Ce soir`, `Demain 8 h`, `Lundi 8 h`, `Date libre`), l'action `Sortir de veille` et le bandeau `Annuler` (5 s) lors de `Archiver et geler` dans `apps/bridget-desktop/renderer/navigation.mjs`, `apps/bridget-desktop/renderer/worklist.mjs` et `apps/bridget-desktop/renderer/desktop.css`.

## Phase 5 : Transfert de contexte borné et paginé au changement de modèle/compte (US5, P2)
- [X] T009 [US5] Étendre `recentContext` et `api.context` avec `maxCharsPerItem`, `totalBudget`, `messageOffset`, `textOffset` et `detailed` dans `apps/bridget-desktop/main/actions.mjs` et `apps/bridget-desktop/main/service.mjs`, puis brancher l'aperçu paginé lors d'une passation ou d'un changement de moteur/compte dans `apps/bridget-desktop/renderer/picker.mjs`, et monter la version à `1.4.66` dans `apps/bridget-desktop/package.json` et `package-lock.json`.
- [X] T010 [US4, US5] Écrire la suite de tests `apps/bridget-desktop/test/lifecycle-context-lot2.test.mjs` couvrant la veille (silence vocal + levée immédiate sur décision/échec), l'archivage avec gel/réveil serveur et garde d'agent partagé, et la pagination `recentContext` (`maxCharsPerItem`, `textOffset`, message géant).

## Phase 6 : Vérifications, Contre-revue, Audit V15 et Livraison Flotte + Bureau
- [X] T011 Exécuter `python3 scripts/build.py cargo test` sur les tests ciblés Rust (`bridget-transport` et `bridget-daemon`) ainsi que `npm run lint && npm test` dans `apps/bridget-desktop`.
- [X] T012 Contrôler les écrans modifiés du Bureau en navigateur réel Playwright + `audit_ecran.py` (`0 FAIL, 0 WARN`), inspecter les captures en plein cadre + 4 bandes zoomées et attacher les preuves Avant/Après dans Kairn (`BR-347-TOKENS-CYCLE-VIE`).
- [X] T013 Demander la contre-revue adverse inter-fournisseurs (Claude) sur le plan et le diff du Lot 2, traiter les retours vérifiés et documenter `specs/347-tokens-cycle-vie/adversarial-review-claude.md`.
- [X] T014 Exécuter la passe `Converge` et le protocole `Audit Code V15` jusqu'à `decision: "pass"` et `release_blocked: false`.
- [ ] T015 Publier la PR via `iris livrer`, lier la PR, fusionner sur `main` après contrôles verts, déployer le démon Bridget sur toute la flotte (`scripts/deploy-fleet.py --post-delivery`) et Bridget Desktop `1.4.66` sur `coordinateur`, `portable` et `bureau`, puis passer `BR-347-TOKENS-CYCLE-VIE` à `sur_main` et `en_prod`.
- [ ] T016 Exécuter le nettoyage de Phase 9 (`iris ranger`, `menage.py`, suppression des fichiers temporaires).

## Convergence

- [X] T017 Vérifier via les commandes du Bureau la réouverture, les modifications sans date, le retour à l’échéance et les agents qui ont plusieurs fils. Préserver toute suspension qui ne vient pas du Bureau.
- [X] T018 Garantir un parcours sans trou ni perte d’édition, même avec plusieurs messages longs et une réponse tardive, dans les deux fenêtres de passation.
- [X] T019 Contrôler les chemins réels de refus, de purge, de compaction et d’arrêt des rappels, y compris les résultats remis avant acquittement.

- [X] T020 Compter les annulations et nettoyages protégés, revérifier la mémoire à l’admission et conserver le motif dans le reçu.
- [X] T021 Vérifier la mise à jour et la réouverture de la fiche pendant la synchronisation, sans perdre les modifications. Tester deux écritures concurrentes même si le flux en direct prévient le conflit.
- [X] T022 Retenir la file après un redémarrage si le réveil reste sans confirmation. Vérifier la libération après confirmation.
