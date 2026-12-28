//! Console web locale durcie de Bridget (`bridget accounts ui`, Lot 1a-0).
//!
//! - Écoute strictement locale (`127.0.0.1:0` par défaut).
//! - Garde serveur commune (`Host`, `Origin`, cookie propre au port + preuve `x-bridget-token`
//!   cloisonnée par origine dans `sessionStorage`, échange unique du jeton de lancement).
//! - Routeur minimal Lot 1a-0 : ferme les anciennes routes différées (`/api/prepare`,
//!   `/api/login/*`, `/api/automanaged/*`).
//! - Thèmes `system | light | dark` persistés dans `ui-prefs.json` (`0600`) sans flash.
//! - Activation/désactivation en deux temps (`preview` + `apply`) via `provider_accounts`
//!   uniquement sur registre local/maître d'autorité attestée.

use crate::accounts_connect::{
    ConnectionStatus, FleetAuthStatus, collect_fleet_status, open_browser, valid_machine_id,
};
use crate::cli_table::table_println as println;
use crate::provider_accounts;
use crate::registry::AgentRegistry;
use axum::Router;
use axum::extract::{DefaultBodyLimit, Query, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{Html, IntoResponse, Json, Response};
use axum::routing::{get, patch, post};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const INDEX_HTML: &str = include_str!("../assets/console/index.html");
const STYLES_CSS: &str = include_str!("../assets/console/styles.css");
const BOOTSTRAP_JS: &str = include_str!("../assets/console/bootstrap.js");
const GRAMMAIRE_JS: &str = include_str!("../assets/console/grammaire.js");
const THEME_KIT_CSS: &str = include_str!("../assets/console/vendor/theme-kit.css");
const THEME_KIT_JS: &str = include_str!("../assets/console/vendor/theme-kit.iife.js");
const SETTINGS_KIT_CSS: &str = include_str!("../assets/console/vendor/settings-kit.css");
const SETTINGS_KIT_JS: &str = include_str!("../assets/console/vendor/settings-kit.iife.js");
const APP_SHELL_KIT_CSS: &str = include_str!("../assets/console/vendor/app-shell-kit.css");
const APP_SHELL_KIT_JS: &str = include_str!("../assets/console/vendor/app-shell-kit.iife.js");
const GRAMMAIRE_KIT_CSS: &str = include_str!("../assets/console/vendor/grammaire-kit.css");
const GRAMMAIRE_KIT_JS: &str = include_str!("../assets/console/vendor/grammaire-kit.iife.js");
const INCIDENT_KIT_CSS: &str = include_str!("../assets/console/vendor/incident-kit.css");
const INCIDENT_KIT_JS: &str = include_str!("../assets/console/vendor/incident-kit.iife.js");
const APP_JS: &str = include_str!("../assets/console/app.js");
const API_JS: &str = include_str!("../assets/console/api.js");
const LOGOS_JS: &str = include_str!("../assets/console/logos.js");
const BRIDGET_LOGO_SVG: &str = include_str!("../../../assets/branding/bridget-logo.svg");
const VIEW_ACCOUNTS_JS: &str = include_str!("../assets/console/views/accounts.js");
const VIEW_ACTIVITY_JS: &str = include_str!("../assets/console/views/activity.js");
const VIEW_MACHINES_JS: &str = include_str!("../assets/console/views/machines.js");
const VIEW_PROJECT_IDENTITY_JS: &str = include_str!("../assets/console/views/project_identity.js");
const VIEW_SETTINGS_JS: &str = include_str!("../assets/console/views/settings.js");
const VIEW_USAGE_JS: &str = include_str!("../assets/console/views/usage.js");
const VIEW_USAGE_ANALYTICS_JS: &str = include_str!("../assets/console/views/usage_analytics.js");
const VIEW_EFFICIENCY_COCKPIT_JS: &str =
    include_str!("../assets/console/views/efficiency_cockpit.js");

const SESSION_TTL: Duration = Duration::from_secs(8 * 3600);
const PREVIEW_TTL: Duration = Duration::from_secs(300);
pub(crate) const DEFAULT_PERSISTENT_PORT: u16 = 4747;
const PERSISTENT_COOKIE_MAX_AGE_SECS: u64 = 30 * 24 * 3600;
const PAIRING_TOKEN_TTL_SECS: i64 = 300;

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PersistentConsoleSession {
    version: u8,
    port: u16,
    session_id: String,
    client_token: String,
    created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PairingTokenRecord {
    token: String,
    port: u16,
    expires_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct RegistryAuthority {
    pub owner_kind: String,
    pub owner_badge: String,
    pub writable: bool,
}

#[derive(Debug, Clone)]
struct BoundPreview {
    session_id: String,
    registry_path: PathBuf,
    action: String,
    account_id: String,
    expected_sha256: String,
    expires_at: Instant,
}

#[derive(Clone)]
pub(crate) struct ConsoleState {
    expected_host: String,
    expected_origin: String,
    trusted_sso_origin: Option<String>,
    sso_proxy_secret: Option<String>,
    sso_allowed_users: Vec<String>,
    cookie_name: String,
    launch_token: Arc<Mutex<Option<String>>>,
    session_id: String,
    client_token: String,
    expires_at: Instant,
    persistent: bool,
    pairing_token_path: Option<PathBuf>,
    registry_override: Option<PathBuf>,
    attested_default_registry: Option<PathBuf>,
    prefs_path: PathBuf,
    previews: Arc<Mutex<HashMap<String, BoundPreview>>>,
    routing_previews: Arc<Mutex<HashMap<String, crate::console_admin::BoundRoutingPreview>>>,
    deploy_jobs: Arc<Mutex<HashMap<String, Arc<Mutex<crate::console_admin::DeployJob>>>>>,
    login_sessions: Arc<Mutex<HashMap<String, Arc<Mutex<crate::console_login::LoginSession>>>>>,
    activity_override: Option<Arc<dyn crate::console_activity::ActivityBackend>>,
    settings_path_override: Option<PathBuf>,
    introspection_state_override: Option<PathBuf>,
    introspection_db_override: Option<PathBuf>,
}

impl ConsoleState {
    pub(crate) fn registry_override_ref(&self) -> Option<PathBuf> {
        self.registry_override.clone()
    }
    pub(crate) fn settings_path_override_ref(&self) -> Option<PathBuf> {
        self.settings_path_override.clone()
    }
    pub(crate) fn introspection_state_override_ref(&self) -> Option<PathBuf> {
        self.introspection_state_override.clone()
    }
    pub(crate) fn introspection_db_override_ref(&self) -> Option<PathBuf> {
        self.introspection_db_override.clone()
    }
    pub(crate) fn activity_backend_override(
        &self,
    ) -> Option<Arc<dyn crate::console_activity::ActivityBackend>> {
        self.activity_override.clone()
    }
    #[cfg(test)]
    #[allow(dead_code)]
    pub(crate) fn with_settings_paths(
        mut self,
        settings_path: PathBuf,
        introspection_state: PathBuf,
        introspection_db: Option<PathBuf>,
    ) -> Self {
        self.settings_path_override = Some(settings_path);
        self.introspection_state_override = Some(introspection_state);
        self.introspection_db_override = introspection_db;
        self
    }
    #[cfg(test)]
    pub(crate) fn with_trusted_sso_origin(mut self, origin: impl Into<String>) -> Self {
        self.trusted_sso_origin = Some(origin.into());
        self
    }
    #[cfg(test)]
    pub(crate) fn with_sso_guard(
        mut self,
        secret: Option<String>,
        allowed_users: Vec<String>,
    ) -> Self {
        self.sso_proxy_secret = secret;
        self.sso_allowed_users = allowed_users
            .into_iter()
            .map(|u| u.trim().to_ascii_lowercase())
            .filter(|u| !u.is_empty())
            .collect();
        self
    }
    #[cfg(test)]
    pub(crate) fn with_activity_backend(
        mut self,
        backend: Arc<dyn crate::console_activity::ActivityBackend>,
    ) -> Self {
        self.activity_override = Some(backend);
        self
    }
    pub(crate) fn attested_default_registry_ref(&self) -> Option<PathBuf> {
        self.attested_default_registry.clone()
    }
    pub(crate) fn incidents_store_dir(&self) -> PathBuf {
        self.prefs_path
            .parent()
            .unwrap_or_else(|| Path::new("."))
            .join("incident-kit")
    }
    pub(crate) fn public_base_url(&self, headers: &HeaderMap) -> String {
        if let Some(ref origin) = self.trusted_sso_origin
            && !origin.trim().is_empty()
        {
            return origin.trim_end_matches('/').to_string();
        }
        if let Some(origin) = headers
            .get(header::ORIGIN)
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            && origin.starts_with("https://")
        {
            return origin.trim_end_matches('/').to_string();
        }
        self.expected_origin.trim_end_matches('/').to_string()
    }
    pub(crate) fn expected_origin_ref(&self) -> &str {
        &self.expected_origin
    }
    pub(crate) fn session_id_ref(&self) -> &str {
        &self.session_id
    }
    pub(crate) fn prefs_path_ref(&self) -> &Path {
        &self.prefs_path
    }
    #[cfg(test)]
    pub(crate) fn client_token_ref(&self) -> &str {
        &self.client_token
    }
    pub(crate) fn routing_previews_lock(
        &self,
    ) -> std::sync::MutexGuard<'_, HashMap<String, crate::console_admin::BoundRoutingPreview>> {
        self.routing_previews
            .lock()
            .unwrap_or_else(|e| e.into_inner())
    }
    pub(crate) fn deploy_jobs_lock(
        &self,
    ) -> std::sync::MutexGuard<'_, HashMap<String, Arc<Mutex<crate::console_admin::DeployJob>>>>
    {
        self.deploy_jobs.lock().unwrap_or_else(|e| e.into_inner())
    }
    pub(crate) fn login_sessions_lock(
        &self,
    ) -> std::sync::MutexGuard<'_, HashMap<String, Arc<Mutex<crate::console_login::LoginSession>>>>
    {
        self.login_sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
    }
}

#[derive(Deserialize)]
struct BootstrapQuery {
    token: Option<String>,
    view: Option<String>,
    sub: Option<String>,
    graph: Option<String>,
    task: Option<String>,
    embed: Option<String>,
    theme: Option<String>,
    lang: Option<String>,
    q: Option<String>,
}

fn sanitize_query_token(raw: Option<&str>, max_len: usize) -> Option<String> {
    let trimmed = raw?.trim();
    if trimmed.is_empty() || trimmed.len() > max_len {
        return None;
    }
    if trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
    {
        Some(trimmed.to_string())
    } else {
        None
    }
}

fn build_bootstrap_query_string(query: &BootstrapQuery) -> String {
    let mut parts: Vec<String> = Vec::new();
    let effective_view = query
        .view
        .as_deref()
        .and_then(|v| normalize_console_view(v).ok())
        .or_else(|| {
            if query.graph.is_some() || query.task.is_some() {
                Some("activity".to_string())
            } else {
                None
            }
        });
    if let Some(v) = effective_view {
        parts.push(format!("view={v}"));
    }
    if let Some(sub) = sanitize_query_token(query.sub.as_deref(), 128) {
        parts.push(format!("sub={sub}"));
    }
    if let Some(g) = sanitize_query_token(query.graph.as_deref(), 128) {
        parts.push(format!("graph={g}"));
    }
    if let Some(t) = sanitize_query_token(query.task.as_deref(), 128) {
        parts.push(format!("task={t}"));
    }
    if matches!(query.embed.as_deref(), Some("drawer")) {
        parts.push("embed=drawer".to_string());
    }
    if let Some(th) = query.theme.as_deref()
        && matches!(th, "light" | "dark" | "system")
    {
        parts.push(format!("theme={th}"));
    }
    if let Some(lg) = query.lang.as_deref()
        && matches!(lg, "fr" | "en")
    {
        parts.push(format!("lang={lg}"));
    }
    if let Some(q) = sanitize_query_token(query.q.as_deref(), 128) {
        parts.push(format!("q={q}"));
    }
    if parts.is_empty() {
        String::new()
    } else {
        format!("?{}", parts.join("&"))
    }
}

#[derive(Deserialize)]
struct ThemePrefsPayload {
    #[serde(default)]
    theme: Option<String>,
    #[serde(default)]
    lang: Option<String>,
}

#[derive(Deserialize)]
struct AccountPreviewRequest {
    connection_id: String,
    machine_id: String,
    action: String,
}

#[derive(Deserialize)]
struct AccountApplyRequest {
    preview_id: String,
}

#[derive(Serialize)]
struct EnrichedConnection {
    #[serde(flatten)]
    base: ConnectionStatus,
    owner_kind: String,
    owner_badge: String,
    writable: bool,
    cli_hint: Option<String>,
}

#[derive(Serialize)]
struct ConsoleStatusResponse {
    local_machine: String,
    checked_at: i64,
    machines: Vec<String>,
    known_machines: Vec<String>,
    connections: Vec<EnrichedConnection>,
    kairn_configured: bool,
    kairn_taxonomy: crate::kairn_bridge::KairnTaxonomySnapshot,
    kairn_bridge: crate::kairn_bridge::KairnBridgeStatus,
}

fn state_dir() -> Result<PathBuf, String> {
    if let Ok(home) = std::env::var("BRIDGET_HOME")
        && !home.trim().is_empty()
    {
        return Ok(PathBuf::from(home));
    }
    let home = std::env::var("HOME").map_err(|_| "variable HOME absente".to_string())?;
    Ok(PathBuf::from(home).join(".cache").join("bridget-core"))
}

pub(crate) fn ui_prefs_path() -> Result<PathBuf, String> {
    Ok(state_dir()?.join("ui-prefs.json"))
}

fn console_session_path() -> Result<PathBuf, String> {
    Ok(state_dir()?.join("console-session.json"))
}

fn console_pairing_token_path() -> Result<PathBuf, String> {
    Ok(state_dir()?.join("console-pairing-token.json"))
}

fn unix_now_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64
}

fn write_private_json<T: Serialize>(path: &Path, value: &T) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| "dossier parent privé manquant".to_string())?;
    crate::environment::ensure_private_directory(parent)?;
    let tmp = parent.join(format!(
        ".{}.{}.tmp",
        path.file_name().and_then(|n| n.to_str()).unwrap_or("file"),
        uuid::Uuid::new_v4().simple()
    ));
    let mut payload =
        serde_json::to_vec_pretty(value).map_err(|e| format!("sérialisation impossible : {e}"))?;
    payload.push(b'\n');
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&tmp)
        .map_err(|e| format!("création temporaire impossible : {e}"))?;
    file.write_all(&payload)
        .and_then(|_| file.sync_all())
        .map_err(|e| {
            let _ = fs::remove_file(&tmp);
            format!("écriture privée impossible : {e}")
        })?;
    drop(file);
    fs::rename(&tmp, path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("remplacement atomique impossible : {e}")
    })?;
    Ok(())
}

