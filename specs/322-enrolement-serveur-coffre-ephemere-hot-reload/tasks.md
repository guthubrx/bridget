# Tâches : Spec 322

## Phase 1 : Rechargement à chaud du registre (Lot A)
- [x] T01 : Ajouter `WrapperToDaemon::RegistryReload` et `DaemonToWrapper::RegistryReloadResult` dans `crates/bridget-transport/src/protocol.rs`.
- [x] T02 : Annoncer `registry_hot_reload_v1` dans `wrapper_dispatch.rs`, autoriser `RegistryReload` en dispatch local et implémenter le rechargement atomique same-UID dans `daemon.rs`.
- [x] T03 : Ajouter la commande CLI `bridget registry reload [--json]` dans `cli.rs` et brancher le rechargement automatique après `fleet_remove --apply`.
- [x] T04 : Écrire les tests `spec322_registry_hot_reload_*` (rechargement valide + conservation ancien registre sur JSON invalide).

## Phase 2 : Coffre éphémère serveur tiers (Lot B)
- [x] T05 : Créer `crates/bridget-daemon/src/ephemeral_vault.rs` (types, gestion clé maître `0600`, métadonnées `vaults/<machine>.json`, filtrage skills, commandes SSH Linux `gocryptfs`+`/dev/shm` et macOS `hdiutil`).
- [x] T06 : Brancher la sous-commande CLI `bridget vault status|unlock|lock|sync-skills` dans `cli.rs`.
- [x] T07 : Écrire les tests `spec322_ephemeral_vault_*` (clé `0600`, filtrage skills, commandes Linux/macOS, persistance métadonnées).

## Phase 3 : Enrôlement unifié (Lot C)
- [x] T08 : Créer `crates/bridget-daemon/src/fleet_add.rs` (`preflight_host`, `plan_registry_addition`, `apply_registry_addition`, `run_cli` pour `preflight` et `add-machine`).
- [x] T09 : Brancher `bridget fleet preflight` et `bridget fleet add-machine` dans `cli.rs`.
- [x] T10 : Écrire les tests `spec322_fleet_add_*` (3 modes, doublon, validation `AgentRegistry::from_json`, conflit SHA).

## Phase 4 : Console Web Machines & persistance navigateur (Lot D)
- [x] T11 : Ajouter les 5 endpoints dans `console_admin.rs` et `console_ui.rs` (`/api/machines/preflight`, `/api/machines/add/preview`, `/api/machines/add/apply`, `/api/machines/vault`, `/api/registry/reload`) et enrichir `GET /api/machines` avec le mode/coffre.
- [x] T12 : Mettre à jour `views/machines.js`, `views/activity.js`, `app.js`, `index.html`, `styles.css` (assistant guidé « + Ajouter un serveur », bouton « Recharger registre », badges mode et boutons coffre, persistance `localStorage` de tous les filtres/tris/modes + bouton `Réinitialiser`).
- [x] T13 : Vérifier `node --check`, mettre à jour le test budget UI et ajouter des tests routes Spec 322 dans `console_ui_tests.rs`.

## Phase 5 : Vérification, documentation et déploiement flotte
- [x] T14 : Exécuter les batteries de tests ciblées via `scripts/build.py cargo`.
- [x] T15 : Mettre à jour `docs/federation-services.fr.md` et `docs/console-and-quotas.fr.md`.
- [x] T16 : Committer et pousser sur `main`, compiler les binaires release macOS arm64 (signé) + Linux Debian 12 (`glibc 2.36`), déployer 3/3 via `deploy-fleet.py --post-delivery`, vérifier `bridget registry reload --json` en direct sur `cartae` et vérifier la Console Web `:4747`.
