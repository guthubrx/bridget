//! Spec 322 : pré-vol SSH et enrôlement unifié de serveur dans la fédération maître.
//!
//! Symétrique de `fleet_remove.rs` :
//! - Sonde SSH pré-vol (`preflight_host`) détectant OS, arch, CLIs, profils existants
//!   (`~/.claude`, `~/.codex`, `~/.cache/bridget-core`), `sudo -n`, `gocryptfs`/`hdiutil` et `/dev/shm`.
//! - Planification pure (`plan_registry_addition`) pour les 3 modes :
//!   `dedicated`, `shared_user`, `ephemeral_third_party`.
//! - Mutation atomique gardée de `agents.json` (verrou `flock`, empreinte SHA-256,
//!   sauvegarde dans `account-registry-backups/`, validation `AgentRegistry::from_json`),
//!   persistance du profil de coffre dans `vaults/<machine>.json` (0600) et
//!   rechargement à chaud automatique du daemon maître (`bridget registry reload`).

use crate::ephemeral_vault::{
    DeploymentMode, THIRD_PARTY_SECURITY_NOTICE, VaultOs, VaultRecord, ensure_master_vault_key,
    save_vault_record,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::os::unix::fs::OpenOptionsExt;
use std::os::unix::io::AsRawFd;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

#[derive(Debug, Clone)]
pub(crate) struct AddMachinePlanInput {
    pub machine_id: String,
    pub display_name: Option<String>,
    pub ssh_host: String,
    pub mode: DeploymentMode,
    pub remote_os: VaultOs,
    pub remote_user: String,
    pub remote_home: String,
    pub engines: Vec<String>,
    pub worker_id: Option<String>,
    pub credential_fingerprint: Option<String>,
}

fn sha256_hex(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn write_private(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)
        .map_err(|e| format!("écriture impossible ({}) : {e}", path.display()))?;
    file.write_all(bytes)
        .and_then(|_| file.sync_all())
        .map_err(|e| format!("synchronisation impossible ({}) : {e}", path.display()))
}

fn normalize_engines(raw: &[String]) -> Result<Vec<String>, String> {
    let mut out = Vec::new();
    let mut seen = BTreeSet::new();
    for item in raw {
        let e = item.trim().to_ascii_lowercase();
        if e.is_empty() {
            continue;
        }
        match e.as_str() {
            "claude" | "codex" | "antigravity" | "cursor" => {
                if seen.insert(e.clone()) {
                    out.push(e);
                }
            }
            other => {
                return Err(format!(
                    "engine_invalid : moteur inconnu « {other} » (attendu : claude, codex, antigravity ou cursor)."
                ));
            }
        }
    }
    if out.is_empty() {
        out.push("codex".to_owned());
        out.push("claude".to_owned());
    }
    Ok(out)
}

fn default_model_catalog_for_engine(engine: &str) -> Value {
    let model = match engine {
        "claude" => "claude-sonnet-4-6",
        "codex" => "gpt-5.3-codex",
        "antigravity" => "gemini-3.1-pro",
        _ => "composer-1",
    };
    json!([{
        "model": model,
        "supported_efforts": ["medium", "high"],
        "default_effort": "high",
        "provenance": "declared"
    }])
}

fn default_agent_template(engine: &str, remote_os: VaultOs) -> Value {
    match engine {
        "claude" => json!({
            "command": "claude",
            "args": [],
            "protocol": "claude_stream_json",
            "permissions": "allow"
        }),
        "codex" => json!({
            "command": if remote_os == VaultOs::Macos { "/opt/homebrew/bin/codex" } else { "codex" },
            "args": [],
            "protocol": "codex_app_server",
            "permissions": "allow"
        }),
        "antigravity" => json!({
            "command": "agy",
            "args": [],
            "protocol": "acp",
            "permissions": "allow"
        }),
        _ => json!({
            "command": "agent",
            "args": [],
            "protocol": "acp",
            "permissions": "allow"
        }),
    }
}

/// Calcule l'ajout d'une machine au registre maître de façon pure (sans effet de bord).
/// Retourne `(registre_suivant, résumé, vault_record)`.
pub(crate) fn plan_registry_addition(
    registry: &Value,
    input: &AddMachinePlanInput,
) -> Result<(Value, Value, VaultRecord), String> {
    let machine = input.machine_id.trim();
    if !crate::accounts_connect::valid_machine_id(machine) {
        return Err("machine_id_invalid : utilisez uniquement lettres, chiffres, tirets et underscores.".into());
    }
    let engines = normalize_engines(&input.engines)?;
    let mut next = registry.clone();
    if !next.is_object() {
        return Err("registry_invalid : racine JSON attendue".into());
    }
    if next.get("machines").is_none() {
        next["machines"] = json!({});
    }
    let machines = next["machines"]
        .as_object()
        .ok_or("registry_without_machines")?;
    if machines.contains_key(machine) {
        return Err(format!(
            "machine_already_in_federation : « {machine} » existe déjà dans le registre maître."
        ));
    }

    let worker_id = input
        .worker_id
        .clone()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| format!("worker-{machine}"));
    if machines
        .values()
        .any(|m| m["worker_id"].as_str() == Some(worker_id.as_str()))
    {
        return Err(format!(
            "worker_id_conflict : l'identifiant « {worker_id} » est déjà utilisé par une autre machine."
        ));
    }

    let fingerprint = match input.credential_fingerprint.as_deref().map(str::trim) {
        Some(fp) if fp.len() == 64 && fp.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) => {
            fp.to_owned()
        }
        Some(_) => {
            return Err(
                "credential_fingerprint_invalid : empreinte SHA-256 (64 caractères hex minuscules) attendue.".into(),
            );
        }
        None => sha256_hex(
            format!(
                "bridget-spec322-worker:{machine}:{}:{}",
                input.ssh_host,
                uuid::Uuid::new_v4().simple()
            )
            .as_bytes(),
        ),
    };

    let vault_record = VaultRecord::build(
        machine,
        &input.ssh_host,
        input.mode,
        input.remote_os,
        &input.remote_user,
        &input.remote_home,
    );

    if next.get("agents").is_none() {
        next["agents"] = json!({});
    }

    let isolated = input.mode != DeploymentMode::Dedicated;
    let mut allowed_agent_types = Vec::new();
    let mut added_agent_defs = Vec::new();
    let mut added_connections = Vec::new();

    for engine in &engines {
        let agent_type = if isolated && (engine == "claude" || engine == "codex") {
            let suffix = match input.mode {
                DeploymentMode::EphemeralThirdParty => "vault",
                DeploymentMode::SharedUser => "isolated",
                DeploymentMode::Dedicated => "",
            };
            format!("{engine}-{machine}-{suffix}")
        } else {
            engine.clone()
        };

        if isolated && (engine == "claude" || engine == "codex") {
            let mut def = next["agents"]
                .get(engine)
                .filter(|v| v.is_object())
                .cloned()
                .unwrap_or_else(|| default_agent_template(engine, input.remote_os));
            if let Some(obj) = def.as_object_mut() {
                if engine == "claude" {
                    obj.insert(
                        "claude_config_dir".into(),
                        json!(vault_record.claude_config_dir),
                    );
                } else if engine == "codex" {
                    obj.insert("codex_home".into(), json!(vault_record.codex_home));
                }
                let caps = obj
                    .entry("capabilities")
                    .or_insert_with(|| json!({}));
                if let Some(caps_obj) = caps.as_object_mut() {
                    caps_obj.insert("account_profiles".into(), json!(true));
                }
            }
            if let Some(agents_map) = next["agents"].as_object_mut() {
                agents_map.insert(agent_type.clone(), def);
            }
            added_agent_defs.push(agent_type.clone());
        }
        allowed_agent_types.push(agent_type.clone());

        if let Some(policy) = next.get_mut("routing_policy").and_then(Value::as_object_mut) {
            let conn_id = format!("conn-{engine}-{machine}");
            let inherited_catalog = policy
                .get("connections")
                .and_then(Value::as_array)
                .and_then(|conns| {
                    conns
                        .iter()
                        .find(|c| c["engine"].as_str() == Some(engine.as_str()))
                        .and_then(|c| c["connection_id"].as_str())
                })
                .and_then(|cid| policy.get("model_catalog").and_then(|m| m.get(cid)))
                .filter(|arr| arr.as_array().is_some_and(|a| !a.is_empty()))
                .cloned()
                .unwrap_or_else(|| default_model_catalog_for_engine(engine));
            let already = policy
                .get("connections")
                .and_then(Value::as_array)
                .is_some_and(|conns| {
                    conns
                        .iter()
                        .any(|c| c["connection_id"].as_str() == Some(conn_id.as_str()))
                });
            if !already
                && let Some(conns) = policy.get_mut("connections").and_then(Value::as_array_mut)
            {
                let disp = format!(
                    "{} ({})",
                    input
                        .display_name
                        .as_deref()
                        .filter(|s| !s.trim().is_empty())
                        .unwrap_or(machine),
                    input.mode.label_fr()
                );
                conns.push(json!({
                    "connection_id": conn_id,
                    "machine_id": machine,
                    "engine": engine,
                    "agent_type": agent_type,
                    "enabled": true,
                    "display_name": disp,
                }));
                if let Some(catalog) = policy
                    .get_mut("model_catalog")
                    .and_then(Value::as_object_mut)
                {
                    catalog
                        .entry(conn_id.clone())
                        .or_insert_with(|| inherited_catalog);
                }
                added_connections.push(conn_id);
            }
        }
    }

    if !added_connections.is_empty()
        && let Some(policy) = next.get_mut("routing_policy").and_then(Value::as_object_mut)
        && let Some(rev) = policy.get("revision").and_then(Value::as_u64)
    {
        policy.insert("revision".into(), json!(rev + 1));
    }

    let mut machine_obj = json!({
        "enabled": true,
        "worker_id": worker_id,
        "provisioning_revision": 1,
        "credential_fingerprint": fingerprint,
        "allowed_agent_types": allowed_agent_types,
        "mappings": {},
    });
    if let Some(name) = input
        .display_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        machine_obj["display_name"] = json!(name);
    }
    next["machines"]
        .as_object_mut()
        .expect("objet vérifié")
        .insert(machine.to_owned(), machine_obj);

    let summary = json!({
        "machine_id": machine,
        "display_name": input.display_name.clone().unwrap_or_else(|| machine.to_owned()),
        "ssh_host": input.ssh_host,
        "mode": input.mode.as_str(),
        "mode_label": input.mode.label_fr(),
        "worker_id": worker_id,
        "allowed_agent_types": allowed_agent_types,
        "agent_types_added": added_agent_defs,
        "connections_added": added_connections,
        "vault_paths": if input.mode == DeploymentMode::EphemeralThirdParty {
            json!({
                "cipher": vault_record.cipher_path,
                "mount": vault_record.mount_path,
                "skills_ram": vault_record.skills_path,
                "claude_config_dir": vault_record.claude_config_dir,
                "codex_home": vault_record.codex_home,
            })
        } else {
            Value::Null
        },
        "security_notice": if input.mode == DeploymentMode::EphemeralThirdParty {
            json!(THIRD_PARTY_SECURITY_NOTICE)
        } else {
            Value::Null
        },
    });
    Ok((next, summary, vault_record))
}

