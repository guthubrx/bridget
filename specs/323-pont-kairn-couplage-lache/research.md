# Research : Spec 323 (Pont Kairn a couplage lache)

## 1. Hypothese 1 : Compatibilite `canonical` et retrocompatibilite SQLite
- **Hypothese** : Ajouter `roadmap_ref: Option<RoadmapRef>` sur `AutoDelegateV2`, `DelegateGraphRequest`, `DelegateGraphStep`, `Task` et `NativeGraphRecord` ne casse ni l'empreinte canonique des requetes existantes ni le decodage SQLite des anciennes lignes.
- **Preuve code** :
  - `crates/bridget-transport/src/protocol.rs:2399` (`DelegateGraphRequest`) et `:2467` (`AutoDelegateV2`) utilisent deja `#[serde(default, skip_serializing_if = "Option::is_none")]` sur tous les champs optionnels (`deliverable`, `urgent`, `on_complete_handoff`, etc.).
  - `crates/bridget-daemon/src/delegation.rs:1069` (`Task`) et `:3855` (`NativeGraphRecord`) utilisent `#[serde(default, skip_serializing_if = "Option::is_none")]` pour tous les champs ajoutes ulterieurement.
  - `crates/bridget-daemon/src/convergence_metrics.rs:272-290` applique deja un `ALTER TABLE convergence_metrics_raw ADD COLUMN` idempotent par inspection `PRAGMA table_info`.
- **Decision** : Ajouter `roadmap_ref` avec `#[serde(default, skip_serializing_if = "Option::is_none")]` partout, et deux colonnes `roadmap_project TEXT NOT NULL DEFAULT ''` et `roadmap_item TEXT NOT NULL DEFAULT ''` via la boucle de migration existante de `convergence_metrics.rs`.

## 2. Hypothese 2 : Format de configuration client Kairn et endpoint taxonomie
- **Hypothese** : Bridget peut lire la configuration Kairn existante sans creer un second format de fichier ni demander un nouveau secret.
- **Preuve terrain** :
  - Inspection de `/Users/moi/.config/roadmap/client.json` (cles uniquement, sans lire la valeur du jeton) : `{"url": "https://roadmap.cartae.app", "token": "<52 car.>"}`.
  - Inspection de `/Users/moi/Nextcloud/10.Scripts/75.roadmap/src/remote.rs:285-293` et `src/server.rs:1307` : `GET {url}/api/taxonomy/global` avec `Authorization: Bearer {token}` est deja en production.
- **Decision** : Reutiliser exactement `ROADMAP_URL` + `ROADMAP_TOKEN` (prioritaires pour tests et overrides) avec repli sur `~/.config/roadmap/client.json` (cles `url` et `token`). Si absent ou incomplet, le pont reseau reste 100 % inactif.

## 3. Hypothese 3 : Client HTTP sans nouvelle dependance Cargo
- **Hypothese** : `minreq` est deja disponible dans `bridget-daemon` avec HTTPS et support de timeout.
- **Preuve code** : `crates/bridget-daemon/src/usage_quotas.rs:2799`, `console_admin.rs:1363`, `t3code_contract.rs:663`, `mobile/notifications.rs:147` utilisent deja `minreq::get` / `minreq::post` en HTTPS avec `.with_timeout(...)` et `.with_header(...)`.
- **Decision** : Utiliser `minreq` exclusivement dans `crates/bridget-daemon/src/kairn_bridge.rs`, zero ajout dans `Cargo.toml`.

## 4. Hypothese 4 : Non-blocage et isolation des secrets
- **Hypothese** : Des appels HTTP vers un serveur distant (`roadmap.cartae.app`) ne doivent jamais ralentir `tick()` ni `route_api_status()`.
- **Preuve architecture** : `tick()` dans `native_graphs.rs:7010` s'execute sur la cadence principale du daemon ; `route_api_status()` dans `console_ui.rs:980` alimente le polling de la console locale.
- **Decision** :
  - Un seul thread worker `bridget-kairn-bridge` lit un `mpsc::sync_channel(64)` via `try_send` (perte gracieuse si sature, jamais de blocage sous mutex).
  - Timeout HTTP borne a 2 secondes (`with_timeout(2)`), coupe-circuit exponentiel (`60 s -> 120 s -> 300 s`) apres 3 echecs consecutifs.
  - Le jeton `token` reste en memoire privee dans `KairnBridgeConfig`, jamais serialise, jamais loggue (Debug manuel masque `[REDACTED]`).
