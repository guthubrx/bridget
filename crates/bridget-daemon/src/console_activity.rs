//! Routes HTTP de la console locale Bridget pour la vue « Activité & Graphes » (Spec 319).
//!
//! - Lecture consolidée des graphes DAG et tâches unitaires via le canal authentifié de contrôle
//!   local (`cli::send_control_request`), zéro SQLite local, zéro jeton LLM.
//! - Sonde O(1) `/api/activity/watermark` appelée par `apiRequest()` (`X-Bridget-Token` + cookie).
//! - Annulation humaine sûre (`POST /api/activity/cancel`) avec garde `409 task_in_graph` sur
//!   les sous-tâches de graphe et réutilisation directe de `WrapperToDaemon::DelegationCancel`.

use crate::console_ui::{ConsoleState, check_private_auth, error_response, json_with_headers};
use axum::body::Bytes;
use axum::extract::{Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::Response;
use bridget_transport::protocol::{
    DaemonToWrapper, DelegationControlRefusal, NativeDelegationRequest, WrapperToDaemon,
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Arc;
use uuid::Uuid;

/// Abstraction testable pour l'accès aux opérations d'activité du daemon maître.
pub(crate) trait ActivityBackend: Send + Sync {
    fn call_native(&self, request: NativeDelegationRequest) -> Result<Value, BackendError>;
    fn cancel_standalone_task(
        &self,
        task_id: &str,
        request_id: &str,
    ) -> Result<Value, BackendError>;
}

#[derive(Debug, Clone)]
pub(crate) struct BackendError {
    pub status: StatusCode,
    pub code: &'static str,
    pub message: String,
}

impl BackendError {
    fn unavailable(msg: impl Into<String>) -> Self {
        Self {
            status: StatusCode::SERVICE_UNAVAILABLE,
            code: "daemon_unavailable",
            message: msg.into(),
        }
    }

    fn unsupported(msg: impl Into<String>) -> Self {
        Self {
            status: StatusCode::NOT_IMPLEMENTED,
            code: "unsupported",
            message: msg.into(),
        }
    }
}

struct DaemonActivityBackend;

impl ActivityBackend for DaemonActivityBackend {
    fn call_native(&self, request: NativeDelegationRequest) -> Result<Value, BackendError> {
        match crate::cli::send_control_request(WrapperToDaemon::NativeDelegation { request }) {
            Ok(DaemonToWrapper::NativeDelegationResult { result }) => Ok(result),
            Ok(DaemonToWrapper::Nack { reason, .. }) => {
                if reason.contains("unknown variant") || reason.contains("deserialize") {
                    Err(BackendError::unsupported(
                        "Le daemon maître tourne une version antérieure sans support Activité & Graphes.",
                    ))
                } else {
                    Err(BackendError::unavailable(reason))
                }
            }
            Ok(other) => Err(BackendError::unavailable(format!(
                "Réponse inattendue du daemon : {other:?}"
            ))),
            Err(err) => {
                if err.contains("unknown variant") {
                    Err(BackendError::unsupported(
                        "Le daemon maître tourne une version antérieure sans support Activité & Graphes.",
                    ))
                } else {
                    Err(BackendError::unavailable(format!(
                        "Daemon Bridget indisponible ({err}). Vérifiez `bridget status`."
                    )))
                }
            }
        }
    }

    fn cancel_standalone_task(
        &self,
        task_id: &str,
        request_id: &str,
    ) -> Result<Value, BackendError> {
        let req = WrapperToDaemon::DelegationCancel {
            version: 1,
            task_id: task_id.to_string(),
            request_id: request_id.to_string(),
        };
        match crate::cli::send_control_request(req) {
            Ok(DaemonToWrapper::DelegationOverview {
                items,
                total_active,
                halted,
                ..
            }) => Ok(json!({
                "status": "ok",
                "task": items.first().cloned().unwrap_or(Value::Null),
                "total_active": total_active,
                "halted": halted,
            })),
            Ok(DaemonToWrapper::DelegationControlRejected { reason }) => {
                let (status, code, msg) = map_delegation_refusal(reason);
                Err(BackendError {
                    status,
                    code,
                    message: msg.to_string(),
                })
            }
            Ok(other) => Err(BackendError::unavailable(format!(
                "Réponse inattendue lors de l'annulation : {other:?}"
            ))),
            Err(err) => Err(BackendError::unavailable(format!(
                "Daemon Bridget indisponible ({err}). Vérifiez `bridget status`."
            ))),
        }
    }
}

fn map_delegation_refusal(
    reason: DelegationControlRefusal,
) -> (StatusCode, &'static str, &'static str) {
    match reason {
        DelegationControlRefusal::InvalidRequest | DelegationControlRefusal::UnsupportedVersion => {
            (
                StatusCode::BAD_REQUEST,
                "invalid_request",
                "Identifiant ou requête d'annulation invalide.",
            )
        }
        DelegationControlRefusal::HumanActorRequired
        | DelegationControlRefusal::NegotiationRequired
        | DelegationControlRefusal::CapabilityNotNegotiated => (
            StatusCode::FORBIDDEN,
            "human_principal_required",
            "Opération réservée au contrôle local du principal humain.",
        ),
        DelegationControlRefusal::TaskUnavailable => (
            StatusCode::NOT_FOUND,
            "not_found",
            "Tâche introuvable ou indisponible.",
        ),
        DelegationControlRefusal::StoreUnavailable => (
            StatusCode::SERVICE_UNAVAILABLE,
            "daemon_unavailable",
            "Stockage des délégations temporairement indisponible.",
        ),
    }
}

fn resolve_backend(state: &ConsoleState) -> Arc<dyn ActivityBackend> {
    state
        .activity_backend_override()
        .unwrap_or_else(|| Arc::new(DaemonActivityBackend))
}

fn valid_activity_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

fn map_daemon_refusal(val: &Value) -> Response {
    let code = val
        .get("code")
        .and_then(Value::as_str)
        .unwrap_or("daemon_error");
    let msg = val
        .get("message")
        .and_then(Value::as_str)
        .unwrap_or("Requête refusée par le daemon.");
    let status = match code {
        "invalid_activity_kind" | "invalid_request" => StatusCode::BAD_REQUEST,
        "human_principal_required" => StatusCode::FORBIDDEN,
        "graph_not_found" | "task_not_found" | "not_found" => StatusCode::NOT_FOUND,
        "graph_not_active" | "task_in_graph" | "ambiguous_prefix" => StatusCode::CONFLICT,
        _ => StatusCode::BAD_GATEWAY,
    };
    error_response(status, code, msg, msg)
}

#[derive(Deserialize)]
pub(crate) struct ActivityListQuery {
    pub state: Option<String>,
    pub kind: Option<String>,
    pub engine: Option<String>,
    pub project: Option<String>,
    pub q: Option<String>,
    pub multi: Option<u8>,
    pub limit: Option<u32>,
}

#[derive(Deserialize)]
pub(crate) struct ActivityDetailQuery {
    pub kind: Option<String>,
    pub id: Option<String>,
}

#[derive(Deserialize)]
pub(crate) struct ActivityCardQuery {
    #[serde(rename = "ref")]
    pub reference: Option<String>,
    pub id: Option<String>,
    pub kind: Option<String>,
}

#[derive(Deserialize)]
pub(crate) struct ActivityCancelRequest {
    pub kind: String,
    pub id: String,
}

/// Nettoie un titre brut (ex. début de prompt « Tu es Aminata Diallo-Ferrec, membre... »)
/// en un titre métier court et lisible, sans appel LLM coûteux.
pub(crate) fn clean_activity_title(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    // Prend d'abord la première ligne non vide significative (hors séparateurs Markdown).
    let mut candidate = String::new();
    for line in trimmed.lines() {
        let l = line
            .trim()
            .trim_start_matches(['#', '-', '*', '>', '•'])
            .trim();
        if l.is_empty() || l.chars().all(|c| c == '-' || c == '=' || c == '_') {
            continue;
        }
        let lower = l.to_ascii_lowercase();
        // Ignore les lignes d'introduction de persona génériques si une ligne d'objectif suit.
        let is_persona = lower.starts_with("tu es ")
            || lower.starts_with("vous êtes ")
            || lower.starts_with("you are ")
            || lower.starts_with("act as ")
            || lower.starts_with("rôle :")
            || lower.starts_with("role:");
        if is_persona {
            if candidate.is_empty() {
                // Cherche après le premier point ou retour ligne une vraie action
                if let Some(idx) = l.find(". ") {
                    let rest = l[idx + 2..].trim();
                    if rest.len() >= 12 {
                        candidate = rest.to_string();
                        break;
                    }
                }
                candidate = l.to_string();
            }
            continue;
        }
        // Si la ligne commence par un préfixe d'objectif, on garde directement ce qui suit.
        for prefix in [
            "objectif :",
            "objectif:",
            "mission :",
            "mission:",
            "tâche :",
            "tâche:",
            "task:",
            "goal:",
            "sujet :",
            "sujet:",
        ] {
            if lower.starts_with(prefix) {
                let rest = l[prefix.len()..].trim();
                if !rest.is_empty() {
                    candidate = rest.to_string();
                    break;
                }
            }
        }
        if !candidate.is_empty()
            && !candidate.to_ascii_lowercase().starts_with("tu es ")
            && !candidate.to_ascii_lowercase().starts_with("you are ")
        {
            break;
        }
        candidate = l.to_string();
        break;
    }
    let clean = candidate
        .replace("**", "")
        .replace('`', "")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let mut out: String = clean.chars().take(110).collect();
    if clean.chars().count() > 110 {
        if let Some(sp) = out.rfind(' ')
            && sp > 60
        {
            out.truncate(sp);
        }
        out.push('…');
    }
    out
}

fn clean_title_in_object(obj: &mut serde_json::Map<String, Value>) {
    let Some(raw) = obj.get("title").and_then(Value::as_str).map(str::to_string) else {
        return;
    };
    let cleaned = clean_activity_title(&raw);
    if !cleaned.is_empty() && cleaned != raw {
        obj.entry("raw_title".to_string())
            .or_insert_with(|| Value::String(raw));
        obj.insert("title".to_string(), Value::String(cleaned));
    }
}

fn normalize_activity_payload_titles(val: &mut Value) {
    if let Some(items) = val.get_mut("items").and_then(Value::as_array_mut) {
        for item in items {
            if let Some(obj) = item.as_object_mut() {
                clean_title_in_object(obj);
            }
        }
    }
    if let Some(graph) = val.get_mut("graph").and_then(Value::as_object_mut) {
        clean_title_in_object(graph);
    }
    if let Some(task) = val.get_mut("task").and_then(Value::as_object_mut) {
        clean_title_in_object(task);
    }
}

pub(crate) async fn route_api_activity_list(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
    Query(query): Query<ActivityListQuery>,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, false) {
        return error_response(status, code, msg, &format!("Refusé : {msg}"));
    }
    let backend = resolve_backend(&state);
    let req = NativeDelegationRequest::ActivityList {
        state: query.state,
        kind: query.kind,
        engine: query.engine,
        project: query.project,
        query: query.q.map(|s| s.trim().chars().take(160).collect()),
        multi_only: query.multi.unwrap_or(0) != 0,
        limit: query.limit.map(|l| l.clamp(1, 100)),
        watermark_only: false,
    };
    match tokio::task::spawn_blocking(move || backend.call_native(req)).await {
        Ok(Ok(mut val)) => {
            if val.get("status").and_then(Value::as_str) == Some("ok") {
                normalize_activity_payload_titles(&mut val);
                json_with_headers(StatusCode::OK, val)
            } else {
                map_daemon_refusal(&val)
            }
        }
        Ok(Err(err)) => error_response(err.status, err.code, &err.message, &err.message),
        Err(err) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "activity_join_error",
            &err.to_string(),
            "Lecture de l'activité interrompue.",
        ),
    }
}

