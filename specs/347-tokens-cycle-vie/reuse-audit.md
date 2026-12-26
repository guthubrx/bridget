# Audit de reutilisation de l'existant : 347-tokens-cycle-vie

## Decision

Statut: PASS
Date: 2026-12-26
Feature dir: specs/347-tokens-cycle-vie

Conclusion courte: Les sept mécanismes du Lot 2 prolongent directement les modules Rust et JavaScript déjà en place sans créer de service parallèle ni de dépendance externe. Aucune duplication évidente n'est détectée et la compatibilité des paquets de transfert inter-postes (`parcel.mjs`) est préservée.

## Synthese

| Metrique | Valeur |
|---|---:|
| Items extraits du plan | 8 |
| Items audites | 8 |
| Reutilisations deja prevues | 8 |
| Existants potentiellement pertinents | 2 |
| Duplications evidentes | 0 |
| Regles/memoires applicables | 5 |
| Specs existantes applicables | 4 |

## Reutilisations correctement identifiees

| Item du plan | Existant reutilise | Preuve | Commentaire |
|---|---|---|---|
| Schémas MCP compacts par défaut | `compact_discovery_tools` & `discovery_tools` | `crates/bridget-daemon/src/mcp.rs:3910-4165` | Généralisation du mode compact existant + repli `BRIDGET_MCP_FULL_SCHEMAS=1` |
| Outil `bridget_tool_schema` | Catalogue canonique `tools()` & `flatten_top_level_schema_for_discovery` | `crates/bridget-daemon/src/mcp.rs:4082-4170` | Recherche locale 0 jeton dans le catalogue canonique existant |
| Extinction auto des `bridget_wake` | `WakeWatchSpec.auto_cancel_when_idle` & `WakeSchedule` | `crates/bridget-daemon/src/wake_schedules.rs:88,542` | Activation par défaut sur watch missions et annulation immédiate sur résultat/ACK |
| Purge d'identité sur workers | `purge_stale_identity_files` & `collect_native_sessions` | `crates/bridget-daemon/src/mcp_identity.rs:923`, `remote_worker.rs:10602` | Ajout support `DelegatedPidMarker` + appel horaire côté worker |
| Compaction Claude au repos | `ClaudeStreamJsonTransport` (`ChildStdin` + compteurs `usage`) | `crates/bridget-transport/src/claude_stream_json.rs:711,3009` | Envoi interne unique `/compact` avant expiration du cache 300 s |
| Pools mémoire et concurrence | `HostResourceSnapshotV1` & `RoutingPolicy.machine_policies` | `crates/bridget-daemon/src/host_resources.rs:96`, `native_delegation.rs:4295` | Extension directe de `RoutingPolicy` et du calcul `saturated` |
| Gel serveur à l'archivage Bureau | `bridget agents sleep|wake` (`agent_tracking`) | `crates/bridget-daemon/src/cli.rs:7818`, `docs/agents-dormants.md:1` | Invocation `--local-only --json` via `Bridge` dans `apps/bridget-desktop/main/bridge.mjs` |
| Contexte borné et paginé + Snooze | `recentContext`, `Store.editThread`, `VoiceFollow.routes` | `apps/bridget-desktop/main/actions.mjs:55`, `store.mjs:768`, `voice-follow.mjs:27` | Extension rétrocompatible sans nouvelle table SQLite |

## Existant potentiellement pertinent non mentionne

| Item du plan | Existant proche | Preuve | Decision attendue |
|---|---|---|---|
| Synchronisation sommeil vers T3 | `t3code_agent_tracking.rs` | `crates/bridget-daemon/src/t3code_agent_tracking.rs:84` | Passer `--local-only` depuis Bridget Desktop pour respecter « zéro pont T3 » |
| Colonne `threads` lors d'un transfert inter-postes | `columns.threads` dans `parcel.mjs` | `apps/bridget-desktop/main/parcel.mjs:22` | Garder `snoozed_until` avec `DEFAULT 0` hors du flux v1 de `parcel.mjs` pour la compatibilité inter-versions |

## Duplications evidentes

| Item propose | Doublon existant | Preuve | Action requise |
|---|---|---|---|
| Aucun | - | - | Aucune duplication détectée |

