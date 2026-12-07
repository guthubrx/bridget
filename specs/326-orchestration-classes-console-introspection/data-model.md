# Modèle de Données : Spec 326

- **Spec** : `326-orchestration-classes-console-introspection`
- **Date** : 2026-12-07

---

## 1. Configuration en cascade hors Git (`~/.config/bridget/settings.json`, mode `0600`)

### 1.1 `CapabilityClass` (Protocole & Configuration)
- Valeurs canoniques : `"S"`, `"A"`, `"B"`, `"C"`
- Alias rétrocompatibles en lecture :
  - `"frontier"` | `"tier1"` -> `"S"`
  - `"standard"` | `"tier2"` -> `"A"`
  - `"light"` | `"tier3"` -> `"B"`
  - `"micro"` | `"tier4"` -> `"C"`

### 1.2 `EntityVisualIdentity`
| Champ | Type | Validation | Description |
|---|---|---|---|
| `label` | `Option<String>` | `<= 64` car. | Libellé humain affiché dans la console (ex. `"Parix 3D"`, `"Revue"`) |
| `color` | `String` | 1 des 18 teintes autorisées | `gray`, `red`, `orange`, `amber`, `yellow`, `lime`, `green`, `emerald`, `teal`, `cyan`, `sky`, `blue`, `indigo`, `violet`, `purple`, `fuchsia`, `pink`, `rose` |
| `icon` | `String` | 1 des 12 icônes SVG fermées | `cube`, `book`, `bridge`, `compass`, `terminal`, `cpu`, `laptop`, `shield`, `layers`, `globe`, `sparkles`, `folder` |

### 1.3 `QuotaExhaustionPolicy`
- `"forbid"` : interdit tout changement de modèle (autorise uniquement un autre compte connecté du même modèle exact ; sinon échoue immédiatement avec `reset_at`).
- `"propose"` : ne bascule pas et ne met pas en pause ; renvoie immédiatement `reset_at` + la liste des alternatives saines de **même `CapabilityClass`** pour laisser l'agent appelant décider.
- `"switch_and_report"` : bascule avant départ vers le meilleur candidat sain de **même `CapabilityClass`** et inscrit explicitement `requested_model` et `executed_model` dans le reçu/résultat.
- `"switch_silent"` : bascule avant départ dans la même classe sans bandeau d'avertissement.

### 1.4 `PreVerifyGuardsConfig`
| Champ | Type | Défaut usine neutre | Description |
|---|---|---|---|
| `enabled` | `bool` | `true` | Active l'exécution < 50 ms à 0 jeton après chaque tour producteur |
| `require_clean_worktree` | `bool` | `true` | Refuse tout fichier modifié ou non suivi oublié hors commit (`dirty == 0`) |
| `commit_message_regex` | `Option<String>` | `None` | Expression régulière bornée sur le sujet de `HEAD` |
| `forbidden_added_line_regex` | `Option<String>` | `None` | Expression régulière bornée testée uniquement sur les lignes `+` ajoutées |
| `exclude_paths` | `Vec<String>` | `["*test*", "*tests*"]` | Motifs glob exclus de `forbidden_added_line_regex` |
| `forbidden_paths_glob` | `Vec<String>` | `[".env", ".env.*", "node_modules/**"]` | Chemins interdits dans les commits produits |
| `max_file_bytes` | `Option<u64>` | `Some(10_485_760)` | Taille maximale par fichier ajouté/modifié (10 Mio par défaut) |
| `no_external_symlinks` | `bool` | `true` | Bloque tout lien symbolique Git (`120000`) sortant du worktree |

