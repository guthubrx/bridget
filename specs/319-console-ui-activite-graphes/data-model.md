# Data Model: 319-console-ui-activite-graphes (révisé)

Aucune nouvelle table SQLite ni migration DDL. Projections JSON en lecture seule depuis les tables existantes.

## 1. `ActivityWatermark` (O(1) en mémoire, 0 SQL JSON)
```json
{
  "boot_nonce": "9f2a1c3d",
  "generation": 42,
  "active_graphs": 1,
  "active_tasks": 2,
  "token": "9f2a1c3d:42"
}
```
- `generation` est un compteur atomique strictement croissant sur `DelegationStore`, incrémenté à chaque écriture durable de graphe ou de tâche (détecte plusieurs transitions dans la même seconde).
- `active_graphs` compte les graphes `state = 'running'` (index SQL ou colonne `state` directe dans `native_delegation_graphs`). `active_tasks` compte les tâches unitaires actives (`holds_slot()` ou `!terminal()`) maintenu ou calculé sans bloquer le chemin chaud.

## 2. `ActivitySummaryItem` (liste unifiée, sans N+1 tokens)
| Champ | Type | Description |
|-------|------|-------------|
| `kind` | `"graph" \| "task"` | Type de mission |
| `id` | `string` | `graph_id` ou `task_id` |
| `title` | `string` | `graph.title` (ou 1re étape) / 1re ligne propre de la consigne |
| `state` | `string` | État canonique |
| `is_active` | `bool` | Graphe : `state == "running"` ; Tâche : `!task.terminal()` (`admitted\|working\|cancelling`) |
| `holds_slot` | `bool` | Pour tâche : `Task::holds_slot()` (distingue une tâche `result_available` encore gardée) |
| `owner` | `string` | UUID de l'agent parent |
| `project` | `string?` | Nom court du dépôt/projet |
| `engines` | `string[]` | Moteurs dédupliqués |
| `model` | `string?` | Modèle principal |
| `machine_id` | `string?` | Machine d'exécution |
| `created_at` | `i64` | Horodatage création (Unix s) |
| `updated_at` | `i64` | Dernière mise à jour (Unix s) |
| `finished_at` | `i64?` | Graphe terminal : max `step.finished_at` (repli `updated_at`) ; Tâche : `completed_at` |
| `progress` | `ActivityProgress` | Progression strictement factuelle (ratio pour graphe, phase pour tâche) |
| `features` | `ActivityFeatures` | `{ has_convergence, has_map, has_fallback_branch, fallback_recovered, tier_escalated, has_budget }` |

## 3. `ActivityProgress` (zéro faux pourcentage)
- Graphe : `{ mode: "ratio", done, total, completed, skipped, running, waiting, failed, cancelled, label: "3/5 étapes", budget_rounds_used, budget_max_rounds }`.
- Tâche unitaire : `{ mode: "phase", phase, phase_label, rounds, label }`. Jamais de `percent` inventé.

## 4. `GraphActivityDetail`
Enrichit `graph_view(&graph)` avec :
- `owner`, `project`, `created_at`, `updated_at`, `finished_at` (dérivé du max des `step.finished_at` si terminal), `topological_order`
- `usage`: `{ total_tokens, input_tokens, output_tokens, cache_creation_tokens, cache_read_tokens, estimated_cost_usd }` (agrégé via `sum_task_usage_tokens` groupé + `estimate_tokens_cost_usd`)
- `steps[]` : ajoute `engine`, `model`, `effort`, `machine_id`, `posture`, `cwd`, `task_prompt_excerpt` (borné à 4000 car.), `exit_conditions` (règles prévues vs `actual_outcome`), `usage` de l'étape
- `timeline`: `TimelineEvent[]` (chronologie reconstituée) et `timeline_reconstructed: true`.

## 5. `TaskActivityDetail`
- `task_id`, `title`, `state`, `is_active`, `holds_slot`, `owner`, `parent_task_id`, `graph_link` (`{ graph_id, step_id }` ou `null`)
- `engine`, `model`, `service_tier`, `posture`, `machine_id`, `cwd`, `project`
- `created_at`, `started_at`, `updated_at`, `completed_at`, `reply_timeout`, `rounds`
- `phases`: jalons factuels (`admitted`, `working`, `terminal`) avec état et horodatage
- `usage`: tokens & coût indicatif (via `sum_task_usage_tokens` + `estimate_tokens_cost_usd`)
- `prompt_excerpt` (borné à 4000 car.), `result_excerpt` (borné à 4000 car.), `error`.

## 6. `TimelineEvent` (chronologie reconstituée)
| Champ | Type | Description |
|-------|------|-------------|
| `seq` | `u32` | Index ordonné 0..N-1 |
| `ts` | `i64` | Horodatage Unix enregistré (ou horodatage de rattachement si `estimated: true`) |
| `priority` | `u8` | Ordre déterministe à la seconde égale (`0: graph_created`, `1: step_started`, `2: iteration_started`, `3: map_item_started`, `4: map_item_finished`, `5: iteration_finished` incluant `gate`/verdict, `6: escalation_candidate`, `7: blackboard_write`, `8: step_finished`, `9: graph_finished`) |
| `kind` | `string` | Type de jalon |
| `step_id` | `string?` | Étape concernée |
| `iteration` | `u8?` | Itération si convergence |
| `state` | `string?` | État résultant |
| `label` | `string` | Libellé français factuel |
| `estimated` | `bool` | `true` si l'événement n'avait pas d'horodatage propre (ex. candidat Best-of-N ou `gate` rattaché à `iteration.finished_at`) |
