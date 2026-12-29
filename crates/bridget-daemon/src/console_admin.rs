//! Routes d'administration de la console locale Bridget :
//! - Paramètres (`automanaged`, synchronisation flotte, politique de routage gardée)
//! - Machines (inventaire multi-hôtes, ajout/édition `~/.ssh/config`, réparations ciblées)
//! - Déploiement / mise à jour contrôlée des 5 clients CLI officiels
//!   (`claude`, `codex`, `antigravity`, `cursor`, `gemini`).

use crate::accounts_connect::{load_fleet_connections_with_machines, valid_machine_id};
use crate::console_ui::{
    ConsoleState, check_private_auth, error_response, json_with_headers, resolve_registry_authority,
};
use crate::registry::AgentRegistry;
use axum::extract::{Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{Json, Response};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::os::fd::AsRawFd;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

const SSH_CONNECT_TIMEOUT: &str = "4";
const PROBE_TIMEOUT_SECS: u64 = 20;
const INSTALL_TIMEOUT_SECS: u64 = 240;
const CLI_LATEST_CACHE_TTL_SECS: u64 = 900;
const MAX_DEPLOY_LOG_BYTES: usize = 256 * 1024;
const MIN_INTERVAL_SECS: u64 = 900;
const MAX_INTERVAL_SECS: u64 = 604_800;
const PREVIEW_TTL: Duration = Duration::from_secs(300);

pub(crate) struct DeployJob {
    pub owner_session_id: String,
    pub machine_id: String,
    pub label: String,
    pub update_mode: bool,
    pub login_hint: String,
    pub started_at: Instant,
    pub step_index: u8,
    pub step_label: String,
    pub log: String,
    pub last_stdout_line: String,
    pub running: bool,
    pub exit_code: Option<i32>,
    pub child: Arc<Mutex<Option<Child>>>,
}

#[derive(Deserialize)]
pub(crate) struct DeployPollQuery {
    pub job: Option<String>,
    pub offset: Option<usize>,
}

#[derive(Deserialize)]
pub(crate) struct DeployCancelRequest {
    pub job_id: String,
}

#[derive(Debug, Clone)]
pub(crate) struct BoundRoutingPreview {
    pub session_id: String,
    pub registry_path: PathBuf,
    pub expected_sha256: String,
    pub mutation: RoutingMutation,
    pub expires_at: Instant,
}

#[allow(clippy::enum_variant_names)]
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub(crate) enum RoutingMutation {
    SetGlobalEnabled {
        enabled: bool,
    },
    SetMachineEnabled {
        machine_id: String,
        enabled: bool,
    },
    SetMachineCapacity {
        machine_id: String,
        capacity: u32,
    },
    SetConnectionEnabled {
        connection_id: String,
        enabled: bool,
    },
}

#[derive(Deserialize)]
pub(crate) struct AutomanagedUpdateRequest {
    pub cli_updates: Option<bool>,
    pub model_sync: Option<bool>,
    pub interval_secs: Option<u64>,
    #[serde(default = "default_true")]
    pub propagate_remotes: bool,
}

#[derive(Deserialize)]
pub(crate) struct SyncFleetRequest {
    #[serde(default = "default_true")]
    pub cli: bool,
    #[serde(default = "default_true")]
    pub models: bool,
}

#[derive(Deserialize)]
pub(crate) struct RoutingApplyRequest {
    pub preview_id: String,
}

#[derive(Deserialize)]
pub(crate) struct KairnBridgeSaveRequest {
    pub base_url: String,
    #[serde(default)]
    pub token: Option<String>,
}

#[derive(Deserialize)]
pub(crate) struct KairnBridgeTestRequest {
    #[serde(default)]
    pub base_url: Option<String>,
    #[serde(default)]
    pub token: Option<String>,
}

#[derive(Deserialize)]
pub(crate) struct SshAddRequest {
    pub alias: String,
    pub hostname: String,
    pub user: String,
    #[serde(default = "default_port")]
    pub port: u16,
    #[serde(default = "default_true")]
    pub ipv4_only: bool,
    #[serde(default = "default_true")]
    pub accept_host_key: bool,
}

#[derive(Deserialize)]
pub(crate) struct MachineRepairRequest {
    pub machine_id: String,
    pub action: String,
}

#[derive(Deserialize)]
pub(crate) struct ClientDeployRequest {
    pub machine_id: String,
    pub client_id: String,
    #[serde(default)]
    pub mode: String, // "install" ou "update"
}

fn default_true() -> bool {
    true
}
fn default_port() -> u16 {
    22
}

#[derive(Debug, Clone, Serialize)]
pub(crate) struct CliCatalogItem {
    pub id: &'static str,
    pub label: &'static str,
    pub binary: &'static str,
    pub install_summary: &'static str,
    pub update_summary: &'static str,
    pub login_hint: &'static str,
}

pub(crate) const CLI_CATALOG: &[CliCatalogItem] = &[
    CliCatalogItem {
        id: "claude",
        label: "Claude Code",
        binary: "claude",
        install_summary: "Installateur officiel https://claude.ai/install.sh (bash)",
        update_summary: "claude update",
        login_hint: "claude auth login",
    },
    CliCatalogItem {
        id: "codex",
        label: "Codex",
        binary: "codex",
        install_summary: "Installateur officiel https://chatgpt.com/codex/install.sh (sh)",
        update_summary: "codex update (ou brew upgrade --cask codex sur macOS Homebrew)",
        login_hint: "codex login",
    },
    CliCatalogItem {
        id: "antigravity",
        label: "Antigravity",
        binary: "agy",
        install_summary: "Installateur officiel https://antigravity.google/cli/install.sh (sh)",
        update_summary: "agy update",
        login_hint: "agy acp --login",
    },
    CliCatalogItem {
        id: "cursor",
        label: "Cursor CLI",
        binary: "cursor-agent",
        install_summary: "Installateur officiel https://cursor.com/install (bash)",
        update_summary: "Ré-exécution officielle https://cursor.com/install",
        login_hint: "cursor-agent login",
    },
    CliCatalogItem {
        id: "gemini",
        label: "Gemini CLI",
        binary: "gemini",
        install_summary: "npm install --global --prefix \"$HOME/.local\" @google/gemini-cli (Node >= 20)",
        update_summary: "npm install --global --prefix \"$HOME/.local\" @google/gemini-cli@latest",
        login_hint: "gemini",
    },
];

pub(crate) fn catalog_item(client_id: &str) -> Option<&'static CliCatalogItem> {
    CLI_CATALOG.iter().find(|c| c.id == client_id)
}

fn sha256_hex(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn wait_child_bounded(child: Child, timeout_secs: u64) -> Result<std::process::Output, String> {
    crate::accounts_connect::wait_child_output_bounded(child, None, timeout_secs)
        .map_err(|e| e.to_string())
}

fn local_machine_name() -> String {
    let host = crate::build_info::local_host();
    if host.is_empty() {
        "local".to_string()
    } else {
        host
    }
}

pub(crate) fn valid_ssh_hostname(host: &str) -> bool {
    !host.is_empty()
        && host.len() <= 253
        && !host.starts_with('-')
        && host
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b".-_:".contains(&b))
}

pub(crate) fn valid_ssh_user(user: &str) -> bool {
    !user.is_empty()
        && user.len() <= 64
        && !user.starts_with('-')
        && user
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
}

pub(crate) fn parse_ssh_config_hosts(text: &str) -> BTreeMap<String, BTreeMap<String, String>> {
    let mut out: BTreeMap<String, BTreeMap<String, String>> = BTreeMap::new();
    let mut current: Vec<String> = Vec::new();
    for raw_line in text.lines() {
        let line = raw_line.split('#').next().unwrap_or("").trim();
        if line.is_empty() {
            continue;
        }
        let mut parts = line.split_whitespace();
        let Some(key) = parts.next() else {
            continue;
        };
        let lower = key.to_ascii_lowercase();
        if lower == "host" {
            current = parts
                .filter(|h| !h.contains('*') && !h.contains('?') && valid_machine_id(h))
                .map(str::to_string)
                .collect();
            for h in &current {
                out.entry(h.clone()).or_default();
            }
        } else if lower == "match" {
            current.clear();
        } else if !current.is_empty() {
            let val = parts.collect::<Vec<_>>().join(" ");
            if !val.is_empty() {
                for h in &current {
                    out.entry(h.clone())
                        .or_default()
                        .insert(lower.clone(), val.clone());
                }
            }
        }
    }
    out
}

pub(crate) fn upsert_ssh_config_file(
    config_path: &Path,
    alias: &str,
    hostname: &str,
    user: &str,
    port: u16,
    ipv4_only: bool,
) -> Result<(), String> {
    if !valid_machine_id(alias) {
        return Err("alias SSH invalide (lettres, chiffres, ., _, - uniquement)".into());
    }
    if !valid_ssh_hostname(hostname) {
        return Err("adresse ou nom d'hôte invalide".into());
    }
    if !valid_ssh_user(user) {
        return Err("nom d'utilisateur SSH invalide".into());
    }
    if port == 0 {
        return Err("port SSH invalide".into());
    }
    let parent = config_path
        .parent()
        .ok_or("dossier parent .ssh introuvable")?;
    fs::create_dir_all(parent).map_err(|e| format!("création .ssh impossible : {e}"))?;
    let _ = fs::set_permissions(parent, fs::Permissions::from_mode(0o700));

    let existing = fs::read_to_string(config_path).unwrap_or_default();
    // Retire un bloc précédent strictement dédié à cet alias (`Host <alias>`).
    let mut kept_lines: Vec<&str> = Vec::new();
    let mut skipping = false;
    for line in existing.lines() {
        let trimmed = line.trim();
        let lower = trimmed.to_ascii_lowercase();
        if lower.starts_with("host ") || lower.starts_with("match ") {
            let tokens: Vec<&str> = trimmed.split_whitespace().collect();
            if lower.starts_with("host ") && tokens.len() == 2 && tokens[1] == alias {
                skipping = true;
                continue;
            }
            skipping = false;
        }
        if !skipping {
            kept_lines.push(line);
        }
    }
    while kept_lines.last().is_some_and(|l| l.trim().is_empty()) {
        kept_lines.pop();
    }
    let mut next = kept_lines.join("\n");
    if !next.is_empty() {
        next.push_str("\n\n");
    }
    next.push_str(&format!("# Ajouté via Bridget Console ({alias})\n"));
    next.push_str(&format!("Host {alias}\n"));
    next.push_str(&format!("    HostName {hostname}\n"));
    if ipv4_only {
        next.push_str("    AddressFamily inet\n");
    }
    next.push_str(&format!("    User {user}\n"));
    next.push_str(&format!("    Port {port}\n"));
    next.push_str("    ServerAliveInterval 30\n");
    next.push_str("    ServerAliveCountMax 3\n");

    let tmp = parent.join(format!(
        ".config.bridget-{}.tmp",
        uuid::Uuid::new_v4().simple()
    ));
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(&tmp)
        .map_err(|e| format!("écriture temporaire ~/.ssh/config impossible : {e}"))?;
    file.write_all(next.as_bytes())
        .and_then(|_| file.sync_all())
        .map_err(|e| format!("synchronisation ~/.ssh/config impossible : {e}"))?;
    drop(file);
    fs::rename(&tmp, config_path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("remplacement ~/.ssh/config impossible : {e}")
    })?;
    let _ = fs::set_permissions(config_path, fs::Permissions::from_mode(0o600));
    Ok(())
}

fn host_line_aliases(line: &str) -> Option<Vec<String>> {
    let trimmed = line.trim();
    let lower = trimmed.to_ascii_lowercase();
    if !lower.starts_with("host ") && !lower.starts_with("host\t") {
        return None;
    }
    let without_comment = trimmed.split('#').next().unwrap_or("");
    let tokens: Vec<String> = without_comment
        .split_whitespace()
        .skip(1)
        .filter(|h| !h.contains('*') && !h.contains('?'))
        .map(str::to_owned)
        .collect();
    (!tokens.is_empty()).then_some(tokens)
}

pub(crate) fn describe_ssh_config_host(config_path: &Path, alias: &str) -> Value {
    let Ok(existing) = fs::read_to_string(config_path) else {
        return json!({"state":"absent"});
    };
    let mut matched_aliases: Option<Vec<String>> = None;
    let mut hostname: Option<String> = None;
    let mut in_block = false;
    for line in existing.lines() {
        let trimmed = line.trim();
        let lower = trimmed.to_ascii_lowercase();
        if let Some(aliases) = host_line_aliases(line) {
            if aliases.iter().any(|a| a == alias) {
                matched_aliases = Some(aliases);
                in_block = true;
            } else {
                in_block = false;
            }
            continue;
        }
        if lower.starts_with("match ") || lower.starts_with("match\t") {
            in_block = false;
            continue;
        }
        if in_block && hostname.is_none() {
            let mut parts = trimmed.split('#').next().unwrap_or("").split_whitespace();
            if parts
                .next()
                .is_some_and(|k| k.eq_ignore_ascii_case("hostname"))
                && let Some(val) = parts.next()
            {
                hostname = Some(val.to_owned());
            }
        }
    }
    match matched_aliases {
        Some(aliases) => json!({
            "state": "to_remove",
            "aliases": aliases,
            "hostname": hostname,
            "path": config_path.to_string_lossy(),
        }),
        None => json!({"state":"absent"}),
    }
}

pub(crate) fn remove_ssh_config_host(
    config_path: &Path,
    alias: &str,
) -> Result<Option<(Vec<String>, PathBuf)>, String> {
    if !valid_machine_id(alias) {
        return Err("alias SSH invalide".into());
    }
    let existing = match fs::read_to_string(config_path) {
        Ok(content) => content,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("lecture ~/.ssh/config impossible : {e}")),
    };
    let parent = config_path
        .parent()
        .ok_or("dossier parent .ssh introuvable")?;
    let mut kept_lines: Vec<&str> = Vec::new();
    let mut removed_aliases: Vec<String> = Vec::new();
    let mut skipping = false;
    for line in existing.lines() {
        let trimmed = line.trim();
        let lower = trimmed.to_ascii_lowercase();
        if let Some(aliases) = host_line_aliases(line) {
            if aliases.iter().any(|a| a == alias) {
                skipping = true;
                for a in aliases {
                    if !removed_aliases.contains(&a) {
                        removed_aliases.push(a);
                    }
                }
                if kept_lines
                    .last()
                    .is_some_and(|prev| prev.trim_start().starts_with('#'))
                {
                    kept_lines.pop();
                }
                continue;
            }
            skipping = false;
        } else if lower.starts_with("match ") || lower.starts_with("match\t") {
            skipping = false;
        }
        if !skipping {
            kept_lines.push(line);
        }
    }
    if removed_aliases.is_empty() {
        return Ok(None);
    }
    while kept_lines.last().is_some_and(|l| l.trim().is_empty()) {
        kept_lines.pop();
    }
    let mut next = kept_lines.join("\n");
    if !next.is_empty() {
        next.push('\n');
    }
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let backup = parent.join(format!(
        "config.bridget-bak-{ts}-{}",
        &uuid::Uuid::new_v4().simple().to_string()[..8]
    ));
    let mut bak_file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(&backup)
        .map_err(|e| format!("sauvegarde ~/.ssh/config impossible : {e}"))?;
    bak_file
        .write_all(existing.as_bytes())
        .and_then(|_| bak_file.sync_all())
        .map_err(|e| format!("synchronisation sauvegarde ~/.ssh/config impossible : {e}"))?;
    drop(bak_file);

    let tmp = parent.join(format!(
        ".config.bridget-{}.tmp",
        uuid::Uuid::new_v4().simple()
    ));
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(&tmp)
        .map_err(|e| format!("écriture temporaire ~/.ssh/config impossible : {e}"))?;
    file.write_all(next.as_bytes())
        .and_then(|_| file.sync_all())
        .map_err(|e| format!("synchronisation ~/.ssh/config impossible : {e}"))?;
    drop(file);
    fs::rename(&tmp, config_path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("remplacement ~/.ssh/config impossible : {e}")
    })?;
    let _ = fs::set_permissions(config_path, fs::Permissions::from_mode(0o600));
    Ok(Some((removed_aliases, backup)))
}

// ---------------------------------------------------------------------------
// Lot A — Paramètres Bridget (automanaged + politique de routage)
// ---------------------------------------------------------------------------

fn resolve_target_registry(state: &ConsoleState) -> Result<PathBuf, String> {
    if let Some(p) = state.registry_override_ref() {
        return Ok(p);
    }
    crate::registry::config_path()
}

pub(crate) async fn route_api_settings_get(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, false) {
        return error_response(status, code, msg, &format!("Refusé : {msg}"));
    }
    let reg_res = resolve_target_registry(&state);
    let attested = state.attested_default_registry_ref();
    let state_for_bridge = state.clone();
    let res = tokio::task::spawn_blocking(move || -> Value {
        let auto = crate::automanaged::status_payload();
        let local_m = local_machine_name();
        let routing = match reg_res {
            Ok(path) => match crate::registry::read_private_registry(&path) {
                Ok(raw) => match serde_json::from_str::<Value>(&raw) {
                    Ok(val) => {
                        let auth = resolve_registry_authority(
                            &path,
                            &local_m,
                            true,
                            &local_m,
                            attested.as_deref(),
                        );
                        let rp = val.get("routing_policy").cloned().unwrap_or(Value::Null);
                        json!({
                            "registry_path": path.to_string_lossy(),
                            "registry_sha256": sha256_hex(raw.as_bytes()),
                            "owner_kind": auth.owner_kind,
                            "owner_badge": auth.owner_badge,
                            "writable": auth.writable,
                            "routing_policy": rp
                        })
                    }
                    Err(e) => json!({ "error": format!("JSON invalide : {e}"), "writable": false }),
                },
                Err(e) => json!({ "error": e, "writable": false }),
            },
            Err(e) => json!({ "error": e, "writable": false }),
        };
        let kairn_bridge =
            crate::console_activity::fetch_daemon_kairn_bridge_status(&state_for_bridge);
        json!({
            "local_machine": local_m,
            "bridget_version": env!("CARGO_PKG_VERSION"),
            "bridget_build_id": crate::build_info::BUILD_ID,
            "automanaged": auto,
            "routing": routing,
            "kairn_bridge": kairn_bridge
        })
    })
    .await;
    match res {
        Ok(val) => json_with_headers(StatusCode::OK, val),
        Err(e) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "settings_read_failed",
            &e.to_string(),
            "Refusé : lecture des paramètres interrompue",
        ),
    }
}

fn dispatch_kairn_bridge_response(
    res: Result<Result<Value, crate::console_activity::BackendError>, tokio::task::JoinError>,
    action_label: &str,
) -> Response {
    match res {
        Ok(Ok(val)) if val.get("status").and_then(Value::as_str) == Some("ok") => {
            json_with_headers(StatusCode::OK, val)
        }
        Ok(Ok(val)) => {
            let code = val
                .get("code")
                .and_then(Value::as_str)
                .unwrap_or("kairn_bridge_refused");
            let msg = val
                .pointer("/detail/message")
                .and_then(Value::as_str)
                .or_else(|| val.get("message").and_then(Value::as_str))
                .unwrap_or("Operation refusee par le daemon Bridget.");
            error_response(
                StatusCode::BAD_REQUEST,
                code,
                msg,
                &format!("{action_label} refusée : {msg}"),
            )
        }
        Ok(Err(err)) => error_response(
            err.status,
            err.code,
            &err.message,
            &format!("{action_label} impossible : {}", err.message),
        ),
        Err(e) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "kairn_bridge_interrupted",
            &e.to_string(),
            &format!("{action_label} interrompue"),
        ),
    }
}

pub(crate) async fn route_api_settings_kairn_save(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
    Json(req): Json<KairnBridgeSaveRequest>,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, true) {
        return error_response(status, code, msg, &format!("Refusé : {msg}"));
    }
    let state_clone = state.clone();
    let res = tokio::task::spawn_blocking(move || {
        crate::console_activity::call_daemon_kairn_bridge(
            &state_clone,
            bridget_transport::protocol::KairnBridgeAction::Save {
                base_url: req.base_url,
                token: req.token,
            },
        )
    })
    .await;
    dispatch_kairn_bridge_response(res, "Liaison Kairn")
}

pub(crate) async fn route_api_settings_kairn_test(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
    Json(req): Json<KairnBridgeTestRequest>,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, true) {
        return error_response(status, code, msg, &format!("Refusé : {msg}"));
    }
    let state_clone = state.clone();
    let res = tokio::task::spawn_blocking(move || {
        crate::console_activity::call_daemon_kairn_bridge(
            &state_clone,
            bridget_transport::protocol::KairnBridgeAction::Test {
                base_url: req.base_url,
                token: req.token,
            },
        )
    })
    .await;
    dispatch_kairn_bridge_response(res, "Test Kairn")
}

pub(crate) async fn route_api_settings_kairn_unlink(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, true) {
        return error_response(status, code, msg, &format!("Refusé : {msg}"));
    }
    let state_clone = state.clone();
    let res = tokio::task::spawn_blocking(move || {
        crate::console_activity::call_daemon_kairn_bridge(
            &state_clone,
            bridget_transport::protocol::KairnBridgeAction::Unlink,
        )
    })
    .await;
    dispatch_kairn_bridge_response(res, "Déliaison Kairn")
}

pub(crate) async fn route_api_settings_automanaged(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
    Json(req): Json<AutomanagedUpdateRequest>,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, true) {
        return error_response(status, code, msg, &format!("Refusé : {msg}"));
    }
    if let Some(secs) = req.interval_secs
        && !(MIN_INTERVAL_SECS..=MAX_INTERVAL_SECS).contains(&secs)
    {
        return error_response(
            StatusCode::BAD_REQUEST,
            "invalid_interval",
            "La fréquence doit être comprise entre 15 minutes (900 s) et 7 jours (604800 s).",
            "Refusé : fréquence hors bornes",
        );
    }
    let reg_override = state.registry_override_ref();
    let res = tokio::task::spawn_blocking(move || -> Result<Value, String> {
        let mut cfg = crate::automanaged::load_config();
        if let Some(v) = req.cli_updates {
            cfg.cli_updates = v;
        }
        if let Some(v) = req.model_sync {
            cfg.model_sync = v;
        }
        if let Some(secs) = req.interval_secs {
            cfg.interval_secs = secs;
        }
        crate::automanaged::save_config(&cfg)?;

        let mut propagated = Vec::new();
        if req.propagate_remotes
            && let Ok((local_m, known, _)) =
                load_fleet_connections_with_machines(reg_override.as_deref())
        {
            let cli_cmd = if cfg.cli_updates {
                "on --cli"
            } else {
                "off --cli"
            };
            let mod_cmd = if cfg.model_sync {
                "on --models"
            } else {
                "off --models"
            };
            let remote_sh = format!(
                "\"$HOME/.local/bin/bridget\" automanaged {cli_cmd} >/dev/null 2>&1 || true; \
                 \"$HOME/.local/bin/bridget\" automanaged {mod_cmd} >/dev/null 2>&1 || true"
            );
            let handles: Vec<_> = known
                .into_iter()
                .filter(|m| m != &local_m && valid_machine_id(m))
                .map(|host| {
                    let sh = remote_sh.clone();
                    std::thread::spawn(move || {
                        let ok = Command::new("ssh")
                            .args([
                                "-o",
                                "BatchMode=yes",
                                "-o",
                                &format!("ConnectTimeout={SSH_CONNECT_TIMEOUT}"),
                                &host,
                                &sh,
                            ])
                            .stdin(Stdio::null())
                            .stdout(Stdio::null())
                            .stderr(Stdio::null())
                            .status()
                            .is_ok_and(|s| s.success());
                        json!({ "machine_id": host, "propagated": ok })
                    })
                })
                .collect();
            for h in handles {
                if let Ok(item) = h.join() {
                    propagated.push(item);
                }
            }
        }
        Ok(json!({
            "automanaged": crate::automanaged::status_payload(),
            "propagated": propagated,
            "ui_state": "Enregistré et relu"
        }))
    })
    .await;
    match res {
        Ok(Ok(val)) => json_with_headers(StatusCode::OK, val),
        Ok(Err(e)) => error_response(
            StatusCode::BAD_REQUEST,
            "automanaged_save_failed",
            &e,
            &format!("Refusé : {e}"),
        ),
        Err(e) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "automanaged_join_error",
            &e.to_string(),
            "Refusé : écriture interrompue",
        ),
    }
}

