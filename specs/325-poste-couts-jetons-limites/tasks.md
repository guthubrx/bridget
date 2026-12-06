# Tasks : Spec 325 (Poste Couts, Jetons et Limites)

## Lot 1 : Agregation SQLite et API `/api/usage/analytics`
- [x] T001 Ajouter `TokenCostBreakdown` et `estimate_tokens_cost_breakdown` (tarifs par famille, `priced: false` pour GLM, `cache_savings_usd`, `fast_premium_usd`) dans `/Users/moi/Nextcloud/10.Scripts/64.bridget/crates/bridget-daemon/src/convergence_metrics.rs`.
- [x] T002 Ajouter `query_usage_analytics` (lecture `usage_samples` + enrichissement `native_delegations`, agregation en buckets `(day_utc, provider, machine, model, project, speed)` + `totals`) et l'exposer dans `query_metrics_report` (`usage_analytics`), avec test unitaire de conservation stricte des sommes et economie de cache.
- [x] T003 Exposer `GET /api/usage/analytics` (`route_api_usage_analytics`) dans `/Users/moi/Nextcloud/10.Scripts/64.bridget/crates/bridget-daemon/src/console_activity.rs` et `/Users/moi/Nextcloud/10.Scripts/64.bridget/crates/bridget-daemon/src/console_ui.rs` (avec route asset `/assets/views/usage_analytics.js`), plus test d'integration dans `console_ui_tests.rs`.

## Lot 2 : Console Energie & Routage (`Couts | Jetons | Limites`)
- [x] T004 Creer `/Users/moi/Nextcloud/10.Scripts/64.bridget/crates/bridget-daemon/assets/console/views/usage_analytics.js` : filtres Machine/Fournisseur, fenetres 24h/7j/30j/90j, synthese + courbe journaliere SVG multi-fournisseurs avec infobulle, bandeau Totaux + Economies de cache + Multiplicateur d'abonnement, barres par type/vitesse, tableau Detail (`Modele | Jour | Projet | Lot Kairn`), zero `style` inline.
- [x] T005 Integrer la bascule `Couts | Jetons | Limites` dans `/Users/moi/Nextcloud/10.Scripts/64.bridget/crates/bridget-daemon/assets/console/views/usage.js`, charger `/api/usage/analytics` dans `app.js`, et ajouter les styles clair/sombre dans `styles.css`.

## Lot 3 : Qualification, contre-revue adverse, deploiement flotte 441 et cloture Kairn
- [x] T006 Executer tests Rust + `node --check`, contre-revue adverse orthogonale, `audit_ecran.py` + 4 bandes zoomees sur Couts/Jetons/Limites, commit `main`, builds macOS + Linux Debian 12, `deploy-fleet.py --build-name 441-poste-couts-jetons-limites --post-delivery`, preuves WebP Kairn, cloture `BR-C8-USAGE-COUTS-JETONS` et `menage.py`.