fn load_or_create_persistent_session(
    path: &Path,
    port: u16,
    rotate: bool,
) -> Result<PersistentConsoleSession, String> {
    if !rotate
        && let Ok(raw) = fs::read_to_string(path)
        && let Ok(saved) = serde_json::from_str::<PersistentConsoleSession>(&raw)
        && saved.version == 1
        && saved.port == port
        && !saved.session_id.is_empty()
        && !saved.client_token.is_empty()
    {
        return Ok(saved);
    }
    let fresh = PersistentConsoleSession {
        version: 1,
        port,
        session_id: uuid::Uuid::new_v4().simple().to_string(),
        client_token: uuid::Uuid::new_v4().simple().to_string(),
        created_at: unix_now_secs(),
    };
    write_private_json(path, &fresh)?;
    Ok(fresh)
}

fn mint_pairing_token(path: &Path, port: u16) -> Result<String, String> {
    let token = uuid::Uuid::new_v4().simple().to_string();
    let rec = PairingTokenRecord {
        token: token.clone(),
        port,
        expires_at: unix_now_secs() + PAIRING_TOKEN_TTL_SECS,
    };
    write_private_json(path, &rec)?;
    Ok(token)
}

fn consume_pairing_token_file(path: &Path, expected_port: u16, provided: &str) -> bool {
    let Ok(raw) = fs::read_to_string(path) else {
        return false;
    };
    let Ok(rec) = serde_json::from_str::<PairingTokenRecord>(&raw) else {
        let _ = fs::remove_file(path);
        return false;
    };
    let now = unix_now_secs();
    if now >= rec.expires_at {
        let _ = fs::remove_file(path);
        return false;
    }
    if rec.port == expected_port && rec.token == provided {
        let _ = fs::remove_file(path);
        true
    } else {
        false
    }
}

fn validate_trusted_sso_origin(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim().trim_end_matches('/');
    let Some(authority) = trimmed.strip_prefix("https://") else {
        return Err("--trusted-sso-origin doit commencer par https://".to_string());
    };
    if authority.is_empty()
        || authority.contains('/')
        || authority.contains('?')
        || authority.contains('#')
        || authority.contains('@')
        || !trimmed.bytes().all(|b| b > 0x20 && b != 0x7f)
    {
        return Err("--trusted-sso-origin invalide (origine HTTPS pure attendue, ex. https://bridget.cartae.app)".to_string());
    }
    Ok(trimmed.to_string())
}

fn constant_time_eq_bytes(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn valid_sso_header_value(raw: &str) -> Option<&str> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 256 || !trimmed.bytes().all(|b| b >= 0x20 && b != 0x7f)
    {
        return None;
    }
    Some(trimmed)
}

fn is_sso_authenticated(headers: &HeaderMap, state: &ConsoleState) -> bool {
    if state.trusted_sso_origin.is_none() {
        return false;
    }
    if let Some(expected_secret) = state.sso_proxy_secret.as_deref() {
        let Some(provided) = headers
            .get("x-bridget-sso-secret")
            .and_then(|v| v.to_str().ok())
            .and_then(valid_sso_header_value)
        else {
            return false;
        };
        if !constant_time_eq_bytes(provided.as_bytes(), expected_secret.as_bytes()) {
            return false;
        }
    }
    let Some(user) = headers
        .get("x-authenticated-user")
        .and_then(|v| v.to_str().ok())
        .and_then(valid_sso_header_value)
    else {
        return false;
    };
    let Some(sub) = headers
        .get("x-authenticated-sub")
        .and_then(|v| v.to_str().ok())
        .and_then(valid_sso_header_value)
    else {
        return false;
    };
    if !state.sso_allowed_users.is_empty() {
        let u_low = user.to_ascii_lowercase();
        let s_low = sub.to_ascii_lowercase();
        if !state
            .sso_allowed_users
            .iter()
            .any(|allowed| allowed == &u_low || allowed == &s_low)
        {
            return false;
        }
    }
    true
}

