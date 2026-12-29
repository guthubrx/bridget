use super::*;
use std::os::unix::fs::PermissionsExt;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

struct RawHttpResponse {
    status: u16,
    headers: HashMap<String, String>,
    body: String,
}

async fn spawn_test_server(
    registry_override: Option<PathBuf>,
    attested_default_registry: Option<PathBuf>,
    prefs_path: PathBuf,
    ttl: Duration,
) -> (u16, String, ConsoleState) {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let launch_token = uuid::Uuid::new_v4().simple().to_string();
    let state = new_console_state(
        port,
        launch_token.clone(),
        registry_override,
        attested_default_registry,
        prefs_path,
        ttl,
    );
    let router = build_console_router(state.clone());
    tokio::spawn(async move {
        let _ = axum::serve(listener, router).await;
    });
    (port, launch_token, state)
}

async fn raw_http(
    port: u16,
    method: &str,
    path: &str,
    extra_headers: &[(&str, &str)],
    body: Option<&str>,
) -> RawHttpResponse {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    let has_host = extra_headers
        .iter()
        .any(|(k, _)| k.eq_ignore_ascii_case("host"));
    let mut req = format!("{method} {path} HTTP/1.1\r\nConnection: close\r\n");
    if !has_host {
        req.push_str(&format!("Host: 127.0.0.1:{port}\r\n"));
    }
    for (k, v) in extra_headers {
        req.push_str(&format!("{k}: {v}\r\n"));
    }
    if let Some(b) = body {
        req.push_str("Content-Type: application/json\r\n");
        req.push_str(&format!("Content-Length: {}\r\n", b.len()));
        req.push_str("\r\n");
        req.push_str(b);
    } else {
        req.push_str("\r\n");
    }
    stream.write_all(req.as_bytes()).await.unwrap();
    let mut buf = Vec::new();
    stream.read_to_end(&mut buf).await.unwrap();
    let text = String::from_utf8_lossy(&buf).into_owned();
    let (head, body_part) = text.split_once("\r\n\r\n").unwrap_or((&text, ""));
    let mut lines = head.lines();
    let status_line = lines.next().unwrap_or("");
    let status = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse::<u16>().ok())
        .unwrap_or(0);
    let mut headers = HashMap::new();
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
        }
    }
    RawHttpResponse {
        status,
        headers,
        body: body_part.to_string(),
    }
}

fn temp_private_dir(label: &str) -> PathBuf {
    let dir = std::env::temp_dir().canonicalize().unwrap().join(format!(
        "bridget-console-ui-{label}-{}",
        uuid::Uuid::new_v4().simple()
    ));
    fs::create_dir_all(&dir).unwrap();
    fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).unwrap();
    dir
}

fn write_private_registry(path: &Path, enabled: bool) {
    let parent = path.parent().unwrap();
    let accs = parent.join("provider-accounts");
    let pro = accs.join("pro");
    let profile = pro.join("claude");
    let anth = profile.join("anthropic");
    for d in [&accs, &pro, &profile, &anth] {
        fs::create_dir_all(d).unwrap();
        fs::set_permissions(d, fs::Permissions::from_mode(0o700)).unwrap();
    }
    let reg = json!({
        "agents": {
            "claude-main": {
                "protocol": "claude_stream_json",
                "command": "claude",
                "args": [],
                "pass_env": ["CLAUDE_CONFIG_DIR"],
                "capabilities": {
                    "execution_paths": ["claude_stream_json"],
                    "models": { "claude-sonnet": { "efforts": ["low"] } }
                }
            },
            "account-pro": {
                "protocol": "claude_stream_json",
                "command": "claude",
                "args": [],
                "pass_env": [],
                "claude_config_dir": profile.to_string_lossy(),
                "capabilities": {
                    "execution_paths": ["claude_stream_json"],
                    "models": { "claude-sonnet": { "efforts": ["low"] } }
                }
            }
        },
        "routing_policy": {
            "version": 2,
            "revision": 1,
            "enabled": true,
            "connections": [
                {
                    "connection_id": "claude-main",
                    "machine_id": "local",
                    "engine": "claude",
                    "agent_type": "claude-main",
                    "enabled": true
                },
                {
                    "connection_id": "account-pro",
                    "machine_id": "local",
                    "engine": "claude",
                    "agent_type": "account-pro",
                    "enabled": enabled
                }
            ],
            "model_catalog": {
                "claude-main": [{
                    "model": "claude-sonnet",
                    "supported_efforts": ["low"],
                    "default_effort": "low",
                    "provenance": "declared",
                    "observed_at": null
                }],
                "account-pro": [{
                    "model": "claude-sonnet",
                    "supported_efforts": ["low"],
                    "default_effort": "low",
                    "provenance": "declared",
                    "observed_at": null
                }]
            },
            "machine_policies": {
                "local": { "enabled": true }
            }
        }
    });
    let text = serde_json::to_string_pretty(&reg).unwrap();
    fs::write(path, text.as_bytes()).unwrap();
    fs::set_permissions(path, fs::Permissions::from_mode(0o600)).unwrap();
    // Vérifie que la fixture respecte strictement le schéma du registre.
    AgentRegistry::from_json(&text, path).expect("fixture registre valide");
}

async fn bootstrap_session(port: u16, launch_token: &str) -> (String, String) {
    let resp = raw_http(port, "GET", &format!("/?token={launch_token}"), &[], None).await;
    assert_eq!(resp.status, 303);
    let set_cookie = resp.headers.get("set-cookie").expect("set-cookie").clone();
    let cookie_pair = set_cookie.split(';').next().unwrap().to_string();
    let loc = resp.headers.get("location").expect("location");
    let client_token = loc
        .strip_prefix("/#bt=")
        .expect("fragment token")
        .to_string();
    (cookie_pair, client_token)
}