pub(crate) async fn route_api_activity_watermark(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, false) {
        return error_response(status, code, msg, &format!("Refusé : {msg}"));
    }
    let backend = resolve_backend(&state);
    let req = NativeDelegationRequest::ActivityList {
        state: None,
        kind: None,
        engine: None,
        project: None,
        query: None,
        multi_only: false,
        limit: None,
        watermark_only: true,
    };
    match tokio::task::spawn_blocking(move || backend.call_native(req)).await {
        Ok(Ok(mut val)) => {
            if val.get("status").and_then(Value::as_str) == Some("ok") {
                normalize_activity_payload_titles(&mut val);
                json_with_headers(StatusCode::OK, val)
            } else {
                map_daemon_refusal(&val)
            }
        }
        Ok(Err(err)) => error_response(err.status, err.code, &err.message, &err.message),
        Err(err) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "activity_join_error",
            &err.to_string(),
            "Sonde d'activité interrompue.",
        ),
    }
}

pub(crate) async fn route_api_activity_detail(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
    Query(query): Query<ActivityDetailQuery>,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, false) {
        return error_response(status, code, msg, &format!("Refusé : {msg}"));
    }
    let kind = query
        .kind
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("auto")
        .to_string();
    let id = query.id.unwrap_or_default().trim().to_string();
    if !matches!(kind.as_str(), "graph" | "task" | "auto") || !valid_activity_id(&id) {
        return error_response(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "Paramètres kind (graph|task|auto) et id valides requis.",
            "Paramètres invalides.",
        );
    }
    let backend = resolve_backend(&state);
    let req = NativeDelegationRequest::ActivityDetail { kind, id };
    match tokio::task::spawn_blocking(move || backend.call_native(req)).await {
        Ok(Ok(mut val)) => {
            if val.get("status").and_then(Value::as_str) == Some("ok") {
                normalize_activity_payload_titles(&mut val);
                json_with_headers(StatusCode::OK, val)
            } else {
                map_daemon_refusal(&val)
            }
        }
        Ok(Err(err)) => error_response(err.status, err.code, &err.message, &err.message),
        Err(err) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "activity_join_error",
            &err.to_string(),
            "Lecture du détail interrompue.",
        ),
    }
}

