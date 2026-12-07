# Liste des Tâches : Orchestration par Classes, Configuration en Cascade, Console Incarnée, Parallélisme Git et Observateur 24 h (Spec 326)

- **Spec** : `specs/326-orchestration-classes-console-introspection/spec.md`
- **Plan** : `specs/326-orchestration-classes-console-introspection/plan.md`
- **Audit de réutilisation** : `specs/326-orchestration-classes-console-introspection/reuse-audit.md` (`PASS`)
- **Contre-revue adverse du plan** : `specs/326-orchestration-classes-console-introspection/adversarial-review-claude.md` (`APPROVE_WITH_CHANGES`, 22 points intégrés)
- **Chantier Kairn** : `BR-C9-ORCHESTRATION-CLASSES-CONSOLE` (4 lots)

---

## Phase 1 : Initialisation et Référentiels (Setup)

- [x] T001 Vérifier et valider la grammaire UI projet dans `docs/grammaire-ui.md` et `docs/grammaire-ui.json` (JSON valide, 18 couleurs, 12 icônes SVG, 1 bouton primaire max, 0 compteur zéro au repos)
- [x] T002 Déclarer les nouveaux modules internes `instance_settings`, `pre_verify_guards` et `daily_introspector` dans `crates/bridget-daemon/src/lib.rs`

---

## Phase 2 : Socle Protocole & Configuration en Cascade (Foundational - Lot 1)

**Objectif** : Fournir les types protocole rétrocompatibles (`CapabilityClass` `S/A/B/C`, `DelegationPin`, extensions graphes) et le moteur de configuration hors Git `~/.config/bridget/settings.json` (`0600`, hot-reload `mtime`, cascade champ par champ `Usine -> Instance -> Projet`).

