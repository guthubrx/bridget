# Data Model : Spec 323

## 1. Type partage `RoadmapRef` (`crates/bridget-transport/src/protocol.rs`)

```rust
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RoadmapRef {
    pub project_id: String,
    pub item_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
}
```

### Regles de validation (`RoadmapRef::validate`)
- `project_id` : `1..=64` octets, ASCII `[A-Za-z0-9._-]`.
- `item_id` : `1..=128` octets, ASCII `[A-Za-z0-9._-]`.
- `url` (si `Some`) : `1..=512` octets, aucun espace ni caractere de controle (`b > 0x20 && b != 0x7f`), prefixe strict `https://` ou `http://127.0.0.1` ou `http://localhost`.

## 2. Extension des structures existantes (additives, `skip_serializing_if = "Option::is_none"`)

- `bridget_transport::protocol::AutoDelegateV2.roadmap_ref: Option<RoadmapRef>`
- `bridget_transport::protocol::DelegateGraphRequest.roadmap_ref: Option<RoadmapRef>`
- `bridget_transport::protocol::DelegateGraphStep.roadmap_ref: Option<RoadmapRef>`
- `bridget_daemon::delegation::Task.roadmap_ref: Option<RoadmapRef>`
- `bridget_daemon::delegation::NativeGraphRecord.roadmap_ref: Option<RoadmapRef>`
- `bridget_daemon::delegation::NativeGraphStepRecord.roadmap_ref: Option<RoadmapRef>`

## 3. Extension SQLite `convergence_metrics_raw`

Colonnes ajoutees par migration idempotente dans `crates/bridget-daemon/src/convergence_metrics.rs` :
- `roadmap_project TEXT NOT NULL DEFAULT ''`
- `roadmap_item TEXT NOT NULL DEFAULT ''`

## 4. Payload ferme `KairnPresenceEvent` (`crates/bridget-daemon/src/kairn_bridge.rs`)

```rust
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct KairnPresenceEvent {
    pub project_id: String,
    pub item_id: String,
    pub state: &'static str, // "starting" | "running" | "converging" | "idle" | "finished"
    #[serde(skip_serializing_if = "Option::is_none")]
    pub phase: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub iteration: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_iterations: Option<u32>,
    pub agent_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub graph_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub task_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub console_url: Option<String>,
    pub observed_at: i64,
}
```

## 5. Cache lecture seule `KairnTaxonomySnapshot` (`crates/bridget-daemon/src/kairn_bridge.rs`)

```rust
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct KairnTaxonomySnapshot {
    pub status: String, // "ready" | "stale" | "unavailable" | "disabled"
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fetched_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub taxonomy: Option<serde_json::Value>,
}
```
