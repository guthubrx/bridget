//! Flux interactif de connexion OAuth et préparation de comptes dédiés
//! pour la console locale `bridget accounts ui` (sous garde de session durcie).

use crate::accounts_connect::{
    ConnectionTarget, build_login_shell_command_with_browser, build_ssh_login_args,
    enable_isolated_account, extract_auth_url, extract_device_code, extract_logged_in_account,
    find_target, load_fleet_connections, local_host_has_browser, open_browser,
    prepare_isolated_account, strip_ansi, valid_machine_id,
};
use crate::console_ui::{ConsoleState, check_private_auth, error_response, json_with_headers};
use axum::extract::{Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{Json, Response};
use serde::Deserialize;
use serde_json::{Value, json};
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::Duration;

const MAX_SESSION_LOG_BYTES: usize = 256 * 1024;
/// Une connexion abandonnée (fenêtre fermée, service relancé) ne reste pas ouverte sur la cible.
const MAX_LOGIN_SESSION: Duration = Duration::from_secs(20 * 60);

pub(crate) struct LoginSession {
    session_id: String,
    owner_session_id: String,
    engine: String,
    machine_id: String,
    log: String,
    auth_url: Option<String>,
    device_code: Option<String>,
    browser_opened: bool,
    open_in_browser: bool,
    code_sent: bool,
    code_auto_sent: bool,
    keychain_locked: bool,
    /// Mot de passe déjà transmis : une seconde saisie irait à la commande du fournisseur.
    keychain_sent: bool,
    keychain_failed: bool,
    gemini_menu_confirmed: bool,
    auth_confirmed: bool,
    logged_in_as: Option<String>,
    running: bool,
    exit_code: Option<i32>,
    stdin: Option<ChildStdin>,
    child: Arc<Mutex<Option<Child>>>,
    enable_on_success: Option<ConnectionTarget>,
    auto_enabled: bool,
}

#[derive(Debug, PartialEq, Eq)]
enum InputRefusal {
    NotAwaited,
    KeychainFirst,
    Closed,
    Write(String),
}

impl LoginSession {
    fn awaits_keychain(&self) -> bool {
        self.running && self.keychain_locked && !self.keychain_sent
    }

    /// Le mot de passe du trousseau et le code du fournisseur partagent la même entrée.
    /// Chacun n'est écrit que si la session l'attend, contrôle et écriture sous le même verrou.
    fn write_input(&mut self, text: &str, keychain: bool) -> Result<(), InputRefusal> {
        if keychain && !self.awaits_keychain() {
            return Err(InputRefusal::NotAwaited);
        }
        if !keychain && self.keychain_locked {
            return Err(InputRefusal::KeychainFirst);
        }
        let eol = if !keychain && self.engine == "gemini" {
            "\r"
        } else {
            "\n"
        };
        let stdin = self.stdin.as_mut().ok_or(InputRefusal::Closed)?;
        let payload = format!("{}{eol}", text.trim_end_matches(&['\r', '\n'][..]));
        stdin
            .write_all(payload.as_bytes())
            .and_then(|_| stdin.flush())
            .map_err(|e| InputRefusal::Write(e.to_string()))?;
        if keychain {
            self.keychain_sent = true;
        } else {
            self.code_sent = true;
            clear_federated_oauth_clipboard(self.session_id.clone());
        }
        Ok(())
    }
}

fn default_true() -> bool {
    true
}

#[derive(Deserialize)]
pub(crate) struct StartLoginRequest {
    connection_id: String,
    machine_id: String,
    #[serde(default)]
    logout_first: bool,
    #[serde(default)]
    enable_on_success: bool,
    #[serde(default = "default_true")]
    open_in_browser: bool,
}

#[derive(Deserialize)]
pub(crate) struct LoginPollQuery {
    session: Option<String>,
    offset: Option<usize>,
}

#[derive(Deserialize)]
pub(crate) struct InputLoginRequest {
    session_id: String,
    text: String,
    /// La saisie est le mot de passe du trousseau, jamais un code du fournisseur.
    #[serde(default)]
    keychain: bool,
    /// Conserver le mot de passe du trousseau sur le Mac cible (accord explicite).
    #[serde(default)]
    remember_password: bool,
}

#[derive(Deserialize)]
pub(crate) struct CancelLoginRequest {
    session_id: String,
}

#[derive(Deserialize)]
pub(crate) struct PrepareRequest {
    from_connection_id: String,
    machine_id: String,
    new_id: String,
}

fn has_system_clipboard() -> bool {
    #[cfg(target_os = "macos")]
    {
        std::path::Path::new("/usr/bin/pbpaste").is_file()
    }
    #[cfg(not(target_os = "macos"))]
    {
        std::env::var_os("WAYLAND_DISPLAY").is_some_and(|v| !v.is_empty())
            || std::env::var_os("DISPLAY").is_some_and(|v| !v.is_empty())
    }
}

fn read_local_clipboard() -> Option<String> {
    #[cfg(target_os = "macos")]
    {
        let output = Command::new("/usr/bin/pbpaste")
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
            .ok()?;
        if !output.status.success() {
            return None;
        }
        String::from_utf8(output.stdout).ok()
    }
    #[cfg(not(target_os = "macos"))]
    {
        if !has_system_clipboard() {
            return None;
        }
        for (bin, args) in [
            ("wl-paste", &["-n"][..]),
            ("xclip", &["-o", "-selection", "clipboard"][..]),
            ("xsel", &["-ob"][..]),
        ] {
            if let Ok(output) = Command::new(bin)
                .args(args)
                .stdin(Stdio::null())
                .stderr(Stdio::null())
                .output()
                && output.status.success()
                && let Ok(text) = String::from_utf8(output.stdout)
            {
                return Some(text);
            }
        }
        None
    }
}

fn clipboard_fingerprint(text: &str) -> String {
    use sha2::{Digest, Sha256};
    format!("{:x}", Sha256::digest(text.as_bytes()))
}

fn local_daemon_socket_path() -> Option<std::path::PathBuf> {
    if cfg!(test) {
        return None;
    }
    crate::environment::Namespace::from_environment()
        .ok()
        .map(|ns| ns.socket)
}

fn arm_federated_oauth_clipboard(session_id: String, engine: String) {
    let Some(sock) = local_daemon_socket_path() else {
        return;
    };
    std::thread::spawn(move || {
        let _ = crate::communication::client::oauth_clipboard_relay(
            &sock,
            "arm",
            Some(session_id),
            Some(engine),
            None,
            Some(300),
        );
    });
}

fn clear_federated_oauth_clipboard(session_id: String) {
    let Some(sock) = local_daemon_socket_path() else {
        return;
    };
    std::thread::spawn(move || {
        let _ = crate::communication::client::oauth_clipboard_relay(
            &sock,
            "clear",
            Some(session_id),
            None,
            None,
            None,
        );
    });
}

fn inject_auto_oauth_code(session: &Arc<Mutex<LoginSession>>, raw_code: &str) -> bool {
    let mut guard = session.lock().unwrap_or_else(|e| e.into_inner());
    if !guard.running || guard.code_sent {
        return false;
    }
    let eol = if guard.engine == "gemini" { "\r" } else { "\n" };
    let payload = format!("{}{eol}", raw_code.trim());
    if let Some(stdin) = guard.stdin.as_mut()
        && stdin
            .write_all(payload.as_bytes())
            .and_then(|_| stdin.flush())
            .is_ok()
    {
        guard.code_sent = true;
        guard.code_auto_sent = true;
        guard.log.push_str(
            "\n[Bridget] Code OAuth détecté dans le presse-papiers et envoyé automatiquement.\n",
        );
        return true;
    }
    false
}

const OAUTH_CLIPBOARD_ACTIVE_POLL: Duration = Duration::from_millis(350);
const OAUTH_CLIPBOARD_IDLE_POLL: Duration = Duration::from_secs(5);

fn oauth_clipboard_poll_delay(active: bool, consecutive_errors: u32) -> Duration {
    if consecutive_errors > 0 {
        let secs = match consecutive_errors {
            1 => 2,
            2 => 4,
            3 => 8,
            _ => 15,
        };
        return Duration::from_secs(secs);
    }
    if active {
        OAUTH_CLIPBOARD_ACTIVE_POLL
    } else {
        OAUTH_CLIPBOARD_IDLE_POLL
    }
}

/// Fil d'arrière-plan lancé dans les workers de postes disposant d'un presse-papiers
/// système (macOS `pbpaste`, Linux desktop `wl-paste`/`xclip`/`xsel`).
/// Au repos (aucune session OAuth armée sur le maître), le presse-papiers n'est jamais lu.
/// Dès qu'une session OAuth est armée par la console (locale ou distante), ce pont surveille
/// les changements du presse-papiers et ne transmet que les chaînes validées localement
/// par `looks_like_oauth_clipboard_code`.
pub(crate) fn spawn_worker_oauth_clipboard_bridge(master_socket: std::path::PathBuf) {
    if cfg!(test) || !has_system_clipboard() {
        return;
    }
    let _ = std::thread::Builder::new()
        .name("bridget-worker-oauth-clipboard".to_string())
        .spawn(move || {
            use crate::accounts_connect::looks_like_oauth_clipboard_code;
            let mut tracked_sid: Option<String> = None;
            let mut last_fp: Option<String> = None;
            let mut submitted_for_sid = false;
            let mut consecutive_errors: u32 = 0;
            loop {
                let poll_res = crate::communication::client::oauth_clipboard_relay(
                    &master_socket,
                    "poll",
                    None,
                    None,
                    None,
                    None,
                );
                let Ok(val) = poll_res else {
                    tracked_sid = None;
                    last_fp = None;
                    submitted_for_sid = false;
                    consecutive_errors = consecutive_errors.saturating_add(1);
                    std::thread::sleep(oauth_clipboard_poll_delay(false, consecutive_errors));
                    continue;
                };
                consecutive_errors = 0;
                let active = val.get("active").and_then(Value::as_bool).unwrap_or(false);
                if !active {
                    tracked_sid = None;
                    last_fp = None;
                    submitted_for_sid = false;
                    std::thread::sleep(oauth_clipboard_poll_delay(false, 0));
                    continue;
                }
                let sid = val
                    .get("session_id")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string();
                let eng = val
                    .get("engine")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string();
                if sid.is_empty() || eng.is_empty() {
                    std::thread::sleep(oauth_clipboard_poll_delay(false, 0));
                    continue;
                }
                if tracked_sid.as_deref() != Some(sid.as_str()) {
                    tracked_sid = Some(sid.clone());
                    last_fp = read_local_clipboard().map(|c| clipboard_fingerprint(&c));
                    submitted_for_sid = false;
                } else if !submitted_for_sid && let Some(clip) = read_local_clipboard() {
                    let fp = clipboard_fingerprint(&clip);
                    if last_fp.as_deref() != Some(fp.as_str()) {
                        last_fp = Some(fp);
                        if looks_like_oauth_clipboard_code(&eng, &clip)
                            && crate::communication::client::oauth_clipboard_relay(
                                &master_socket,
                                "submit",
                                Some(sid),
                                Some(eng),
                                Some(clip.trim().to_string()),
                                None,
                            )
                            .is_ok()
                        {
                            submitted_for_sid = true;
                        }
                    }
                }
                std::thread::sleep(oauth_clipboard_poll_delay(true, 0));
            }
        });
}

fn start_clipboard_watcher(
    session: Arc<Mutex<LoginSession>>,
    session_id: String,
    initial_fp: Option<String>,
) {
    use crate::accounts_connect::looks_like_oauth_clipboard_code;
    let relay_sock = local_daemon_socket_path();
    let watch_local = has_system_clipboard();
    if !watch_local && relay_sock.is_none() {
        return;
    }
    std::thread::spawn(move || {
        let mut last_fp = initial_fp;
        for _ in 0..860 {
            std::thread::sleep(Duration::from_millis(350));
            let (running, code_sent, engine) = {
                let guard = session.lock().unwrap_or_else(|e| e.into_inner());
                (guard.running, guard.code_sent, guard.engine.clone())
            };
            if !running || code_sent {
                break;
            }
            if let Some(sock) = relay_sock.as_deref()
                && let Ok(val) = crate::communication::client::oauth_clipboard_relay(
                    sock,
                    "take",
                    Some(session_id.clone()),
                    None,
                    None,
                    None,
                )
                && let Some(code) = val
                    .get("code")
                    .and_then(Value::as_str)
                    .filter(|c| !c.trim().is_empty())
                && looks_like_oauth_clipboard_code(&engine, code)
                && inject_auto_oauth_code(&session, code)
            {
                break;
            }
            if watch_local && let Some(clip) = read_local_clipboard() {
                let fp = clipboard_fingerprint(&clip);
                if last_fp.as_deref() == Some(fp.as_str()) {
                    continue;
                }
                last_fp = Some(fp);
                if looks_like_oauth_clipboard_code(&engine, &clip)
                    && inject_auto_oauth_code(&session, &clip)
                {
                    clear_federated_oauth_clipboard(session_id);
                    break;
                }
            }
        }
    });
}

fn host_authority_is_loopback(raw: &str) -> bool {
    let trimmed = raw.trim().to_ascii_lowercase();
    if trimmed.is_empty() {
        return false;
    }
    let without_scheme = trimmed
        .strip_prefix("http://")
        .or_else(|| trimmed.strip_prefix("https://"))
        .unwrap_or(&trimmed);
    let authority = without_scheme.split('/').next().unwrap_or("");
    let host = if let Some(rest) = authority.strip_prefix('[') {
        rest.split(']').next().unwrap_or("")
    } else {
        authority.split(':').next().unwrap_or("")
    };
    matches!(host, "127.0.0.1" | "localhost" | "::1")
}

/// Détermine si le navigateur appelant tourne sur la même machine que le serveur
/// console (accès direct en boucle locale sans reverse proxy, sur un hôte avec navigateur).
pub(crate) fn request_browser_is_local_from_headers(
    headers: &HeaderMap,
    host_has_browser: bool,
) -> bool {
    if !host_has_browser {
        return false;
    }
    for proxy_header in [
        "x-forwarded-host",
        "x-forwarded-for",
        "forwarded",
        "x-real-ip",
        "cf-connecting-ip",
    ] {
        if headers
            .get(proxy_header)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|v| !v.trim().is_empty())
        {
            return false;
        }
    }
    let host_ok = headers
        .get(axum::http::header::HOST)
        .and_then(|v| v.to_str().ok())
        .is_some_and(host_authority_is_loopback);
    if !host_ok {
        return false;
    }
    if let Some(origin) = headers
        .get(axum::http::header::ORIGIN)
        .and_then(|v| v.to_str().ok())
        && !origin.trim().is_empty()
        && !host_authority_is_loopback(origin)
    {
        return false;
    }
    true
}