fn session_cookie_header(state: &ConsoleState) -> Option<HeaderValue> {
    let secure = if state.trusted_sso_origin.is_some() {
        "; Secure"
    } else {
        ""
    };
    let raw = if state.persistent {
        format!(
            "{}={}; HttpOnly; SameSite=Strict; Path=/; Max-Age={}{secure}",
            state.cookie_name, state.session_id, PERSISTENT_COOKIE_MAX_AGE_SECS
        )
    } else {
        format!(
            "{}={}; HttpOnly; SameSite=Strict; Path=/{secure}",
            state.cookie_name, state.session_id
        )
    };
    HeaderValue::from_str(&raw).ok()
}

pub(crate) fn load_theme_pref_from(path: &Path) -> String {
    let raw = match fs::read_to_string(path) {
        Ok(text) => text,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return "system".to_string(),
        Err(err) => {
            log::warn!(
                "ui-prefs illisible ({}), repli sur system : {}",
                path.display(),
                err
            );
            return "system".to_string();
        }
    };
    let parsed: Result<Value, _> = serde_json::from_str(&raw);
    match parsed
        .ok()
        .and_then(|v| v.get("theme").and_then(Value::as_str).map(str::to_string))
        .as_deref()
    {
        Some("light") => "light".to_string(),
        Some("dark") => "dark".to_string(),
        Some("system") => "system".to_string(),
        _ => {
            log::warn!("ui-prefs invalide ({}), repli sur system", path.display());
            "system".to_string()
        }
    }
}

pub(crate) fn load_lang_pref_from(path: &Path) -> String {
    let Ok(raw) = fs::read_to_string(path) else {
        return "fr".to_string();
    };
    let parsed: Result<Value, _> = serde_json::from_str(&raw);
    match parsed
        .ok()
        .and_then(|v| v.get("lang").and_then(Value::as_str).map(str::to_string))
        .as_deref()
    {
        Some("en") => "en".to_string(),
        _ => "fr".to_string(),
    }
}

pub(crate) fn save_ui_prefs_to(
    path: &Path,
    theme: Option<&str>,
    lang: Option<&str>,
) -> Result<(String, String), String> {
    let effective_theme = match theme {
        Some(t) if matches!(t, "system" | "light" | "dark") => t.to_string(),
        Some(_) => return Err("thème invalide (attendu : system, light ou dark)".to_string()),
        None => load_theme_pref_from(path),
    };
    let effective_lang = match lang {
        Some(l) if matches!(l, "fr" | "en") => l.to_string(),
        Some(_) => return Err("langue invalide (attendue : fr ou en)".to_string()),
        None => load_lang_pref_from(path),
    };
    let parent = path
        .parent()
        .ok_or_else(|| "dossier parent ui-prefs manquant".to_string())?;
    crate::environment::ensure_private_directory(parent)?;
    let tmp = parent.join(format!(".ui-prefs-{}.tmp", uuid::Uuid::new_v4().simple()));
    let body = serde_json::to_vec_pretty(&json!({
        "theme": effective_theme,
        "lang": effective_lang,
    }))
    .map_err(|e| format!("sérialisation ui-prefs impossible : {e}"))?;
    let mut payload = body;
    payload.push(b'\n');
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(&tmp)
        .map_err(|e| format!("écriture temporaire ui-prefs impossible : {e}"))?;
    file.write_all(&payload)
        .and_then(|_| file.sync_all())
        .map_err(|e| format!("synchronisation ui-prefs impossible : {e}"))?;
    drop(file);
    fs::rename(&tmp, path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("remplacement atomique ui-prefs impossible : {e}")
    })?;
    if let Ok(dir) = File::open(parent) {
        let _ = dir.sync_all();
    }
    Ok((effective_theme, effective_lang))
}

fn is_worker_registry_path(path: &Path) -> bool {
    let fname = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or_default();
    if fname.starts_with("worker-") {
        return true;
    }
    let text = path.to_string_lossy();
    text.ends_with("/.config/bridget/agents.json")
}

fn same_path(a: &Path, b: &Path) -> bool {
    match (fs::canonicalize(a), fs::canonicalize(b)) {
        (Ok(ca), Ok(cb)) => ca == cb,
        _ => a == b,
    }
}

/// Résolution serveur native de l'autorité d'un registre.
///
/// En Lot 1a-0, seul le registre local non-worker correspondant au chemin attesté
/// `attested_default_registry` et dont `machine_scope` correspond à `local_machine`
/// est autorisé en écriture. Tout registre worker (y compris local Mac), maître distant
/// ou chemin `--registry` non attesté demeure strictement en lecture seule.
pub(crate) fn resolve_registry_authority(
    registry_path: &Path,
    machine_id: &str,
    is_local: bool,
    local_machine: &str,
    attested_default_registry: Option<&Path>,
) -> RegistryAuthority {
    if registry_path.as_os_str().is_empty() {
        return RegistryAuthority {
            owner_kind: "indeterminate".to_string(),
            owner_badge: "Propriétaire indéterminé · Lecture seule".to_string(),
            writable: false,
        };
    }
    if !is_local {
        let is_remote_master_registry = registry_path
            .to_string_lossy()
            .ends_with("/.cache/bridget-core/agents.json")
            || crate::accounts_connect::resolve_federation_master().is_some_and(|m| {
                m.is_master_host(machine_id) && m.registry_path() == registry_path
            });
        if is_remote_master_registry {
            return RegistryAuthority {
                owner_kind: "master_remote".to_string(),
                owner_badge: "Maître distant · Lecture seule".to_string(),
                writable: false,
            };
        }
        return RegistryAuthority {
            owner_kind: "worker_remote".to_string(),
            owner_badge: format!("Worker {machine_id} · Lecture seule"),
            writable: false,
        };
    }
    if is_worker_registry_path(registry_path) {
        return RegistryAuthority {
            owner_kind: "worker_local".to_string(),
            owner_badge: format!("Worker {machine_id} · Lecture seule"),
            writable: false,
        };
    }
    let Some(default_path) = attested_default_registry else {
        return RegistryAuthority {
            owner_kind: "indeterminate".to_string(),
            owner_badge: "Propriétaire indéterminé · Lecture seule".to_string(),
            writable: false,
        };
    };
    if !same_path(registry_path, default_path) {
        return RegistryAuthority {
            owner_kind: "indeterminate".to_string(),
            owner_badge: "Propriétaire indéterminé · Lecture seule".to_string(),
            writable: false,
        };
    }
    let Ok(raw) = crate::registry::read_private_registry(registry_path) else {
        return RegistryAuthority {
            owner_kind: "indeterminate".to_string(),
            owner_badge: "Propriétaire indéterminé · Lecture seule".to_string(),
            writable: false,
        };
    };
    let Ok(reg) = AgentRegistry::from_json(&raw, registry_path) else {
        return RegistryAuthority {
            owner_kind: "indeterminate".to_string(),
            owner_badge: "Propriétaire indéterminé · Lecture seule".to_string(),
            writable: false,
        };
    };
    let scope_ok = crate::client_compatibility::machine_scope(&reg, registry_path, local_machine)
        .is_ok_and(|scope| scope == local_machine);
    if !scope_ok {
        return RegistryAuthority {
            owner_kind: "indeterminate".to_string(),
            owner_badge: "Propriétaire indéterminé · Lecture seule".to_string(),
            writable: false,
        };
    }
    RegistryAuthority {
        owner_kind: "master_local".to_string(),
        owner_badge: "Maître (registre)".to_string(),
        writable: true,
    }
}

fn build_cli_hint(conn: &ConnectionStatus, authority: &RegistryAuthority) -> Option<String> {
    if conn.registry_path.is_empty() || !valid_machine_id(&conn.machine_id) {
        return None;
    }
    if authority.owner_kind == "indeterminate" {
        return None;
    }
    let reg = crate::accounts_connect::sh_quote(&conn.registry_path);
    if conn.auth_state == "unauthenticated" {
        return Some(format!(
            "bridget accounts login --connection {} --machine {} --registry {}",
            conn.connection_id, conn.machine_id, reg
        ));
    }
    if conn.managed
        && !authority.writable
        && let Some(raw_id) = conn.connection_id.strip_prefix("account-")
    {
        let verb = if conn.enabled { "disable" } else { "enable" };
        return Some(format!(
            "bridget accounts {verb} --id {raw_id} --registry {reg}"
        ));
    }
    Some(format!("bridget accounts list --registry {reg}"))
}

fn security_headers() -> HeaderMap {
    let mut headers = HeaderMap::new();
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static(
            "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'",
        ),
    );
    headers
}

fn check_host(headers: &HeaderMap, expected_host: &str) -> bool {
    headers
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|h| h == expected_host)
}

fn extract_cookie<'a>(headers: &'a HeaderMap, cookie_name: &str) -> Option<&'a str> {
    let prefix = format!("{cookie_name}=");
    headers
        .get(header::COOKIE)
        .and_then(|v| v.to_str().ok())
        .and_then(|raw| {
            raw.split(';')
                .find_map(|part| part.trim().strip_prefix(&prefix))
        })
}

