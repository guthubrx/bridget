# Implementation Plan: Console UI « Activité & Graphes » (Spec 319, révisé après contre-revue adverse #1)

**Branch**: `main` (branche unique, décision du 10 novembre 2026) | **Date**: 2026-11-28 | **Spec**: [spec.md](./spec.md) | **Plan Review**: [adversarial-review-plan.md](./adversarial-review-plan.md)

## Summary

Ajouter dans la console web locale `bridget ui` un 5e onglet **« Activité & Graphes »** permettant de suivre en direct et en mode Replay (« Chronologie reconstituée ») tous les graphes DAG et toutes les tâches unitaires gérés par le daemon maître Bridget, ainsi que d'annuler une mission active après confirmation explicite. Suite à la contre-revue adverse #1 (verdict `APPROVE_WITH_ADJUSTMENTS`), le temps réel abandonne `EventSource` (incompatible avec `X-Bridget-Token` sur `check_private_auth`) au profit d'une sonde légère `GET /api/activity/watermark` adossée à un compteur de génération atomique O(1) en mémoire sur `DelegationStore` (0 scan SQL JSON, 0 dépendance Cargo supplémentaire, 0 jeton LLM, pause immédiate quand `document.hidden` ou hors onglet).

## Technical Context

- **Language/Version**: Rust 1.92 (`bridget-transport`, `bridget-daemon`) + Vanilla ES Modules / HTML / CSS / SVG (zéro dépendance externe).
- **Primary Dependencies**: Dépendances déjà présentes dans `crates/bridget-daemon/Cargo.toml` (`axum 0.8.9`, `rusqlite`, `serde`, `serde_json`, `tokio`). **Aucune nouvelle dépendance Cargo.**
- **Storage**: Tables SQLite existantes (`native_delegation_graphs`, `native_delegation_graph_tasks`, `native_delegations`, `executions`, `execution_usage_totals`, `usage_samples`). Aucune migration DDL.
- **Testing**: `TMPDIR=/tmp python3 scripts/build.py cargo test -p bridget-daemon --lib -- --test-threads=1 ...` + `node --check`.
- **Target Platform**: macOS arm64 (`monordinateur`, console locale) + Linux Debian 12 glibc <= 2.36 (`cartae`, `ksstore`).

## Project Structure & Touched Files

### 1. Protocole (`crates/bridget-transport/src/protocol.rs`)
Ajouter 3 variantes additives à `NativeDelegationRequest` (jamais exposées en MCP) :
- `ActivityList { state, kind, engine, project, limit, watermark_only }`
- `ActivityDetail { kind, id }`
- `ActivityGraphCancel { graph_id }`

### 2. Store SQLite & compteurs O(1) (`crates/bridget-daemon/src/delegation.rs`, `crates/bridget-daemon/src/store/ledger_requests.rs`)
- Dans `DelegationStore` :
  - Ajouter un `boot_nonce: String` (initialisé à `open`) et un `activity_generation: Arc<AtomicU64>` (ou `u64` incrémenté via `bump_activity_generation()` dans `save`, `save_graph`, `save_graph_with_metrics`, `begin_round`, `update_state`, etc.) afin que `activity_watermark_token()` soit une lecture O(1) en mémoire sans SQL JSON et détecte plusieurs transitions dans la même seconde.
  - Ajouter `list_all_graphs(&self) -> Result<Vec<NativeGraphRecord>, String>` (lecture ordonnée `updated_at DESC, graph_id DESC`, bornée).
  - Ajouter `list_standalone_tasks(&self) -> Result<Vec<Task>, String>` utilisant `LEFT JOIN native_delegation_graph_tasks gt ON gt.task_id = t.task_id WHERE gt.task_id IS NULL`.
  - Ajouter `task_graph_link(&self, task_id: &str) -> Result<Option<(String, String)>, String>` (`SELECT graph_id, step_id FROM native_delegation_graph_tasks WHERE task_id=?1`).