fn spawn_pty_login(
    target: &ConnectionTarget,
    logout_first: bool,
    browser_is_local: bool,
) -> Result<Child, String> {
    let login_cmd = build_login_shell_command_with_browser(target, logout_first, browser_is_local);
    let mut command = if target.is_local {
        #[cfg(target_os = "macos")]
        {
            let mut c = Command::new("/usr/bin/script");
            c.args(["-q", "/dev/null", "bash", "-lc", &login_cmd]);
            c
        }
        #[cfg(not(target_os = "macos"))]
        {
            let mut c = Command::new("/usr/bin/script");
            c.args(["-q", "-e", "-c", &login_cmd, "/dev/null"]);
            c
        }
    } else {
        if !valid_machine_id(&target.machine_id) {
            return Err("machine cible invalide".into());
        }
        let ssh_args = build_ssh_login_args(target, login_cmd);
        #[cfg(target_os = "macos")]
        {
            let mut c = Command::new("/usr/bin/script");
            c.args(["-q", "/dev/null", "ssh"]);
            c.args(&ssh_args);
            c
        }
        #[cfg(not(target_os = "macos"))]
        {
            let mut c = Command::new("ssh");
            c.args(&ssh_args);
            c
        }
    };
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("impossible de lancer la session de connexion : {e}"))
}

