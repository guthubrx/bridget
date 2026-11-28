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
        DelegationControlRefusal::InvalidRequest | DelegationControlRefusal::UnsupportedVersion => (
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "Identifiant ou requête d'annulation invalide.",
        ),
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
        "graph_not_active" | "task_in_graph" => StatusCode::CONFLICT,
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
pub(crate) struct ActivityCancelRequest {
    pub kind: String,
    pub id: String,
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
    let kind = query.kind.unwrap_or_default();
    let id = query.id.unwrap_or_default();
    if !matches!(kind.as_str(), "graph" | "task") || !valid_activity_id(&id) {
        return error_response(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "Paramètres kind (graph|task) et id valides requis.",
            "Paramètres invalides.",
        );
    }
    let backend = resolve_backend(&state);
    let req = NativeDelegationRequest::ActivityDetail { kind, id };
    match tokio::task::spawn_blocking(move || backend.call_native(req)).await {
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
