# API & Protocol Contracts: 319-console-ui-activite-graphes (révisé)

## 1. Protocole daemon (`NativeDelegationRequest`, additif, non exposé en MCP)

Toutes les nouvelles variantes passent par `require_local_control_principal(&st, conn)` (`ConnectionRole::Client` + `control_client_actor` + `!conn_names.contains_key` + `ClientCapability::ControlStateV1`).

### 1.1 `NativeDelegationRequest::ActivityList`
```rust
ActivityList {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    state: Option<String>,    // "all" | "active" | "completed" | "failed" | "cancelled"
    #[serde(default, skip_serializing_if = "Option::is_none")]
    kind: Option<String>,     // "all" | "graph" | "task"
    #[serde(default, skip_serializing_if = "Option::is_none")]
    engine: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    project: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    limit: Option<u32>,       // défaut 40, borné [1, 100], appliqué APRÈS filtrage
    #[serde(default)]
    watermark_only: bool,     // true => lecture O(1) { status, watermark }
}
```

### 1.2 `NativeDelegationRequest::ActivityDetail`
```rust
ActivityDetail {
    kind: String, // "graph" | "task"
    id: String,
}
```
Refus possibles : `invalid_activity_kind`, `graph_not_found`, `task_not_found`, `human_principal_required`.

### 1.3 `NativeDelegationRequest::ActivityGraphCancel`
```rust
ActivityGraphCancel {
    graph_id: String,
}
```
- Phase 1 sous verrou : refuse tout graphe `state != "running"` avec `graph_not_active` ; passe les étapes non terminales en `cancelled` et collecte `tasks_to_cancel: Vec<String>`.
- Phase 2 hors verrou : annule chaque tâche via `cancel_task_for_graph`, compte `cancelled_tasks` et `cancel_errors`.
- Retourne la vue mise à jour du graphe avec `cancelled_tasks` et `cancel_errors`.

### 1.4 Annulation tâche unitaire
- Réutilise directement `WrapperToDaemon::DelegationCancel { version: 1, task_id, request_id }` (`daemon.rs:14048` / dispatch `:16966`).

---

## 2. Routes HTTP locales `bridget ui` (toutes protégées par `check_private_auth`)

Toutes les routes exigent `Host == 127.0.0.1:<port>`, cookie HttpOnly de session, TTL valide et en-tête `X-Bridget-Token` (`check_private_auth`). Les `POST` exigent en outre `Origin == http://127.0.0.1:<port>`.

### 2.1 `GET /api/activity`
Query params optionnels : `state`, `kind`, `engine`, `project`, `limit` (`1..=100`, défaut `40`).
- `200 OK` : `{ version: 1, status: "ok", now, watermark, summary, items }`.
- `503 Service Unavailable` (`daemon_unavailable`) si socket maître indisponible ; `501 Not Implemented` (`unsupported`) si maître ancien.

### 2.2 `GET /api/activity/watermark`
- `200 OK` : `{ version: 1, status: "ok", watermark: { boot_nonce, generation, active_graphs, active_tasks, token } }`.
- Interrogé toutes les 2 s par `apiRequest()` uniquement lorsque `activeView === "activity"` et `!document.hidden`.

### 2.3 `GET /api/activity/detail?kind=graph|task&id=<id>`
- Validation stricte : `kind` dans `{"graph", "task"}`, `id` non vide, `<= 128` car., caractères `[A-Za-z0-9_-]`.
- `200 OK` : détail complet + `timeline` reconstituée + `usage`.
- `400` (`invalid_request`), `404` (`graph_not_found` / `task_not_found`), `503` (`daemon_unavailable`).

### 2.4 `POST /api/activity/cancel`
Body JSON : `{ "kind": "graph" | "task", "id": "<id>" }`.
- Validation stricte : `kind` dans `{"graph", "task"}`, `id` valide (UUID canonique exigé pour `kind == "task"`).
- Si `kind == "task"` et la tâche appartient à un graphe (`graph_link != null`) -> `409 Conflict` (`code: "task_in_graph"`, `graph_id`, message invitant à annuler le graphe parent).
- Table de correspondance des refus vers HTTP :

| Refus daemon / contrôle | HTTP | Code JSON |
|-------------------------|------|-----------|
| Paramètre / ID invalide, `DelegationControlRefusal::InvalidRequest` | `400` | `invalid_request` |
| `human_principal_required`, `DelegationControlRefusal::HumanActorRequired` | `403` | `human_principal_required` |
| `graph_not_found`, `task_not_found`, `DelegationControlRefusal::TaskUnavailable` | `404` | `not_found` |
| `graph_not_active`, `task_in_graph` | `409` | `graph_not_active` / `task_in_graph` |
| Maître antérieur (variante inconnue) | `501` | `unsupported` |
| Socket indisponible, `DelegationControlRefusal::StoreUnavailable` | `503` | `daemon_unavailable` |