fn pump_stream<R: std::io::Read>(reader: R, session: Arc<Mutex<LoginSession>>) {
    let mut buf = BufReader::new(reader);
    let mut line = Vec::new();
    loop {
        line.clear();
        match buf.read_until(b'\n', &mut line) {
            Ok(0) | Err(_) => break,
            Ok(_) => {
                let text = strip_ansi(&String::from_utf8_lossy(&line));
                let detected_url = extract_auth_url(&text);
                let detected_device_code = extract_device_code(&text);
                let detected_account = extract_logged_in_account(&text);
                let mut url_to_open = None;
                let mut open_via_os = false;
                let mut watch_engine = false;
                let mut confirm_gemini_menu = false;
                let mut child_to_stop = None;
                {
                    let mut guard = session.lock().unwrap_or_else(|e| e.into_inner());
                    if text.contains("[Bridget] KEYCHAIN_LOCKED") {
                        guard.keychain_locked = true;
                        guard.keychain_sent = false;
                        guard.keychain_failed = false;
                        if guard.log.len() < MAX_SESSION_LOG_BYTES {
                            guard.log.push_str(
                                "[Bridget] Trousseau macOS verrouillé sur la machine cible : en attente du mot de passe de session.\n",
                            );
                        }
                    } else if text.contains("[Bridget] KEYCHAIN_UNLOCKED") {
                        guard.keychain_locked = false;
                        guard.keychain_failed = false;
                        if guard.log.len() < MAX_SESSION_LOG_BYTES {
                            guard
                                .log
                                .push_str("[Bridget] Trousseau macOS déverrouillé, poursuite de la connexion...\n");
                        }
                    } else if text.contains("[Bridget] KEYCHAIN_FAILED") {
                        guard.keychain_locked = false;
                        guard.keychain_failed = true;
                        if guard.log.len() < MAX_SESSION_LOG_BYTES {
                            guard.log.push_str(
                                "[Bridget] Déverrouillage du trousseau macOS refusé ou annulé.\n",
                            );
                        }
                    } else if guard.keychain_locked {
                        // Ne jamais recopier les lignes brutes du PTY pendant la saisie du
                        // mot de passe trousseau (aucun risque d'écho dans le journal technique).
                        if text.contains("security:") && guard.log.len() < MAX_SESSION_LOG_BYTES {
                            guard.log.push_str(&text);
                        }
                    } else if guard.log.len() < MAX_SESSION_LOG_BYTES {
                        guard.log.push_str(&text);
                    }
                    if let Some(acc) = detected_account {
                        guard.logged_in_as = Some(acc);
                    }
                    if guard.engine == "gemini"
                        && !guard.gemini_menu_confirmed
                        && guard.auth_url.is_none()
                        && (text.contains("Sign in with Google")
                            || text.contains("Enter to select"))
                    {
                        guard.gemini_menu_confirmed = true;
                        confirm_gemini_menu = true;
                    }
                    if guard.engine == "gemini" && text.contains("[Bridget] GEMINI_AUTH_OK") {
                        guard.auth_confirmed = true;
                        child_to_stop = Some(guard.child.clone());
                    }
                    if guard.engine == "codex"
                        && let Some(code) = detected_device_code
                    {
                        guard.device_code = Some(code);
                    }
                    if let Some(url) = detected_url {
                        guard.auth_url = Some(url.clone());
                        if !guard.browser_opened {
                            guard.browser_opened = true;
                            url_to_open = Some(url);
                            open_via_os = guard.open_in_browser;
                            watch_engine = matches!(
                                guard.engine.as_str(),
                                "antigravity" | "claude" | "gemini"
                            );
                        }
                    }
                }
                if confirm_gemini_menu {
                    let s = session.clone();
                    std::thread::spawn(move || {
                        std::thread::sleep(Duration::from_millis(300));
                        let mut guard = s.lock().unwrap_or_else(|e| e.into_inner());
                        if guard.running
                            && guard.auth_url.is_none()
                            && let Some(stdin) = guard.stdin.as_mut()
                        {
                            let _ = stdin.write_all(b"\r").and_then(|_| stdin.flush());
                        }
                    });
                }
                if let Some(child_handle) = child_to_stop {
                    let mut child_guard = child_handle.lock().unwrap_or_else(|e| e.into_inner());
                    if let Some(child) = child_guard.as_mut() {
                        let pid = child.id();
                        let _ = Command::new("kill")
                            .args(["-TERM", &pid.to_string()])
                            .status();
                    }
                }
                if let Some(url) = url_to_open {
                    if watch_engine {
                        let initial_fp = if has_system_clipboard() {
                            read_local_clipboard().map(|c| clipboard_fingerprint(&c))
                        } else {
                            None
                        };
                        let sid = {
                            let guard = session.lock().unwrap_or_else(|e| e.into_inner());
                            guard.session_id.clone()
                        };
                        start_clipboard_watcher(session.clone(), sid, initial_fp);
                    }
                    if open_via_os {
                        open_browser(&url);
                    }
                }
            }
        }
    }
}