pub(crate) fn check_private_auth(
    state: &ConsoleState,
    headers: &HeaderMap,
    is_mutation: bool,
) -> Result<(), (StatusCode, &'static str, &'static str)> {
    if !check_host(headers, &state.expected_host) {
        return Err((
            StatusCode::FORBIDDEN,
            "invalid_host",
            "En-tête Host non autorisé pour cette console locale.",
        ));
    }
    if is_mutation {
        let origin_ok = headers
            .get(header::ORIGIN)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|o| {
                o == state.expected_origin || state.trusted_sso_origin.as_deref() == Some(o)
            });
        if !origin_ok {
            return Err((
                StatusCode::FORBIDDEN,
                "invalid_origin",
                "En-tête Origin absent ou étranger pour cette mutation locale.",
            ));
        }
    }
    if !state.persistent && Instant::now() >= state.expires_at {
        return Err((
            StatusCode::UNAUTHORIZED,
            "session_expired",
            "Session locale expirée : relancez bridget ui.",
        ));
    }
    let cookie_ok =
        extract_cookie(headers, &state.cookie_name).is_some_and(|val| val == state.session_id);
    let sso_ok = is_sso_authenticated(headers, state);
    if !cookie_ok && !sso_ok {
        return Err((
            StatusCode::UNAUTHORIZED,
            "session_required",
            "Session locale absente ou invalide.",
        ));
    }
    let token_ok = headers
        .get("x-bridget-token")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|t| t == state.client_token);
    if !token_ok {
        return Err((
            StatusCode::UNAUTHORIZED,
            "token_required",
            "Jeton d'instance x-bridget-token requis.",
        ));
    }
    Ok(())
}

pub(crate) fn json_with_headers(status: StatusCode, body: Value) -> Response {
    (status, security_headers(), Json(body)).into_response()
}

pub(crate) fn error_response(
    status: StatusCode,
    code: &str,
    message: &str,
    ui_state: &str,
) -> Response {
    json_with_headers(
        status,
        json!({
            "error": code,
            "message": message,
            "ui_state": ui_state,
        }),
    )
}

async fn route_index(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
    Query(query): Query<BootstrapQuery>,
) -> Response {
    if !check_host(&headers, &state.expected_host) {
        return (
            StatusCode::FORBIDDEN,
            security_headers(),
            Html("Accès refusé : hôte non autorisé.".to_string()),
        )
            .into_response();
    }
    if let Some(provided) = query.token.as_deref() {
        let matched = {
            let mut guard = state.launch_token.lock().unwrap_or_else(|e| e.into_inner());
            if guard.as_deref() == Some(provided) {
                *guard = None;
                true
            } else if let Some(pairing_path) = state.pairing_token_path.as_deref() {
                let expected_port = state
                    .expected_host
                    .rsplit(':')
                    .next()
                    .and_then(|p| p.parse::<u16>().ok())
                    .unwrap_or(0);
                consume_pairing_token_file(pairing_path, expected_port, provided)
            } else {
                false
            }
        };
        if !matched || (!state.persistent && Instant::now() >= state.expires_at) {
            return (
                StatusCode::UNAUTHORIZED,
                security_headers(),
                Html("Jeton de lancement invalide, expiré ou déjà consommé.".to_string()),
            )
                .into_response();
        }
        let mut resp_headers = security_headers();
        if let Some(cookie) = session_cookie_header(&state) {
            resp_headers.insert(header::SET_COOKIE, cookie);
        }
        let redirect_q = build_bootstrap_query_string(&query);
        if let Ok(loc) = HeaderValue::from_str(&format!("/{redirect_q}#bt={}", state.client_token))
        {
            resp_headers.insert(header::LOCATION, loc);
        }
        return (StatusCode::SEE_OTHER, resp_headers, "").into_response();
    }
    let theme = match query.theme.as_deref() {
        Some("light") => "light".to_string(),
        Some("dark") => "dark".to_string(),
        _ => load_theme_pref_from(&state.prefs_path),
    };
    let lang = match query.lang.as_deref() {
        Some("en") => "en".to_string(),
        Some("fr") => "fr".to_string(),
        _ => load_lang_pref_from(&state.prefs_path),
    };
    let embed = if query.embed.as_deref() == Some("drawer") {
        "drawer"
    } else {
        "full"
    };
    let page = INDEX_HTML
        .replace("__BRIDGET_THEME__", &theme)
        .replace("__BRIDGET_LANG__", &lang)
        .replace("__BRIDGET_EMBED__", embed);
    (StatusCode::OK, security_headers(), Html(page)).into_response()
}

/// Réhydrate silencieusement le jeton `x-bridget-token` pour un nouvel onglet ouvert
/// depuis un favori sur un navigateur déjà appairé par cookie `HttpOnly; SameSite=Strict`.
/// Refuse strictement tout hôte ou site étranger (`Host`, `Sec-Fetch-Site`, absence de CORS).
async fn route_api_session(State(state): State<ConsoleState>, headers: HeaderMap) -> Response {
    if !check_host(&headers, &state.expected_host) {
        return error_response(
            StatusCode::FORBIDDEN,
            "invalid_host",
            "En-tête Host non autorisé pour cette console locale.",
            "error",
        );
    }
    if let Some(site) = headers.get("sec-fetch-site").and_then(|v| v.to_str().ok())
        && site != "same-origin"
    {
        return error_response(
            StatusCode::FORBIDDEN,
            "invalid_origin",
            "Requête cross-site refusée pour la session locale.",
            "error",
        );
    }
    if !state.persistent && Instant::now() >= state.expires_at {
        return error_response(
            StatusCode::UNAUTHORIZED,
            "session_expired",
            "Session locale expirée : relancez bridget ui.",
            "error",
        );
    }
    let cookie_ok =
        extract_cookie(&headers, &state.cookie_name).is_some_and(|val| val == state.session_id);
    let sso_ok = is_sso_authenticated(&headers, &state);
    if !cookie_ok && !sso_ok {
        return error_response(
            StatusCode::UNAUTHORIZED,
            "session_required",
            "Navigateur non appairé : exécutez `bridget ui` une fois dans un terminal pour autoriser ce navigateur.",
            "error",
        );
    }
    let mut resp_headers = security_headers();
    if (state.persistent || sso_ok)
        && let Some(cookie) = session_cookie_header(&state)
    {
        resp_headers.insert(header::SET_COOKIE, cookie);
    }
    (
        StatusCode::OK,
        resp_headers,
        Json(json!({
            "client_token": state.client_token,
            "persistent": state.persistent,
        })),
    )
        .into_response()
}

async fn serve_asset(
    state: ConsoleState,
    headers: HeaderMap,
    content_type: &'static str,
    body: &'static str,
) -> Response {
    if !check_host(&headers, &state.expected_host) {
        return (StatusCode::FORBIDDEN, security_headers(), "forbidden").into_response();
    }
    let mut h = security_headers();
    h.insert(header::CONTENT_TYPE, HeaderValue::from_static(content_type));
    (StatusCode::OK, h, body).into_response()
}

async fn route_styles(State(state): State<ConsoleState>, headers: HeaderMap) -> Response {
    serve_asset(state, headers, "text/css; charset=utf-8", STYLES_CSS).await
}

async fn route_bootstrap_js(State(state): State<ConsoleState>, headers: HeaderMap) -> Response {
    serve_asset(
        state,
        headers,
        "application/javascript; charset=utf-8",
        BOOTSTRAP_JS,
    )
    .await
}

async fn route_grammaire_js(State(state): State<ConsoleState>, headers: HeaderMap) -> Response {
    serve_asset(
        state,
        headers,
        "application/javascript; charset=utf-8",
        GRAMMAIRE_JS,
    )
    .await
}

async fn route_theme_kit_css(State(state): State<ConsoleState>, headers: HeaderMap) -> Response {
    serve_asset(state, headers, "text/css; charset=utf-8", THEME_KIT_CSS).await
}

async fn route_theme_kit_js(State(state): State<ConsoleState>, headers: HeaderMap) -> Response {
    serve_asset(
        state,
        headers,
        "application/javascript; charset=utf-8",
        THEME_KIT_JS,
    )
    .await
}

async fn route_settings_kit_css(State(state): State<ConsoleState>, headers: HeaderMap) -> Response {
    serve_asset(state, headers, "text/css; charset=utf-8", SETTINGS_KIT_CSS).await
}

async fn route_settings_kit_js(State(state): State<ConsoleState>, headers: HeaderMap) -> Response {
    serve_asset(
        state,
        headers,
        "application/javascript; charset=utf-8",
        SETTINGS_KIT_JS,
    )
    .await
}

async fn route_app_shell_kit_css(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
) -> Response {
    serve_asset(state, headers, "text/css; charset=utf-8", APP_SHELL_KIT_CSS).await
}

async fn route_app_shell_kit_js(State(state): State<ConsoleState>, headers: HeaderMap) -> Response {
    serve_asset(
        state,
        headers,
        "application/javascript; charset=utf-8",
        APP_SHELL_KIT_JS,
    )
    .await
}

async fn route_grammaire_kit_css(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
) -> Response {
    serve_asset(state, headers, "text/css; charset=utf-8", GRAMMAIRE_KIT_CSS).await
}

async fn route_grammaire_kit_js(State(state): State<ConsoleState>, headers: HeaderMap) -> Response {
    serve_asset(
        state,
        headers,
        "application/javascript; charset=utf-8",
        GRAMMAIRE_KIT_JS,
    )
    .await
}

