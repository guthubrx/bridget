# Recherche et Décisions d'Architecture : Spec 326

- **Spec** : `326-orchestration-classes-console-introspection`
- **Date** : 2026-12-07
- **Statut** : Toutes les inconnues techniques tranchées par inspection du code source

---

## R1. Stockage hors Git, rechargement à chaud et compatibilité avec `automanaged.json`, `account-arbitrage.json` et `kairn-bridge.json`

- **Decision** : Introduire un module unifié `crates/bridget-daemon/src/instance_settings.rs` qui gère `~/.config/bridget/settings.json` (surchargeable par `BRIDGET_SETTINGS_PATH` en tests unitaires isolés), écrit de manière atomique (`temp + fsync + permissions 0600 + rename`) et mis en cache en mémoire avec vérification non bloquante de `(mtime, len)` au plus une fois par seconde.
- **Rationale** :
  - `bridget-daemon` et `bridget-console` tournent sur le même hôte maître (`cartae` en production, `127.0.0.1` en test local). Une lecture cachée sur `mtime` permet un rechargement à chaud immédiat (< 1 s) sans redémarrer `bridget-daemon` et sans ajouter de rupture de protocole IPC entre versions lors d'un déploiement progressif.
  - Les fichiers existants (`~/.cache/bridget-core/automanaged.json`, `account-arbitrage.json`, `kairn-bridge.json`, `ui-prefs.json`) restent intacts pour garantir un rollback immédiat vers le build `455` sans aucune migration destructive.
  - En absence de `~/.config/bridget/settings.json`, `InstanceSettings::factory_defaults()` fournit des valeurs strictement neutres (ordre alphabétique ou score de forfait pur, `resume_on_limit = false`, zéro règle personnelle de ponctuation). Sur l'instance de l'utilisateur, son fichier `~/.config/bridget/settings.json` est initialisé hors Git avec ses classes `S/A/B/C`, ses gardes personnelles (excluant `*test*`) et ses politiques quotas/cache.
- **Alternatives considered** :
  - *Nouvelle table SQLite dans `bridget.db`* : rejeté car moins lisible/éditable par un administrateur humain en SSH et plus délicat en cas de rollback binaire immédiat.
  - *Tout fusionner dans `agents.json`* : rejeté car `agents.json` porte un hash d'attestation strict sur Mac (`2b4f409e...`, reçus 256-257 de `AGENTS.md`) qu'il est interdit d'altérer à la légère.
- **Future-maintainer impact** : Réduit fortement la charge cognitive : un seul fichier JSON lisible (`~/.config/bridget/settings.json`), typé avec `#[serde(default)]`, inspectable avec `cat` et testable par simple fichier temporaire.

---

## R2. Unification des classes `S / A / B / C` avec `GraphModelTier`, `account_yield::ModelTier` et `provider_catalogue`

- **Decision** :
  1. Créer l'énumération canonique `CapabilityClass` (`S`, `A`, `B`, `C`) dans `crates/bridget-transport/src/protocol.rs`, acceptant en désérialisation aussi bien `"S" | "A" | "B" | "C"` (insensible à la casse) que les anciens alias `"frontier" -> S`, `"standard" -> A`, `"light" -> B`.
  2. Étendre `GraphModelTier` ou fournir la conversion bijective vers `CapabilityClass` pour préserver à 100 % la désérialisation des lignes `native_delegation_graphs` déjà stockées dans `bridget.db`.
  3. Ajouter `tier: Option<CapabilityClass>` et `pin: Option<DelegationPin>` (`{ model, machine_id, reason, strict }`) sur `AutoDelegateV2` et `DelegateGraphStep` (en gardant `model_tier` et `engine`/`model`/`machine_id` existants rétrocompatibles).
  4. Alimenter le catalogue vivant depuis les modèles découverts (`st.registry` + `remote_workers[*].catalogues` + `routing_candidates`) : tout modèle absent des listes `S/A/B/C` de `settings.json` reçoit automatiquement `(CapabilityClass::A, unclassified = true)` afin d'être routable dès sa sortie tout en apparaissant avec le badge `Nouveau · À classer` dans la console.
  5. Remplacer `family_preference_rank` codé en dur (`native_delegation.rs:20737`) et `is_frontier_model_name` / `is_light_model_name` (`native_delegation.rs:21035-21062`) par la résolution issue de `InstanceSettings` (avec repli neutre basé uniquement sur la marge de forfait réelle quand `settings.json` est absent).
