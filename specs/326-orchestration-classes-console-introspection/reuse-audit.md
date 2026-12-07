# Audit de reutilisation de l'existant - 326-orchestration-classes-console-introspection

## Decision

Statut: PASS
Date: 2026-12-07
Feature dir: /Users/moi/Nextcloud/10.Scripts/64.bridget/specs/326-orchestration-classes-console-introspection

Conclusion courte: L'audit ligne par ligne des 14 elements du plan contre les crates Rust et les modules de la console Web confirme 0 duplication evidente non arbitree et 0 nouvelle dependance Cargo. Les deux systemes partiels de paliers deja presents (`GraphModelTier` de la Spec 316 et `account_yield::ModelTier` de la Spec 321) sont unifies sur `CapabilityClass` (`S / A / B / C`) avec compatibilite ascendante, tandis que la detection `gate_worktree_dirty`, l'arbitre `account_yield` et la garde `check_private_auth` sont directement reutilises.

## Synthese

| Metrique | Valeur |
|---|---:|
| Items extraits du plan | 14 |
| Items audites | 14 |
| Reutilisations deja prevues | 8 |
| Existants potentiellement pertinents | 6 |
| Duplications evidentes | 0 |
| Regles/memoires applicables | 8 |
| Specs existantes applicables | 8 |

## Reutilisations correctement identifiees

| Item du plan | Existant reutilise | Preuve | Commentaire |
|---|---|---|---|
| `CapabilityClass` (`S/A/B/C`) | `GraphModelTier` + `account_yield::ModelTier` | `crates/bridget-transport/src/protocol.rs:2349`, `crates/bridget-daemon/src/account_yield.rs:95` | Unifie les deux paliers historiques avec alias serde `frontier/standard/light` et pont `Tier1/2/3` |
| `DelegationPin` et `tier` MCP | `AutoDelegateV2`, `DelegateGraphStep`, `delegation_mcp` | `crates/bridget-transport/src/protocol.rs:2434,2576`, `crates/bridget-daemon/src/delegation_mcp.rs:231` | Extension additive `#[serde(default)]` sans casser les appels existants |
| Politique quota 4 niveaux et `resume_on_limit=false` | `quota_enabled`, `qualify_quota`, `healthy_family_picks_for_routing` | `crates/bridget-daemon/src/daemon/native_delegation.rs:3786,16049,20771` | Remplace le `unwrap_or(true)` et `family_preference_rank` en dur au point exact d'admission |
| `git_join` (`merge_from_steps`) et `owned_paths` | Chainage `base_from_step` et preparation worktree de graphe | `crates/bridget-daemon/src/daemon/native_graphs.rs:1040,1282,8036` | Etend la preparation worktree existante des DAG et `map` |
| `GraphPreVerifySpec` (`convergence.pre_verify`) | `GraphConvergenceLoop` | `crates/bridget-transport/src/protocol.rs:2293` | S'insere comme passe optionnelle avant `convergence.verify` dans la boucle existante |
| Routes HTTP `/api/settings/instance` et `/api/introspection/*` | `check_private_auth`, `route_api_settings_get`, routeur Axum | `crates/bridget-daemon/src/console_ui.rs:1508`, `crates/bridget-daemon/src/console_admin.rs:562` | Meme garde Host/Origin/Cookie/Token et meme serveur Axum |
| Refonte `views/settings.js` et badges dans `activity.js`, `usage.js`, `machines.js` | `VIEW_SETTINGS_JS` et contrat de tests UI | `crates/bridget-daemon/src/console_ui.rs:39-44`, `crates/bridget-daemon/src/console_ui_tests.rs:762,1336,1659` | Conserve tous les selecteurs testes (`saveDiskMaintBtn`, `kairnLinkCard`, etc.) |
| Catalogue vivant des modeles decouverts | `provider_catalogue` + `routing_candidates` + `remote_workers` | `crates/bridget-daemon/src/provider_catalogue.rs:8`, `crates/bridget-daemon/src/daemon/native_delegation.rs:20785,20922` | Branche directement la classification `A + unclassified` sur les modeles annonces |

## Existant potentiellement pertinent non mentionne