pub(crate) async fn route_api_prepare(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
    Json(req): Json<PrepareRequest>,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, true) {
        return error_response(status, code, msg, &format!("Refusé : {msg}"));
    }
    let registry = state.registry_override_ref();
    let res = tokio::task::spawn_blocking(move || -> Result<Value, String> {
        let (_, targets) = load_fleet_connections(registry.as_deref())?;
        let source = find_target(&targets, &req.from_connection_id, Some(&req.machine_id))?;
        let new_conn_id = prepare_isolated_account(&source, &req.new_id)?;
        Ok(json!({
            "status": "prepared",
            "connection_id": new_conn_id,
            "machine_id": source.machine_id,
            "engine": source.engine
        }))
    })
    .await;
    match res {
        Ok(Ok(val)) => json_with_headers(StatusCode::OK, val),
        Ok(Err(e)) => error_response(
            StatusCode::BAD_REQUEST,
            "prepare_failed",
            &e,
            &format!("Refusé : {e}"),
        ),
        Err(e) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "prepare_join_error",
            &e.to_string(),
            "Refusé : préparation interrompue",
        ),
    }
}

pub(crate) async fn route_api_login_start(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
    Json(req): Json<StartLoginRequest>,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, true) {
        return error_response(status, code, msg, &format!("Refusé : {msg}"));
    }
    let registry = state.registry_override_ref();
    let target_res = tokio::task::spawn_blocking(move || {
        let (local_machine, targets) = load_fleet_connections(registry.as_deref())?;
        find_target(&targets, &req.connection_id, Some(&req.machine_id)).or_else(|err| {
            crate::accounts_connect::synthetic_detected_target(
                &req.connection_id,
                &req.machine_id,
                &local_machine,
            )
            .ok_or(err)
        })
    })
    .await;
    let target = match target_res {
        Ok(Ok(t)) => t,
        Ok(Err(e)) => {
            return error_response(
                StatusCode::BAD_REQUEST,
                "target_unknown",
                &e,
                &format!("Refusé : {e}"),
            );
        }
        Err(e) => {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "target_join_error",
                &e.to_string(),
                "Refusé : recherche de compte interrompue",
            );
        }
    };

    let browser_is_local =
        request_browser_is_local_from_headers(&headers, local_host_has_browser());
    let mut child = match spawn_pty_login(&target, req.logout_first, browser_is_local) {
        Ok(c) => c,
        Err(e) => {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "login_spawn_failed",
                &e,
                &format!("Refusé : {e}"),
            );
        }
    };
    let stdin = child.stdin.take();
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let child_handle = Arc::new(Mutex::new(Some(child)));

    let session_id = uuid::Uuid::new_v4().to_string();
    let needs_oauth_clipboard =
        matches!(target.engine.as_str(), "antigravity" | "claude" | "gemini");
    if needs_oauth_clipboard {
        arm_federated_oauth_clipboard(session_id.clone(), target.engine.clone());
    }
    let session = Arc::new(Mutex::new(LoginSession {
        session_id: session_id.clone(),
        owner_session_id: state.session_id_ref().to_string(),
        engine: target.engine.clone(),
        machine_id: target.machine_id.clone(),
        log: format!(
            "Session ouverte pour {} ({}) sur {}...\n",
            target.connection_id, target.engine, target.machine_id
        ),
        auth_url: None,
        device_code: None,
        browser_opened: false,
        open_in_browser: req.open_in_browser && browser_is_local,
        code_sent: false,
        code_auto_sent: false,
        keychain_locked: false,
        keychain_sent: false,
        keychain_failed: false,
        gemini_menu_confirmed: false,
        auth_confirmed: false,
        logged_in_as: None,
        running: true,
        exit_code: None,
        stdin,
        child: child_handle.clone(),
        enable_on_success: req.enable_on_success.then_some(target.clone()),
        auto_enabled: false,
    }));
    {
        let mut map = state.login_sessions_lock();
        if map.len() >= 16 {
            map.retain(|_, s| s.lock().unwrap_or_else(|e| e.into_inner()).running);
        }
        map.insert(session_id.clone(), session.clone());
    }

    if let Some(out) = stdout {
        let s = session.clone();
        std::thread::spawn(move || pump_stream(out, s));
    }
    if let Some(err) = stderr {
        let s = session.clone();
        std::thread::spawn(move || pump_stream(err, s));
    }
    {
        let s = session.clone();
        let clear_sid = session_id.clone();
        std::thread::spawn(move || {
            let deadline = std::time::Instant::now() + MAX_LOGIN_SESSION;
            let mut expired = false;
            let exit = loop {
                let maybe_status = {
                    let mut guard = child_handle.lock().unwrap_or_else(|e| e.into_inner());
                    match guard.as_mut() {
                        Some(c) => match c.try_wait() {
                            Ok(Some(st)) => {
                                *guard = None;
                                Some(st.code().unwrap_or(-1))
                            }
                            Ok(None) => {
                                if !expired && std::time::Instant::now() >= deadline {
                                    expired = true;
                                    s.lock().unwrap_or_else(|e| e.into_inner()).log.push_str(
                                        "\nConnexion fermée après 20 minutes sans aboutir. Relancez-la.\n",
                                    );
                                    let _ = Command::new("kill")
                                        .args(["-TERM", &c.id().to_string()])
                                        .status();
                                }
                                None
                            }
                            Err(_) => {
                                *guard = None;
                                Some(-1)
                            }
                        },
                        None => Some(-1),
                    }
                };
                if let Some(code) = maybe_status {
                    break code;
                }
                std::thread::sleep(Duration::from_millis(80));
            };
            clear_federated_oauth_clipboard(clear_sid);
            let enable_target = {
                let mut guard = s.lock().unwrap_or_else(|e| e.into_inner());
                let effective_exit = if guard.auth_confirmed { 0 } else { exit };
                guard.running = false;
                guard.exit_code = Some(effective_exit);
                guard.stdin = None;
                if effective_exit == 0 {
                    guard.log.push_str("\nConnexion terminée avec succès.\n");
                    guard.enable_on_success.clone()
                } else {
                    guard
                        .log
                        .push_str(&format!("\nSession terminée (code {effective_exit}).\n"));
                    None
                }
            };
            if let Some(t) = enable_target {
                match enable_isolated_account(&t) {
                    Ok(()) => {
                        let mut guard = s.lock().unwrap_or_else(|e| e.into_inner());
                        guard.auto_enabled = true;
                        guard
                            .log
                            .push_str("Compte isolé activé dans le registre.\n");
                    }
                    Err(e) => {
                        let mut guard = s.lock().unwrap_or_else(|e| e.into_inner());
                        guard
                            .log
                            .push_str(&format!("Activation automatique échouée : {e}\n"));
                    }
                }
            }
        });
    }

    json_with_headers(
        StatusCode::OK,
        json!({
            "session_id": session_id,
            "connection_id": target.connection_id,
            "machine_id": target.machine_id,
            "engine": target.engine
        }),
    )
}