- **Rationale** : L'inspection du code a révélé deux systèmes partiels coexistants (`GraphModelTier` dans `protocol.rs:2349` et `account_yield::ModelTier` `Tier1/2/3` dans `account_yield.rs:95`). Les unifier sur `S/A/B/C` supprime une divergence conceptuelle au lieu d'ajouter une troisième couche.
- **Alternatives considered** : Supprimer `GraphModelTier` sans alias serde : rejeté car cela casserait la lecture des graphes historiques dans SQLite et le rollback binaire.
- **Future-maintainer impact** : Un seul concept (`CapabilityClass` `S/A/B/C`) du protocole MCP jusqu'à l'écran `Paramètres`.

---

## R3. Fin de `resume_on_limit` implicite, 4 politiques Quotas par classe et Affinité de cache chaud (5 min)

- **Decision** :
  1. Remplacer `request.resume_on_limit.unwrap_or(true)` (`native_delegation.rs:3786`) par `request.resume_on_limit.unwrap_or(resolved_settings.default_resume_on_limit)` où le défaut d'usine et d'instance est **`false`**.
  2. Implémenter `QuotaExhaustionPolicy` (`Forbid`, `Propose`, `SwitchAndReport`, `SwitchSilent`), configurable séparément pour les tâches directes/producteurs (`producer_quota_policy`, défaut instance : `Propose` ou `SwitchAndReport` selon réglage utilisateur) et pour les vérificateurs de graphes (`verifier_quota_policy`, défaut : `SwitchAndReport`).
  3. **Garde de classe et garde Pré-vol vs Plein-vol** :
     - Les candidats alternatifs (en `Propose`, `SwitchAndReport` ou `SwitchSilent`) sont filtrés strictement dans la **même `CapabilityClass`** (`S -> S`, `A -> A`, `B -> B`, `C -> C`), sur toutes les machines autorisées par la stratégie `workspace`.
     - En `Propose`, le refus pré-vol retourne immédiatement une structure lisible contenant `exhausted_model`, `reset_at` (si connu) et la liste `same_class_alternatives` (`[{ engine, model, machine_id, remaining_percent }]`) pour que l'agent appelant décide.
     - En plein vol (tâche ayant déjà démarré un tour producteur avec modifications ou `keep_alive` actif), Bridget n'effectue jamais de changement sauvage vers un autre fournisseur au milieu d'un tour sale.
  4. **Affinité de cache chaud (`ProjectCacheAffinity`)** : table mémoire `Mutex<HashMap<(String, CapabilityClass), CacheAffinityEntry>>` dans `DaemonState` mémorisant `(connection_id, engine, model, machine_id, last_used_at)` à chaque admission réussie. Lors d'un nouvel appel pour le même `(project_id, class)` dans la fenêtre `cache_affinity_ttl_secs` (défaut `300` s) : si le candidat mémorisé est sain et dispose d'au moins `cache_affinity_min_quota_pct` (défaut `10` %) de forfait restant, il reçoit un bonus prioritaire décisif dans le tri de routage afin de préserver les > 90 % de réduction du cache KV fournisseur. Au-delà de 300 s, l'entrée expire et l'arbitre Zéro gâchis reprend la main.
- **Rationale** : Aligne l'économie de jetons (cache KV chaud de 5 min chez Anthropic/OpenAI/Google) avec la transparence envers l'agent appelant.
- **Alternatives considered** : Persister `ProjectCacheAffinity` dans SQLite : inutile car un cache KV fournisseur ne dure que 5 minutes ; une structure mémoire bornée (max 256 entrées LRU/TTL) est O(1) et sans écriture disque.
- **Future-maintainer impact** : Logique pure et isolée en ~120 lignes testables unitairement avec horloge injectée (`now: i64`).

---

## R4. Gardes pré-revue à 0 jeton (< 50 ms) sans dépendance externe `regex` ni `glob`