pub(crate) async fn route_api_activity_cancel(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
    raw_body: Bytes,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, true) {
        return error_response(status, code, msg, &format!("Refusé : {msg}"));
    }
    let body: ActivityCancelRequest = match serde_json::from_slice(&raw_body) {
        Ok(b) => b,
        Err(_) => {
            return error_response(
                StatusCode::BAD_REQUEST,
                "invalid_request",
                "Corps JSON invalide pour l'annulation.",
                "Corps JSON invalide.",
            );
        }
    };
    let kind = body.kind.trim().to_string();
    let id = body.id.trim().to_string();
    if !matches!(kind.as_str(), "graph" | "task") || !valid_activity_id(&id) {
        return error_response(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "kind (graph|task) et id valides requis.",
            "Demande d'annulation invalide.",
        );
    }
    if kind == "task" && crate::threads::canonical_uuid(&id).as_deref() != Some(id.as_str()) {
        return error_response(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "L'identifiant d'une tâche doit être un UUID canonique.",
            "Identifiant de tâche invalide.",
        );
    }
    let backend = resolve_backend(&state);
    let res = tokio::task::spawn_blocking(move || -> Result<Value, BackendError> {
        if kind == "graph" {
            let val = backend.call_native(NativeDelegationRequest::ActivityGraphCancel {
                graph_id: id.clone(),
            })?;
            return Ok(json!({
                "status": val.get("status").and_then(Value::as_str).unwrap_or("refused"),
                "code": val.get("code"),
                "message": val.get("message"),
                "kind": "graph",
                "id": id,
                "result": val,
            }));
        }
        // Garde P1-6 : refuser l'annulation directe d'une sous-tâche appartenant à un graphe
        // afin d'éviter un basculement involontaire sur un Plan B ou une relance de boucle.
        let detail = backend.call_native(NativeDelegationRequest::ActivityDetail {
            kind: "task".to_string(),
            id: id.clone(),
        })?;
        if detail.get("status").and_then(Value::as_str) != Some("ok") {
            return Ok(detail);
        }
        if let Some(graph_id) = detail
            .pointer("/task/graph_link/graph_id")
            .and_then(Value::as_str)
        {
            return Ok(json!({
                "status": "refused",
                "code": "task_in_graph",
                "graph_id": graph_id,
                "message": format!(
                    "Cette tâche appartient au graphe {graph_id}. Annulez le graphe parent pour arrêter l'exécution proprement sans déclencher de branche de repli."
                ),
            }));
        }
        let req_id = format!("console-cancel-{}", Uuid::new_v4().simple());
        let val = backend.cancel_standalone_task(&id, &req_id)?;
        Ok(json!({
            "status": "ok",
            "kind": "task",
            "id": id,
            "result": val,
        }))
    })
    .await;

    match res {
        Ok(Ok(val)) => {
            if val.get("status").and_then(Value::as_str) == Some("ok") {
                json_with_headers(StatusCode::OK, val)
            } else {
                map_daemon_refusal(&val)
            }
        }
        Ok(Err(err)) => error_response(err.status, err.code, &err.message, &err.message),
        Err(err) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "activity_join_error",
            &err.to_string(),
            "Annulation interrompue.",
        ),
    }
}