| Item du plan | Existant proche | Preuve | Decision attendue |
|---|---|---|---|
| `docs/grammaire-ui.md` et `docs/grammaire-ui.json` | Aucun fichier existant dans `docs/` | `docs/` (verifie par `ls docs/`) | Creer la declinaison projet Bridget Console |
| `instance_settings.rs` (`~/.config/bridget/settings.json`) | `automanaged.json`, `kairn-bridge.json`, `account-arbitrage.json`, `ui-prefs.json` | `crates/bridget-daemon/src/automanaged.rs:111`, `crates/bridget-daemon/src/kairn_bridge.rs:48`, `crates/bridget-daemon/src/console_ui.rs:1464` | Creer `~/.config/bridget/settings.json` hors cache volatile tout en laissant les fichiers `.cache/bridget-core/*` intacts pour le rollback |
| `ProjectCacheAffinity` (5 min) | `LastAccountChoice` (hysteresis pool dans `account_yield.rs`) | `crates/bridget-daemon/src/account_yield.rs:85` | Creer une table RAM dediee par `(project_id, CapabilityClass)` de TTL 300 s, orthogonale a l'hysteresis globale de pool |
| `pre_verify_guards.rs` (6 gardes < 50 ms) | `deterministic_gate.rs` + `gate_worktree_dirty` | `crates/bridget-daemon/src/deterministic_gate.rs:27`, `crates/bridget-daemon/src/daemon/native_graphs.rs:6859` | Creer le module de gardes Git/diff en memoire sans crate `regex`, et le brancher sur le retour producteur existant |
| `GraphLandPolicy` (`on_approve_land`) | Aucun train d'atterrissage sur branche cible | `crates/bridget-daemon/src/daemon/native_graphs.rs` | Creer l'atterrissage opt-in en worktree detache sous verrou fichier |
| `daily_introspector.rs` et `views/project_identity.js` | `collect_model_empirical_stats_cached` (`account_yield.rs:158`) et `logos.js` (`console_ui.rs:37`) | `crates/bridget-daemon/src/account_yield.rs:158,234`, `crates/bridget-daemon/src/console_ui.rs:37` | Creer `daily_introspector.rs` (clusters 24 h + J+7) et `views/project_identity.js` (18 couleurs projets/machines, distinct des logos fournisseurs `logos.js`) |

## Duplications evidentes

| Item propose | Doublon existant | Preuve | Action requise |
|---|---|---|---|
| Aucun | - | - | Aucune duplication 1:1 non arbitree |

## Memoires et regles applicables

| Source | Regle | Impact sur le plan |
|---|---|---|
| `AGENTS.md` (projet) | Branche unique `main` (decision du 10/11/2026) | Travail et integration sur `main` sans creer de branche/worktree auxiliaire de dev |
| `AGENTS.md` (projet) | Builds via `scripts/build.py cargo ...` | Interdiction d'invoquer `cargo` a nu hors conteneur Debian 12 isole |
| `AGENTS.md` (projet) | Registre Mac atteste `2b4f409e...` et worker Mac | Ne jamais ecrire les preferences utilisateur dans `agents.json` ; utiliser `~/.config/bridget/settings.json` |
| `AGENTS.md` (global) | Zero preference personnelle en dur et zero tiret cadratin/demi-cadratin | Defauts d'usine neutres dans Rust ; regles personnelles (tirets, anonymat Git) dans `~/.config/bridget/settings.json` |
| `AGENTS.md` (global) | Confirmation obligatoire avant tout arret T3 Code | Ne jamais redemarrer `com.bridget.t3` pendant le deploiement |
| `AGENTS.md` (global) | Navigateur `headless: true` et controle `audit_ecran.py` 4 bandes | Verification Playwright headless sur console locale ephemere avant livraison |
| `AGENTS.md` (global) | Preuves visuelles WebP Avant/Apres dans Kairn (zero `preuves.html` dans Git) | Attacher les couples WebP a `spec326-lot2-console-parametres-identite-projets` via `roadmap attach-proof` |
| `.specify/memory/constitution.md` & `~/.speckit/constitution.md` | Articles XVII (menage), XIX & XX (minimalisme, zero dependance inutile) | Zero nouvelle crate dans `Cargo.toml`, NFA Thompson std ~110 lignes, `menage.py` en Phase 9 |

