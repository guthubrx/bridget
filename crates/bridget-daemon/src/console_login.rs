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

pub(crate) struct LoginSession {
    owner_session_id: String,
    engine: String,
    log: String,
    auth_url: Option<String>,
    device_code: Option<String>,
    browser_opened: bool,
    open_in_browser: bool,
    code_sent: bool,
    code_auto_sent: bool,
    keychain_locked: bool,
    keychain_failed: bool,
    persist_keychain: bool,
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
    #[serde(default)]
    persist_keychain: bool,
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

#[cfg(target_os = "macos")]
fn read_local_clipboard() -> Option<String> {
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

#[cfg(target_os = "macos")]
fn clipboard_fingerprint(text: &str) -> String {
    use sha2::{Digest, Sha256};
    format!("{:x}", Sha256::digest(text.as_bytes()))
}

#[cfg(target_os = "macos")]
fn start_clipboard_watcher(session: Arc<Mutex<LoginSession>>, initial_fp: Option<String>) {
    use crate::accounts_connect::looks_like_oauth_clipboard_code;
    std::thread::spawn(move || {
        let mut last_fp = initial_fp;
        for _ in 0..500 {
            std::thread::sleep(Duration::from_millis(600));
            let (running, code_sent, engine) = {
                let guard = session.lock().unwrap_or_else(|e| e.into_inner());
                (guard.running, guard.code_sent, guard.engine.clone())
            };
            if !running || code_sent {
                break;
            }
            let Some(clip) = read_local_clipboard() else {
                continue;
            };
            let fp = clipboard_fingerprint(&clip);
            if last_fp.as_deref() == Some(fp.as_str()) {
                continue;
            }
            last_fp = Some(fp);
            if looks_like_oauth_clipboard_code(&engine, &clip) {
                let eol = if engine == "gemini" { "\r" } else { "\n" };
                let payload = format!("{}{eol}", clip.trim());
                let mut guard = session.lock().unwrap_or_else(|e| e.into_inner());
                if !guard.running || guard.code_sent {
                    break;
                }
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
                    break;
                }
            }
        }
    });
}

#[cfg(not(target_os = "macos"))]
fn start_clipboard_watcher(_session: Arc<Mutex<LoginSession>>, _initial_fp: Option<String>) {}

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
                        guard.keychain_failed = false;
                        if guard.log.len() < MAX_SESSION_LOG_BYTES {
                            guard.log.push_str(
                                "[Bridget] Trousseau macOS verrouillé sur la machine cible : en attente du mot de passe de session.\n",
                            );
                        }
                    } else if text.contains("[Bridget] KEYCHAIN_ASK_MODE") {
                        let mode = if guard.persist_keychain {
                            "PERSIST\n"
                        } else {
                            "ONCE\n"
                        };
                        if let Some(stdin) = guard.stdin.as_mut() {
                            let _ = stdin.write_all(mode.as_bytes()).and_then(|_| stdin.flush());
                        }
                    } else if text.contains("[Bridget] KEYCHAIN_UNLOCKED_PERSIST") {
                        guard.keychain_locked = false;
                        guard.keychain_failed = false;
                        if guard.log.len() < MAX_SESSION_LOG_BYTES {
                            guard.log.push_str(
                                "[Bridget] Trousseau macOS déverrouillé et verrouillage en veille désactivé (mode worker).\n",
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
                        && (text.contains("Sign in with Google") || text.contains("Enter to select"))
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
                        #[cfg(target_os = "macos")]
                        let initial_fp = read_local_clipboard().map(|c| clipboard_fingerprint(&c));
                        #[cfg(not(target_os = "macos"))]
                        let initial_fp = None;
                        start_clipboard_watcher(session.clone(), initial_fp);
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
    let session = Arc::new(Mutex::new(LoginSession {
        owner_session_id: state.session_id_ref().to_string(),
        engine: target.engine.clone(),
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
        keychain_failed: false,
        persist_keychain: false,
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
        std::thread::spawn(move || {
            let exit = loop {
                let maybe_status = {
                    let mut guard = child_handle.lock().unwrap_or_else(|e| e.into_inner());
                    match guard.as_mut() {
                        Some(c) => match c.try_wait() {
                            Ok(Some(st)) => {
                                *guard = None;
                                Some(st.code().unwrap_or(-1))
                            }
                            Ok(None) => None,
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
    let mut guard = session.lock().unwrap_or_else(|e| e.into_inner());
    if guard.owner_session_id != state.session_id_ref() {
        return error_response(
            StatusCode::FORBIDDEN,
            "session_forbidden",
            "Cette session appartient à une autre instance de console.",
            "Refusé : session étrangère",
        );
    }
    if guard.keychain_locked {
        guard.persist_keychain = req.persist_keychain;
    }
    let eol = if guard.keychain_locked {
        "\n"
    } else if guard.engine == "gemini" {
        "\r"
    } else {
        "\n"
    };
    let Some(stdin) = guard.stdin.as_mut() else {
        return error_response(
            StatusCode::CONFLICT,
            "session_closed",
            "La session de connexion est déjà fermée.",
            "Conflit : session fermée",
        );
    };
    let payload = format!("{}{eol}", req.text.trim_end_matches(&['\r', '\n'][..]));
    if let Err(e) = stdin
        .write_all(payload.as_bytes())
        .and_then(|_| stdin.flush())
    {
        return error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "stdin_write_failed",
            &e.to_string(),
            "Refusé : impossible d'envoyer la saisie",
        );
    }
    if !guard.keychain_locked {
        guard.code_sent = true;
    }
    json_with_headers(StatusCode::OK, json!({ "status": "sent" }))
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
    json_with_headers(StatusCode::OK, json!({ "status": "cancelled" }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::{HeaderName, HeaderValue};

    #[test]
    fn spec482_request_browser_is_local_distinguishes_loopback_proxy_and_headless() {
        let mut local_headers = HeaderMap::new();
        local_headers.insert(axum::http::header::HOST, HeaderValue::from_static("127.0.0.1:43210"));
        local_headers.insert(
            axum::http::header::ORIGIN,
            HeaderValue::from_static("http://127.0.0.1:43210"),
        );
        assert!(request_browser_is_local_from_headers(&local_headers, true));
        // Même sur 127.0.0.1, un serveur Linux sans session graphique ne peut pas recevoir 1455.
        assert!(!request_browser_is_local_from_headers(&local_headers, false));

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
}