fn short_activity_id(kind: &str, full_id: &str) -> String {
    if kind == "graph" {
        if let Some(hex) = full_id.strip_prefix("graph-") {
            return format!("graph-{}", hex.chars().take(8).collect::<String>());
        }
        return full_id.chars().take(14).collect();
    }
    full_id.chars().take(8).collect()
}

fn build_activity_card(detail: &Value, origin: &str) -> Option<Value> {
    let kind = detail.get("kind").and_then(Value::as_str)?;
    let now_secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    match kind {
        "graph" => {
            let g = detail.get("graph")?;
            let id = g.get("graph_id").and_then(Value::as_str)?;
            let steps = g
                .get("steps")
                .and_then(Value::as_array)
                .map(Vec::as_slice)
                .unwrap_or(&[]);
            let step_states: Vec<Value> = steps
                .iter()
                .map(|s| {
                    json!({
                        "step_id": s.get("step_id").and_then(Value::as_str).unwrap_or(""),
                        "state": s.get("state").and_then(Value::as_str).unwrap_or("unknown"),
                        "engine": s.get("engine").and_then(Value::as_str),
                        "machine_id": s.get("machine_id").and_then(Value::as_str),
                    })
                })
                .collect();
            let focus_step = steps
                .iter()
                .find(|s| {
                    matches!(
                        s.get("state").and_then(Value::as_str),
                        Some("running" | "launching")
                    )
                })
                .or_else(|| {
                    steps
                        .iter()
                        .find(|s| s.get("state").and_then(Value::as_str) == Some("failed"))
                })
                .or_else(|| steps.last());
            let active_step = focus_step.map(|s| {
                let conv = s.get("convergence");
                let iters = conv
                    .and_then(|c| c.get("iterations"))
                    .and_then(Value::as_array);
                let last_iter = iters.and_then(|arr| arr.last());
                json!({
                    "step_id": s.get("step_id").and_then(Value::as_str).unwrap_or(""),
                    "state": s.get("state").and_then(Value::as_str).unwrap_or(""),
                    "engine": s.get("engine").and_then(Value::as_str),
                    "model": s.get("model").and_then(Value::as_str),
                    "machine_id": s.get("machine_id").and_then(Value::as_str),
                    "iteration": conv.and_then(|c| c.get("current_iteration")).and_then(Value::as_u64),
                    "max_iterations": conv.and_then(|c| c.get("total_max_iterations").or_else(|| c.get("max_iterations"))).and_then(Value::as_u64),
                    "phase": conv.and_then(|c| c.get("phase")).and_then(Value::as_str),
                    "last_gate_passed": last_iter.and_then(|i| i.get("gate_passed")).and_then(Value::as_bool),
                    "last_verdict": last_iter.and_then(|i| i.get("verdict")).and_then(Value::as_str),
                    "error": s.get("error").and_then(Value::as_str).map(|e| e.chars().take(180).collect::<String>()),
                })
            });
            let created_at = g.get("created_at").and_then(Value::as_i64);
            let finished_at = g.get("finished_at").and_then(Value::as_i64);
            let is_active = g.get("is_active").and_then(Value::as_bool).unwrap_or(false);
            let duration_secs = created_at.map(|s| {
                let end = finished_at.unwrap_or(if is_active { now_secs } else { s });
                (end - s).max(0)
            });
            let counts = g.get("counts").cloned().unwrap_or_else(|| json!({}));
            let usage = g.get("usage");
            Some(json!({
                "status": "ok",
                "kind": "graph",
                "id": id,
                "short_id": short_activity_id("graph", id),
                "title": g.get("title").and_then(Value::as_str).filter(|s| !s.is_empty()).unwrap_or(id),
                "state": g.get("state").and_then(Value::as_str).unwrap_or("unknown"),
                "is_active": is_active,
                "project": g.get("project").and_then(Value::as_str),
                "counts": counts,
                "steps_total": steps.len(),
                "step_states": step_states,
                "active_step": active_step,
                "duration_secs": duration_secs,
                "tokens_total": usage.and_then(|u| u.get("total_tokens")).and_then(Value::as_u64).unwrap_or(0),
                "estimated_cost_usd": usage.and_then(|u| u.get("estimated_cost_usd")).and_then(Value::as_f64),
                "console_url": format!("{origin}/?view=activity&graph={id}"),
                "drawer_url": format!("{origin}/?view=activity&graph={id}&embed=drawer"),
            }))
        }
        "task" => {
            let t = detail.get("task")?;
            let id = t.get("task_id").and_then(Value::as_str)?;
            let created_at = t
                .get("started_at")
                .and_then(Value::as_i64)
                .or_else(|| t.get("created_at").and_then(Value::as_i64));
            let completed_at = t.get("completed_at").and_then(Value::as_i64);
            let is_active = t.get("is_active").and_then(Value::as_bool).unwrap_or(false);
            let duration_secs = created_at.map(|s| {
                let end = completed_at.unwrap_or(if is_active { now_secs } else { s });
                (end - s).max(0)
            });
            let usage = t.get("usage");
            let graph_id = t.pointer("/graph_link/graph_id").and_then(Value::as_str);
            let console_url = match graph_id {
                Some(gid) => format!("{origin}/?view=activity&graph={gid}"),
                None => format!("{origin}/?view=activity&task={id}"),
            };
            let drawer_url = match graph_id {
                Some(gid) => format!("{origin}/?view=activity&graph={gid}&embed=drawer"),
                None => format!("{origin}/?view=activity&task={id}&embed=drawer"),
            };
            Some(json!({
                "status": "ok",
                "kind": "task",
                "id": id,
                "short_id": short_activity_id("task", id),
                "title": t.get("title").and_then(Value::as_str).filter(|s| !s.is_empty()).unwrap_or(id),
                "state": t.get("state").and_then(Value::as_str).unwrap_or("unknown"),
                "phase_label": t.get("phase_label").and_then(Value::as_str),
                "is_active": is_active,
                "project": t.get("project").and_then(Value::as_str),
                "engine": t.get("engine").and_then(Value::as_str),
                "model": t.get("model").and_then(Value::as_str),
                "machine_id": t.get("machine_id").and_then(Value::as_str),
                "posture": t.get("posture").and_then(Value::as_str),
                "rounds": t.get("rounds").and_then(Value::as_u64),
                "graph_link": t.get("graph_link").cloned().unwrap_or(Value::Null),
                "error": t.get("error").and_then(Value::as_str).map(|e| e.chars().take(180).collect::<String>()),
                "duration_secs": duration_secs,
                "tokens_total": usage.and_then(|u| u.get("total_tokens")).and_then(Value::as_u64).unwrap_or(0),
                "estimated_cost_usd": usage.and_then(|u| u.get("estimated_cost_usd")).and_then(Value::as_f64),
                "console_url": console_url,
                "drawer_url": drawer_url,
            }))
        }
        _ => None,
    }
}

