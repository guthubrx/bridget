# Contre-revue independante multi-modele du code - Spec 326

- **Date** : 2026-12-07
- **Fournisseur orthogonal** : `claude-mac` (`claude-haiku-5-5` sur `monordinateur`, posture `discovery` lecture seule)
- **Tache Bridget** : `5981c2e5-2271-4506-8419-01b75517b196` (acquittee via `bridget_task_ack`)
- **Verdict initial** : `REVISE` (`0 CRITICAL`, `5 HIGH`, `12 MEDIUM`)
- **Statut apres remediation** : **100 % RESOLU ET COUVERT PAR TESTS UNITAIRES** (`T024`)

## 1. Traitement exhaustif des 5 points HIGH

| ID | Constat du verificateur orthogonal | Correctif structurel applique | Preuve / Test |
| --- | --- | --- | --- |
| **H1** | `tick` dans `native_graphs.rs` executait `maybe_bounce_on_pre_verify_guards`, `resolve_and_execute_step_git_join` et `maybe_execute_graph_land_train` sous le verrou global `DaemonState` (`st`), et `AdvisoryFlockGuard::acquire` utilisait `LOCK_EX` bloquant sans delai. | Deplacement complet des 3 executions Git hors du mutex `DaemonState` via 3 nouveaux jobs asynchrones (`GraphLaunchJob::PreVerifyGuards`, `GraphLaunchJob::StepGitJoin`, `GraphLaunchJob::GraphLand`) avec reprise atomique et notification parent differee jusqu'au `land_receipt`. Remplacement de `LOCK_EX` par `LOCK_EX \| LOCK_NB` avec boucle bornee (3 s max) dans `graph_git_train.rs`. | Compilation + tests `native_graphs` et `graph_git_train` |
| **H2** | `batch_blob_sizes` dans `pre_verify_guards.rs` ecrivait tous les OID sur `stdin` de `git cat-file --batch-check` avant de lire `stdout`, exposant a un blocage de tampon pipe OS (64 Kio) au-dela d'environ 1 600 fichiers. | Deduplication `BTreeSet` des OID puis traitement par tranches bornees de 128 OID (~5.2 Kio par lot << 64 Kio). | `spec326_guards_batch_2000_oids_and_hunk_plus_spoofing_immunity` (2 000 OID) |
| **H3** | `run_bounded_argv_gate` dans `graph_git_train.rs` ouvrait `Stdio::piped()` sur `stdout`/`stderr` sans les drainer pendant la boucle `try_wait()`, bloquant toute gate verbeuse (> 64 Kio, ex. `cargo test`). | Redirection de `stdout` et `stderr` vers `Stdio::null()` pendant l'execution bornee de la gate de lot. | `spec326_land_gate_handles_1mib_stdout_and_rejects_relative_argv0` (1 Mio stdout) |
| **H4** | `native_delegation.rs` utilisait `request.resume_on_limit.unwrap_or(false)` au lieu de lire `default_resume_on_limit` resolu depuis `settings.json` pour le projet cible. | Resolution a l'admission via `settings_snapshot_nonblocking().0.resolve_for_project(proj_key).effective.default_resume_on_limit`. | `native_delegation.rs:4013` |
| **H5** | Desalignement de cles JSON entre `SuggestionMetricsSnapshot` (`daily_introspector.rs`) et les cartes KPI / suivi J+7 de `views/settings.js` (`total_graphs`, `infra_failures_excluded`, `slow_verify_turns`, `guard_or_gate_catches`, `hard_pinned_count`). | Ajout de `total_graphs` et `infra_failures_excluded` dans `SuggestionMetricsSnapshot` et alignement 1:1 de tous les champs dans `views/settings.js`. | `daily_introspector.rs` + `views/settings.js` + `console_ui::tests` |

## 2. Traitement des 12 points MEDIUM

- **M1 (`Option<Option<CapabilityClass>>` serde)** : ajout du module serde `double_option_class` sur `ProjectSettingsOverride::default_pre_verify_class` pour qu'une valeur JSON explicite `null` se deserialise en `Some(None)` (desactivation projet d'un pre-verificateur global actif) tandis qu'une cle absente reste `None` (herite). Couvert par `spec326_double_option_pre_verify_roundtrip_and_disk_validation`.
- **M2 (`infra_warning` des gardes)** : tout `report.infra_warning` retourne par `evaluate_pre_verify_guards` est desormais consigne dans `step.factual_summary.pre_verify_guards_warning`.
- **M3 (immunité contre l'usurpation `+++ b/tests/...` dans un hunk)** : machine a etats explicite (`saw_minus_header`, `in_hunk`) dans `pre_verify_guards.rs` garantissant qu'une ligne ajoutee commencant par `++ ` a l'interieur d'un bloc `@@ ... @@` ne peut jamais etre interpretee comme un en-tete de fichier exclu. Couvert par `spec326_guards_batch_2000_oids_and_hunk_plus_spoofing_immunity`.
- **M4 (fail-closed au-dela des plafonds de scan)** : remplacement de la troncature silencieuse sur diff > 2 Mio ou ligne > 64 Kio par une violation explicite `guard_scan_limit_exceeded` lorsque `forbidden_added_line_regex` est active, plus `--no-ext-diff --no-textconv` sur tous les `git diff`.
- **M5 (validation a la lecture disque)** : `load_settings_from_path` appelle `parsed.validate()?` (protegeant le cache hot-reload contre une edition manuelle malformee), tandis que `mutate_settings_section_at_path` charge via `load_settings_from_path_unchecked` puis valide l'etat repare afin que l'utilisateur puisse toujours corriger un fichier malforme depuis l'interface.
- **M6 (pas de fausse synthese LLM)** : suppression du texte gabarit `llm_rationale` quand aucun appel LLM reel n'est effectue (`llm_summary_status = "deferred_stage1_only"`, `llm_rationale = None`).
- **M7 (code HTTP 409 sur conflit d'annulation)** : alignement du prefixe `revert_conflict_manual_edit` dans `console_admin.rs` pour renvoyer systématiquement `409 Conflict` avec un message clair en francais.
- **M8 (atomicite check-and-restore sur `revert`)** : creation de `revert_setting_if_unchanged_at_path` dans `instance_settings.rs`, qui verifie la valeur courante et applique la restauration sous une unique acquisition de `SETTINGS_WRITE_LOCK`.
- **M9 (vocabulaire 100 % humain dans `Parametres`)** : remplacement des slugs techniques (`unmotivated_hard_pin`, `resume_on_limit`, `on_approve_land`, `Annuler (Revert)`) par des libelles francais clairs (`INTROSPECT_CATEGORY_LABELS`, `Retablir l'etat anterieur`).
- **M10 (neutralite stricte de Git)** : retrait des noms de projets personnels (`parix`, `wildwake`, `revue`, `cartae`, `kairn`, `cherche`) de `defaultIconForEntity` dans `views/project_identity.js` ; les identites personnelles vivent exclusivement dans `~/.config/bridget/settings.json` hors Git.
- **M11 (controle de `git checkout --detach`)** : verification du code de retour de `git checkout --detach` dans `execute_on_approve_land` avec statut explicite `failed_ff_detach` en cas d'erreur.
- **M12 (durcissement `run_bounded_argv_gate`)** : nettoyage `env_clear()` avec liste blanche minimale et refus de tout executable relatif au worktree (`./...`). Couvert par `spec326_land_gate_handles_1mib_stdout_and_rejects_relative_argv0`.