pub(crate) async fn route_api_login_poll(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
    Query(query): Query<LoginPollQuery>,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, false) {
        return error_response(status, code, msg, &format!("Refusé : {msg}"));
    }
    let Some(session_id) = query.session.as_deref() else {
        return error_response(
            StatusCode::BAD_REQUEST,
            "session_required",
            "Identifiant de session de connexion requis.",
            "Refusé : session absente",
        );
    };
    let session = state.login_sessions_lock().get(session_id).cloned();
    let Some(session) = session else {
        return error_response(
            StatusCode::NOT_FOUND,
            "session_unknown",
            "Session de connexion inconnue.",
            "Refusé : session inconnue",
        );
    };
    let guard = session.lock().unwrap_or_else(|e| e.into_inner());
    if guard.owner_session_id != state.session_id_ref() {
        return error_response(
            StatusCode::FORBIDDEN,
            "session_forbidden",
            "Cette session appartient à une autre instance de console.",
            "Refusé : session étrangère",
        );
    }
    let mut safe_offset = query.offset.unwrap_or(0).min(guard.log.len());
    while safe_offset > 0 && !guard.log.is_char_boundary(safe_offset) {
        safe_offset -= 1;
    }
    let chunk = &guard.log[safe_offset..];
    json_with_headers(
        StatusCode::OK,
        json!({
            "running": guard.running,
            "exit_code": guard.exit_code,
            "auth_url": guard.auth_url,
            "device_code": guard.device_code,
            "engine": guard.engine,
            "code_sent": guard.code_sent,
            "code_auto_sent": guard.code_auto_sent,
            "keychain_locked": guard.keychain_locked,
            "keychain_failed": guard.keychain_failed,
            "logged_in_as": guard.logged_in_as,
            "auto_enabled": guard.auto_enabled,
            "chunk": chunk,
            "next_offset": guard.log.len()
        }),
    )
}