/// Carte d'aperçu compacte (< 2 Kio) pour infobulle/pastille temps réel (`GET /api/activity/card?ref=...`).
pub(crate) async fn route_api_activity_card(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
    Query(query): Query<ActivityCardQuery>,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, false) {
        return error_response(status, code, msg, &format!("Refusé : {msg}"));
    }
    let raw_ref = query
        .reference
        .or(query.id)
        .unwrap_or_default()
        .trim()
        .to_string();
    let kind = query
        .kind
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("auto")
        .to_string();
    if !matches!(kind.as_str(), "graph" | "task" | "auto") || !valid_activity_id(&raw_ref) {
        return error_response(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "Paramètre ref valide requis (ID ou préfixe).",
            "Référence invalide.",
        );
    }
    let backend = resolve_backend(&state);
    let origin = state.expected_origin_ref().to_string();
    let req = NativeDelegationRequest::ActivityDetail { kind, id: raw_ref };
    match tokio::task::spawn_blocking(move || backend.call_native(req)).await {
        Ok(Ok(val)) => {
            if val.get("status").and_then(Value::as_str) == Some("ok") {
                match build_activity_card(&val, &origin) {
                    Some(card) => json_with_headers(StatusCode::OK, card),
                    None => error_response(
                        StatusCode::BAD_GATEWAY,
                        "invalid_activity_payload",
                        "Réponse d'activité incomplète.",
                        "Carte indisponible.",
                    ),
                }
            } else {
                map_daemon_refusal(&val)
            }
        }
        Ok(Err(err)) => error_response(err.status, err.code, &err.message, &err.message),
        Err(err) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "activity_join_error",
            &err.to_string(),
            "Lecture de la carte interrompue.",
        ),
    }
}

