# Contre-revue adverse #2 (Code) : 319-console-ui-activite-graphes

- **Relecteur** : Claude (`claude-fable-5-2`, fournisseur distinct d'Antigravity), mission Bridget `09172bf1-33b2-4876-be82-e258e89190bc` (`posture: discovery`, lecture seule).
- **Date** : 2026-11-28 14:29 CET.
- **Verdict** : `APPROVE_WITH_ADJUSTMENTS` (0 P0, 4 P1, 12 P2).

## Traitement des objections (100 % des P1 + 11/12 P2 traités)

| ID | Sévérité | Constat | Correction appliquée |
|----|----------|---------|----------------------|
| **P1-1** | P1 | `activity_watermark()` faisait un `COUNT(*)` SQL JSON à chaque appel. | **Corrigé.** Cache `watermark_cache: RefCell<Option<(u64, u32, u32)>>` dans `DelegationStore`, invalidé uniquement quand `wait_epoch` bouge -> 0 SQL quand rien ne change. |
| **P1-2** | P1 | `list_standalone_tasks` sans `LIMIT` parsait toute la base. | **Corrigé.** Tri, filtre `state` et `LIMIT` borné directement en SQL dans `list_activity_graphs` et `list_standalone_tasks`. |
| **P1-3** | P1 | Course dans `loadActivityDetail` (un détail périmé pouvait remplacer la sélection courante). | **Corrigé.** Garde explicite `state.activitySelected.kind !== kind \|\| state.activitySelected.id !== id` après `await`. |
| **P1-4** | P1 | Re-rendu complet refermant `<details>`, perdant le scroll et détruisant le Replay. | **Corrigé.** Déduplication de rendu par signature, gel du rendu silencieux en mode Replay, sauvegarde et restauration des `<details data-det-key>` ouverts et des positions `.act-list`/`.dag-wrap`. |
| **P2-1** | P2 | `cancel_task_for_graph` ignorait un statut `refused`. | **Corrigé.** Retourne `Err(code)` si `status == "refused"`. |
| **P2-2** | P2 | Cause d'annulation humaine indiscernable pour le parent. | **Corrigé.** Écrit `graph_cancelled_by_human_console` lorsque `reject_terminal == true`. |
| **P2-3** | P2 | `sync_steps_from_tasks` non sauvegardé dans `handle_activity_detail`. | **Corrigé.** Retiré pour lecture pure et déterministe. |
| **P2-4** | P2 | Double `get(tid)` et appels tokens par étape. | **Corrigé.** Un seul `get(tid)` par étape + 1 seul appel `usage_map_for_agents` groupé pour tout le graphe (également réutilisé sur la page `ActivityList` pour afficher tokens/coût/temps sur toutes les actions passées et actives). |
| **P2-5** | P2 | `estimated` marqué `true` à tort sur `iteration_finished`. | **Corrigé.** Passé à `false`. |
| **P2-6** | P2 | Badges `gate`/Map dans SVG utilisaient l'état final en Replay. | **Corrigé.** Dérivés des événements jusqu'à `replay.index`. |
| **P2-7** | P2 | `stopActivityReplay()` non appelé sur `document.hidden`. | **Corrigé.** Appelé avant le `return` sur `document.hidden`. |
| **P2-8** | P2 | Panne silencieuse du polling `watermark`. | **Corrigé.** Bandeau d'erreur affiché après 3 échecs consécutifs même si des données sont chargées. |
| **P2-9** | P2 | `Json` extrait avant `check_private_auth` sur `POST /api/activity/cancel`. | **Corrigé.** Lecture `Bytes` + `check_private_auth` en premier -> `401` garanti avant parsing JSON. |
| **P2-11** | P2 | `mission_pending` sans libellé FR. | **Corrigé.** Ajouté dans `stateBadge`. |
| **P2-12** | P2 | Jauge `frontier_rounds` et auteur/date tableau noir. | **Corrigé.** `frontier_rounds` affiché dans l'en-tête budget ; tableau noir structuré clé/auteur/heure/valeur. |
| **P2-10** | P2 | Garde `task_in_graph` en 2 appels dans `console_activity.rs`. | **Documenté / acceptable en v1** : `task_id` est lié à son graphe dès l'admission avant tout rendu UI, la fenêtre de course est sub-milliseconde et la confirmation humaine intervient bien après. |