## Memoires et regles applicables

| Source | Regle | Impact sur le plan |
|---|---|---|
| `AGENTS.md` | Utiliser `python3 scripts/build.py cargo ...` et jamais `cargo` nu | Toutes les compilations et tests Rust passent par `scripts/build.py` |
| `AGENTS.md` | Déployer chaque version validée de Bridget sur tout le parc actif (`deploy-fleet.py --post-delivery`) | Livraison coordonnée démon flotte + Bureau 3 postes |
| `docs/agents-dormants.md` | Seul un réveil explicite sort un agent de `dormant = 1` | Aucune levée automatique sur un fil archivé (`archived = 1`) ; seule la veille (`snoozed_until`) se lève à l'échéance ou sur blocage |
| `AGENTS.md` (global) | Zéro tiret cadratin/demi-cadratin, vocabulaire 100 % humain, `audit_ecran.py` + preuves Kairn | Vérification mécanique sur tous les écrans modifiés |
| `~/.speckit/constitution.md` | Articles XIX & XX (sobriété, anti-bloat) | Zéro dépendance ajoutée, extensions locales minimales et testées |

## Specs livrees applicables

| Spec | Pattern deja etabli | Impact |
|---|---|---|
| Spec 116 (`mcp_identity.rs`) | Purge `agent-pids` / `agent-names` par vérification `(pid, birth)` | Réutilisé et étendu à `DelegatedPidMarker` + `remote_worker` |
| Spec 168 (`host_resources.rs`) | Mesure `O(1)` de `available_memory_percent` dans `HostResourceSnapshotV1` | Réutilisé directement par `concurrency_pools` |
| Spec 230 (`agent_tracking.rs`) | Table `agent_tracking` et CLI `bridget agents sleep|wake` avec `request_id` | Réutilisé directement lors de l'archivage/désarchivage dans le Bureau |
| Spec 346 (`346-temps-reel-rayonx-retention`) | SSE temps réel `/bureau/events` et réconciliation DOM `updateRows` | Notifie instantanément la mise en veille et l'archivage sur Mac et Web |

## Journal de recherche

| Requete | Portee | Resultat |
|---|---|---|
| `rg -n "compact_discovery_tools\|BRIDGET_MCP_COMPACT_SCHEMAS"` | `crates/` | `mcp.rs:3910,4023,4155`, `wrapper.rs:4975` |
| `rg -n "auto_cancel_when_idle\|native-result"` | `crates/` | `protocol.rs:5837`, `wake_schedules.rs:542`, `daemon.rs:315` |
| `rg -n "purge_stale_identity_files"` | `crates/` | `mcp_identity.rs:923`, `daemon/maintenance.rs:196` (absent de `remote_worker.rs`) |
| `rg -n "available_memory_percent\|machine_policies"` | `crates/` | `host_resources.rs:96`, `native_delegation.rs:4274`, `registry_tests.rs:350` |
| `rg -n "recentContext\|changeTarget\|editThread\|voiceFollow"` | `apps/bridget-desktop/` | `actions.mjs:55`, `store.mjs:768,775`, `service.mjs:300`, `voice-follow.mjs:27` |

## Arbitrages

| Sujet | Decision | Justification | Date |
|---|---|---|---|
| Mode `--local-only` sur `bridget agents sleep\|wake` depuis le Bureau | reutiliser avec `--local-only` | Évite toute dépendance ou attente de synchronisation vers T3 conformément à la directive de l’utilisateur du 26/12/2026 | 2026-12-26 |
| Compatibilité `parcel.mjs` pour `snoozed_until` | conserver `columns.threads` v1 inchangé | `DEFAULT 0` sur `threads.snoozed_until` évite toute rupture de transfert entre deux postes en cours de déploiement | 2026-12-26 |

## Gate avant tasks

- [x] Aucune duplication evidente non arbitree
- [x] Chaque item extrait du plan a une ligne d'audit
- [x] Les regles projet applicables ont ete lues
- [x] Les specs existantes proches ont ete verifiees
- [x] Le plan.md a ete refactore ou les divergences sont justifiees