- [x] T003 Étendre `crates/bridget-transport/src/protocol.rs` avec `CapabilityClass` (`S|A|B|C`, `Ord` stable, désérialisation insensible à la casse + alias `frontier/standard/light/tier1..3` tout en gardant la sérialisation historique de `GraphModelTier`), `DelegationPin` (`reason` requis 1..=240 car.), `QuotaExhaustionPolicy`, `GraphPreVerifySpec`, `GraphLandPolicy` et les champs optionnels `skip_serializing_if` sur `AutoDelegateV2`, `DelegateGraphStep`, `GraphConvergenceLoop` et `DelegateGraphRequest`
- [x] T004 [P] Ajouter les tests unitaires de rétrocompatibilité serde/SQLite et de validation `pin.reason` dans `crates/bridget-transport/src/protocol.rs` (vérifiable par `python3 scripts/build.py cargo --local test -p bridget-transport spec326`)
- [x] T005 Créer `crates/bridget-daemon/src/instance_settings.rs` implémentant `InstanceSettings` (`version == 1`, refus d'écraser `version > 1`), `ProjectSettingsOverride` et `PreVerifyGuardsOverride` champ par champ, valeurs d'usine strictement neutres, chargement/sauvegarde atomique `0600` (`~/.config/bridget/settings.json` ou `BRIDGET_SETTINGS_PATH`), cache hot-reload sur `(mtime, len)` et résolveur de cascade retournant les valeurs effectives + source (`default` | `instance` | `project`) + `reset_keys`
- [x] T006 Ajouter dans `crates/bridget-daemon/src/instance_settings.rs` les tests unitaires couvrant les défauts d'usine neutres, les permissions `0600`, le refus de `version > 1`, la cascade à 3 niveaux champ par champ sur `guards`, le reset individuel `↺` et l'affectation automatique `(CapabilityClass::A, unclassified = true)` des nouveaux modèles découverts

---

## Phase 3 : Scénario 1 (P1) - Délégation par Classe `S / A / B / C` et Épinglage Motivé (Lot 1)

**Objectif** : Supprimer les classements en dur dans le code Rust, exposer `tier` et `pin` dans les outils MCP et unifier la résolution des modèles découverts avec `account_yield`.
**Critère de test indépendant** : Un modèle fraîchement découvert non listé dans `settings.json` est immédiatement routable en classe `A` (`unclassified: true`) ; `tier: "S"|"A"|"B"|"C"` et `pin` fonctionnent sur `bridget_auto_delegate` et `bridget_delegate_graph` sans aucun `family_preference_rank` codé en dur.

- [x] T007 [US1] Étendre `crates/bridget-daemon/src/delegation_mcp.rs` et `crates/bridget-daemon/src/delegation_mcp_tests.rs` pour exposer et valider `tier` (`S|A|B|C` + alias legacy) et `pin` (`{ model, engine, machine_id, reason, strict }`) dans les schémas et parseurs de `bridget_auto_delegate` et `bridget_delegate_graph`
- [x] T008 [US1] Connecter `CapabilityClass` à `crates/bridget-daemon/src/account_yield.rs` (`ModelTier` <-> `CapabilityClass`) et supprimer les classements en dur `family_preference_rank` / `is_frontier_model_name` / `is_light_model_name` dans `crates/bridget-daemon/src/daemon/native_delegation.rs` au profit de la résolution issue de `instance_settings` (avec départage neutre par marge de forfait réelle lorsque `family_order` est vide)

---

## Phase 4 : Scénario 2 (P1) - Politiques Quotas à 4 Niveaux, Fin de Pause Implicite et Cache Chaud 5 min (Lot 1)

**Objectif** : Mettre fin au `QuotaHold` silencieux par défaut (`resume_on_limit = false`), appliquer les 4 politiques par même classe de capacité sans bascule sauvage en plein vol, et préserver le cache KV chaud de 5 minutes.
**Critère de test indépendant** : Sans `resume_on_limit: true`, une tâche sur quota épuisé n'entre jamais en pause implicite ; `propose` retourne uniquement des alternatives saines de même classe `S/A/B/C` ; deux appels du même `(projet, classe, rôle)` à < 300 s avec >= 10 % de quota réutilisent le même `(compte, modèle)`.

- [x] T009 [US2] Ajouter `ProjectCacheAffinity` dans `crates/bridget-daemon/src/daemon.rs` (`DaemonState`, clé `(project_key, CapabilityClass, AffinityRole)` séparant producteur et vérificateur, plafond 256 entrées, éviction déterministe, horloge `now` injectée) et l'intégrer au scoring de `crates/bridget-daemon/src/daemon/native_delegation.rs` (priorité : santé/non-blocage et respect de `different_provider` -> affinité cache chaud si forfait attesté >= `cache_affinity_min_quota_pct` -> arbitre Zéro gâchis)
- [x] T010 [US2] Remplacer `request.resume_on_limit.unwrap_or(true)` par le défaut résolu (`false`) dans `crates/bridget-daemon/src/daemon/native_delegation.rs`, implémenter les 4 politiques pré-vol (`forbid`, `propose`, `switch_and_report`, `switch_silent`) filtrées dans la même `CapabilityClass` (incluant `quota_switch_report` et `same_class_alternatives`), et garantir l'absence de changement sauvage de fournisseur en plein vol (`task_continue` / ronde active)
- [x] T011 [US2] Ajouter les tests unitaires du Lot 1 (fin de pause implicite, 4 politiques de même classe, protection plein-vol, affinité cache chaud 5 min avec séparation producteur/vérificateur) dans `crates/bridget-daemon/src/daemon/native_delegation.rs` (ou module de test associé) et passer `spec326-lot1-settings-classes-quotas-cache` en `sur_main` / prêt dans le suivi local

---

## Phase 5 : Scénario 3 (P1) - Console Web `Paramètres` à Rail Latéral et Identité 18 Couleurs (Lot 2)

**Objectif** : Offrir dans la console Web une gestion claire par rubriques latérales, la portée `Global vs Projet` avec reset `↺`, 18 couleurs + 12 icônes SVG par projet/machine répercutées partout, zéro style inline et zéro compteur `0` au repos.
**Critère de test indépendant** : `GET/POST /api/settings/instance` fonctionne sous `check_private_auth` ; `node --check` et `console_ui_tests` / `console_admin_tests` passent ; chaque sous-rubrique de `Paramètres` affiche au plus 1 bouton primaire/Enregistrer.

- [x] T012 Implémenter `GET /api/settings/instance` et `POST /api/settings/instance` (sections `appearance`, `classes`, `quotas_cache`, `guards_git`, `introspection_config` avec validation commune, modèles découverts + flag `unclassified`, projets/machines connus et `reset_keys`) dans `crates/bridget-daemon/src/console_admin.rs` et déclarer les routes dans `crates/bridget-daemon/src/console_ui.rs`
- [x] T013 [P] [US3] Créer `crates/bridget-daemon/assets/console/views/project_identity.js` (18 teintes CSS inspirées de T3 Code, 12 icônes SVG vectorielles, helper `renderEntityBadge(kind, id, settings)`) et l'enregistrer via `include_str!` + `/assets/views/project_identity.js` dans `crates/bridget-daemon/src/console_ui.rs`
- [x] T014 [P] [US3] Étendre `crates/bridget-daemon/assets/console/styles.css` et `crates/bridget-daemon/assets/console/index.html` pour définir la grille `.settings-layout` (rail latéral 6 rubriques + barre de portée `.scope-bar`), les 18 classes de teintes clair/sombre (zéro `style="..."`), les badges `Hérité` / `Personnalisé` + `↺` et masquer les pastilles `.nav-count` lorsqu'elles valent `0` ou `-` au repos
- [x] T015 [US3] Refondre `crates/bridget-daemon/assets/console/views/settings.js` en 6 rubriques latérales (`Apparence & Projets`, `Classes & Modèles`, `Quotas & Cache`, `Gardes & Git`, `Flotte & Kairn`, `Introspection 24 h`) sans aucun attribut `style="..."`, avec au plus 1 bouton primaire `Enregistrer` visible par rubrique active et préservation intégrale des IDs DOM existants (`saveDiskMaintBtn`, `runDiskMaintBtn`, `kairnLinkCard`, `kairnSaveBtn`, `kairnTestBtn`, `kairnUnlinkBtn`, `saveAutoBtn`, `syncFleetBtn`)
- [x] T016 [US3] Câbler `crates/bridget-daemon/assets/console/api.js`, `crates/bridget-daemon/assets/console/app.js` et propager les badges d'identité projet/machine et classes `S/A/B/C` dans `crates/bridget-daemon/assets/console/views/activity.js`, `crates/bridget-daemon/assets/console/views/usage.js` et `crates/bridget-daemon/assets/console/views/machines.js`
- [x] T017 [US3] Mettre à jour et compléter les tests dans `crates/bridget-daemon/src/console_ui_tests.rs` et `crates/bridget-daemon/src/console_admin_tests.rs` (authentification `/api/settings/instance`, absence de `style="` dans `VIEW_SETTINGS_JS` et `VIEW_PROJECT_IDENTITY_JS`, budget lignes UI Spec 326) et vérifier `node --check` sur tous les fichiers JS

---

## Phase 6 : Scénario 4 (P1) - Gardes Pré-Revue à 0 Jeton, `git_join`, Pré-Vérificateur Classe B et Train Git (Lot 3)

**Objectif** : Intercepter en < 50 ms à 0 jeton les erreurs mécaniques des producteurs (`dirty`, format commit, motifs interdits hors `*test*`, taille, symlinks, `owned_paths`) et permettre la fusion déterministe `git_join` de N branches parallèles ainsi que l'atterrissage sécurisé hors checkout principal sale.
**Critère de test indépendant** : Tests d'intégration sur vrais dépôts Git temporaires validant les 6 gardes (sur `base..HEAD` en `-z`), la fusion `git_join` de 2 branches parallèles à 0 jeton (et l'avortement propre sur conflit), le pré-vérificateur Classe `B` et la préservation d'un checkout `main` sale par `on_approve_land`.

