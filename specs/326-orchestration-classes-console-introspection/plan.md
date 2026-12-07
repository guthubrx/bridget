# Plan d'Implémentation : Orchestration par Classes, Configuration en Cascade, Console Incarnée, Parallélisme Git et Observateur 24 h (Spec 326)

- **Branche** : `main` (décision projet du 10 novembre 2026 dans `AGENTS.md`)
- **Date** : 2026-12-07
- **Spec** : `specs/326-orchestration-classes-console-introspection/spec.md`
- **Chantier Kairn** : `BR-C9-ORCHESTRATION-CLASSES-CONSOLE` (4 sous-lots ordonnés)

---

## 1. Résumé Technique

Ce plan livre de bout en bout les 6 piliers de la Spec 326 en 4 lots incrémentaux et sans aucune dépendance Cargo externe supplémentaire :
1. **Lot 1 (`spec326-lot1-settings-classes-quotas-cache`)** : module `instance_settings.rs` (`~/.config/bridget/settings.json` en `0600`, rechargé à chaud par `mtime`, cascade `Usine neutre -> Instance -> Projet` avec suivi de source et reset clé par clé), unification des paliers existants (`GraphModelTier` et `account_yield::ModelTier`) en 4 classes vivantes `S / A / B / C` branchées sur la découverte automatique (nouveau modèle utilisable aussitot en `A` + `unclassified: true`), exposition de `tier` et `pin` motivé sur `bridget_auto_delegate` et `bridget_delegate_graph`, passage de `resume_on_limit` à `false` par défaut, politique d'épuisement de quota à 4 niveaux dans la même classe (avec protection plein-vol), et affinité de cache chaud glissante de 5 minutes (`>= 10 %` de forfait).
2. **Lot 2 (`spec326-lot2-console-parametres-identite-projets`)** : endpoints console `/api/settings/instance`, module frontend partagé `views/project_identity.js` (18 teintes inspirées de T3 Code + 12 icônes SVG), refonte de `views/settings.js` avec rail latéral à 6 rubriques (1 seul bouton primaire `Enregistrer` visible par rubrique, zéro attribut `style="..."` inline, barre de portée `Global / Projet` avec badges `Hérité` / `Personnalisé` et bouton `↺`), masquage des compteurs `0` au repos dans la coque latérale, et propagation des pastilles colorées de projets/machines dans `Activité`, `Énergie & Routage` et `Flotte`.
3. **Lot 3 (`spec326-lot3-gardes-git-join-train`)** : module `pre_verify_guards.rs` (glob + automate de Thompson linéaire sans crate externe, 6 gardes pré-revue à 0 jeton en < 50 ms incluant `dirty == 0`, exclusions `*test*`, taille max, liens symboliques sortants et `owned_paths`), étape déterministe `git_join` (`merge_from_steps` + `git_join_only`) fusionnant à 0 jeton N branches ou tranches `map` parallèles avant `gate` et audit, pré-vérificateur optionnel Classe `B` (`pre_verify`), et atterrissage sécurisé (`on_approve_land`) dans un worktree détaché sous verrou fichier sans jamais toucher un checkout principal `main` sale.
4. **Lot 4 (`spec326-lot4-observateur-24h-suggestions`)** : module `daily_introspector.rs` et routes `/api/introspection/24h` + `/api/introspection/action` (Passe 1 déterministe SQL + regroupement lexical à 0 jeton avec seuil `>= 3` occurrences hors pannes réseau, Passe 2 optionnelle sur petit modèle choisi par l'utilisateur, application/ignorance/bannissement en 1 clic et suivi comparatif J+7 avec rollback en 1 clic).

---

## 2. Contexte Technique

- **Langages** : Rust Edition 2024 (workspace `bridget-core`, `bridget-transport`, `bridget-daemon`), JavaScript ES Modules natif sans bundler (`assets/console/`), CSS natif à variables clair/sombre (`styles.css`).
- **Dépendances existantes réutilisées** : `serde`, `serde_json`, `rusqlite`, `sha2`, `axum`, `tokio`, `libc`. **Aucune nouvelle dépendance externe**.
- **Stockage** :
  - `~/.config/bridget/settings.json` (`0600`, atomique, hors Git) pour la configuration en cascade ;
  - `~/.config/bridget/introspection-state.json` (`0600`, atomique, hors Git) pour les décisions et bilans J+7 de l'Observateur 24 h ;
  - `bridget.db` existante en lecture seule pour l'Observateur 24 h et rétrocompatible à 100 % pour les graphes sérialisés.
- **Tests et outillage** : `python3 scripts/build.py cargo --local test ...`, `node --check`, `audit_ecran.py` (Playwright Chrome `headless: true`), build release macOS arm64 + Docker Debian 12 (`glibc <= 2.36`), déploiement `scripts/deploy-fleet.py`.

---

## 3. Vérification de la Constitution (Pré-design et Post-design)

- **Branche unique `main`** : conforme à la décision explicite de `AGENTS.md` du 10 novembre 2026 qui prévaut sur l'obligation de worktree de la constitution globale.
- **Entretien automatique des builds** : 100 % des commandes Cargo utilisent `python3 scripts/build.py cargo ...`.
- **Zéro trace IA dans Git et zéro tiret cadratin/demi-cadratin** : respecté dans les commits, le code, l'interface et les artefacts ; les préférences personnelles de l'utilisateur ne sont jamais codées en dur dans Rust mais initialisées dans son `~/.config/bridget/settings.json` hors Git.
- **Protection des processus et de T3 Code** : aucun arrêt de T3 Code ni de processus tiers ; le serveur de console temporaire lancé pour `audit_ecran.py` est notre propre sous-processus éphémère sur port local aléatoire, terminé proprement à la fin du test.
- **Évaluation Article XIX & XX (paresse vertueuse, impatience contrôlée, responsabilité envers le mainteneur futur)** :
  - *Simplicité et suppression de dette* : unification des deux enums de paliers existants (`GraphModelTier` et `account_yield::ModelTier`) vers `CapabilityClass` (`S/A/B/C`) au lieu d'empiler un troisième système ; suppression du classement arbitraire `family_preference_rank` en dur.
  - *Zéro dépendance externe ajoutée* : automate de Thompson borné sur caractères Unicode (~110 lignes std, <= 256 états, diff <= 2 Mio) et glob (~45 lignes std, rejetant `..` et chemins absolus, sorties Git lues en `-z`) directement inspectables et garantis sans ReDoS.
  - *Compatibilité et Rollback* : aucune migration SQLite destructive ; `GraphModelTier` conserve sa sérialisation historique (`light/standard/frontier`) tandis que `tier: Option<CapabilityClass>` et les nouveaux champs de graphe utilisent `#[serde(default, skip_serializing_if = ...)]` (zéro champ inconnu émis sur les graphes standard ; sur rollback vers le build 455, terminer d'abord les graphes actifs utilisant `git_join`/`on_approve_land`, `active_graphs()` ignorant sans crash toute ligne future) ; `settings.json` vérifie `version == 1` ; `PreVerifyGuardsOverride` hérite champ par champ ; `ProjectCacheAffinity` sépare le rôle `(Producer vs Verifier)` ; `on_approve_land` n'utilise jamais `update-ref` sur une branche extraite (`merge --ff-only` sur checkout vérifié propre sous `bridget-land.lock`, sinon `refs/bridget-landed/<graph_id>`) ; `daily_introspector` ouvre `bridget.db` en `SQLITE_OPEN_READ_ONLY` et expurge tout chemin/secret avant la Passe 2 optionnelle.

---

## 4. Réutilisation de l'Existant (ancres vérifiées `fichier:ligne`)

- **Découverte et catalogue des modèles** : réutilise `bridget_transport::provider_catalogue` (`crates/bridget-daemon/src/provider_catalogue.rs:8`), `st.registry.routing_candidates()` et `st.remote_workers[*].catalogues` (`crates/bridget-daemon/src/daemon/native_delegation.rs:20785-20949`).
- **Arbitre multi-comptes Zéro gâchis** : réutilise et alimente `crates/bridget-daemon/src/account_yield.rs` (`routing_yield_for_connections` et `ModelTier`, lignes `95-118` et `native_delegation.rs:3160-3255`) afin que le score Zéro gâchis départage les candidats d'une même classe `S/A/B/C` hors fenêtre de cache chaud.
- **Détection de worktree sale et exécution déterministe sans shell** : réutilise `crates/bridget-daemon/src/deterministic_gate.rs` et le circuit de retour producteur `gate_worktree_dirty` / `apply_gate_result` (`crates/bridget-daemon/src/daemon/native_graphs.rs:6849-6950`).
- **Garde d'authentification et écriture atomique `0600` de la console** : réutilise `check_private_auth` (`crates/bridget-daemon/src/console_admin.rs:566`) et le modèle de fichier privé à rechargement non bloquant de `crates/bridget-daemon/src/kairn_bridge.rs:48-120`.
- **Intégration statique des assets Web** : suit le mécanisme `include_str!` + routes typées de `crates/bridget-daemon/src/console_ui.rs:33-45, 970-1028, 1405-1555` ainsi que le test de budget `spec310_ui_line_budget_respected` (`crates/bridget-daemon/src/console_ui_tests.rs:762`).

---

## 5. Structure des Fichiers du Projet (Modifications et Créations)

```text
docs/
├── grammaire-ui.md                  # [NOUVEAU] Déclinaison sémiologique et grammaticale Bridget Console
└── grammaire-ui.json                # [NOUVEAU] Configuration mécanique pour audit_ecran.py

crates/bridget-transport/src/
└── protocol.rs                      # [ÉTENDU] CapabilityClass (S/A/B/C + alias), DelegationPin, champs optionnels AutoDelegateV2 & DelegateGraphStep/Loop/Request

crates/bridget-daemon/src/
├── lib.rs                           # [ÉTENDU] Déclaration des 3 modules internes ci-dessous
├── instance_settings.rs             # [NOUVEAU] ~/.config/bridget/settings.json (0600, hot-reload mtime, cascade Usine -> Instance -> Projet, catalogue S/A/B/C)
├── pre_verify_guards.rs             # [NOUVEAU] Glob + NFA linéaire std + 6 gardes pré-revue < 50 ms à 0 jeton (dirty=0, commit, diff + exclude_paths, taille, symlinks, owned_paths)
├── daily_introspector.rs            # [NOUVEAU] Observateur 24 h (Passe 1 SQL/TF-IDF 0 jeton >= 3 preuves + Passe 2 petit modèle optionnel + actions apply/ignore/ban/revert J+7)
├── account_yield.rs                 # [ÉTENDU] Pont de correspondance CapabilityClass S/A/B/C <-> ModelTier
├── delegation_mcp.rs                # [ÉTENDU] Parsing et schémas JSON MCP pour tier, pin, owned_paths, merge_from_steps, git_join_only, pre_verify, on_approve_land
├── console_ui.rs                    # [ÉTENDU] Route /assets/views/project_identity.js + routes /api/settings/instance et /api/introspection/*
├── console_ui_tests.rs              # [ÉTENDU] Tests routes Spec 326, absence de style inline dans settings/project_identity et budget lignes mis à jour
├── console_admin.rs                 # [ÉTENDU] Handlers HTTP authentifiés pour settings/instance et introspection/24h + action
└── daemon/
    ├── mod.rs / daemon.rs           # [ÉTENDU] Table mémoire ProjectCacheAffinity dans DaemonState
    ├── native_delegation.rs         # [ÉTENDU] Fin de resume_on_limit=true par défaut, suppression family_preference_rank en dur, routage S/A/B/C, quotas 4 niveaux, affinité cache 5 min
    └── native_graphs.rs             # [ÉTENDU] Exécution pre_verify_guards après producteur, git_join à 0 jeton, pre_verify Classe B et train on_approve_land en worktree détaché

crates/bridget-daemon/assets/console/
├── index.html                       # [ÉTENDU] Masquage des pastilles .nav-count à 0 au repos
├── styles.css                       # [ÉTENDU] Layout rail latéral Paramètres, 18 teintes clair/sombre, badges Hérité/Personnalisé, cartes Introspection (0 style inline)
├── api.js                           # [ÉTENDU] Appels fetch Settings Instance & Introspection 24 h
├── app.js                           # [ÉTENDU] État settingsInstance/introspection, câblage des callbacks et masquage dynamique des compteurs 0
└── views/
    ├── project_identity.js          # [NOUVEAU] 18 teintes, 12 icônes SVG et helper mutualisé renderEntityBadge(kind, id, settings)
    ├── settings.js                  # [REFONDU] 6 rubriques latérales, barre Global/Projet avec reset ↺, 1 seul bouton primaire par rubrique, 0 style inline
    ├── activity.js                  # [ÉTENDU] Affichage du badge coloré + icône projet/machine via project_identity.js
    ├── usage.js                     # [ÉTENDU] Affichage des classes S/A/B/C + identité machine
    └── machines.js                  # [ÉTENDU] Affichage de l'identité visuelle machine (icône + couleur)
```
