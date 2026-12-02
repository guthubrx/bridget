# Plan d'implémentation : Spec 322

## 1. Décisions d'architecture et réutilisation de l'existant

- **Compatibilité rollback (`agents.json`)** : `MachineProvision` utilise `#[serde(deny_unknown_fields)]`. Aucune clé supplémentaire n'est ajoutée à `MachineProvision`. Les métadonnées de mode et de coffre sont stockées dans `~/.cache/bridget-core/vaults/<machine>.json` (`0600`) et les clés dans `~/.cache/bridget-core/vault-keys/<machine>.key` (`0600`).
- **Réutilisation directe** :
  - Protocole IPC local existant (`WrapperToDaemon` / `DaemonToWrapper` + `DaemonConnection::connect`, sur le modèle exact de `SentinelStatusRead`).
  - Garde de mutation atomique de `agents.json` existante dans `fleet_remove.rs` (`flock`, SHA-256, `account-registry-backups/`, `write_private`, `AgentRegistry::from_json`).
  - Infrastructure Console Web existante (`console_admin.rs`, `console_ui.rs`, `views/machines.js`, `app.js`, `styles.css`).

## 2. Découpage en 4 lots

### Lot A : Rechargement à chaud (`bridget-transport` + `bridget-daemon`)
- `crates/bridget-transport/src/protocol.rs` : ajouter `WrapperToDaemon::RegistryReload` et `DaemonToWrapper::RegistryReloadResult { result: serde_json::Value }`.
- `crates/bridget-daemon/src/daemon/wrapper_dispatch.rs` :
  - annoncer `"registry_hot_reload_v1"` dans `DaemonIdentityReport::features` ;
  - autoriser `WrapperToDaemon::RegistryReload` dans les listes de messages d'administration locale (au même niveau que `SentinelStatusRead`).
- `crates/bridget-daemon/src/daemon.rs` :
  - traiter `WrapperToDaemon::RegistryReload` avec contrôle `st.peer_uids.get(conn_id) == Some(effective_uid())` ;
  - recharger `AgentRegistry::load_from_path(st.registry.source())`, vérifier, remplacer `st.registry` uniquement en cas de succès, renvoyer un bilan JSON structuré.
- `crates/bridget-daemon/src/registry_reload.rs` (ou helper dans `fleet_add.rs` / `registry.rs`) : client CLI `bridget registry reload [--json]` + helper `try_hot_reload_local_or_master()`.
- `crates/bridget-daemon/src/fleet_remove.rs` : appeler le rechargement à chaud après `--apply`.
- `crates/bridget-daemon/src/cli.rs` : brancher `bridget registry reload [--json]`.

### Lot B : Coffre éphémère serveur tiers (`ephemeral_vault.rs`)
- `crates/bridget-daemon/src/ephemeral_vault.rs` :
  - Types `DeploymentMode` (`Dedicated`, `SharedUser`, `EphemeralThirdParty`), `VaultConfig`, `SkillsSyncFilter`, `VaultStatus`.
  - Gestion de la clé privée côté maître (`ensure_master_vault_key`, `0600`, 32 octets aléatoires hex, zéro copie sur l'hôte distant).
  - Sauvegarde/lecture atomique des métadonnées `vaults/<machine>.json` (`0600`).
  - Générateurs de scripts SSH POSIX sûrs (clé passée par `stdin`, jamais dans la ligne de commande) pour Linux (`gocryptfs` + `/dev/shm/bridget-<id>/skills`) et macOS (`hdiutil` APFS chiffré `sparsebundle`).
  - Création d'archive tar filtrée des skills locaux (exclusions par défaut : `gstack`, `node_modules`, `.git`, `.venv`, `target`, `__pycache__`, fichiers > 5 Mio) et flux direct `tar | ssh ... tar -x` dans le répertoire cible (`0700`).
  - CLI `bridget vault status|unlock|lock|sync-skills --machine <id> [--host <ssh>] [--json]`.

### Lot C : Enrôlement unifié (`fleet_add.rs`)
- `crates/bridget-daemon/src/fleet_add.rs` :
  - `preflight_host(ssh_target)` : sonde SSH unique rapide (timeout borné) retournant OS, arch, CLIs détectés, profils existants (`~/.claude`, `~/.codex`, `~/.cache/bridget-core`), `sudo -n`, `gocryptfs`/`hdiutil`, `/dev/shm` libre, mode recommandé et avertissements lisibles.
  - `plan_registry_addition(value, req)` : fonction pure validant et construisant l'ajout dans `machines` (plus définitions d'agents isolées + connexions `routing_policy` si mode `ephemeral_third_party` ou `shared_user`), vérifiée ensuite via `AgentRegistry::from_json`.
  - `apply_registry_addition(...)` : écriture atomique sous `flock` + vérification `--expect-sha` + sauvegarde `account-registry-backups/` + enregistrement `vaults/<machine>.json` + génération clé si mode `ephemeral_third_party` + appel automatique `registry reload`.
  - CLI `bridget fleet preflight --host <ssh> [--json]` et `bridget fleet add-machine <id> --host <ssh> --mode dedicated|shared_user|ephemeral_third_party [--display-name ...] [--engines claude,codex] [--apply --expect-sha <sha>] [--json]`.

### Lot D : Console Web (`console_admin.rs`, `console_ui.rs`, `views/machines.js`, `app.js`, `styles.css`)
- Ajouter les routes HTTP protégées par `check_private_auth(..., true)` :
  - `POST /api/machines/preflight`
  - `POST /api/machines/add/preview`
  - `POST /api/machines/add/apply`
  - `POST /api/machines/vault`
  - `POST /api/registry/reload`
- Enrichir `route_api_machines_get` avec les métadonnées de mode/coffre lues localement/sur le maître (`deployment_mode`, `vault_configured`, `vault_paths`).
- Mettre à jour `views/machines.js`, `app.js`, `styles.css` :
  - Assistant « + Ajouter un serveur » en modale guidée (SSH + pré-vol live + 3 modes + aperçu SHA + validation + reload).
  - Bouton « Recharger registre » dans la barre `Machines`.
  - Badge de mode + boutons coffre (`Déverrouiller`, `Sync skills`, `Verrouiller`) sur les cartes serveurs tiers.
- Ajuster le budget de lignes dans `console_ui_tests.rs` de manière justifiée et maîtrisée (`<= 5400`).

## 3. Stratégie de tests et vérification

- Tests unitaires Rust (`spec322_*`) via `python3 scripts/build.py cargo --local test -p bridget-daemon --lib` :
  - Rechargement à chaud valide (nouvelle machine acceptée en `WorkerHello`) et invalide (ancien registre conservé intact).
  - Planification `fleet_add` pour les 3 modes (`dedicated`, `shared_user`, `ephemeral_third_party`), détection de doublon, validation `AgentRegistry::from_json`, mutation atomique + vérification SHA.
  - Coffre éphémère : génération clé `0600`, filtrage skills (`gstack` / `node_modules` / gros fichiers exclus), génération commandes Linux (`gocryptfs` + `/dev/shm`) et macOS (`hdiutil`), persistance `vaults/<machine>.json`.
  - Routes Console Web (`console_ui_tests`) et syntaxe JS (`node --check`).
- Compilation macOS arm64 (signé `com.bridget.cli`) + Linux Debian 12 (`rust:1-bookworm` + `check-linux-abi.py`).
- Déploiement flotte 3/3 (`cartae`, `macbook-m1`, `monordinateur`) + vérification réelle `bridget registry reload --json` sur `cartae` sans redémarrer le service + vérification Console Web `:4747`.