- [x] T018 [US4] Créer `crates/bridget-daemon/src/pre_verify_guards.rs` implémentant le matcher glob sûr (rejetant `..` et chemins absolus), l'automate NFA de Thompson linéaire sur `char` (<= 256 états, lignes <= 64 Kio, diff <= 2 Mio, rejet propre des motifs malformés sans panique) et les 6 gardes pré-revue exécutées via `git ... -z` sur `base..HEAD` (`require_clean_worktree`, `commit_message_regex`, `forbidden_added_line_regex` avec `exclude_paths`, `forbidden_paths_glob` + `max_file_bytes`, mode `120000` `no_external_symlinks`, `owned_paths`)
- [x] T019 [US4] Ajouter les tests unitaires exhaustifs dans `crates/bridget-daemon/src/pre_verify_guards.rs` (motifs malformés/pathologiques `(a*)*`, fichier non committé `dirty`, motif interdit bloqué dans `src/lib.rs` mais autorisé dans `tests/sample_test.rs`, nom de fichier avec espace/guillemets via `-z`, lien symbolique `120000` sortant, dépassement `owned_paths`)
- [x] T020 [US4] Étendre `crates/bridget-daemon/src/delegation_mcp.rs` et `crates/bridget-daemon/src/daemon/native_graphs.rs` pour valider à l'admission et exécuter : (a) `pre_verify_guards` dès la remise d'un producteur avant le vérificateur LLM (retour immédiat au producteur chaud), (b) `git_join` (`merge_from_steps` + `git_join_only`) fusionnant dans l'ordre déclaré avec `-c core.hooksPath=/dev/null -c commit.gpgsign=false` (vérification `cat-file -e` pour commits distants et `merge --abort` + liste de fichiers sur conflit), (c) `convergence.pre_verify` (Classe `B` optionnelle fail-open vers `verify`), et (d) `on_approve_land` sous verrou `bridget-land.lock` en worktree détaché (`merge --ff-only` uniquement si checkout principal vérifié propre, sinon dépôt sur `refs/bridget-landed/<graph_id>`)
- [x] T021 [US4] Ajouter les tests d'intégration Git dans `crates/bridget-daemon/src/daemon/native_graphs.rs` (ou fichier de tests associé) prouvant `git_join` à 2 branches parallèles disjointes, détection de conflit `git_join`, rebond producteur sur garde pré-revue à 0 jeton, et préservation d'un checkout `main` sale lors de `on_approve_land`