/// Sonde pré-vol SSH en lecture seule sur un serveur candidat.
pub(crate) fn preflight_host(ssh_target: &str) -> Result<Value, String> {
    let target = ssh_target.trim();
    if target.is_empty() || target.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err("ssh_target_invalid : cible SSH vide ou contenant des espaces.".into());
    }
    let probe_script = r#"set -u
OS=$(uname -s 2>/dev/null || echo unknown)
ARCH=$(uname -m 2>/dev/null || echo unknown)
HOST=$(hostname -s 2>/dev/null || hostname 2>/dev/null || echo unknown)
USER_NAME=$(id -un 2>/dev/null || echo "${USER:-unknown}")
HOME_DIR="${HOME:-/tmp}"
HAS_CLAUDE=$(command -v claude >/dev/null 2>&1 && echo 1 || echo 0)
HAS_CODEX=$(command -v codex >/dev/null 2>&1 && echo 1 || echo 0)
HAS_AGY=$(command -v agy >/dev/null 2>&1 && echo 1 || echo 0)
HAS_AGENT=$(command -v agent >/dev/null 2>&1 && echo 1 || echo 0)
HAS_BRIDGET=$(command -v bridget >/dev/null 2>&1 || [ -x "$HOME_DIR/.local/bin/bridget" ] && echo 1 || echo 0)
HAS_GOCRYPTFS=$(command -v gocryptfs >/dev/null 2>&1 || [ -x "$HOME_DIR/.local/bin/gocryptfs" ] && echo 1 || echo 0)
HAS_HDIUTIL=$(command -v hdiutil >/dev/null 2>&1 && echo 1 || echo 0)
HAS_SUDO_NOPASS=$(sudo -n true >/dev/null 2>&1 && echo 1 || echo 0)
EXISTING_CLAUDE=$([ -d "$HOME_DIR/.claude" ] && echo 1 || echo 0)
EXISTING_CODEX=$([ -d "$HOME_DIR/.codex" ] && echo 1 || echo 0)
EXISTING_BRIDGET=$([ -d "$HOME_DIR/.cache/bridget-core" ] && echo 1 || echo 0)
SHM_FREE_MB=0
if [ -d /dev/shm ]; then SHM_FREE_MB=$(df -Pm /dev/shm 2>/dev/null | awk 'NR==2{print $4}'); fi
DISK_FREE_MB=$(df -Pm "$HOME_DIR" 2>/dev/null | awk 'NR==2{print $4}')
OTHER_USERS=$(who 2>/dev/null | awk '{print $1}' | sort -u | wc -l | tr -d ' ')
printf 'OS=%s\nARCH=%s\nHOST=%s\nUSER=%s\nHOME=%s\nHAS_CLAUDE=%s\nHAS_CODEX=%s\nHAS_AGY=%s\nHAS_AGENT=%s\nHAS_BRIDGET=%s\nHAS_GOCRYPTFS=%s\nHAS_HDIUTIL=%s\nHAS_SUDO_NOPASS=%s\nEXISTING_CLAUDE=%s\nEXISTING_CODEX=%s\nEXISTING_BRIDGET=%s\nSHM_FREE_MB=%s\nDISK_FREE_MB=%s\nOTHER_USERS=%s\n' \
  "$OS" "$ARCH" "$HOST" "$USER_NAME" "$HOME_DIR" \
  "$HAS_CLAUDE" "$HAS_CODEX" "$HAS_AGY" "$HAS_AGENT" "$HAS_BRIDGET" \
  "$HAS_GOCRYPTFS" "$HAS_HDIUTIL" "$HAS_SUDO_NOPASS" \
  "$EXISTING_CLAUDE" "$EXISTING_CODEX" "$EXISTING_BRIDGET" \
  "${SHM_FREE_MB:-0}" "${DISK_FREE_MB:-0}" "${OTHER_USERS:-0}"