pub(crate) async fn route_api_login_input(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
    Json(req): Json<InputLoginRequest>,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, true) {
        return error_response(status, code, msg, &format!("Refusé : {msg}"));
    }
    let session = state.login_sessions_lock().get(&req.session_id).cloned();
    let Some(session) = session else {
        return error_response(
            StatusCode::NOT_FOUND,
            "session_unknown",
            "Session de connexion inconnue.",
            "Refusé : session inconnue",
        );
    };
    let remember_on = {
        let guard = session.lock().unwrap_or_else(|e| e.into_inner());
        if guard.owner_session_id != state.session_id_ref() {
            return error_response(
                StatusCode::FORBIDDEN,
                "session_forbidden",
                "Cette session appartient à une autre instance de console.",
                "Refusé : session étrangère",
            );
        }
        if req.keychain && !guard.awaits_keychain() {
            return keychain_not_awaited(false);
        }
        (req.keychain && req.remember_password).then(|| guard.machine_id.clone())
    };
    let remembered = remember_on.is_some();
    // Vérifié et conservé avant d'être saisi : après un refus, la session attend toujours
    // et l'utilisateur peut corriger sa frappe.
    if let Some(machine) = remember_on
        && let Err(response) = remember_keychain(machine, req.text.clone()).await
    {
        return response;
    }
    let mut guard = session.lock().unwrap_or_else(|e| e.into_inner());
    match guard.write_input(&req.text, req.keychain) {
        Ok(()) => json_with_headers(StatusCode::OK, json!({ "status": "sent" })),
        Err(InputRefusal::NotAwaited) => keychain_not_awaited(remembered),
        Err(InputRefusal::KeychainFirst) => error_response(
            StatusCode::CONFLICT,
            "keychain_pending",
            "Le trousseau de ce Mac attend d'abord son mot de passe.",
            "Conflit : trousseau verrouillé",
        ),
        Err(InputRefusal::Closed) => error_response(
            StatusCode::CONFLICT,
            "session_closed",
            "La session de connexion est déjà fermée.",
            "Conflit : session fermée",
        ),
        Err(InputRefusal::Write(e)) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "stdin_write_failed",
            &e,
            "Refusé : impossible d'envoyer la saisie",
        ),
    }
}