---

## Phase 7 : Scénario 5 (P2) - Observateur Quotidien 24 h et Suggestions en Un Clic (Lot 4)

**Objectif** : Analyser à 0 jeton les 24 dernières heures (`SQLITE_OPEN_READ_ONLY`, seuil dur `>= 3` occurrences hors pannes réseau), compléter sur option par une synthèse expurgée via petit modèle, et permettre `Appliquer` / `Ignorer` / `Ne plus proposer` + suivi et rollback J+7 dans `Paramètres -> Introspection 24 h`.
**Critère de test indépendant** : Sur une base < 3 occurrences, l'Observateur émet `0` suggestion ; sur >= 3 occurrences simulées, il produit la preuve chiffrée et le patch validé ; `apply`, `ban_category` et `revert` (avec refus d'écraser une modification manuelle postérieure) fonctionnent de bout en bout.

- [x] T022 [US5] Créer `crates/bridget-daemon/src/daily_introspector.rs` ouvrant `bridget.db` en `SQLITE_OPEN_READ_ONLY` (`busy_timeout` 2 s), implémentant la Passe 1 déterministe à 0 jeton (`min_occurrences >= 3`, exclusion des erreurs réseau/infra, détection des refroidissements de cache > 300 s, épinglages non motivés répétés, clusters lexicaux de rejets `revise`/gardes avec preuves brutes, pools de quotas sous-utilisés), la rédaction de chemins/secrets avant la Passe 2 optionnelle, et la persistance verrouillée `~/.config/bridget/introspection-state.json` (`0600`, `apply` via le validateur commun de `instance_settings`, `ignore`, `ban_category`, bilan J+7 et `revert` protégé contre l'écrasement d'une édition manuelle)
- [x] T023 [US5] Câbler les routes authentifiées `GET /api/introspection/24h`, `POST /api/introspection/run` et `POST /api/introspection/action` dans `crates/bridget-daemon/src/console_admin.rs` et `crates/bridget-daemon/src/console_ui.rs`, finaliser l'onglet `Introspection 24 h` dans `crates/bridget-daemon/assets/console/views/settings.js`, et ajouter les tests unitaires + HTTP de l'Observateur 24 h