## Specs livrees applicables

| Spec | Pattern deja etabli | Impact |
|---|---|---|
| `309-automanaged-comptes-modeles-cli` | Synchronisation additive des modeles et fichier `0600` | Reutilise pour alimenter automatiquement `discovered_models` |
| `314-convergence-adaptative-portes-repli-metriques` | Porte deterministe sans shell et empreintes de stagnation | Reutilise pour renvoyer les echecs des 6 gardes au producteur chaud |
| `316-graphes-frugalite-quotas-mesure` | `GraphModelTier` (`light/standard/frontier`) et budgets | Etendu et mappe sans rupture vers `CapabilityClass` (`S/A/B/C`) |
| `317-graphes-mapreduce-bestofn-escalade` | Worktrees paralleles `map` sans collision de branche | Reutilise comme source de commits pour `git_join` |
| `321-multi-comptes-switch-arbitre-quotas` | Arbitre Zero gachis et `ModelTier` (`Tier1/2/3`) | Connecte a `CapabilityClass` hors fenetre de cache chaud de 5 min |
| `323` & `324-pont-kairn-surface-produit` | Configuration opt-in `0600` rechargeable a chaud dans `Parametres` | Meme ergonomie et conservation integrale de `#kairnLinkCard` |
| `325-poste-couts-jetons-limites` | Budget UI `console_ui_tests.rs:762` et vues analytiques | Mise a jour explicite du test de budget lignes pour inclure Spec 326 |

## Journal de recherche

| Requete | Portee | Resultat |
|---|---|---|
| `rg -n "family_preference_rank\|is_frontier_model\|resume_on_limit"` | `crates/bridget-daemon/src` | Localise `native_delegation.rs:3786,16053,20737,21035` |
| `rg -n "enum GraphModelTier\|struct AutoDelegateV2\|struct DelegateGraphStep"` | `crates/bridget-transport/src` | Localise `protocol.rs:2293,2349,2434,2576` |
| `rg -n "include_str!\|/api/settings"` | `crates/bridget-daemon/src/console_ui.rs` | Localise les assets embarques `33-44` et routes `1508-1551` |
| `rg -n "gate_worktree_dirty"` | `crates/bridget-daemon/src/daemon/native_graphs.rs` | Localise le circuit `6859-6915` |
| `cat Cargo.toml crates/*/Cargo.toml` | Workspace | Confirme l'absence volontaire de `regex` et `glob` |
| `rg -n "instance_settings\|pre_verify_guards\|daily_introspector\|CapabilityClass"` | `crates/` | Confirme 0 collision de nom (seule une fn privee `project_identity` existe dans `specialist_requests.rs:1744`, distincte du fichier JS `views/project_identity.js`) |

## Arbitrages

| Sujet | Decision | Justification | Date |
|---|---|---|---|
| Coexistence `GraphModelTier`, `account_yield::ModelTier` et `CapabilityClass` | Reutiliser et unifier | `CapabilityClass` (`S/A/B/C`) accepte les alias JSON `frontier/standard/light` et fournit `to_yield_tier()` pour eviter un 3e systeme concurrent | 2026-12-07 |
| Automate regex/glob pour `pre_verify_guards.rs` | Creer module std interne (~155 lignes) | Respecte la politique zero crate externe lourde de `Cargo.toml` tout en garantissant `O(N)` sans ReDoS | 2026-12-07 |
| Emplacement de `settings.json` | Creer `~/.config/bridget/settings.json` (`0600`) | Conforme a la demande explicite hors Git et hors cache jetable `~/.cache/`, sans toucher au registre atteste `agents.json` | 2026-12-07 |
| Module JS `views/project_identity.js` | Creer nouveau module ES | Partage entre 4 vues (`settings.js`, `activity.js`, `usage.js`, `machines.js`) -> regle des >= 3 usages reels (Article XIX) satisfaite | 2026-12-07 |

## Gate avant tasks

- [x] Aucune duplication evidente non arbitree
- [x] Chaque item extrait du plan a une ligne d'audit
- [x] Les regles projet applicables ont ete lues
- [x] Les specs existantes proches ont ete verifiees
- [x] Le plan.md a ete refactore ou les divergences sont justifiees
