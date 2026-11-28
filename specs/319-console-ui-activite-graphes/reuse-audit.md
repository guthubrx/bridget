# Audit de l'existant & anti-duplication (`reuse-audit.md`) — Spec 319

**Statut global** : `PASS`  
**Date** : 2026-11-28

## 1. Inventaire des éléments existants réutilisés (zéro reconstruction)

| Besoin Spec 319 | Existant vérifié (`fichier:ligne`) | Action retenue |
|----------------|-----------------------------------|----------------|
| Canal de contrôle console -> daemon maître `cartae` | `cli::send_control_request` (`crates/bridget-daemon/src/cli.rs:7617`) | **Réutiliser** en passant la visibilité à `pub(crate)`. Prouvé live depuis `monordinateur` (`bridget graphs metrics` et `bridget control delegations`). |
| Garde de contrôle humain local sur requêtes graphe | `native_graphs::require_local_control_principal` (`daemon/native_graphs.rs:2281`) | **Réutiliser** pour `ActivityList`, `ActivityDetail`, `ActivityGraphCancel` (avec libellé générique). |
| Annulation humaine d'une tâche unitaire | `WrapperToDaemon::DelegationCancel` -> `handle_delegation_cancel` (`daemon.rs:14048`, dispatch `:16966`) | **Réutiliser directement** depuis `POST /api/activity/cancel` (`kind=task`), après garde `task_in_graph`. |
| Annulation d'un graphe et de toutes ses sous-tâches | `native_graphs::handle_cancel` (`daemon/native_graphs.rs:2615-2730`) + `cancel_task_for_graph` (`:3904`) | **Factoriser** la phase 1 sous verrou en `cancel_graph_phase1` partagée entre `handle_cancel` et `handle_activity_graph_cancel`. |
| Sérialisation des étapes et compteurs d'un graphe | `native_graphs::graph_view` (`daemon/native_graphs.rs:1653`) + `sync_steps_from_tasks` | **Réutiliser** comme base de `GraphActivityDetail`. |
| Somme des tokens attestés (avec repli `usage_samples`) | `LedgerStore::sum_task_usage_tokens` (`store/ledger_requests.rs:268-345`) + `collect_step_usage_agents` (`daemon/native_graphs.rs:2373`) | **Optimiser en lot et réutiliser** (aucune seconde implémentation SQL parallèle). |
| Estimation du coût API équivalent USD | `convergence_metrics::estimate_tokens_cost_usd` (`convergence_metrics.rs:233`) | **Réutiliser directement**. |
| Détection de créneau occupé d'une tâche | `Task::holds_slot` (`delegation.rs:1316`) | **Réutiliser directement**. |
| Auth HTTP console locale + CSRF + réponses d'erreur | `console_ui::check_private_auth` (`:409-448`), `json_with_headers`, `error_response` | **Réutiliser directement**. |
| Client fetch authentifié navigateur | `apiRequest` (`assets/console/api.js`) | **Réutiliser directement** (y compris pour `/api/activity/watermark`). |
| Logos SVG des moteurs | `vendorLogoSvg` (`assets/console/logos.js:5`) | **Réutiliser directement** (liste + nœuds SVG + inspecteur). |
| Modale de confirmation + bandeau de feedback | `openModal`, `closeModal`, `showFeedback`, `esc` (`assets/console/app.js:28-109`) | **Réutiliser directement** (avec `esc()` systématique). |

## 2. Nouveaux artefacts strictement nécessaires et justifiés

| Nouvel élément | Justification anti-duplication |
|----------------|--------------------------------|
| 3 variantes additives `NativeDelegationRequest::ActivityList`, `ActivityDetail`, `ActivityGraphCancel` | `DelegationOverviewRead` ne projette que les tâches (sans graphes, sans détail d'étapes/convergence/Map/blackboard) et `GraphStatus`/`GraphCancel` sont restreints au propriétaire agent. |
| `crates/bridget-daemon/src/console_activity.rs` | `console_admin.rs` fait déjà 2542 lignes ; isoler les 4 routes `/api/activity*` et le trait testable `ActivityBackend` dans un module dédié ~230 lignes évite de gonfler `console_admin.rs` et `console_ui.rs`. |
| `crates/bridget-daemon/assets/console/views/activity.js` | Suit exactement l'architecture modulaire par vue existante (`views/accounts.js`, `views/machines.js`, `views/settings.js`, `views/usage.js`). |

## 3. Contrôle final du gate

- [x] Aucun service, handler d'annulation de tâche, requête de tokens, client HTTP ou composant de modale n'est dupliqué.
- [x] Aucune table SQLite ni migration inutile n'est ajoutée.
- [x] Aucune dépendance Cargo ni JS externe n'est ajoutée.
- [x] Verdict : **`PASS`**.