"#;

    let mut child = Command::new("ssh")
        .args([
            "-o",
            "BatchMode=yes",
            "-o",
            "ConnectTimeout=6",
            target,
            "sh",
            "-s",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("ssh_spawn_failed : {e}"))?;
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(probe_script.as_bytes());
    }
    let out = child
        .wait_with_output()
        .map_err(|e| format!("ssh_wait_failed : {e}"))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_owned();
        return Err(format!(
            "ssh_preflight_failed : impossible de joindre « {target} » en SSH non interactif ({err})."
        ));
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let mut kv = std::collections::BTreeMap::new();
    for line in text.lines() {
        if let Some((k, v)) = line.split_once('=') {
            kv.insert(k.trim().to_owned(), v.trim().to_owned());
        }
    }
    let flag = |k: &str| kv.get(k).map(|s| s == "1").unwrap_or(false);
    let num = |k: &str| {
        kv.get(k)
            .and_then(|s| s.parse::<u64>().ok())
            .unwrap_or(0)
    };
    let os = kv.get("OS").cloned().unwrap_or_else(|| "Linux".into());
    let arch = kv.get("ARCH").cloned().unwrap_or_else(|| "unknown".into());
    let remote_host = kv.get("HOST").cloned().unwrap_or_else(|| target.to_owned());
    let remote_user = kv.get("USER").cloned().unwrap_or_else(|| "moi".into());
    let remote_home = kv
        .get("HOME")
        .cloned()
        .unwrap_or_else(|| format!("/home/{remote_user}"));
    let existing_claude = flag("EXISTING_CLAUDE");
    let existing_codex = flag("EXISTING_CODEX");
    let existing_bridget = flag("EXISTING_BRIDGET");
    let has_gocryptfs = flag("HAS_GOCRYPTFS");
    let has_hdiutil = flag("HAS_HDIUTIL");
    let is_macos = VaultOs::parse(&os) == VaultOs::Macos;
    let vault_ready = if is_macos { has_hdiutil } else { has_gocryptfs };

    let recommended_mode = if existing_claude || existing_codex {
        DeploymentMode::EphemeralThirdParty
    } else if flag("HAS_SUDO_NOPASS") {
        DeploymentMode::Dedicated
    } else {
        DeploymentMode::EphemeralThirdParty
    };

    let mut warnings = Vec::new();
    if existing_claude || existing_codex {
        warnings.push(
            "Des profils Claude/Codex existent déjà sur ce compte distant : le mode Serveur tiers chiffré (ou compte dédié) évite toute interférence avec ces profils.".to_owned(),
        );
    }
    if !is_macos && !has_gocryptfs {
        warnings.push(
            "gocryptfs n'est pas encore installé sur ce serveur Linux : requis pour le mode Serveur tiers chiffré (installable sans sudo dans ~/.local/bin/gocryptfs).".to_owned(),
        );
    }

    let mut detected_engines = Vec::new();
    if flag("HAS_CODEX") {
        detected_engines.push("codex");
    }
    if flag("HAS_CLAUDE") {
        detected_engines.push("claude");
    }
    if flag("HAS_AGY") {
        detected_engines.push("antigravity");
    }
    if flag("HAS_AGENT") {
        detected_engines.push("cursor");
    }

    Ok(json!({
        "reachable": true,
        "ssh_target": target,
        "os": os,
        "arch": arch,
        "remote_hostname": remote_host,
        "remote_user": remote_user,
        "remote_home": remote_home,
        "detected_engines": detected_engines,
        "has_bridget": flag("HAS_BRIDGET"),
        "has_sudo_nopass": flag("HAS_SUDO_NOPASS"),
        "vault_tool_ready": vault_ready,
        "vault_tool": if is_macos { "hdiutil" } else { "gocryptfs" },
        "existing_profiles": {
            "claude": existing_claude,
            "codex": existing_codex,
            "bridget_core": existing_bridget,
        },
        "shm_free_mb": num("SHM_FREE_MB"),
        "disk_free_mb": num("DISK_FREE_MB"),
        "active_users_count": num("OTHER_USERS"),
        "recommended_mode": recommended_mode.as_str(),
        "recommended_mode_label": recommended_mode.label_fr(),
        "warnings": warnings,
        "security_notice": THIRD_PARTY_SECURITY_NOTICE,
    }))
}