fn keychain_not_awaited(remembered: bool) -> Response {
    let message = if remembered {
        "Le mot de passe est conservé sur ce Mac, mais cette connexion ne l'attend plus. Relancez la connexion : le trousseau s'ouvrira sans nouvelle saisie."
    } else {
        "Cette connexion n'attend plus de mot de passe. Rien n'a été envoyé."
    };
    error_response(
        StatusCode::CONFLICT,
        "keychain_not_awaited",
        message,
        "Conflit : mot de passe non attendu",
    )
}

/// Conserve le mot de passe sur le Mac. Un mot de passe faux rend `refused`, sans erreur HTTP,
/// pour que l'interface puisse redemander la saisie.
async fn remember_keychain(machine: String, password: String) -> Result<(), Response> {
    use crate::keychain_unlock::{Remembered, remember};
    let result = tokio::task::spawn_blocking(move || remember(&machine, &password)).await;
    match result {
        Ok(Ok(Remembered::Saved)) => Ok(()),
        Ok(Ok(Remembered::WrongPassword)) => Err(json_with_headers(
            StatusCode::OK,
            json!({ "status": "refused" }),
        )),
        Ok(Err(e)) => Err(error_response(
            StatusCode::BAD_GATEWAY,
            "keychain_not_remembered",
            &e,
            &format!("Mot de passe non conservé : {e}"),
        )),
        Err(e) => Err(error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "keychain_join_error",
            &e.to_string(),
            "Mot de passe non conservé : opération interrompue",
        )),
    }
}

#[derive(Deserialize)]
pub(crate) struct MachineKeychainRequest {
    machine_id: String,
    /// Présent : vérifier et conserver. Absent : oublier.
    #[serde(default)]
    password: Option<String>,
}

pub(crate) async fn route_api_machines_keychain(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
    Json(req): Json<MachineKeychainRequest>,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, true) {
        return error_response(status, code, msg, &format!("Refusé : {msg}"));
    }
    if let Some(password) = req.password {
        return match remember_keychain(req.machine_id, password).await {
            Ok(()) => json_with_headers(StatusCode::OK, json!({ "status": "saved" })),
            Err(response) => response,
        };
    }
    let machine = req.machine_id;
    match tokio::task::spawn_blocking(move || crate::keychain_unlock::forget(&machine)).await {
        Ok(Ok(())) => json_with_headers(StatusCode::OK, json!({ "status": "forgotten" })),
        Ok(Err(e)) => error_response(
            StatusCode::BAD_GATEWAY,
            "keychain_not_forgotten",
            &e,
            &format!("Mot de passe toujours conservé : {e}"),
        ),
        Err(e) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "keychain_join_error",
            &e.to_string(),
            "Suppression non confirmée",
        ),
    }
}