- Dans `store/ledger_requests.rs` :
  - Étendre `sum_task_usage_tokens` avec une méthode groupée `sum_task_usage_tokens_grouped` (ou optimiser `sum_task_usage_tokens` en une requête `IN (...)` sur `execution_usage_totals` + repli `usage_samples` pour les agents sans ligne `executions`) afin d'éviter le N+1 et de garantir des totaux 100 % cohérents avec `bridget graphs metrics`.

### 3. Daemon (`crates/bridget-daemon/src/daemon/native_graphs.rs`, `native_delegation.rs`, `cli.rs`)
- Rendre générique le message de `require_local_control_principal` (« Cette opération d'administration est réservée au contrôle local du principal humain. »).
- Extraire la phase 1 sous verrou de `handle_cancel` dans `cancel_graph_phase1(st, &mut graph, reject_terminal)` -> `Result<Vec<String>, Value>` qui :
  - si `reject_terminal` (utilisé par `ActivityGraphCancel`), refuse tout graphe `state != "running"` avec `graph_not_active`,
  - mute les étapes, marque le graphe `cancelled`, persiste, et retourne `tasks_to_cancel: Vec<String>`.
  - Phase 2 hors verrou : annule chaque tâche via `cancel_task_for_graph`, compte `cancelled_tasks` et `cancel_errors`, rafraîchit et retourne la vue complète + `cancelled_tasks`.
- Ajouter `handle_activity_list` :
  - Protégé par `require_local_control_principal`.
  - Si `watermark_only == true` : renvoie immédiatement `{ version: 1, status: "ok", watermark: { token, generation, active_graphs, active_tasks } }` (compteurs actifs calculés proprement ou maintenus en mémoire/cache léger).
  - Sinon : fusionne graphes + tâches unitaires (sans tokens ni coût dans la liste pour éviter N+1), applique les filtres `state`, `kind`, `engine`, `project` **AVANT** `limit` (défaut 40, max 100), trie actifs d'abord (`is_active`, en réutilisant `Task::holds_slot` avec indication distincte `guarded_idle` si en `result_available` gardé) puis `updated_at DESC`.
- Ajouter `handle_activity_detail` :
  - Protégé par `require_local_control_principal`.
  - Pour `kind == "graph"` : charge le graphe, `sync_steps_from_tasks` si actif, enrichit chaque étape (`engine`, `model`, `effort`, `machine_id`, `posture`, `cwd`, `task_prompt_excerpt` borné à 4000 car., `exit_conditions` structurées, `usage` agrégé via `sum_task_usage_tokens` + `estimate_tokens_cost_usd`), dérive `finished_at` du max `step.finished_at` si terminal, et génère `timeline` reconstituée avec ordre de départage déterministe `(ts, priority, step_id, iteration)` (rattachant `gate`/verdict au `finished_at` de l'itération et marquant `estimated: true` les éléments non datés comme les candidats Best-of-N).
  - Pour `kind == "task"` : charge la tâche + `task_graph_link`, calcule les phases factuelles (`admitted`, `working`, `terminal`), les tokens/coût, et les extraits bornés à 4000 car.
- Router `ActivityList`, `ActivityDetail`, `ActivityGraphCancel` dans `native_delegation.rs` (`handle_with_fact_inner` + bras `unreachable!()` dans `handle_with_fact_inner_core`, après vérification exhaustive de tous les `match` sur `NativeDelegationRequest`).
- Rendre `pub(crate) fn send_control_request` / `send_control_request_within` accessibles dans `cli.rs`.

### 4. Serveur HTTP Console (`crates/bridget-daemon/src/console_activity.rs`, `console_ui.rs`, `lib.rs`)
- Nouveau module `console_activity.rs` (~230 lignes) :
  - Trait `ActivityBackend: Send + Sync` (défaut : `DaemonActivityBackend` via `spawn_blocking` + `cli::send_control_request`; surchargeable dans `ConsoleState` pour des tests HTTP hermétiques).
  - `GET /api/activity` -> `ActivityList { watermark_only: false, ... }`
  - `GET /api/activity/watermark` -> `ActivityList { watermark_only: true, ... }`
  - `GET /api/activity/detail?kind=graph|task&id=<id>` -> validation stricte de `kind` et `id` (`[A-Za-z0-9_-]`, `<= 128` car.) -> `ActivityDetail`.
  - `POST /api/activity/cancel` -> `check_private_auth(&state, &headers, true)` (CSRF + cookie + loopback) :
    - valide `kind` et `id` (UUID canonique si `kind == "task"`),
    - pour `kind == "graph"` -> `ActivityGraphCancel`, mappe `graph_not_active` -> `409`, `graph_not_found` -> `404`, `human_principal_required` -> `403`,
    - pour `kind == "task"` -> vérifie d'abord `ActivityDetail { kind: "task", id }` ; si `graph_link.is_some()` -> refuse `409 task_in_graph` (« Cette tâche appartient au graphe <graph_id>. Annulez le graphe parent pour éviter toute relance automatique. ») ; sinon appelle `WrapperToDaemon::DelegationCancel { version: 1, task_id, request_id }` et mappe `InvalidRequest` -> `400`, `TaskUnavailable` -> `404`, `HumanActorRequired` -> `403`, `StoreUnavailable` -> `503`.
    - gère proprement un daemon maître inaccessible ou ancien (`503 daemon_unavailable` / `501 unsupported`).
- Brancher les routes et `/assets/views/activity.js` dans `console_ui.rs` + `--view activity` dans `cmd_ui`.

### 5. Frontend Console (`index.html`, `app.js`, `views/activity.js`, `styles.css`)
- `index.html` : onglet latéral « Activité & Graphes » (`data-view="activity"`) + badge `#countActivity`.
- `app.js` :
  - Gestion de `activeView === "activity"` (`allowedInitViews`, titre, chargement initial discret du compteur `#countActivity`).
  - Timer léger `activityPollTimer` toutes les `2000 ms` appelant `GET /api/activity/watermark` via `apiRequest()` (donc avec `X-Bridget-Token` et cookie), **uniquement** quand `state.activeView === "activity" && !document.hidden` ; arrête immédiatement le timer sur `visibilitychange` (caché) ou changement d'onglet ; recharge `/api/activity` (+ `/api/activity/detail` si une mission est sélectionnée et que le mode Replay n'est pas actif) uniquement quand `watermark.token` change.
  - Confirmation d'annulation via `openModal(...)` avec échappement `esc()` obligatoire du titre et de l'ID.
- `views/activity.js` :
  - Liste unifiée filtrable (`Tout`, `En cours`, `Graphes`, `Unitaires`, `Échecs`) + filtre moteur, badges `Graphe` / `Unitaire`, logos `vendorLogoSvg`, jauges strictement factuelles (ratio étapes/budget pour graphe, bande de phases + durée pour tâche unitaire).
  - Canevas SVG interactif pour un graphe : layout topologique O(V+E), courbes de Bézier avec étiquettes `when`, distinction branches prises / écartées (`skipped_condition_not_met`), anneaux de convergence (`k/max`, phase, `gate`, escalade / `Best-of-N`), barres Map `k/N`, bandeau budget.
  - Barre **Replay / Timeline** : bascule `En direct` / `Replay`, mention explicite `Chronologie reconstituée`, contrôles Précédent / Lecture-Pause / Suivant + curseur, marquage des éléments non datés, reconstruction pure de l'état des nœuds/arêtes au jalon `t`.
  - Inspecteur latéral : synthèse claire par défaut (conditions d'entrée/sortie prévues vs cause réelle, historique des itérations, grille Map, tokens & coût indicatif) + `<details>` fermés par défaut (consigne, résultat/erreur, tableau noir) + bouton Annuler (uniquement si actif).
- `styles.css` : styles compacts compatibles Clair/Sombre.
- `console_ui_tests.rs` : inclure `VIEW_ACTIVITY_JS` dans `spec310_ui_line_budget_respected` avec plafond `<= 3800` pour 5 onglets.