/// Lit l'etat reel du pont Kairn sur le daemon maitre (repli local si indisponible).
pub(crate) fn fetch_daemon_kairn_bridge_status(
    state: &ConsoleState,
) -> crate::kairn_bridge::KairnBridgeStatus {
    let backend = resolve_backend(state);
    let req = NativeDelegationRequest::KairnBridge(
        bridget_transport::protocol::KairnBridgeAction::Status,
    );
    if let Ok(val) = backend.call_native(req)
        && val.get("status").and_then(Value::as_str) == Some("ok")
        && let Some(kb) = val.get("kairn_bridge")
        && let Ok(parsed) =
            serde_json::from_value::<crate::kairn_bridge::KairnBridgeStatus>(kb.clone())
    {
        return parsed;
    }
    crate::kairn_bridge::bridge_status_nonblocking()
}

/// Appelle une operation de pilotage du pont Kairn sur le daemon maitre.
pub(crate) fn call_daemon_kairn_bridge(
    state: &ConsoleState,
    action: bridget_transport::protocol::KairnBridgeAction,
) -> Result<Value, BackendError> {
    resolve_backend(state).call_native(NativeDelegationRequest::KairnBridge(action))
}

#[derive(Debug, Deserialize)]
pub(crate) struct KairnCostsQuery {
    #[serde(default)]
    window_days: Option<u32>,
    #[serde(default)]
    project: Option<String>,
}