async fn route_incident_kit_css(State(state): State<ConsoleState>, headers: HeaderMap) -> Response {
    serve_asset(state, headers, "text/css; charset=utf-8", INCIDENT_KIT_CSS).await
}

async fn route_incident_kit_js(State(state): State<ConsoleState>, headers: HeaderMap) -> Response {
    serve_asset(
        state,
        headers,
        "application/javascript; charset=utf-8",
        INCIDENT_KIT_JS,
    )
    .await
}

async fn route_app_js(State(state): State<ConsoleState>, headers: HeaderMap) -> Response {
    serve_asset(
        state,
        headers,
        "application/javascript; charset=utf-8",
        APP_JS,
    )
    .await
}

async fn route_api_js(State(state): State<ConsoleState>, headers: HeaderMap) -> Response {
    serve_asset(
        state,
        headers,
        "application/javascript; charset=utf-8",
        API_JS,
    )
    .await
}

async fn route_logos_js(State(state): State<ConsoleState>, headers: HeaderMap) -> Response {
    serve_asset(
        state,
        headers,
        "application/javascript; charset=utf-8",
        LOGOS_JS,
    )
    .await
}

async fn route_accounts_js(State(state): State<ConsoleState>, headers: HeaderMap) -> Response {
    serve_asset(
        state,
        headers,
        "application/javascript; charset=utf-8",
        VIEW_ACCOUNTS_JS,
    )
    .await
}

async fn route_machines_js(State(state): State<ConsoleState>, headers: HeaderMap) -> Response {
    serve_asset(
        state,
        headers,
        "application/javascript; charset=utf-8",
        VIEW_MACHINES_JS,
    )
    .await
}

async fn route_project_identity_js(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
) -> Response {
    serve_asset(
        state,
        headers,
        "application/javascript; charset=utf-8",
        VIEW_PROJECT_IDENTITY_JS,
    )
    .await
}

async fn route_settings_js(State(state): State<ConsoleState>, headers: HeaderMap) -> Response {
    serve_asset(
        state,
        headers,
        "application/javascript; charset=utf-8",
        VIEW_SETTINGS_JS,
    )
    .await
}

async fn route_usage_js(State(state): State<ConsoleState>, headers: HeaderMap) -> Response {
    serve_asset(
        state,
        headers,
        "application/javascript; charset=utf-8",
        VIEW_USAGE_JS,
    )
    .await
}

async fn route_usage_analytics_js(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
) -> Response {
    serve_asset(
        state,
        headers,
        "application/javascript; charset=utf-8",
        VIEW_USAGE_ANALYTICS_JS,
    )
    .await
}

async fn route_efficiency_cockpit_js(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
) -> Response {
    serve_asset(
        state,
        headers,
        "application/javascript; charset=utf-8",
        VIEW_EFFICIENCY_COCKPIT_JS,
    )
    .await
}

async fn route_activity_js(State(state): State<ConsoleState>, headers: HeaderMap) -> Response {
    serve_asset(
        state,
        headers,
        "application/javascript; charset=utf-8",
        VIEW_ACTIVITY_JS,
    )
    .await
}

async fn route_bridget_logo_svg(State(state): State<ConsoleState>, headers: HeaderMap) -> Response {
    if !check_host(&headers, &state.expected_host) {
        return (StatusCode::FORBIDDEN, security_headers(), "forbidden").into_response();
    }
    let tight =
        BRIDGET_LOGO_SVG.replace("viewBox=\"0 0 1254 1254\"", "viewBox=\"240 140 780 880\"");
    let mut h = security_headers();
    h.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("image/svg+xml; charset=utf-8"),
    );
    (StatusCode::OK, h, tight).into_response()
}

async fn route_api_status(State(state): State<ConsoleState>, headers: HeaderMap) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, false) {
        return error_response(status, code, msg, &format!("Refusé : {msg}"));
    }
    let registry = state.registry_override.clone();
    let attested = state.attested_default_registry.clone();
    let state_for_bridge = state.clone();
    let res = tokio::task::spawn_blocking(move || -> Result<ConsoleStatusResponse, String> {
        let fleet: FleetAuthStatus = collect_fleet_status(registry.as_deref())?;
        let known_machines = if fleet.known_machines.is_empty() {
            fleet.machines.clone()
        } else {
            fleet.known_machines.clone()
        };
        let connections = fleet
            .connections
            .into_iter()
            .map(|c| {
                let auth = resolve_registry_authority(
                    Path::new(&c.registry_path),
                    &c.machine_id,
                    c.is_local,
                    &fleet.local_machine,
                    attested.as_deref(),
                );
                let cli_hint = build_cli_hint(&c, &auth);
                EnrichedConnection {
                    base: c,
                    owner_kind: auth.owner_kind,
                    owner_badge: auth.owner_badge,
                    writable: auth.writable,
                    cli_hint,
                }
            })
            .collect();
        let kairn_bridge =
            crate::console_activity::fetch_daemon_kairn_bridge_status(&state_for_bridge);
        Ok(ConsoleStatusResponse {
            local_machine: fleet.local_machine,
            checked_at: fleet.checked_at,
            machines: fleet.machines,
            known_machines,
            connections,
            kairn_configured: kairn_bridge.configured,
            kairn_taxonomy: crate::kairn_bridge::taxonomy_snapshot_nonblocking(),
            kairn_bridge,
        })
    })
    .await;
    match res {
        Ok(Ok(payload)) => json_with_headers(
            StatusCode::OK,
            serde_json::to_value(payload).unwrap_or_default(),
        ),
        Ok(Err(e)) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "status_unavailable",
            &e,
            &format!("Refusé : {e}"),
        ),
        Err(e) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "status_join_error",
            &e.to_string(),
            "Refusé : lecture d'état interrompue",
        ),
    }
}

async fn route_api_ui_prefs(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
    Json(req): Json<ThemePrefsPayload>,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, true) {
        return error_response(status, code, msg, &format!("Refusé : {msg}"));
    }
    if req.theme.is_none() && req.lang.is_none() {
        return error_response(
            StatusCode::BAD_REQUEST,
            "invalid_prefs",
            "Précisez au moins theme ou lang.",
            "Refusé : préférence vide",
        );
    }
    let path = state.prefs_path.clone();
    let theme = req.theme.clone();
    let lang = req.lang.clone();
    let res = tokio::task::spawn_blocking(move || {
        save_ui_prefs_to(&path, theme.as_deref(), lang.as_deref())
    })
    .await;
    match res {
        Ok(Ok((saved_theme, saved_lang))) => json_with_headers(
            StatusCode::OK,
            json!({
                "theme": saved_theme,
                "lang": saved_lang,
                "ui_state": "Enregistré et relu"
            }),
        ),
        Ok(Err(e)) => error_response(
            StatusCode::BAD_REQUEST,
            "invalid_theme",
            &e,
            &format!("Refusé : {e}"),
        ),
        Err(e) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "prefs_write_error",
            &e.to_string(),
            "Refusé : écriture des préférences interrompue",
        ),
    }
}

async fn route_api_accounts_preview(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
    Json(req): Json<AccountPreviewRequest>,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, true) {
        return error_response(status, code, msg, &format!("Refusé : {msg}"));
    }
    if !matches!(req.action.as_str(), "enable" | "disable") {
        return error_response(
            StatusCode::BAD_REQUEST,
            "action_not_allowed",
            "Seules les actions enable et disable sont ouvertes en Lot 1a-0.",
            "Refusé : action non ouverte dans ce lot",
        );
    }
    let Some(raw_id) = req
        .connection_id
        .strip_prefix("account-")
        .map(str::to_string)
    else {
        return error_response(
            StatusCode::BAD_REQUEST,
            "account_not_managed",
            "Seuls les comptes dédiés (account-*) peuvent être activés ou désactivés.",
            "Refusé : compte principal non géré par cette action",
        );
    };
    let registry_override = state.registry_override.clone();
    let attested = state.attested_default_registry.clone();
    let machine_req = req.machine_id.clone();
    let conn_req = req.connection_id.clone();
    let action = req.action.clone();
    let raw_id_for_worker = raw_id.clone();
    let res = tokio::task::spawn_blocking(
        move || -> Result<(PathBuf, RegistryAuthority, Value), (StatusCode, String, String)> {
            let (local_machine, targets) =
                crate::accounts_connect::load_fleet_connections(registry_override.as_deref())
                    .map_err(|e| {
                        (
                            StatusCode::INTERNAL_SERVER_ERROR,
                            "registry_read_failed".into(),
                            e,
                        )
                    })?;
            let target = targets
                .into_iter()
                .find(|t| t.connection_id == conn_req && t.machine_id == machine_req)
                .ok_or_else(|| {
                    (
                        StatusCode::NOT_FOUND,
                        "account_unknown".into(),
                        "Compte introuvable dans le registre courant.".into(),
                    )
                })?;
            let reg_path = PathBuf::from(&target.registry_path);
            let auth = resolve_registry_authority(
                &reg_path,
                &target.machine_id,
                target.is_local,
                &local_machine,
                attested.as_deref(),
            );
            if !auth.writable {
                return Err((
                    StatusCode::FORBIDDEN,
                    "registry_read_only".into(),
                    format!(
                        "Registre en lecture seule ({}) : utiliser la CLI sur l'hôte propriétaire.",
                        auth.owner_badge
                    ),
                ));
            }
            let preview =
                provider_accounts::preview_toggle_from_ui(&reg_path, &action, &raw_id_for_worker)
                    .map_err(|code| {
                    (
                        StatusCode::BAD_REQUEST,
                        code.to_string(),
                        provider_accounts::guidance_message(code).to_string(),
                    )
                })?;
            Ok((reg_path, auth, preview))
        },
    )
    .await;

    match res {
        Ok(Ok((reg_path, auth, preview))) => {
            let expected = preview
                .get("expected")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            let preview_id = uuid::Uuid::new_v4().simple().to_string();
            let bound = BoundPreview {
                session_id: state.session_id.clone(),
                registry_path: reg_path.clone(),
                action: req.action.clone(),
                account_id: raw_id,
                expected_sha256: expected.clone(),
                expires_at: Instant::now() + PREVIEW_TTL,
            };
            {
                let mut map = state.previews.lock().unwrap_or_else(|e| e.into_inner());
                let now = Instant::now();
                map.retain(|_, p| p.expires_at > now);
                map.insert(preview_id.clone(), bound);
            }
            json_with_headers(
                StatusCode::OK,
                json!({
                    "preview_id": preview_id,
                    "action": req.action,
                    "connection_id": req.connection_id,
                    "machine_id": req.machine_id,
                    "registry_path": reg_path.to_string_lossy(),
                    "owner_kind": auth.owner_kind,
                    "owner_badge": auth.owner_badge,
                    "expected_sha256": expected,
                    "fields_touched": ["routing_policy.connections[].enabled", "routing_policy.revision"],
                }),
            )
        }
        Ok(Err((status, code, msg))) => {
            error_response(status, &code, &msg, &format!("Refusé : {msg}"))
        }
        Err(e) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "preview_join_error",
            &e.to_string(),
            "Refusé : calcul d'aperçu interrompu",
        ),
    }
}