- **Decision** :
  1. Créer `crates/bridget-daemon/src/pre_verify_guards.rs` sans ajouter aucune crate externe dans `Cargo.toml` : implémenter un évaluateur de motifs glob (`*`, `**`, `?`, `[abc]`) et un automate fini non-déterministe de Thompson borné (max 256 états, exécution linéaire `O(états * octets)`, zéro risque de ReDoS) supportant `^`, `$`, `.`, `*`, `+`, `?`, `|`, `(...)`, `[...]`, `\s`, `\d`, `\w` et `(?i)`.
  2. Réutiliser le constat existant `gate_worktree_dirty` (`native_graphs.rs:6859`) et exécuter les 6 gardes **dès la remise du producteur**, avant même de lancer un vérificateur LLM (et même lorsqu'une étape `convergence` n'a pas de `gate.argv` shell lourde !) :
     - Garde 1 (`require_clean_worktree`) : `git status --porcelain` vide (`dirty == 0`), sinon retour immédiat au producteur encore chaud avec la liste des fichiers oubliés ;
     - Garde 2 (`commit_message_regex`) : validation du message de `HEAD` ;
     - Garde 3 (`forbidden_added_line_regex`) : inspecte uniquement les lignes ajoutées (`+` hors `+++`) de `git show --pretty=format: --unified=0 HEAD` sur les fichiers non couverts par `exclude_paths` (ex. `["*test*", "*tests*"]`) ;
     - Garde 4 (`forbidden_paths_glob` + `max_file_bytes`) : bloque l'ajout de binaires/archives hors budget ou de chemins interdits (`node_modules/**`, `.env*`, `target/**`) ;
     - Garde 5 (`no_external_symlinks`) : vérifie qu'aucun fichier modifié de mode `120000` ne pointe hors de la racine du worktree ;
     - Garde 6 (`owned_paths` d'étape parallèle + `gate` existante) : si l'étape déclare `owned_paths`, vérifie que 100 % des fichiers touchés entre `base_commit..head_commit` matchent `owned_paths`.
- **Rationale** : `Cargo.toml` de Bridget exclut volontairement la lourde crate `regex`. Un NFA de Thompson borné de ~110 lignes offre des expressions régulières sûres en temps linéaire garanti (< 2 ms sur un diff) sans alourdir le binaire ni introduire de vulnérabilité ReDoS.
- **Alternatives considered** : Ajouter la crate `regex` : rejeté (politique de dépendances minimale de Bridget, Article XIX/XX).
- **Future-maintainer impact** : Aucun couplage Cargo supplémentaire ; module autonome testable en moins de 50 ms.

---

## R5. Parallélisme Git (`git_join`, pré-vérificateur Classe `B`, train d'intégration hors checkout sale)

- **Decision** :
  1. **`git_join` (`merge_from_steps: Vec<String>`)** sur `DelegateGraphStep` : lorsqu'une étape déclare `merge_from_steps` (sous-ensemble de `depends_on`, y compris une étape `map` ayant produit N commits de tranches), Bridget prépare avant l'exécution de l'étape (ou exécute l'étape en mode purement déterministe à 0 jeton si `git_join_only: true` / `delegation.task` d'assemblage) un worktree propre basé sur l'ancêtre commun / base, fusionne séquentiellement les commits des étapes/tranches amont (`git merge --no-edit <sha>`), vérifie l'absence de conflit (en remontant la liste exacte des fichiers en conflit si échec), puis expose le `head_commit` unifié à la `gate` déterministe et au vérificateur `commit_view` ou aux étapes aval (`base_from_step`).
  2. **Pré-vérificateur rapide optionnel (`convergence.pre_verify: Option<GraphPreVerifySpec>`)** : permet d'exécuter un premier regard économique (par défaut Classe `B`, timeout court <= 180 s pour garder le cache producteur chaud) avant d'invoquer le vérificateur principal `convergence.verify` (Classe `A` ou `S`). Si `pre_verify` rend `revise`, le producteur corrige immédiatement sans dépenser un tour Classe `S` ; s'il rend `approve` (ou échoue techniquement, fail-open vers le vrai vérificateur !), `convergence.verify` prend le relais normalement.
  3. **Atterrissage sécurisé (`on_approve_land: Option<GraphLandPolicy>`)** : sous verrou fichier par dépôt (`<repo_git_dir>/bridget-land.lock`), opère uniquement dans un worktree d'intégration détaché (`git worktree add --detach`), rejoue/rebase les commits approuvés sur `refs/heads/<target_branch>`, relance `gate` si `target_branch` avait avancé, puis met à jour la référence locale :
     - si le checkout principal est sur `target_branch` et est **100 % propre** (`git status --porcelain` vide), avance proprement via `git merge --ff-only` ;
     - si le checkout principal contient des modifications locales non committées (`dirty`), **ne touche jamais** aux fichiers de travail de l'utilisateur : dépose le commit validé et rebasé sur `refs/bridget-landed/<graph_id>` (ou avance la branche uniquement si elle n'est pas extraite dans un arbre sale) et rapporte l'état exact `landed_ref_dirty_checkout_preserved`, puis nettoie le worktree temporaire.
