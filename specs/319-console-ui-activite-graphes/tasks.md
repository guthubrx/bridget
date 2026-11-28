# Tasks: Console UI « Activité & Graphes » (Spec 319)

**Input**: `spec.md`, `plan.md`, `research.md`, `data-model.md`, `contracts/console-activity-api.md`, `adversarial-review-plan.md`, `reuse-audit.md`  
**Branch**: `main` (branche unique)

---

## Phase 1 : Protocole & Store SQLite (Fondations)

- [x] **T001** Ajouter les 3 variantes additives `ActivityList`, `ActivityDetail`, `ActivityGraphCancel` dans `crates/bridget-transport/src/protocol.rs` (`NativeDelegationRequest`) et vérifier exhaustivement tous les `match` sur `NativeDelegationRequest` dans le workspace.
- [x] **T002** Ajouter dans `crates/bridget-daemon/src/delegation.rs` :
  - `boot_nonce` + compteur atomique `activity_generation` incrémenté à chaque écriture de graphe ou de tâche (`save`, `save_graph`, `save_graph_with_metrics`, `begin_round`, `save_refusal` si pertinent) + accesseur O(1) `activity_generation()` / `activity_boot_nonce()`,
  - `list_activity_graphs(&self)` (ordonné `updated_at DESC, graph_id DESC`),
  - `list_standalone_tasks(&self)` (avec `LEFT JOIN native_delegation_graph_tasks gt ON gt.task_id = t.task_id WHERE gt.task_id IS NULL`),
  - `task_graph_link(&self, task_id)` (`SELECT graph_id, step_id FROM native_delegation_graph_tasks WHERE task_id=?1`),
  - `count_active_graphs(&self)` (colonne `state = 'running'`, sans JSON).
- [x] **T003** Optimiser `sum_task_usage_tokens` dans `crates/bridget-daemon/src/store/ledger_requests.rs` en lecture groupée par lot (`IN (...)`) sur `execution_usage_totals` + repli `usage_samples` (zéro N+1, cohérence totale avec `bridget graphs metrics`).

## Phase 2 : Handlers Daemon & Sécurité Humaine (US1, US2, US3, US4, US5)

- [x] **T004** Dans `crates/bridget-daemon/src/daemon/native_graphs.rs` :
  - rendre générique le message de `require_local_control_principal`,
  - factoriser la phase 1 sous verrou d'annulation de graphe dans `cancel_graph_phase1(st, &mut graph, reject_terminal) -> Result<Vec<String>, Value>`,
  - implémenter `handle_activity_graph_cancel` (refus `graph_not_active` si non `running`, phase 2 hors verrou retournant `cancelled_tasks` et `cancel_errors`).
- [x] **T005** Dans `crates/bridget-daemon/src/daemon/native_graphs.rs`, implémenter `handle_activity_list` :
  - mode `watermark_only: true` O(1) sans scan SQL JSON de `native_delegations`,
  - fusion graphes + tâches unitaires, filtres `state`, `kind`, `engine`, `project` appliqués **avant** `limit` (défaut 40, max 100), tri actifs d'abord (`is_active`, `holds_slot`) puis `updated_at DESC`, jauges strictement factuelles (ratio graphe, phase tâche).
- [x] **T006** Dans `crates/bridget-daemon/src/daemon/native_graphs.rs`, implémenter `handle_activity_detail` :
  - graphe : `graph_view` + métadonnées étapes (`engine`, `model`, `effort`, `machine_id`, `posture`, `cwd`, `task_prompt_excerpt` borné 4000 car., `exit_conditions` structurées), tokens/coût via `sum_task_usage_tokens` + `estimate_tokens_cost_usd`, `finished_at` dérivé du max des `step.finished_at`, et `timeline` reconstituée (ordre déterministe `(ts, priority, step_id, iteration)`, `gate`/verdict rattaché à `iteration.finished_at`, `estimated: true` sur éléments non datés).
  - tâche : phases factuelles (`admitted`, `working`, `terminal`), `graph_link`, tokens/coût, extraits bornés à 4000 car.
- [x] **T007** Brancher `ActivityList`, `ActivityDetail`, `ActivityGraphCancel` dans `crates/bridget-daemon/src/daemon/native_delegation.rs` (`handle_with_fact_inner` + `handle_with_fact_inner_core`) et exposer `pub(crate) fn send_control_request` / `send_control_request_within` dans `crates/bridget-daemon/src/cli.rs`.

## Phase 3 : Serveur HTTP Console Locale (`console_activity.rs`, `console_ui.rs`)

- [x] **T008** Créer `crates/bridget-daemon/src/console_activity.rs` avec le trait `ActivityBackend`, `DaemonActivityBackend` (via `spawn_blocking` + `cli::send_control_request`), et les 4 handlers HTTP authentifiés (`check_private_auth`) :
  - `GET /api/activity`
  - `GET /api/activity/watermark`
  - `GET /api/activity/detail` (validation stricte `kind` et `id`)
  - `POST /api/activity/cancel` (CSRF obligatoire, validation UUID pour tâche, garde `409 task_in_graph`, réemploi `WrapperToDaemon::DelegationCancel` pour tâche unitaire, `ActivityGraphCancel` pour graphe, mapping complet des statuts HTTP `400/403/404/409/501/503`).
