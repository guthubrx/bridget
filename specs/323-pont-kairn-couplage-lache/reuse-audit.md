# Audit de reutilisation de l'existant : Spec 323

- **Statut** : `READY`
- **Date** : 2026-12-06
- **Methode** : recherche `rg` transversale sur `crates/bridget-transport`, `crates/bridget-daemon`, `scripts/` et `Cargo.toml`.

## Inventaire des elements du plan et arbitrage

| Element propose | Recherche existant (`rg`) | Equivalent trouve | Decision | Justification |
|---|---|---|---|---|
| Type `RoadmapRef` | `rg "roadmap\|kairn" crates/` | Aucun type existant | `CREER` | Nouveau contrat partage minimal dans `crates/bridget-transport/src/protocol.rs` (3 champs). |
| Champs MCP `bridget_auto_delegate` et `bridget_delegate_graph` | `crates/bridget-daemon/src/delegation_mcp.rs:1768,1800,1986,2140` | Parseurs et schemas existants | `REUTILISER` | Etendre les listes de champs autorises et parseurs en place. |
| Persistance tache et graphe | `crates/bridget-daemon/src/delegation.rs:1069,3855` | `Task` et `NativeGraphRecord` avec `#[serde(default)]` | `REUTILISER` | Ajouter `Option<RoadmapRef>` avec `skip_serializing_if = "Option::is_none"`. |
| Metriques de convergence SQLite | `crates/bridget-daemon/src/convergence_metrics.rs:92,272-290` | Table `convergence_metrics_raw` + boucle `ALTER TABLE` idempotente | `REUTILISER` | Ajouter `roadmap_project` et `roadmap_item` dans la migration existante. |
| Exposition Activite et Console | `crates/bridget-daemon/src/console_activity.rs`, `assets/console/views/activity.js`, `console_ui.rs:980` | Routes `/api/activity`, `/api/status` et vues JS existantes | `REUTILISER` | Enrichir les payloads existants et le rendu carte/detail sans nouvelle route. |
| Client HTTP sortant | `crates/bridget-daemon/Cargo.toml` + `usage_quotas.rs:2799`, `console_admin.rs:1363` | `minreq` deja integre avec HTTPS et timeout | `REUTILISER` | Zero nouvelle dependance Cargo. |
| Module `crates/bridget-daemon/src/kairn_bridge.rs` | `rg "kairn\|api/presence\|taxonomy/global" crates/` | Aucun module Kairn existant | `CREER` | Isole la config opt-in, le worker async `POST /api/presence` (coupe-circuit) et le cache `GET /api/taxonomy/global` hors des fichiers coeur deja volumineux (Article XX). |
| Script `scripts/kairn-cost-report.py` | `ls scripts/` | Aucun script de croisement Kairn | `CREER` | Outil autonome hors-ligne en Python stdlib, zero couplage runtime. |

## Arbitrages
Aucun doublon detecte ; aucune nouvelle dependance externe ajoutee ; aucun wrapper superflu.

## Gate avant tasks
- [x] Tous les services, modules, endpoints, tables et dependances du plan ont ete verifies par `rg`
- [x] Aucun doublon non arbitre detecte
- [x] Les regles projet (`AGENTS.md`, branche unique `main`, `scripts/build.py`) sont respectees
- [x] `reuse-audit.md` pret pour la generation de `tasks.md`
