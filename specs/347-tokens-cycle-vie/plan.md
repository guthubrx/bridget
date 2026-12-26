# Plan d'implémentation : Lot 2 (BR-347-TOKENS-CYCLE-VIE)

## Contexte technique
- **Démon et transport Rust** : `crates/bridget-transport` et `crates/bridget-daemon` (compilés exclusivement via `python3 scripts/build.py cargo ...`, déployés sur le parc actif via `scripts/deploy-fleet.py --post-delivery`).
- **Bureau Bridget Desktop** : `apps/bridget-desktop` (Node 24+, `node:sqlite`, Electron / portail Web HTTPS, version `1.4.66`, zéro nouvelle dépendance npm ni crate Cargo).

## Vérification de la Constitution (Articles I à XX)
- **Sobriété (Articles XIX & XX)** : zéro nouvelle dépendance externe, zéro table SQLite superflue (une seule colonne `snoozed_until` sur `threads`), réutilisation directe des briques existantes (`compact_discovery_tools`, `WakeSchedule`, `purge_stale_identity_files`, `HostResourceSnapshotV1`, `bridget agents sleep|wake`, `recentContext`).
- **Zéro pont T3** : utilisation de `--local-only` lors de l'appel `bridget agents sleep|wake` depuis Bridget Desktop afin de ne jamais solliciter le connecteur T3.
- **Sécurité et garde-fous** : un agent gelé (`dormant = 1`) n'est jamais réveillé automatiquement ; `bridget_tool_schema` est purement local et en lecture seule ; les validateurs natifs de `tools/call` restent intacts.

## Réutilisation de l'existant (`fichier:ligne`)
1. **Schémas MCP compacts** : extension de `compact_discovery_tools` et `discovery_tools` dans `crates/bridget-daemon/src/mcp.rs:3910-4165` et déclaration de portée dans `crates/bridget-daemon/src/mcp_scopes.rs:190-235`.
2. **Extinction des réveils `bridget_wake`** : extension de `WakeWatchSpec` et de l'évaluation `wake_schedules.rs:542`, branchée sur la clôture de mission et `bridget_task_ack` dans `crates/bridget-daemon/src/daemon.rs` et `crates/bridget-daemon/src/daemon/native_delegation.rs`.
3. **Purge d'identité sur workers** : extension de `purge_stale_identity_files` dans `crates/bridget-daemon/src/mcp_identity.rs:923` pour couvrir `DelegatedPidMarker` (`mcp_identity.rs:78`), appelée depuis l'entretien horaire de `crates/bridget-daemon/src/remote_worker.rs:10602`.
4. **Compaction Claude au repos** : extension de `ClaudeStreamJsonTransport` dans `crates/bridget-transport/src/claude_stream_json.rs:711,3009` en réutilisant le compteur de jetons d'entrée et le `ChildStdin` existants.
5. **Pools nommés mémoire/concurrence** : extension de `RoutingPolicy` / `MachineRoutingPolicy` dans `crates/bridget-daemon/src/registry.rs` et du calcul `saturated` dans `crates/bridget-daemon/src/daemon/native_delegation.rs:4295-4360` appuyé sur `HostResourceSnapshotV1` (`host_resources.rs:96`).
6. **Cycle de vie 3 états & transfert paginé dans Bridget Desktop** :
   - `apps/bridget-desktop/main/store.mjs:150,768` : colonne `snoozed_until`, levée automatique sur `decision | failed | refused`.
   - `apps/bridget-desktop/main/voice-follow.mjs:27` : suspension silencieuse pendant la veille.
   - `apps/bridget-desktop/main/bridge.mjs:530` + `main/service.mjs:300` : appel `bridget agents sleep|wake --local-only --json`.
   - `apps/bridget-desktop/main/actions.mjs:55` : `recentContext` borné par élément et paginé (`maxCharsPerItem`, `textOffset`, `messageOffset`).
   - `apps/bridget-desktop/renderer/navigation.mjs`, `renderer/composer.mjs` / `renderer/picker.mjs` : menu `Mettre en veille` (5 durées), section `En veille (N)`, bandeau `Annuler` 5 s à l'archivage/gel, et aperçu de contexte paginé au changement de modèle/compte.
