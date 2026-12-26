# Recherche technique : Lot 2 (BR-347-TOKENS-CYCLE-VIE)

## R1. Généralisation des schémas MCP compacts et `bridget_tool_schema`
- **Constat dans le code** : `crates/bridget-daemon/src/mcp.rs:3910-4163` possède déjà `compact_discovery_tools(catalogue)` (créé en spec 309/318 pour Antigravity via `BRIDGET_MCP_COMPACT_SCHEMAS=1`). Aujourd'hui, `discovery_tools()` envoie encore le catalogue complet aplati (> 110 Kio) à Claude, Codex et Gemini lorsque la variable d'environnement est absente, et `COMPACT_MCP_TOOLS` masque les outils spécialisés (`bridget_specialists`, `bridget_read_artifact`, `bridget_read_commit_file`, `bridget_events`, `bridget_status`, `bridget_graph_cancel`, `bridget_task_cancel`, `bridget_task_continue`).
- **Décision** :
  1. Ajouter `bridget_tool_schema` dans `tools()` et `COMPACT_MCP_TOOLS`, traité localement dans `mcp.rs` (sans appel démon) et autorisé dans `mcp_scopes.rs`. Il recherche dans `full_discovery_tools()` par `query` ou `names` et renvoie un répertoire concis + les schémas complets demandés.
  2. Sélectionner le mode standard dans l’environnement de la session gérée. Conserver le mode intégral pour une invocation directe ou sur demande explicite.
  3. Conserver `full_discovery_tools()` pour le test `spec256_reference_variants_expose_native_required_fields` (`mcp_tests.rs:817`) et ajouter les tests `spec347` mesurant la réduction > 80 % et la recherche complète via `bridget_tool_schema`.

