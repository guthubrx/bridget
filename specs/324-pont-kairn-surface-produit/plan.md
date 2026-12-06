# Plan d'implementation & Audit de Reutilisation : Spec 324

## Reutilisation de l'existant (Gate `READY`, zero doublon)
1. **Transport daemon <-> console** : reutilisation directe de `NativeDelegationRequest::GraphMetrics` (deja cable entre `bridget ui` sur `monordinateur` et `bridget-core` sur `cartae`), sans ajouter de variant dans `bridget-transport/src/protocol.rs`.
2. **Calcul de cout indicatif USD** : reutilisation directe de `estimate_api_equiv_usd` et de la table `convergence_metrics_raw` (colonnes `roadmap_project`, `roadmap_item` livrees en Spec 323) dans `crates/bridget-daemon/src/convergence_metrics.rs`.
3. **Authentification console** : reutilisation directe de `check_private_auth` et `call_daemon_native_delegation` (pattern `console_activity.rs`).
4. **Telemetrie pont Kairn** : compteurs `AtomicU64` dans `crates/bridget-daemon/src/kairn_bridge.rs` (zero verrou supplementaire sur le chemin critique).
5. **UI console** : reutilisation des classes CSS existantes (`settings-card`, `status-pill`, `btn`, `compact-select`, `kairn-ref-link`, `kairn-ref-badge`) dans `styles.css`.

## Plan par fichier
1. `/Users/moi/.agents/skills/roadmap/SKILL.md` et `/Users/moi/.agents/skills/bridget/SKILL.md` : consigne de transmission automatique de `roadmap_ref` apres `roadmap claim`.
2. `/Users/moi/Nextcloud/10.Scripts/64.bridget/crates/bridget-daemon/src/kairn_bridge.rs` :
   - Ajout de `KairnBridgeStatus` (`configured`, `base_url`, `presence_sent_count`, `presence_error_count`, `circuit_open_until`, `taxonomy_status`, `taxonomy_fetched_at`, `taxonomy_families_count`) alimente par `AtomicU64` dans `presence_worker_loop`.
   - Fonction `bridge_status_nonblocking()`.
3. `/Users/moi/Nextcloud/10.Scripts/64.bridget/crates/bridget-daemon/src/convergence_metrics.rs` :
   - Ajout de la requete SQLite `by_roadmap_item` dans `query_metrics_report` (sur `convergence_metrics_raw` dans la fenetre `window_days`, avec `facturable_tokens` et `estimated_api_equiv_usd`).
4. `/Users/moi/Nextcloud/10.Scripts/64.bridget/crates/bridget-daemon/src/console_admin.rs` & `console_ui.rs` :
   - Ajout de `"kairn_bridge": crate::kairn_bridge::bridge_status_nonblocking()` dans `route_api_settings_get` et `ConsoleStatusResponse`.
   - Nouvelle route `GET /api/kairn/costs` (`route_api_kairn_costs`) interrogeant `NativeDelegationRequest::GraphMetrics` (avec repli propre `items: []` si daemon indisponible).
5. `/Users/moi/Nextcloud/10.Scripts/64.bridget/crates/bridget-daemon/assets/console/app.js`, `views/activity.js`, `views/usage.js`, `views/settings.js`, `styles.css` :
   - `activity.js` : selecteur de filtre Kairn (`Lot Kairn : tous` / `Avec lot Kairn` / chaque `(project / item)` present), masque si aucun lot Kairn ni pont configure.
   - `app.js` + `usage.js` : chargement de `/api/kairn/costs` (non bloquant) et rendu de la carte **Couts reels par lot Kairn** (tri par cout decroissant, lien Kairn securise si `base_url` sure, masque si `items.length === 0 && !kairn_configured`).
   - `settings.js` : carte lecture seule **Pont Kairn** (etat, URL sans secret, cache taxonomie, compteurs presence).
6. Tests unitaires & integration (`convergence_metrics.rs`, `kairn_bridge.rs`, `console_ui_tests.rs`), `node --check`, `audit_ecran.py` + 4 bandes zoomees.