pub(crate) async fn route_api_settings_sync(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
    Json(req): Json<SyncFleetRequest>,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, true) {
        return error_response(status, code, msg, &format!("Refusé : {msg}"));
    }
    let reg_override = state.registry_override_ref();
    let res = tokio::task::spawn_blocking(move || -> Result<Value, String> {
        let local_state =
            crate::automanaged::execute_sync(req.cli, req.models, reg_override.as_deref(), false)?;
        let mut remotes = Vec::new();
        if let Ok((local_m, known, _)) =
            load_fleet_connections_with_machines(reg_override.as_deref())
        {
            let mut flags = Vec::new();
            if req.cli {
                flags.push("--cli");
            }
            if req.models {
                flags.push("--models");
            }
            let flag_str = flags.join(" ");
            let remote_sh = format!(
                "\"$HOME/.local/bin/bridget\" automanaged sync {flag_str} --json 2>/dev/null"
            );
            let handles: Vec<_> = known
                .into_iter()
                .filter(|m| m != &local_m && valid_machine_id(m))
                .map(|host| {
                    let sh = remote_sh.clone();
                    std::thread::spawn(move || {
                        let out = Command::new("ssh")
                            .args([
                                "-o",
                                "BatchMode=yes",
                                "-o",
                                &format!("ConnectTimeout={SSH_CONNECT_TIMEOUT}"),
                                &host,
                                &sh,
                            ])
                            .stdin(Stdio::null())
                            .stdout(Stdio::piped())
                            .stderr(Stdio::null())
                            .spawn()
                            .map_err(|e| e.to_string())
                            .and_then(|c| wait_child_bounded(c, 90));
                        match out {
                            Ok(o) if o.status.success() => {
                                let parsed = serde_json::from_slice::<Value>(&o.stdout).ok();
                                json!({ "machine_id": host, "status": "ok", "state": parsed })
                            }
                            _ => json!({ "machine_id": host, "status": "unreachable" }),
                        }
                    })
                })
                .collect();
            for h in handles {
                if let Ok(item) = h.join() {
                    remotes.push(item);
                }
            }
        }
        Ok(json!({
            "local": local_state,
            "remotes": remotes,
            "ui_state": "Synchronisation flotte terminée"
        }))
    })
    .await;
    match res {
        Ok(Ok(val)) => json_with_headers(StatusCode::OK, val),
        Ok(Err(e)) => error_response(
            StatusCode::BAD_REQUEST,
            "sync_failed",
            &e,
            &format!("Refusé : {e}"),
        ),
        Err(e) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "sync_join_error",
            &e.to_string(),
            "Refusé : synchronisation interrompue",
        ),
    }
}

pub(crate) fn apply_routing_mutation_to_value(
    val: &mut Value,
    mutation: &RoutingMutation,
) -> Result<(String, Vec<String>), String> {
    let rp = val
        .get_mut("routing_policy")
        .and_then(Value::as_object_mut)
        .ok_or("section routing_policy absente du registre")?;
    let summary = match mutation {
        RoutingMutation::SetGlobalEnabled { enabled } => {
            rp.insert("enabled".into(), json!(enabled));
            (
                if *enabled {
                    "Activer le routage automatique".into()
                } else {
                    "Mettre en pause le routage automatique".into()
                },
                vec![
                    "routing_policy.enabled".into(),
                    "routing_policy.revision".into(),
                ],
            )
        }
        RoutingMutation::SetMachineEnabled {
            machine_id,
            enabled,
        } => {
            let policies = rp
                .get_mut("machine_policies")
                .and_then(Value::as_object_mut)
                .ok_or("machine_policies absent")?;
            let entry = policies
                .get_mut(machine_id)
                .and_then(Value::as_object_mut)
                .ok_or_else(|| {
                    format!("machine introuvable dans machine_policies : {machine_id}")
                })?;
            entry.insert("enabled".into(), json!(enabled));
            (
                format!(
                    "{} la machine {machine_id}",
                    if *enabled { "Activer" } else { "Désactiver" }
                ),
                vec![
                    format!("routing_policy.machine_policies.{machine_id}.enabled"),
                    "routing_policy.revision".into(),
                ],
            )
        }
        RoutingMutation::SetMachineCapacity {
            machine_id,
            capacity,
        } => {
            if !(1..=16).contains(capacity) {
                return Err("la capacité de compilation doit être comprise entre 1 et 16".into());
            }
            let policies = rp
                .get_mut("machine_policies")
                .and_then(Value::as_object_mut)
                .ok_or("machine_policies absent")?;
            let entry = policies
                .get_mut(machine_id)
                .and_then(Value::as_object_mut)
                .ok_or_else(|| {
                    format!("machine introuvable dans machine_policies : {machine_id}")
                })?;
            entry.insert("compilation_capacity".into(), json!(capacity));
            (
                format!("Régler la capacité de {machine_id} à {capacity}"),
                vec![
                    format!("routing_policy.machine_policies.{machine_id}.compilation_capacity"),
                    "routing_policy.revision".into(),
                ],
            )
        }
        RoutingMutation::SetConnectionEnabled {
            connection_id,
            enabled,
        } => {
            let conns = rp
                .get_mut("connections")
                .and_then(Value::as_array_mut)
                .ok_or("connections absent")?;
            let row = conns
                .iter_mut()
                .find(|c| c.get("connection_id").and_then(Value::as_str) == Some(connection_id))
                .and_then(Value::as_object_mut)
                .ok_or_else(|| format!("connexion introuvable : {connection_id}"))?;
            row.insert("enabled".into(), json!(enabled));
            (
                format!(
                    "{} la connexion {connection_id}",
                    if *enabled { "Activer" } else { "Désactiver" }
                ),
                vec![
                    format!("routing_policy.connections[{connection_id}].enabled"),
                    "routing_policy.revision".into(),
                ],
            )
        }
    };
    let next_rev = rp
        .get("revision")
        .and_then(Value::as_u64)
        .and_then(|r| r.checked_add(1))
        .ok_or("révision routing_policy invalide")?;
    rp.insert("revision".into(), json!(next_rev));
    Ok(summary)
}

pub(crate) async fn route_api_routing_preview(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
    Json(mutation): Json<RoutingMutation>,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, true) {
        return error_response(status, code, msg, &format!("Refusé : {msg}"));
    }
    let reg_res = resolve_target_registry(&state);
    let attested = state.attested_default_registry_ref();
    let mutation_for_worker = mutation.clone();
    let res = tokio::task::spawn_blocking(
        move || -> Result<(PathBuf, String, String, String, Vec<String>), (StatusCode, String, String)> {
            let reg_path = reg_res.map_err(|e| (StatusCode::BAD_REQUEST, "registry_unavailable".into(), e))?;
            let local_m = local_machine_name();
            let auth = resolve_registry_authority(&reg_path, &local_m, true, &local_m, attested.as_deref());
            if !auth.writable {
                return Err((
                    StatusCode::FORBIDDEN,
                    "registry_read_only".into(),
                    format!("Registre en lecture seule ({}) : modification refusée.", auth.owner_badge),
                ));
            }
            let raw = crate::registry::read_private_registry(&reg_path)
                .map_err(|e| (StatusCode::BAD_REQUEST, "registry_unreadable".into(), e))?;
            let expected_sha = sha256_hex(raw.as_bytes());
            let mut candidate: Value = serde_json::from_str(&raw)
                .map_err(|e| (StatusCode::BAD_REQUEST, "registry_invalid".into(), e.to_string()))?;
            let (summary, fields) = apply_routing_mutation_to_value(&mut candidate, &mutation_for_worker)
                .map_err(|e| (StatusCode::BAD_REQUEST, "routing_mutation_invalid".into(), e))?;
            let candidate_text = serde_json::to_string_pretty(&candidate)
                .map_err(|e| (StatusCode::BAD_REQUEST, "registry_serialize_error".into(), e.to_string()))?;
            AgentRegistry::from_json(&candidate_text, &reg_path)
                .map_err(|e| (StatusCode::BAD_REQUEST, "registry_validation_failed".into(), e))?;
            Ok((reg_path, expected_sha, auth.owner_badge, summary, fields))
        },
    )
    .await;

    match res {
        Ok(Ok((reg_path, expected_sha, owner_badge, summary, fields))) => {
            let preview_id = uuid::Uuid::new_v4().simple().to_string();
            let bound = BoundRoutingPreview {
                session_id: state.session_id_ref().to_string(),
                registry_path: reg_path.clone(),
                expected_sha256: expected_sha.clone(),
                mutation,
                expires_at: Instant::now() + PREVIEW_TTL,
            };
            {
                let mut map = state.routing_previews_lock();
                let now = Instant::now();
                map.retain(|_, p| p.expires_at > now);
                map.insert(preview_id.clone(), bound);
            }
            json_with_headers(
                StatusCode::OK,
                json!({
                    "preview_id": preview_id,
                    "summary": summary,
                    "owner_badge": owner_badge,
                    "registry_path": reg_path.to_string_lossy(),
                    "expected_sha256": expected_sha,
                    "fields_touched": fields
                }),
            )
        }
        Ok(Err((status, code, msg))) => {
            error_response(status, &code, &msg, &format!("Refusé : {msg}"))
        }
        Err(e) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "routing_preview_join",
            &e.to_string(),
            "Refusé : aperçu interrompu",
        ),
    }
}

pub(crate) async fn route_api_routing_apply(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
    Json(req): Json<RoutingApplyRequest>,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, true) {
        return error_response(status, code, msg, &format!("Refusé : {msg}"));
    }
    let bound = state.routing_previews_lock().remove(&req.preview_id);
    let Some(bound) = bound else {
        return error_response(
            StatusCode::CONFLICT,
            "preview_missing_or_consumed",
            "Aperçu absent ou déjà utilisé : rechargez l'aperçu avant de confirmer.",
            "Conflit : rechargez l'aperçu",
        );
    };
    if bound.session_id != state.session_id_ref() || Instant::now() >= bound.expires_at {
        return error_response(
            StatusCode::CONFLICT,
            "preview_expired",
            "Aperçu expiré : rechargez l'aperçu avant de confirmer.",
            "Conflit : rechargez l'aperçu",
        );
    }
    let attested = state.attested_default_registry_ref();
    let res = tokio::task::spawn_blocking(
        move || -> Result<Value, (StatusCode, String, String, String)> {
            let local_m = local_machine_name();
            let auth = resolve_registry_authority(
                &bound.registry_path,
                &local_m,
                true,
                &local_m,
                attested.as_deref(),
            );
            if !auth.writable {
                let msg = format!("Autorité registre perdue ({}).", auth.owner_badge);
                return Err((
                    StatusCode::FORBIDDEN,
                    "registry_read_only".into(),
                    msg.clone(),
                    format!("Refusé : {msg}"),
                ));
            }
            let parent = bound.registry_path.parent().ok_or_else(|| {
                (
                    StatusCode::BAD_REQUEST,
                    "registry_unsafe".into(),
                    "Dossier registre introuvable.".into(),
                    "Refusé : registre invalide".into(),
                )
            })?;
            let lock_path = parent.join("project-preparation.lock");
            let lock_file = OpenOptions::new()
                .read(true)
                .write(true)
                .create(true)
                .truncate(false)
                .mode(0o600)
                .open(&lock_path)
                .map_err(|e| {
                    (
                        StatusCode::INTERNAL_SERVER_ERROR,
                        "lock_failed".into(),
                        e.to_string(),
                        "Refusé : verrou indisponible".into(),
                    )
                })?;
            let deadline = Instant::now() + Duration::from_secs(5);
            loop {
                // SAFETY: flock reçoit un descripteur valide ouvert dans ce scope.
                let rc =
                    unsafe { libc::flock(lock_file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
                if rc == 0 {
                    break;
                }
                if Instant::now() >= deadline {
                    return Err((
                        StatusCode::CONFLICT,
                        "registry_busy".into(),
                        "Registre occupé par une autre opération.".into(),
                        "Conflit : réessayez dans un instant".into(),
                    ));
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            let original =
                crate::registry::read_private_registry(&bound.registry_path).map_err(|e| {
                    (
                        StatusCode::BAD_REQUEST,
                        "registry_unreadable".into(),
                        e,
                        "Refusé : registre illisible".into(),
                    )
                })?;
            if sha256_hex(original.as_bytes()) != bound.expected_sha256 {
                return Err((
                    StatusCode::CONFLICT,
                    "account_registry_changed".into(),
                    "Le registre a changé depuis l'aperçu ; rechargez l'aperçu avant de confirmer."
                        .into(),
                    "Conflit : rechargez l'aperçu".into(),
                ));
            }
            let mut next: Value = serde_json::from_str(&original).map_err(|e| {
                (
                    StatusCode::BAD_REQUEST,
                    "registry_invalid".into(),
                    e.to_string(),
                    "Refusé : JSON invalide".into(),
                )
            })?;
            let (summary, fields) = apply_routing_mutation_to_value(&mut next, &bound.mutation)
                .map_err(|e| {
                    (
                        StatusCode::BAD_REQUEST,
                        "routing_mutation_invalid".into(),
                        e.clone(),
                        format!("Refusé : {e}"),
                    )
                })?;
            let next_text = serde_json::to_string_pretty(&next).map_err(|e| {
                (
                    StatusCode::BAD_REQUEST,
                    "registry_serialize_error".into(),
                    e.to_string(),
                    "Refusé : sérialisation impossible".into(),
                )
            })?;
            AgentRegistry::from_json(&next_text, &bound.registry_path).map_err(|e| {
                (
                    StatusCode::BAD_REQUEST,
                    "registry_validation_failed".into(),
                    e.clone(),
                    format!("Refusé : {e}"),
                )
            })?;

            // Sauvegarde atomique dans account-registry-backups/
            let backups = parent.join("account-registry-backups");
            crate::environment::ensure_private_directory(&backups).map_err(|e| {
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "backup_dir_failed".into(),
                    e,
                    "Refusé : dossier sauvegarde indisponible".into(),
                )
            })?;
            let backup_file = backups.join(format!("{}.json", bound.expected_sha256));
            if !backup_file.exists() {
                let mut bf = OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .mode(0o600)
                    .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
                    .open(&backup_file)
                    .map_err(|e| {
                        (
                            StatusCode::INTERNAL_SERVER_ERROR,
                            "backup_write_failed".into(),
                            e.to_string(),
                            "Refusé : sauvegarde impossible".into(),
                        )
                    })?;
                bf.write_all(original.as_bytes())
                    .and_then(|_| bf.sync_all())
                    .map_err(|e| {
                        (
                            StatusCode::INTERNAL_SERVER_ERROR,
                            "backup_sync_failed".into(),
                            e.to_string(),
                            "Refusé : sauvegarde incomplète".into(),
                        )
                    })?;
            }
            let tmp = parent.join(format!(".routing-{}.tmp", uuid::Uuid::new_v4().simple()));
            let mut tf = OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
                .open(&tmp)
                .map_err(|e| {
                    (
                        StatusCode::INTERNAL_SERVER_ERROR,
                        "tmp_write_failed".into(),
                        e.to_string(),
                        "Refusé : écriture temporaire impossible".into(),
                    )
                })?;
            tf.write_all(next_text.as_bytes())
                .and_then(|_| tf.sync_all())
                .map_err(|e| {
                    (
                        StatusCode::INTERNAL_SERVER_ERROR,
                        "tmp_sync_failed".into(),
                        e.to_string(),
                        "Refusé : synchronisation impossible".into(),
                    )
                })?;
            drop(tf);
            fs::rename(&tmp, &bound.registry_path).map_err(|e| {
                let _ = fs::remove_file(&tmp);
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "rename_failed".into(),
                    e.to_string(),
                    "Refusé : remplacement impossible".into(),
                )
            })?;
            if let Ok(dir) = File::open(parent) {
                let _ = dir.sync_all();
            }
            drop(lock_file);

            // Relecture disque
            let reread =
                crate::registry::read_private_registry(&bound.registry_path).map_err(|e| {
                    (
                        StatusCode::INTERNAL_SERVER_ERROR,
                        "readback_failed".into(),
                        e,
                        "Résultat incertain : relisez avant de réessayer".into(),
                    )
                })?;
            AgentRegistry::from_json(&reread, &bound.registry_path).map_err(|e| {
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "readback_invalid".into(),
                    e,
                    "Résultat incertain : relisez avant de réessayer".into(),
                )
            })?;
            Ok(json!({
                "status": "applied_local",
                "summary": summary,
                "fields_touched": fields,
                "registry_sha256": sha256_hex(reread.as_bytes()),
                "backup": backup_file.to_string_lossy(),
                "ui_state": "Enregistré et relu - prise en compte à confirmer"
            }))
        },
    )
    .await;

    match res {
        Ok(Ok(val)) => json_with_headers(StatusCode::OK, val),
        Ok(Err((status, code, msg, ui_state))) => error_response(status, &code, &msg, &ui_state),
        Err(e) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "routing_apply_join",
            &e.to_string(),
            "Résultat incertain : relisez avant de réessayer",
        ),
    }
}

// ---------------------------------------------------------------------------
// Lot B — Machines & déploiement des 5 clients CLI officiels
// ---------------------------------------------------------------------------

fn build_machine_inventory_script() -> String {
    format!("{}\n{MACHINE_INVENTORY}", crate::keychain_unlock::PRELUDE)
}

const MACHINE_INVENTORY: &str = r#"
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:$PATH"
os=$(uname -s 2>/dev/null || echo unknown)
arch=$(uname -m 2>/dev/null || echo unknown)
hn=$(hostname 2>/dev/null || echo unknown)
bpath=$(command -v bridget 2>/dev/null || true)
bver=""
if [ -n "$bpath" ]; then bver=$("$bpath" --version 2>/dev/null | head -n 1 || true); fi
worker="absent"
if ps aux 2>/dev/null | grep -E 'bridget[[:space:]]+worker' | grep -v grep >/dev/null 2>&1; then
  worker="running"
fi
codex_brew="ok"
if [ "$os" = "Darwin" ] && [ -d /opt/homebrew/bin ] && [ ! -e /opt/homebrew/bin/codex ] && [ -x "$HOME/.local/bin/codex" ]; then
  codex_brew="missing_link"
fi
kc="na"
if [ "$os" = "Darwin" ]; then
  kout=$(security show-keychain-info "$HOME/Library/Keychains/login.keychain-db" 2>&1 || true)
  if printf '%s' "$kout" | grep -qiE 'not allowed|locked|error'; then
    kc="locked"
  elif printf '%s' "$kout" | grep -qiE 'lock-on-sleep|timeout=[0-9]'; then
    kc="autolock_enabled"
  elif printf '%s' "$kout" | grep -qi 'keychain'; then
    kc="ok"
  fi
fi
kcs=0
if [ "$os" = "Darwin" ] && [ -f "$HOME/.config/bridget/keychain-password" ]; then kcs=1; fi
printf 'META\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$os" "$arch" "$hn" "$bpath" "$bver" "$worker" "$codex_brew" "$kc" "$kcs"
dfline=$(df -Pk "$HOME" 2>/dev/null | awk 'NR==2 {print $2"\t"$4}')
if [ -n "$dfline" ]; then
  printf 'DISK\t%s\n' "$dfline"