pub(crate) async fn route_api_login_cancel(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
    Json(req): Json<CancelLoginRequest>,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, true) {
        return error_response(status, code, msg, &format!("Refusé : {msg}"));
    }
    let session = state.login_sessions_lock().get(&req.session_id).cloned();
    let Some(session) = session else {
        return error_response(
            StatusCode::NOT_FOUND,
            "session_unknown",
            "Session de connexion inconnue.",
            "Refusé : session inconnue",
        );
    };
    let child_handle = {
        let guard = session.lock().unwrap_or_else(|e| e.into_inner());
        if guard.owner_session_id != state.session_id_ref() {
            return error_response(
                StatusCode::FORBIDDEN,
                "session_forbidden",
                "Cette session appartient à une autre instance de console.",
                "Refusé : session étrangère",
            );
        }
        guard.child.clone()
    };
    {
        let mut child_guard = child_handle.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(child) = child_guard.as_mut() {
            let pid = child.id();
            let _ = Command::new("kill")
                .args(["-TERM", &pid.to_string()])
                .status();
        }
    }
    clear_federated_oauth_clipboard(req.session_id);
    json_with_headers(StatusCode::OK, json!({ "status": "cancelled" }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::{HeaderName, HeaderValue};

    #[test]
    fn keychain_password_never_reaches_the_provider_command() {
        let mut child = Command::new("cat")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut session = LoginSession {
            session_id: "essai".into(),
            owner_session_id: "console".into(),
            engine: "claude".into(),
            machine_id: "mac".into(),
            log: String::new(),
            auth_url: None,
            device_code: None,
            browser_opened: false,
            open_in_browser: false,
            code_sent: false,
            code_auto_sent: false,
            keychain_locked: true,
            keychain_sent: false,
            keychain_failed: false,
            gemini_menu_confirmed: false,
            auth_confirmed: false,
            logged_in_as: None,
            running: true,
            exit_code: None,
            stdin: child.stdin.take(),
            child: Arc::new(Mutex::new(None)),
            enable_on_success: None,
            auto_enabled: false,
        };
        assert_eq!(
            session.write_input("code", false),
            Err(InputRefusal::KeychainFirst)
        );
        assert_eq!(session.write_input("secret", true), Ok(()));
        // Second envoi avant, puis après l'ouverture du trousseau.
        assert_eq!(
            session.write_input("secret", true),
            Err(InputRefusal::NotAwaited)
        );
        session.keychain_locked = false;
        assert_eq!(
            session.write_input("secret", true),
            Err(InputRefusal::NotAwaited)
        );
        assert!(!session.code_sent, "la lecture du code reste active");
        session.stdin = None;
        let out = child.wait_with_output().unwrap();
        assert_eq!(String::from_utf8_lossy(&out.stdout), "secret\n");
    }

    #[test]
    fn spec482_request_browser_is_local_distinguishes_loopback_proxy_and_headless() {
        let mut local_headers = HeaderMap::new();
        local_headers.insert(
            axum::http::header::HOST,
            HeaderValue::from_static("127.0.0.1:43210"),
        );
        local_headers.insert(
            axum::http::header::ORIGIN,
            HeaderValue::from_static("http://127.0.0.1:43210"),
        );
        assert!(request_browser_is_local_from_headers(&local_headers, true));
        // Même sur 127.0.0.1, un serveur Linux sans session graphique ne peut pas recevoir 1455.
        assert!(!request_browser_is_local_from_headers(
            &local_headers,
            false
        ));

        // Derrière un reverse proxy (Caddy/nginx) qui réécrit Host en 127.0.0.1 : détecté distant.
        let mut proxied = local_headers.clone();
        proxied.insert(
            HeaderName::from_static("x-forwarded-for"),
            HeaderValue::from_static("203.0.113.10"),
        );
        assert!(!request_browser_is_local_from_headers(&proxied, true));

        // Domaine public générique (ex. https://bridget.example.org) : détecté distant.
        let mut remote_domain = HeaderMap::new();
        remote_domain.insert(
            axum::http::header::HOST,
            HeaderValue::from_static("bridget.example.org"),
        );
        remote_domain.insert(
            axum::http::header::ORIGIN,
            HeaderValue::from_static("https://bridget.example.org"),
        );
        assert!(!request_browser_is_local_from_headers(&remote_domain, true));
    }

    #[test]
    fn spec491_federated_oauth_clipboard_relay_arm_poll_submit_take_clear() {
        use crate::daemon::apply_oauth_clipboard_relay;

        // 1. Armement pour une session Claude.
        let armed: Value = serde_json::from_str(
            &apply_oauth_clipboard_relay(
                "arm",
                Some("sess-491-a".into()),
                Some("claude".into()),
                None,
                Some(60),
            )
            .expect("arm"),
        )
        .unwrap();
        assert_eq!(armed["armed"], true);

        // 2. Le worker desktop voit la veille active.
        let polled: Value = serde_json::from_str(
            &apply_oauth_clipboard_relay("poll", None, None, None, None).expect("poll"),
        )
        .unwrap();
        assert_eq!(polled["active"], true);
        assert_eq!(polled["session_id"], "sess-491-a");
        assert_eq!(polled["engine"], "claude");

        // 3. Un texte non-OAuth (ex. mot de passe) est strictement refusé.
        let rejected = apply_oauth_clipboard_relay(
            "submit",
            Some("sess-491-a".into()),
            Some("claude".into()),
            Some("mon-mot-de-passe-prive".into()),
            None,
        );
        assert!(rejected.is_err());

        // 4. Un vrai code OAuth Claude (format réel de platform.claude.com) est accepté et désarme la veille.
        let real_code = "EiAmswBlAtGqzBNPC1U6keMPBq0lMi0HOLqstl1oCRKzgte8#_rk7M2TMXuw128okLyix_aoEjhxN4WHl-jft13cW5Qw";
        let submitted: Value = serde_json::from_str(
            &apply_oauth_clipboard_relay(
                "submit",
                Some("sess-491-a".into()),
                Some("claude".into()),
                Some(real_code.into()),
                None,
            )
            .expect("submit"),
        )
        .unwrap();
        assert_eq!(submitted["accepted"], true);

        // 5. La veille est immédiatement désarmée après réception du code.
        let polled_after: Value = serde_json::from_str(
            &apply_oauth_clipboard_relay("poll", None, None, None, None).expect("poll2"),
        )
        .unwrap();
        assert_eq!(polled_after["active"], false);

        // 6. La console consomme le code en lecture unique (`take`), puis le second `take` est vide.
        let taken: Value = serde_json::from_str(
            &apply_oauth_clipboard_relay("take", Some("sess-491-a".into()), None, None, None)
                .expect("take"),
        )
        .unwrap();
        assert_eq!(taken["code"], real_code);

        let taken_again: Value = serde_json::from_str(
            &apply_oauth_clipboard_relay("take", Some("sess-491-a".into()), None, None, None)
                .expect("take2"),
        )
        .unwrap();
        assert!(taken_again.get("code").is_none());

        // 7. `clear` nettoie proprement.
        let _ = apply_oauth_clipboard_relay("clear", Some("sess-491-a".into()), None, None, None)
            .expect("clear");
    }

    #[test]
    fn oauth_clipboard_poll_delay_calms_idle_and_backs_off_on_errors() {
        assert_eq!(
            oauth_clipboard_poll_delay(true, 0),
            Duration::from_millis(350)
        );
        assert_eq!(oauth_clipboard_poll_delay(false, 0), Duration::from_secs(5));
        assert_eq!(oauth_clipboard_poll_delay(false, 1), Duration::from_secs(2));
        assert_eq!(oauth_clipboard_poll_delay(false, 2), Duration::from_secs(4));
        assert_eq!(oauth_clipboard_poll_delay(false, 3), Duration::from_secs(8));
        assert_eq!(
            oauth_clipboard_poll_delay(false, 4),
            Duration::from_secs(15)
        );
        assert_eq!(oauth_clipboard_poll_delay(true, 9), Duration::from_secs(15));
    }
}
