# Contrats d'Interface : MCP, Configuration et API Console Web (Spec 326)

- **Spec** : `326-orchestration-classes-console-introspection`
- **Date** : 2026-12-07

---

## 1. Contrats MCP (`bridget_auto_delegate` & `bridget_delegate_graph`)

### 1.1 `bridget_auto_delegate` (ajouts optionnels rétrocompatibles)
```json
{
  "request_id": "req-parix-mesh-1",
  "cwd": "/Users/moi/Nextcloud/10.Scripts/73.parix",
  "task": "Construire le module...",
  "tier": "S",
  "pin": {
    "model": "gpt-6.2-astra",
    "machine_id": "cartae",
    "reason": "Géométrie 3D monument Niveau 3 exigeant Astra",
    "strict": true
  },
  "resume_on_limit": false
}
```
- **Règles** :
  - `tier` accepte `"S"`, `"A"`, `"B"`, `"C"` (ainsi que `"frontier"`, `"standard"`, `"light"`).
  - Si `pin` est fourni, `pin.reason` est obligatoire (`1..=240` caractères non vides) ; `pin.model` / `pin.engine` / `pin.machine_id` priment sur la résolution automatique par classe.
  - Les anciens appels passant directement `engine`, `model`, `machine_id` sans `pin` continuent de fonctionner à l'identique (rétrocompatibilité 100 %), mais sont comptabilisés comme « épinglages non motivés » par l'Observateur 24 h s'ils se répètent >= 3 fois.
  - `resume_on_limit` vaut `false` par défaut (plus aucune mise en pause implicite de 2 h).