fi
td=$(mktemp -d)
trap 'rm -rf "$td"' EXIT
idx=0
for pair in "claude:claude" "codex:codex" "antigravity:agy" "cursor:cursor-agent" "gemini:gemini"; do
  idx=$((idx + 1))
  (
    cid=${pair%%:*}
    bin=${pair#*:}
    p=$(command -v "$bin" 2>/dev/null || true)
    if [ -n "$p" ]; then
      v=$("$p" --version 2>/dev/null | head -n 1 | tr '\t\r\n' '   ' || true)
      if [ -z "$v" ] && [ "$cid" = "cursor" ]; then
        target=$(readlink "$p" 2>/dev/null || true)
        [ -n "$target" ] && v=$(basename "$(dirname "$target")" 2>/dev/null || true)
      fi
      printf 'CLI\t%s\tpresent\t%s\t%s\n' "$cid" "$p" "$v" > "$td/$idx"
    else
      printf 'CLI\t%s\tabsent\t\t\n' "$cid" > "$td/$idx"
    fi
  ) &
done
wait
cat "$td"/* 2>/dev/null || true
"#;

#[derive(Deserialize, Default)]
pub(crate) struct MachinesQuery {
    #[serde(default)]
    pub refresh: Option<String>,
}

/// Extrait le premier triplet semver `MAJOR.MINOR.PATCH` d'une sortie `--version`.
pub(crate) fn extract_semver(raw: &str) -> Option<(u64, u64, u64)> {
    for token in raw.split(|c: char| !c.is_ascii_alphanumeric() && c != '.' && c != '-') {
        let cleaned = token.trim_start_matches(['v', 'V']);
        let base = cleaned.split('-').next().unwrap_or(cleaned);
        let mut parts = base.split('.');
        let (Some(a), Some(b), Some(c)) = (parts.next(), parts.next(), parts.next()) else {
            continue;
        };
        if parts.next().is_some() {
            continue;
        }
        if let (Ok(maj), Ok(min), Ok(pat)) = (a.parse::<u64>(), b.parse::<u64>(), c.parse::<u64>())
        {
            return Some((maj, min, pat));
        }
    }
    None
}

/// Compare une version CLI locale à la dernière version publiée connue en amont.
pub(crate) fn compare_cli_version(
    installed: bool,
    installed_version: &str,
    latest: Option<&str>,
) -> &'static str {
    if !installed {
        return "not_installed";
    }
    let Some(latest_str) = latest.filter(|s| !s.trim().is_empty()) else {
        return "unknown_upstream";
    };
    match (
        extract_semver(installed_version),
        extract_semver(latest_str),
    ) {
        (Some(cur), Some(lat)) => {
            if cur < lat {
                "update_available"
            } else {
                "up_to_date"
            }
        }
        _ => "unknown_upstream",
    }
}

fn fetch_npm_latest_version(url: &str) -> Option<String> {
    let resp = minreq::get(url)
        .with_header("User-Agent", "bridget-console")
        .with_timeout(3)
        .send()
        .ok()?;
    if resp.status_code != 200 {
        return None;
    }
    let body = resp.as_str().ok()?;
    let val: Value = serde_json::from_str(body).ok()?;
    val.get("version")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn fetch_latest_cli_versions(force_refresh: bool) -> BTreeMap<String, String> {
    static CACHE: OnceLock<Mutex<Option<(Instant, BTreeMap<String, String>)>>> = OnceLock::new();
    let cache = CACHE.get_or_init(|| Mutex::new(None));
    if let Ok(guard) = cache.lock()
        && let Some((ts, map)) = guard.as_ref()
    {
        let ttl = if force_refresh {
            Duration::from_secs(10)
        } else {
            Duration::from_secs(CLI_LATEST_CACHE_TTL_SECS)
        };
        if !map.is_empty() && ts.elapsed() < ttl {
            return map.clone();
        }
    }
    let sources = [
        ("codex", "https://registry.npmjs.org/@openai%2Fcodex/latest"),
        (
            "claude",
            "https://registry.npmjs.org/@anthropic-ai%2Fclaude-code/latest",
        ),
        (
            "gemini",
            "https://registry.npmjs.org/@google%2Fgemini-cli/latest",
        ),
    ];
    let handles: Vec<_> = sources
        .into_iter()
        .map(|(id, url)| {
            std::thread::spawn(move || (id.to_string(), fetch_npm_latest_version(url)))
        })
        .collect();
    let mut map = BTreeMap::new();
    for h in handles {
        if let Ok((id, Some(ver))) = h.join() {
            map.insert(id, ver);
        }
    }
    if !map.is_empty()
        && let Ok(mut guard) = cache.lock()
    {
        *guard = Some((Instant::now(), map.clone()));
    }
    map
}

fn classify_ssh_error(raw: &str) -> (&'static str, String) {
    let cleaned = raw
        .lines()
        .map(str::trim)
        .rfind(|l| !l.is_empty() && !l.starts_with("Warning: Permanently added"))
        .unwrap_or_else(|| raw.trim());
    let summary: String = cleaned.chars().take(220).collect();
    let low = raw.to_ascii_lowercase();
    let kind = if low.contains("permission denied")
        || low.contains("publickey")
        || low.contains("authentication failed")
    {
        "auth_denied"
    } else if low.contains("connection refused") {
        "port_refused"
    } else if low.contains("timed out")
        || low.contains("no route to host")
        || low.contains("network is unreachable")
        || low.contains("délai dépassé")
    {
        "timeout"
    } else if low.contains("host key verification failed")
        || low.contains("remote host identification has changed")
    {
        "host_key"
    } else if low.contains("could not resolve hostname") || low.contains("nodename nor servname") {
        "dns_error"
    } else {
        "ssh_error"
    };
    (kind, summary)
}

fn read_local_ssh_pubkey() -> Option<String> {
    let home = std::env::var("HOME").ok()?;
    let ssh_dir = PathBuf::from(home).join(".ssh");
    for name in ["id_ed25519.pub", "id_rsa.pub", "id_ecdsa.pub"] {
        let p = ssh_dir.join(name);
        if let Ok(content) = fs::read_to_string(&p) {
            let line = content.lines().map(str::trim).find(|l| !l.is_empty());
            if let Some(key) = line
                && (key.starts_with("ssh-") || key.starts_with("ecdsa-sha2-"))
                && key.len() <= 4096
            {
                return Some(key.to_owned());
            }
        }
    }
    None
}

fn probe_one_machine(
    machine_id: String,
    is_local: bool,
    ssh_entry: Option<BTreeMap<String, String>>,
    local_os: &str,
    local_arch: &str,
    latest_versions: &BTreeMap<String, String>,
) -> Value {
    let script = build_machine_inventory_script();
    let out = if is_local {
        Command::new("bash")
            .args(["-lc", &script])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| e.to_string())
            .and_then(|c| wait_child_bounded(c, PROBE_TIMEOUT_SECS))
    } else if valid_machine_id(&machine_id) {
        Command::new("ssh")
            .args([
                "-o",
                "BatchMode=yes",
                "-o",
                &format!("ConnectTimeout={SSH_CONNECT_TIMEOUT}"),
                &machine_id,
                "bash -s",
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| e.to_string())
            .and_then(|mut c| {
                if let Some(mut stdin) = c.stdin.take() {
                    let _ = stdin.write_all(script.as_bytes());
                }
                wait_child_bounded(c, PROBE_TIMEOUT_SECS)
            })
    } else {
        Err("identifiant machine invalide".into())
    };

    let ssh_configured = is_local || ssh_entry.is_some();
    let ssh_host = ssh_entry.as_ref().and_then(|m| m.get("hostname").cloned());
    let ssh_user = ssh_entry.as_ref().and_then(|m| m.get("user").cloned());
    let ssh_port = ssh_entry
        .as_ref()
        .and_then(|m| m.get("port").and_then(|p| p.parse::<u16>().ok()));

    let mut reachable = false;
    let mut ssh_error_kind: Option<&'static str> = None;
    let mut ssh_error: Option<String> = None;
    let mut os = String::new();
    let mut arch = String::new();
    let mut hostname = String::new();
    let mut bridget_path = String::new();
    let mut bridget_version = String::new();
    let mut worker_state = "unknown".to_string();
    let mut codex_brew_status = "ok".to_string();
    let mut macos_keychain_state = "na".to_string();
    let mut macos_keychain_saved = false;
    let mut disk_info: Value = Value::Null;
    let mut clients: Vec<Value> = Vec::new();

    match &out {
        Ok(output) if output.status.success() => {
            reachable = true;
            let text = String::from_utf8_lossy(&output.stdout);
            for line in text.lines() {
                let parts: Vec<&str> = line.split('\t').collect();
                match parts.first().copied() {
                    Some("META") if parts.len() >= 8 => {
                        os = parts[1].to_string();
                        arch = parts[2].to_string();
                        hostname = parts[3].to_string();
                        bridget_path = parts[4].to_string();
                        bridget_version = parts[5].to_string();
                        worker_state = parts[6].to_string();
                        codex_brew_status = parts[7].to_string();
                        if parts.len() >= 9 {
                            macos_keychain_state = parts[8].to_string();
                        }
                        macos_keychain_saved = parts.get(9).is_some_and(|v| *v == "1");
                    }
                    Some("DISK") if parts.len() >= 3 => {
                        if let (Ok(total_kb), Ok(avail_kb)) = (
                            parts[1].trim().parse::<u64>(),
                            parts[2].trim().parse::<u64>(),
                        ) && total_kb > 0
                        {
                            let total_bytes = total_kb.saturating_mul(1024);
                            let free_bytes = avail_kb.saturating_mul(1024);
                            let free_pct =
                                ((avail_kb as f64 / total_kb as f64) * 100.0).round() as u8;
                            disk_info = json!({
                                "free_bytes": free_bytes,
                                "total_bytes": total_bytes,
                                "free_pct": free_pct,
                                "low_disk": free_pct < 15
                            });
                        }
                    }
                    Some("CLI") if parts.len() >= 5 => {
                        let cid = parts[1];
                        if let Some(cat) = catalog_item(cid) {
                            let installed = parts[2] == "present";
                            let version = parts[4].trim();
                            let latest = latest_versions.get(cat.id).map(String::as_str);
                            let update_status = compare_cli_version(installed, version, latest);
                            clients.push(json!({
                                "id": cat.id,
                                "label": cat.label,
                                "binary": cat.binary,
                                "installed": installed,
                                "path": parts[3],
                                "version": version,
                                "latest_version": latest,
                                "update_status": update_status,
                                "install_summary": cat.install_summary,
                                "update_summary": cat.update_summary,
                                "login_hint": cat.login_hint,
                            }));
                        }
                    }
                    _ => {}
                }
            }
        }
        Ok(output) => {
            let stderr = String::from_utf8_lossy(&output.stderr);
            let (kind, msg) = classify_ssh_error(&stderr);
            ssh_error_kind = Some(kind);
            if !msg.is_empty() {
                ssh_error = Some(msg);
            }
        }
        Err(err) => {
            let (kind, msg) = classify_ssh_error(err);
            ssh_error_kind = Some(kind);
            if !msg.is_empty() {
                ssh_error = Some(msg);
            }
        }
    }
    if clients.is_empty() {
        for cat in CLI_CATALOG {
            let latest = latest_versions.get(cat.id).map(String::as_str);
            clients.push(json!({
                "id": cat.id,
                "label": cat.label,
                "binary": cat.binary,
                "installed": false,
                "path": "",
                "version": "",
                "latest_version": latest,
                "update_status": "not_installed",
                "install_summary": cat.install_summary,
                "update_summary": cat.update_summary,
                "login_hint": cat.login_hint,
            }));
        }
    }

    let can_sync_bridget = !is_local && reachable && os == local_os && arch == local_arch;
    let mut suggested_repairs: Vec<Value> = Vec::new();
    if !is_local && !reachable {
        suggested_repairs.push(json!({
            "action": "configure_ssh",
            "label": if ssh_configured { "Vérifier l'adresse SSH" } else { "Configurer l'alias SSH" },
            "detail": "Renseigner l'hôte, l'utilisateur et IPv4 dans ~/.ssh/config."
        }));
    }
    if codex_brew_status == "missing_link" {
        suggested_repairs.push(json!({
            "action": "fix_codex_link",
            "label": "Créer le lien /opt/homebrew/bin/codex",
            "detail": "Relie ~/.local/bin/codex au chemin Homebrew attendu par le registre natif."
        }));
    }
    if can_sync_bridget {
        suggested_repairs.push(json!({
            "action": "sync_bridget",
            "label": format!("Déployer Bridget {} et relancer le worker", env!("CARGO_PKG_VERSION")),
            "detail": "Copie le binaire local compatible (même OS/architecture) puis redémarre le worker."
        }));
    }
    if !is_local && reachable && worker_state != "running" {
        suggested_repairs.push(json!({
            "action": "restart_worker",
            "label": "Redémarrer le worker Bridget",
            "detail": "Relance le service worker (launchd ou systemd utilisateur)."
        }));
    }

    if !is_local && reachable && os == "Darwin" {
        if macos_keychain_state == "autolock_enabled" {
            suggested_repairs.push(json!({
                "action": "macos_keychain_no_autolock",
                "label": "Désactiver le verrouillage auto du trousseau",
                "detail": "Empêche macOS de reverrouiller le trousseau en veille (évite les blocages Claude Code et Cursor en SSH)."
            }));
        } else if macos_keychain_state == "locked" {
            suggested_repairs.push(json!({
                "action": "macos_keychain_unlock_guide",
                "label": "Déverrouiller le trousseau macOS",
                "detail": "Conserve le mot de passe de session sur ce Mac pour rouvrir son trousseau à chaque connexion."
            }));
        }
        if macos_keychain_saved {
            suggested_repairs.push(json!({
                "action": "macos_keychain_forget",
                "label": "Oublier le mot de passe du trousseau",
                "detail": "Supprime le mot de passe conservé sur ce Mac. Bridget le redemandera à la prochaine connexion."
            }));
        }
    }

    json!({
        "machine_id": machine_id,
        "is_local": is_local,
        "reachable": reachable,
        "ssh_configured": ssh_configured,
        "ssh_hostname": ssh_host,
        "ssh_user": ssh_user,
        "ssh_port": ssh_port,
        "ssh_error_kind": ssh_error_kind,
        "ssh_error": ssh_error,
        "os": os,
        "arch": arch,
        "hostname": hostname,
        "bridget_path": bridget_path,
        "bridget_version": bridget_version,
        "worker_state": worker_state,
        "macos_keychain_state": macos_keychain_state,
        "macos_keychain_saved": macos_keychain_saved,
        "disk": disk_info,
        "can_sync_bridget": can_sync_bridget,
        "suggested_repairs": suggested_repairs,
        "clients": clients
    })
}

pub(crate) async fn route_api_machines_get(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
    Query(query): Query<MachinesQuery>,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, false) {
        return error_response(status, code, msg, &format!("Refusé : {msg}"));
    }
    let reg_override = state.registry_override_ref();
    let force_refresh =
        query.refresh.as_deref() == Some("1") || query.refresh.as_deref() == Some("true");
    let res = tokio::task::spawn_blocking(move || -> Value {
        let latest_handle = std::thread::spawn(move || fetch_latest_cli_versions(force_refresh));
        let local_m = local_machine_name();
        let ssh_path = std::env::var("HOME")
            .map(|h| PathBuf::from(h).join(".ssh/config"))
            .ok();
        let ssh_hosts = ssh_path
            .as_deref()
            .and_then(|p| fs::read_to_string(p).ok())
            .map(|t| parse_ssh_config_hosts(&t))
            .unwrap_or_default();

        let mut all_machines: BTreeSet<String> = BTreeSet::new();
        all_machines.insert(local_m.clone());
        // Spec 320 : un hôte SSH absent des registres reste affiché, hors fédération.
        let mut federation: BTreeSet<String> = BTreeSet::new();
        if let Ok((_, known, _)) = load_fleet_connections_with_machines(reg_override.as_deref()) {
            federation.extend(known.iter().cloned());
            for m in known {
                all_machines.insert(m);
            }
        }
        // Ajoute les hosts `~/.ssh/config` qui ne sont pas des alias secondaires connus.
        let alias_skip: BTreeSet<&str> = [
            "cartae.app",
            "sysle",
            "sys-le-2",
            "ksstor",
            "ks-stor",
            "orb",
        ]
        .into_iter()
        .collect();
        for h in ssh_hosts.keys() {
            if !alias_skip.contains(h.as_str()) {
                all_machines.insert(h.clone());
            }
        }

        let local_os = if cfg!(target_os = "macos") {
            "Darwin"
        } else {
            "Linux"
        };
        let local_arch = std::env::consts::ARCH;
        let local_uname_arch = match local_arch {
            "aarch64" => "arm64",
            other => other,
        };

        let latest_versions = latest_handle.join().unwrap_or_default();
        let handles: Vec<_> = all_machines
            .into_iter()
            .map(|m| {
                let is_local = m == local_m;
                let ssh_entry = ssh_hosts.get(&m).cloned();
                let los = local_os.to_string();
                let larch = local_uname_arch.to_string();
                let latest = latest_versions.clone();
                std::thread::spawn(move || {
                    probe_one_machine(m, is_local, ssh_entry, &los, &larch, &latest)
                })
            })
            .collect();
        let vault_records = load_fleet_vault_records();
        let mut machines = Vec::new();
        for h in handles {
            if let Ok(mut item) = h.join() {
                let id = item["machine_id"].as_str().unwrap_or_default().to_owned();
                item["in_federation"] = json!(federation.contains(&id));
                item["is_master"] = json!(crate::accounts_connect::is_master_host(&id));
                if let Some(vr) = vault_records.get(&id) {
                    item["deployment_mode"] = json!(vr.mode.as_str());
                    item["deployment_mode_label"] = json!(vr.mode.label_fr());
                    item["vault_configured"] = json!(
                        vr.mode == crate::ephemeral_vault::DeploymentMode::EphemeralThirdParty
                    );
                    if vr.mode == crate::ephemeral_vault::DeploymentMode::EphemeralThirdParty {
                        item["vault_paths"] = json!({
                            "cipher": vr.cipher_path,
                            "mount": vr.mount_path,
                            "skills_ram": vr.skills_path,
                            "claude_config_dir": vr.claude_config_dir,
                            "codex_home": vr.codex_home,
                        });
                    }
                }
                machines.push(item);
            }
        }
        machines.sort_by(|a, b| {
            let a_loc = a["is_local"].as_bool().unwrap_or(false);
            let b_loc = b["is_local"].as_bool().unwrap_or(false);
            b_loc
                .cmp(&a_loc)
                .then_with(|| a["machine_id"].as_str().cmp(&b["machine_id"].as_str()))
        });
        json!({
            "local_machine": local_m,
            "local_bridget_version": env!("CARGO_PKG_VERSION"),
            "local_ssh_pubkey": read_local_ssh_pubkey(),
            "latest_cli_versions": latest_versions,
            "catalog": CLI_CATALOG,
            "machines": machines
        })
    })
    .await;
    match res {
        Ok(val) => json_with_headers(StatusCode::OK, val),
        Err(e) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "machines_probe_failed",
            &e.to_string(),
            "Refusé : inventaire des machines interrompu",
        ),
    }
}

pub(crate) async fn route_api_machines_ssh_add(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
    Json(req): Json<SshAddRequest>,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, true) {
        return error_response(status, code, msg, &format!("Refusé : {msg}"));
    }
    let res = tokio::task::spawn_blocking(move || -> Result<Value, String> {
        let home = std::env::var("HOME").map_err(|_| "variable HOME absente".to_string())?;
        let ssh_config = PathBuf::from(&home).join(".ssh/config");
        upsert_ssh_config_file(
            &ssh_config,
            req.alias.trim(),
            req.hostname.trim(),
            req.user.trim(),
            req.port,
            req.ipv4_only,
        )?;
        let mut args = vec![
            "-o".to_string(),
            "BatchMode=yes".to_string(),
            "-o".to_string(),
            "ConnectTimeout=5".to_string(),
        ];
        if req.accept_host_key {
            args.push("-o".into());
            args.push("StrictHostKeyChecking=accept-new".into());
        }
        args.push(req.alias.trim().to_string());
        args.push("hostname && uname -sm".into());

        let probe = Command::new("ssh")
            .args(&args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| e.to_string())
            .and_then(|c| wait_child_bounded(c, 8));

        match probe {
            Ok(out) if out.status.success() => {
                let info = String::from_utf8_lossy(&out.stdout).trim().replace('\n', " · ");
                Ok(json!({
                    "status": "connected",
                    "alias": req.alias.trim(),
                    "detail": info,
                    "ui_state": format!("Machine {} enregistrée et joignable ({info})", req.alias.trim())
                }))
            }
            Ok(out) => {
                let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
                let copy_cmd = format!(
                    "ssh-copy-id -p {} {}@{}",
                    req.port,
                    req.user.trim(),
                    req.hostname.trim()
                );
                Ok(json!({
                    "status": "ssh_saved_unreachable",
                    "alias": req.alias.trim(),
                    "detail": err,
                    "copy_key_hint": copy_cmd,
                    "ui_state": format!("Alias {} enregistré dans ~/.ssh/config, mais accès SSH à autoriser", req.alias.trim())
                }))
            }
            Err(e) => Ok(json!({
                "status": "ssh_saved_unreachable",
                "alias": req.alias.trim(),
                "detail": e,
                "ui_state": format!("Alias {} enregistré dans ~/.ssh/config (test SSH expiré)", req.alias.trim())
            })),
        }
    })
    .await;
    match res {
        Ok(Ok(val)) => json_with_headers(StatusCode::OK, val),
        Ok(Err(e)) => error_response(
            StatusCode::BAD_REQUEST,
            "ssh_config_invalid",
            &e,
            &format!("Refusé : {e}"),
        ),
        Err(e) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "ssh_add_join_error",
            &e.to_string(),
            "Refusé : opération interrompue",
        ),
    }
}

pub(crate) async fn route_api_machines_repair(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
    Json(req): Json<MachineRepairRequest>,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, true) {
        return error_response(status, code, msg, &format!("Refusé : {msg}"));
    }
    if !valid_machine_id(&req.machine_id) {
        return error_response(
            StatusCode::BAD_REQUEST,
            "invalid_machine_id",
            "Identifiant de machine invalide.",
            "Refusé : identifiant de machine invalide",
        );
    }
    if !matches!(
        req.action.as_str(),
        "fix_codex_link" | "restart_worker" | "sync_bridget" | "macos_keychain_no_autolock"
    ) {
        return error_response(
            StatusCode::BAD_REQUEST,
            "unknown_repair_action",
            "Action de réparation non reconnue.",
            "Refusé : action inconnue",
        );
    }
    let res = tokio::task::spawn_blocking(move || -> Result<Value, String> {
        let local_m = local_machine_name();
        let is_local = req.machine_id == local_m;
        let m = req.machine_id.clone();

        let run_remote = |script: &str| -> Result<String, String> {
            let out = if is_local {
                Command::new("bash")
                    .args(["-lc", script])
                    .stdin(Stdio::null())
                    .stdout(Stdio::piped())
                    .stderr(Stdio::piped())
                    .spawn()
                    .map_err(|e| e.to_string())
                    .and_then(|c| wait_child_bounded(c, 30))?
            } else {
                Command::new("ssh")
                    .args([
                        "-o",
                        "BatchMode=yes",
                        "-o",
                        &format!("ConnectTimeout={SSH_CONNECT_TIMEOUT}"),
                        &m,
                        script,
                    ])
                    .stdin(Stdio::null())
                    .stdout(Stdio::piped())
                    .stderr(Stdio::piped())
                    .spawn()
                    .map_err(|e| e.to_string())
                    .and_then(|c| wait_child_bounded(c, 30))?
            };
            let combined = format!(
                "{}{}",
                String::from_utf8_lossy(&out.stdout),
                String::from_utf8_lossy(&out.stderr)
            );
            if out.status.success() {
                Ok(combined.trim().to_string())
            } else {
                Err(if combined.trim().is_empty() {
                    format!("échec commande (code {:?})", out.status.code())
                } else {
                    combined.trim().to_string()
                })
            }
        };

        match req.action.as_str() {
            "macos_keychain_no_autolock" => {
                let script = format!(
                    "{}security set-keychain-settings \"$HOME/Library/Keychains/login.keychain-db\" && \
                    security show-keychain-info \"$HOME/Library/Keychains/login.keychain-db\" 2>&1",
                    crate::keychain_unlock::PRELUDE
                );
                let detail = run_remote(&script).map_err(|e| {
                    if e.contains("User interaction is not allowed") {
                        format!(
                            "Le trousseau est verrouillé sur {m}. Choisissez « Déverrouiller le trousseau macOS » pour cette machine, puis recommencez."
                        )
                    } else {
                        e
                    }
                })?;
                Ok(json!({
                    "status": "ok",
                    "action": "macos_keychain_no_autolock",
                    "detail": detail,
                    "ui_state": format!("Verrouillage automatique du trousseau désactivé sur {m}")
                }))
            }
            "fix_codex_link" => {
                let script = "if [ -d /opt/homebrew/bin ] && [ -x \"$HOME/.local/bin/codex\" ]; then \
                    ln -sfn \"$HOME/.local/bin/codex\" /opt/homebrew/bin/codex && /opt/homebrew/bin/codex --version; \
                    else echo 'Codex introuvable dans ~/.local/bin ou /opt/homebrew/bin absent' >&2; exit 1; fi";
                let detail = run_remote(script)?;
                Ok(json!({
                    "status": "ok",
                    "action": "fix_codex_link",
                    "detail": detail,
                    "ui_state": format!("Lien Codex réparé sur {m} ({detail})")
                }))
            }
            "restart_worker" => {
                let label = format!("com.bridget.worker.{m}");
                let script = format!(
                    "if [ \"$(uname -s)\" = Darwin ]; then \
                       launchctl kickstart -k \"gui/$(id -u)/{label}\" && echo 'worker launchd redémarré'; \
                     else \
                       systemctl --user restart bridget-worker.service && echo 'worker systemd redémarré'; \
                     fi"
                );
                let detail = run_remote(&script)?;
                Ok(json!({
                    "status": "ok",
                    "action": "restart_worker",
                    "detail": detail,
                    "ui_state": format!("Worker Bridget redémarré sur {m}")
                }))
            }
            "sync_bridget" => {
                if is_local {
                    return Err("la machine locale exécute déjà cette version".into());
                }
                let exe = std::env::current_exe().map_err(|e| e.to_string())?;
                let local_os = if cfg!(target_os = "macos") { "Darwin" } else { "Linux" };
                let local_arch = match std::env::consts::ARCH {
                    "aarch64" => "arm64",
                    other => other,
                };
                let remote_info = run_remote("uname -sm")?;
                let expected = format!("{local_os} {local_arch}");
                if remote_info.trim() != expected {
                    return Err(format!(
                        "architecture différente ({remote_info} vs {expected}) : utiliser un build compatible"
                    ));
                }
                let tag = crate::build_info::BUILD_ID;
                let safe_tag = if valid_machine_id(tag) {
                    tag.to_string()
                } else {
                    format!("console-{}", env!("CARGO_PKG_VERSION"))
                };
                run_remote(&format!(
                    "mkdir -p \"$HOME/.local/lib/bridget-communication/{safe_tag}/bin\" && chmod 700 \"$HOME/.local/lib/bridget-communication/{safe_tag}\""
                ))?;
                let dest = format!("{m}:.local/lib/bridget-communication/{safe_tag}/bin/bridget.new");
                let scp = Command::new("scp")
                    .args(["-q", "-o", "BatchMode=yes"])
                    .arg(&exe)
                    .arg(&dest)
                    .stdin(Stdio::null())
                    .stdout(Stdio::piped())
                    .stderr(Stdio::piped())
                    .spawn()
                    .map_err(|e| e.to_string())
                    .and_then(|c| wait_child_bounded(c, 60))?;
                if !scp.status.success() {
                    return Err(format!(
                        "copie binaire échouée : {}",
                        String::from_utf8_lossy(&scp.stderr).trim()
                    ));
                }
                let label = format!("com.bridget.worker.{m}");
                let activate = format!(
                    "chmod 755 \"$HOME/.local/lib/bridget-communication/{safe_tag}/bin/bridget.new\" && \
                     mv -f \"$HOME/.local/lib/bridget-communication/{safe_tag}/bin/bridget.new\" \"$HOME/.local/lib/bridget-communication/{safe_tag}/bin/bridget\" && \
                     ln -sfn \"$HOME/.local/lib/bridget-communication/{safe_tag}/bin/bridget\" \"$HOME/.local/bin/bridget\" && \
                     if [ \"$(uname -s)\" = Darwin ]; then launchctl kickstart -k \"gui/$(id -u)/{label}\" >/dev/null 2>&1 || true; \
                     else systemctl --user restart bridget-worker.service >/dev/null 2>&1 || true; fi && \
                     \"$HOME/.local/bin/bridget\" --version"
                );
                let ver = run_remote(&activate)?;
                Ok(json!({
                    "status": "ok",
                    "action": "sync_bridget",
                    "detail": ver,
                    "ui_state": format!("Bridget déployé sur {m} ({ver}) et worker redémarré")
                }))
            }
            _ => Err("action inconnue".into()),
        }
    })
    .await;

    match res {
        Ok(Ok(val)) => json_with_headers(StatusCode::OK, val),
        Ok(Err(e)) => error_response(
            StatusCode::BAD_REQUEST,
            "repair_failed",
            &e,
            &format!("Refusé : {e}"),
        ),
        Err(e) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "repair_join_error",
            &e.to_string(),
            "Refusé : réparation interrompue",
        ),
    }
}

pub(crate) fn build_client_deploy_script(
    client_id: &str,
    update_mode: bool,
) -> Result<String, String> {
    let header = "set -e\nexport PATH=\"$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:$PATH\"\necho '::step::1::Préparation de l’environnement'\n";
    let body = match (client_id, update_mode) {
        ("claude", true) => {
            "echo '::step::2::Mise à jour officielle de Claude Code'\nclaude update\necho '::step::3::Vérification de la version'\nclaude --version"
        }
        ("claude", false) => {
            "echo '::step::2::Téléchargement et installation de Claude Code'\ntmp=$(mktemp)\ntrap 'rm -f \"$tmp\"' EXIT\ncurl -fsSL https://claude.ai/install.sh -o \"$tmp\"\nbash \"$tmp\" </dev/null\nexport PATH=\"$HOME/.local/bin:$PATH\"\necho '::step::3::Vérification de la version'\nclaude --version"
        }
        ("codex", true) => {
            "echo '::step::2::Mise à jour officielle de Codex'\nif [ \"$(uname -s)\" = Darwin ] && command -v brew >/dev/null 2>&1 && brew list --cask codex >/dev/null 2>&1; then \
               brew upgrade --cask codex; \
             else \
               codex update; \
             fi\necho '::step::3::Vérification de la version'\ncodex --version"
        }
        ("codex", false) => {
            "echo '::step::2::Téléchargement et installation de Codex'\ntmp=$(mktemp)\ntrap 'rm -f \"$tmp\"' EXIT\ncurl -fsSL https://chatgpt.com/codex/install.sh -o \"$tmp\"\nsh \"$tmp\" </dev/null\nexport PATH=\"$HOME/.local/bin:/opt/homebrew/bin:$PATH\"\nif [ \"$(uname -s)\" = Darwin ] && [ -d /opt/homebrew/bin ] && [ ! -e /opt/homebrew/bin/codex ] && [ -x \"$HOME/.local/bin/codex\" ]; then ln -s \"$HOME/.local/bin/codex\" /opt/homebrew/bin/codex; fi\necho '::step::3::Vérification de la version'\ncodex --version"
        }
        ("antigravity", true) => {
            "echo '::step::2::Mise à jour officielle d’Antigravity'\nagy update\necho '::step::3::Vérification de la version'\nagy --version"
        }
        ("antigravity", false) => {
            "echo '::step::2::Téléchargement et installation d’Antigravity'\ntmp=$(mktemp)\ntrap 'rm -f \"$tmp\"' EXIT\ncurl -fsSL https://antigravity.google/cli/install.sh -o \"$tmp\"\nsh \"$tmp\" </dev/null\nexport PATH=\"$HOME/.local/bin:$PATH\"\necho '::step::3::Vérification de la version'\nagy --version"
        }
        ("cursor", _) => {
            "echo '::step::2::Téléchargement et installation de Cursor CLI'\ntmp=$(mktemp)\ntrap 'rm -f \"$tmp\"' EXIT\ncurl -fsSL https://cursor.com/install -o \"$tmp\"\nbash \"$tmp\" </dev/null\nexport PATH=\"$HOME/.local/bin:$PATH\"\necho '::step::3::Vérification de la version'\np=$(command -v cursor-agent)\nv=$(\"$p\" --version 2>/dev/null | head -n 1 || true)\nif [ -z \"$v\" ]; then target=$(readlink \"$p\" 2>/dev/null || true); v=$(basename \"$(dirname \"$target\")\" 2>/dev/null || echo 'installé'); fi\nprintf '%s\\n' \"$v\""
        }
        ("gemini", update) => {
            let pkg = if update {
                "@google/gemini-cli@latest"
            } else {
                "@google/gemini-cli"
            };
            return Ok(format!(
                "{header}command -v node >/dev/null 2>&1 || {{ echo 'Node.js 20+ requis pour Gemini CLI' >&2; exit 1; }}\n\
                 node -e 'process.exit(Number(process.versions.node.split(\".\")[0]) >= 20 ? 0 : 1)' || {{ echo 'Node.js 20+ requis pour Gemini CLI' >&2; exit 1; }}\n\
                 echo '::step::2::Installation npm de {pkg}'\n\
                 npm install --global --prefix \"$HOME/.local\" --no-fund --no-audit {pkg} </dev/null\n\
                 echo '::step::3::Vérification de la version'\n\
                 gemini --version\n"
            ));
        }
        _ => {
            return Err(format!(
                "client CLI inconnu ou non pris en charge : {client_id}"
            ));
        }
    };
    Ok(format!("{header}{body}\n"))
}

fn pump_deploy_stream<R: std::io::Read>(reader: R, job: Arc<Mutex<DeployJob>>, is_stdout: bool) {
    let mut buf = BufReader::new(reader);
    let mut line = Vec::new();
    loop {
        line.clear();
        match buf.read_until(b'\n', &mut line) {
            Ok(0) | Err(_) => break,
            Ok(_) => {
                let text = crate::accounts_connect::strip_ansi(&String::from_utf8_lossy(&line));
                let trimmed = text.trim();
                let mut guard = job.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(rest) = trimmed.strip_prefix("::step::")
                    && let Some((num_s, lbl)) = rest.split_once("::")
                    && let Ok(idx) = num_s.parse::<u8>()
                {
                    guard.step_index = idx;
                    guard.step_label = lbl.to_string();
                    if guard.log.len() < MAX_DEPLOY_LOG_BYTES {
                        guard.log.push_str(&format!("\n▸ [{idx}/3] {lbl}\n"));
                    }
                    continue;
                }
                if is_stdout && !trimmed.is_empty() {
                    guard.last_stdout_line = trimmed.to_string();
                }
                if guard.log.len() < MAX_DEPLOY_LOG_BYTES {
                    guard.log.push_str(&text);
                }
            }
        }
    }
}

pub(crate) async fn route_api_clients_deploy(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
    Json(req): Json<ClientDeployRequest>,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, true) {
        return error_response(status, code, msg, &format!("Refusé : {msg}"));
    }
    if !valid_machine_id(&req.machine_id) {
        return error_response(
            StatusCode::BAD_REQUEST,
            "invalid_machine_id",
            "Identifiant de machine invalide.",
            "Refusé : machine invalide",
        );
    }
    let Some(cat) = catalog_item(&req.client_id) else {
        return error_response(
            StatusCode::BAD_REQUEST,
            "unknown_client",
            "Client CLI inconnu (autorisés : claude, codex, antigravity, cursor, gemini).",
            "Refusé : client CLI non catalogué",
        );
    };
    let update_mode = req.mode == "update";
    let script = match build_client_deploy_script(cat.id, update_mode) {
        Ok(s) => s,
        Err(e) => {
            return error_response(
                StatusCode::BAD_REQUEST,
                "invalid_client",
                &e,
                &format!("Refusé : {e}"),
            );
        }
    };

    let machine = req.machine_id.clone();
    let local_m = local_machine_name();
    let is_local = machine == local_m;
    let spawn_res = if is_local {
        Command::new("bash")
            .args(["-lc", &script])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
    } else {
        Command::new("ssh")
            .args([
                "-o",
                "BatchMode=yes",
                "-o",
                &format!("ConnectTimeout={SSH_CONNECT_TIMEOUT}"),
                &machine,
                "bash -s",
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
    };

    let mut child = match spawn_res {
        Ok(c) => c,
        Err(e) => {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "deploy_spawn_failed",
                &e.to_string(),
                "Refusé : impossible de démarrer le déploiement",
            );
        }
    };
    if !is_local && let Some(mut stdin) = child.stdin.take() {
        let payload = script.into_bytes();
        std::thread::spawn(move || {
            let _ = stdin.write_all(&payload);
        });
    }
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let child_handle = Arc::new(Mutex::new(Some(child)));
    let job_id = uuid::Uuid::new_v4().simple().to_string();
    let job = Arc::new(Mutex::new(DeployJob {
        owner_session_id: state.session_id_ref().to_string(),
        machine_id: machine.clone(),
        label: cat.label.to_string(),
        update_mode,
        login_hint: cat.login_hint.to_string(),
        started_at: Instant::now(),
        step_index: 1,
        step_label: format!("Connexion à {machine}…"),
        log: format!(
            "Démarrage {} de {} sur {}…\n",
            if update_mode {
                "de la mise à jour"
            } else {
                "de l'installation"
            },
            cat.label,
            machine
        ),
        last_stdout_line: String::new(),
        running: true,
        exit_code: None,
        child: child_handle.clone(),
    }));
    {
        let mut map = state.deploy_jobs_lock();
        if map.len() >= 16 {
            map.retain(|_, j| j.lock().unwrap_or_else(|e| e.into_inner()).running);
        }
        map.insert(job_id.clone(), job.clone());
    }
    if let Some(out) = stdout {
        let j = job.clone();
        std::thread::spawn(move || pump_deploy_stream(out, j, true));
    }
    if let Some(err) = stderr {
        let j = job.clone();
        std::thread::spawn(move || pump_deploy_stream(err, j, false));
    }
    {
        let j = job.clone();
        std::thread::spawn(move || {
            let deadline = Instant::now() + Duration::from_secs(INSTALL_TIMEOUT_SECS);
            let exit = loop {
                let status = {
                    let mut g = child_handle.lock().unwrap_or_else(|e| e.into_inner());
                    match g.as_mut() {
                        Some(c) => match c.try_wait() {
                            Ok(Some(st)) => {
                                *g = None;
                                Some(st.code().unwrap_or(-1))
                            }
                            Ok(None) if Instant::now() >= deadline => {
                                let _ = c.kill();
                                let _ = c.wait();
                                *g = None;
                                Some(-2)
                            }
                            Ok(None) => None,
                            Err(_) => {
                                *g = None;
                                Some(-1)
                            }
                        },
                        None => Some(-1),
                    }
                };
                if let Some(code) = status {
                    break code;
                }
                std::thread::sleep(Duration::from_millis(80));
            };
            let mut guard = j.lock().unwrap_or_else(|e| e.into_inner());
            guard.running = false;
            guard.exit_code = Some(exit);
            if exit == 0 {
                guard.step_index = 3;
                guard.step_label = "Terminé avec succès".into();
                guard.log.push_str("\n✓ Opération terminée avec succès.\n");
            } else if exit == -2 {
                guard.step_label = "Délai dépassé".into();
                guard.log.push_str("\n✕ Délai maximal dépassé.\n");
            } else {
                guard.step_label = format!("Échec (code {exit})");
                guard.log.push_str(&format!("\n✕ Échec (code {exit}).\n"));
            }
        });
    }

    json_with_headers(
        StatusCode::OK,
        json!({
            "job_id": job_id,
            "machine_id": machine,
            "client_id": cat.id,
            "label": cat.label,
            "login_hint": cat.login_hint
        }),
    )
}

pub(crate) async fn route_api_clients_deploy_poll(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
    Query(query): Query<DeployPollQuery>,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, false) {
        return error_response(status, code, msg, &format!("Refusé : {msg}"));
    }
    let Some(job_id) = query.job.as_deref() else {
        return error_response(
            StatusCode::BAD_REQUEST,
            "job_required",
            "Identifiant job requis.",
            "Refusé : job absent",
        );
    };
    let job = state.deploy_jobs_lock().get(job_id).cloned();
    let Some(job) = job else {
        return error_response(
            StatusCode::NOT_FOUND,
            "job_unknown",
            "Tâche de déploiement inconnue.",
            "Refusé : tâche inconnue",
        );
    };
    let guard = job.lock().unwrap_or_else(|e| e.into_inner());
    if guard.owner_session_id != state.session_id_ref() {
        return error_response(
            StatusCode::FORBIDDEN,
            "job_forbidden",
            "Cette tâche appartient à une autre session.",
            "Refusé : tâche étrangère",
        );
    }
    let mut safe_offset = query.offset.unwrap_or(0).min(guard.log.len());
    while safe_offset > 0 && !guard.log.is_char_boundary(safe_offset) {
        safe_offset -= 1;
    }
    let chunk = &guard.log[safe_offset..];
    let elapsed_secs = guard.started_at.elapsed().as_secs();
    let percent = if !guard.running {
        100
    } else {
        match guard.step_index {
            0 | 1 => 18,
            2 => (45 + (elapsed_secs.min(40) as u8)).min(88),
            _ => 92,
        }
    };
    let version = if guard.last_stdout_line.is_empty() {
        "installé".to_string()
    } else {
        guard.last_stdout_line.clone()
    };
    let verb = if guard.update_mode {
        "mis à jour"
    } else {
        "installé"
    };
    let ui_state = if guard.running {
        guard.step_label.clone()
    } else if guard.exit_code == Some(0) {
        format!(
            "{} {verb} sur {} ({version})",
            guard.label, guard.machine_id
        )
    } else {
        format!(
            "Échec {} de {} sur {} (code {})",
            if guard.update_mode {
                "mise à jour"
            } else {
                "installation"
            },
            guard.label,
            guard.machine_id,
            guard.exit_code.unwrap_or(-1)
        )
    };
    json_with_headers(
        StatusCode::OK,
        json!({
            "running": guard.running,
            "exit_code": guard.exit_code,
            "elapsed_secs": elapsed_secs,
            "step_index": guard.step_index,
            "step_label": guard.step_label,
            "percent": percent,
            "version": version,
            "login_hint": guard.login_hint,
            "ui_state": ui_state,
            "chunk": chunk,
            "next_offset": guard.log.len()
        }),
    )
}

pub(crate) async fn route_api_clients_deploy_cancel(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
    Json(req): Json<DeployCancelRequest>,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, true) {
        return error_response(status, code, msg, &format!("Refusé : {msg}"));
    }
    let job = state.deploy_jobs_lock().get(&req.job_id).cloned();
    let Some(job) = job else {
        return error_response(
            StatusCode::NOT_FOUND,
            "job_unknown",
            "Tâche inconnue.",
            "Refusé : tâche inconnue",
        );
    };
    let child_handle = {
        let guard = job.lock().unwrap_or_else(|e| e.into_inner());
        if guard.owner_session_id != state.session_id_ref() {
            return error_response(
                StatusCode::FORBIDDEN,
                "job_forbidden",
                "Tâche étrangère.",
                "Refusé : tâche étrangère",
            );
        }
        guard.child.clone()
    };
    {
        let mut g = child_handle.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(c) = g.as_mut() {
            let pid = c.id();
            let _ = Command::new("kill")
                .args(["-TERM", &pid.to_string()])
                .status();
        }
    }
    json_with_headers(StatusCode::OK, json!({ "status": "cancelled" }))
}

// ---------------------------------------------------------------------------
// Lot 3 — Quotas restants par abonnement (0 jeton LLM)
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
pub(crate) struct UsageQuery {
    pub provider: Option<String>,
}

#[derive(Deserialize, Default)]
pub(crate) struct UsageRefreshRequest {
    pub provider: Option<String>,
    pub subscription_id: Option<String>,
}

pub(crate) async fn route_api_usage_get(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
    axum::extract::Query(query): axum::extract::Query<UsageQuery>,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, false) {
        return error_response(status, code, msg, &format!("Refusé : {msg}"));
    }
    let reg = state.registry_override_ref();
    let provider = query.provider;
    let res = tokio::task::spawn_blocking(move || {
        crate::usage_quotas::usage_api_payload(provider.as_deref(), false, reg.as_deref())
    })
    .await;
    match res {
        Ok(Ok(val)) => json_with_headers(StatusCode::OK, val),
        Ok(Err(e)) => error_response(
            StatusCode::BAD_REQUEST,
            "usage_unavailable",
            &e,
            &format!("Refusé : {e}"),
        ),
        Err(e) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "usage_join_error",
            &e.to_string(),
            "Lecture des quotas interrompue",
        ),
    }
}

pub(crate) async fn route_api_usage_refresh(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
    payload: Option<Json<UsageRefreshRequest>>,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, true) {
        return error_response(status, code, msg, &format!("Refusé : {msg}"));
    }
    let reg = state.registry_override_ref();
    let (provider, sub_id) = match payload {
        Some(Json(p)) => (p.provider, p.subscription_id),
        None => (None, None),
    };
    let res = tokio::task::spawn_blocking(move || {
        crate::usage_quotas::usage_api_payload_targeted(
            provider.as_deref(),
            sub_id.as_deref(),
            true,
            reg.as_deref(),
        )
    })
    .await;
    match res {
        Ok(Ok(val)) => json_with_headers(StatusCode::OK, val),
        Ok(Err(e)) => error_response(
            StatusCode::BAD_REQUEST,
            "usage_refresh_failed",
            &e,
            &format!("Refusé : {e}"),
        ),
        Err(e) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "usage_join_error",
            &e.to_string(),
            "Actualisation des quotas interrompue",
        ),
    }
}

// ---------------------------------------------------------------------------
// Lot 4 — Mises à jour automatiques paramétrables de la flotte (par serveur)
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
pub(crate) struct UpdatesPolicyRequest {
    pub automatic: Option<bool>,
    pub host: Option<String>,
    pub mode: Option<String>,
}

#[derive(Deserialize)]
pub(crate) struct UpdatesInstallRequest {
    pub version: String,
}

pub(crate) async fn route_api_updates_status(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, false) {
        return error_response(status, code, msg, &format!("Refusé : {msg}"));
    }
    let res = tokio::task::spawn_blocking(|| {
        crate::updates::admin_request(bridget_transport::protocol::UpdateRequest::Status)
    })
    .await;
    match res {
        Ok(Ok(val)) => json_with_headers(StatusCode::OK, val),
        Ok(Err(e)) => error_response(
            StatusCode::BAD_GATEWAY,
            "updates_unavailable",
            &e,
            &format!("Mises à jour indisponibles : {e}"),
        ),
        Err(e) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "updates_join_error",
            &e.to_string(),
            "Lecture des mises à jour interrompue",
        ),
    }
}

pub(crate) async fn route_api_updates_policy(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
    Json(req): Json<UpdatesPolicyRequest>,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, true) {
        return error_response(status, code, msg, &format!("Refusé : {msg}"));
    }
    let update_req = if let (Some(host), Some(mode)) = (req.host, req.mode) {
        bridget_transport::protocol::UpdateRequest::SetHostMode { host, mode }
    } else if let Some(automatic) = req.automatic {
        bridget_transport::protocol::UpdateRequest::Configure { automatic }
    } else {
        return error_response(
            StatusCode::BAD_REQUEST,
            "invalid_updates_policy",
            "Indiquez soit `automatic`, soit `host` + `mode` (`auto`, `manual`, `default`).",
            "Refusé : paramètres de mise à jour incomplets",
        );
    };
    let res = tokio::task::spawn_blocking(move || crate::updates::admin_request(update_req)).await;
    match res {
        Ok(Ok(val)) => json_with_headers(StatusCode::OK, val),
        Ok(Err(e)) => error_response(
            StatusCode::BAD_REQUEST,
            "updates_policy_refused",
            &e,
            &format!("Refusé : {e}"),
        ),
        Err(e) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "updates_join_error",
            &e.to_string(),
            "Mise à jour de la politique interrompue",
        ),
    }
}

pub(crate) async fn route_api_updates_check(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, true) {
        return error_response(status, code, msg, &format!("Refusé : {msg}"));
    }
    let res = tokio::task::spawn_blocking(|| {
        crate::updates::admin_request(bridget_transport::protocol::UpdateRequest::Check)
    })
    .await;
    match res {
        Ok(Ok(val)) => json_with_headers(StatusCode::OK, val),
        Ok(Err(e)) => error_response(
            StatusCode::BAD_GATEWAY,
            "updates_check_failed",
            &e,
            &format!("Vérification refusée : {e}"),
        ),
        Err(e) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "updates_join_error",
            &e.to_string(),
            "Vérification interrompue",
        ),
    }
}

pub(crate) async fn route_api_updates_install(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
    Json(req): Json<UpdatesInstallRequest>,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, true) {
        return error_response(status, code, msg, &format!("Refusé : {msg}"));
    }
    let version = req.version;
    let res = tokio::task::spawn_blocking(move || {
        crate::updates::admin_request(bridget_transport::protocol::UpdateRequest::Install {
            version,
        })
    })
    .await;
    match res {
        Ok(Ok(val)) => json_with_headers(StatusCode::OK, val),
        Ok(Err(e)) => error_response(
            StatusCode::BAD_REQUEST,
            "updates_install_refused",
            &e,
            &format!("Installation refusée : {e}"),
        ),
        Err(e) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "updates_join_error",
            &e.to_string(),
            "Installation interrompue",
        ),
    }
}

#[cfg(test)]
#[path = "console_admin_tests.rs"]
mod tests;

/// Dossier utilisateur réel d'une machine : local par `HOME`, distant par SSH. O(1).
fn target_home_dir(machine: &str, local_machine: &str) -> Option<String> {
    if machine == local_machine {
        return std::env::var("HOME").ok().filter(|h| h.starts_with('/'));
    }
    if !valid_machine_id(machine) {
        return None;
    }
    let out = Command::new("ssh")
        .args([
            "-o",
            "BatchMode=yes",
            "-o",
            "ConnectTimeout=8",
            machine,
            "printf %s \"$HOME\"",
        ])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    let home = String::from_utf8(out.stdout).ok()?.trim().to_string();
    (out.status.success() && home.starts_with('/') && !home.contains(char::is_whitespace))
        .then_some(home)
}

/// Spec 320 : retrait d'un serveur de la fédération, exécuté sur le maître.
#[derive(Deserialize)]
pub(crate) struct MachineRemoveRequest {
    pub machine_id: String,
    #[serde(default)]
    pub confirm: Option<String>,
    #[serde(default)]
    pub expected_sha256: Option<String>,
    #[serde(default)]
    pub local_only: bool,
    #[serde(default)]
    pub remove_ssh_config: bool,
}

fn remote_bridget_home_expr(master: &crate::accounts_connect::FederationMaster) -> String {
    if master.core_dir.is_absolute() {
        crate::accounts_connect::sh_quote(&master.core_dir.display().to_string())
    } else {
        "\"$HOME/.cache/bridget-core\"".to_string()
    }
}

fn local_ssh_config_path() -> Option<PathBuf> {
    std::env::var("HOME")
        .ok()
        .map(|h| PathBuf::from(h).join(".ssh/config"))
}

/// Exécute `bridget fleet remove-machine` sur le maître : localement si la console
/// y tourne, sinon par SSH avec le namespace du daemon maître.
fn run_fleet_remove(args: &[String]) -> Result<Value, String> {
    let master = crate::accounts_connect::resolve_federation_master().ok_or_else(|| {
        "master_unconfigured : aucun maître de fédération détecté. Démarrez le daemon maître ou définissez BRIDGET_MASTER_HOST.".to_owned()
    })?;
    let output = if master.is_local {
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        Command::new(exe)
            .arg("fleet")
            .arg("remove-machine")
            .args(args)
            .stdin(Stdio::null())
            .output()
    } else {
        let quoted = args
            .iter()
            .map(|a| crate::accounts_connect::sh_quote(a))
            .collect::<Vec<_>>()
            .join(" ");
        let home_expr = remote_bridget_home_expr(&master);
        let cmd = format!(
            "BRIDGET_HOME={home_expr} \"$HOME/.local/bin/bridget\" fleet remove-machine {quoted}"
        );
        Command::new("ssh")
            .args([
                "-o",
                "BatchMode=yes",
                "-o",
                "ConnectTimeout=8",
                &master.host,
                &cmd,
            ])
            .stdin(Stdio::null())
            .output()
    }
    .map_err(|e| format!("master_unreachable : lancement impossible ({e})"))?;
    let text = String::from_utf8_lossy(&output.stdout);
    let value: Value = serde_json::from_str(text.trim()).map_err(|_| {
        format!(
            "master_unreachable : le maître {} n'a pas rendu de réponse lisible. Vérifiez qu'il répond en SSH et qu'il exécute Bridget 0.8.54 ou plus récent ; aucune modification n'est confirmée.",
            master.host
        )
    })?;
    match value["error"].as_str() {
        Some(error) if value["status"] == "error" => Err(error.to_owned()),
        _ => Ok(value),
    }
}

async fn machines_remove(
    state: ConsoleState,
    headers: HeaderMap,
    req: MachineRemoveRequest,
    apply: bool,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, true) {
        return error_response(status, code, msg, &format!("Refusé : {msg}"));
    }
    let machine = req.machine_id.trim().to_owned();
    let sha_ok = req
        .expected_sha256
        .as_deref()
        .is_some_and(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()));
    if !valid_machine_id(&machine) || (apply && !sha_ok) {
        return error_response(
            StatusCode::BAD_REQUEST,
            "machine_remove_invalid",
            "Nom de machine ou empreinte invalide.",
            "Refusé : relancez l'aperçu",
        );
    }
    if apply && req.confirm.as_deref().map(str::trim) != Some(machine.as_str()) {
        return error_response(
            StatusCode::BAD_REQUEST,
            "confirmation_mismatch",
            &format!("confirmation_mismatch : tapez exactement « {machine} » pour confirmer."),
            "Refusé : rien n'a été retiré",
        );
    }
    let mut args = vec![machine.clone(), "--json".to_owned()];
    if apply {
        args.extend([
            "--apply".to_owned(),
            "--confirm".to_owned(),
            req.confirm.unwrap_or_default().trim().to_owned(),
            "--expect-sha".to_owned(),
            req.expected_sha256.unwrap_or_default(),
        ]);
        if req.local_only {
            args.push("--local-only".to_owned());
        }
    }
    let remove_ssh = req.remove_ssh_config;
    let local_only = req.local_only;
    match tokio::task::spawn_blocking(move || {
        let mut value = run_fleet_remove(&args)?;
        let ssh_path = local_ssh_config_path();
        if !apply {
            let ssh_info = ssh_path
                .as_deref()
                .map(|p| describe_ssh_config_host(p, &machine))
                .unwrap_or_else(|| json!({"state":"absent"}));
            let nothing_on_master = value["nothing_on_master"].as_bool().unwrap_or(false);
            if nothing_on_master && ssh_info["state"] == "absent" {
                return Err(format!(
                    "machine_not_found : « {machine} » est déjà absent du maître et de ~/.ssh/config."
                ));
            }
            value["ssh_config"] = ssh_info;
            return Ok(value);
        }
        // Avant de perdre l'accès SSH : ne pas laisser de mot de passe sur la machine retirée.
        value["keychain_forgotten"] =
            json!(!local_only && crate::keychain_unlock::forget(&machine).is_ok());
        if remove_ssh {
            value["ssh_config"] = match ssh_path.as_deref() {
                Some(path) => match remove_ssh_config_host(path, &machine) {
                    Ok(Some((aliases, backup))) => json!({
                        "state": "removed",
                        "aliases": aliases,
                        "backup": backup,
                    }),
                    Ok(None) => json!({"state": "absent"}),
                    Err(e) => json!({"state": "failed", "detail": e}),
                },
                None => json!({"state": "absent"}),
            };
        } else {
            value["ssh_config"] = json!({"state": "kept"});
        }
        Ok(value)
    })
    .await
    {
        Ok(Ok(value)) => json_with_headers(StatusCode::OK, value),
        Ok(Err(error)) => {
            let code = error
                .split(" : ")
                .next()
                .unwrap_or("machine_remove_refused")
                .to_owned();
            let status = if code.ends_with("changed") || code.ends_with("busy") {
                StatusCode::CONFLICT
            } else {
                StatusCode::BAD_REQUEST
            };
            error_response(status, &code, &error, "Refusé : rien n'a été retiré")
        }
        Err(e) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "machine_remove_interrupted",
            &e.to_string(),
            "Résultat incertain : relancez l'aperçu",
        ),
    }
}

pub(crate) async fn route_api_machines_remove_preview(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
    Json(req): Json<MachineRemoveRequest>,
) -> Response {
    machines_remove(state, headers, req, false).await
}

pub(crate) async fn route_api_machines_remove_apply(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
    Json(req): Json<MachineRemoveRequest>,
) -> Response {
    machines_remove(state, headers, req, true).await
}

fn run_bridget_accounts_on_host(
    host: &str,
    local_machine: &str,
    args: &[String],
) -> Result<Value, String> {
    let out = if host == local_machine || host == "local" {
        let exe = std::env::current_exe().unwrap_or_else(|_| PathBuf::from("bridget"));
        std::process::Command::new(exe)
            .arg("accounts")
            .args(args)
            .output()
            .map_err(|e| format!("exec local bridget : {e}"))?
    } else {
        let quoted: Vec<String> = args
            .iter()
            .map(|a| crate::accounts_connect::sh_quote(a))
            .collect();
        let remote_cmd = format!(
            "{}\"$HOME/.local/bin/bridget\" accounts {}",
            crate::keychain_unlock::PRELUDE,
            quoted.join(" ")
        );
        std::process::Command::new("ssh")
            .args([
                "-o",
                "BatchMode=yes",
                "-o",
                "ConnectTimeout=5",
                host,
                &remote_cmd,
            ])
            .output()
            .map_err(|e| format!("ssh {host} : {e}"))?
    };
    let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
    if !out.status.success() {
        return Err(if !stdout.is_empty() {
            stdout
        } else if !stderr.is_empty() {
            stderr
        } else {
            format!("commande accounts échouée sur {host} ({})", out.status)
        });
    }
    serde_json::from_str::<Value>(&stdout).or_else(|_| {
        stdout
            .lines()
            .rev()
            .find_map(|l| serde_json::from_str::<Value>(l.trim()).ok())
            .ok_or_else(|| format!("sortie JSON illisible depuis {host} : {stdout}"))
    })
}

fn load_master_arbitrage(local_machine: &str) -> crate::account_yield::AccountArbitrageFile {
    let local_path = crate::account_yield::default_arbitrage_path();
    let Some(master) = crate::accounts_connect::resolve_federation_master() else {
        return crate::account_yield::load_arbitrage_file(&local_path);
    };
    let master_arb = master.arbitrage_path();
    if master.is_local || local_machine == master.host {
        return crate::account_yield::load_arbitrage_file(&master_arb);
    }
    if let Ok(val) = run_bridget_accounts_on_host(
        &master.host,
        local_machine,
        &[
            "arbitrage-get".into(),
            "--path".into(),
            master_arb.display().to_string(),
        ],
    ) && let Ok(parsed) =
        serde_json::from_value::<crate::account_yield::AccountArbitrageFile>(val)
    {
        let _ = crate::account_yield::save_arbitrage_file(&local_path, &parsed);
        return parsed;
    }
    crate::account_yield::load_arbitrage_file(&local_path)
}

fn load_master_model_stats(
    local_machine: &str,
    arb: &crate::account_yield::AccountArbitrageFile,
) -> Vec<crate::account_yield::ModelEmpiricalStats> {
    if let Some(master) = crate::accounts_connect::resolve_federation_master()
        && let Ok(val) = run_bridget_accounts_on_host(
            &master.host,
            local_machine,
            &[
                "model-stats".into(),
                "--registry".into(),
                master.registry_path().display().to_string(),
                "--path".into(),
                master.arbitrage_path().display().to_string(),
            ],
        )
        && let Ok(stats) =
            serde_json::from_value::<Vec<crate::account_yield::ModelEmpiricalStats>>(val)
    {
        return stats;
    }
    let db = crate::account_yield::default_arbitrage_path()
        .parent()
        .map(|p| p.join("bridget.db"))
        .unwrap_or_else(|| PathBuf::from("/tmp/bridget.db"));
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    crate::account_yield::collect_model_empirical_stats(&db, arb, &[], now)
}

#[derive(Debug, Deserialize)]
pub(crate) struct AccountsSwitchRequest {
    pub engine: String,
    pub mode: String,
    #[serde(default)]
    pub machines: Vec<String>,
    #[serde(default)]
    pub pinned_account: Option<String>,
    #[serde(default)]
    pub target_connection_ids: Vec<String>,
    #[serde(default)]
    pub relay_order: Vec<String>,
}

#[derive(Debug, Deserialize)]
pub(crate) struct AccountsPrepareFleetRequest {
    pub slot: String,
    pub engine: String,
    pub machines: Vec<String>,
}

#[derive(Debug, Deserialize)]
pub(crate) struct AccountsRemoveFleetRequest {
    pub connections: Vec<String>,
    /// Faux ou absent : aperçu seulement, rien n'est modifié.
    #[serde(default)]
    pub apply: bool,
    /// Pour appliquer : l'empreinte `sha256` montrée par l'aperçu, par connexion.
    #[serde(default)]
    pub expected: std::collections::BTreeMap<String, Option<String>>,
}

#[derive(Debug, Deserialize)]
pub(crate) struct ModelTierSetRequest {
    pub model: String,
    pub tier: u8,
}

pub(crate) async fn route_api_accounts_arbitrage_get(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, false) {
        return error_response(status, code, msg, &format!("Refusé : {msg}"));
    }
    let reg = state.registry_override_ref();
    let res = tokio::task::spawn_blocking(move || -> Result<Value, String> {
        let local_machine = crate::accounts_connect::local_machine_name();
        let arb = load_master_arbitrage(&local_machine);
        let usage = crate::usage_quotas::collect_usage(None, false, reg.as_deref())?;
        let now = usage.generated_at;
        let recommendations = crate::account_yield::recommendations_from_subscriptions(
            &usage.subscriptions,
            &arb,
            now,
        );
        let model_tiers = load_master_model_stats(&local_machine, &arb);
        let (_, machines, targets) =
            crate::accounts_connect::load_fleet_connections_with_machines(reg.as_deref())
                .unwrap_or_else(|_| (local_machine.clone(), Vec::new(), Vec::new()));
        let conn_rows: Vec<Value> = targets
            .iter()
            .map(|t| {
                json!({
                    "connection_id": t.connection_id,
                    "machine_id": t.machine_id,
                    "engine": t.engine,
                    "agent_type": t.agent_type,
                    "enabled": t.enabled,
                    "managed": t.managed,
                    "display_name": t.display_name,
                    "profile_dir": t.profile_dir,
                })
            })
            .collect();
        Ok(json!({
            "generated_at": now,
            "local_machine": local_machine,
            "machines": machines,
            "policies": arb.policies,
            "last_chosen": arb.last_chosen,
            "subscription_profiles": arb.subscription_profiles,
            "plan_presets": crate::account_yield::provider_plan_presets(),
            "recommendations": recommendations,
            "model_tiers": model_tiers,
            "connections": conn_rows,
        }))
    })
    .await;
    match res {
        Ok(Ok(val)) => json_with_headers(StatusCode::OK, val),
        Ok(Err(e)) => error_response(
            StatusCode::BAD_REQUEST,
            "arbitrage_unavailable",
            &e,
            &format!("Refusé : {e}"),
        ),
        Err(e) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "arbitrage_join_error",
            &e.to_string(),
            "Lecture de l'arbitrage interrompue",
        ),
    }
}

pub(crate) async fn route_api_accounts_switch(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
    Json(req): Json<AccountsSwitchRequest>,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, true) {
        return error_response(status, code, msg, &format!("Refusé : {msg}"));
    }
    let res = tokio::task::spawn_blocking(move || -> Result<Value, String> {
        let eng = req.engine.trim().to_ascii_lowercase();
        if !matches!(eng.as_str(), "antigravity" | "claude" | "codex" | "cursor") {
            return Err(format!("fournisseur non pris en charge : {eng}"));
        }
        let parsed_mode = crate::account_yield::ArbitrageMode::parse(&req.mode)
            .ok_or_else(|| format!("mode invalide : {}", req.mode))?;
        let local_machine = crate::accounts_connect::local_machine_name();

        let master = crate::accounts_connect::resolve_federation_master().ok_or_else(|| {
            "Aucun maître de fédération détecté pour enregistrer la bascule.".to_string()
        })?;
        let master_arb = master.arbitrage_path().display().to_string();
        let master_reg = master.registry_path().display().to_string();

        // 1. Mettre à jour account-arbitrage.json sur le maître (et miroir local).
        let mut arb_args = vec![
            "arbitrage-set".to_string(),
            "--engine".to_string(),
            eng.clone(),
            "--mode".to_string(),
            parsed_mode.as_str().to_string(),
            "--path".to_string(),
            master_arb,
        ];
        if let Some(pin) = req.pinned_account.as_deref() {
            arb_args.push("--pinned".to_string());
            arb_args.push(pin.to_string());
        } else {
            arb_args.push("--pinned".to_string());
            arb_args.push(String::new());
        }
        if !req.relay_order.is_empty() {
            arb_args.push("--relay".to_string());
            arb_args.push(req.relay_order.join(","));
        }
        let _ = run_bridget_accounts_on_host(&master.host, &local_machine, &arb_args)?;
        // Miroir local immédiat.
        let local_arb = crate::account_yield::default_arbitrage_path();
        let mut local_file = crate::account_yield::load_arbitrage_file(&local_arb);
        let entry = local_file.policies.entry(eng.clone()).or_default();
        entry.mode = parsed_mode;
        entry.pinned_account = req.pinned_account.clone();
        if !req.relay_order.is_empty() {
            entry.relay_order = req.relay_order.clone();
        }
        let _ = crate::account_yield::save_arbitrage_file(&local_arb, &local_file);

        // 2. Basculer atomiquement `enabled` sur le registre maître.
        let mut switch_args = vec![
            "switch".to_string(),
            "--engine".to_string(),
            eng.clone(),
            "--registry".to_string(),
            master_reg,
        ];
        if !req.machines.is_empty() {
            switch_args.push("--machines".to_string());
            switch_args.push(req.machines.join(","));
        }
        let enable_all = parsed_mode != crate::account_yield::ArbitrageMode::Manual
            || req.target_connection_ids.is_empty();
        if enable_all {
            switch_args.push("--enable-all".to_string());
        } else {
            switch_args.push("--targets".to_string());
            switch_args.push(req.target_connection_ids.join(","));
        }
        let switch_res = run_bridget_accounts_on_host(&master.host, &local_machine, &switch_args)?;

        Ok(json!({
            "status": "ok",
            "engine": eng,
            "mode": parsed_mode.as_str(),
            "pinned_account": req.pinned_account,
            "machines": req.machines,
            "registry_switch": switch_res,
        }))
    })
    .await;
    match res {
        Ok(Ok(val)) => json_with_headers(StatusCode::OK, val),
        Ok(Err(e)) => error_response(
            StatusCode::BAD_REQUEST,
            "accounts_switch_failed",
            &e,
            &format!("Bascule refusée : {e}"),
        ),
        Err(e) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "accounts_switch_interrupted",
            &e.to_string(),
            "Bascule interrompue",
        ),
    }
}

/// Message d'échec de la préparation sur la machine cible, avec l'action à faire.
pub(crate) fn worker_prepare_error_hint(machine: &str, local_machine: &str, error: &str) -> String {
    let unreachable = [
        "Could not resolve hostname",
        "Connection refused",
        "timed out",
        "Permission denied",
        "No route to host",
    ]
    .iter()
    .any(|k| error.contains(k));
    if unreachable {
        format!(
            "{machine} : rien n'a été inscrit. Cette console ({local_machine}) ne peut pas ouvrir de connexion SSH vers {machine} ({error}). Ouvrez la console Bridget sur une machine qui joint {machine} par SSH, ou sur {machine} elle-même (`bridget ui`), puis relancez la préparation."
        )
    } else {
        format!("{machine} : rien n'a été inscrit. Préparation refusée sur la machine : {error}")
    }
}

pub(crate) async fn route_api_accounts_prepare_fleet(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
    Json(req): Json<AccountsPrepareFleetRequest>,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, true) {
        return error_response(status, code, msg, &format!("Refusé : {msg}"));
    }
    let reg = state.registry_override_ref();
    let res = tokio::task::spawn_blocking(move || -> Result<Value, String> {
        let eng = req.engine.trim().to_ascii_lowercase();
        if !matches!(eng.as_str(), "antigravity" | "claude" | "codex") {
            return Err(format!(
                "L'isolation de profil multi-comptes n'est pas prise en charge sur {eng}."
            ));
        }
        let slot_clean: String = req
            .slot
            .trim()
            .to_ascii_lowercase()
            .chars()
            .filter(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == '-' || *c == '_')
            .collect();
        if slot_clean.is_empty() || slot_clean.len() > 24 {
            return Err("Nom de compte invalide (lettres minuscules, chiffres, - ou _, max 24).".into());
        }
        if req.machines.is_empty() {
            return Err("Sélectionnez au moins un serveur.".into());
        }
        let local_machine = crate::accounts_connect::local_machine_name();
        let master = crate::accounts_connect::resolve_federation_master().ok_or_else(|| {
            "Aucun maître de fédération détecté pour préparer ce compte.".to_string()
        })?;
        let master_registry_str = master.registry_path().display().to_string();
        let (_, _, targets) =
            crate::accounts_connect::load_fleet_connections_with_machines(reg.as_deref())?;

        let mut prepared = Vec::new();
        let mut errors = Vec::new();
        for machine in &req.machines {
            let source = targets.iter().find(|t| {
                t.machine_id == *machine
                    && t.engine.eq_ignore_ascii_case(&eng)
                    && !t.managed
                    && !t.connection_id.to_ascii_lowercase().contains("glm")
                    && !t.connection_id.starts_with("detected-")
            });
            let Some(src) = source else {
                errors.push(format!("{machine} : aucune connexion principale {eng} trouvée"));
                continue;
            };
            let full_slot = format!("{eng}-{slot_clean}-{machine}");
            // Le dossier utilisateur de la machine CIBLE : le registre source peut être
            // celui du maître (Linux, /home/...) alors que la cible est un Mac (/Users/...).
            let Some(home_prefix) = target_home_dir(machine, &local_machine)
                .or_else(|| crate::accounts_connect::derive_home_prefix_from_path(&src.registry_path))
                    .or_else(|| {
                        if *machine == local_machine {
                            std::env::var("HOME").ok().filter(|h| !h.trim().is_empty())
                        } else if master.is_master_host(machine) {
                            crate::accounts_connect::derive_home_prefix_from_path(
                                &master_registry_str,
                            )
                        } else {
                            None
                        }
                    })
            else {
                errors.push(format!(
                    "{machine} : dossier utilisateur introuvable depuis le registre « {} »",
                    src.registry_path
                ));
                continue;
            };
            let profile_dir = format!(
                "{home_prefix}/.cache/bridget-core/provider-accounts/{full_slot}/{eng}"
            );

            // 1. Préparer d'abord sur la machine cible, dans le registre que son worker lit
            //    réellement (résolu sur place, jamais deviné) ; le dossier de profil y est
            //    créé en 0700. Tant que cette étape échoue, rien n'est inscrit sur le maître :
            //    aucun compte n'est annoncé disponible sans être utilisable.
            let worker_args = vec![
                "prepare-slot".to_string(),
                "--slot".to_string(),
                full_slot.clone(),
                "--from".to_string(),
                src.connection_id.clone(),
                "--machine".to_string(),
                machine.clone(),
                "--profile-dir".to_string(),
                profile_dir.clone(),
                "--create-dir".to_string(),
                "--worker-registry".to_string(),
            ];
            if let Err(we) = run_bridget_accounts_on_host(machine, &local_machine, &worker_args) {
                errors.push(worker_prepare_error_hint(machine, &local_machine, &we));
                continue;
            }
            // 2. Puis dans le registre du maître de fédération, qui route les missions.
            let master_args = vec![
                "prepare-slot".to_string(),
                "--slot".to_string(),
                full_slot.clone(),
                "--from".to_string(),
                src.connection_id.clone(),
                "--machine".to_string(),
                machine.clone(),
                "--profile-dir".to_string(),
                profile_dir.clone(),
                "--registry".to_string(),
                master_registry_str.clone(),
            ];
            match run_bridget_accounts_on_host(&master.host, &local_machine, &master_args) {
                Ok(mres) => prepared.push(mres),
                // Lu tel quel par l'utilisateur dans le Bureau et la console.
                Err(me) if me.contains("account_registry_full") => errors.push(format!(
                    "{machine} : la liste des comptes de Bridget est pleine (1024 modèles, tous comptes réunis). Ce compte n'a pas été ajouté sur cette machine ; les autres continuent de fonctionner. Retirez un compte que vous n'utilisez plus, puis recommencez. S'il est déjà connecté sur une autre machine, son quota reste utilisable là-bas."
                )),
                Err(me) => errors.push(format!(
                    "{machine} : préparé sur la machine, mais pas inscrit sur le maître {} ({me}). Relancez la préparation : elle reprend sans doublon.",
                    master.host
                )),
            }
        }
        Ok(json!({
            "status": if errors.is_empty() { "ok" } else { "partial" },
            "slot": slot_clean,
            "engine": eng,
            "prepared": prepared,
            "errors": errors,
        }))
    })
    .await;
    match res {
        Ok(Ok(val)) => json_with_headers(StatusCode::OK, val),
        Ok(Err(e)) => error_response(
            StatusCode::BAD_REQUEST,
            "prepare_fleet_failed",
            &e,
            &format!("Préparation refusée : {e}"),
        ),
        Err(e) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "prepare_fleet_interrupted",
            &e.to_string(),
            "Préparation interrompue",
        ),
    }
}

/// Motif lu tel quel par l'utilisateur. Le code reste dans le journal du service.
/// Un aperçu n'écrit jamais : son échec le dit.
pub(crate) fn remove_refusal_text(error: &str, applying: bool) -> String {
    for (code, text) in [
        (
            "account_profile_in_use",
            "Ce profil contient une connexion ou des conversations. Il est conservé.",
        ),
        (
            "account_profile_shared",
            "Une autre connexion utilise encore ce profil. Il est conservé.",
        ),
        (
            "account_not_managed",
            "Cette connexion n'est pas un profil ajouté par Bridget. Elle est conservée.",
        ),
        (
            "worker_registry_not_found",
            "Le service Bridget de cette machine ne répond pas. Relancez-le, puis recommencez.",
        ),
        (
            "account_unregistered",
            "Ce profil ne figure dans aucun registre que cette console peut modifier. Rien n'a été modifié.",
        ),
        (
            "account_machine_mismatch",
            "Ce nom de profil désigne aussi un compte d'une autre machine. Il est conservé.",
        ),
        (
            "account_still_referenced",
            "Une règle de choix des comptes nomme encore ce profil. Modifiez d'abord cette règle.",
        ),
        (
            "account_registry_changed",
            "Ce profil a changé depuis l'aperçu. Actualisez la liste, puis recommencez.",
        ),
        (
            "account_registry_busy",
            "Une autre modification des comptes est en cours. Recommencez dans un instant.",
        ),
    ] {
        if error.contains(code) {
            return text.to_string();
        }
    }
    log::warn!("retrait de compte refusé : {error}");
    if !applying {
        return "La vérification de ce profil n'a pas abouti. Rien n'a été modifié. Vérifiez que sa machine répond, puis recommencez.".to_string();
    }
    "Le retrait n'a pas pu être confirmé. Actualisez la liste pour voir l'état réel. Le détail est dans le journal de Bridget.".to_string()
}

/// Un registre à interroger, sur la machine qui le tient.
pub(crate) struct RemoveStep {
    pub host: String,
    pub args: Vec<String>,
}

/// Les registres à interroger pour ce profil : celui du service de sa machine,
/// celui où la liste l'a lu, puis la liste commune. Un même chemin sur deux
/// machines désigne deux fichiers.
pub(crate) fn remove_steps(
    row: &crate::accounts_connect::ConnectionStatus,
    profile: &str,
    master_host: &str,
    shared: &str,
) -> Vec<RemoveStep> {
    let id = row.connection_id.as_str();
    let step = |host: &str, registry: &[&str]| {
        let mut args = vec![
            "remove-slot",
            "--slot",
            id.strip_prefix("account-").unwrap_or(id),
            "--machine",
            &row.machine_id,
        ];
        args.extend(registry);
        // Le dossier se contrôle sur sa machine, même si ce registre ignore le profil.
        if host == row.machine_id {
            args.extend(["--check-profile", "--profile-dir", profile]);
        }
        RemoveStep {
            host: host.to_string(),
            args: args.into_iter().map(str::to_string).collect(),
        }
    };
    let mut steps = vec![step(&row.machine_id, &["--worker-registry"])];
    let listed = (row.registry_host.as_str(), row.registry_path.as_str());
    if !listed.0.is_empty() && !listed.1.is_empty() && listed != (master_host, shared) {
        steps.push(step(listed.0, &["--registry", listed.1]));
    }
    steps.push(step(master_host, &["--registry", shared]));
    steps
}

/// Interroge tous les registres avant d'écrire, puis retire le profil de ceux qui
/// le connaissent, la liste commune en dernier : tant qu'elle garde la ligne, une
/// relance retrouve le profil et reprend. L'empreinte montrée est celle du dernier
/// registre qui connaît le profil. Rend vrai si le retrait s'est arrêté en route.
pub(crate) fn run_remove_steps(
    steps: &[RemoveStep],
    shown: Option<&str>,
    apply: bool,
    run: &mut dyn FnMut(&RemoveStep, Option<&str>) -> Result<Value, String>,
) -> Result<(Value, bool), String> {
    let mut known = Vec::new();
    for step in steps {
        let view = run(step, None)?;
        if view["status"] != "absent" {
            known.push((step, view));
        }
    }
    let (_, last) = known.last().ok_or("account_unregistered")?;
    let last = last.clone();
    if !apply {
        return Ok((last, false));
    }
    if shown.is_none() || shown != last["sha256"].as_str() {
        return Err("account_registry_changed".into());
    }
    for (rank, (step, view)) in known.iter().enumerate() {
        let sha = view["sha256"].as_str().ok_or("account_registry_changed")?;
        if let Err(error) = run(step, Some(sha)) {
            if rank == 0 {
                return Err(error);
            }
            log::warn!("retrait de compte incomplet : {error}");
            return Ok((last, true));
        }
    }
    Ok((last, false))
}

/// Seul un profil constaté déconnecté se retire : un état inconnu, une machine
/// muette ou un trousseau verrouillé ne prouvent rien.
pub(crate) fn remove_state_refusal(
    row: Option<&crate::accounts_connect::ConnectionStatus>,
) -> Option<String> {
    let Some(row) = row else {
        return Some(
            "Cette connexion n'apparaît plus dans la liste de cette console. Actualisez-la.".into(),
        );
    };
    if !row.managed || !row.connection_id.starts_with("account-") {
        return Some(remove_refusal_text("account_not_managed", false));
    }
    match row.auth_state.as_str() {
        "unauthenticated" => None,
        "authenticated" => Some(
            "Ce compte est connecté sur cette machine. Déconnectez-le avant de le retirer.".into(),
        ),
        _ => Some("L'état de cette connexion n'a pas pu être vérifié. Elle est conservée.".into()),
    }
}

/// Retire des profils inutilisés de leur machine, puis du maître. Un aperçu
/// refait exactement les mêmes contrôles ; l'application les refait tous.
pub(crate) async fn route_api_accounts_remove_fleet(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
    Json(req): Json<AccountsRemoveFleetRequest>,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, true) {
        return error_response(status, code, msg, &format!("Refusé : {msg}"));
    }
    let reg = state.registry_override_ref();
    let res = tokio::task::spawn_blocking(move || -> Result<Value, String> {
        if req.connections.is_empty() || req.connections.len() > 16 {
            return Err("Choisissez entre 1 et 16 profils à retirer.".into());
        }
        let local_machine = crate::accounts_connect::local_machine_name();
        let master = crate::accounts_connect::resolve_federation_master()
            .ok_or_else(|| "Aucun maître de fédération détecté.".to_string())?;
        let status = crate::accounts_connect::collect_fleet_status(reg.as_deref())?;
        let arbitrage = load_master_arbitrage(&local_machine);
        let shared = master.registry_path().display().to_string();
        let mut items = Vec::new();
        let mut freed = 0u64;
        for id in req.connections.iter().collect::<std::collections::BTreeSet<_>>() {
            let row = status.connections.iter().find(|c| c.connection_id == *id);
            // Une ligne peut représenter plusieurs connexions du même dossier.
            let holders = status
                .connections
                .iter()
                .filter(|c| c.connection_id == *id || c.covered_connections.contains(id))
                .count();
            let grouped = row.is_none() && holders > 0;
            // La console épingle un profil jamais vérifié par moteur, machine et dossier.
            let place = row.map(|row| {
                let folder = row.profile_dir.as_deref().unwrap_or("default");
                format!("{}:{}:{folder}", row.engine, row.machine_id)
            });
            let ruled = arbitrage.policies.values().any(|policy| {
                policy
                    .pinned_account
                    .iter()
                    .chain(&policy.relay_order)
                    .any(|named| {
                        named.trim().eq_ignore_ascii_case(id) || Some(named.trim()) == place.as_deref()
                    })
            });
            let refusal = if holders > 1 {
                Some("Ce nom de profil existe sur plusieurs machines. Bridget ne sait pas encore choisir lequel retirer : ils sont conservés.".to_string())
            } else if grouped {
                Some(remove_refusal_text("account_profile_shared", false))
            } else if ruled {
                Some(remove_refusal_text("account_still_referenced", false))
            } else {
                remove_state_refusal(row)
            };
            if let Some(reason) = refusal {
                let status = if row.is_some() || grouped { "kept" } else { "absent" };
                items.push(json!({"connection_id": id, "status": status, "reason": reason}));
                continue;
            }
            let row = row.expect("refus rendu si la connexion est absente");
            let Some(profile) = row.profile_dir.as_deref().filter(|dir| !dir.is_empty()) else {
                items.push(json!({"connection_id": id, "machine_id": row.machine_id, "status": "kept",
                    "reason": remove_refusal_text("account_not_managed", false)}));
                continue;
            };
            let steps = remove_steps(row, profile, &master.host, &shared);
            let shown = req.expected.get(id).and_then(|sha| sha.as_deref());
            let outcome = run_remove_steps(&steps, shown, req.apply, &mut |step, sha| {
                let mut args = step.args.clone();
                if let Some(sha) = sha {
                    args.extend(["--expected".into(), sha.into()]);
                }
                run_bridget_accounts_on_host(&step.host, &local_machine, &args)
            });
            items.push(match outcome {
                Ok((view, partial)) => {
                    let models = view["freed_models"].as_u64().unwrap_or(0);
                    if !partial {
                        freed += models;
                    }
                    json!({"connection_id": id, "machine_id": row.machine_id,
                        "status": if partial { "partial" } else if req.apply { "removed" } else { "removable" },
                        "freed_models": models, "sha256": view["sha256"],
                        "reason": partial.then_some("Retiré de sa machine, mais pas encore partout. Relancez le retrait : il reprend où il s'est arrêté.")})
                }
                Err(error) => json!({"connection_id": id, "machine_id": row.machine_id,
                    "status": "kept", "reason": remove_refusal_text(&error, req.apply)}),
            });
        }
        Ok(json!({"applied": req.apply, "items": items, "freed_models": freed,
            "files": "preserved"}))
    })
    .await;
    match res {
        Ok(Ok(val)) => json_with_headers(StatusCode::OK, val),
        Ok(Err(e)) => error_response(
            StatusCode::BAD_REQUEST,
            "remove_fleet_failed",
            &e,
            &format!("Retrait refusé : {e}"),
        ),
        Err(e) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "remove_fleet_interrupted",
            &e.to_string(),
            "Retrait interrompu",
        ),
    }
}

pub(crate) async fn route_api_accounts_tier_set(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
    Json(req): Json<ModelTierSetRequest>,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, true) {
        return error_response(status, code, msg, &format!("Refusé : {msg}"));
    }
    let res = tokio::task::spawn_blocking(move || -> Result<Value, String> {
        let model = req.model.trim().to_string();
        if model.is_empty() || !(1..=3).contains(&req.tier) {
            return Err("Modèle ou palier (1..3) invalide.".into());
        }
        let local_machine = crate::accounts_connect::local_machine_name();
        let master = crate::accounts_connect::resolve_federation_master().ok_or_else(|| {
            "Aucun maître de fédération détecté pour enregistrer le palier.".to_string()
        })?;
        let tier_str = req.tier.to_string();
        let master_res = run_bridget_accounts_on_host(
            &master.host,
            &local_machine,
            &[
                "tier-set".into(),
                "--model".into(),
                model.clone(),
                "--tier".into(),
                tier_str.clone(),
                "--path".into(),
                master.arbitrage_path().display().to_string(),
            ],
        )?;
        // Miroir local.
        let local_arb = crate::account_yield::default_arbitrage_path();
        let mut local_file = crate::account_yield::load_arbitrage_file(&local_arb);
        if let Some(parsed) = crate::account_yield::ModelTier::parse(&tier_str) {
            local_file.model_tiers.insert(model, parsed);
            let _ = crate::account_yield::save_arbitrage_file(&local_arb, &local_file);
        }
        Ok(master_res)
    })
    .await;
    match res {
        Ok(Ok(val)) => json_with_headers(StatusCode::OK, val),
        Ok(Err(e)) => error_response(
            StatusCode::BAD_REQUEST,
            "tier_set_failed",
            &e,
            &format!("Refusé : {e}"),
        ),
        Err(e) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "tier_set_interrupted",
            &e.to_string(),
            "Mise à jour du palier interrompue",
        ),
    }
}

#[derive(Debug, Deserialize)]
pub(crate) struct SubscriptionProfileSetRequest {
    pub engine: String,
    pub account_key: String,
    #[serde(default)]
    pub plan_label: Option<String>,
    #[serde(default)]
    pub monthly_price: Option<u32>,
    #[serde(default)]
    pub currency: Option<String>,
    #[serde(default)]
    pub reset_url: Option<String>,
    /// Fin de la période payée, en secondes Unix (absent ou 0 : inconnue).
    #[serde(default)]
    pub renewal_at: Option<i64>,
    #[serde(default)]
    pub cancelled: Option<bool>,
}

pub(crate) async fn route_api_accounts_profile_set(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
    Json(req): Json<SubscriptionProfileSetRequest>,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, true) {
        return error_response(status, code, msg, &format!("Refusé : {msg}"));
    }
    let res = tokio::task::spawn_blocking(move || -> Result<Value, String> {
        let eng = req.engine.trim().to_ascii_lowercase();
        let acct = req.account_key.trim().to_string();
        if eng.is_empty() || acct.is_empty() {
            return Err("Fournisseur et compte requis.".into());
        }
        let local_machine = crate::accounts_connect::local_machine_name();
        let master = crate::accounts_connect::resolve_federation_master().ok_or_else(|| {
            "Aucun maître de fédération détecté pour enregistrer ce forfait.".to_string()
        })?;
        let mut args = vec![
            "profile-set".to_string(),
            "--engine".to_string(),
            eng.clone(),
            "--account".to_string(),
            acct.clone(),
            "--path".to_string(),
            master.arbitrage_path().display().to_string(),
        ];
        if let Some(p) = req.plan_label.as_deref() {
            args.push("--plan".into());
            args.push(p.trim().to_string());
        }
        if let Some(pr) = req.monthly_price {
            args.push("--price".into());
            args.push(pr.to_string());
        }
        if let Some(cur) = req.currency.as_deref() {
            args.push("--currency".into());
            args.push(cur.trim().to_string());
        }
        if let Some(url) = req.reset_url.as_deref() {
            args.push("--reset-url".into());
            args.push(url.trim().to_string());
        }
        let renewal_at = req.renewal_at.filter(|at| *at > 0);
        if let Some(at) = renewal_at {
            args.push("--renewal-at".into());
            args.push(at.to_string());
        }
        let cancelled = req.cancelled.unwrap_or(false);
        if cancelled {
            args.push("--cancelled".into());
            args.push("true".into());
        }
        let master_res = run_bridget_accounts_on_host(&master.host, &local_machine, &args)?;
        // Miroir local immédiat.
        let local_arb = crate::account_yield::default_arbitrage_path();
        let mut local_file = crate::account_yield::load_arbitrage_file(&local_arb);
        let key = format!("{eng}:{}", acct.to_ascii_lowercase());
        local_file.subscription_profiles.insert(
            key,
            crate::account_yield::SubscriptionProfileMeta {
                plan_label: req
                    .plan_label
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty()),
                monthly_price: req.monthly_price.filter(|p| *p > 0),
                currency: req
                    .currency
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty()),
                reset_url: req
                    .reset_url
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty()),
                renewal_at,
                cancelled: cancelled.then_some(true),
            },
        );
        let _ = crate::account_yield::save_arbitrage_file(&local_arb, &local_file);
        Ok(master_res)
    })
    .await;
    match res {
        Ok(Ok(val)) => json_with_headers(StatusCode::OK, val),
        Ok(Err(e)) => error_response(
            StatusCode::BAD_REQUEST,
            "profile_set_failed",
            &e,
            &format!("Refusé : {e}"),
        ),
        Err(e) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "profile_set_interrupted",
            &e.to_string(),
            "Enregistrement du forfait interrompu",
        ),
    }
}

#[derive(Debug, Deserialize)]
pub(crate) struct MacosVaultSwitchRequest {
    pub machine_id: String,
    pub email: String,
    #[serde(default)]
    pub force: bool,
}

#[derive(Debug, Deserialize)]
pub(crate) struct MacosVaultSaveRequest {
    pub machine_id: String,
    #[serde(default)]
    pub email: Option<String>,
}

/// Verifie en lecture seule dans `bridget.db` si une delegation Antigravity non terminale
/// est actuellement assignee a `machine_id`.
fn active_master_antigravity_task_on_machine(machine_id: &str) -> Option<String> {
    let db_path = crate::accounts_connect::resolve_federation_master()
        .filter(|m| m.is_local)
        .map(|m| m.db_path())
        .or_else(|| crate::accounts_connect::local_core_dir().map(|d| d.join("bridget.db")))?;
    if !db_path.is_file() {
        return None;
    }
    let conn = rusqlite::Connection::open_with_flags(
        db_path,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .ok()?;
    let _ = conn.busy_timeout(Duration::from_millis(400));
    let mut stmt = conn
        .prepare(
            "SELECT task_id, json_extract(payload, '$.state'), \
             COALESCE(json_extract(payload, '$.remote_placement.machine_id'), ''), \
             COALESCE(json_extract(payload, '$.definition.protocol'), ''), \
             COALESCE(json_extract(payload, '$.definition.command'), ''), \
             COALESCE(json_extract(payload, '$.request.agent_type'), '') \
             FROM native_delegations \
             WHERE json_extract(payload, '$.state') NOT IN \
               ('completed','failed','cancelled','canceled','timed_out','timeout','done','aborted') \
             LIMIT 128",
        )
        .ok()?;
    let rows = stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1).unwrap_or_default(),
                r.get::<_, String>(2).unwrap_or_default(),
                r.get::<_, String>(3).unwrap_or_default(),
                r.get::<_, String>(4).unwrap_or_default(),
                r.get::<_, String>(5).unwrap_or_default(),
            ))
        })
        .ok()?;
    for row in rows.flatten() {
        let (task_id, state, target_host, proto, cmd, agent_type) = row;
        if target_host != machine_id {
            continue;
        }
        let is_agy = proto.eq_ignore_ascii_case("acp")
            || agent_type.to_ascii_lowercase().contains("antigravity")
            || cmd.ends_with("/agy")
            || cmd == "agy";
        if is_agy {
            return Some(format!(
                "delegation Antigravity active ({task_id}, etat {state}) sur {machine_id}"
            ));
        }
    }
    None
}

pub(crate) async fn route_api_accounts_macos_vault_get(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, false) {
        return error_response(status, code, msg, &format!("Refusé : {msg}"));
    }
    let reg_override = state.registry_override_ref();
    let res = tokio::task::spawn_blocking(move || -> Value {
        let local_machine = crate::accounts_connect::local_machine_name();
        let (_, known_machines, targets) =
            crate::accounts_connect::load_fleet_connections_with_machines(reg_override.as_deref())
                .unwrap_or_else(|_| (local_machine.clone(), Vec::new(), Vec::new()));
        let mut candidates: Vec<String> = targets
            .iter()
            .filter(|t| {
                t.engine == "antigravity" && !crate::accounts_connect::is_master_host(&t.machine_id)
            })
            .map(|t| t.machine_id.clone())
            .collect();
        if candidates.is_empty() {
            candidates = known_machines
                .into_iter()
                .filter(|m| !crate::accounts_connect::is_master_host(m))
                .collect();
        }
        candidates.sort();
        candidates.dedup();
        let handles: Vec<_> = candidates
            .into_iter()
            .filter(|m| valid_machine_id(m))
            .map(|host| {
                let lm = local_machine.clone();
                std::thread::spawn(move || {
                    let master_busy = active_master_antigravity_task_on_machine(&host);
                    match run_bridget_accounts_on_host(&host, &lm, &["vault-list".to_string()]) {
                        Ok(mut val) => {
                            if let Some(obj) = val.as_object_mut() {
                                obj.insert("machine_id".into(), json!(host));
                                obj.insert("reachable".into(), json!(true));
                                if let Some(reason) = master_busy {
                                    obj.insert("busy".into(), json!(true));
                                    obj.insert("busy_reason".into(), json!(reason));
                                }
                            }
                            val
                        }
                        Err(_) => json!({
                            "machine_id": host,
                            "supported": false,
                            "reachable": false,
                            "accounts": [],
                            "active_email": null,
                            "busy": master_busy.is_some(),
                            "busy_reason": master_busy,
                        }),
                    }
                })
            })
            .collect();
        let mut machines = Vec::new();
        for h in handles {
            if let Ok(item) = h.join() {
                machines.push(item);
            }
        }
        json!({ "machines": machines })
    })
    .await;
    match res {
        Ok(val) => json_with_headers(StatusCode::OK, val),
        Err(e) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "macos_vault_interrupted",
            &e.to_string(),
            "Lecture du coffre macOS interrompue",
        ),
    }
}

pub(crate) async fn route_api_accounts_macos_vault_switch(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
    Json(req): Json<MacosVaultSwitchRequest>,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, true) {
        return error_response(status, code, msg, &format!("Refusé : {msg}"));
    }
    let res = tokio::task::spawn_blocking(
        move || -> Result<Value, (StatusCode, &'static str, String)> {
            let host = req.machine_id.trim().to_string();
            if !valid_machine_id(&host) {
                return Err((
                    StatusCode::BAD_REQUEST,
                    "invalid_machine_id",
                    format!("Identifiant machine invalide : {host}"),
                ));
            }
            let email = crate::macos_agy_vault::validate_email(&req.email)
                .map_err(|e| (StatusCode::BAD_REQUEST, "invalid_email", e))?;
            if !req.force
                && let Some(reason) = active_master_antigravity_task_on_machine(&host)
            {
                return Err((
                    StatusCode::CONFLICT,
                    "macos_vault_busy",
                    format!("Bascule refusee : {reason}"),
                ));
            }
            let local_machine = crate::accounts_connect::local_machine_name();
            let mut args = vec!["vault-switch".to_string(), "--email".to_string(), email];
            if req.force {
                args.push("--force".to_string());
            }
            run_bridget_accounts_on_host(&host, &local_machine, &args).map_err(|e| {
                if e.contains("macos_vault_busy") {
                    (StatusCode::CONFLICT, "macos_vault_busy", e)
                } else {
                    (StatusCode::BAD_REQUEST, "macos_vault_switch_failed", e)
                }
            })
        },
    )
    .await;
    match res {
        Ok(Ok(val)) => json_with_headers(StatusCode::OK, val),
        Ok(Err((status, code, msg))) => {
            error_response(status, code, &msg, &format!("Bascule refusée : {msg}"))
        }
        Err(e) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "macos_vault_switch_interrupted",
            &e.to_string(),
            "Bascule Trousseau interrompue",
        ),
    }
}

pub(crate) async fn route_api_accounts_macos_vault_save(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
    Json(req): Json<MacosVaultSaveRequest>,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, true) {
        return error_response(status, code, msg, &format!("Refusé : {msg}"));
    }
    let res = tokio::task::spawn_blocking(move || -> Result<Value, String> {
        let host = req.machine_id.trim().to_string();
        if !valid_machine_id(&host) {
            return Err(format!("Identifiant machine invalide : {host}"));
        }
        let mut args = vec!["vault-save".to_string()];
        if let Some(raw_email) = req
            .email
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let valid = crate::macos_agy_vault::validate_email(raw_email)?;
            args.push("--email".to_string());
            args.push(valid);
        }
        let local_machine = crate::accounts_connect::local_machine_name();
        run_bridget_accounts_on_host(&host, &local_machine, &args)
    })
    .await;
    match res {
        Ok(Ok(val)) => json_with_headers(StatusCode::OK, val),
        Ok(Err(e)) => error_response(
            StatusCode::BAD_REQUEST,
            "macos_vault_save_failed",
            &e,
            &format!("Sauvegarde refusée : {e}"),
        ),
        Err(e) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "macos_vault_save_interrupted",
            &e.to_string(),
            "Sauvegarde Trousseau interrompue",
        ),
    }
}

// =========================================================================
// Spec 322 : Enrôlement unifié de serveur, coffre éphémère & reload à chaud
// =========================================================================

fn run_master_bridget_json(subcmd: &[&str], args: &[String]) -> Result<Value, String> {
    let master = crate::accounts_connect::resolve_federation_master().ok_or_else(|| {
        "master_unconfigured : aucun maître de fédération détecté. Démarrez le daemon maître ou définissez BRIDGET_MASTER_HOST.".to_owned()
    })?;
    let output = if master.is_local {
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        Command::new(exe)
            .args(subcmd)
            .args(args)
            .stdin(Stdio::null())
            .output()
    } else {
        let sub = subcmd.join(" ");
        let quoted = args
            .iter()
            .map(|a| crate::accounts_connect::sh_quote(a))
            .collect::<Vec<_>>()
            .join(" ");
        let home_expr = remote_bridget_home_expr(&master);
        let cmd = format!("BRIDGET_HOME={home_expr} \"$HOME/.local/bin/bridget\" {sub} {quoted}");
        Command::new("ssh")
            .args([
                "-o",
                "BatchMode=yes",
                "-o",
                "ConnectTimeout=10",
                &master.host,
                &cmd,
            ])
            .stdin(Stdio::null())
            .output()
    }
    .map_err(|e| format!("master_unreachable : lancement impossible ({e})"))?;
    let text = String::from_utf8_lossy(&output.stdout);
    let value: Value = serde_json::from_str(text.trim()).map_err(|_| {
        let err = String::from_utf8_lossy(&output.stderr).trim().to_owned();
        if !err.is_empty() {
            format!("master_command_failed : {err}")
        } else {
            format!(
                "master_unreachable : le maître {} n'a pas rendu de JSON lisible.",
                master.host
            )
        }
    })?;
    match value["error"].as_str() {
        Some(error) if value["status"] == "error" => Err(error.to_owned()),
        _ => Ok(value),
    }
}

fn load_fleet_vault_records()
-> std::collections::BTreeMap<String, crate::ephemeral_vault::VaultRecord> {
    let mut map = std::collections::BTreeMap::new();
    if let Ok(ns) = crate::environment::Namespace::from_environment() {
        map.extend(crate::ephemeral_vault::load_all_vault_records(&ns.root));
    }
    if let Some(master) = crate::accounts_connect::resolve_federation_master()
        && !master.is_local
    {
        let home_expr = remote_bridget_home_expr(&master);
        let cmd = format!(
            "for f in {home_expr}/vaults/*.json; do [ -f \"$f\" ] && cat \"$f\" && printf '\\n---BRIDGET-VAULT-SEP---\\n'; done"
        );
        if let Ok(out) = Command::new("ssh")
            .args([
                "-o",
                "BatchMode=yes",
                "-o",
                "ConnectTimeout=4",
                &master.host,
                &cmd,
            ])
            .stdin(Stdio::null())
            .output()
            && out.status.success()
        {
            let text = String::from_utf8_lossy(&out.stdout);
            for chunk in text.split("---BRIDGET-VAULT-SEP---") {
                let trimmed = chunk.trim();
                if !trimmed.is_empty()
                    && let Ok(rec) =
                        serde_json::from_str::<crate::ephemeral_vault::VaultRecord>(trimmed)
                {
                    map.insert(rec.machine_id.clone(), rec);
                }
            }
        }
    }
    map
}

pub(crate) async fn route_api_machines_tailscale_peers(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, false) {
        return error_response(status, code, msg, &format!("Refusé : {msg}"));
    }
    let reg_override = state.registry_override_ref();
    let res = tokio::task::spawn_blocking(move || -> Value {
        let mut val = crate::fleet_add::discover_tailscale_peers();
        let mut fed: BTreeSet<String> = BTreeSet::new();
        if let Ok((_, known, _)) = load_fleet_connections_with_machines(reg_override.as_deref()) {
            fed.extend(known);
        }
        let ssh_hosts = std::env::var("HOME")
            .ok()
            .and_then(|h| fs::read_to_string(PathBuf::from(h).join(".ssh/config")).ok())
            .map(|t| parse_ssh_config_hosts(&t))
            .unwrap_or_default();
        if let Some(peers) = val.get_mut("peers").and_then(Value::as_array_mut) {
            for peer in peers.iter_mut() {
                let name = peer["hostname"].as_str().unwrap_or("");
                let ip = peer["ipv4"].as_str().unwrap_or("");
                let in_fed = fed.contains(name)
                    || name
                        .strip_prefix("bridget-")
                        .is_some_and(|stripped| fed.contains(stripped));
                let in_ssh = ssh_hosts.contains_key(name)
                    || ssh_hosts
                        .values()
                        .any(|e| e.get("hostname").map(String::as_str) == Some(ip));
                peer["already_in_federation"] = json!(in_fed);
                peer["already_in_ssh_config"] = json!(in_ssh);
            }
        }
        val
    })
    .await;
    match res {
        Ok(val) => json_with_headers(StatusCode::OK, val),
        Err(e) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "tailscale_probe_interrupted",
            &e.to_string(),
            "Détection Tailscale interrompue",
        ),
    }
}

#[derive(Deserialize)]
pub(crate) struct MachinePreflightRequest {
    pub ssh_target: String,
    #[serde(default)]
    pub hostname: Option<String>,
    #[serde(default)]
    pub user: Option<String>,
    #[serde(default)]
    pub port: Option<u16>,
    #[serde(default)]
    pub ipv4_only: Option<bool>,
    #[serde(default)]
    pub is_self_owner: Option<bool>,
}

pub(crate) async fn route_api_machines_preflight(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
    Json(req): Json<MachinePreflightRequest>,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, true) {
        return error_response(status, code, msg, &format!("Refusé : {msg}"));
    }
    let res = tokio::task::spawn_blocking(move || -> Result<Value, String> {
        let alias = req.ssh_target.trim();
        let mut used_port = req.port.filter(|p| *p > 0);
        if let Some(host) = req.hostname.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            let home = std::env::var("HOME").map_err(|_| "variable HOME absente".to_string())?;
            let ssh_config = PathBuf::from(&home).join(".ssh/config");
            let user = req
                .user
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    "ssh_user_required : renseignez l'utilisateur SSH de ce serveur (aucun utilisateur par défaut n'est appliqué)."
                        .to_string()
                })?;
            let port = crate::fleet_add::detect_ssh_port(host, user, used_port);
            used_port = Some(port);
            upsert_ssh_config_file(
                &ssh_config,
                alias,
                host,
                user,
                port,
                req.ipv4_only.unwrap_or(true),
            )?;
        }
        crate::fleet_add::preflight_host_with_hint(alias, used_port, req.is_self_owner)
    })
    .await;
    match res {
        Ok(Ok(val)) => json_with_headers(StatusCode::OK, val),
        Ok(Err(e)) => {
            let code = if e.starts_with("ssh_user_required") {
                "ssh_user_required"
            } else {
                "preflight_failed"
            };
            let (kind, summary) = classify_ssh_error(&e);
            json_with_headers(
                StatusCode::BAD_REQUEST,
                json!({
                    "error": code,
                    "message": e,
                    "ssh_error_kind": kind,
                    "ssh_error": summary,
                    "ui_state": format!("Test SSH refusé : {e}"),
                }),
            )
        }
        Err(e) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "preflight_interrupted",
            &e.to_string(),
            "Pré-vol interrompu",
        ),
    }
}

#[derive(Deserialize)]
pub(crate) struct MachineAddRequest {
    pub machine_id: String,
    #[serde(default)]
    pub ssh_host: Option<String>,
    #[serde(default)]
    pub ssh_hostname: Option<String>,
    #[serde(default)]
    pub ssh_port: Option<u16>,
    #[serde(default)]
    pub display_name: Option<String>,
    #[serde(default)]
    pub mode: Option<String>,
    #[serde(default)]
    pub encrypted_vault: Option<bool>,
    #[serde(default)]
    pub dedicated_unix_user: Option<String>,
    #[serde(default)]
    pub remote_os: Option<String>,
    #[serde(default)]
    pub remote_user: Option<String>,
    #[serde(default)]
    pub remote_home: Option<String>,
    #[serde(default)]
    pub engines: Vec<String>,
    #[serde(default)]
    pub expected_sha256: Option<String>,
}

async fn machines_add(
    state: ConsoleState,
    headers: HeaderMap,
    req: MachineAddRequest,
    apply: bool,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, true) {
        return error_response(status, code, msg, &format!("Refusé : {msg}"));
    }
    let machine = req.machine_id.trim().to_owned();
    if !valid_machine_id(&machine) {
        return error_response(
            StatusCode::BAD_REQUEST,
            "machine_id_invalid",
            "Identifiant de machine invalide.",
            "Refusé : identifiant invalide",
        );
    }
    let mut args = vec![
        machine.clone(),
        "--host".into(),
        req.ssh_host
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&machine)
            .to_owned(),
        "--json".into(),
    ];
    if let Some(m) = req.mode.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        args.extend(["--mode".into(), m.to_owned()]);
    }
    if let Some(enc) = req.encrypted_vault {
        args.push(if enc {
            "--encrypted-vault".into()
        } else {
            "--standard-protection".into()
        });
    }
    if let Some(ded) = req
        .dedicated_unix_user
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        args.extend(["--dedicated-user".into(), ded.to_owned()]);
    }
    if let Some(h) = req
        .ssh_hostname
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        args.extend(["--ssh-hostname".into(), h.to_owned()]);
    }
    if let Some(p) = req.ssh_port.filter(|p| *p > 0) {
        args.extend(["--ssh-port".into(), p.to_string()]);
    }
    if let Some(os) = req
        .remote_os
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        args.extend(["--os".into(), os.to_owned()]);
    }
    if let Some(u) = req
        .remote_user
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        args.extend(["--remote-user".into(), u.to_owned()]);
    }
    if let Some(h) = req
        .remote_home
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        args.extend(["--remote-home".into(), h.to_owned()]);
    }
    if let Some(name) = req
        .display_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        args.extend(["--display-name".into(), name.to_owned()]);
    }
    if !req.engines.is_empty() {
        args.extend(["--engines".into(), req.engines.join(",")]);
    }
    if apply {
        let Some(sha) = req
            .expected_sha256
            .as_deref()
            .filter(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
        else {
            return error_response(
                StatusCode::BAD_REQUEST,
                "expect_sha_required",
                "Empreinte SHA-256 manquante ; relancez l'aperçu.",
                "Refusé : relancez l'aperçu",
            );
        };
        args.extend(["--apply".into(), "--expect-sha".into(), sha.to_owned()]);
    }
    match tokio::task::spawn_blocking(move || {
        run_master_bridget_json(&["fleet", "add-machine"], &args)
    })
    .await
    {
        Ok(Ok(val)) => json_with_headers(StatusCode::OK, val),
        Ok(Err(error)) => {
            let code = error
                .split(" : ")
                .next()
                .unwrap_or("machine_add_refused")
                .to_owned();
            let status = if code.ends_with("changed") || code.ends_with("busy") {
                StatusCode::CONFLICT
            } else {
                StatusCode::BAD_REQUEST
            };
            error_response(status, &code, &error, "Refusé : serveur non ajouté")
        }
        Err(e) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "machine_add_interrupted",
            &e.to_string(),
            "Résultat incertain : relancez l'aperçu",
        ),
    }
}

#[derive(Deserialize)]
pub(crate) struct MachineInstallWorkerRequest {
    pub machine_id: String,
    #[serde(default)]
    pub ssh_alias: Option<String>,
    #[serde(default)]
    pub dedicated_unix_user: Option<String>,
}

pub(crate) async fn route_api_machines_install_worker(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
    Json(req): Json<MachineInstallWorkerRequest>,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, true) {
        return error_response(status, code, msg, &format!("Refusé : {msg}"));
    }
    let machine = req.machine_id.trim().to_owned();
    if !valid_machine_id(&machine) {
        return error_response(
            StatusCode::BAD_REQUEST,
            "machine_id_invalid",
            "Nom de machine invalide.",
            "Refusé",
        );
    }
    let ssh_alias = req
        .ssh_alias
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&machine)
        .to_owned();
    let ded_override = req
        .dedicated_unix_user
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);

    let res = tokio::task::spawn_blocking(move || -> Result<Value, String> {
        let bundle = run_master_bridget_json(
            &["fleet", "worker-bundle"],
            &[machine.clone(), "--json".into()],
        )?;
        let secret = bundle["credential_secret"]
            .as_str()
            .ok_or("worker_bundle_missing_secret")?;
        let worker_reg = bundle["worker_registry_json"]
            .as_str()
            .ok_or("worker_bundle_missing_registry")?;
        let dedicated =
            ded_override.or_else(|| bundle["dedicated_unix_user"].as_str().map(str::to_owned));

        // Récupère un binaire Linux x86_64 qualifié depuis le maître de fédération si besoin.
        let mut tmp_linux_bin: Option<PathBuf> = None;
        let master = crate::accounts_connect::resolve_federation_master();
        let local_linux_bin = if master.as_ref().is_some_and(|m| m.is_local) {
            std::env::current_exe().ok()
        } else if let Some(master) = master.as_ref() {
            let tmp = std::env::temp_dir().join(format!(
                "bridget-linux-install-{}",
                uuid::Uuid::new_v4().simple()
            ));
            let ok = Command::new("scp")
                .args([
                    "-q",
                    "-o",
                    "BatchMode=yes",
                    "-o",
                    "ConnectTimeout=10",
                    &format!("{}:.local/bin/bridget", master.host),
                    &tmp.display().to_string(),
                ])
                .stdin(Stdio::null())
                .status()
                .is_ok_and(|s| s.success());
            if ok && tmp.is_file() {
                tmp_linux_bin = Some(tmp.clone());
                Some(tmp)
            } else {
                let _ = fs::remove_file(&tmp);
                None
            }
        } else {
            None
        };

        let result = crate::fleet_add::install_worker_remote(
            &machine,
            &ssh_alias,
            secret,
            worker_reg,
            dedicated.as_deref(),
            local_linux_bin.as_deref(),
        );
        if let Some(tmp) = tmp_linux_bin {
            let _ = fs::remove_file(tmp);
        }
        let mut out = result?;
        out["registry_fingerprint_matches"] = bundle["registry_fingerprint_matches"].clone();
        Ok(out)
    })
    .await;
    match res {
        Ok(Ok(val)) => json_with_headers(StatusCode::OK, val),
        Ok(Err(e)) => error_response(
            StatusCode::BAD_REQUEST,
            "install_worker_failed",
            &e,
            &format!("Installation worker refusée : {e}"),
        ),
        Err(e) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "install_worker_interrupted",
            &e.to_string(),
            "Installation worker interrompue",
        ),
    }
}

pub(crate) async fn route_api_machines_add_preview(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
    Json(req): Json<MachineAddRequest>,
) -> Response {
    machines_add(state, headers, req, false).await
}

pub(crate) async fn route_api_machines_add_apply(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
    Json(req): Json<MachineAddRequest>,
) -> Response {
    machines_add(state, headers, req, true).await
}

#[derive(Deserialize)]
pub(crate) struct MachineVaultRequest {
    pub machine_id: String,
    pub action: String,
}

pub(crate) async fn route_api_machines_vault(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
    Json(req): Json<MachineVaultRequest>,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, true) {
        return error_response(status, code, msg, &format!("Refusé : {msg}"));
    }
    let machine = req.machine_id.trim().to_owned();
    if !valid_machine_id(&machine) {
        return error_response(
            StatusCode::BAD_REQUEST,
            "machine_id_invalid",
            "Nom de machine invalide.",
            "Refusé",
        );
    }
    let action_cli = match req.action.trim() {
        "status" => "status",
        "unlock" => "unlock",
        "lock" => "lock",
        "sync_skills" | "sync-skills" => "sync-skills",
        other => {
            return error_response(
                StatusCode::BAD_REQUEST,
                "vault_action_invalid",
                &format!("Action coffre inconnue : {other}"),
                "Action inconnue",
            );
        }
    };
    let res = tokio::task::spawn_blocking(move || {
        run_master_bridget_json(
            &["vault", action_cli],
            &["--machine".into(), machine, "--json".into()],
        )
    })
    .await;
    match res {
        Ok(Ok(val)) => json_with_headers(StatusCode::OK, val),
        Ok(Err(e)) => error_response(
            StatusCode::BAD_REQUEST,
            "vault_action_failed",
            &e,
            &format!("Coffre : {e}"),
        ),
        Err(e) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "vault_action_interrupted",
            &e.to_string(),
            "Action coffre interrompue",
        ),
    }
}

pub(crate) async fn route_api_registry_reload(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, true) {
        return error_response(status, code, msg, &format!("Refusé : {msg}"));
    }
    let res = tokio::task::spawn_blocking(|| {
        run_master_bridget_json(&["registry", "reload"], &["--json".into()])
    })
    .await;
    match res {
        Ok(Ok(val)) => json_with_headers(StatusCode::OK, val),
        Ok(Err(e)) => error_response(
            StatusCode::BAD_REQUEST,
            "registry_reload_failed",
            &e,
            &format!("Rechargement refusé : {e}"),
        ),
        Err(e) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "registry_reload_interrupted",
            &e.to_string(),
            "Rechargement interrompu",
        ),
    }
}

pub(crate) async fn route_api_maintenance_status(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, false) {
        return error_response(status, code, msg, &format!("Refusé : {msg}"));
    }
    let res = tokio::task::spawn_blocking(|| {
        run_master_bridget_json(&["maintenance", "status"], &["--json".into()])
    })
    .await;
    match res {
        Ok(Ok(val)) => json_with_headers(StatusCode::OK, val),
        Ok(Err(e)) => error_response(
            StatusCode::BAD_REQUEST,
            "maintenance_status_failed",
            &e,
            &format!("Lecture maintenance impossible : {e}"),
        ),
        Err(e) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "maintenance_status_interrupted",
            &e.to_string(),
            "Lecture maintenance interrompue",
        ),
    }
}

pub(crate) async fn route_api_maintenance_config(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
    Json(cfg): Json<crate::disk_maintenance::DiskMaintenanceConfig>,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, true) {
        return error_response(status, code, msg, &format!("Refusé : {msg}"));
    }
    let norm = cfg.normalized();
    let payload = match serde_json::to_string(&norm) {
        Ok(s) => s,
        Err(e) => {
            return error_response(
                StatusCode::BAD_REQUEST,
                "maintenance_config_invalid",
                &e.to_string(),
                "Configuration invalide",
            );
        }
    };
    let res = tokio::task::spawn_blocking(move || {
        run_master_bridget_json(&["maintenance", "set"], &["--payload".into(), payload])
    })
    .await;
    match res {
        Ok(Ok(val)) => json_with_headers(StatusCode::OK, val),
        Ok(Err(e)) => error_response(
            StatusCode::BAD_REQUEST,
            "maintenance_config_failed",
            &e,
            &format!("Enregistrement refusé : {e}"),
        ),
        Err(e) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "maintenance_config_interrupted",
            &e.to_string(),
            "Enregistrement interrompu",
        ),
    }
}

pub(crate) async fn route_api_maintenance_run(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, true) {
        return error_response(status, code, msg, &format!("Refusé : {msg}"));
    }
    let res = tokio::task::spawn_blocking(|| {
        run_master_bridget_json(
            &["maintenance", "run"],
            &["--vacuum".into(), "--json".into()],
        )
    })
    .await;
    match res {
        Ok(Ok(val)) => json_with_headers(StatusCode::OK, val),
        Ok(Err(e)) => error_response(
            StatusCode::BAD_REQUEST,
            "maintenance_run_failed",
            &e,
            &format!("Purge refusée : {e}"),
        ),
        Err(e) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "maintenance_run_interrupted",
            &e.to_string(),
            "Purge interrompue",
        ),
    }
}

#[derive(Deserialize, Default)]
pub(crate) struct HeadroomPolicyRequest {
    #[serde(default)]
    pub batch_allowed: Option<bool>,
    #[serde(default)]
    pub steer_on_deplete: Option<bool>,
}

pub(crate) async fn route_api_usage_headroom_policy(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
    Json(req): Json<HeadroomPolicyRequest>,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, true) {
        return error_response(status, code, msg, &format!("Refusé : {msg}"));
    }
    let res = tokio::task::spawn_blocking(move || -> Result<Value, String> {
        let mut pol = crate::usage_quotas::load_headroom_policy();
        if let Some(b) = req.batch_allowed {
            pol.batch_allowed = b;
        }
        if let Some(s) = req.steer_on_deplete {
            pol.steer_on_deplete = s;
        }
        pol.updated_at = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0);
        crate::usage_quotas::save_headroom_policy(&pol)?;
        serde_json::to_value(pol).map_err(|e| e.to_string())
    })
    .await;
    match res {
        Ok(Ok(val)) => json_with_headers(StatusCode::OK, val),
        Ok(Err(e)) => error_response(
            StatusCode::BAD_REQUEST,
            "headroom_policy_error",
            &e,
            &format!("Enregistrement refusé : {e}"),
        ),
        Err(e) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "headroom_policy_interrupted",
            &e.to_string(),
            "Enregistrement interrompu",
        ),
    }
}

#[derive(Deserialize, Default)]
pub(crate) struct SteerNotifyRequest {
    #[serde(default)]
    pub to: Option<String>,
    #[serde(default)]
    pub body: Option<String>,
    #[serde(default)]
    pub dry_run: bool,
}

pub(crate) async fn route_api_usage_steer_notify(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
    Json(req): Json<SteerNotifyRequest>,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, true) {
        return error_response(status, code, msg, &format!("Refusé : {msg}"));
    }
    let res = tokio::task::spawn_blocking(move || -> Result<Value, String> {
        let body = req
            .body
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(
                "Alerte marge Bridget : le surplus de quota est rattrapé. Termine le round en cours proprement puis mets le traitement de fond en pause.",
            )
            .to_string();
        let target = req
            .to
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        if req.dry_run {
            return Ok(json!({
                "status": "dry_run",
                "intent": "steer",
                "target": target.unwrap_or_else(|| "agents_batch_actifs".to_string()),
                "body": body,
                "ui_state": "Simulation d'envoi steer réussie (aucun agent interrompu)"
            }));
        }
        let Some(recipient) = target else {
            return Err("destinataire (to) requis hors mode simulation".to_string());
        };
        let exe = std::env::current_exe().map_err(|e| format!("binaire bridget introuvable : {e}"))?;
        let out = Command::new(exe)
            .args([
                "send",
                "--intent",
                "steer",
                "--cross-project-reason",
                "console_steer_dispatch",
                &recipient,
                &body,
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| e.to_string())
            .and_then(|c| wait_child_bounded(c, 12))?;
        if out.status.success() {
            Ok(json!({
                "status": "sent",
                "intent": "steer",
                "target": recipient,
                "body": body,
                "stdout": String::from_utf8_lossy(&out.stdout).trim().to_string(),
                "ui_state": format!("Consigne steer envoyée à {recipient}")
            }))
        } else {
            let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
            Err(if stderr.is_empty() {
                "échec d'envoi steer".to_string()
            } else {
                stderr
            })
        }
    })
    .await;
    match res {
        Ok(Ok(val)) => json_with_headers(StatusCode::OK, val),
        Ok(Err(e)) => error_response(
            StatusCode::BAD_REQUEST,
            "steer_notify_failed",
            &e,
            &format!("Envoi refusé : {e}"),
        ),
        Err(e) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "steer_notify_interrupted",
            &e.to_string(),
            "Envoi interrompu",
        ),
    }
}

fn action_snoozes_path(state: &ConsoleState) -> PathBuf {
    state
        .prefs_path_ref()
        .parent()
        .map(|p| p.join("action-snoozes.json"))
        .unwrap_or_else(|| PathBuf::from("/tmp/bridget-action-snoozes.json"))
}

fn load_active_snoozes(path: &Path) -> BTreeMap<String, i64> {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    let raw = fs::read_to_string(path).unwrap_or_default();
    let map: BTreeMap<String, i64> = serde_json::from_str(&raw).unwrap_or_default();
    map.into_iter().filter(|(_, exp)| *exp > now).collect()
}

fn save_snoozes(path: &Path, map: &BTreeMap<String, i64>) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("création dossier snooze : {e}"))?;
    }
    let body = serde_json::to_vec_pretty(map).map_err(|e| e.to_string())?;
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, body).map_err(|e| e.to_string())?;
    fs::rename(&tmp, path).map_err(|e| e.to_string())?;
    Ok(())
}

#[derive(Deserialize)]
pub(crate) struct ActionSnoozeRequest {
    pub key: String,
    /// 0 pour lever la mise en sourdine, sinon durée en heures (ex. 24).
    #[serde(default)]
    pub hours: u32,
}

pub(crate) async fn route_api_actions_snooze_get(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, false) {
        return error_response(status, code, msg, &format!("Refusé : {msg}"));
    }
    let path = action_snoozes_path(&state);
    let map = tokio::task::spawn_blocking(move || load_active_snoozes(&path))
        .await
        .unwrap_or_default();
    json_with_headers(StatusCode::OK, json!({ "snoozes": map }))
}

pub(crate) async fn route_api_actions_snooze_post(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
    Json(req): Json<ActionSnoozeRequest>,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, true) {
        return error_response(status, code, msg, &format!("Refusé : {msg}"));
    }
    let key = req.key.trim().to_string();
    if key.is_empty() || key.len() > 160 {
        return error_response(
            StatusCode::BAD_REQUEST,
            "invalid_snooze_key",
            "Clé d'alerte invalide.",
            "Refusé : clé d'alerte invalide",
        );
    }
    let hours = req.hours.min(168);
    let path = action_snoozes_path(&state);
    let res = tokio::task::spawn_blocking(move || -> Result<BTreeMap<String, i64>, String> {
        let mut map = load_active_snoozes(&path);
        if hours == 0 {
            map.remove(&key);
        } else {
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs() as i64)
                .unwrap_or(0);
            map.insert(key, now + (hours as i64) * 3600);
        }
        save_snoozes(&path, &map)?;
        Ok(map)
    })
    .await;
    match res {
        Ok(Ok(map)) => json_with_headers(StatusCode::OK, json!({ "snoozes": map })),
        Ok(Err(e)) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "snooze_write_error",
            &e,
            &format!("Échec d'enregistrement : {e}"),
        ),
        Err(e) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "snooze_join_error",
            &e.to_string(),
            "Opération interrompue",
        ),
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct FleetNodePosition {
    pub x: f64,
    pub y: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct FleetViewport {
    pub x: f64,
    pub y: f64,
    pub zoom: f64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub(crate) struct FleetLayoutPayload {
    #[serde(default)]
    pub positions: BTreeMap<String, FleetNodePosition>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preset: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub viewport: Option<FleetViewport>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub canvas_height: Option<u32>,
}

fn fleet_layout_path(state: &ConsoleState) -> PathBuf {
    state
        .prefs_path_ref()
        .parent()
        .map(|p| p.join("fleet-layout.json"))
        .unwrap_or_else(|| PathBuf::from("/tmp/bridget-fleet-layout.json"))
}

fn sanitize_fleet_preset(raw: Option<String>) -> Option<String> {
    match raw.as_deref() {
        Some("concentric") => Some("concentric".into()),
        Some("horizontal") => Some("horizontal".into()),
        Some("vertical") => Some("vertical".into()),
        _ => None,
    }
}

fn load_fleet_layout(path: &Path) -> FleetLayoutPayload {
    let raw = fs::read_to_string(path).unwrap_or_default();
    let parsed: FleetLayoutPayload = serde_json::from_str(&raw).unwrap_or_default();
    let positions = parsed
        .positions
        .into_iter()
        .filter(|(k, p)| !k.is_empty() && k.len() <= 120 && p.x.is_finite() && p.y.is_finite())
        .take(128)
        .collect();
    let viewport = parsed.viewport.and_then(|v| {
        if v.x.is_finite() && v.y.is_finite() && v.zoom.is_finite() {
            Some(FleetViewport {
                x: v.x.clamp(-6000.0, 6000.0),
                y: v.y.clamp(-6000.0, 6000.0),
                zoom: v.zoom.clamp(0.3, 2.5),
            })
        } else {
            None
        }
    });
    FleetLayoutPayload {
        positions,
        preset: sanitize_fleet_preset(parsed.preset),
        viewport,
        canvas_height: parsed.canvas_height.map(|h| h.clamp(300, 1000)),
    }
}

fn save_fleet_layout(path: &Path, payload: &FleetLayoutPayload) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("création dossier disposition : {e}"))?;
    }
    let body = serde_json::to_vec_pretty(payload).map_err(|e| e.to_string())?;
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, body).map_err(|e| e.to_string())?;
    fs::rename(&tmp, path).map_err(|e| e.to_string())?;
    Ok(())
}

pub(crate) async fn route_api_machines_layout_get(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, false) {
        return error_response(status, code, msg, &format!("Refusé : {msg}"));
    }
    let path = fleet_layout_path(&state);
    let payload = tokio::task::spawn_blocking(move || load_fleet_layout(&path))
        .await
        .unwrap_or_default();
    json_with_headers(StatusCode::OK, json!(payload))
}

pub(crate) async fn route_api_machines_layout_post(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
    Json(req): Json<FleetLayoutPayload>,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, true) {
        return error_response(status, code, msg, &format!("Refusé : {msg}"));
    }
    if req.positions.len() > 128 {
        return error_response(
            StatusCode::BAD_REQUEST,
            "layout_too_many_nodes",
            "Trop de positions enregistrées (maximum 128).",
            "Refusé : trop de nœuds",
        );
    }
    let mut sanitized_positions = BTreeMap::new();
    for (k, pos) in req.positions {
        let key = k.trim().to_string();
        if key.is_empty() || key.len() > 120 || !pos.x.is_finite() || !pos.y.is_finite() {
            return error_response(
                StatusCode::BAD_REQUEST,
                "invalid_layout_node",
                "Coordonnées ou identifiant de serveur invalides.",
                "Refusé : coordonnées invalides",
            );
        }
        sanitized_positions.insert(
            key,
            FleetNodePosition {
                x: pos.x.clamp(-4000.0, 4000.0).round(),
                y: pos.y.clamp(-4000.0, 4000.0).round(),
            },
        );
    }
    let preset = if let Some(raw_preset) = req.preset {
        match sanitize_fleet_preset(Some(raw_preset)) {
            Some(valid) => Some(valid),
            None => {
                return error_response(
                    StatusCode::BAD_REQUEST,
                    "invalid_layout_preset",
                    "Disposition inconnue (concentric, horizontal ou vertical).",
                    "Refusé : disposition inconnue",
                );
            }
        }
    } else {
        None
    };
    let viewport = match req.viewport {
        Some(v) if v.x.is_finite() && v.y.is_finite() && v.zoom.is_finite() => {
            Some(FleetViewport {
                x: (v.x.clamp(-6000.0, 6000.0) * 10.0).round() / 10.0,
                y: (v.y.clamp(-6000.0, 6000.0) * 10.0).round() / 10.0,
                zoom: (v.zoom.clamp(0.3, 2.5) * 1000.0).round() / 1000.0,
            })
        }
        Some(_) => {
            return error_response(
                StatusCode::BAD_REQUEST,
                "invalid_layout_viewport",
                "Paramètres de vue invalides.",
                "Refusé : vue invalide",
            );
        }
        None => None,
    };
    let sanitized = FleetLayoutPayload {
        positions: sanitized_positions,
        preset,
        viewport,
        canvas_height: req.canvas_height.map(|h| h.clamp(300, 1000)),
    };
    let path = fleet_layout_path(&state);
    let res = tokio::task::spawn_blocking(move || -> Result<FleetLayoutPayload, String> {
        save_fleet_layout(&path, &sanitized)?;
        Ok(sanitized)
    })
    .await;
    match res {
        Ok(Ok(payload)) => json_with_headers(StatusCode::OK, json!(payload)),
        Ok(Err(e)) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "layout_write_error",
            &e,
            &format!("Échec d'enregistrement : {e}"),
        ),
        Err(e) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "layout_join_error",
            &e.to_string(),
            "Opération interrompue",
        ),
    }
}

// ---------------------------------------------------------------------------
// Incidents & Auto-maintenance (lecture/controle du registre partage incidents.db)
// ---------------------------------------------------------------------------

fn run_incident_registry_cli(args: &[String]) -> Result<Value, String> {
    let local_db = std::env::var_os("HOME")
        .map(|h| PathBuf::from(h).join(".cache/bridget-core/incidents.db"))
        .filter(|p| p.exists());
    let local_script =
        PathBuf::from("/home/moi/10.Scripts/64.bridget/scripts/incident-registry.py");
    let output = if local_db.is_some() && local_script.is_file() {
        Command::new("python3")
            .arg(&local_script)
            .args(args)
            .output()
            .map_err(|e| format!("execution locale incident-registry impossible : {e}"))?
    } else {
        let mut cmd = Command::new("ssh");
        cmd.args([
            "-o",
            "ConnectTimeout=4",
            "-o",
            "BatchMode=yes",
            "cartae",
            "python3",
            "/home/moi/10.Scripts/64.bridget/scripts/incident-registry.py",
        ]);
        cmd.args(args);
        cmd.output()
            .map_err(|e| format!("appel ssh cartae incident-registry impossible : {e}"))?
    };
    if !output.status.success() {
        let err = String::from_utf8_lossy(&output.stderr).trim().to_string();
        let out = String::from_utf8_lossy(&output.stdout).trim().to_string();
        return Err(if !err.is_empty() { err } else { out });
    }
    serde_json::from_slice::<Value>(&output.stdout)
        .map_err(|e| format!("JSON incident-registry invalide : {e}"))
}

fn valid_incident_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

pub(crate) async fn route_api_incidents_get(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, false) {
        return error_response(status, code, msg, &format!("Refusé : {msg}"));
    }
    let res = tokio::task::spawn_blocking(|| {
        run_incident_registry_cli(&["status".into(), "--limit".into(), "30".into()])
    })
    .await;
    match res {
        Ok(Ok(val)) => json_with_headers(StatusCode::OK, val),
        Ok(Err(e)) => json_with_headers(
            StatusCode::OK,
            json!({
                "unavailable": true,
                "error": e,
                "paused": false,
                "autostart_last_hour": 0,
                "max_autostart_per_hour": 2,
                "counts": {"open": 0, "in_progress": 0, "fixed_on_main": 0, "resolved": 0, "dismissed": 0},
                "live_session_hosts": [],
                "incidents": []
            }),
        ),
        Err(e) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "incidents_join_error",
            &e.to_string(),
            "Lecture incidents interrompue",
        ),
    }
}

#[derive(Deserialize)]
pub(crate) struct IncidentsPauseRequest {
    paused: bool,
    #[serde(default)]
    reason: String,
}

pub(crate) async fn route_api_incidents_pause(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
    Json(req): Json<IncidentsPauseRequest>,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, true) {
        return error_response(status, code, msg, &format!("Refusé : {msg}"));
    }
    let reason: String = req
        .reason
        .chars()
        .filter(|c| !c.is_control())
        .take(180)
        .collect();
    let args = if req.paused {
        vec![
            "pause".into(),
            "--reason".into(),
            if reason.trim().is_empty() {
                "Pause demandée depuis la console Bridget".into()
            } else {
                reason
            },
        ]
    } else {
        vec!["resume".into()]
    };
    let res = tokio::task::spawn_blocking(move || run_incident_registry_cli(&args)).await;
    match res {
        Ok(Ok(val)) => json_with_headers(StatusCode::OK, val),
        Ok(Err(e)) => error_response(
            StatusCode::BAD_GATEWAY,
            "incidents_pause_failed",
            &e,
            &format!("Échec mise en pause : {e}"),
        ),
        Err(e) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "incidents_join_error",
            &e.to_string(),
            "Opération interrompue",
        ),
    }
}

#[derive(Deserialize)]
pub(crate) struct IncidentsActionRequest {
    incident_id: String,
    action: String,
    #[serde(default)]
    reason: String,
    #[serde(default)]
    build_id: String,
}

pub(crate) async fn route_api_incidents_action(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
    Json(req): Json<IncidentsActionRequest>,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, true) {
        return error_response(status, code, msg, &format!("Refusé : {msg}"));
    }
    if !valid_incident_id(&req.incident_id) {
        return error_response(
            StatusCode::BAD_REQUEST,
            "invalid_incident_id",
            "Identifiant d'incident invalide.",
            "Refusé : identifiant invalide",
        );
    }
    let clean_reason: String = req
        .reason
        .chars()
        .filter(|c| !c.is_control())
        .take(240)
        .collect();
    let args: Vec<String> = match req.action.as_str() {
        "dismiss" => vec![
            "dismiss".into(),
            "--id".into(),
            req.incident_id,
            "--reason".into(),
            if clean_reason.trim().is_empty() {
                "Classé faux positif depuis la console Bridget".into()
            } else {
                clean_reason
            },
        ],
        "resolve" => vec![
            "resolve".into(),
            "--id".into(),
            req.incident_id,
            "--build-id".into(),
            if req.build_id.trim().is_empty() {
                "manual-console".into()
            } else {
                req.build_id
                    .chars()
                    .filter(|c| !c.is_control())
                    .take(64)
                    .collect()
            },
            "--note".into(),
            if clean_reason.trim().is_empty() {
                "Clôturé depuis la console Bridget".into()
            } else {
                clean_reason
            },
        ],
        _ => {
            return error_response(
                StatusCode::BAD_REQUEST,
                "invalid_incident_action",
                "Action inconnue (dismiss ou resolve).",
                "Refusé : action inconnue",
            );
        }
    };
    let res = tokio::task::spawn_blocking(move || run_incident_registry_cli(&args)).await;
    match res {
        Ok(Ok(val)) => json_with_headers(StatusCode::OK, val),
        Ok(Err(e)) => error_response(
            StatusCode::BAD_GATEWAY,
            "incidents_action_failed",
            &e,
            &format!("Échec action incident : {e}"),
        ),
        Err(e) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "incidents_join_error",
            &e.to_string(),
            "Opération interrompue",
        ),
    }
}

// ---------------------------------------------------------------------------
// Spec 326 : Configuration d'instance en cascade (~/.config/bridget/settings.json)
//            et Observateur Quotidien 24 h (/api/settings/instance, /api/introspection/*)
// ---------------------------------------------------------------------------

fn resolve_console_settings_path(state: &ConsoleState) -> Result<PathBuf, String> {
    if let Some(p) = state.settings_path_override_ref() {
        return Ok(p);
    }
    #[cfg(test)]
    if let Some(parent) = state.prefs_path_ref().parent() {
        return Ok(parent.join("settings.json"));
    }
    crate::instance_settings::default_settings_path()
}

fn resolve_console_introspection_state_path(state: &ConsoleState) -> Result<PathBuf, String> {
    if let Some(p) = state.introspection_state_override_ref() {
        return Ok(p);
    }
    #[cfg(test)]
    if let Some(parent) = state.prefs_path_ref().parent() {
        return Ok(parent.join("introspection-state.json"));
    }
    crate::daily_introspector::default_introspection_state_path()
}

fn resolve_console_introspection_db_path(state: &ConsoleState) -> Option<PathBuf> {
    if let Some(p) = state.introspection_db_override_ref() {
        return Some(p);
    }
    #[cfg(test)]
    {
        state
            .prefs_path_ref()
            .parent()
            .map(|p| p.join("bridget.db"))
            .filter(|p| p.exists())
    }
    #[cfg(not(test))]
    {
        crate::daily_introspector::default_daemon_db_path()
    }
}

fn build_instance_settings_payload(
    settings_path: &Path,
    reg_path_opt: Option<&Path>,
    db_path_opt: Option<&Path>,
) -> Result<Value, String> {
    let (settings, exists_on_disk) =
        crate::instance_settings::load_settings_from_path(settings_path)?;
    let mut discovered_inputs: Vec<crate::instance_settings::DiscoveredModelInput> = Vec::new();
    let mut known_projects: BTreeSet<String> = BTreeSet::new();
    let mut known_machines: BTreeSet<String> = BTreeSet::new();

    let local_m = local_machine_name();
    if !local_m.trim().is_empty() {
        known_machines.insert(local_m);
    }
    for k in settings.projects.keys() {
        known_projects.insert(k.clone());
    }
    for k in settings.project_identities.keys() {
        known_projects.insert(k.clone());
    }
    for k in settings.machine_identities.keys() {
        known_machines.insert(k.clone());
    }

    if let Some(reg_path) = reg_path_opt
        && let Ok(raw) = crate::registry::read_private_registry(reg_path)
        && let Ok(reg_file) = serde_json::from_str::<crate::registry::AgentRegistryFile>(&raw)
    {
        for mid in reg_file.machines.keys() {
            if !mid.trim().is_empty() {
                known_machines.insert(mid.trim().to_string());
            }
        }
        for def in reg_file.agents.values() {
            let eng = if def.command.contains("claude") {
                "claude"
            } else if def.command.contains("codex") {
                "codex"
            } else if def.command.contains("agy") || def.command.contains("antigravity") {
                "antigravity"
            } else if def.command.contains("cursor") {
                "cursor"
            } else {
                def.command.as_str()
            };
            for (model_name, cap) in &def.capabilities.models {
                if !model_name.trim().is_empty() {
                    discovered_inputs.push(crate::instance_settings::DiscoveredModelInput {
                        engine: eng.to_string(),
                        model: model_name.clone(),
                        supported_efforts: cap.efforts.clone(),
                        observed_at: None,
                    });
                }
            }
        }
        if let Some(obj) = reg_file.project_preferences.as_object() {
            for k in obj.keys() {
                if !k.trim().is_empty() {
                    known_projects.insert(k.trim().to_string());
                }
            }
        }
        if let Some(rp) = reg_file.routing_policy {
            for mid in rp.machine_policies.keys() {
                if !mid.trim().is_empty() {
                    known_machines.insert(mid.trim().to_string());
                }
            }
            let mut conn_engine: BTreeMap<String, String> = BTreeMap::new();
            for c in &rp.connections {
                if !c.machine_id.trim().is_empty() {
                    known_machines.insert(c.machine_id.trim().to_string());
                }
                conn_engine.insert(c.connection_id.clone(), c.engine.clone());
            }
            for (cid, models) in &rp.model_catalog {
                let eng = conn_engine
                    .get(cid)
                    .cloned()
                    .unwrap_or_else(|| "découvert".to_string());
                for m in models {
                    discovered_inputs.push(crate::instance_settings::DiscoveredModelInput {
                        engine: eng.clone(),
                        model: m.model.clone(),
                        supported_efforts: m.supported_efforts.clone(),
                        observed_at: m.observed_at,
                    });
                }
            }
        }
    }

    // Completer les projets connus depuis bridget.db en lecture seule si disponible.
    if let Some(db_path) = db_path_opt
        && db_path.is_file()
        && let Ok(conn) = rusqlite::Connection::open_with_flags(
            db_path,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
    {
        let _ = conn.busy_timeout(Duration::from_millis(400));
        if let Ok(mut stmt) = conn.prepare(
            "SELECT DISTINCT project_id FROM native_tasks WHERE project_id IS NOT NULL AND project_id != '' LIMIT 64",
        ) && let Ok(rows) = stmt.query_map([], |r| r.get::<_, String>(0))
        {
            for p in rows.flatten() {
                let clean = p.trim();
                if !clean.is_empty() {
                    known_projects.insert(clean.to_string());
                }
            }
        }
    }

    let now_ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs() as i64);
    let discovered_models = settings.evaluate_discovered_catalog(&discovered_inputs, now_ts);
    let resolved_global =
        crate::instance_settings::serialize_resolved_for_api(&settings.resolve_for_project(None));
    let mut resolved_projects: BTreeMap<String, Value> = BTreeMap::new();
    for proj in &known_projects {
        resolved_projects.insert(
            proj.clone(),
            crate::instance_settings::serialize_resolved_for_api(
                &settings.resolve_for_project(Some(proj)),
            ),
        );
    }

    Ok(json!({
        "status": "ok",
        "path": settings_path.to_string_lossy(),
        "exists_on_disk": exists_on_disk,
        "settings": settings,
        "discovered_models": discovered_models,
        "known_projects": known_projects.into_iter().collect::<Vec<_>>(),
        "known_machines": known_machines.into_iter().collect::<Vec<_>>(),
        "resolved_global": resolved_global,
        "resolved_projects": resolved_projects,
    }))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct WakeSelection {
    schedule_ids: Vec<String>,
    operation: bridget_transport::protocol::WakeManagement,
}

pub(crate) async fn route_api_settings_wakes_get(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
) -> Response {
    settings_wakes(&state, &headers, None).await
}

pub(crate) async fn route_api_settings_wakes_post(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
    Json(input): Json<WakeSelection>,
) -> Response {
    settings_wakes(&state, &headers, Some(input)).await
}

async fn settings_wakes(
    state: &ConsoleState,
    headers: &HeaderMap,
    input: Option<WakeSelection>,
) -> Response {
    use bridget_transport::protocol::{
        DaemonToWrapper, WAKE_CONTRACT_VERSION, WakeAction, WakeRequest, WrapperToDaemon,
    };
    if let Err((status, code, msg)) = check_private_auth(state, headers, input.is_some()) {
        return error_response(status, code, msg, msg);
    }
    let action = match input {
        None => WakeAction::AdminOverview {},
        Some(WakeSelection {
            schedule_ids,
            operation,
        }) => {
            if schedule_ids.is_empty()
                || schedule_ids.len() > 128
                || schedule_ids
                    .iter()
                    .any(|id| crate::threads::canonical_uuid(id).as_ref() != Some(id))
            {
                return error_response(
                    StatusCode::BAD_REQUEST,
                    "invalid_request",
                    "Sélection invalide.",
                    "Actualisez les réveils.",
                );
            }
            WakeAction::AdminManage {
                schedule_ids,
                operation,
            }
        }
    };
    let reply = tokio::task::spawn_blocking(move || {
        crate::cli::send_control_request_within(
            WrapperToDaemon::WakeRequest {
                request: WakeRequest {
                    version: WAKE_CONTRACT_VERSION,
                    request: action,
                },
            },
            Duration::from_secs(8),
        )
    })
    .await;
    if let Ok(Ok(DaemonToWrapper::WakeResult { result })) = reply
        && result.version == WAKE_CONTRACT_VERSION
    {
        match result.result["status"].as_str() {
            Some("overview") => return json_with_headers(StatusCode::OK, result.result),
            Some("updated") => return json_with_headers(StatusCode::OK, json!({"updated":true})),
            Some("refused") => {
                return error_response(
                    StatusCode::CONFLICT,
                    "wake_unavailable",
                    "La sélection ne peut plus être modifiée. Actualisez la liste.",
                    "Actualisez les réveils.",
                );
            }
            _ => {}
        }
    }
    error_response(
        StatusCode::SERVICE_UNAVAILABLE,
        "wake_unconfirmed",
        "Aucune confirmation du service. Actualisez avant toute autre action.",
        "Vérifiez la liste des réveils.",
    )
}

pub(crate) async fn route_api_settings_instance_get(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, false) {
        return error_response(status, code, msg, &format!("Refusé : {msg}"));
    }
    let settings_path = match resolve_console_settings_path(&state) {
        Ok(p) => p,
        Err(e) => {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "settings_path_unavailable",
                &e,
                &format!("Refusé : {e}"),
            );
        }
    };
    let reg_path = resolve_target_registry(&state).ok();
    let db_path = resolve_console_introspection_db_path(&state);
    let res = tokio::task::spawn_blocking(move || {
        build_instance_settings_payload(&settings_path, reg_path.as_deref(), db_path.as_deref())
    })
    .await;
    match res {
        Ok(Ok(val)) => json_with_headers(StatusCode::OK, val),
        Ok(Err(e)) => error_response(
            StatusCode::BAD_REQUEST,
            "instance_settings_read_failed",
            &e,
            &format!("Refusé : {e}"),
        ),
        Err(e) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "instance_settings_join_error",
            &e.to_string(),
            "Lecture des paramètres interrompue",
        ),
    }
}

pub(crate) async fn route_api_settings_instance_post(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, true) {
        return error_response(status, code, msg, &format!("Refusé : {msg}"));
    }
    let settings_path = match resolve_console_settings_path(&state) {
        Ok(p) => p,
        Err(e) => {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "settings_path_unavailable",
                &e,
                &format!("Refusé : {e}"),
            );
        }
    };
    let reg_path = resolve_target_registry(&state).ok();
    let db_path = resolve_console_introspection_db_path(&state);
    let res = tokio::task::spawn_blocking(move || -> Result<Value, String> {
        if body.get("section").and_then(Value::as_str) == Some("limits") {
            return crate::instance_settings::limits::request(&settings_path, body);
        }
        let _ = crate::instance_settings::mutate_settings_section_at_path(&settings_path, &body)?;
        build_instance_settings_payload(&settings_path, reg_path.as_deref(), db_path.as_deref())
    })
    .await;
    match res {
        Ok(Ok(val)) => json_with_headers(StatusCode::OK, val),
        Ok(Err(e)) => error_response(
            StatusCode::BAD_REQUEST,
            "invalid_instance_settings",
            &e,
            &format!("Refusé : {e}"),
        ),
        Err(e) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "instance_settings_join_error",
            &e.to_string(),
            "Enregistrement des paramètres interrompu",
        ),
    }
}

pub(crate) async fn route_api_introspection_get(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
) -> Response {
    handle_introspection_report(state, headers, false).await
}

pub(crate) async fn route_api_introspection_run(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
) -> Response {
    handle_introspection_report(state, headers, true).await
}

async fn handle_introspection_report(
    state: ConsoleState,
    headers: HeaderMap,
    is_mutation: bool,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, is_mutation) {
        return error_response(status, code, msg, &format!("Refusé : {msg}"));
    }
    let settings_path = match resolve_console_settings_path(&state) {
        Ok(p) => p,
        Err(e) => {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "settings_path_unavailable",
                &e,
                &format!("Refusé : {e}"),
            );
        }
    };
    let state_path = match resolve_console_introspection_state_path(&state) {
        Ok(p) => p,
        Err(e) => {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "introspection_path_unavailable",
                &e,
                &format!("Refusé : {e}"),
            );
        }
    };
    let db_path = resolve_console_introspection_db_path(&state);
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64;
    let res = tokio::task::spawn_blocking(move || -> Result<Value, String> {
        let (settings, _) = crate::instance_settings::load_settings_from_path(&settings_path)?;
        let persisted = crate::daily_introspector::load_introspection_state(&state_path);
        let report = crate::daily_introspector::analyze_last_24h(
            db_path.as_deref(),
            &settings,
            &persisted,
            now,
        );
        Ok(json!(report))
    })
    .await;
    match res {
        Ok(Ok(val)) => json_with_headers(StatusCode::OK, val),
        Ok(Err(e)) => error_response(
            StatusCode::BAD_REQUEST,
            "introspection_failed",
            &e,
            &format!("Refusé : {e}"),
        ),
        Err(e) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "introspection_join_error",
            &e.to_string(),
            "Analyse 24 h interrompue",
        ),
    }
}

#[derive(Deserialize)]
pub(crate) struct IntrospectionActionPayload {
    pub suggestion_id: String,
    pub action: String,
}

pub(crate) async fn route_api_introspection_action(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
    Json(req): Json<IntrospectionActionPayload>,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, true) {
        return error_response(status, code, msg, &format!("Refusé : {msg}"));
    }
    let settings_path = match resolve_console_settings_path(&state) {
        Ok(p) => p,
        Err(e) => {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "settings_path_unavailable",
                &e,
                &format!("Refusé : {e}"),
            );
        }
    };
    let state_path = match resolve_console_introspection_state_path(&state) {
        Ok(p) => p,
        Err(e) => {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "introspection_path_unavailable",
                &e,
                &format!("Refusé : {e}"),
            );
        }
    };
    let db_path = resolve_console_introspection_db_path(&state);
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64;
    let res = tokio::task::spawn_blocking(move || -> Result<Value, String> {
        let report = crate::daily_introspector::apply_introspection_action(
            &settings_path,
            &state_path,
            db_path.as_deref(),
            &req.suggestion_id,
            &req.action,
            now,
        )?;
        Ok(json!(report))
    })
    .await;
    match res {
        Ok(Ok(val)) => json_with_headers(StatusCode::OK, val),
        Ok(Err(e))
            if e.starts_with("revert_conflict_manual_edit")
                || e.starts_with("revert_refused_manual_edit") =>
        {
            error_response(
                StatusCode::CONFLICT,
                "revert_conflict_manual_edit",
                &e,
                "Conflit : ce réglage a été modifié manuellement depuis son application ; votre choix plus récent est conservé.",
            )
        }
        Ok(Err(e)) => error_response(
            StatusCode::BAD_REQUEST,
            "introspection_action_failed",
            &e,
            &format!("Refusé : {e}"),
        ),
        Err(e) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "introspection_join_error",
            &e.to_string(),
            "Action Observateur interrompue",
        ),
    }
}

#[derive(Debug, Deserialize)]
pub(crate) struct UsageEfficiencyQuery {
    #[serde(default)]
    window_days: Option<u32>,
    #[serde(default)]
    step: Option<String>,
    #[serde(default)]
    machine: Option<String>,
    #[serde(default)]
    provider: Option<String>,
    #[serde(default)]
    project: Option<String>,
    #[serde(default)]
    tz_offset_min: Option<i32>,
}

/// Route console `GET /api/usage/efficiency` : cockpit efficacite, classes S/A/B/C,
/// routage et burn rate avec pas reglable (`hour` / `day` / `month`), 0 jeton LLM.
pub(crate) async fn route_api_usage_efficiency(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
    axum::extract::Query(query): axum::extract::Query<UsageEfficiencyQuery>,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, false) {
        return error_response(status, code, msg, &format!("Refusé : {msg}"));
    }
    let settings_path = match resolve_console_settings_path(&state) {
        Ok(p) => p,
        Err(e) => {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "settings_path_unavailable",
                &e,
                &format!("Refusé : {e}"),
            );
        }
    };
    let db_path = resolve_console_introspection_db_path(&state);
    let hist_path = crate::efficiency_cockpit::default_history_jsonl_path(db_path.as_deref());
    let filter = crate::efficiency_cockpit::EfficiencyFilter {
        window_days: query.window_days.unwrap_or(7).clamp(1, 365),
        step: query.step,
        machine: query.machine,
        provider: query.provider,
        project: query.project,
        tz_offset_min: query.tz_offset_min.unwrap_or(60),
    };
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64;
    let res = tokio::task::spawn_blocking(move || -> Result<Value, String> {
        let (settings, _) = crate::instance_settings::load_settings_from_path(&settings_path)?;
        let report = crate::efficiency_cockpit::compute_efficiency_report(
            db_path.as_deref(),
            hist_path.as_deref(),
            &settings,
            &filter,
            now,
        );
        Ok(json!(report))
    })
    .await;
    match res {
        Ok(Ok(val)) => json_with_headers(StatusCode::OK, val),
        Ok(Err(e)) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "efficiency_compute_failed",
            &e,
            &format!("Erreur calcul efficacité : {e}"),
        ),
        Err(e) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "efficiency_join_error",
            &e.to_string(),
            "Calcul efficacité interrompu",
        ),
    }
}

/// Route console `POST /api/usage/efficiency/simulate` : simulation hors-ligne d'une
/// politique de classes sur l'historique reel (0 jeton LLM, aucune ecriture).
pub(crate) async fn route_api_usage_efficiency_simulate(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
    axum::Json(req): axum::Json<crate::efficiency_cockpit::PolicySimulationRequest>,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, true) {
        return error_response(status, code, msg, &format!("Refusé : {msg}"));
    }
    let settings_path = match resolve_console_settings_path(&state) {
        Ok(p) => p,
        Err(e) => {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "settings_path_unavailable",
                &e,
                &format!("Refusé : {e}"),
            );
        }
    };
    let db_path = resolve_console_introspection_db_path(&state);
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64;
    let res = tokio::task::spawn_blocking(move || -> Result<Value, String> {
        let (settings, _) = crate::instance_settings::load_settings_from_path(&settings_path)?;
        let result = crate::efficiency_cockpit::simulate_policy_on_history(
            db_path.as_deref(),
            &settings,
            &req,
            now,
        );
        Ok(json!(result))
    })
    .await;
    match res {
        Ok(Ok(val)) => json_with_headers(StatusCode::OK, val),
        Ok(Err(e)) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "efficiency_simulate_failed",
            &e,
            &format!("Erreur simulation : {e}"),
        ),
        Err(e) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "efficiency_simulate_join_error",
            &e.to_string(),
            "Simulation interrompue",
        ),
    }
}