---

## Phase 8 : Convergence, Audit Visuel 4 Bandes, Déploiement Flotte, Preuves Kairn et Ménage

- [x] T024 Exécuter l'intégralité des suites de tests ciblées (`bridget-transport`, `bridget-daemon`, `node --check`), effectuer la passe `Converge` (`FR-001`..`FR-011`) et lancer la contre-revue adverse inter-fournisseurs sur le code produit (`adversarial-review-code.md`)
- [x] T025 Lancer une instance locale éphémère de la console compilée, exécuter `python3 /Users/moi/.agents/skills/grammaire-ui/scripts/audit_ecran.py` en thèmes clair et sombre sur les vues modifiées (`0 FAIL`), inspecter visuellement les 4 bandes zoomées (`bande-1-haut.png` .. `bande-4-bas.png`) et capturer les visuels WebP `Après` alignés (`1440x900`, qualité 78) hors Git dans `tmp/spec326-ui-after/`
- [ ] T026 Initialiser hors Git la configuration personnelle de l'utilisateur `~/.config/bridget/settings.json` (`0600`) sur `monordinateur` et `cartae` (classes `S/A/B/C` convenues, identités visuelles des projets/machines, gardes personnelles incluant tirets cadratins/demi-cadratins et anonymat Git avec `exclude_paths: ["*test*", "*tests*"]`, politiques quotas et affinité cache 5 min), committer sur `main` sans aucune trace IA, pousser sur `origin` et `github` (`git ls-remote`), compiler les binaires release macOS arm64 (signé) + Linux Debian 12 (`glibc <= 2.36`) et déployer sur la flotte via `scripts/deploy-fleet.py --post-delivery`
- [ ] T027 Attacher les couples WebP Avant / Après dans Kairn sur `spec326-lot2-console-parametres-identite-projets` via `roadmap attach-proof`, clôturer les 4 sous-lots Kairn (`sur_main` puis `en_prod` avec `--check-in`, `--check-out now`, `--charge`), exécuter `python3 ~/.speckit/scripts/menage.py` + `python3 scripts/build.py installed` et supprimer les dossiers temporaires de cette session (`tmp/spec326-*`, `/tmp/bridget-fleet-*`)

---

## Dépendances et Ordre d'Exécution

1. **Setup & Foundational (`T001`..`T006`)** -> requis avant toutes les User Stories.
2. **Lot 1 (`T007`..`T011`, US1 + US2)** -> débloque l'API de paramètres et de classes pour le Lot 2 (`US3`) et l'Observateur du Lot 4 (`US5`).
3. **Lot 2 (`T012`..`T017`, US3)** et **Lot 3 (`T018`..`T021`, US4)** -> indépendants entre eux une fois le socle `T001`..`T006` posé (`project_identity.js` `T013`, `styles.css` `T014` et `pre_verify_guards.rs` `T018` sont parallélisables `[P]`).
4. **Lot 4 (`T022`..`T023`, US5)** -> dépend de `instance_settings.rs` (`T005`) et de la coque `Paramètres` (`T015`).
5. **Phase 8 (`T024`..`T027`)** -> validation finale, porte visuelle bloquante 4 bandes, déploiement flotte et ménage.

## Stratégie d'Implémentation et Validation Article XX

- **Livraison complète des 4 lots** conformément à `$my-specify-all je veux tout` (aucun arrêt sur un MVP partiel).
- **Réduction de dette (Article XX)** : suppression du classement arbitraire `family_preference_rank` en dur (`T008`), unification de `GraphModelTier` et `account_yield::ModelTier` (`T003`, `T008`), zéro nouvelle dépendance Cargo (`T018`), et séparation nette entre code générique neutre dans Git et configuration personnelle hors Git (`T005`, `T026`).