fn apply_registry(
    registry_path: &Path,
    expected_sha: &str,
    input: &AddMachinePlanInput,
) -> Result<(PathBuf, Value, VaultRecord), String> {
    let parent = registry_path.parent().ok_or("registry_unsafe")?;
    let lock = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .open(parent.join("project-preparation.lock"))
        .map_err(|e| format!("lock_failed : {e}"))?;
    let deadline = Instant::now() + Duration::from_secs(5);
    // SAFETY: flock reçoit un descripteur valide ouvert dans ce scope.
    while unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
        if Instant::now() >= deadline {
            return Err("registry_busy : registre occupé par une autre opération ; relancez l'aperçu dans un instant.".into());
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    let original = crate::registry::read_private_registry(registry_path)?;
    if sha256_hex(original.as_bytes()) != expected_sha {
        return Err("registry_changed : le registre a changé depuis l'aperçu ; relancez l'aperçu avant de confirmer.".into());
    }
    let value: Value =
        serde_json::from_str(&original).map_err(|e| format!("registry_invalid : {e}"))?;
    let (next, summary, vault_record) = plan_registry_addition(&value, input)?;
    let text = serde_json::to_string_pretty(&next).map_err(|e| e.to_string())?;
    crate::registry::AgentRegistry::from_json(&text, registry_path)
        .map_err(|e| format!("registry_validation_failed : {e}"))?;
    let backups = parent.join("account-registry-backups");
    crate::environment::ensure_private_directory(&backups)?;
    let backup = backups.join(format!("{expected_sha}.json"));
    if !backup.exists() {
        write_private(&backup, original.as_bytes())?;
    }
    let tmp = parent.join(format!(
        ".fleet-add-{}.tmp",
        uuid::Uuid::new_v4().simple()
    ));
    write_private(&tmp, text.as_bytes())?;
    fs::rename(&tmp, registry_path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("rename_failed : {e}")
    })?;
    if let Ok(dir) = File::open(parent) {
        let _ = dir.sync_all();
    }
    let reread = crate::registry::read_private_registry(registry_path)?;
    crate::registry::AgentRegistry::from_json(&reread, registry_path)
        .map_err(|e| format!("readback_invalid : {e} ; sauvegarde {}", backup.display()))?;
    Ok((backup, summary, vault_record))
}