#[tokio::test]
async fn spec310_bootstrap_exchange_is_one_time_and_shell_leaks_no_token() {
    let dir = temp_private_dir("bootstrap");
    let prefs = dir.join("ui-prefs.json");
    let reg = dir.join("agents.json");
    write_private_registry(&reg, false);

    let (port, launch_token, state) =
        spawn_test_server(Some(reg.clone()), Some(reg), prefs, SESSION_TTL).await;

    let first = raw_http(port, "GET", &format!("/?token={launch_token}"), &[], None).await;
    assert_eq!(first.status, 303);
    assert_eq!(
        first.headers.get("cache-control").map(String::as_str),
        Some("no-store")
    );
    assert_eq!(
        first.headers.get("referrer-policy").map(String::as_str),
        Some("no-referrer")
    );
    let set_cookie = first.headers.get("set-cookie").unwrap();
    assert!(set_cookie.starts_with(&format!("bridget_console_sid_{port}=")));
    assert!(set_cookie.contains("HttpOnly"));
    assert!(set_cookie.contains("SameSite=Strict"));
    assert!(set_cookie.contains("Path=/"));
    assert_eq!(
        first.headers.get("location").map(String::as_str),
        Some(format!("/#bt={}", state.client_token).as_str())
    );

    // Deuxième utilisation du jeton de lancement : refusée.
    let second = raw_http(port, "GET", &format!("/?token={launch_token}"), &[], None).await;
    assert_eq!(second.status, 401);

    // La coquille GET / ne fuit jamais client_token ni de données privées.
    let shell = raw_http(port, "GET", "/", &[], None).await;
    assert_eq!(shell.status, 200);
    assert_eq!(
        shell.headers.get("cache-control").map(String::as_str),
        Some("no-store")
    );
    assert_eq!(
        shell.headers.get("referrer-policy").map(String::as_str),
        Some("no-referrer")
    );
    assert!(!shell.body.contains(&state.client_token));
    assert!(!shell.body.contains("account-pro"));
    assert!(shell.body.contains("data-theme-pref=\"system\""));

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn spec310_host_origin_and_session_expiry_guards() {
    let dir = temp_private_dir("guards");
    let prefs = dir.join("ui-prefs.json");
    let reg = dir.join("agents.json");
    write_private_registry(&reg, false);

    let (port, launch_token, _) = spawn_test_server(
        Some(reg.clone()),
        Some(reg.clone()),
        prefs.clone(),
        SESSION_TTL,
    )
    .await;
    let (cookie, token) = bootstrap_session(port, &launch_token).await;

    // Host étranger refusé 403.
    let bad_host = raw_http(port, "GET", "/", &[("Host", "evil.local:1234")], None).await;
    assert_eq!(bad_host.status, 403);

    // POST sans Origin -> 403.
    let no_origin = raw_http(
        port,
        "POST",
        "/api/ui-prefs",
        &[("Cookie", &cookie), ("x-bridget-token", &token)],
        Some(r#"{"theme":"dark"}"#),
    )
    .await;
    assert_eq!(no_origin.status, 403);

    // POST avec Origin étranger -> 403.
    let bad_origin = raw_http(
        port,
        "POST",
        "/api/ui-prefs",
        &[
            ("Origin", "http://127.0.0.1:9999"),
            ("Cookie", &cookie),
            ("x-bridget-token", &token),
        ],
        Some(r#"{"theme":"dark"}"#),
    )
    .await;
    assert_eq!(bad_origin.status, 403);

    // Session expirée -> 401.
    let (exp_port, _, exp_state) =
        spawn_test_server(Some(reg.clone()), Some(reg), prefs, Duration::ZERO).await;
    let exp_cookie = format!("{}={}", exp_state.cookie_name, exp_state.session_id);
    let expired = raw_http(
        exp_port,
        "GET",
        "/api/status",
        &[
            ("Cookie", &exp_cookie),
            ("x-bridget-token", &exp_state.client_token),
        ],
        None,
    )
    .await;
    assert_eq!(expired.status, 401);
    assert!(expired.body.contains("session_expired"));

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn spec310_two_instances_reject_cookie_without_token_and_cross_port_reuse() {
    let dir = temp_private_dir("two-ports");
    let prefs = dir.join("ui-prefs.json");
    let reg = dir.join("agents.json");
    write_private_registry(&reg, false);

    let (port_a, launch_a, _) = spawn_test_server(
        Some(reg.clone()),
        Some(reg.clone()),
        prefs.clone(),
        SESSION_TTL,
    )
    .await;
    let (port_b, _launch_b, _) =
        spawn_test_server(Some(reg.clone()), Some(reg), prefs, SESSION_TTL).await;
    assert_ne!(port_a, port_b);

    let (cookie_a, token_a) = bootstrap_session(port_a, &launch_a).await;
    let origin_a = format!("http://127.0.0.1:{port_a}");
    let origin_b = format!("http://127.0.0.1:{port_b}");

    // Cookie A seul (sans x-bridget-token) -> 401 sur GET et POST.
    let get_no_tok = raw_http(port_a, "GET", "/api/status", &[("Cookie", &cookie_a)], None).await;
    assert_eq!(get_no_tok.status, 401);

    let post_no_tok = raw_http(
        port_a,
        "POST",
        "/api/ui-prefs",
        &[("Origin", &origin_a), ("Cookie", &cookie_a)],
        Some(r#"{"theme":"light"}"#),
    )
    .await;
    assert_eq!(post_no_tok.status, 401);

    // Cookie A + token A présentés à l'instance B -> 401.
    let cross_b = raw_http(
        port_b,
        "POST",
        "/api/ui-prefs",
        &[
            ("Origin", &origin_b),
            ("Cookie", &cookie_a),
            ("x-bridget-token", &token_a),
        ],
        Some(r#"{"theme":"light"}"#),
    )
    .await;
    assert_eq!(cross_b.status, 401);

    // Cookie A + token A + Origin A sur A -> 200.
    let ok_a = raw_http(
        port_a,
        "POST",
        "/api/ui-prefs",
        &[
            ("Origin", &origin_a),
            ("Cookie", &cookie_a),
            ("x-bridget-token", &token_a),
        ],
        Some(r#"{"theme":"light"}"#),
    )
    .await;
    assert_eq!(ok_a.status, 200);

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn spec310_automanaged_stays_404_and_login_routes_require_hardened_auth() {
    let dir = temp_private_dir("legacy404");
    let prefs = dir.join("ui-prefs.json");
    let reg = dir.join("agents.json");
    write_private_registry(&reg, false);

    let (port, launch_token, _) =
        spawn_test_server(Some(reg.clone()), Some(reg), prefs, SESSION_TTL).await;
    let (cookie, token) = bootstrap_session(port, &launch_token).await;
    let origin = format!("http://127.0.0.1:{port}");

    for (method, path) in [
        ("GET", "/api/automanaged"),
        ("POST", "/api/automanaged/toggle"),
        ("POST", "/api/automanaged/sync"),
    ] {
        let resp = raw_http(
            port,
            method,
            path,
            &[
                ("Origin", &origin),
                ("Cookie", &cookie),
                ("x-bridget-token", &token),
            ],
            if method == "POST" { Some("{}") } else { None },
        )
        .await;
        assert_eq!(resp.status, 404, "route {method} {path} doit retourner 404");
    }

    // Les routes de connexion/préparation exigent Origin (403) et x-bridget-token (401).
    let no_origin = raw_http(
        port,
        "POST",
        "/api/login/cancel",
        &[("Cookie", &cookie), ("x-bridget-token", &token)],
        Some(r#"{"session_id":"missing"}"#),
    )
    .await;
    assert_eq!(no_origin.status, 403);

    let no_token = raw_http(
        port,
        "POST",
        "/api/login/cancel",
        &[("Origin", &origin), ("Cookie", &cookie)],
        Some(r#"{"session_id":"missing"}"#),
    )
    .await;
    assert_eq!(no_token.status, 401);

    let poll_no_token = raw_http(
        port,
        "GET",
        "/api/login/poll?session=missing",
        &[("Cookie", &cookie)],
        None,
    )
    .await;
    assert_eq!(poll_no_token.status, 401);

    let poll_authed = raw_http(
        port,
        "GET",
        "/api/login/poll?session=missing",
        &[("Cookie", &cookie), ("x-bridget-token", &token)],
        None,
    )
    .await;
    assert_eq!(poll_authed.status, 404);

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn spec310_theme_persists_0600_reopens_without_flash_and_corrupt_falls_back() {
    let dir = temp_private_dir("theme");
    let prefs = dir.join("ui-prefs.json");
    let reg = dir.join("agents.json");
    write_private_registry(&reg, false);

    let (port1, launch1, _) = spawn_test_server(
        Some(reg.clone()),
        Some(reg.clone()),
        prefs.clone(),
        SESSION_TTL,
    )
    .await;
    let (cookie1, token1) = bootstrap_session(port1, &launch1).await;
    let origin1 = format!("http://127.0.0.1:{port1}");

    let save = raw_http(
        port1,
        "POST",
        "/api/ui-prefs",
        &[
            ("Origin", &origin1),
            ("Cookie", &cookie1),
            ("x-bridget-token", &token1),
        ],
        Some(r#"{"theme":"light"}"#),
    )
    .await;
    assert_eq!(save.status, 200);
    let mode = fs::metadata(&prefs).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode, 0o600);

    // Réouverture sur un autre port : le thème est injecté serveur dans <html data-theme-pref="light">.
    let (port2, _, _) =
        spawn_test_server(Some(reg.clone()), Some(reg), prefs.clone(), SESSION_TTL).await;
    let html2 = raw_http(port2, "GET", "/", &[], None).await;
    assert_eq!(html2.status, 200);
    assert!(html2.body.contains("data-theme-pref=\"light\""));

    // Fichier corrompu -> repli propre sur system.
    fs::write(&prefs, "{not-valid-json").unwrap();
    assert_eq!(load_theme_pref_from(&prefs), "system");
    let html_corrupt = raw_http(port2, "GET", "/", &[], None).await;
    assert!(html_corrupt.body.contains("data-theme-pref=\"system\""));

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn spec310_readonly_for_local_worker_remote_and_unattested_registry() {
    let dir = temp_private_dir("readonly");
    let prefs = dir.join("ui-prefs.json");
    let default_reg = dir.join("agents.json");
    let worker_reg = dir.join("worker-monordinateur-agents.json");
    let other_reg = dir.join("custom-agents.json");
    write_private_registry(&default_reg, false);
    write_private_registry(&worker_reg, false);
    write_private_registry(&other_reg, false);

    let host = crate::build_info::local_host();
    let local_m = if host.is_empty() {
        "local"
    } else {
        host.as_str()
    };

    let worker_auth =
        resolve_registry_authority(&worker_reg, local_m, true, local_m, Some(&default_reg));
    assert_eq!(worker_auth.owner_kind, "worker_local");
    assert!(!worker_auth.writable);

    let unattested_auth =
        resolve_registry_authority(&other_reg, local_m, true, local_m, Some(&default_reg));
    assert_eq!(unattested_auth.owner_kind, "indeterminate");
    assert!(!unattested_auth.writable);

    let remote_master = resolve_registry_authority(
        Path::new("/home/moi/.cache/bridget-core/agents.json"),
        "cartae",
        false,
        local_m,
        Some(&default_reg),
    );
    assert_eq!(remote_master.owner_kind, "master_remote");
    assert!(!remote_master.writable);

    let remote_worker = resolve_registry_authority(
        Path::new("/home/moi/.config/bridget/agents.json"),
        "sysle2",
        false,
        local_m,
        Some(&default_reg),
    );
    assert_eq!(remote_worker.owner_kind, "worker_remote");
    assert!(!remote_worker.writable);

    // Preview sur registre worker local -> 403.
    let (w_port, w_launch, _) = spawn_test_server(
        Some(worker_reg),
        Some(default_reg.clone()),
        prefs.clone(),
        SESSION_TTL,
    )
    .await;
    let (w_cookie, w_tok) = bootstrap_session(w_port, &w_launch).await;
    let w_origin = format!("http://127.0.0.1:{w_port}");
    let body = json!({
        "connection_id": "account-pro",
        "machine_id": local_m,
        "action": "enable"
    })
    .to_string();
    let w_resp = raw_http(
        w_port,
        "POST",
        "/api/accounts/preview",
        &[
            ("Origin", &w_origin),
            ("Cookie", &w_cookie),
            ("x-bridget-token", &w_tok),
        ],
        Some(&body),
    )
    .await;
    assert_eq!(w_resp.status, 403);
    assert!(w_resp.body.contains("registry_read_only"));

    // Preview sur --registry non attesté -> 403.
    let (u_port, u_launch, _) =
        spawn_test_server(Some(other_reg), Some(default_reg), prefs, SESSION_TTL).await;
    let (u_cookie, u_tok) = bootstrap_session(u_port, &u_launch).await;
    let u_origin = format!("http://127.0.0.1:{u_port}");
    let u_resp = raw_http(
        u_port,
        "POST",
        "/api/accounts/preview",
        &[
            ("Origin", &u_origin),
            ("Cookie", &u_cookie),
            ("x-bridget-token", &u_tok),
        ],
        Some(&body),
    )
    .await;
    assert_eq!(u_resp.status, 403);
    assert!(u_resp.body.contains("registry_read_only"));

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn spec310_preview_apply_toggle_readback_and_conflict_409() {
    let dir = temp_private_dir("toggle");
    let prefs = dir.join("ui-prefs.json");
    let reg = dir.join("agents.json");
    write_private_registry(&reg, false);

    let host = crate::build_info::local_host();
    let local_m = if host.is_empty() {
        "local"
    } else {
        host.as_str()
    };

    let (port, launch, _) =
        spawn_test_server(Some(reg.clone()), Some(reg.clone()), prefs, SESSION_TTL).await;
    let (cookie, token) = bootstrap_session(port, &launch).await;
    let origin = format!("http://127.0.0.1:{port}");
    let headers = [
        ("Origin", origin.as_str()),
        ("Cookie", cookie.as_str()),
        ("x-bridget-token", token.as_str()),
    ];

    // 1. Preview enable
    let prev_resp = raw_http(
        port,
        "POST",
        "/api/accounts/preview",
        &headers,
        Some(
            &json!({
                "connection_id": "account-pro",
                "machine_id": local_m,
                "action": "enable"
            })
            .to_string(),
        ),
    )
    .await;
    assert_eq!(prev_resp.status, 200, "preview body: {}", prev_resp.body);
    let prev_json: Value = serde_json::from_str(&prev_resp.body).unwrap();
    let preview_id = prev_json["preview_id"].as_str().unwrap().to_string();
    assert_eq!(prev_json["owner_kind"], "master_local");

    // 2. Apply enable + relecture disque
    let apply_resp = raw_http(
        port,
        "POST",
        "/api/accounts/apply",
        &headers,
        Some(&json!({ "preview_id": preview_id }).to_string()),
    )
    .await;
    assert_eq!(apply_resp.status, 200, "apply body: {}", apply_resp.body);
    let apply_json: Value = serde_json::from_str(&apply_resp.body).unwrap();
    assert_eq!(apply_json["readback_enabled"], true);
    assert_eq!(
        apply_json["ui_state"],
        "Enregistré et relu - prise en compte à confirmer"
    );

    // Sauvegarde présente
    let backups_dir = dir.join("account-registry-backups");
    assert!(backups_dir.exists());

    // 3. Rejeu du même preview_id -> 409
    let replay = raw_http(
        port,
        "POST",
        "/api/accounts/apply",
        &headers,
        Some(&json!({ "preview_id": preview_id }).to_string()),
    )
    .await;
    assert_eq!(replay.status, 409);

    // 4. Preview disable puis modification concurrente -> 409 Conflit
    let prev2 = raw_http(
        port,
        "POST",
        "/api/accounts/preview",
        &headers,
        Some(
            &json!({
                "connection_id": "account-pro",
                "machine_id": local_m,
                "action": "disable"
            })
            .to_string(),
        ),
    )
    .await;
    assert_eq!(prev2.status, 200);
    let prev2_id = serde_json::from_str::<Value>(&prev2.body).unwrap()["preview_id"]
        .as_str()
        .unwrap()
        .to_string();

    // Modification externe entre preview et apply (ajout d'un saut de ligne)
    let mut raw = fs::read_to_string(&reg).unwrap();
    raw.push('\n');
    fs::write(&reg, raw).unwrap();
    fs::set_permissions(&reg, fs::Permissions::from_mode(0o600)).unwrap();

    let conflict = raw_http(
        port,
        "POST",
        "/api/accounts/apply",
        &headers,
        Some(&json!({ "preview_id": prev2_id }).to_string()),
    )
    .await;
    assert_eq!(conflict.status, 409, "conflict body: {}", conflict.body);
    let conflict_json: Value = serde_json::from_str(&conflict.body).unwrap();
    assert_eq!(conflict_json["error"], "account_registry_changed");
    assert_eq!(conflict_json["ui_state"], "Conflit : rechargez l'aperçu");

    // 5. Recharger aperçu disable + appliquer -> readback_enabled == false
    let prev3 = raw_http(
        port,
        "POST",
        "/api/accounts/preview",
        &headers,
        Some(
            &json!({
                "connection_id": "account-pro",
                "machine_id": local_m,
                "action": "disable"
            })
            .to_string(),
        ),
    )
    .await;
    assert_eq!(prev3.status, 200);
    let prev3_id = serde_json::from_str::<Value>(&prev3.body).unwrap()["preview_id"]
        .as_str()
        .unwrap()
        .to_string();
    let apply3 = raw_http(
        port,
        "POST",
        "/api/accounts/apply",
        &headers,
        Some(&json!({ "preview_id": prev3_id }).to_string()),
    )
    .await;
    assert_eq!(apply3.status, 200);
    let apply3_json: Value = serde_json::from_str(&apply3.body).unwrap();
    assert_eq!(apply3_json["readback_enabled"], false);

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn spec310_ui_line_budget_respected() {
    let ui_lines = INDEX_HTML.lines().count()
        + STYLES_CSS.lines().count()
        + BOOTSTRAP_JS.lines().count()
        + GRAMMAIRE_JS.lines().count()
        + APP_JS.lines().count()
        + API_JS.lines().count()
        + VIEW_ACCOUNTS_JS.lines().count()
        + VIEW_ACTIVITY_JS.lines().count()
        + VIEW_MACHINES_JS.lines().count()
        + VIEW_PROJECT_IDENTITY_JS.lines().count()
        + VIEW_SETTINGS_JS.lines().count()
        + VIEW_USAGE_JS.lines().count();
    // Spec 361. Avant le panneau Réveils, les réglages occupaient 1 259 lignes
    // et la feuille de style 1 816. Une ligne inutilisée du panneau ne donne
    // pas de marge supplémentaire aux autres vues.
    let settings_delta = VIEW_SETTINGS_JS.lines().count().saturating_sub(1_259);
    let styles_delta = STYLES_CSS.lines().count().saturating_sub(1_816);
    let budget = 12_300 + settings_delta.min(145) + styles_delta.min(17);
    assert!(
        ui_lines <= budget,
        "budget UI dépassé : {ui_lines} lignes (max {budget}, dont au plus 145 lignes de réglages et 17 de styles pour les réveils)"
    );
}

#[tokio::test]
async fn spec413_incidents_console_routes_require_auth() {
    let dir = std::env::temp_dir().join(format!("bridget-inc-ui-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();
    let prefs = dir.join("prefs.json");
    let (port, _token, _state) =
        spawn_test_server(None, None, prefs, Duration::from_secs(60)).await;

    let r_get = raw_http(port, "GET", "/api/incidents", &[], None).await;
    assert_eq!(r_get.status, 401);
    let r_pause = raw_http(
        port,
        "POST",
        "/api/incidents/pause",
        &[],
        Some(r#"{"paused":true}"#),
    )
    .await;
    assert!(matches!(r_pause.status, 401 | 403));
    let r_act = raw_http(
        port,
        "POST",
        "/api/incidents/action",
        &[],
        Some(r#"{"incident_id":"inc-1","action":"dismiss"}"#),
    )
    .await;
    assert!(matches!(r_act.status, 401 | 403));
    assert!(VIEW_ACCOUNTS_JS.contains("incidentsPauseToggleBtn"));
    let _ = fs::remove_dir_all(&dir);
}

struct FakeActivityBackend {
    list_payload: Value,
    watermark_payload: Value,
    detail_graph_payload: Value,
    detail_task_standalone: Value,
    detail_task_in_graph: Value,
}

impl crate::console_activity::ActivityBackend for FakeActivityBackend {
    fn call_native(
        &self,
        request: bridget_transport::protocol::NativeDelegationRequest,
    ) -> Result<Value, crate::console_activity::BackendError> {
        use bridget_transport::protocol::NativeDelegationRequest as R;
        match request {
            R::ActivityList {
                watermark_only: true,
                ..
            } => Ok(self.watermark_payload.clone()),
            R::ActivityList {
                watermark_only: false,
                ..
            } => Ok(self.list_payload.clone()),
            R::ActivityDetail { kind, id } if kind == "graph" && id == "g-1" => {
                Ok(self.detail_graph_payload.clone())
            }
            R::ActivityDetail { kind, id }
                if kind == "task" && id == "11111111-1111-4111-8111-111111111111" =>
            {
                Ok(self.detail_task_standalone.clone())
            }
            R::ActivityDetail { kind, id }
                if kind == "task" && id == "22222222-2222-4222-8222-222222222222" =>
            {
                Ok(self.detail_task_in_graph.clone())
            }
            R::ActivityGraphCancel { graph_id } if graph_id == "g-1" => Ok(json!({
                "version": 1,
                "status": "ok",
                "graph_id": "g-1",
                "state": "cancelled",
                "cancelled_tasks": 1
            })),
            R::ActivityGraphCancel { graph_id } if graph_id == "g-done" => Ok(json!({
                "status": "refused",
                "code": "graph_not_active",
                "message": "Ce graphe est déjà terminé."
            })),
            _ => Ok(json!({
                "status": "refused",
                "code": "graph_not_found",
                "message": "Introuvable."
            })),
        }
    }

    fn cancel_standalone_task(
        &self,
        task_id: &str,
        _request_id: &str,
    ) -> Result<Value, crate::console_activity::BackendError> {
        Ok(json!({
            "status": "ok",
            "task": { "task_id": task_id },
            "state": "cancelling",
            "cancel_initiated": true
        }))
    }
}

#[tokio::test]
async fn spec319_activity_console_routes_auth_cancel_and_xss_guards() {
    let dir = temp_private_dir("spec319");
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let launch_token = uuid::Uuid::new_v4().simple().to_string();
    let backend = Arc::new(FakeActivityBackend {
        list_payload: json!({
            "version": 1,
            "status": "ok",
            "now": 1795871000,
            "watermark": { "token": "boot1:7", "active_graphs": 1, "active_tasks": 1 },
            "summary": { "active_graphs": 1, "active_tasks": 1, "total_active": 2, "returned": 1 },
            "items": [{ "kind": "graph", "id": "g-1", "title": "<script>alert(1)</script>", "state": "running", "is_active": true }]
        }),
        watermark_payload: json!({
            "version": 1,
            "status": "ok",
            "watermark": { "boot_nonce": "boot1", "generation": 7, "active_graphs": 1, "active_tasks": 1, "token": "boot1:7" }
        }),
        detail_graph_payload: json!({
            "version": 1,
            "status": "ok",
            "kind": "graph",
            "graph": { "graph_id": "g-1", "title": "<script>alert(1)</script>", "state": "running", "is_active": true, "steps": [], "timeline": [] }
        }),
        detail_task_standalone: json!({
            "version": 1,
            "status": "ok",
            "kind": "task",
            "task": { "task_id": "11111111-1111-4111-8111-111111111111", "state": "working", "graph_link": null }
        }),
        detail_task_in_graph: json!({
            "version": 1,
            "status": "ok",
            "kind": "task",
            "task": { "task_id": "22222222-2222-4222-8222-222222222222", "state": "working", "graph_link": { "graph_id": "g-1", "step_id": "dev" } }
        }),
    });
    let state = new_console_state(
        port,
        launch_token.clone(),
        None,
        None,
        dir.join("ui-prefs.json"),
        Duration::from_secs(300),
    )
    .with_activity_backend(backend);
    let router = build_console_router(state.clone());
    tokio::spawn(async move {
        let _ = axum::serve(listener, router).await;
    });

    // 1) Sans cookie ni jeton -> 401
    let unauth = raw_http(port, "GET", "/api/activity", &[], None).await;
    assert_eq!(unauth.status, 401);
    let unauth_wm = raw_http(port, "GET", "/api/activity/watermark", &[], None).await;
    assert_eq!(unauth_wm.status, 401);

    // Bootstrap session
    let boot = raw_http(port, "GET", &format!("/?token={launch_token}"), &[], None).await;
    assert_eq!(boot.status, 303);
    let cookie = boot
        .headers
        .get("set-cookie")
        .unwrap()
        .split(';')
        .next()
        .unwrap()
        .to_string();
    let origin = format!("http://127.0.0.1:{port}");
    let auth_get = [
        ("Cookie", cookie.as_str()),
        ("X-Bridget-Token", state.client_token_ref()),
    ];
    let auth_post = [
        ("Cookie", cookie.as_str()),
        ("X-Bridget-Token", state.client_token_ref()),
        ("Origin", origin.as_str()),
    ];

    // 2) Asset view + GET list / watermark / detail
    let js_res = raw_http(
        port,
        "GET",
        "/assets/views/activity.js",
        &[("Cookie", cookie.as_str())],
        None,
    )
    .await;
    assert_eq!(js_res.status, 200);
    assert!(js_res.body.contains("renderActivityView"));
    assert!(js_res.body.contains("esc("));

    let list_res = raw_http(port, "GET", "/api/activity?state=active", &auth_get, None).await;
    assert_eq!(list_res.status, 200);
    let list_json: Value = serde_json::from_str(&list_res.body).unwrap();
    assert_eq!(list_json["summary"]["total_active"], 2);

    let wm_res = raw_http(port, "GET", "/api/activity/watermark", &auth_get, None).await;
    assert_eq!(wm_res.status, 200);
    let wm_json: Value = serde_json::from_str(&wm_res.body).unwrap();
    assert_eq!(wm_json["watermark"]["token"], "boot1:7");

    let det_res = raw_http(
        port,
        "GET",
        "/api/activity/detail?kind=graph&id=g-1",
        &auth_get,
        None,
    )
    .await;
    assert_eq!(det_res.status, 200);

    // 3) Validation d'ID invalide -> 400
    let bad_det = raw_http(
        port,
        "GET",
        "/api/activity/detail?kind=graph&id=../etc",
        &auth_get,
        None,
    )
    .await;
    assert_eq!(bad_det.status, 400);

    // 4) POST /api/activity/cancel sans Origin / CSRF -> refusé (403)
    let no_origin = raw_http(
        port,
        "POST",
        "/api/activity/cancel",
        &auth_get,
        Some(&json!({"kind": "graph", "id": "g-1"}).to_string()),
    )
    .await;
    assert_eq!(no_origin.status, 403);

    // 5) Annulation graphe actif -> 200
    let cancel_g = raw_http(
        port,
        "POST",
        "/api/activity/cancel",
        &auth_post,
        Some(&json!({"kind": "graph", "id": "g-1"}).to_string()),
    )
    .await;
    assert_eq!(cancel_g.status, 200);

    // 6) Annulation graphe déjà terminal -> 409 graph_not_active
    let cancel_done = raw_http(
        port,
        "POST",
        "/api/activity/cancel",
        &auth_post,
        Some(&json!({"kind": "graph", "id": "g-done"}).to_string()),
    )
    .await;
    assert_eq!(cancel_done.status, 409);

    // 7) Annulation sous-tâche appartenant à un graphe -> 409 task_in_graph (P1-6)
    let cancel_sub = raw_http(
        port,
        "POST",
        "/api/activity/cancel",
        &auth_post,
        Some(&json!({"kind": "task", "id": "22222222-2222-4222-8222-222222222222"}).to_string()),
    )
    .await;
    assert_eq!(cancel_sub.status, 409);
    assert!(cancel_sub.body.contains("task_in_graph"));

    // 8) Annulation tâche unitaire -> 200 via DelegationCancel
    let cancel_t = raw_http(
        port,
        "POST",
        "/api/activity/cancel",
        &auth_post,
        Some(&json!({"kind": "task", "id": "11111111-1111-4111-8111-111111111111"}).to_string()),
    )
    .await;
    assert_eq!(cancel_t.status, 200);

    // 9) UUID non canonique sur kind=task -> 400
    let bad_uuid = raw_http(
        port,
        "POST",
        "/api/activity/cancel",
        &auth_post,
        Some(&json!({"kind": "task", "id": "not-a-uuid"}).to_string()),
    )
    .await;
    assert_eq!(bad_uuid.status, 400);

    // 10) Vérifier l'échappement XSS dans la modale d'annulation (app.js) et dans activity.js
    assert!(APP_JS.contains("<strong>${esc(title || id)}</strong>"));
    assert!(!VIEW_ACTIVITY_JS.contains("${g.title}"));

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn persistent_session_rehydrates_bookmark_safely_and_rejects_unpaired_or_cross_site() {
    let dir = std::env::temp_dir().join(format!(
        "bridget-console-persist-{}",
        uuid::Uuid::new_v4().simple()
    ));
    fs::create_dir_all(&dir).unwrap();
    fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).unwrap();
    let session_path = dir.join("console-session.json");
    let pairing_path = dir.join("console-pairing-token.json");
    let prefs_path = dir.join("ui-prefs.json");

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();

    // 1) Création puis rechargement identique (survit au redémarrage), puis rotation.
    let s1 = load_or_create_persistent_session(&session_path, port, false).unwrap();
    let s2 = load_or_create_persistent_session(&session_path, port, false).unwrap();
    assert_eq!(s1.session_id, s2.session_id);
    assert_eq!(s1.client_token, s2.client_token);

    let mut state = new_console_state(
        port,
        "initial-unused".into(),
        None,
        None,
        prefs_path,
        SESSION_TTL,
    );
    state.session_id = s1.session_id.clone();
    state.client_token = s1.client_token.clone();
    state.persistent = true;
    state.pairing_token_path = Some(pairing_path.clone());

    let app = build_console_router(state);
    let _srv = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    // 2) Navigateur non appairé sur /api/session -> 401 session_required.
    let unpaired = raw_http(port, "GET", "/api/session", &[], None).await;
    assert_eq!(unpaired.status, 401, "{}", unpaired.body);
    assert!(unpaired.body.contains("session_required"));

    // 3) Appairage via fichier jeton jetable (comme `bridget ui` sur service actif).
    let pair_tok = mint_pairing_token(&pairing_path, port).unwrap();
    let pair_resp = raw_http(port, "GET", &format!("/?token={pair_tok}"), &[], None).await;
    assert_eq!(pair_resp.status, 303);
    let set_cookie = pair_resp.headers.get("set-cookie").expect("cookie posé");
    assert!(set_cookie.contains("HttpOnly"));
    assert!(set_cookie.contains("SameSite=Strict"));
    assert!(set_cookie.contains("Max-Age=2592000"));
    let cookie_pair = set_cookie.split(';').next().unwrap().to_string();

    // Rejeu du même jeton jetable -> 401.
    let replay = raw_http(port, "GET", &format!("/?token={pair_tok}"), &[], None).await;
    assert_eq!(replay.status, 401);

    // 4) Requête cross-site (Sec-Fetch-Site: cross-site) -> 403 invalid_origin même avec cookie.
    let cross_site = raw_http(
        port,
        "GET",
        "/api/session",
        &[
            ("Cookie", cookie_pair.as_str()),
            ("Sec-Fetch-Site", "cross-site"),
        ],
        None,
    )
    .await;
    assert_eq!(cross_site.status, 403);
    assert!(cross_site.body.contains("invalid_origin"));

    // 5) Favori same-origin sur navigateur appairé -> 200 avec client_token, no-store, sans CORS.
    let bookmark = raw_http(
        port,
        "GET",
        "/api/session",
        &[
            ("Cookie", cookie_pair.as_str()),
            ("Sec-Fetch-Site", "same-origin"),
        ],
        None,
    )
    .await;
    assert_eq!(bookmark.status, 200, "{}", bookmark.body);
    assert!(!bookmark.headers.contains_key("access-control-allow-origin"));
    assert_eq!(
        bookmark.headers.get("cache-control").map(String::as_str),
        Some("no-store")
    );
    let body: Value = serde_json::from_str(&bookmark.body).unwrap();
    assert_eq!(body["client_token"], s1.client_token);
    assert_eq!(body["persistent"], true);

    // 6) Rotation révoque la session précédente.
    let s3 = load_or_create_persistent_session(&session_path, port, true).unwrap();
    assert_ne!(s3.session_id, s1.session_id);
    assert_ne!(s3.client_token, s1.client_token);

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn spec405_activity_card_deeplink_and_drawer_mode() {
    let dir = std::env::temp_dir().join(format!(
        "bridget-console-card-drawer-{}",
        uuid::Uuid::new_v4().simple()
    ));
    let _ = fs::create_dir_all(&dir);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let launch_token = "tok-drawer-405".to_string();

    struct CardBackend;
    impl crate::console_activity::ActivityBackend for CardBackend {
        fn call_native(
            &self,
            request: bridget_transport::protocol::NativeDelegationRequest,
        ) -> Result<Value, crate::console_activity::BackendError> {
            use bridget_transport::protocol::NativeDelegationRequest as R;
            match request {
                R::ActivityDetail { kind, id }
                    if matches!(kind.as_str(), "auto" | "graph")
                        && id.starts_with("graph-389dcd07") =>
                {
                    Ok(json!({
                        "version": 1,
                        "status": "ok",
                        "kind": "graph",
                        "resolved_id": "graph-389dcd07aaaaaaaaaaaaaaaaaaaaaaaa",
                        "graph": {
                            "graph_id": "graph-389dcd07aaaaaaaaaaaaaaaaaaaaaaaa",
                            "title": "Perf Lot 9",
                            "state": "running",
                            "is_active": true,
                            "project": "73.parix",
                            "created_at": 1796100000,
                            "counts": { "total": 2, "completed": 1, "running": 1 },
                            "usage": { "total_tokens": 12000, "estimated_cost_usd": 0.04 },
                            "steps": [
                                { "step_id": "step_a", "state": "completed", "engine": "codex", "machine_id": "cartae" },
                                {
                                    "step_id": "step_b",
                                    "state": "running",
                                    "engine": "codex",
                                    "model": "gpt-6.2-sol",
                                    "machine_id": "cartae",
                                    "convergence": {
                                        "current_iteration": 2,
                                        "total_max_iterations": 3,
                                        "phase": "verifying",
                                        "iterations": [{ "iteration": 1, "gate_passed": true, "verdict": "revise" }]
                                    }
                                }
                            ]
                        }
                    }))
                }
                R::ActivityDetail { id, .. } if id == "graph-ambig000" => Ok(json!({
                    "version": 1,
                    "status": "refused",
                    "code": "ambiguous_prefix",
                    "message": "Préfixe ambigu",
                    "candidates": ["graph-ambig0001", "graph-ambig0002"]
                })),
                _ => Ok(
                    json!({ "status": "refused", "code": "graph_not_found", "message": "Introuvable" }),
                ),
            }
        }
        fn cancel_standalone_task(
            &self,
            _task_id: &str,
            _request_id: &str,
        ) -> Result<Value, crate::console_activity::BackendError> {
            Ok(json!({"status": "ok"}))
        }
    }

    let state = new_console_state(
        port,
        launch_token.clone(),
        None,
        None,
        dir.join("ui-prefs.json"),
        Duration::from_secs(300),
    )
    .with_activity_backend(Arc::new(CardBackend));
    let router = build_console_router(state.clone());
    tokio::spawn(async move {
        let _ = axum::serve(listener, router).await;
    });

    // 1) Bootstrap avec deep-link + embed=drawer + theme=dark -> 303 préserve tous les paramètres.
    let boot = raw_http(
        port,
        "GET",
        &format!("/?token={launch_token}&graph=graph-389dcd07&embed=drawer&theme=dark"),
        &[],
        None,
    )
    .await;
    assert_eq!(boot.status, 303, "{}", boot.body);
    let loc = boot.headers.get("location").expect("Location header");
    assert!(loc.contains("view=activity"), "loc={loc}");
    assert!(loc.contains("graph=graph-389dcd07"), "loc={loc}");
    assert!(loc.contains("embed=drawer"), "loc={loc}");
    assert!(loc.contains("theme=dark"), "loc={loc}");
    let cookie = boot
        .headers
        .get("set-cookie")
        .unwrap()
        .split(';')
        .next()
        .unwrap()
        .to_string();

    // 2) HTML embarqué : data-embed="drawer", data-theme-pref="dark" et chemins relatifs.
    let page = raw_http(
        port,
        "GET",
        "/?view=activity&graph=graph-389dcd07&embed=drawer&theme=dark",
        &[("Cookie", cookie.as_str())],
        None,
    )
    .await;
    assert_eq!(page.status, 200);
    assert!(page.body.contains(r#"data-embed="drawer""#));
    assert!(page.body.contains(r#"data-theme-pref="dark""#));
    assert!(page.body.contains("./assets/app.js"));

    // 3) GET /api/activity/card?ref=graph-389dcd07 -> carte compacte avec console_url & active_step.
    let auth_get = [
        ("Cookie", cookie.as_str()),
        ("X-Bridget-Token", state.client_token_ref()),
    ];
    let card_res = raw_http(
        port,
        "GET",
        "/api/activity/card?ref=graph-389dcd07",
        &auth_get,
        None,
    )
    .await;
    assert_eq!(card_res.status, 200, "{}", card_res.body);
    let card: Value = serde_json::from_str(&card_res.body).unwrap();
    assert_eq!(card["kind"], "graph");
    assert_eq!(card["id"], "graph-389dcd07aaaaaaaaaaaaaaaaaaaaaaaa");
    assert_eq!(card["short_id"], "graph-389dcd07");
    assert_eq!(card["title"], "Perf Lot 9");
    assert_eq!(card["active_step"]["step_id"], "step_b");
    assert_eq!(card["active_step"]["iteration"], 2);
    assert_eq!(card["active_step"]["last_gate_passed"], true);
    assert_eq!(
        card["console_url"],
        format!(
            "http://127.0.0.1:{port}/?view=activity&graph=graph-389dcd07aaaaaaaaaaaaaaaaaaaaaaaa"
        )
    );
    assert_eq!(
        card["drawer_url"],
        format!(
            "http://127.0.0.1:{port}/?view=activity&graph=graph-389dcd07aaaaaaaaaaaaaaaaaaaaaaaa&embed=drawer"
        )
    );

    // 4) Préfixe ambigu -> 409 Conflict.
    let ambig = raw_http(
        port,
        "GET",
        "/api/activity/card?ref=graph-ambig000",
        &auth_get,
        None,
    )
    .await;
    assert_eq!(ambig.status, 409, "{}", ambig.body);
    assert!(ambig.body.contains("ambiguous_prefix"));

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn spec322_console_routes_require_auth_and_ui_exposes_controls() {
    assert!(INDEX_HTML.contains("id=\"resetUiPrefsBtn\""));
    assert!(APP_JS.contains("bridget_console_prefs_v1"));
    assert!(APP_JS.contains("resetBrowserUiPrefs"));
    assert!(APP_JS.contains("/api/machines/tailscale-peers"));
    assert!(APP_JS.contains("/api/machines/preflight"));
    assert!(APP_JS.contains("/api/machines/add/preview"));
    assert!(APP_JS.contains("/api/machines/add/apply"));
    assert!(APP_JS.contains("/api/machines/install-worker"));
    assert!(APP_JS.contains("/api/machines/vault"));
    assert!(APP_JS.contains("/api/registry/reload"));
    assert!(APP_JS.contains("addSrvTsPeers"));
    assert!(APP_JS.contains("addSrvDedUser"));
    assert!(VIEW_MACHINES_JS.contains("reloadRegistryBtn"));
    assert!(VIEW_MACHINES_JS.contains("data-vault-action"));
    assert!(VIEW_MACHINES_JS.contains("data-install-worker"));
    assert!(VIEW_SETTINGS_JS.contains("saveDiskMaintBtn"));
    assert!(VIEW_SETTINGS_JS.contains("runDiskMaintBtn"));
    assert!(APP_JS.contains("/api/maintenance/status"));
    assert!(APP_JS.contains("/api/maintenance/config"));
    assert!(APP_JS.contains("/api/maintenance/run"));

    let dir = std::env::temp_dir().join(format!("bridget-c322-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();
    let prefs = dir.join("ui-prefs.json");
    let state = new_console_state(
        0,
        "tok322".into(),
        None,
        None,
        prefs,
        Duration::from_secs(60),
    );
    let app = build_console_router(state.clone());
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });

    for get_path in ["/api/machines/tailscale-peers", "/api/maintenance/status"] {
        let get_res = raw_http(port, "GET", get_path, &[], None).await;
        assert!(
            get_res.status == 401 || get_res.status == 403,
            "route {get_path} doit exiger l'authentification privée (reçu {})",
            get_res.status
        );
    }

    for (path, body) in [
        ("/api/machines/preflight", r#"{"ssh_target":"vps"}"#),
        (
            "/api/machines/add/preview",
            r#"{"machine_id":"vps","mode":"dedicated"}"#,
        ),
        (
            "/api/machines/add/apply",
            r#"{"machine_id":"vps","mode":"dedicated"}"#,
        ),
        ("/api/machines/install-worker", r#"{"machine_id":"vps"}"#),
        (
            "/api/machines/vault",
            r#"{"machine_id":"vps","action":"status"}"#,
        ),
        ("/api/registry/reload", r#"{}"#),
        ("/api/maintenance/config", r#"{"enabled":true}"#),
        ("/api/maintenance/run", r#"{}"#),
    ] {
        let res = raw_http(
            port,
            "POST",
            path,
            &[("Content-Type", "application/json")],
            Some(body),
        )
        .await;
        assert!(
            res.status == 401 || res.status == 403,
            "route {path} doit exiger l'authentification privée (reçu {})",
            res.status
        );
    }

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn spec412_modele_b_backend_features_and_routes() {
    // 1) Nettoyage des titres d'activité (sans LLM, déterministe).
    assert_eq!(
        crate::console_activity::clean_activity_title(
            "Tu es un expert Rust senior. Auditer les timeouts du worker sur macbook-m1\nContraintes : aucune."
        ),
        "Auditer les timeouts du worker sur macbook-m1"
    );
    assert_eq!(
        crate::console_activity::clean_activity_title(
            "You are a staff engineer. **Refactor** cache eviction policy."
        ),
        "Refactor cache eviction policy."
    );
    assert_eq!(
        crate::console_activity::clean_activity_title("Perf Lot 9"),
        "Perf Lot 9"
    );

    // 2) Verdict Marge / Surplus (headroom) déterministe.
    let now = 1_800_000_000i64;
    let sub = crate::usage_quotas::SubscriptionQuota {
        id: "agy-main".into(),
        engine: "antigravity".into(),
        provider_label: "Antigravity".into(),
        account_label: "perso@example.com".into(),
        account_email: Some("perso@example.com".into()),
        account_id: None,
        plan_type: Some("AI Pro".into()),
        machine_id: "monordinateur".into(),
        machines: vec!["monordinateur".into()],
        connection_ids: vec!["agy".into()],
        source_state: "live_probe".into(),
        source_label: "live".into(),
        logged_in: Some(true),
        credits_balance: None,
        credits_unlimited: false,
        windows: vec![crate::usage_quotas::QuotaWindow {
            pool: None,
            label: "7j".into(),
            window: "weekly".into(),
            remaining_percent: Some(78),
            used_percent: Some(22),
            resets_at: Some(now + 2 * 86400),
            status: "ok".into(),
            delta_1h: None,
            own_used_percent: None,
            observed_at: Some(now),
        }],
        observed_at: Some(now),
        detail: None,
        manual_resets_available: None,
        manual_reset_expirations: Vec::new(),
    };
    let policy = crate::usage_quotas::HeadroomPolicy {
        batch_allowed: true,
        steer_on_deplete: true,
        last_verdict: None,
        updated_at: now,
    };
    let empty = crate::usage_quotas::compute_headroom_verdict(&[], &policy, now);
    assert_eq!(empty.verdict, "unknown");
    assert!(!empty.can_run_heavy_batch);
    // Un compte déconnecté, même à 100 %, ne donne jamais le feu vert.
    let mut gone = sub.clone();
    gone.engine = "codex".into();
    gone.source_state = "inactive_cached".into();
    gone.logged_in = Some(false);
    gone.windows[0].remaining_percent = Some(100);
    gone.windows[0].used_percent = Some(0);
    let only_gone =
        crate::usage_quotas::compute_headroom_verdict(std::slice::from_ref(&gone), &policy, now);
    assert_eq!(only_gone.verdict, "unknown");
    assert!(!only_gone.can_run_heavy_batch);
    let verdict = crate::usage_quotas::compute_headroom_verdict(&[gone, sub], &policy, now);
    assert!(
        verdict
            .summary_fr
            .contains("78 % restants sur Antigravity · perso@example.com"),
        "{}",
        verdict.summary_fr
    );
    assert_eq!(verdict.verdict, "go");
    assert!(verdict.can_run_heavy_batch);
    assert_eq!(verdict.opportunities.len(), 1);
    assert!(verdict.opportunities[0].lag_points >= 40);

    // 3) Routes authentifiées : ui-prefs lang, actions/snooze, usage/headroom-policy, usage/steer-notify.
    let dir = temp_private_dir("spec412");
    let prefs = dir.join("ui-prefs.json");
    let reg = dir.join("agents.json");
    write_private_registry(&reg, false);
    let (port, launch_token, _) =
        spawn_test_server(Some(reg.clone()), Some(reg), prefs.clone(), SESSION_TTL).await;

    for (method, path, body) in [
        ("GET", "/api/actions/snooze", None),
        (
            "POST",
            "/api/actions/snooze",
            Some(r#"{"key":"k1","hours":24}"#),
        ),
        (
            "POST",
            "/api/usage/headroom-policy",
            Some(r#"{"allow_background_on_surplus":true}"#),
        ),
        (
            "POST",
            "/api/usage/steer-notify",
            Some(r#"{"dry_run":true}"#),
        ),
    ] {
        let r = raw_http(port, method, path, &[], body).await;
        assert!(
            r.status == 401 || r.status == 403,
            "{method} {path} -> {}",
            r.status
        );
    }

    let (cookie, token) = bootstrap_session(port, &launch_token).await;
    let origin = format!("http://127.0.0.1:{port}");
    let auth_post = [
        ("Origin", origin.as_str()),
        ("Cookie", cookie.as_str()),
        ("x-bridget-token", token.as_str()),
    ];
    let auth_get = [
        ("Cookie", cookie.as_str()),
        ("x-bridget-token", token.as_str()),
    ];

    let lang_res = raw_http(
        port,
        "POST",
        "/api/ui-prefs",
        &auth_post,
        Some(r#"{"lang":"en"}"#),
    )
    .await;
    assert_eq!(lang_res.status, 200, "{}", lang_res.body);
    assert!(lang_res.body.contains(r#""lang":"en""#));
    let html_res = raw_http(port, "GET", "/", &[("Cookie", cookie.as_str())], None).await;
    assert_eq!(html_res.status, 200);
    assert!(html_res.body.contains(r#"lang="en""#));

    let snz = raw_http(
        port,
        "POST",
        "/api/actions/snooze",
        &auth_post,
        Some(r#"{"key":"alert-kc-m1","hours":24}"#),
    )
    .await;
    assert_eq!(snz.status, 200, "{}", snz.body);
    let snz_get = raw_http(port, "GET", "/api/actions/snooze", &auth_get, None).await;
    assert_eq!(snz_get.status, 200);
    assert!(snz_get.body.contains("alert-kc-m1"));
    let snz_clr = raw_http(
        port,
        "POST",
        "/api/actions/snooze",
        &auth_post,
        Some(r#"{"key":"alert-kc-m1","hours":0}"#),
    )
    .await;
    assert_eq!(snz_clr.status, 200);
    let snz_get2 = raw_http(port, "GET", "/api/actions/snooze", &auth_get, None).await;
    assert!(!snz_get2.body.contains("alert-kc-m1"));

    let dry = raw_http(
        port,
        "POST",
        "/api/usage/steer-notify",
        &auth_post,
        Some(r#"{"dry_run":true}"#),
    )
    .await;
    assert_eq!(dry.status, 200, "{}", dry.body);
    assert!(dry.body.contains(r#""status":"dry_run""#));

    // 4) Disposition persistée de la carte flotte (/api/machines/layout).
    let lay_unauth = raw_http(port, "GET", "/api/machines/layout", &[], None).await;
    assert!(lay_unauth.status == 401 || lay_unauth.status == 403);
    let lay_empty = raw_http(port, "GET", "/api/machines/layout", &auth_get, None).await;
    assert_eq!(lay_empty.status, 200);
    assert!(
        lay_empty.body.contains(r#""positions":{}"#),
        "{}",
        lay_empty.body
    );
    let lay_save = raw_http(
        port,
        "POST",
        "/api/machines/layout",
        &auth_post,
        Some(r#"{"preset":"horizontal","canvas_height":540,"viewport":{"x":42.5,"y":-18.0,"zoom":1.25},"positions":{"cartae":{"x":-115,"y":-37},"monordinateur":{"x":220,"y":80}}}"#),
    )
    .await;
    assert_eq!(lay_save.status, 200, "{}", lay_save.body);
    let lay_read = raw_http(port, "GET", "/api/machines/layout", &auth_get, None).await;
    assert_eq!(lay_read.status, 200);
    assert!(
        lay_read.body.contains(r#""preset":"horizontal""#),
        "{}",
        lay_read.body
    );
    assert!(
        lay_read.body.contains(r#""canvas_height":540"#),
        "{}",
        lay_read.body
    );
    assert!(
        lay_read.body.contains(r#""zoom":1.25"#),
        "{}",
        lay_read.body
    );
    assert!(
        lay_read.body.contains(r#""cartae":{"x":-115.0,"y":-37.0}"#),
        "{}",
        lay_read.body
    );
    let lay_bad = raw_http(
        port,
        "POST",
        "/api/machines/layout",
        &auth_post,
        Some(r#"{"preset":"unknown_mode","positions":{}}"#),
    )
    .await;
    assert_eq!(lay_bad.status, 400, "{}", lay_bad.body);
    let lay_reset = raw_http(
        port,
        "POST",
        "/api/machines/layout",
        &auth_post,
        Some(r#"{"positions":{}}"#),
    )
    .await;
    assert_eq!(lay_reset.status, 200);
    let lay_after = raw_http(port, "GET", "/api/machines/layout", &auth_get, None).await;
    assert!(
        lay_after.body.contains(r#""positions":{}"#),
        "{}",
        lay_after.body
    );

    // 5) Pré-vol SSH sans utilisateur refusé explicitement (jamais de fallback silencieux sur "moi").
    let pf_no_user = raw_http(
        port,
        "POST",
        "/api/machines/preflight",
        &auth_post,
        Some(r#"{"ssh_target":"serveur-test","hostname":"100.68.151.98","user":""}"#),
    )
    .await;
    assert_eq!(pf_no_user.status, 400, "{}", pf_no_user.body);
    assert!(
        pf_no_user.body.contains("ssh_user_required"),
        "{}",
        pf_no_user.body
    );

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn spec323_api_status_exposes_kairn_configured_and_taxonomy() {
    let dir = temp_private_dir("spec323-kairn-status");
    let prefs = dir.join("ui-prefs.json");
    let reg = dir.join("agents.json");
    write_private_registry(&reg, false);
    let (port, launch_token, _) =
        spawn_test_server(Some(reg.clone()), Some(reg), prefs, SESSION_TTL).await;
    let (cookie, token) = bootstrap_session(port, &launch_token).await;
    let status = raw_http(
        port,
        "GET",
        "/api/status",
        &[
            ("Cookie", cookie.as_str()),
            ("x-bridget-token", token.as_str()),
        ],
        None,
    )
    .await;
    assert_eq!(status.status, 200, "{}", status.body);
    let parsed: serde_json::Value = serde_json::from_str(&status.body).expect("JSON /api/status");
    assert!(
        parsed
            .get("kairn_configured")
            .and_then(|v| v.as_bool())
            .is_some(),
        "champ kairn_configured manquant : {}",
        status.body
    );
    let taxo_status = parsed
        .pointer("/kairn_taxonomy/status")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    assert!(
        matches!(taxo_status, "disabled" | "unavailable" | "ready" | "stale"),
        "statut kairn_taxonomy inattendu : {}",
        status.body
    );
    assert!(
        parsed
            .pointer("/kairn_bridge/presence_state")
            .and_then(|v| v.as_str())
            .is_some(),
        "kairn_bridge manquant dans /api/status : {}",
        status.body
    );

    // Spec 324 : /api/kairn/costs exige l'authentification privee et renvoie 200 avec session.
    let costs_unauth = raw_http(port, "GET", "/api/kairn/costs", &[], None).await;
    assert!(
        costs_unauth.status == 401 || costs_unauth.status == 403,
        "/api/kairn/costs sans auth -> {}",
        costs_unauth.status
    );
    let costs = raw_http(
        port,
        "GET",
        "/api/kairn/costs?window_days=30",
        &[
            ("Cookie", cookie.as_str()),
            ("x-bridget-token", token.as_str()),
        ],
        None,
    )
    .await;
    assert_eq!(costs.status, 200, "{}", costs.body);
    let costs_json: serde_json::Value =
        serde_json::from_str(&costs.body).expect("JSON /api/kairn/costs");
    assert_eq!(costs_json["window_days"], 30);
    assert!(costs_json["items"].is_array());
    assert!(costs_json.pointer("/bridge/presence_state").is_some());
    assert!(!costs.body.contains("rdm_"), "aucun jeton ne doit fuiter");

    // Spec 324 : /api/settings expose kairn_bridge sans jeton.
    let settings = raw_http(
        port,
        "GET",
        "/api/settings",
        &[
            ("Cookie", cookie.as_str()),
            ("x-bridget-token", token.as_str()),
        ],
        None,
    )
    .await;
    assert_eq!(settings.status, 200, "{}", settings.body);
    let settings_json: serde_json::Value =
        serde_json::from_str(&settings.body).expect("JSON /api/settings");
    assert!(
        settings_json
            .pointer("/kairn_bridge/presence_state")
            .is_some()
    );
    assert!(
        settings_json
            .pointer("/kairn_bridge/config_source")
            .is_some()
    );
    assert!(
        settings_json
            .pointer("/kairn_bridge/has_saved_token")
            .is_some()
    );
    assert!(
        !settings.body.contains("rdm_"),
        "aucun jeton ne doit fuiter"
    );

    // Spec 324 Lot 4 : routes POST /api/settings/kairn* exigent auth + CSRF et actifs UI presents.
    for (path, body) in [
        (
            "/api/settings/kairn",
            r#"{"base_url":"https://roadmap.cartae.app","token":"rdm_x"}"#,
        ),
        (
            "/api/settings/kairn/test",
            r#"{"base_url":"https://roadmap.cartae.app"}"#,
        ),
        ("/api/settings/kairn/unlink", r#"{}"#),
    ] {
        let unauth = raw_http(port, "POST", path, &[], Some(body)).await;
        assert!(
            unauth.status == 401 || unauth.status == 403,
            "{path} sans auth -> {}",
            unauth.status
        );
    }
    assert!(APP_JS.contains("/api/settings/kairn"));
    assert!(APP_JS.contains("/api/settings/kairn/test"));
    assert!(APP_JS.contains("/api/settings/kairn/unlink"));
    assert!(VIEW_SETTINGS_JS.contains("kairnLinkCard"));
    assert!(VIEW_SETTINGS_JS.contains("kairnSaveBtn"));
    assert!(VIEW_SETTINGS_JS.contains("kairnTestBtn"));
    assert!(VIEW_SETTINGS_JS.contains("kairnUnlinkBtn"));

    // Spec 325 : /api/usage/analytics exige auth et renvoie 200 JSON.
    let an_unauth = raw_http(
        port,
        "GET",
        "/api/usage/analytics?window_days=30",
        &[],
        None,
    )
    .await;
    assert!(an_unauth.status == 401 || an_unauth.status == 403);
    let an = raw_http(
        port,
        "GET",
        "/api/usage/analytics?window_days=30",
        &[
            ("Cookie", cookie.as_str()),
            ("x-bridget-token", token.as_str()),
        ],
        None,
    )
    .await;
    assert_eq!(an.status, 200, "{}", an.body);
    let an_json: serde_json::Value =
        serde_json::from_str(&an.body).expect("JSON /api/usage/analytics");
    assert_eq!(an_json["window_days"], 30);
    assert!(an_json["by_roadmap_item"].is_array());
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn spec450_trusted_sso_origin_rehydrates_session_and_rejects_unauthenticated() {
    let dir = std::env::temp_dir().join(format!("bridget-sso-ui-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).unwrap();
    }
    let reg = dir.join("agents.json");
    fs::write(&reg, r#"{"agents":{},"routing_policy":{"version":2,"revision":1,"enabled":true,"connections":[],"model_catalog":{},"machine_policies":{}}}"#).unwrap();

    // 1) Sans --trusted-sso-origin (mode local par defaut), les en-tetes X-Authenticated-* sont ignores.
    let listener_local = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port_local = listener_local.local_addr().unwrap().port();
    let state_local = new_console_state(
        port_local,
        "launch-local".into(),
        Some(reg.clone()),
        Some(reg.clone()),
        dir.join("prefs-local.json"),
        Duration::from_secs(300),
    );
    tokio::spawn(async move {
        let _ = axum::serve(listener_local, build_console_router(state_local)).await;
    });
    let spoof = raw_http(
        port_local,
        "GET",
        "/api/session",
        &[
            ("x-authenticated-user", "francois"),
            ("x-authenticated-sub", "sub-1"),
            ("sec-fetch-site", "same-origin"),
        ],
        None,
    )
    .await;
    assert_eq!(
        spoof.status, 401,
        "sans trusted_sso_origin, SSO doit etre refuse"
    );

    // 2) Avec --trusted-sso-origin https://bridget.cartae.app, un client SSO authentifie
    //    recupere son client_token et peut executer une mutation avec Origin=https://bridget.cartae.app.
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port_sso = listener.local_addr().unwrap().port();
    let state = new_console_state(
        port_sso,
        "launch-sso".into(),
        Some(reg.clone()),
        Some(reg.clone()),
        dir.join("prefs-sso.json"),
        Duration::from_secs(300),
    )
    .with_trusted_sso_origin("https://bridget.cartae.app");
    tokio::spawn(async move {
        let _ = axum::serve(listener, build_console_router(state)).await;
    });

    let unauth = raw_http(port_sso, "GET", "/api/session", &[], None).await;
    assert_eq!(unauth.status, 401, "sans en-tetes SSO ni cookie -> 401");

    let sso_sess = raw_http(
        port_sso,
        "GET",
        "/api/session",
        &[
            ("x-authenticated-user", "francois"),
            ("x-authenticated-sub", "sub-francois"),
            ("sec-fetch-site", "same-origin"),
        ],
        None,
    )
    .await;
    assert_eq!(sso_sess.status, 200, "{}", sso_sess.body);
    let sess_json: Value = serde_json::from_str(&sso_sess.body).unwrap();
    let ctok = sess_json["client_token"].as_str().unwrap().to_string();

    // Sans x-bridget-token -> 401 meme avec SSO.
    let no_tok = raw_http(
        port_sso,
        "GET",
        "/api/settings",
        &[
            ("x-authenticated-user", "francois"),
            ("x-authenticated-sub", "sub-francois"),
        ],
        None,
    )
    .await;
    assert_eq!(no_tok.status, 401);

    // Avec SSO + x-bridget-token -> 200 OK.
    let ok_get = raw_http(
        port_sso,
        "GET",
        "/api/settings",
        &[
            ("x-authenticated-user", "francois"),
            ("x-authenticated-sub", "sub-francois"),
            ("x-bridget-token", ctok.as_str()),
        ],
        None,
    )
    .await;
    assert_eq!(ok_get.status, 200, "{}", ok_get.body);

    // Mutation avec Origin etranger -> 403 ; avec Origin https://bridget.cartae.app -> 200.
    let bad_orig = raw_http(
        port_sso,
        "POST",
        "/api/ui-prefs",
        &[
            ("x-authenticated-user", "francois"),
            ("x-authenticated-sub", "sub-francois"),
            ("x-bridget-token", ctok.as_str()),
            ("origin", "https://evil.example"),
        ],
        Some(r#"{"theme":"dark"}"#),
    )
    .await;
    assert_eq!(bad_orig.status, 403);

    let ok_orig = raw_http(
        port_sso,
        "POST",
        "/api/ui-prefs",
        &[
            ("x-authenticated-user", "francois"),
            ("x-authenticated-sub", "sub-francois"),
            ("x-bridget-token", ctok.as_str()),
            ("origin", "https://bridget.cartae.app"),
        ],
        Some(r#"{"theme":"dark"}"#),
    )
    .await;
    assert_eq!(ok_orig.status, 200, "{}", ok_orig.body);

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn spec326_settings_and_project_identity_have_zero_inline_styles_and_zero_rest_counters() {
    assert!(
        !VIEW_SETTINGS_JS.contains("style=\""),
        "VIEW_SETTINGS_JS ne doit contenir aucun attribut style inline"
    );
    assert!(
        !VIEW_PROJECT_IDENTITY_JS.contains("style=\""),
        "VIEW_PROJECT_IDENTITY_JS ne doit contenir aucun attribut style inline"
    );
    for id in ["countFleet", "countActivity", "countUsage", "countActions"] {
        let needle = format!("class=\"nav-count hidden\" id=\"{id}\"></span>");
        assert!(
            INDEX_HTML.contains(&needle),
            "le compteur {id} doit etre masque et vide au repos dans index.html"
        );
    }
}

#[tokio::test]
async fn wake361_console_refuse_lecture_et_modification_sans_autorisation() {
    let dir = temp_private_dir("wake361");
    let (port, _, state) = spawn_test_server(None, None, dir.join("prefs.json"), SESSION_TTL).await;
    let path = "/api/settings/wakes";
    let cookie = format!("bridget_console_sid_{port}={}", state.session_id);
    let origin = format!("http://127.0.0.1:{port}");
    let session = ("cookie", cookie.as_str());
    let token = ("x-bridget-token", state.client_token.as_str());
    let valid_origin = ("origin", origin.as_str());
    // Une sélection vide ne peut jamais atteindre le service de production,
    // même en cas de régression du contrôle HTTP.
    let body = Some(r#"{"schedule_ids":[],"operation":"permanent"}"#);
    for headers in [vec![], vec![session], vec![token]] {
        let read = raw_http(port, "GET", path, &headers, None).await;
        assert!(matches!(read.status, 401 | 403));
        let mut write = headers;
        write.push(valid_origin);
        let denied = raw_http(port, "POST", path, &write, body).await;
        assert!(matches!(denied.status, 401 | 403));
    }
    for headers in [
        vec![session, token],
        vec![session, token, ("origin", "https://exemple.invalid")],
    ] {
        let denied = raw_http(port, "POST", path, &headers, body).await;
        assert_eq!(denied.status, 403);
        assert!(denied.body.contains("invalid_origin"));
    }
    let empty = raw_http(port, "POST", path, &[session, token, valid_origin], body).await;
    assert_eq!(empty.status, 400);
    assert!(empty.body.contains("invalid_request"));
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn spec326_instance_settings_and_introspection_routes_require_auth_and_roundtrip() {
    let dir = temp_private_dir("spec326");
    let prefs = dir.join("ui-prefs.json");
    let reg = dir.join("agents.json");
    write_private_registry(&reg, true);

    let (port, launch_token, state) =
        spawn_test_server(Some(reg.clone()), Some(reg), prefs, Duration::from_secs(60)).await;

    // 1. Toute route Spec 326 sans authentification renvoie 401/403.
    for (method, path, body) in [
        ("GET", "/api/settings/instance", None),
        (
            "POST",
            "/api/settings/instance",
            Some(r#"{"section":"appearance","scope":"global","patch":{}}"#),
        ),
        ("GET", "/api/introspection/24h", None),
        ("POST", "/api/introspection/run", Some("{}")),
        (
            "POST",
            "/api/introspection/action",
            Some(r#"{"suggestion_id":"s1","action":"ignore"}"#),
        ),
    ] {
        let r = raw_http(port, method, path, &[], body).await;
        assert!(
            matches!(r.status, 401 | 403),
            "{method} {path} sans auth a renvoye {}",
            r.status
        );
    }

    // 2. Asset project_identity.js servi proprement.
    let asset = raw_http(port, "GET", "/assets/views/project_identity.js", &[], None).await;
    assert_eq!(asset.status, 200);
    assert!(asset.body.contains("renderEntityBadge"));

    // 3. Echange du jeton de lancement puis lecture initiale (defauts neutres).
    let boot = raw_http(port, "GET", &format!("/?token={launch_token}"), &[], None).await;
    assert_eq!(boot.status, 303);
    let cookie = format!("bridget_console_sid_{port}={}", state.session_id);
    let origin = format!("http://127.0.0.1:{port}");
    let auth_get = [
        ("cookie", cookie.as_str()),
        ("x-bridget-token", state.client_token.as_str()),
    ];
    let auth_post = [
        ("cookie", cookie.as_str()),
        ("x-bridget-token", state.client_token.as_str()),
        ("origin", origin.as_str()),
    ];

    let g0 = raw_http(port, "GET", "/api/settings/instance", &auth_get, None).await;
    assert_eq!(g0.status, 200, "{}", g0.body);
    let j0: Value = serde_json::from_str(&g0.body).unwrap();
    assert_eq!(j0["exists_on_disk"], false);
    assert_eq!(
        j0["resolved_global"]["effective"]["default_resume_on_limit"],
        false
    );

    // 4. Sauvegarde identite visuelle + surcharge projet parix + reset cle individuelle.
    let p_app = raw_http(
        port,
        "POST",
        "/api/settings/instance",
        &auth_post,
        Some(
            &json!({
                "section": "appearance",
                "scope": "global",
                "patch": {
                    "console_accent_color": "emerald",
                    "project_identities": {
                        "parix": { "color": "amber", "icon": "cube", "label": "Parix 3D" }
                    }
                }
            })
            .to_string(),
        ),
    )
    .await;
    assert_eq!(p_app.status, 200, "{}", p_app.body);

    let p_proj = raw_http(
        port,
        "POST",
        "/api/settings/instance",
        &auth_post,
        Some(
            &json!({
                "section": "quotas_cache",
                "scope": "project:parix",
                "patch": {
                    "default_producer_class": "S"
                }
            })
            .to_string(),
        ),
    )
    .await;
    assert_eq!(p_proj.status, 200, "{}", p_proj.body);
    let j_proj: Value = serde_json::from_str(&p_proj.body).unwrap();
    assert_eq!(j_proj["exists_on_disk"], true);
    assert_eq!(
        j_proj["resolved_projects"]["parix"]["effective"]["default_producer_class"],
        "S"
    );
    assert_eq!(
        j_proj["resolved_projects"]["parix"]["sources"]["default_producer_class"],
        "project"
    );

    let p_rst = raw_http(
        port,
        "POST",
        "/api/settings/instance",
        &auth_post,
        Some(
            &json!({
                "section": "quotas_cache",
                "scope": "project:parix",
                "patch": {},
                "reset_keys": ["default_producer_class"]
            })
            .to_string(),
        ),
    )
    .await;
    assert_eq!(p_rst.status, 200, "{}", p_rst.body);
    let j_rst: Value = serde_json::from_str(&p_rst.body).unwrap();
    assert_eq!(
        j_rst["resolved_projects"]["parix"]["effective"]["default_producer_class"],
        "A"
    );
    assert_eq!(
        j_rst["resolved_projects"]["parix"]["sources"]["default_producer_class"],
        "default"
    );

    // 5. Observateur 24 h : 0 suggestion au repos.
    let i_get = raw_http(port, "GET", "/api/introspection/24h", &auth_get, None).await;
    assert_eq!(i_get.status, 200, "{}", i_get.body);
    let i_json: Value = serde_json::from_str(&i_get.body).unwrap();
    assert_eq!(i_json["suggestions"].as_array().unwrap().len(), 0);

    let i_run = raw_http(
        port,
        "POST",
        "/api/introspection/run",
        &auth_post,
        Some("{}"),
    )
    .await;
    assert_eq!(i_run.status, 200, "{}", i_run.body);

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn spec327_console_assets_enforce_grammaire_kit_v011_strict_csp_and_zero_dashes() {
    let assets: &[(&str, &str)] = &[
        ("index.html", INDEX_HTML),
        ("styles.css", STYLES_CSS),
        ("bootstrap.js", BOOTSTRAP_JS),
        ("grammaire.js", GRAMMAIRE_JS),
        ("app.js", APP_JS),
        ("api.js", API_JS),
        ("logos.js", LOGOS_JS),
        ("views/accounts.js", VIEW_ACCOUNTS_JS),
        ("views/activity.js", VIEW_ACTIVITY_JS),
        ("views/machines.js", VIEW_MACHINES_JS),
        ("views/project_identity.js", VIEW_PROJECT_IDENTITY_JS),
        ("views/settings.js", VIEW_SETTINGS_JS),
        ("views/usage.js", VIEW_USAGE_JS),
        ("views/usage_analytics.js", VIEW_USAGE_ANALYTICS_JS),
        ("views/efficiency_cockpit.js", VIEW_EFFICIENCY_COCKPIT_JS),
        ("vendor/grammaire-kit.css", GRAMMAIRE_KIT_CSS),
    ];

    for (name, content) in assets {
        assert!(
            !content.contains("style=\"") && !content.contains("style='"),
            "{name} ne doit contenir aucun attribut style inline"
        );
        assert!(
            !content.contains(".style."),
            "{name} ne doit contenir aucune mutation JS .style.*"
        );
        assert!(
            !content.contains("setAttribute(\"style\"")
                && !content.contains("setAttribute('style'"),
            "{name} ne doit appeler aucun setAttribute('style', ...)"
        );
        assert!(
            !content.contains('\u{2014}') && !content.contains('\u{2013}'),
            "{name} ne doit contenir aucun tiret cadratin ni demi-cadratin"
        );
        assert!(
            !content.to_ascii_lowercase().contains("non disponible"),
            "{name} ne doit contenir aucune mention 'non disponible'"
        );
    }

    // Le bundle IIFE vendor contient le message litteral de diagnostic GK-CSP-001 sans injecter de style.
    let kit_js_sanitized = GRAMMAIRE_KIT_JS.replace("Attribut HTML style=\"...\" détecté", "");
    assert!(
        !kit_js_sanitized.contains("style=\""),
        "grammaire-kit.iife.js ne doit injecter aucun attribut style inline"
    );

    assert!(
        !INDEX_HTML.contains("<script>"),
        "index.html ne doit contenir aucun bloc <script> inline"
    );
    assert!(INDEX_HTML.contains("src=\"./assets/bootstrap.js\""));
    assert!(INDEX_HTML.contains("href=\"./vendor/grammaire-kit.css\""));
    assert!(INDEX_HTML.contains("src=\"./vendor/grammaire-kit.iife.js\""));
    assert!(INDEX_HTML.contains("data-gk-conforme=\"true\""));

    assert!(GRAMMAIRE_JS.contains("DECLARATION_BRIDGET"));
    assert!(GRAMMAIRE_JS.contains("bridget-atelier"));
    assert!(GRAMMAIRE_JS.contains("bridget-lecture"));
    assert!(GRAMMAIRE_JS.contains("registre.decliner("));
    assert!(GRAMMAIRE_JS.contains("creerPastilleEtat("));
    assert!(GRAMMAIRE_JS.contains("creerBandeauBlocage("));
    assert!(GRAMMAIRE_JS.contains("controlerEcran("));
}

#[tokio::test]
async fn limites363_instance_requires_private_session_origin_and_revision() {
    let dir = temp_private_dir("limites363");
    let reg = dir.join("agents.json");
    write_private_registry(&reg, true);
    let (port, launch, state) = spawn_test_server(
        Some(reg.clone()),
        Some(reg),
        dir.join("ui-prefs.json"),
        Duration::from_secs(60),
    )
    .await;
    let endpoint = "/api/settings/instance";
    let payload = json!({"section":"limits","action":"set","scope":{},"rule":"work_seconds",
        "revision":0,"choice":{"mode":"warn","value":3600}})
    .to_string();
    let request = raw_http(port, "POST", endpoint, &[], Some(&payload)).await;
    assert!(matches!(request.status, 401 | 403));
    let boot = raw_http(port, "GET", &format!("/?token={launch}"), &[], None).await;
    assert_eq!(boot.status, 303);
    let cookie = format!("bridget_console_sid_{port}={}", state.session_id);
    let origin = format!("http://127.0.0.1:{port}");
    let auth = [
        ("cookie", cookie.as_str()),
        ("x-bridget-token", state.client_token.as_str()),
        ("origin", origin.as_str()),
    ];
    let missing = raw_http(port, "POST", endpoint, &auth[..2], Some(&payload)).await;
    assert_eq!(missing.status, 403);
    assert!(!dir.join("settings.json.limits").exists());
    let saved = raw_http(port, "POST", endpoint, &auth, Some(&payload)).await;
    assert_eq!(saved.status, 200, "{}", saved.body);
    let view: Value = serde_json::from_str(&saved.body).unwrap();
    assert_eq!(view["revision"], 1);
    assert_eq!(view["effective"]["choice"]["mode"], "warn");
    assert_eq!(view["effective"]["source"], "instance");
    let stale = raw_http(port, "POST", endpoint, &auth, Some(&payload)).await;
    assert_eq!(stale.status, 400);
    assert!(stale.body.contains("révision"));
    fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn spec327_console_routes_serve_strict_csp_and_grammaire_kit_assets() {
    let dir = temp_private_dir("spec327");
    let prefs = dir.join("ui-prefs.json");
    let reg = dir.join("agents.json");
    write_private_registry(&reg, true);

    let (port, _launch_token, _state) =
        spawn_test_server(Some(reg.clone()), Some(reg), prefs, Duration::from_secs(60)).await;
    let host_val = format!("127.0.0.1:{port}");
    let host_only = [("Host", host_val.as_str())];

    for path in [
        "/",
        "/assets/bootstrap.js",
        "/assets/grammaire.js",
        "/vendor/grammaire-kit.css",
        "/vendor/grammaire-kit.iife.js",
        "/assets/styles.css",
        "/assets/app.js",
    ] {
        let resp = raw_http(port, "GET", path, &host_only, None).await;
        assert_eq!(resp.status, 200, "route {path}: {}", resp.body);
        let csp = resp
            .headers
            .get("content-security-policy")
            .cloned()
            .unwrap_or_default();
        assert!(
            csp.contains("script-src 'self'") && csp.contains("style-src 'self'"),
            "CSP stricte attendue sur {path}, recue: {csp}"
        );
        assert!(
            !csp.contains("unsafe-inline") && !csp.contains("unsafe-eval"),
            "CSP sur {path} ne doit contenir aucun unsafe-inline ni unsafe-eval: {csp}"
        );
        assert!(
            !csp.contains("frame-ancestors"),
            "CSP sur {path} ne doit pas bloquer l'integration ?embed=drawer: {csp}"
        );
    }

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn spec510_incident_kit_130_routes_csp_bearer_and_drafts() {
    use base64::Engine as _;

    let dir = temp_private_dir("spec510-ik");
    let prefs = dir.join("ui-prefs.json");
    let reg = dir.join("agents.json");
    write_private_registry(&reg, true);

    let (port, launch_token, state) =
        spawn_test_server(Some(reg.clone()), Some(reg), prefs, Duration::from_secs(60)).await;
    let host_val = format!("127.0.0.1:{port}");
    let origin_val = format!("http://127.0.0.1:{port}");
    let host_only = [("Host", host_val.as_str())];

    // 1. Assets vendor incident-kit 1.5.0 servis en CSP stricte + boutons/onglets presents.
    assert!(INDEX_HTML.contains("href=\"./vendor/incident-kit.css\""));
    assert!(INDEX_HTML.contains("src=\"./vendor/incident-kit.iife.js\""));
    assert!(INDEX_HTML.contains("id=\"reportIncidentBtn\""));
    assert!(INDEX_HTML.contains("data-view=\"incidents\""));
    // 1.5.0 : pastille ronde, boite Outlook et vue de reglages pure montees par app.js.
    for api in [
        "creerPastilleIncident",
        "creerBoiteIncidents",
        "creerSectionReglagesIncidents",
    ] {
        assert!(INCIDENT_KIT_JS.contains(api), "vendor sans {api}");
        assert!(
            APP_JS.contains(&format!("ik.{api}")),
            "app.js ne monte pas {api}"
        );
    }
    assert!(APP_JS.contains("modeReglagesUniquement: true"));
    assert!(!APP_JS.contains("creerSectionIncidents("));
    // CSP stricte : aucun style en ligne ni .style.* dans le kit ni dans l'integration.
    assert!(!INCIDENT_KIT_JS.contains(".style.") && !INCIDENT_KIT_JS.contains("style=\""));
    assert!(!INDEX_HTML.contains("style=\""));
    for src in [INCIDENT_KIT_JS, INCIDENT_KIT_CSS, APP_JS, INDEX_HTML] {
        assert!(
            !src.contains('\u{2014}') && !src.contains('\u{2013}'),
            "tiret cadratin ou demi-cadratin"
        );
    }
    for path in ["/vendor/incident-kit.css", "/vendor/incident-kit.iife.js"] {
        let resp = raw_http(port, "GET", path, &host_only, None).await;
        assert_eq!(resp.status, 200, "route {path}");
        let csp = resp
            .headers
            .get("content-security-policy")
            .cloned()
            .unwrap_or_default();
        assert!(csp.contains("script-src 'self'") && !csp.contains("unsafe-inline"));
    }

    // 2. Session authentifiee console.
    let auth_resp = raw_http(
        port,
        "GET",
        &format!("/?token={launch_token}"),
        &host_only,
        None,
    )
    .await;
    assert_eq!(auth_resp.status, 303);
    let set_cookie = auth_resp
        .headers
        .get("set-cookie")
        .expect("cookie session")
        .split(';')
        .next()
        .unwrap()
        .to_string();
    let sess = raw_http(
        port,
        "GET",
        "/api/session",
        &[("Host", host_val.as_str()), ("Cookie", set_cookie.as_str())],
        None,
    )
    .await;
    assert_eq!(sess.status, 200);
    let sess_json: Value = serde_json::from_str(&sess.body).unwrap();
    let client_token = sess_json["client_token"].as_str().unwrap().to_string();
    let auth_headers = [
        ("Host", host_val.as_str()),
        ("Origin", origin_val.as_str()),
        ("Cookie", set_cookie.as_str()),
        ("x-bridget-token", client_token.as_str()),
    ];

    // 3. Creation ticket avec capture PNG + secret masque (zero Base64 dans state.json).
    let png_bytes: Vec<u8> = vec![
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44,
        0x52,
    ];
    let png_data_url = format!(
        "data:image/png;base64,{}",
        base64::engine::general_purpose::STANDARD.encode(&png_bytes)
    );
    let create_body = serde_json::to_string(&json!({
        "titre": "Bug filtre token=supersecret123",
        "description": "Bearer eyJabc.def ne passe pas",
        "categorie": "bug",
        "priorite": "haute",
        "capturePngDataUrl": png_data_url,
    }))
    .unwrap();
    let created = raw_http(
        port,
        "POST",
        "/api/incidents",
        &auth_headers,
        Some(&create_body),
    )
    .await;
    assert_eq!(created.status, 201, "{}", created.body);
    let created_json: Value = serde_json::from_str(&created.body).unwrap();
    let inc_id = created_json["incident"]["id"].as_str().unwrap().to_string();
    let piece_id = created_json["incident"]["pieces"][0]["id"]
        .as_str()
        .unwrap()
        .to_string();
    assert!(
        created_json["incident"]["titre"]
            .as_str()
            .unwrap()
            .contains("[masque]")
    );
    assert!(
        !created_json["incident"]["titre"]
            .as_str()
            .unwrap()
            .contains("supersecret123")
    );
    let state_raw = fs::read_to_string(state.incidents_store_dir().join("state.json")).unwrap();
    assert!(
        !state_raw.contains("data:image/png"),
        "zero Base64 dans state.json"
    );
    assert!(!state_raw.contains("supersecret123"));

    // 4. Liste support, reponse, statut, reglages publics (jeton jamais expose).
    let listed = raw_http(
        port,
        "GET",
        "/api/incidents?source=support",
        &auth_headers,
        None,
    )
    .await;
    assert_eq!(listed.status, 200);
    let listed_json: Value = serde_json::from_str(&listed.body).unwrap();
    assert_eq!(listed_json["tickets"].as_array().unwrap().len(), 1);

    let rep_res = raw_http(
        port,
        "POST",
        &format!("/api/incidents/{inc_id}/reponses"),
        &auth_headers,
        Some(r#"{"message":"Pris en compte"}"#),
    )
    .await;
    assert_eq!(rep_res.status, 201, "{}", rep_res.body);

    let reg_put = raw_http(
        port,
        "PUT",
        "/api/incidents/reglages",
        &auth_headers,
        Some(r#"{"pontKairnUrl":"https://kairn.cartae.app","pontKairnProjetId":"bridget","pontKairnJeton":"secret_out_12345"}"#),
    )
    .await;
    assert_eq!(reg_put.status, 200, "{}", reg_put.body);
    assert!(!reg_put.body.contains("secret_out_12345"));
    let reg_json: Value = serde_json::from_str(&reg_put.body).unwrap();
    assert_eq!(reg_json["reglages"]["pontKairnJetonConfigure"], true);

    // 5. Routes entrantes Kairn (ping, relais image sandbox CSP, brouillon idempotent) protegees par Bearer SHA-256.
    let unauth_ping = raw_http(
        port,
        "GET",
        "/api/incidents/pont-kairn/ping",
        &host_only,
        None,
    )
    .await;
    assert_eq!(unauth_ping.status, 401);

    let incoming_token = "ik_srv_0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    let mut state_doc: Value = serde_json::from_str(
        &fs::read_to_string(state.incidents_store_dir().join("state.json")).unwrap(),
    )
    .unwrap();
    state_doc["reglages"]["pontKairnJetonEntrantHash"] = json!(
        crate::console_incidents::hacher_jeton_entrant(incoming_token)
    );
    fs::write(
        state.incidents_store_dir().join("state.json"),
        serde_json::to_vec_pretty(&state_doc).unwrap(),
    )
    .unwrap();

    let bearer_val = format!("Bearer {incoming_token}");
    let kairn_headers = [
        ("Host", host_val.as_str()),
        ("Authorization", bearer_val.as_str()),
    ];

    let ping = raw_http(
        port,
        "GET",
        "/api/incidents/pont-kairn/ping",
        &kairn_headers,
        None,
    )
    .await;
    assert_eq!(ping.status, 200, "{}", ping.body);
    let ping_json: Value = serde_json::from_str(&ping.body).unwrap();
    assert_eq!(
        ping_json,
        json!({"ok": true, "app": "bridget", "version": "1.5.0"})
    );

    let relay = raw_http(
        port,
        "GET",
        &format!("/api/incidents/{inc_id}/pieces/{piece_id}/relais"),
        &kairn_headers,
        None,
    )
    .await;
    assert_eq!(relay.status, 200);
    assert_eq!(
        relay.headers.get("content-type").map(String::as_str),
        Some("image/png")
    );
    assert_eq!(
        relay
            .headers
            .get("content-security-policy")
            .map(String::as_str),
        Some("sandbox; default-src 'none'")
    );

    let draft_body = r#"{"cleIdempotence":"k-lot-1","source":"kairn_en_prod","message":"Corrige en production.","lotId":"lot-42","lotTitre":"Correction filtre"}"#;
    let draft1 = raw_http(
        port,
        "POST",
        &format!("/api/incidents/{inc_id}/brouillon"),
        &kairn_headers,
        Some(draft_body),
    )
    .await;
    assert_eq!(draft1.status, 200, "{}", draft1.body);
    let draft2 = raw_http(
        port,
        "POST",
        &format!("/api/incidents/{inc_id}/brouillon"),
        &kairn_headers,
        Some(r#"{"cleIdempotence":"k-lot-1","source":"kairn_en_prod","message":"Tentative ecrasement"}"#),
    )
    .await;
    assert_eq!(draft2.status, 200);
    let d2_json: Value = serde_json::from_str(&draft2.body).unwrap();
    assert_eq!(d2_json["idempotent"], true);
    assert_eq!(
        d2_json["incident"]["brouillonReponse"]["message"],
        "Corrige en production."
    );

    // 6. Validation brouillon par admin (idempotente / anti double publication) + deconnexion Kairn.
    let val1 = raw_http(
        port,
        "POST",
        &format!("/api/incidents/{inc_id}/brouillon/valider"),
        &auth_headers,
        Some(r#"{"message":"Corrige et verifie en prod."}"#),
    )
    .await;
    assert_eq!(val1.status, 200, "{}", val1.body);
    let val2 = raw_http(
        port,
        "POST",
        &format!("/api/incidents/{inc_id}/brouillon/valider"),
        &auth_headers,
        Some(r#"{}"#),
    )
    .await;
    assert_eq!(val2.status, 409);

    let disc = raw_http(
        port,
        "POST",
        "/api/incidents/pont-kairn/deconnecter",
        &auth_headers,
        Some(r#"{}"#),
    )
    .await;
    assert_eq!(disc.status, 200);
    let ping_after = raw_http(
        port,
        "GET",
        "/api/incidents/pont-kairn/ping",
        &kairn_headers,
        None,
    )
    .await;
    assert_eq!(ping_after.status, 401);

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn spec512_efficiency_cockpit_routes_steps_and_simulator() {
    let dir = temp_private_dir("spec512-eff");
    let prefs = dir.join("ui-prefs.json");
    let reg = dir.join("agents.json");
    write_private_registry(&reg, true);
    let db_path = dir.join("bridget.db");
    let conn = rusqlite::Connection::open(&db_path).unwrap();
    conn.execute_batch(
        "CREATE TABLE native_delegations (task_id TEXT PRIMARY KEY, owner_instance TEXT, request_id TEXT, canonical TEXT, payload TEXT, bridget_build_id TEXT);
         CREATE TABLE auto_admission_receipts (task_id TEXT, mode TEXT, created_at INTEGER);
         CREATE TABLE usage_attribution (agent_id TEXT, task_id TEXT, project TEXT, machine TEXT, graph_id TEXT);
         CREATE TABLE usage_samples (id INTEGER PRIMARY KEY AUTOINCREMENT, agent TEXT, observed_at INTEGER, input_tokens INTEGER, output_tokens INTEGER, cache_creation_input_tokens INTEGER, cache_read_input_tokens INTEGER, source TEXT, provider_kind TEXT, model TEXT);
         CREATE TABLE ledger (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER, sender TEXT, target TEXT, body TEXT, conversation_key TEXT);
         CREATE TABLE bridget_build_history (build_id TEXT PRIMARY KEY, package_version TEXT, first_seen_at INTEGER, last_seen_at INTEGER, starts_count INTEGER);
         CREATE TABLE convergence_metrics_raw (graph_id TEXT, step_id TEXT, project TEXT, outcome TEXT, iterations_used INTEGER, finished_at INTEGER);
         CREATE TABLE usage_quota_history (sub_id TEXT NOT NULL, window TEXT NOT NULL, ts INTEGER NOT NULL, remaining_percent INTEGER NOT NULL, PRIMARY KEY (sub_id, window, ts));",
    )
    .unwrap();
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs() as i64;
    let payload = json!({
        "created_at": now - 1800,
        "updated_at": now - 1600,
        "state": "result_available",
        "model": "claude-opus-5-5",
        "child_agent": "ag-1",
        "remote_placement": { "machine_id": "cartae" }
    })
    .to_string();
    conn.execute(
        "INSERT INTO native_delegations VALUES ('t1', 'owner', 'req:s1:produce', 'account-claude-cartae', ?1, '94ea25536c1b')",
        [payload],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO auto_admission_receipts VALUES ('t1', 'fallback', ?1)",
        [now - 1800],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO usage_attribution VALUES ('ag-1', 't1', 'parix', 'cartae', 'g1')",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO usage_samples (agent, observed_at, input_tokens, output_tokens, cache_creation_input_tokens, cache_read_input_tokens, source, provider_kind, model) VALUES ('ag-1', ?1, 2000, 30000, 0, 100000, 'test', 'claude', 'claude-opus-5-5')",
        [now - 1700],
    )
    .unwrap();
    drop(conn);

    let (port, launch_token, _state) =
        spawn_test_server(Some(reg.clone()), Some(reg), prefs, Duration::from_secs(60)).await;
    let host_val = format!("127.0.0.1:{port}");
    let origin_val = format!("http://127.0.0.1:{port}");
    let host_only = [("Host", host_val.as_str())];

    let auth_resp = raw_http(
        port,
        "GET",
        &format!("/?token={launch_token}"),
        &host_only,
        None,
    )
    .await;
    assert_eq!(auth_resp.status, 303);
    let set_cookie = auth_resp
        .headers
        .get("set-cookie")
        .expect("cookie session")
        .split(';')
        .next()
        .unwrap()
        .to_string();
    let sess = raw_http(
        port,
        "GET",
        "/api/session",
        &[("Host", host_val.as_str()), ("Cookie", set_cookie.as_str())],
        None,
    )
    .await;
    assert_eq!(sess.status, 200);
    let sess_json: Value = serde_json::from_str(&sess.body).unwrap();
    let client_token = sess_json["client_token"].as_str().unwrap().to_string();
    let auth_headers = [
        ("Host", host_val.as_str()),
        ("Origin", origin_val.as_str()),
        ("Cookie", set_cookie.as_str()),
        ("x-bridget-token", client_token.as_str()),
    ];

    let asset = raw_http(
        port,
        "GET",
        "/assets/views/efficiency_cockpit.js",
        &host_only,
        None,
    )
    .await;
    assert_eq!(asset.status, 200);
    assert!(asset.body.contains("renderEfficiencyCockpitPanel"));

    for (qs, expected_step) in [
        ("window_days=1&step=hour&tz_offset_min=60", "hour"),
        ("window_days=7&step=day&tz_offset_min=60", "day"),
        ("window_days=30&step=month&tz_offset_min=60", "month"),
    ] {
        let resp = raw_http(
            port,
            "GET",
            &format!("/api/usage/efficiency?{qs}"),
            &auth_headers,
            None,
        )
        .await;
        assert_eq!(resp.status, 200, "{}", resp.body);
        let j: Value = serde_json::from_str(&resp.body).unwrap();
        assert_eq!(j["step"], expected_step);
        assert_eq!(j["kpis"]["total_tasks"], 1);
        assert_eq!(j["kpis"]["completed_ok"], 1);
        assert!(j["series"].as_array().is_some_and(|a| !a.is_empty()));
    }

    let sim = raw_http(
        port,
        "POST",
        "/api/usage/efficiency/simulate",
        &auth_headers,
        Some(r#"{"window_days":7,"produce_s_to_a_pct":100,"escalation_to_s_pct":20,"preverify_a_to_b":true}"#),
    )
    .await;
    assert_eq!(sim.status, 200, "{}", sim.body);
    let sj: Value = serde_json::from_str(&sim.body).unwrap();
    assert_eq!(sj["total_tasks_analyzed"], 1);
    assert!(sj["saved_api_usd"].as_f64().unwrap_or(0.0) > 0.0);

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn lot3_sso_guard_enforces_optional_proxy_secret_and_allowlist() {
    let base = new_console_state(
        4747,
        "tok".into(),
        None,
        None,
        PathBuf::from("/tmp/ui-prefs.json"),
        SESSION_TTL,
    )
    .with_trusted_sso_origin("https://bridget.cartae.app");

    let mut headers = HeaderMap::new();
    headers.insert(
        "x-authenticated-user",
        HeaderValue::from_static("compte-e@example.com"),
    );
    headers.insert("x-authenticated-sub", HeaderValue::from_static("sub-1"));

    assert!(is_sso_authenticated(&headers, &base));

    let guarded = base.clone().with_sso_guard(
        Some("proxy-secret-42".into()),
        vec!["compte-e@example.com".into()],
    );
    assert!(!is_sso_authenticated(&headers, &guarded));

    headers.insert(
        "x-bridget-sso-secret",
        HeaderValue::from_static("wrong-secret"),
    );
    assert!(!is_sso_authenticated(&headers, &guarded));

    headers.insert(
        "x-bridget-sso-secret",
        HeaderValue::from_static("proxy-secret-42"),
    );
    assert!(is_sso_authenticated(&headers, &guarded));

    headers.insert(
        "x-authenticated-user",
        HeaderValue::from_static("intrus@example.com"),
    );
    headers.insert(
        "x-authenticated-sub",
        HeaderValue::from_static("sub-intrus"),
    );
    assert!(!is_sso_authenticated(&headers, &guarded));
}

#[test]
fn console_limits_machine_connect_pills_and_directed_fragment_contract() {
    let app_js = include_str!("../assets/console/app.js");
    let usage_js = include_str!("../assets/console/views/usage.js");
    let styles_css = include_str!("../assets/console/styles.css");

    // 1. Contrat de lien dirigé par fragment pour Bridget Desktop.
    assert!(app_js.contains("function parseDirectedAccountHash(rawHash)"));
    assert!(app_js.contains("params.get(\"compte\")"));
    assert!(app_js.contains("params.get(\"moteur\")"));
    assert!(app_js.contains("params.get(\"machine\")"));
    assert!(app_js.contains("params.get(\"action\")"));
    assert!(app_js.contains("action !== \"connecter\" && action !== \"changer\""));
    assert!(app_js.contains("function consumeDirectedAccountHash()"));
    assert!(app_js.contains("window.history.replaceState(window.history.state"));
    assert!(app_js.contains("async function maybeApplyDirectedAccountAction()"));
    assert!(app_js.contains("const logoutFirst = mode === \"switch\";"));
    assert!(app_js.contains("sub.engine === \"antigravity\" && mode === \"switch\""));
    assert!(app_js.contains("isRememberedOffline"));
    assert!(app_js.contains("emailConflicts"));
    assert!(app_js.contains("function verifyPreparedConnections("));
    assert!(app_js.contains("status === \"already_exists\""));
    assert!(!app_js.contains("l'ancien compte reste intact"));

    // 2. Pastilles machines et bouton Connecter (jamais Changer par défaut quand une machine manque).
    assert!(usage_js.contains("const allDataMachines = (data && data.machines) || [];"));
    assert!(usage_js.contains("data-connect-sub="));
    assert!(usage_js.contains("data-connect-machine="));
    assert!(usage_js.contains("data-manage-mode=\"connect\""));
    assert!(usage_js.contains("data-manage-mode=\"switch\""));
    assert!(usage_js.contains("Changer de compte…"));
    assert!(usage_js.contains("Connecter…"));

    // 3. Classes CSS CSP-compatibles pour les pastilles machines.
    assert!(styles_css.contains(".u-mchips"));
    assert!(styles_css.contains(".u-mchip.is-ok"));
    assert!(styles_css.contains(".u-mchip.is-add"));
    assert!(styles_css.contains(".u-mchip.is-warn"));
}