### 1.5 `ScopedOrchestrationSettings` (champs héritables `Usine -> Instance -> Projet`)
Tous les champs dans `ProjectSettingsOverride` sont `Option<T>` (`None` = hérité de l'instance globale ; `Some(v)` = personnalisé sur ce projet, réinitialisable individuellement via `↺`) :
- `default_producer_class: CapabilityClass` (usine : `A`)
- `default_verifier_class: CapabilityClass` (usine : `A`)
- `default_pre_verify_class: Option<CapabilityClass>` (usine : `None`, ex. `Some(B)`)
- `default_resume_on_limit: bool` (usine : `false`)
- `producer_quota_policy: QuotaExhaustionPolicy` (usine : `Propose`)
- `verifier_quota_policy: QuotaExhaustionPolicy` (usine : `SwitchAndReport`)
- `cache_affinity_ttl_secs: u64` (usine : `300`, borné `0..=3600`)
- `cache_affinity_min_quota_pct: u8` (usine : `10`, borné `0..=95`)
- `guards: PreVerifyGuardsConfig`
- `auto_land_approved_commits: bool` (usine : `false`)

### 1.6 `InstanceSettings` (racine de `~/.config/bridget/settings.json`)
- `version: u16` (`1`)
- `console_accent_color: String` (défaut `"indigo"`, parmi les 18 teintes)
- `classes: BTreeMap<CapabilityClass, Vec<String>>` : liste ordonnée des identifiants de modèles par classe (`S`, `A`, `B`, `C`). Tout modèle découvert absent de `classes` est résolu dynamiquement en `(A, unclassified = true)`.
- `family_order: Vec<String>` : ordre de départage optionnel à score égal (vide par défaut usine = tri neutre par marge de quota puis alphabétique).
- `global: ScopedOrchestrationSettings`
- `project_identities: BTreeMap<String, EntityVisualIdentity>`
- `machine_identities: BTreeMap<String, EntityVisualIdentity>`
- `projects: BTreeMap<String, ProjectSettingsOverride>`
- `introspection: IntrospectionConfig` (`enabled: bool`, `min_occurrences: u32` défaut `3`, `llm_summarizer_model: Option<String>` défaut `None` = 0 jeton)

---

## 2. Extensions du Protocole MCP & Transport (`crates/bridget-transport/src/protocol.rs`)

### 2.1 `DelegationPin`
```rust
pub struct DelegationPin {
    pub model: Option<String>,
    pub engine: Option<String>,
    pub machine_id: Option<String>,
    pub reason: String,
    #[serde(default = "default_true")]
    pub strict: bool,
}
```
- Validation : `reason.trim()` non vide (`1..=240` car.) afin que l'épinglage explicite soit conscient et traçable par l'Observateur 24 h.

### 2.2 Nouveaux champs optionnels rétrocompatibles (`#[serde(default, skip_serializing_if = ...)]`)
- Sur `AutoDelegateV2` :
  - `tier: Option<CapabilityClass>`
  - `pin: Option<DelegationPin>`
- Sur `DelegateGraphStep` :
  - `tier: Option<CapabilityClass>` (prioritaire sur l'ancien `model_tier`, qui reste accepté)
  - `owned_paths: Vec<String>` (motifs glob restreignant les fichiers modifiables par cette étape parallèle)
  - `merge_from_steps: Vec<String>` (`git_join` déterministe à 0 jeton fusionnant les commits des étapes/map amont listées)
  - `git_join_only: bool` (si `true`, l'étape réalise uniquement la fusion `git_join` + `gate` éventuelle à 0 jeton LLM sans lancer d'agent producteur !)
- Sur `GraphConvergenceLoop` :
  - `pre_verify: Option<GraphPreVerifySpec>` (`{ tier: CapabilityClass, reply_timeout_secs: u64, different_provider: bool }`)
- Sur `DelegateGraphRequest` :
  - `on_approve_land: Option<GraphLandPolicy>` (`{ enabled: bool, target_branch: String, run_gate_on_batch: bool }`)

---

## 3. Mémoire d'Affinité de Cache Chaud (`ProjectCacheAffinity`, en RAM dans `DaemonState`)

- Clé : `(project_key: String, class: CapabilityClass)` (`project_key` = `project_id` canonique ou racine Git normalisée de `cwd`).
- Valeur : `CacheAffinityEntry { connection_id: String, engine: String, model: String, machine_id: String, last_used_at: i64 }`.
- Cycle de vie :
  - Mise à jour à chaque démarrage/fin de tour réussi.
  - Consultée lors du scoring de `AutoDelegateV2` : si `now - last_used_at <= cache_affinity_ttl_secs` et `remaining_quota_pct >= cache_affinity_min_quota_pct` et candidat non bloqué, le couple exact `(connection_id, model)` est classé premier de sa classe.
  - Éviction automatique des entrées expirées (`> 3600 s`), plafond `256` entrées.

---

## 4. État de l'Observateur Quotidien 24 h (`~/.config/bridget/introspection-state.json`, `0600`)

- `last_run_at: Option<i64>`
- `banned_categories: BTreeSet<String>` (alimenté par le bouton `Ne plus proposer`)
- `ignored_suggestion_ids: BTreeSet<String>` (empreintes SHA-256 `(catégorie, cible, jour)`)
- `applied_history: Vec<AppliedSuggestionRecord>` :
  - `suggestion_id: String`
  - `category: String`
  - `scope: String` (`"global"` ou `"project:<id>"`)
  - `applied_at: i64`
  - `patch_applied: serde_json::Value`
  - `previous_value: serde_json::Value` (permet le rollback exact en 1 clic)
  - `baseline_24h: SuggestionMetricsSnapshot` (`revise_rate_pct`, `guard_bounces`, `cache_hit_ratio_pct`, `quota_refusals`)
  - `reverted_at: Option<i64>`