- [x] **T009** Déclarer `mod console_activity;` dans `crates/bridget-daemon/src/lib.rs` et câbler `VIEW_ACTIVITY_JS`, `/assets/views/activity.js`, les 4 routes `/api/activity*`, `activity_override` sur `ConsoleState` et `--view activity` dans `crates/bridget-daemon/src/console_ui.rs`.

## Phase 4 : Interface Console Web SVG & Timeline (`assets/console/`)

- [x] **T010** Mettre à jour `crates/bridget-daemon/assets/console/index.html` (onglet latéral « Activité & Graphes » `data-view="activity"` + pastille `#countActivity`) et `crates/bridget-daemon/assets/console/app.js` (navigation `activity`, polling léger `GET /api/activity/watermark` toutes les 2 s uniquement quand `activeView === "activity" && !document.hidden`, arrêt sur `visibilitychange` / changement d'onglet, modale de confirmation d'annulation avec `esc()` obligatoire).
- [x] **T011** Créer `crates/bridget-daemon/assets/console/views/activity.js` :
  - liste unifiée filtrable (`Tout`, `En cours`, `Graphes`, `Unitaires`, `Échecs`, moteur) avec badges, logos `vendorLogoSvg`, jauges factuelles,
  - canevas SVG interactif DAG (layout topologique O(V+E), courbes de Bézier + étiquettes `when`, branches prises vs `skipped_condition_not_met`, anneaux de convergence `k/max` + phase + `gate` + escalade/Best-of-N, barres Map `k/N`, budget),
  - barre Replay (« Chronologie reconstituée », Précédent / Lecture-Pause / Suivant / curseur, reconstruction pure de l'état des nœuds/arêtes au jalon `t`, marquage des éléments non datés),
  - inspecteur latéral (synthèse par défaut + conditions de sortie prévues vs constatées + historique itérations + grille Map + tokens/coût + `<details>` repliés consigne/résultat/tableau noir + bouton Annuler si actif).
- [x] **T012** Ajouter les styles compacts Clair/Sombre dans `crates/bridget-daemon/assets/console/styles.css`.

## Phase 5 : Tests, Vérification, Convergence & Revue Adverse Code

- [x] **T013** Écrire et exécuter les tests unitaires Rust daemon (`native_graphs.rs`) :
  - `ActivityList` fusion sans doublon de sous-tâches, filtres avant `limit`, `watermark_only` O(1) incrémenté dans la même seconde,
  - `ActivityDetail` graphe (convergence + `gate` + Plan B + Map + tableau noir + `timeline` déterministe) et tâche unitaire,
  - `ActivityGraphCancel` (succès sur `running` + `cancelled_tasks`, refus `graph_not_active` sur terminal),
  - refus `human_principal_required` pour tout agent enregistré sur `ActivityList`, `ActivityDetail`, `ActivityGraphCancel`.
- [x] **T014** Écrire et exécuter les tests HTTP console (`console_ui_tests.rs`) :
  - `401` sans jeton/cookie, `403` sans CSRF sur `POST /api/activity/cancel`,
  - `GET /api/activity`, `GET /api/activity/watermark`, `GET /api/activity/detail`, `GET /assets/views/activity.js`,
  - `POST /api/activity/cancel` (`200` graphe, `409` graphe terminal, `409` sous-tâche `task_in_graph`, `200` tâche unitaire, `400` ID invalide),
  - XSS : vérifier qu'un titre contenant `<script>alert(1)</script>` est échappé dans le code de vue et la modale,
  - mettre à jour `spec310_ui_line_budget_respected` en incluant `VIEW_ACTIVITY_JS` (plafond `<= 3800` pour 5 onglets).
- [x] **T015** Exécuter `node --check` sur tous les `.js` de `crates/bridget-daemon/assets/console/` et lancer les suites Rust ciblées via `TMPDIR=/tmp python3 scripts/build.py cargo test -p bridget-daemon --lib -- --test-threads=1 ...`.
- [x] **T016** Vérifier `CONVERGED` (chaque exigence FR/NFR/SC -> `fichier:ligne` + preuve test) et lancer la contre-revue adverse #2 (code) sur un autre fournisseur (`Claude` ou `Codex`), enregistrer `adversarial-review-code.md` et corriger tout P0/P1/P2 confirmé.

## Phase 6 : Livraison, Activation Flotte & Ménage

- [x] **T017** Audit final (sécurité, complexité, minimalisme), commit ciblé sur `main` (sans toucher `skills/bridget/*`), push sur `github` et `origin`, vérification `git ls-remote`.
- [x] **T018** Compilations release en parallèle : Linux Debian 12 (`rust:1.92-bookworm` Docker sur `ksstore` + `scripts/check-linux-abi.py`) et macOS arm64 (`python3 scripts/build.py cargo --local build --release --bin bridget`).
- [x] **T019** Activation flotte `374-console-ui-activite-graphes` via `scripts/deploy-fleet.py --canary ksstore --backup-db --json` (`cartae`, `ksstore`, `monordinateur`, sans toucher `com.bridget.t3`), vérification live `bridget status` + `GET /api/activity`, puis `menage.py` + `scripts/build.py clean` + rapport final complet.
