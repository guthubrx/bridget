# Tasks : Spec 324 (Pont Kairn surface produit)

## Lot 1 : Automatisation cote agents (skills globales)
- [x] T001 Mettre a jour `/Users/moi/.agents/skills/roadmap/SKILL.md` et `/Users/moi/.agents/skills/bridget/SKILL.md` pour prescrire la transmission automatique de `roadmap_ref: { project_id, item_id, url }` dans `bridget_auto_delegate` et `bridget_delegate_graph` des qu'un lot est pris en charge (`roadmap claim`), et verifier les liens symboliques Claude/Gemini/Codex.

## Lot 2 : API backend Bridget (`/api/kairn/costs` et `kairn_bridge` dans `/api/settings` + `/api/status`)
- [x] T002 Ajouter les compteurs atomiques non bloquants (`presence_sent_count`, `presence_error_count`, `circuit_open_until`) et `KairnBridgeStatus` / `bridge_status_nonblocking()` dans `/Users/moi/Nextcloud/10.Scripts/64.bridget/crates/bridget-daemon/src/kairn_bridge.rs`, avec test unitaire.
- [x] T003 Ajouter l'agregation `by_roadmap_item` (etapes, approbation, iterations, duree, jetons facturables, cache read, cout indicatif USD, derniere fin) dans `query_metrics_report` de `/Users/moi/Nextcloud/10.Scripts/64.bridget/crates/bridget-daemon/src/convergence_metrics.rs`, avec test unitaire.
- [x] T004 Exposer `GET /api/kairn/costs` (`route_api_kairn_costs`) et `kairn_bridge` dans `/api/settings` et `/api/status` via `/Users/moi/Nextcloud/10.Scripts/64.bridget/crates/bridget-daemon/src/console_admin.rs` et `/Users/moi/Nextcloud/10.Scripts/64.bridget/crates/bridget-daemon/src/console_ui.rs`, avec test d'integration dans `console_ui_tests.rs`.

## Lot 3 : Surface produit console web Bridget (Activite, Energie & Routage, Parametres)
- [x] T005 Ajouter le filtre sobre par lot/projet Kairn dans `/Users/moi/Nextcloud/10.Scripts/64.bridget/crates/bridget-daemon/assets/console/views/activity.js` (masque si non utilise, zero `style` inline).
- [x] T006 Charger `/api/kairn/costs` dans `/Users/moi/Nextcloud/10.Scripts/64.bridget/crates/bridget-daemon/assets/console/app.js` et afficher la section **Couts reels par lot Kairn** dans `/Users/moi/Nextcloud/10.Scripts/64.bridget/crates/bridget-daemon/assets/console/views/usage.js` (masquee proprement si desactive et sans donnee, zero `style` inline).
- [x] T007 Afficher la carte lecture seule **Pont Kairn** dans `/Users/moi/Nextcloud/10.Scripts/64.bridget/crates/bridget-daemon/assets/console/views/settings.js` et ajouter les styles CSS dedies dans `/Users/moi/Nextcloud/10.Scripts/64.bridget/crates/bridget-daemon/assets/console/styles.css`.

## Verification, revue adverse, livraison flotte et cloture Kairn
- [x] T008 Executer les tests cibles Rust via `scripts/build.py cargo --local test`, `node --check`, verifier `DASH_VIOLATIONS=0`, lancer une contre-revue adverse orthogonale, faire Converge + Audit, committer et pousser `main`, compiler macOS + Linux Debian 12, deployer flotte (`deploy-fleet.py --post-delivery`), passer `audit_ecran.py` + 4 bandes zoomees sur la console active, attacher preuves WebP et clore `BR-C7-PONT-KAIRN-UI` dans Kairn + `menage.py`.