## R2. Extinction immédiate des `bridget_wake` liés à `native-result` ou `bridget_task_ack`
- **Constat dans le code** :
  - `crates/bridget-transport/src/protocol.rs:5837` définit `WakeWatchSpec.auto_cancel_when_idle: bool` à `false` par défaut (`#[serde(default)]`).
  - `crates/bridget-daemon/src/wake_schedules.rs:542` n'émet `WatchDecision::AutoCancel` qu'au prochain passage du minuteur (jusqu'à 60 s plus tard) et seulement si `auto_cancel_when_idle` a été coché.
- **Décision** :
  1. Activer le retrait par défaut uniquement pour les identifiants de mission ou de graphe explicites. Exclure les chemins, la surveillance globale et le refus explicite.
  2. Appeler `auto_cancel_satisfied_mission_wakes` après remise confirmée ou acquittement. Relire le propriétaire, le tour et tous les résultats du suivi. Une remise confirmée ne marque pas le résultat comme lu.

## R3. Purge `purge_stale_identity_files` sur les workers et support de `DelegatedPidMarker`
- **Constat dans le code** :
  - `crates/bridget-daemon/src/mcp_identity.rs:923-990` ne lit que `AgentPidMarker` dans `agent-pids/` et ignore `DelegatedPidMarker` (`mcp_identity.rs:78`).
  - `crates/bridget-daemon/src/remote_worker.rs:10602` exécute `collect_native_sessions` toutes les heures mais n'appelle jamais `purge_stale_identity_files`, d'où les 6 464 fichiers `agent-names` et 2 656 `agent-pids` accumulés sur `bureau`.
- **Décision** :
  1. Étendre `purge_stale_identity_files` pour inspecter aussi `DelegatedPidMarker` : si `process_birth(pid) == Some(marker.birth)`, protéger `parent_name_file` et `credential_path(root, &parent_instance_id)` ; sinon supprimer le fichier `agent-pids/<pid>` mort.
  2. Ajouter un paramètre ou variante `purge_stale_identity_files_on_worker(root, min_age, now)` appelé chaque heure dans `remote_worker.rs:10605` (sur le dossier parent d'état Bridget s'il contient `agent-pids` ou `agent-names`), en ne retirant `proof-*.json` sur un worker distant que lorsqu'il dépasse `min_age` et n'est référencé par aucun PID local vivant.

## R4. Compaction préventive au repos sur Claude (`claude_stream_json`)
- **Constat dans le code** : `crates/bridget-transport/src/claude_stream_json.rs:3009-3018` extrait déjà `input_tokens`, `cache_creation_input_tokens` et `cache_read_input_tokens` à chaque fin de tour, et maintient un écrivain `ChildStdin` persistant ainsi qu'une file de tours `queue`.
- **Décision** :
  - Mémoriser à la fin de chaque tour normal le total `input_tokens + cache_creation_input_tokens + cache_read_input_tokens`, l'instant de fin de tour `last_turn_completed_at` et un booléen `compacted_since_last_user_turn = false`.
  - Un fil de veille interne léger (ou temporisation `Condvar::wait_timeout` sur l'état de file existant, sans boucle active) vérifie sur les sessions non neutres et vivantes : si aucun tour n'est actif, aucune demande enfant `user_inputs` n'est ouverte, le total de jetons d'entrée du dernier tour dépasse `idle_compact_threshold_tokens` (défaut `48_000`, `BRIDGET_CLAUDE_IDLE_COMPACT_TOKENS`), `compacted_since_last_user_turn == false` et l'inactivité est comprise entre `210 s` et `270 s` (configurable en test via `idle_compact_after`), envoyer une trame interne `/compact` consommée silencieusement dans le journal (`tool_type: "context_compaction"`) sans émettre de message de réponse externe au parent, puis poser `compacted_since_last_user_turn = true`.

## R5. Pools nommés de concurrence et de réserve mémoire inter-postes
- **Constat dans le code** : `crates/bridget-daemon/src/daemon/native_delegation.rs:4295-4320` calcule déjà `(recent, compiling)` par machine et vérifie `available_memory_percent <= policy.memory_available_min_percent`.
- **Décision** :
  - Étendre `MachineRoutingPolicy` avec `max_concurrent_missions: Option<u16>` et `RoutingPolicy` avec `concurrency_pools: BTreeMap<String, ConcurrencyPoolPolicy>` (`max_concurrent: u16`, `min_available_memory_percent: Option<u8>`, `machines: Vec<String>`, `workloads: Vec<AutoDelegateWorkload>`).
  - Compter les missions actives (`queued | starting | running | working`) par machine et par pool dans `RoutingPlanInput`, marquer `saturated = true` dès qu'une machine atteint `max_concurrent_missions` ou qu'un pool applicable atteint `max_concurrent` ou `available_memory_percent <= pool.min_available_memory_percent`, et exposer une explication française claire en cas de machine imposée.

## R6. Cycle de vie à 3 états (`Actif`, `En veille`, `Archivé = gel serveur`) et `recentContext` paginé dans Bridget Desktop
- **Constat dans le code** :
  - `apps/bridget-desktop/main/store.mjs:150` gère les migrations `ALTER TABLE` idempotentes ; `main/parcel.mjs:22` liste des colonnes fixes (laisser `snoozed_until` avec `DEFAULT 0` hors `parcel.mjs` préserve 100 % de compatibilité inter-versions).
  - `docs/agents-dormants.md` et `crates/bridget-daemon/src/cli.rs:7818` fournissent `bridget agents sleep <UUID> --local-only --json` et `bridget agents wake <UUID> --local-only --json` (`--local-only` évite tout appel au connecteur T3 conformément à la directive « zéro pont T3 »).
- **Décision** :
  1. Ajouter `snoozed_until INTEGER NOT NULL DEFAULT 0` sur `threads`, exposée dans `tree()`, `getThread()` et `editThread(id, { snoozedUntil })`.
  2. Filtrer les fils en veille active (`snoozed_until > Date.now()`) hors de `attentionJobs` / alertes non bloquantes et hors de `VoiceFollow.routes()` (`AND t.snoozed_until <= ?`), tout en levant automatiquement `snoozed_until = 0` dans `store.progress()` dès qu'une mission du fil passe à `decision`, `failed` ou `refused`.
  3. Dans `service.mjs` (`editThread`), lors de `archived === true`, effacer `snoozed_until = 0` et appeler `bridge.setAgentDormant(project, agentAddress, true)` (en mode `--local-only`) si l'agent a un UUID Bridget et aucun autre fil non archivé ; lors de `archived === false`, appeler `bridge.setAgentDormant(project, agentAddress, false)`. Afficher dans l'interface un bandeau/toast de 5 s avec action `Annuler` et la section repliable `En veille (N)` dans `navigation.mjs`.
  4. Enrichir `recentContext(store, id, opts)` dans `main/actions.mjs` avec `maxCharsPerItem`, `totalBudget`, `messageOffset`, `textOffset` et métadonnées `{ text, totalMessages, hasMoreMessages, hasMoreText, nextTextOffset }` (tout en gardant la compatibilité chaîne simple quand aucun objet d'options paginées n'est demandé), et brancher l'aperçu paginé dans `picker.mjs` lors d'un changement de modèle/compte inter-moteur ou d'une passation.
