# Modèle de données : Lot 2 (BR-347-TOKENS-CYCLE-VIE)

## 1. Démon Rust (`bridget-transport` et `bridget-daemon`)

### 1.1 Outil MCP local `bridget_tool_schema`
- **Entrée JSON** :
  - `query` (`Option<String>`, max 128 octets UTF-8) : filtre insensible à la casse sur `name` et `description`.
  - `names` (`Option<Vec<String>>`, 1..=8 éléments) : sélection exacte d'outils canoniques.
  - `include_schema` (`Option<bool>`) : `true` par défaut si `names` est fourni ou si `<= 5` outils correspondent à `query` ; `false` pour un annuaire léger.
- **Sortie JSON** :
  - `version` vaut 1. `include_schema` indique si le détail est joint.
  - `total_tools`: entier
  - `matches`: tableau de `{ name, summary, description?, required, inputSchema? }`

### 1.2 Politique de pools de concurrence et mémoire (`RoutingPolicy`)
- Dans `MachineRoutingPolicy` :
  - `max_concurrent_missions: Option<u16>` (`1..=64`, optionnel, rétrocompatible `#[serde(default)]`).
- Nouveau type `ConcurrencyPoolPolicy` dans `RoutingPolicy.concurrency_pools: BTreeMap<String, ConcurrencyPoolPolicy>` :
  - `max_concurrent: u16` (`1..=128`)
  - `min_available_memory_percent: Option<u8>` (`1..=95`)
  - `machines: Vec<String>` (identifiants machines couverts par ce pool ; vide = toutes les machines)
  - `workloads: Vec<AutoDelegateWorkload>` (charges couvertes ; vide = toutes les charges)

### 1.3 État de compaction au repos Claude (`ClaudeStreamJsonTransport`)
- Structure interne en mémoire `QueueState` :
  - `last_turn_completed_at: Option<Instant>`
  - `last_turn_total_input_tokens: u64`
  - `compacted_since_last_user_turn: bool`
  - `compaction_waiter: Option<mpsc::Sender<bool>>`

## 2. Bridget Desktop (`desktop.db`, SQLite)

### 2.1 Table `threads` (migration idempotente sans incrément cassant)
- Ajout colonne : `snoozed_until INTEGER NOT NULL DEFAULT 0` (horodatage Unix en millisecondes ; `0` = non mis en veille).
- Index léger : `CREATE INDEX IF NOT EXISTS by_snoozed ON threads(archived, snoozed_until);`
- Compatibilité `parcel.mjs` : colonne absente du flux v1 de transfert inter-postes (`DEFAULT 0` appliqué automatiquement à l'insertion).

### 2.2 Automate d'états d'un fil dans Bridget Desktop
1. **Actif** (`archived = 0`, `snoozed_until <= now`) :
   - Affiché dans ses dossiers / projets.
   - Notifications « À traiter » et lecture vocale `voiceFollow` actives.
2. **En veille (`Snooze`)** (`archived = 0`, `snoozed_until > now`) :
   - Regroupé dans la section repliable `En veille (N)` de la colonne de gauche.
   - Silencieux dans `voiceFollow` et pour les fins de tour intermédiaires.
   - **Levée automatique immédiate (`snoozed_until = 0`)** : dès qu'un job du fil passe à `phase IN ('decision', 'failed', 'refused')` ou dès l'échéance `Date.now() >= snoozed_until`, ou sur clic humain `Sortir de veille`.
3. **Archivé et gelé** (`archived = 1`, `snoozed_until = 0`) :
   - Masqué de la colonne active (consultable dans `Archives`), bandeau `Annuler` pendant 5 s.
   - Gel serveur synchronisé via `bridget agents sleep <UUID> --local-only --json` (`dormant = 1`, 0 jeton).
   - Réactivation exclusivement humaine (`Archivé -> Actif`) via `bridget agents wake <UUID> --local-only --json`.