/// Route console `GET /api/kairn/costs` (Spec 324) : couts reels Bridget agreges par lot Kairn.
/// Ne bloque jamais si Kairn est absent ou hors ligne ; repli propre `items: []` si le daemon ne repond pas.
pub(crate) async fn route_api_kairn_costs(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
    Query(query): Query<KairnCostsQuery>,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, false) {
        return error_response(status, code, msg, &format!("Refusé : {msg}"));
    }
    let window = query.window_days.unwrap_or(90).clamp(1, 365);
    let project = query
        .project
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let state_for_bridge = state.clone();
    let backend = resolve_backend(&state);
    let req = NativeDelegationRequest::GraphMetrics {
        project,
        window_days: Some(window),
        compare: None,
    };
    let (bridge, taxo, items, degraded, degraded_reason) =
        match tokio::task::spawn_blocking(move || {
            let bridge = fetch_daemon_kairn_bridge_status(&state_for_bridge);
            let taxo = crate::kairn_bridge::taxonomy_snapshot_nonblocking();
            match backend.call_native(req) {
                Ok(val) if val.get("status").and_then(Value::as_str) == Some("ok") => {
                    let report = val.get("report").unwrap_or(&val);
                    let items = report
                        .get("by_roadmap_item")
                        .and_then(Value::as_array)
                        .cloned()
                        .unwrap_or_default();
                    (bridge, taxo, items, false, None)
                }
                Ok(val) => (
                    bridge,
                    taxo,
                    Vec::new(),
                    true,
                    val.get("error").and_then(Value::as_str).map(str::to_string),
                ),
                Err(err) => (bridge, taxo, Vec::new(), true, Some(err.code.to_string())),
            }
        })
        .await
        {
            Ok(res) => res,
            Err(_) => (
                crate::kairn_bridge::bridge_status_nonblocking(),
                crate::kairn_bridge::taxonomy_snapshot_nonblocking(),
                Vec::new(),
                true,
                Some("kairn_costs_join_error".into()),
            ),
        };
    json_with_headers(
        StatusCode::OK,
        json!({
            "version": 1,
            "kairn_configured": bridge.configured,
            "base_url": bridge.base_url,
            "window_days": window,
            "degraded": degraded,
            "degraded_reason": degraded_reason,
            "bridge": bridge,
            "taxonomy": taxo,
            "items": items,
        }),
    )
}

