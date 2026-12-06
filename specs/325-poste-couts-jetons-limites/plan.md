# Plan & Audit de Reutilisation : Spec 325

## Reutilisation de l'existant (`READY`)
1. **Transport daemon <-> console** : reutilisation directe de `NativeDelegationRequest::GraphMetrics { project: None, window_days: Some(window), compare: None }` (0 nouveau variant dans `bridget-transport/src/protocol.rs`).
2. **Donnees SQLite** : `usage_samples` (5 229 releves, 104 jours, `agent`, `observed_at`, `input_tokens`, `output_tokens`, `cache_creation_input_tokens`, `cache_read_input_tokens`, `source`, `provider_kind`, `model`) enrichi en memoire par une seule passe sur `native_delegations` (`child` -> `machine_id`, `project`, `service_tier`), plus `by_roadmap_item` existant pour l'onglet `Lot Kairn`.
3. **Tarification** : extension de `estimate_tokens_cost_usd` en `estimate_tokens_cost_breakdown` dans `crates/bridget-daemon/src/convergence_metrics.rs` (renvoyant `priced`, `input_usd`, `output_usd`, `cache_write_usd`, `cache_read_usd`, `total_usd`, `cache_savings_usd`, `fast_premium_usd`).
4. **Console UI** : nouveau module propre `crates/bridget-daemon/assets/console/views/usage_analytics.js` (embedde via `include_str!` dans `console_ui.rs`, route `/assets/views/usage_analytics.js`) appele depuis `views/usage.js`, reutilisation de `logos.js` et `styles.css`.

## Architecture des buckets (`usage_analytics`)
- `query_usage_analytics(conn, window_days, now)` retourne :
  - `window_days`, `since_ts`, `now`, `sessions_count`, `samples_count`
  - `buckets`: tableau de buckets pre-agreges par `(day_utc, provider, machine, model, project, speed)` contenant `samples`, `sessions`, `input_tokens`, `output_tokens`, `cache_creation_tokens`, `cache_read_tokens`, `priced`, `input_usd`, `output_usd`, `cache_write_usd`, `cache_read_usd`, `total_usd`, `cache_savings_usd`, `fast_premium_usd`.
  - `totals`: grand total pre-calcule sur toute la fenetre (pour verif unitaire de conservation).
- Route console authentifiee `GET /api/usage/analytics?window_days=1|7|30|90` dans `console_activity.rs` + montage dans `console_ui.rs`.
- Filtrage `machine` et `provider` instantane cote client sur `buckets`, garantissant l'egalite stricte entre grand total, graphique journalier, barres par type/vitesse et tableau `Detail`.