async fn route_api_accounts_apply(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
    Json(req): Json<AccountApplyRequest>,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, true) {
        return error_response(status, code, msg, &format!("Refusé : {msg}"));
    }
    let bound = {
        let mut map = state.previews.lock().unwrap_or_else(|e| e.into_inner());
        map.remove(&req.preview_id)
    };
    let Some(bound) = bound else {
        return error_response(
            StatusCode::CONFLICT,
            "preview_missing_or_consumed",
            "Aperçu absent ou déjà utilisé : rechargez l'aperçu avant de confirmer.",
            "Conflit : rechargez l'aperçu",
        );
    };
    if bound.session_id != state.session_id || Instant::now() >= bound.expires_at {
        return error_response(
            StatusCode::CONFLICT,
            "preview_expired",
            "Aperçu expiré : rechargez l'aperçu avant de confirmer.",
            "Conflit : rechargez l'aperçu",
        );
    }
    let attested = state.attested_default_registry.clone();
    let res = tokio::task::spawn_blocking(
        move || -> Result<Value, (StatusCode, String, String, String)> {
            let local_machine = crate::build_info::local_host();
            let local_name = if local_machine.is_empty() {
                "local".to_string()
            } else {
                local_machine
            };
            let auth = resolve_registry_authority(
                &bound.registry_path,
                &local_name,
                true,
                &local_name,
                attested.as_deref(),
            );
            if !auth.writable {
                let msg = format!(
                    "Autorité registre perdue ({}) : écriture refusée.",
                    auth.owner_badge
                );
                return Err((
                    StatusCode::FORBIDDEN,
                    "registry_read_only".into(),
                    msg.clone(),
                    format!("Refusé : {msg}"),
                ));
            }
            provider_accounts::apply_toggle_from_ui(
                &bound.registry_path,
                &bound.expected_sha256,
                &bound.action,
                &bound.account_id,
            )
            .map_err(|code| {
                let msg = provider_accounts::guidance_message(code).to_string();
                match code {
                    "account_registry_changed" => (
                        StatusCode::CONFLICT,
                        code.to_string(),
                        msg,
                        "Conflit : rechargez l'aperçu".to_string(),
                    ),
                    "account_registry_publish_unconfirmed" => (
                        StatusCode::INTERNAL_SERVER_ERROR,
                        code.to_string(),
                        msg,
                        "Résultat incertain : relisez avant de réessayer".to_string(),
                    ),
                    _ => (
                        StatusCode::BAD_REQUEST,
                        code.to_string(),
                        msg.clone(),
                        format!("Refusé : {msg}"),
                    ),
                }
            })
        },
    )
    .await;

    match res {
        Ok(Ok(mut view)) => {
            view["ui_state"] = json!("Enregistré et relu - prise en compte à confirmer");
            json_with_headers(StatusCode::OK, view)
        }
        Ok(Err((status, code, msg, ui_state))) => error_response(status, &code, &msg, &ui_state),
        Err(e) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "apply_join_error",
            &e.to_string(),
            "Résultat incertain : relisez avant de réessayer",
        ),
    }
}