#[derive(Debug, Deserialize)]
pub(crate) struct UsageAnalyticsQuery {
    #[serde(default)]
    window_days: Option<u32>,
}

/// Route console `GET /api/usage/analytics` (Spec 325) : couts, jetons, economies de cache
/// et series journalieres agreges depuis `usage_samples` sur le maitre.
pub(crate) async fn route_api_usage_analytics(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
    Query(query): Query<UsageAnalyticsQuery>,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, false) {
        return error_response(status, code, msg, &format!("Refusé : {msg}"));
    }
    let window = match query.window_days.unwrap_or(30) {
        1 => 1,
        7 => 7,
        30 => 30,
        90 => 90,
        other => other.clamp(1, 365),
    };
    let state_for_bridge = state.clone();
    let backend = resolve_backend(&state);
    let req = NativeDelegationRequest::GraphMetrics {
        project: None,
        window_days: Some(window),
        compare: None,
    };
    let (bridge, analytics, by_roadmap_item, degraded, degraded_reason) =
        match tokio::task::spawn_blocking(move || {
            let bridge = fetch_daemon_kairn_bridge_status(&state_for_bridge);
            match backend.call_native(req) {
                Ok(val) if val.get("status").and_then(Value::as_str) == Some("ok") => {
                    let report = val.get("report").unwrap_or(&val);
                    let analytics = report
                        .get("usage_analytics")
                        .cloned()
                        .unwrap_or(Value::Null);
                    let roadmap_items = report
                        .get("by_roadmap_item")
                        .and_then(Value::as_array)
                        .cloned()
                        .unwrap_or_default();
                    (bridge, analytics, roadmap_items, false, None)
                }
                Ok(val) => (
                    bridge,
                    Value::Null,
                    Vec::new(),
                    true,
                    val.get("error").and_then(Value::as_str).map(str::to_string),
                ),
                Err(err) => (
                    bridge,
                    Value::Null,
                    Vec::new(),
                    true,
                    Some(err.code.to_string()),
                ),
            }
        })
        .await
        {
            Ok(res) => res,
            Err(_) => (
                crate::kairn_bridge::bridge_status_nonblocking(),
                Value::Null,
                Vec::new(),
                true,
                Some("usage_analytics_join_error".into()),
            ),
        };
    json_with_headers(
        StatusCode::OK,
        json!({
            "version": 1,
            "window_days": window,
            "degraded": degraded,
            "degraded_reason": degraded_reason,
            "kairn_configured": bridge.configured,
            "base_url": bridge.base_url,
            "analytics": analytics,
            "by_roadmap_item": by_roadmap_item,
        }),
    )
}