### 1.2 Réponse structurée sur quota épuisé selon la politique configurée
- En mode `"propose"` (quand le modèle/classe demandé n'a plus de forfait sur le candidat visé ou que `pin.strict == true` bloque la bascule) :
  - Code de refus clair : `quota_exhausted_propose_alternatives`
  - Message humain immédiat + JSON structuré :
    - `requested`: `{ "tier": "S", "model": "claude-opus-5-5" }`
    - `reset_at`: horodatage Unix de recharge le plus proche connu
    - `same_class_alternatives`: `[{ "engine": "codex", "model": "gpt-6.2-astra", "machine_id": "cartae", "remaining_percent": 74 }]`
    - `actions`: `["Renvoyer avec un modèle alternatif de même classe S", "Renvoyer avec resume_on_limit=true pour attendre la recharge"]`
- En mode `"switch_and_report"` :
  - L'admission bascule automatiquement avant le départ vers le meilleur candidat sain de **même classe** (`S -> S`) et enrichit le reçu/résultat avec `quota_switch_report: { "from_model": "...", "to_model": "...", "to_machine_id": "...", "tier": "S" }`.

### 1.3 `bridget_delegate_graph` (`owned_paths`, `git_join`, `pre_verify`, `on_approve_land`)
```json
{
  "request_id": "graph-parallel-join-1",
  "on_approve_land": {
    "enabled": true,
    "target_branch": "main",
    "run_gate_on_batch": true
  },
  "steps": [
    {
      "step_id": "lot_a",
      "tier": "B",
      "owned_paths": ["src/module_a/**"],
      "delegation": { "request_id": "g-a", "cwd": "/repo", "task": "...", "posture": "development", "workspace": { "strategy": "worktree" } }
    },
    {
      "step_id": "lot_b",
      "pin": { "model": "gpt-6.2-astra", "reason": "Calcul géométrique 3D" },
      "owned_paths": ["src/module_b/**"],
      "delegation": { "request_id": "g-b", "cwd": "/repo", "task": "...", "posture": "development", "workspace": { "strategy": "worktree" } }
    },
    {
      "step_id": "assemble_and_audit",
      "depends_on": ["lot_a", "lot_b"],
      "merge_from_steps": ["lot_a", "lot_b"],
      "git_join_only": true,
      "delegation": { "request_id": "g-join", "cwd": "/repo", "task": "Assemblage Git déterministe", "posture": "development", "workspace": { "strategy": "worktree" } },
      "convergence": {
        "gate": { "argv": ["cargo", "test", "--lib"], "timeout_secs": 120 },
        "pre_verify": { "tier": "B", "reply_timeout_secs": 180, "different_provider": true },
        "verify": { "request_id": "g-audit", "cwd": "/repo", "task": "Audit final unifié", "tier": "S", "posture": "discovery", "workspace": { "strategy": "commit_view" } },
        "different_provider": true
      }
    }
  ]
}
```

---

## 2. Contrats HTTP de la Console Web (`127.0.0.1` / `https://bridget.cartae.app`, protégés par `check_private_auth`)

Toutes les routes de mutation exigent `check_private_auth(&state, &headers, true)` (Host + Origin + Cookie de session + `x-bridget-token`).

### 2.1 `GET /api/settings/instance`
Retourne en une seule lecture :
- `settings` : `InstanceSettings` courant (`version`, `console_accent_color`, `classes`, `family_order`, `global`, `project_identities`, `machine_identities`, `projects`, `introspection`) ;
- `settings_source` : `"file"` ou `"factory_defaults"` + `settings_path` ;
- `discovered_models` : liste dédupliquée des modèles découverts sur la flotte (`[{ "model": "...", "engines": ["claude"], "effective_class": "A", "unclassified": true }]`) ;
- `known_projects` : liste des `project_id` connus du registre et de l'historique récent ;
- `known_machines` : liste des `machine_id` connus ;
- `resolved_global` : valeurs effectives au niveau global avec la source de chaque clé (`"default"` ou `"instance"`).

### 2.2 `POST /api/settings/instance`
Met à jour de façon atomique (`0600`) une section globale de `InstanceSettings` :
- Corps accepté (union taguée par `section`) :
  - `section: "appearance"` -> `{ console_accent_color, project_identities, machine_identities }`
  - `section: "classes"` -> `{ classes, family_order }`
  - `section: "quotas_cache"` -> `{ scope: "global" | "project:<id>", patch: { ... }, reset_keys: [...] }`
  - `section: "guards_git"` -> `{ scope: "global" | "project:<id>", patch: { ... }, reset_keys: [...] }`
  - `section: "introspection_config"` -> `{ enabled, min_occurrences, llm_summarizer_model }`
- Réponse `200 OK` : même charge actualisée que `GET /api/settings/instance`.

### 2.3 `GET /api/introspection/24h` (et `POST /api/introspection/run`)
- Retourne le rapport déterministe des 24 dernières heures :
  - `window_hours`: `24`, `generated_at`, `llm_summary_status`: `"disabled" | "ok" | "skipped_empty" | "fallback_deterministic"`
  - `metrics_24h`: `{ total_tasks, hard_pinned_pct, cache_warm_eligible_hits_pct, guard_catches, revise_count, quota_refusals }`
  - `suggestions`: tableau (vide si rien n'atteint `>= min_occurrences`) d'objets `{ id, category, scope, title, occurrences, evidence_summary, llm_rationale, config_diff_preview, patch }`
  - `applied_history`: propositions appliquées avec leur suivi J+7 (`days_elapsed`, `before`, `current`, `can_revert`).

### 2.4 `POST /api/introspection/action`
- Corps : `{ "suggestion_id": "...", "action": "apply" | "ignore" | "ban_category" | "revert" }`
- Effet :
  - `apply` : applique atomiquement le patch dans `settings.json`, enregistre `previous_value` et `baseline_24h` dans `introspection-state.json` ;
  - `ignore` : masque cette suggestion pour le cycle courant ;
  - `ban_category` : ajoute la catégorie dans `banned_categories` ;
  - `revert` : restaure `previous_value` dans `settings.json` et marque `reverted_at`.