- **Rationale** : Respecte la règle absolue de sécurité Git : ne jamais corrompre ni réinitialiser le checkout principal actif où l'utilisateur ou un autre agent travaille.
- **Alternatives considered** : `git reset --hard` ou `git checkout -f` dans le dossier principal : strictement interdit (perte de travail local).
- **Future-maintainer impact** : Sépare nettement la production parallèle, la fusion `git_join` et l'atterrissage optionnel sous verrou.

---

## R6. Console Web modulaire (budget lignes, zéro style inline, 18 couleurs + icônes) et Observateur 24 h

- **Decision** :
  1. Créer `crates/bridget-daemon/assets/console/views/project_identity.js` (catalogue des 18 teintes CSS, 12 icônes SVG vectorielles propres et helper `renderEntityBadge`) enregistré dans `console_ui.rs` via `include_str!` et servi sur `/assets/views/project_identity.js`.
  2. Refondre `crates/bridget-daemon/assets/console/views/settings.js` autour d'un rail latéral à 6 rubriques (`Apparence & Projets`, `Classes & Modèles`, `Quotas & Cache`, `Gardes & Git`, `Flotte & Kairn`, `Introspection 24 h`) et d'une barre de portée `Global (Instance) / Projet` :
     - Conserver 100 % des IDs DOM existants (`#saveDiskMaintBtn`, `#runDiskMaintBtn`, `#kairnLinkCard`, `#kairnSaveBtn`, `#kairnTestBtn`, `#kairnUnlinkBtn`, `#saveAutoBtn`, `#syncFleetBtn`, `#optFleetAutoDefault`, etc.) lorsqu'on affiche `Flotte & Kairn` (et dans le code source de `VIEW_SETTINGS_JS` vérifié par `console_ui_tests.rs`), tout en supprimant les attributs `style="..."` de `settings.js` et en n'affichant **qu'un seul bouton primaire / `Enregistrer` à la fois** par sous-panneau actif !
     - Masquer les pastilles `.nav-count` de la barre latérale (`index.html` / `app.js`) lorsque leur compteur vaut `0` ou `-` au repos afin de respecter la règle « zéro compteur `0` au repos ».
  3. Créer `crates/bridget-daemon/src/daily_introspector.rs` :
     - **Passe 1 (100 % Rust déterministe, 0 jeton)** sur `bridget.db` (dernières 24 h, hors erreurs réseau/infra `worker_unavailable`, `ssh`, `timeout` de transport) avec seuil dur `occurrences >= 3` :
       1. `cache_cooling_verify` : délais `producer_done -> next_producer_start` > 300 s sur un même projet (>= 3 fois) -> suggère d'activer `pre_verify` Classe `B` ou d'ajuster `cache_affinity_ttl_secs` ;
       2. `redundant_hard_pin` : appels épinglant `engine + model + machine_id` sans `pin.reason` (>= 3 fois sur un projet) -> suggère de configurer la classe par défaut du projet ;
       3. `recurring_guard_or_revise_cluster` : regroupement lexical (racines normalisées / Jaccard >= 0.45 sur `blocking_points` et rejets de portes >= 3 occurrences) -> suggère d'activer la garde pré-revue correspondante ;
       4. `underused_quota_pool` : compte connecté resté > 75 % libre à moins de 2 h de sa remise à zéro alors qu'un autre fournisseur a subi >= 3 refus de quota -> suggère d'ajouter ses modèles dans la classe correspondante ou de passer en `switch_and_report`.
     - **Passe 2 (optionnelle)** : désactivée par défaut (`observer_llm_mode = "disabled"`) ou routée vers le petit modèle choisi par l'utilisateur (`glm-5.4`, `cursor/auto`, etc.) uniquement quand la Passe 1 a trouvé au moins un cluster >= 3 occurrences, pour reformuler le résumé sans jamais modifier les chiffres ni le diff JSON.
     - Persistance des états (`applied` avec snapshot `before_metrics` et valeur précédente pour mesure J+7 et annulation en 1 clic, `ignored`, `banned_categories`) dans `~/.config/bridget/introspection-state.json` (`0600`).
- **Rationale** : Respecte le budget de lignes UI (`console_ui_tests.rs:762`, mis à jour proprement pour inclure Spec 326 tout en gardant chaque fichier concis), passe `audit_ecran.py` avec `0 FAIL`, et garantit 0 bruit quand l'activité de 24 h n'a aucun problème récurrent.
- **Alternatives considered** : Lancer l'observateur via un cron LLM permanent : rejeté (gaspillage de jetons et risque d'hallucination quand `occurrences < 3`).
- **Future-maintainer impact** : Toute proposition de l'observateur est un objet JSON déterministe contenant sa preuve SQL et son patch exact sur `InstanceSettings`.
