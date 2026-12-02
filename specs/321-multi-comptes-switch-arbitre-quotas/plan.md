# Plan 321 : Multi-comptes isolés, switch instantané flotte et arbitre « Zéro gâchis »

## Architecture retenue

### 1. Nouveau module pur `crates/bridget-daemon/src/account_yield.rs`
- **Persistance atomique (`0600`)** : `<cache_dir>/account-arbitrage.json` (`AccountArbitrageFile`, `version: 1`) :
  - `policies: BTreeMap<String, EngineArbitragePolicy>` (clé = `engine` ou `engine@machine_id`) :
    - `mode`: `Auto` | `Relay` | `Manual`
    - `pinned_account`: `Option<String>` (email ou identifiant de connexion / slot)
    - `relay_order`: `Vec<String>`
    - `hysteresis_margin`: `u16` (défaut `30` sur échelle `0..=1000`)
    - `min_5h_remaining_percent`: `u8` (défaut `10`)
  - `last_chosen: BTreeMap<String, LastAccountChoice>` (clé = `engine:pool`)
- **Moteur de scoring déterministe `score_account_snapshots(...)`** :
  - Complexité : `O(C * W)` avec `C <= 32` comptes par fournisseur et `W <= 8` fenêtres.
  - Prend des snapshots issus de `UsageCacheFile` / `UsageReport` (sans I/O dans la fonction de calcul) :
    - filtrage du pool (`pool_for_model(engine, model)`) ;
    - garde-fou `7j == 0` / `exhausted` et pénalité `5h < min_5h_remaining_percent` ;
    - `expiry_pressure` (urgence de reset + débit `%/h` requis + marge pondérée par `plan_type`) ;
    - `banked_pressure` (`manual_resets_available` + proximité de `min(manual_reset_expirations)`) + détection `banked_reset_ready` ;
    - `hysteresis_margin` si le compte correspond à `last_chosen` ;
    - génération d'une `reason` française concise en 1 ligne.
- **Synchronisation console locale -> maître** :
  - Lecture/écriture directe quand l'hôte est le maître (`cartae`), ou via SSH (`bridget accounts arbitrage ...`) quand la console tourne sur `monordinateur`, avec miroir local dans `~/.cache/bridget-core/account-arbitrage.json`.

### 2. Extensions `crates/bridget-daemon/src/provider_accounts.rs`
- Ajout du support `cursor` sur Linux (`XDG_CONFIG_HOME` / profil isolé `provider-accounts/<id>/cursor`) et de l'extension des actions :
  - `switch_fleet_connections_in_registry(registry_path, engine, machines, target_accounts, enable_all_for_auto)` :
    - Met à jour atomiquement `routing_policy.connections[].enabled` pour les connexions du `(engine, machines)` dans `agents.json` (tous comptes primaires + `account-*`), sans toucher aux autres fournisseurs ni aux machines hors portée.
    - Incrémente `routing_policy.revision`, sauvegarde backup borné, valide `AgentRegistry::from_json`, vérifie la relecture.
  - `prepare_fleet_slot_on_registry(registry_path, slot, engine, machine_id, source_connection_id, profile_dir_override)` :
    - Crée `account-<slot>-<machine>` (ou `account-<slot>` si local unique) dans `agents`, `routing_policy.connections`, `routing_policy.model_catalog`, et ajoute l'`agent_type` dans `machines.<machine_id>.allowed_agent_types` sur le maître si présent.
  - Sous-commandes CLI internes / humaines `bridget accounts switch ...`, `bridget accounts prepare-fleet ...`, `bridget accounts arbitrage ...` (appelables en local ou à distance par SSH depuis la console).

### 3. Intégration routeur `crates/bridget-daemon/src/daemon/native_delegation.rs`
- Lors du classement des candidats dans `observe_routing_candidates_for_project` (autour de la ligne 2922) :
  - Si plusieurs connexions actives coexistent pour un même `engine`, consulter `account_yield::connection_priority_map(...)` (alimenté par `usage-quotas.json` + `account-arbitrage.json`).
  - Appliquer le mode configuré (`Manual` = compte épinglé en tête / excluant les autres si disponible ; `Relay` = ordre déclaré ; `Auto` = tri par score « Zéro gâchis » en priorité pour les comptes d'un même `(machine_id, engine, model)` et entre comptes distincts d'un même `engine` à score machine comparable).
  - Conserver strictement `terms.quota_remaining` in `0..=5`, `terms.quota_reset` in `0..=3`, et `plan.scores[i] == i32::from(terms.total)`.
  - Mémoriser `last_chosen` après choix effectif pour stabiliser l'hystérésis.

### 4. Exposition `usage_quotas.rs` + `console_ui.rs` + Console Web (`accounts.js`, `usage.js`, `app.js`, `style.css`)
- `usage_quotas.rs` :
  - Enrichit `UsageReport` avec `arbitrage: Vec<EngineArbitrageRecommendation>` (skip_serializing_if empty) calculé à 0 jeton par `account_yield`.
  - Affiche une synthèse compacte dans `render_terminal` quand >= 2 comptes ou un `banked_reset_ready` existe.
- `console_ui.rs` :
  - `GET /api/accounts/arbitrage`
  - `POST /api/accounts/switch` (switch instantané 1-clic ou changement de mode `auto` / `relay` / `manual` sur 1..N serveurs)
  - `POST /api/accounts/prepare-fleet` (préparation d'un nouveau slot isolé sur 1..N serveurs + retour des connexions prêtes pour `handleBatchLogin`)
- Frontend console (sobre, sans effets néon, dans le style existant) :
  - `accounts.js` : panneau « Pilotage multi-comptes & Switch rapide » par fournisseur (segments `Auto · Zéro gâchis | Relais | Manuel`, sélection des comptes avec quotas/resets/banked resets, checkboxes de portée serveurs, bouton `Basculer`, bouton `+ Ajouter un compte`, ligne de décision en direct).
  - `usage.js` : ligne de recommandation de l'arbitre par fournisseur, badge `Prêt pour banked reset` si applicable, bouton raccourci `Basculer` vers le compte en réserve.

## Plan de vérification
1. Tests unitaires dédiés `spec321_*` dans `account_yield.rs`, `provider_accounts_tests.rs`, `usage_quotas.rs` et `native_delegation_tests.rs`.
2. Non-régression ciblée : `provider_accounts`, `usage_quotas`, `console_ui`, `spec221_` routing & lineage.
3. Build incrémental release macOS arm64 + Linux Debian 12 (`glibc 2.36`), déploiement 4/4 via `deploy-fleet.py --post-delivery`.
4. Vérification réelle en prod : `bridget_status`, `bridget_usage` (champ `arbitrage` réel sur tes comptes), `GET /api/accounts/arbitrage` sur la console locale `:4747`.