/// CLI : `bridget fleet preflight --host <ssh> [--json]`
pub(crate) fn run_preflight_cli(args: &[String]) -> Result<Value, String> {
    let mut host: Option<String> = None;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--host" if i + 1 < args.len() => {
                host = Some(args[i + 1].clone());
                i += 1;
            }
            "--json" => {}
            other if !other.starts_with('-') && host.is_none() => host = Some(other.to_owned()),
            other => return Err(format!("argument inconnu : {other}")),
        }
        i += 1;
    }
    let host = host.ok_or("usage : bridget fleet preflight --host <ssh> [--json]")?;
    preflight_host(&host)
}

/// CLI : `bridget fleet add-machine <id> --host <ssh> --mode dedicated|shared_user|ephemeral_third_party
/// [--os linux|macos] [--remote-user <u >] [--remote-home <dir>] [--display-name <nom>]
/// [--engines codex,claude] [--apply --expect-sha <sha>] [--json]`
pub(crate) fn run_add_cli(args: &[String]) -> Result<Value, String> {
    let mut machine: Option<String> = None;
    let mut ssh_host: Option<String> = None;
    let mut mode = DeploymentMode::Dedicated;
    let mut remote_os = VaultOs::Linux;
    let mut remote_user = String::from("moi");
    let mut remote_home: Option<String> = None;
    let mut display_name: Option<String> = None;
    let mut engines: Vec<String> = Vec::new();
    let mut apply = false;
    let mut expected_sha: Option<String> = None;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--host" if i + 1 < args.len() => {
                ssh_host = Some(args[i + 1].clone());
                i += 1;
            }
            "--mode" if i + 1 < args.len() => {
                mode = DeploymentMode::parse(&args[i + 1])?;
                i += 1;
            }
            "--os" if i + 1 < args.len() => {
                remote_os = VaultOs::parse(&args[i + 1]);
                i += 1;
            }
            "--remote-user" if i + 1 < args.len() => {
                remote_user = args[i + 1].clone();
                i += 1;
            }
            "--remote-home" if i + 1 < args.len() => {
                remote_home = Some(args[i + 1].clone());
                i += 1;
            }
            "--display-name" if i + 1 < args.len() => {
                display_name = Some(args[i + 1].clone());
                i += 1;
            }
            "--engines" if i + 1 < args.len() => {
                engines = args[i + 1]
                    .split(',')
                    .map(|s| s.trim().to_owned())
                    .filter(|s| !s.is_empty())
                    .collect();
                i += 1;
            }
            "--apply" => apply = true,
            "--dry-run" | "--json" => {}
            "--expect-sha" if i + 1 < args.len() => {
                expected_sha = Some(args[i + 1].clone());
                i += 1;
            }
            other if !other.starts_with('-') && machine.is_none() => {
                machine = Some(other.to_owned());
            }
            other => return Err(format!("argument inconnu : {other}")),
        }
        i += 1;
    }
    let machine = machine.ok_or(
        "usage : bridget fleet add-machine <machine> --host <ssh> --mode dedicated|shared_user|ephemeral_third_party [--apply --expect-sha <sha>]",
    )?;
    let ssh_host = ssh_host.unwrap_or_else(|| machine.clone());
    let remote_home = remote_home.unwrap_or_else(|| match remote_os {
        VaultOs::Macos => format!("/Users/{remote_user}"),
        VaultOs::Linux => format!("/home/{remote_user}"),
    });

    let config = crate::daemon::DaemonConfig::default();
    let namespace_root = config
        .db_path
        .parent()
        .ok_or("namespace_root_unavailable")?
        .to_path_buf();
    crate::heavy_work::require_local_master_authority(&namespace_root, &config.socket_path)?;
    let registry_path = namespace_root.join("agents.json");
    let raw = crate::registry::read_private_registry(&registry_path)?;
    let sha = sha256_hex(raw.as_bytes());
    let value: Value =
        serde_json::from_str(&raw).map_err(|e| format!("registry_invalid : {e}"))?;

    let input = AddMachinePlanInput {
        machine_id: machine.clone(),
        display_name,
        ssh_host,
        mode,
        remote_os,
        remote_user,
        remote_home,
        engines,
        worker_id: None,
        credential_fingerprint: None,
    };

    if !apply {
        let (next, summary, _) = plan_registry_addition(&value, &input)?;
        let preview_text = serde_json::to_string_pretty(&next).map_err(|e| e.to_string())?;
        crate::registry::AgentRegistry::from_json(&preview_text, &registry_path)
            .map_err(|e| format!("registry_validation_failed : {e}"))?;
        return Ok(json!({
            "applied": false,
            "registry_sha256": sha,
            "plan": summary,
        }));
    }

    let expected = expected_sha
        .ok_or("expect_sha_required : relancez l'aperçu pour obtenir l'empreinte du registre.")?;
    let (backup, summary, vault_record) = apply_registry(&registry_path, &expected, &input)?;
    let vault_record_path = save_vault_record(&namespace_root, &vault_record)?;
    let master_key_created = if mode == DeploymentMode::EphemeralThirdParty {
        let (_, _, created) = ensure_master_vault_key(&namespace_root, &machine)?;
        created
    } else {
        false
    };
    let hot_reload = crate::registry::AgentRegistry::try_hot_reload_summary(&config.socket_path);
    Ok(json!({
        "applied": true,
        "registry": summary,
        "registry_backup": backup,
        "vault_record_path": vault_record_path,
        "master_key_created": master_key_created,
        "hot_reload": hot_reload,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_registry() -> Value {
        json!({
            "agents": {
                "codex": {
                    "command": "codex",
                    "args": [],
                    "protocol": "codex_app_server",
                    "permissions": "allow"
                },
                "claude": {
                    "command": "claude",
                    "args": [],
                    "protocol": "claude_stream_json",
                    "permissions": "allow"
                }
            },
            "machines": {
                "cartae": {
                    "enabled": true,
                    "display_name": "Cartae",
                    "worker_id": "worker-cartae",
                    "provisioning_revision": 1,
                    "credential_fingerprint": "a".repeat(64),
                    "allowed_agent_types": ["codex", "claude"],
                    "mappings": {}
                }
            },
            "routing_policy": {
                "version": 2,
                "revision": 3,
                "connections": [
                    {
                        "connection_id": "conn-codex-cartae",
                        "machine_id": "cartae",
                        "engine": "codex",
                        "agent_type": "codex",
                        "enabled": true
                    }
                ],
                "model_catalog": {
                    "conn-codex-cartae": [
                        {
                            "model": "gpt-5.3-codex",
                            "supported_efforts": ["medium", "high"],
                            "default_effort": "high",
                            "provenance": "declared"
                        }
                    ]
                },
                "machine_policies": {}
            }
        })
    }

    #[test]
    fn spec322_fleet_add_plans_ephemeral_third_party_and_validates_registry() {
        let dir = std::env::temp_dir().join(format!("bridget-fadd-{}", uuid::Uuid::new_v4()));
        crate::environment::ensure_private_directory(&dir).unwrap();
        let reg_path = dir.join("agents.json");
        let base = sample_registry();
        let input = AddMachinePlanInput {
            machine_id: "vps-client".into(),
            display_name: Some("Serveur client".into()),
            ssh_host: "vps-client".into(),
            mode: DeploymentMode::EphemeralThirdParty,
            remote_os: VaultOs::Linux,
            remote_user: "francois".into(),
            remote_home: "/home/francois".into(),
            engines: vec!["codex".into(), "claude".into()],
            worker_id: None,
            credential_fingerprint: None,
        };
        let (next, summary, vault) = plan_registry_addition(&base, &input).unwrap();
        assert_eq!(summary["mode"], "ephemeral_third_party");
        assert_eq!(next["routing_policy"]["revision"], 4);
        assert_eq!(
            next["agents"]["claude-vps-client-vault"]["claude_config_dir"],
            "/home/francois/.cache/bridget-vault-vps-client.mnt/claude"
        );
        assert_eq!(
            next["agents"]["codex-vps-client-vault"]["codex_home"],
            "/home/francois/.cache/bridget-vault-vps-client.mnt/codex"
        );
        assert_eq!(vault.skills_path, "/dev/shm/bridget-vps-client/skills");

        let serialized = serde_json::to_string_pretty(&next).unwrap();
        let parsed = crate::registry::AgentRegistry::from_json(&serialized, &reg_path)
            .expect("le registre généré doit passer toutes les validations AgentRegistry::from_json");
        assert!(parsed.machines().contains_key("vps-client"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn spec322_fleet_add_rejects_duplicate_machine_and_sha_mismatch() {
        let base = sample_registry();
        let dup = AddMachinePlanInput {
            machine_id: "cartae".into(),
            display_name: None,
            ssh_host: "cartae".into(),
            mode: DeploymentMode::Dedicated,
            remote_os: VaultOs::Linux,
            remote_user: "moi".into(),
            remote_home: "/home/moi".into(),
            engines: vec!["codex".into()],
            worker_id: None,
            credential_fingerprint: None,
        };
        let err = plan_registry_addition(&base, &dup).unwrap_err();
        assert!(err.contains("machine_already_in_federation"), "err={err}");

        let dir = std::env::temp_dir().join(format!("bridget-fadd-sha-{}", uuid::Uuid::new_v4()));
        crate::environment::ensure_private_directory(&dir).unwrap();
        let reg_path = dir.join("agents.json");
        let text = serde_json::to_string_pretty(&base).unwrap();
        write_private(&reg_path, text.as_bytes()).unwrap();
        let fresh = AddMachinePlanInput {
            machine_id: "srv-partage".into(),
            display_name: None,
            ssh_host: "srv-partage".into(),
            mode: DeploymentMode::SharedUser,
            remote_os: VaultOs::Linux,
            remote_user: "bridget_fr".into(),
            remote_home: "/home/bridget_fr".into(),
            engines: vec!["claude".into()],
            worker_id: None,
            credential_fingerprint: None,
        };
        let mismatch = apply_registry(&reg_path, &"0".repeat(64), &fresh).unwrap_err();
        assert!(mismatch.contains("registry_changed"), "mismatch={mismatch}");

        let real_sha = sha256_hex(text.as_bytes());
        let (backup, summary, vault) = apply_registry(&reg_path, &real_sha, &fresh).unwrap();
        assert!(backup.exists());
        assert_eq!(summary["machine_id"], "srv-partage");
        assert_eq!(vault.claude_config_dir, "/home/bridget_fr/.claude-bridget");
        let _ = fs::remove_dir_all(&dir);
    }
}