pub(crate) fn build_console_router(state: ConsoleState) -> Router {
    Router::new()
        .route("/", get(route_index))
        .route("/favicon.svg", get(route_bridget_logo_svg))
        .route("/favicon.ico", get(route_bridget_logo_svg))
        .route("/assets/bridget-logo.svg", get(route_bridget_logo_svg))
        .route("/vendor/theme-kit.css", get(route_theme_kit_css))
        .route("/vendor/theme-kit.iife.js", get(route_theme_kit_js))
        .route("/assets/vendor/theme-kit.css", get(route_theme_kit_css))
        .route("/assets/vendor/theme-kit.iife.js", get(route_theme_kit_js))
        .route("/vendor/settings-kit.css", get(route_settings_kit_css))
        .route("/vendor/settings-kit.iife.js", get(route_settings_kit_js))
        .route(
            "/assets/vendor/settings-kit.css",
            get(route_settings_kit_css),
        )
        .route(
            "/assets/vendor/settings-kit.iife.js",
            get(route_settings_kit_js),
        )
        .route("/vendor/app-shell-kit.css", get(route_app_shell_kit_css))
        .route("/vendor/app-shell-kit.iife.js", get(route_app_shell_kit_js))
        .route(
            "/assets/vendor/app-shell-kit.css",
            get(route_app_shell_kit_css),
        )
        .route(
            "/assets/vendor/app-shell-kit.iife.js",
            get(route_app_shell_kit_js),
        )
        .route("/vendor/grammaire-kit.css", get(route_grammaire_kit_css))
        .route("/vendor/grammaire-kit.iife.js", get(route_grammaire_kit_js))
        .route(
            "/assets/vendor/grammaire-kit.css",
            get(route_grammaire_kit_css),
        )
        .route(
            "/assets/vendor/grammaire-kit.iife.js",
            get(route_grammaire_kit_js),
        )
        .route("/vendor/incident-kit.css", get(route_incident_kit_css))
        .route("/vendor/incident-kit.iife.js", get(route_incident_kit_js))
        .route(
            "/assets/vendor/incident-kit.css",
            get(route_incident_kit_css),
        )
        .route(
            "/assets/vendor/incident-kit.iife.js",
            get(route_incident_kit_js),
        )
        .route("/assets/bootstrap.js", get(route_bootstrap_js))
        .route("/assets/grammaire.js", get(route_grammaire_js))
        .route("/assets/styles.css", get(route_styles))
        .route("/assets/app.js", get(route_app_js))
        .route("/assets/api.js", get(route_api_js))
        .route("/assets/logos.js", get(route_logos_js))
        .route("/assets/views/accounts.js", get(route_accounts_js))
        .route("/assets/views/activity.js", get(route_activity_js))
        .route("/assets/views/machines.js", get(route_machines_js))
        .route(
            "/assets/views/project_identity.js",
            get(route_project_identity_js),
        )
        .route("/assets/views/settings.js", get(route_settings_js))
        .route("/assets/views/usage.js", get(route_usage_js))
        .route(
            "/assets/views/usage_analytics.js",
            get(route_usage_analytics_js),
        )
        .route(
            "/assets/views/efficiency_cockpit.js",
            get(route_efficiency_cockpit_js),
        )
        .route("/api/status", get(route_api_status))
        .route(
            "/api/activity",
            get(crate::console_activity::route_api_activity_list),
        )
        .route(
            "/api/activity/watermark",
            get(crate::console_activity::route_api_activity_watermark),
        )
        .route(
            "/api/activity/detail",
            get(crate::console_activity::route_api_activity_detail),
        )
        .route(
            "/api/activity/card",
            get(crate::console_activity::route_api_activity_card),
        )
        .route(
            "/api/activity/cancel",
            post(crate::console_activity::route_api_activity_cancel),
        )
        .route(
            "/api/kairn/costs",
            get(crate::console_activity::route_api_kairn_costs),
        )
        .route(
            "/api/usage/analytics",
            get(crate::console_activity::route_api_usage_analytics),
        )
        .route(
            "/api/usage/efficiency",
            get(crate::console_admin::route_api_usage_efficiency),
        )
        .route(
            "/api/usage/efficiency/simulate",
            post(crate::console_admin::route_api_usage_efficiency_simulate),
        )
        .route("/api/usage", get(crate::console_admin::route_api_usage_get))
        .route(
            "/api/usage/refresh",
            post(crate::console_admin::route_api_usage_refresh),
        )
        .route(
            "/api/updates/status",
            get(crate::console_admin::route_api_updates_status),
        )
        .route(
            "/api/updates/policy",
            post(crate::console_admin::route_api_updates_policy),
        )
        .route(
            "/api/updates/check",
            post(crate::console_admin::route_api_updates_check),
        )
        .route(
            "/api/updates/install",
            post(crate::console_admin::route_api_updates_install),
        )
        .route("/api/ui-prefs", post(route_api_ui_prefs))
        .route("/api/accounts/preview", post(route_api_accounts_preview))
        .route("/api/accounts/apply", post(route_api_accounts_apply))
        .route(
            "/api/accounts/arbitrage",
            get(crate::console_admin::route_api_accounts_arbitrage_get),
        )
        .route(
            "/api/accounts/switch",
            post(crate::console_admin::route_api_accounts_switch),
        )
        .route(
            "/api/accounts/prepare-fleet",
            post(crate::console_admin::route_api_accounts_prepare_fleet),
        )
        .route(
            "/api/accounts/remove-fleet",
            post(crate::console_admin::route_api_accounts_remove_fleet),
        )
        .route(
            "/api/accounts/tier",
            post(crate::console_admin::route_api_accounts_tier_set),
        )
        .route(
            "/api/accounts/profile",
            post(crate::console_admin::route_api_accounts_profile_set),
        )
        .route(
            "/api/accounts/macos-vault",
            get(crate::console_admin::route_api_accounts_macos_vault_get),
        )
        .route(
            "/api/accounts/macos-vault/switch",
            post(crate::console_admin::route_api_accounts_macos_vault_switch),
        )
        .route(
            "/api/accounts/macos-vault/save",
            post(crate::console_admin::route_api_accounts_macos_vault_save),
        )
        .route(
            "/api/prepare",
            post(crate::console_login::route_api_prepare),
        )
        .route(
            "/api/login/start",
            post(crate::console_login::route_api_login_start),
        )
        .route(
            "/api/login/poll",
            get(crate::console_login::route_api_login_poll),
        )
        .route(
            "/api/login/input",
            post(crate::console_login::route_api_login_input),
        )
        .route(
            "/api/login/cancel",
            post(crate::console_login::route_api_login_cancel),
        )
        .route(
            "/api/settings",
            get(crate::console_admin::route_api_settings_get),
        )
        .route(
            "/api/settings/wakes",
            get(crate::console_admin::route_api_settings_wakes_get)
                .post(crate::console_admin::route_api_settings_wakes_post),
        )
        .route(
            "/api/settings/instance",
            get(crate::console_admin::route_api_settings_instance_get)
                .post(crate::console_admin::route_api_settings_instance_post),
        )
        .route(
            "/api/introspection/24h",
            get(crate::console_admin::route_api_introspection_get),
        )
        .route(
            "/api/introspection/run",
            post(crate::console_admin::route_api_introspection_run),
        )
        .route(
            "/api/introspection/action",
            post(crate::console_admin::route_api_introspection_action),
        )
        .route(
            "/api/incidents",
            get(crate::console_incidents::route_api_incidents_get_merged)
                .post(crate::console_incidents::route_api_incidents_post)
                .layer(DefaultBodyLimit::max(12 * 1024 * 1024)),
        )
        .route(
            "/api/incidents/reglages",
            get(crate::console_incidents::route_api_incidents_reglages_get)
                .put(crate::console_incidents::route_api_incidents_reglages_put),
        )
        .route(
            "/api/incidents/pont-kairn/appairer",
            post(crate::console_incidents::route_api_incidents_pont_kairn_appairer),
        )
        .route(
            "/api/incidents/pont-kairn/deconnecter",
            post(crate::console_incidents::route_api_incidents_pont_kairn_deconnecter),
        )
        .route(
            "/api/incidents/pont-kairn/ping",
            get(crate::console_incidents::route_api_incidents_pont_kairn_ping),
        )
        .route(
            "/api/incidents/{id}/statut",
            patch(crate::console_incidents::route_api_incidents_statut_patch),
        )
        .route(
            "/api/incidents/{id}/reponses",
            post(crate::console_incidents::route_api_incidents_reponses_post)
                .layer(DefaultBodyLimit::max(12 * 1024 * 1024)),
        )
        .route(
            "/api/incidents/{id}/pieces/{piece_id}/relais",
            get(crate::console_incidents::route_api_incidents_piece_relais),
        )
        .route(
            "/api/incidents/{id}/brouillon",
            post(crate::console_incidents::route_api_incidents_brouillon_post),
        )
        .route(
            "/api/incidents/{id}/brouillon/valider",
            post(crate::console_incidents::route_api_incidents_brouillon_valider),
        )
        .route(
            "/api/incidents/{id}/brouillon/rejeter",
            post(crate::console_incidents::route_api_incidents_brouillon_rejeter),
        )
        .route(
            "/api/incidents/pause",
            post(crate::console_admin::route_api_incidents_pause),
        )
        .route(
            "/api/incidents/action",
            post(crate::console_admin::route_api_incidents_action),
        )
        .route("/api/session", get(route_api_session))
        .route(
            "/api/settings/automanaged",
            post(crate::console_admin::route_api_settings_automanaged),
        )
        .route(
            "/api/settings/sync",
            post(crate::console_admin::route_api_settings_sync),
        )
        .route(
            "/api/settings/routing/preview",
            post(crate::console_admin::route_api_routing_preview),
        )
        .route(
            "/api/settings/routing/apply",
            post(crate::console_admin::route_api_routing_apply),
        )
        .route(
            "/api/settings/kairn",
            post(crate::console_admin::route_api_settings_kairn_save),
        )
        .route(
            "/api/settings/kairn/test",
            post(crate::console_admin::route_api_settings_kairn_test),
        )
        .route(
            "/api/settings/kairn/unlink",
            post(crate::console_admin::route_api_settings_kairn_unlink),
        )
        .route(
            "/api/machines",
            get(crate::console_admin::route_api_machines_get),
        )
        .route(
            "/api/machines/ssh-add",
            post(crate::console_admin::route_api_machines_ssh_add),
        )
        .route(
            "/api/machines/keychain",
            post(crate::console_login::route_api_machines_keychain),
        )
        .route(
            "/api/machines/repair",
            post(crate::console_admin::route_api_machines_repair),
        )
        .route(
            "/api/machines/remove/preview",
            post(crate::console_admin::route_api_machines_remove_preview),
        )
        .route(
            "/api/machines/remove/apply",
            post(crate::console_admin::route_api_machines_remove_apply),
        )
        .route(
            "/api/machines/tailscale-peers",
            get(crate::console_admin::route_api_machines_tailscale_peers),
        )
        .route(
            "/api/machines/preflight",
            post(crate::console_admin::route_api_machines_preflight),
        )
        .route(
            "/api/machines/add/preview",
            post(crate::console_admin::route_api_machines_add_preview),
        )
        .route(
            "/api/machines/add/apply",
            post(crate::console_admin::route_api_machines_add_apply),
        )
        .route(
            "/api/machines/install-worker",
            post(crate::console_admin::route_api_machines_install_worker),
        )
        .route(
            "/api/machines/vault",
            post(crate::console_admin::route_api_machines_vault),
        )
        .route(
            "/api/registry/reload",
            post(crate::console_admin::route_api_registry_reload),
        )
        .route(
            "/api/maintenance/status",
            get(crate::console_admin::route_api_maintenance_status),
        )
        .route(
            "/api/maintenance/config",
            post(crate::console_admin::route_api_maintenance_config),
        )
        .route(
            "/api/maintenance/run",
            post(crate::console_admin::route_api_maintenance_run),
        )
        .route(
            "/api/clients/deploy",
            post(crate::console_admin::route_api_clients_deploy),
        )
        .route(
            "/api/clients/deploy/poll",
            get(crate::console_admin::route_api_clients_deploy_poll),
        )
        .route(
            "/api/clients/deploy/cancel",
            post(crate::console_admin::route_api_clients_deploy_cancel),
        )
        .route(
            "/api/usage/headroom-policy",
            post(crate::console_admin::route_api_usage_headroom_policy),
        )
        .route(
            "/api/usage/steer-notify",
            post(crate::console_admin::route_api_usage_steer_notify),
        )
        .route(
            "/api/actions/snooze",
            get(crate::console_admin::route_api_actions_snooze_get)
                .post(crate::console_admin::route_api_actions_snooze_post),
        )
        .route(
            "/api/machines/layout",
            get(crate::console_admin::route_api_machines_layout_get)
                .post(crate::console_admin::route_api_machines_layout_post),
        )
        .with_state(state)
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn new_console_state(
    port: u16,
    launch_token: String,
    registry_override: Option<PathBuf>,
    attested_default_registry: Option<PathBuf>,
    prefs_path: PathBuf,
    ttl: Duration,
) -> ConsoleState {
    ConsoleState {
        expected_host: format!("127.0.0.1:{port}"),
        expected_origin: format!("http://127.0.0.1:{port}"),
        trusted_sso_origin: None,
        sso_proxy_secret: None,
        sso_allowed_users: Vec::new(),
        cookie_name: format!("bridget_console_sid_{port}"),
        launch_token: Arc::new(Mutex::new(Some(launch_token))),
        session_id: uuid::Uuid::new_v4().simple().to_string(),
        client_token: uuid::Uuid::new_v4().simple().to_string(),
        expires_at: Instant::now() + ttl,
        persistent: false,
        pairing_token_path: None,
        registry_override,
        attested_default_registry,
        prefs_path,
        previews: Arc::new(Mutex::new(HashMap::new())),
        routing_previews: Arc::new(Mutex::new(HashMap::new())),
        deploy_jobs: Arc::new(Mutex::new(HashMap::new())),
        login_sessions: Arc::new(Mutex::new(HashMap::new())),
        activity_override: None,
        settings_path_override: None,
        introspection_state_override: None,
        introspection_db_override: None,
    }
}

pub(crate) fn cmd_ui(args: &[String]) -> Result<(), String> {
    let mut no_open = false;
    let mut port: Option<u16> = None;
    let mut persistent = false;
    let mut rotate_session = false;
    let mut registry: Option<PathBuf> = None;
    let mut trusted_sso_origin: Option<String> =
        std::env::var("BRIDGET_CONSOLE_TRUSTED_SSO_ORIGIN")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
    let mut initial_view: Option<String> = None;
    let mut initial_graph: Option<String> = None;
    let mut initial_task: Option<String> = None;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "-h" | "--help" => {
                println!(
                    "bridget ui [activity|usage|accounts|machines|settings] [--graph ID] [--task ID] [--port N] [--persistent] [--rotate-session] [--no-open] [--registry CHEMIN]\n  Ouvre la console web locale unifiée Bridget (Activité & Graphes, Quotas, Comptes, Machines & CLI, Paramètres et Mises à jour).\n  Avec --persistent : écoute sur un port fixe (défaut {DEFAULT_PERSISTENT_PORT}) avec session persistée (0600) et favori permanent sans ressaisie de jeton.\n  Si un service persistant tourne déjà localement, `bridget ui` émet un jeton d'appairage jetable (5 min) et ouvre directement la console active."
                );
                return Ok(());
            }
            "--no-open" => {
                no_open = true;
                i += 1;
            }
            "--persistent" => {
                persistent = true;
                i += 1;
            }
            "--rotate-session" => {
                rotate_session = true;
                i += 1;
            }
            "--port" => {
                let parsed: u16 = args
                    .get(i + 1)
                    .ok_or("--port exige un numero")?
                    .parse()
                    .map_err(|_| "--port invalide")?;
                port = Some(parsed);
                i += 2;
            }
            "--registry" => {
                registry = Some(PathBuf::from(
                    args.get(i + 1).ok_or("--registry exige un chemin")?,
                ));
                i += 2;
            }
            "--trusted-sso-origin" => {
                let raw = args
                    .get(i + 1)
                    .ok_or("--trusted-sso-origin exige une origine HTTPS")?;
                trusted_sso_origin = Some(validate_trusted_sso_origin(raw)?);
                i += 2;
            }
            "--view" => {
                let raw = args.get(i + 1).ok_or("--view exige une vue")?;
                initial_view = Some(normalize_console_view(raw)?);
                i += 2;
            }
            "--graph" => {
                let raw = args.get(i + 1).ok_or("--graph exige un identifiant")?;
                let clean =
                    sanitize_query_token(Some(raw), 128).ok_or("--graph : identifiant invalide")?;
                initial_graph = Some(clean);
                initial_view = Some("activity".to_string());
                i += 2;
            }
            "--task" => {
                let raw = args.get(i + 1).ok_or("--task exige un identifiant")?;
                let clean =
                    sanitize_query_token(Some(raw), 128).ok_or("--task : identifiant invalide")?;
                initial_task = Some(clean);
                initial_view = Some("activity".to_string());
                i += 2;
            }
            other if !other.starts_with('-') && initial_view.is_none() => {
                initial_view = Some(normalize_console_view(other)?);
                i += 1;
            }
            other => return Err(format!("option inconnue : {other}")),
        }
    }

    let extra_query_suffix = {
        let mut s = String::new();
        if let Some(v) = initial_view.as_deref() {
            s.push_str(&format!("&view={v}"));
        }
        if let Some(g) = initial_graph.as_deref() {
            s.push_str(&format!("&graph={g}"));
        }
        if let Some(t) = initial_task.as_deref() {
            s.push_str(&format!("&task={t}"));
        }
        s
    };

    let session_path = console_session_path()?;
    let pairing_path = console_pairing_token_path()?;

    // Rotation manuelle hors démarrage de service : révoque tous les navigateurs appairés.
    if rotate_session && !persistent {
        let target_port = port
            .or_else(|| {
                fs::read_to_string(&session_path)
                    .ok()
                    .and_then(|raw| serde_json::from_str::<PersistentConsoleSession>(&raw).ok())
                    .map(|s| s.port)
            })
            .unwrap_or(DEFAULT_PERSISTENT_PORT);
        let _ = load_or_create_persistent_session(&session_path, target_port, true)?;
        let _ = fs::remove_file(&pairing_path);
        println!(
            "Session persistante console renouvelée pour 127.0.0.1:{target_port}. Redémarrez le service console (com.bridget.console) puis lancez `bridget ui` pour ré-appairer votre navigateur."
        );
        return Ok(());
    }

    // Si on appelle `bridget ui` simplement et qu'un service persistant local écoute déjà,
    // réutiliser ce service en émettant un jeton d'appairage jetable (5 min, 0600).
    if !persistent
        && port.is_none()
        && registry.is_none()
        && let Ok(raw) = fs::read_to_string(&session_path)
        && let Ok(saved) = serde_json::from_str::<PersistentConsoleSession>(&raw)
        && saved.version == 1
        && saved.port > 0
        && std::net::TcpStream::connect_timeout(
            &std::net::SocketAddr::from(([127, 0, 0, 1], saved.port)),
            Duration::from_millis(250),
        )
        .is_ok()
    {
        let token = mint_pairing_token(&pairing_path, saved.port)?;
        let pair_url = format!(
            "http://127.0.0.1:{}/?token={token}{extra_query_suffix}",
            saved.port
        );
        let bookmark_url = format!("http://127.0.0.1:{}/", saved.port);
        println!("Console Bridget persistante active.");
        println!("Lien d'appairage unique (valable 5 min) : {pair_url}");
        println!("Favori permanent (après premier appairage) : {bookmark_url}");
        if !no_open {
            open_browser(&pair_url);
        }
        return Ok(());
    }

    let bind_port = if persistent {
        port.unwrap_or(DEFAULT_PERSISTENT_PORT)
    } else {
        port.unwrap_or(0)
    };
    let prefs_path = ui_prefs_path()?;
    let attested_default = crate::registry::config_path().ok();
    let launch_token = uuid::Uuid::new_v4().simple().to_string();
    let persistent_session = if persistent {
        Some(load_or_create_persistent_session(
            &session_path,
            bind_port,
            rotate_session,
        )?)
    } else {
        None
    };
    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .map_err(|e| format!("runtime tokio indisponible : {e}"))?;

    rt.block_on(async move {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", bind_port))
            .await
            .map_err(|e| format!("ecoute locale impossible : {e}"))?;
        let addr = listener.local_addr().map_err(|e| e.to_string())?;
        let validated_sso = match trusted_sso_origin {
            Some(raw) => Some(validate_trusted_sso_origin(&raw)?),
            None => None,
        };
        let mut state = new_console_state(
            addr.port(),
            launch_token.clone(),
            registry,
            attested_default,
            prefs_path,
            SESSION_TTL,
        );
        state.trusted_sso_origin = validated_sso;
        state.sso_proxy_secret = std::env::var("BRIDGET_CONSOLE_SSO_SECRET")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        state.sso_allowed_users = std::env::var("BRIDGET_CONSOLE_SSO_ALLOWED_USERS")
            .ok()
            .map(|raw| {
                raw.split(',')
                    .map(|u| u.trim().to_ascii_lowercase())
                    .filter(|u| !u.is_empty())
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        if let Some(saved) = persistent_session {
            state.session_id = saved.session_id;
            state.client_token = saved.client_token;
            state.persistent = true;
            state.pairing_token_path = Some(pairing_path);
        }
        let url = format!(
            "http://127.0.0.1:{}/?token={launch_token}{extra_query_suffix}",
            addr.port()
        );
        if persistent {
            println!(
                "Console Bridget persistante prete sur : http://127.0.0.1:{}/",
                addr.port()
            );
            println!("Appairage initial : {url}");
        } else {
            println!("Console Bridget prete sur : {url}");
            println!("Ctrl+C pour fermer cette console locale.");
        }
        if !no_open {
            let open_url = url.clone();
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(150)).await;
                open_browser(&open_url);
            });
        }
        axum::serve(listener, build_console_router(state))
            .await
            .map_err(|e| e.to_string())
    })
}

fn normalize_console_view(raw: &str) -> Result<String, String> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "activity" | "activite" | "graphs" | "graphes" => Ok("activity".to_string()),
        "usage" | "quotas" | "quota" | "energy" | "energie" | "routage" => Ok("energy".to_string()),
        "accounts" | "comptes" | "all" => Ok("energy".to_string()),
        "actions" | "verify" | "verifier" => Ok("actions".to_string()),
        "machines" | "cli" | "fleet" | "flotte" | "servers" | "serveurs" => Ok("fleet".to_string()),
        "settings" | "parametres" | "updates" => Ok("settings".to_string()),
        other => Err(format!(
            "vue inconnue '{other}' (attendues : fleet, activity, energy, actions, settings)"
        )),
    }
}

#[cfg(test)]
#[path = "console_ui_tests.rs"]
mod tests;
