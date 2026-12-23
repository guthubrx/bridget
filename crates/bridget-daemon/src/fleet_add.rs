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
    ensure_master_worker_credential, load_vault_record, save_vault_record,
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
    pub ssh_hostname: Option<String>,
    pub ssh_port: Option<u16>,
    pub mode: DeploymentMode,
    pub dedicated_unix_user: Option<String>,
    pub remote_os: VaultOs,
    pub remote_user: String,
    pub remote_home: String,
    pub engines: Vec<String>,
    pub worker_id: Option<String>,
    pub credential_fingerprint: Option<String>,
}

pub(crate) fn valid_unix_username(name: &str) -> bool {
    let s = name.trim();
    !s.is_empty()
        && s.len() <= 32
        && s.bytes().enumerate().all(|(idx, b)| {
            if idx == 0 {
                b.is_ascii_lowercase() || b == b'_'
            } else {
                b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' || b == b'-'
            }
        })
        && s != "root"
}

/// Résout les 2 axes indépendants (compte Unix + protection chiffrée) en un
/// `DeploymentMode` rétrocompatible + `remote_user` / `remote_home` effectifs.
pub(crate) fn resolve_axes_to_mode(
    encrypted_vault: bool,
    dedicated_unix_user: Option<&str>,
    remote_os: VaultOs,
    ssh_user: &str,
    ssh_home: &str,
) -> Result<(DeploymentMode, Option<String>, String, String), String> {
    let ded = dedicated_unix_user
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    if let Some(ref u) = ded
        && !valid_unix_username(u)
    {
        return Err(format!(
            "dedicated_user_invalid : nom de compte Unix « {u} » invalide (minuscules, chiffres, _ ou -, jamais root)."
        ));
    }
    let mode = if encrypted_vault {
        DeploymentMode::EphemeralThirdParty
    } else if ded.is_some() {
        DeploymentMode::SharedUser
    } else {
        DeploymentMode::Dedicated
    };
    let (eff_user, eff_home) = match &ded {
        Some(u) => {
            let home = match remote_os {
                VaultOs::Macos => format!("/Users/{u}"),
                VaultOs::Linux => format!("/home/{u}"),
            };
            (u.clone(), home)
        }
        None => (ssh_user.to_owned(), ssh_home.to_owned()),
    };
    Ok((mode, ded, eff_user, eff_home))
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

fn default_machine_policy(existing: Option<&serde_json::Map<String, Value>>) -> Value {
    if let Some(template) = existing.and_then(|map| {
        map.values()
            .find(|v| v.is_object() && v.get("enabled").and_then(Value::as_bool) == Some(true))
            .or_else(|| map.values().find(|v| v.is_object()))
    }) {
        let mut policy = template.clone();
        if let Some(obj) = policy.as_object_mut() {
            obj.insert("enabled".into(), json!(true));
            obj.insert(
                "automatic_axes".into(),
                json!({
                    "connection": true,
                    "effort": true,
                    "engine": true,
                    "machine": true,
                    "model": true
                }),
            );
            obj.insert(
                "fixed_values".into(),
                json!({
                    "connection_id": null,
                    "effort": null,
                    "engine": null,
                    "machine_id": null,
                    "model": null
                }),
            );
            if let Some(tel) = obj.get_mut("telemetry").and_then(Value::as_object_mut) {
                tel.insert("enabled".into(), json!(true));
            }
        }
        return policy;
    }
    json!({
        "enabled": true,
        "automatic_axes": {
            "connection": true,
            "effort": true,
            "engine": true,
            "machine": true,
            "model": true
        },
        "fixed_values": {
            "connection_id": null,
            "effort": null,
            "engine": null,
            "machine_id": null,
            "model": null
        },
        "decision_timeout_ms": 10000,
        "service_timeout_ms": 2000,
        "compilation_capacity": null,
        "decision_service": {
            "accessible": false,
            "enabled": false,
            "service_id": "laya"
        },
        "lightweight_decision": {
            "accessible": false,
            "connection_id": "claude-cartae",
            "effort": null,
            "enabled": false,
            "engine": "claude",
            "model": "claude-haiku-5-5"
        },
        "telemetry": {
            "cpu_saturation_percent": 90,
            "enabled": true,
            "max_age_secs": 30,
            "memory_available_min_percent": 10,
            "normalized_load_saturation_percent": 100
        }
    })
}

pub(crate) fn parse_git_version_ready(raw: &str) -> (Option<String>, bool) {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return (None, false);
    }
    let version = trimmed
        .strip_prefix("git version ")
        .unwrap_or(trimmed)
        .split_whitespace()
        .next()
        .unwrap_or("")
        .to_owned();
    if version.is_empty() {
        return (None, false);
    }
    let mut parts = version.split('.');
    let major = parts.next().and_then(|p| p.parse::<u32>().ok());
    let minor = parts.next().and_then(|p| p.parse::<u32>().ok());
    let ready = matches!((major, minor), (Some(maj), Some(min)) if (maj, min) >= (2, 44));
    (Some(version), ready)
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
        return Err(
            "machine_id_invalid : utilisez uniquement lettres, chiffres, tirets et underscores."
                .into(),
        );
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
        Some(fp)
            if fp.len() == 64
                && fp
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) =>
        {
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

    let mut vault_record = VaultRecord::build(
        machine,
        &input.ssh_host,
        input.mode,
        input.remote_os,
        &input.remote_user,
        &input.remote_home,
    );
    vault_record.dedicated_unix_user = input.dedicated_unix_user.clone();
    vault_record.ssh_hostname = input.ssh_hostname.clone();
    vault_record.ssh_port = input.ssh_port;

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
                    if let Some(pass_env) = obj.get_mut("pass_env").and_then(Value::as_array_mut) {
                        pass_env.retain(|v| v.as_str() != Some("CLAUDE_CONFIG_DIR"));
                    }
                } else if engine == "codex" {
                    obj.insert("codex_home".into(), json!(vault_record.codex_home));
                    if let Some(pass_env) = obj.get_mut("pass_env").and_then(Value::as_array_mut) {
                        pass_env.retain(|v| v.as_str() != Some("CODEX_HOME"));
                    }
                }
                let caps = obj.entry("capabilities").or_insert_with(|| json!({}));
                if let Some(caps_obj) = caps.as_object_mut() {
                    caps_obj.insert("account_profiles".into(), json!(true));
                }
            }
            if let Some(agents_map) = next["agents"].as_object_mut() {
                agents_map.insert(agent_type.clone(), def);
            }
            added_agent_defs.push(agent_type.clone());
        } else if let Some(agents_map) = next["agents"].as_object_mut()
            && !agents_map.contains_key(&agent_type)
        {
            agents_map.insert(
                agent_type.clone(),
                default_agent_template(engine, input.remote_os),
            );
            added_agent_defs.push(agent_type.clone());
        }
        allowed_agent_types.push(agent_type.clone());

        if let Some(policy) = next
            .get_mut("routing_policy")
            .and_then(Value::as_object_mut)
        {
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

    let mut machine_policy_added = false;
    if let Some(policy) = next
        .get_mut("routing_policy")
        .and_then(Value::as_object_mut)
    {
        let existing_policies = policy
            .get("machine_policies")
            .and_then(Value::as_object)
            .cloned();
        let default_mp = default_machine_policy(existing_policies.as_ref());
        let mp_entry = policy
            .entry("machine_policies")
            .or_insert_with(|| json!({}));
        if let Some(mp_map) = mp_entry.as_object_mut()
            && !mp_map.contains_key(machine)
        {
            mp_map.insert(machine.to_owned(), default_mp);
            machine_policy_added = true;
        }
        if (!added_connections.is_empty() || machine_policy_added)
            && let Some(rev) = policy.get("revision").and_then(Value::as_u64)
        {
            policy.insert("revision".into(), json!(rev + 1));
        }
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
        "dedicated_unix_user": input.dedicated_unix_user,
        "encrypted_vault": input.mode == DeploymentMode::EphemeralThirdParty,
        "remote_user": input.remote_user,
        "remote_home": input.remote_home,
        "worker_id": worker_id,
        "allowed_agent_types": allowed_agent_types,
        "agent_types_added": added_agent_defs,
        "connections_added": added_connections,
        "machine_policy_added": machine_policy_added,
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
    if crate::registry::catalogue_rows(&next) > crate::registry::MAX_CATALOGUE_ROWS_WRITTEN {
        return Err(format!(
            "account_registry_full : la liste des modèles de tous les comptes est pleine ({} lignes au plus). La machine n'a pas été ajoutée. Retirez d'abord un compte inutilisé.",
            crate::registry::MAX_CATALOGUE_ROWS_WRITTEN
        ));
    }
    Ok((next, summary, vault_record))
}

/// Parse la sortie JSON de `tailscale status --json` en liste triée de pairs.
pub(crate) fn parse_tailscale_status_json(raw: &str) -> Result<Value, String> {
    let parsed: Value =
        serde_json::from_str(raw).map_err(|e| format!("tailscale_json_invalid : {e}"))?;
    let self_uid = parsed["Self"]["UserID"]
        .as_i64()
        .map(|n| n.to_string())
        .or_else(|| parsed["Self"]["UserID"].as_u64().map(|n| n.to_string()))
        .unwrap_or_default();
    let users = parsed["User"].as_object();
    let self_login = users
        .and_then(|u| u.get(&self_uid))
        .and_then(|u| u["LoginName"].as_str())
        .unwrap_or("")
        .to_owned();
    let mut peers = Vec::new();
    if let Some(map) = parsed["Peer"].as_object() {
        for peer in map.values() {
            let hostname = peer["HostName"].as_str().unwrap_or("").trim().to_owned();
            if hostname.is_empty() {
                continue;
            }
            let dns_name = peer["DNSName"]
                .as_str()
                .unwrap_or("")
                .trim_end_matches('.')
                .to_owned();
            let ipv4 = peer["TailscaleIPs"]
                .as_array()
                .and_then(|arr| {
                    arr.iter()
                        .filter_map(|v| v.as_str())
                        .find(|ip| ip.contains('.'))
                })
                .unwrap_or("")
                .to_owned();
            if ipv4.is_empty() {
                continue;
            }
            let uid = peer["UserID"]
                .as_i64()
                .map(|n| n.to_string())
                .or_else(|| peer["UserID"].as_u64().map(|n| n.to_string()))
                .unwrap_or_default();
            let owner_login = users
                .and_then(|u| u.get(&uid))
                .and_then(|u| u["LoginName"].as_str())
                .unwrap_or("inconnu")
                .to_owned();
            let is_self_owner = !self_uid.is_empty() && uid == self_uid;
            let os = peer["OS"].as_str().unwrap_or("linux").to_owned();
            let online = peer["Online"].as_bool().unwrap_or(false);
            peers.push(json!({
                "hostname": hostname,
                "dns_name": dns_name,
                "ipv4": ipv4,
                "os": os,
                "online": online,
                "owner_login": owner_login,
                "is_self_owner": is_self_owner,
            }));
        }
    }
    peers.sort_by(|a, b| {
        let a_on = a["online"].as_bool().unwrap_or(false);
        let b_on = b["online"].as_bool().unwrap_or(false);
        b_on.cmp(&a_on)
            .then_with(|| a["hostname"].as_str().cmp(&b["hostname"].as_str()))
    });
    Ok(json!({
        "available": true,
        "self_login": self_login,
        "peers": peers,
    }))
}

/// Découvre les machines visibles sur Tailscale (optionnel : renvoie `available: false` si absent).
pub(crate) fn discover_tailscale_peers() -> Value {
    let candidates = [
        "tailscale",
        "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
        "/usr/local/bin/tailscale",
        "/opt/homebrew/bin/tailscale",
    ];
    for bin in candidates {
        if let Ok(out) = Command::new(bin)
            .args(["status", "--json"])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .output()
            && out.status.success()
        {
            let text = String::from_utf8_lossy(&out.stdout);
            if let Ok(val) = parse_tailscale_status_json(&text) {
                return val;
            }
        }
    }
    json!({
        "available": false,
        "self_login": "",
        "peers": [],
    })
}

/// Détecte le port SSH qui répond en mode non interactif parmi `[22, 2222]` si aucun port
/// n'a été imposé. Retourne le port trouvé (ou `22` par défaut si aucun ne répond encore).
pub(crate) fn detect_ssh_port(hostname: &str, user: &str, preferred: Option<u16>) -> u16 {
    if let Some(p) = preferred.filter(|p| *p > 0) {
        return p;
    }
    for port in [22u16, 2222u16] {
        let dest = if user.trim().is_empty() {
            hostname.trim().to_owned()
        } else {
            format!("{}@{}", user.trim(), hostname.trim())
        };
        let ok = Command::new("ssh")
            .args([
                "-o",
                "BatchMode=yes",
                "-o",
                "ConnectTimeout=4",
                "-o",
                "StrictHostKeyChecking=accept-new",
                "-p",
                &port.to_string(),
                &dest,
                "true",
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|s| s.success());
        if ok {
            return port;
        }
    }
    22
}

/// Sonde pré-vol SSH en lecture seule sur un serveur candidat.
pub(crate) fn preflight_host(ssh_target: &str) -> Result<Value, String> {
    preflight_host_with_hint(ssh_target, None, None)
}

pub(crate) fn preflight_host_with_hint(
    ssh_target: &str,
    detected_port: Option<u16>,
    is_self_owner_hint: Option<bool>,
) -> Result<Value, String> {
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
GIT_VER=""
if [ -x "$HOME_DIR/.local/lib/bridget-tools/git-current/bin/git" ]; then
  GIT_VER=$("$HOME_DIR/.local/lib/bridget-tools/git-current/bin/git" --version 2>/dev/null || true)
elif command -v git >/dev/null 2>&1; then
  GIT_VER=$(git --version 2>/dev/null || true)
fi
HAS_SUDO_NOPASS=$(sudo -n true >/dev/null 2>&1 && echo 1 || echo 0)
EXISTING_CLAUDE=$([ -d "$HOME_DIR/.claude" ] && echo 1 || echo 0)
EXISTING_CODEX=$([ -d "$HOME_DIR/.codex" ] && echo 1 || echo 0)
EXISTING_BRIDGET=$([ -d "$HOME_DIR/.cache/bridget-core" ] && echo 1 || echo 0)
SHM_FREE_MB=0
if [ -d /dev/shm ]; then SHM_FREE_MB=$(df -Pm /dev/shm 2>/dev/null | awk 'NR==2{print $4}'); fi
DISK_FREE_MB=$(df -Pm "$HOME_DIR" 2>/dev/null | awk 'NR==2{print $4}')
OTHER_USERS=$(who 2>/dev/null | awk '{print $1}' | sort -u | wc -l | tr -d ' ')
printf 'OS=%s\nARCH=%s\nHOST=%s\nUSER=%s\nHOME=%s\nHAS_CLAUDE=%s\nHAS_CODEX=%s\nHAS_AGY=%s\nHAS_AGENT=%s\nHAS_BRIDGET=%s\nHAS_GOCRYPTFS=%s\nHAS_HDIUTIL=%s\nGIT_VER=%s\nHAS_SUDO_NOPASS=%s\nEXISTING_CLAUDE=%s\nEXISTING_CODEX=%s\nEXISTING_BRIDGET=%s\nSHM_FREE_MB=%s\nDISK_FREE_MB=%s\nOTHER_USERS=%s\n' \
  "$OS" "$ARCH" "$HOST" "$USER_NAME" "$HOME_DIR" \
  "$HAS_CLAUDE" "$HAS_CODEX" "$HAS_AGY" "$HAS_AGENT" "$HAS_BRIDGET" \
  "$HAS_GOCRYPTFS" "$HAS_HDIUTIL" "$GIT_VER" "$HAS_SUDO_NOPASS" \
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
    let num = |k: &str| kv.get(k).and_then(|s| s.parse::<u64>().ok()).unwrap_or(0);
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

    let has_sudo_nopass = flag("HAS_SUDO_NOPASS");
    let is_third_party = is_self_owner_hint == Some(false) || existing_claude || existing_codex;
    let can_create_dedicated_user = has_sudo_nopass && !is_macos;
    let recommended_protection = if is_third_party {
        "encrypted_vault"
    } else {
        "standard"
    };
    let recommended_unix_account = if is_third_party && can_create_dedicated_user {
        "dedicated_user"
    } else {
        "current_user"
    };
    let recommended_mode = if recommended_protection == "encrypted_vault" {
        DeploymentMode::EphemeralThirdParty
    } else if recommended_unix_account == "dedicated_user" {
        DeploymentMode::SharedUser
    } else {
        DeploymentMode::Dedicated
    };

    let (git_version, git_ready) =
        parse_git_version_ready(kv.get("GIT_VER").map(String::as_str).unwrap_or(""));

    let mut warnings = Vec::new();
    if !git_ready {
        let detected = git_version.as_deref().unwrap_or("absent");
        warnings.push(format!(
            "Git 2.44 ou plus est requis pour les missions distantes Bridget (detecte : {detected}). Installer git >= 2.44 dans ~/.local/lib/bridget-tools/git-current/bin ou mettre a jour le paquet git."
        ));
    }
    if existing_claude || existing_codex {
        warnings.push(
            "Des profils Claude/Codex existent déjà sur ce compte distant : la protection par coffre chiffré (et/ou un compte Unix dédié) évite toute interférence avec ces profils.".to_owned(),
        );
    }
    if !is_macos && !has_gocryptfs {
        warnings.push(
            "gocryptfs n'est pas encore installé sur ce serveur Linux : requis pour le coffre chiffré sur disque (installable sans sudo dans ~/.local/bin/gocryptfs).".to_owned(),
        );
    }
    if !has_sudo_nopass && !is_macos {
        warnings.push(
            "sudo sans mot de passe non détecté : la création automatique d'un compte Unix dédié n'est pas disponible, mais le coffre chiffré fonctionne sans sudo.".to_owned(),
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
        "detected_port": detected_port.unwrap_or(22),
        "os": os,
        "arch": arch,
        "remote_hostname": remote_host,
        "remote_user": remote_user,
        "remote_home": remote_home,
        "detected_engines": detected_engines,
        "has_bridget": flag("HAS_BRIDGET"),
        "git_version": git_version,
        "git_ready": git_ready,
        "has_sudo_nopass": has_sudo_nopass,
        "can_create_dedicated_user": can_create_dedicated_user,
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
        "recommended_unix_account": recommended_unix_account,
        "recommended_protection": recommended_protection,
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
    let tmp = parent.join(format!(".fleet-add-{}.tmp", uuid::Uuid::new_v4().simple()));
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
    let mut ssh_hostname: Option<String> = None;
    let mut ssh_port: Option<u16> = None;
    let mut mode_explicit: Option<DeploymentMode> = None;
    let mut encrypted_vault_opt: Option<bool> = None;
    let mut dedicated_unix_user: Option<String> = None;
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
            "--ssh-hostname" if i + 1 < args.len() => {
                ssh_hostname = Some(args[i + 1].clone());
                i += 1;
            }
            "--ssh-port" if i + 1 < args.len() => {
                ssh_port = args[i + 1].parse::<u16>().ok().filter(|p| *p > 0);
                i += 1;
            }
            "--mode" if i + 1 < args.len() => {
                mode_explicit = Some(DeploymentMode::parse(&args[i + 1])?);
                i += 1;
            }
            "--encrypted-vault" => encrypted_vault_opt = Some(true),
            "--standard-protection" => encrypted_vault_opt = Some(false),
            "--dedicated-user" if i + 1 < args.len() => {
                let u = args[i + 1].trim().to_owned();
                if !u.is_empty() {
                    dedicated_unix_user = Some(u);
                }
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
        "usage : bridget fleet add-machine <machine> --host <ssh> [--encrypted-vault|--standard-protection] [--dedicated-user <user>] [--apply --expect-sha <sha>]",
    )?;
    let ssh_host = ssh_host.unwrap_or_else(|| machine.clone());
    let base_home = remote_home.unwrap_or_else(|| match remote_os {
        VaultOs::Macos => format!("/Users/{remote_user}"),
        VaultOs::Linux => format!("/home/{remote_user}"),
    });
    let encrypted_vault = encrypted_vault_opt.unwrap_or(matches!(
        mode_explicit,
        Some(DeploymentMode::EphemeralThirdParty)
    ));
    let (mode, dedicated_unix_user, eff_user, eff_home) =
        if encrypted_vault_opt.is_some() || dedicated_unix_user.is_some() {
            resolve_axes_to_mode(
                encrypted_vault,
                dedicated_unix_user.as_deref(),
                remote_os,
                &remote_user,
                &base_home,
            )?
        } else {
            (
                mode_explicit.unwrap_or(DeploymentMode::Dedicated),
                None,
                remote_user,
                base_home,
            )
        };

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
    let value: Value = serde_json::from_str(&raw).map_err(|e| format!("registry_invalid : {e}"))?;

    let cred_fp = if apply {
        let (_, fp, _) = ensure_master_worker_credential(&namespace_root, &machine)?;
        Some(fp)
    } else {
        None
    };

    let input = AddMachinePlanInput {
        machine_id: machine.clone(),
        display_name,
        ssh_host,
        ssh_hostname,
        ssh_port,
        mode,
        dedicated_unix_user,
        remote_os,
        remote_user: eff_user,
        remote_home: eff_home,
        engines,
        worker_id: None,
        credential_fingerprint: cred_fp,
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

/// Prépare le serveur distant en 1 clic : compte Unix dédié optionnel (via sudo),
/// copie du binaire `bridget`, secret worker (`0600`), registre minimal et service
/// `bridget-worker-<id>.service` (`systemd --user`, `KillMode=process`, `SendSIGKILL=no`).
pub(crate) fn install_worker_remote(
    machine_id: &str,
    ssh_alias: &str,
    worker_credential_secret: &str,
    worker_agents_json: &str,
    dedicated_unix_user: Option<&str>,
    local_linux_binary: Option<&Path>,
) -> Result<Value, String> {
    if !crate::accounts_connect::valid_machine_id(machine_id) {
        return Err("machine_id_invalid".into());
    }
    let sh_q = crate::accounts_connect::sh_quote;
    let mut steps = Vec::new();

    // 1. Sonde rapide de l'hôte distant (OS/arch/user).
    let probe = preflight_host(ssh_alias)?;
    let os = probe["os"].as_str().unwrap_or("Linux").to_owned();
    let arch = probe["arch"].as_str().unwrap_or("x86_64").to_owned();
    let ssh_user = probe["remote_user"].as_str().unwrap_or("moi").to_owned();
    let is_macos = VaultOs::parse(&os) == VaultOs::Macos;

    // 2. Optionnel : création du compte Unix dédié si demandé et différent du compte SSH courant.
    let mut effective_user = ssh_user.clone();
    let mut effective_ssh_dest = ssh_alias.to_owned();
    if let Some(ded) = dedicated_unix_user.map(str::trim).filter(|s| !s.is_empty())
        && ded != ssh_user
    {
        if is_macos {
            return Err(
                "dedicated_user_macos_unsupported : la création automatique d'un compte Unix dédié n'est supportée que sur Linux.".into(),
            );
        }
        if !valid_unix_username(ded) {
            return Err(format!("dedicated_user_invalid : « {ded} »"));
        }
        let ded_q = sh_q(ded);
        let create_script = format!(
            r#"set -eu
if ! id -u {ded_q} >/dev/null 2>&1; then
  sudo -n useradd -m -s /bin/bash {ded_q}
fi
sudo -n chmod 700 "/home/"{ded_q}
sudo -n mkdir -p -m 700 "/home/"{ded_q}"/.ssh"
if [ -f "$HOME/.ssh/authorized_keys" ]; then
  sudo -n cp "$HOME/.ssh/authorized_keys" "/home/"{ded_q}"/.ssh/authorized_keys"
  sudo -n chmod 600 "/home/"{ded_q}"/.ssh/authorized_keys"
fi
sudo -n chown -R {ded_q}":"{ded_q} "/home/"{ded_q}"/.ssh"
sudo -n loginctl enable-linger {ded_q} >/dev/null 2>&1 || true
printf 'DEDICATED_OK=%s\n' {ded_q}
"#
        );
        let out = Command::new("ssh")
            .args([
                "-o",
                "BatchMode=yes",
                "-o",
                "ConnectTimeout=10",
                ssh_alias,
                "sh",
                "-c",
                &create_script,
            ])
            .stdin(Stdio::null())
            .output()
            .map_err(|e| format!("ssh_dedicated_user_failed : {e}"))?;
        if !out.status.success() {
            return Err(format!(
                "dedicated_user_create_failed : {}",
                String::from_utf8_lossy(&out.stderr).trim()
            ));
        }
        effective_user = ded.to_owned();
        effective_ssh_dest = format!("{ded}@{ssh_alias}");
        steps.push(json!({"step": "dedicated_unix_user", "status": "ok", "user": ded}));
    }

    // 3. Copie du binaire `bridget` si absent ou obsolète sur la cible (Linux x86_64 ou macOS arm64).
    let bin_source: Option<PathBuf> = if !is_macos && arch == "x86_64" {
        local_linux_binary
            .map(Path::to_path_buf)
            .filter(|p| p.is_file())
    } else if is_macos && arch == "arm64" {
        std::env::current_exe().ok().filter(|p| p.is_file())
    } else {
        None
    };

    if let Some(src_bin) = bin_source {
        let mk = Command::new("ssh")
            .args([
                "-o",
                "BatchMode=yes",
                "-o",
                "ConnectTimeout=10",
                &effective_ssh_dest,
                "mkdir -p -m 700 \"$HOME/.local/bin\" \"$HOME/.config/bridget\" \"$HOME/.cache/bridget-core\" \"$HOME/.local/share/bridget-worker\"",
            ])
            .stdin(Stdio::null())
            .output()
            .map_err(|e| format!("ssh_mkdir_failed : {e}"))?;
        if !mk.status.success() {
            return Err(format!(
                "remote_mkdir_failed : {}",
                String::from_utf8_lossy(&mk.stderr).trim()
            ));
        }
        let scp_target = format!("{effective_ssh_dest}:.local/bin/bridget.new");
        let scp = Command::new("scp")
            .args([
                "-o",
                "BatchMode=yes",
                "-o",
                "ConnectTimeout=15",
                &src_bin.display().to_string(),
                &scp_target,
            ])
            .stdin(Stdio::null())
            .output()
            .map_err(|e| format!("scp_binary_failed : {e}"))?;
        if !scp.status.success() {
            return Err(format!(
                "scp_binary_failed : {}",
                String::from_utf8_lossy(&scp.stderr).trim()
            ));
        }
        let mv = Command::new("ssh")
            .args([
                "-o",
                "BatchMode=yes",
                "-o",
                "ConnectTimeout=10",
                &effective_ssh_dest,
                "chmod 755 \"$HOME/.local/bin/bridget.new\" && mv -f \"$HOME/.local/bin/bridget.new\" \"$HOME/.local/bin/bridget\"",
            ])
            .stdin(Stdio::null())
            .output()
            .map_err(|e| format!("ssh_install_bin_failed : {e}"))?;
        if !mv.status.success() {
            return Err(format!(
                "ssh_install_bin_failed : {}",
                String::from_utf8_lossy(&mv.stderr).trim()
            ));
        }
        steps.push(json!({"step": "binary_installed", "status": "ok", "os": os, "arch": arch}));
    } else {
        steps.push(json!({
            "step": "binary_installed",
            "status": "skipped",
            "detail": format!("Aucun binaire précompilé local trouvé pour {os}/{arch} ; vérifiez ~/.local/bin/bridget sur la cible.")
        }));
    }

    // 4. Écriture du secret worker (0600 via stdin, jamais dans argv) et du registre minimal.
    let m_q = sh_q(machine_id);
    let write_cred_cmd = format!(
        "set -eu; umask 077; mkdir -p -m 700 \"$HOME/.config/bridget\"; cat > \"$HOME/.config/bridget/worker-\"{m_q}\".credential\"; chmod 600 \"$HOME/.config/bridget/worker-\"{m_q}\".credential\""
    );
    let mut cred_child = Command::new("ssh")
        .args([
            "-o",
            "BatchMode=yes",
            "-o",
            "ConnectTimeout=10",
            &effective_ssh_dest,
            "sh",
            "-c",
            &write_cred_cmd,
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("ssh_cred_spawn_failed : {e}"))?;
    if let Some(mut stdin) = cred_child.stdin.take() {
        let _ = stdin.write_all(worker_credential_secret.trim().as_bytes());
        let _ = stdin.write_all(b"\n");
    }
    let cred_out = cred_child
        .wait_with_output()
        .map_err(|e| format!("ssh_cred_wait_failed : {e}"))?;
    if !cred_out.status.success() {
        return Err(format!(
            "worker_credential_write_failed : {}",
            String::from_utf8_lossy(&cred_out.stderr).trim()
        ));
    }

    let write_reg_cmd = format!(
        "set -eu; umask 077; cat > \"$HOME/.config/bridget/worker-\"{m_q}\"-agents.json\"; chmod 600 \"$HOME/.config/bridget/worker-\"{m_q}\"-agents.json\""
    );
    let mut reg_child = Command::new("ssh")
        .args([
            "-o",
            "BatchMode=yes",
            "-o",
            "ConnectTimeout=10",
            &effective_ssh_dest,
            "sh",
            "-c",
            &write_reg_cmd,
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("ssh_reg_spawn_failed : {e}"))?;
    if let Some(mut stdin) = reg_child.stdin.take() {
        let _ = stdin.write_all(worker_agents_json.as_bytes());
    }
    let reg_out = reg_child
        .wait_with_output()
        .map_err(|e| format!("ssh_reg_wait_failed : {e}"))?;
    if !reg_out.status.success() {
        return Err(format!(
            "worker_registry_write_failed : {}",
            String::from_utf8_lossy(&reg_out.stderr).trim()
        ));
    }
    steps.push(json!({"step": "worker_config", "status": "ok"}));

    // 5. Service systemd --user sur Linux (KillMode=process, SendSIGKILL=no, UMask=0077).
    if !is_macos {
        let unit_name = format!("bridget-worker-{machine_id}.service");
        let unit_cmd = format!(
            r#"set -eu
umask 077
HOME_DIR="$HOME"
mkdir -p "$HOME_DIR/.config/systemd/user" "$HOME_DIR/.local/share/bridget-worker/"{m_q} "$HOME_DIR/.cache/bridget-core"
cat > "$HOME_DIR/.config/systemd/user/bridget-worker-"{m_q}".service" <<EOF
[Unit]
Description=Bridget worker {machine_id}
After=network-online.target

[Service]
Environment="PATH=$HOME_DIR/.local/lib/bridget-tools/git-current/bin:$HOME_DIR/.local/bin:$HOME_DIR/.cargo/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
Type=simple
WorkingDirectory=$HOME_DIR
ExecStart=$HOME_DIR/.local/bin/bridget worker --machine-id {machine_id} --worker-id worker-{machine_id} --provisioning-revision 1 --credential-file $HOME_DIR/.config/bridget/worker-{machine_id}.credential --state-root $HOME_DIR/.local/share/bridget-worker/{machine_id} --registry-file $HOME_DIR/.config/bridget/worker-{machine_id}-agents.json --master-socket $HOME_DIR/.cache/bridget-core/bridget.sock
UMask=0077
Nice=10
Restart=on-failure
RestartSec=5
KillMode=process
KillSignal=SIGTERM
SendSIGKILL=no
TimeoutStopSec=30

[Install]
WantedBy=default.target
EOF
export XDG_RUNTIME_DIR="${{XDG_RUNTIME_DIR:-/run/user/$(id -u)}}"
systemctl --user daemon-reload
systemctl --user enable --now "bridget-worker-"{m_q}".service"
systemctl --user is-active "bridget-worker-"{m_q}".service" || true
"#
        );
        let svc_out = Command::new("ssh")
            .args([
                "-o",
                "BatchMode=yes",
                "-o",
                "ConnectTimeout=15",
                &effective_ssh_dest,
                "sh",
                "-c",
                &unit_cmd,
            ])
            .stdin(Stdio::null())
            .output()
            .map_err(|e| format!("ssh_systemd_failed : {e}"))?;
        let active_str = String::from_utf8_lossy(&svc_out.stdout).trim().to_owned();
        if svc_out.status.success() {
            steps.push(json!({"step": "systemd_worker", "status": "ok", "unit": unit_name, "active": active_str}));
        } else {
            steps.push(json!({
                "step": "systemd_worker",
                "status": "warning",
                "unit": unit_name,
                "detail": String::from_utf8_lossy(&svc_out.stderr).trim().to_owned()
            }));
        }
    } else {
        steps.push(json!({
            "step": "launchd_worker",
            "status": "manual_hint",
            "detail": format!("Sur macOS distant, lancez le worker avec : ~/.local/bin/bridget worker --machine-id {machine_id} --worker-id worker-{machine_id} --provisioning-revision 1 --credential-file ~/.config/bridget/worker-{machine_id}.credential --state-root ~/.local/share/bridget-worker/{machine_id} --registry-file ~/.config/bridget/worker-{machine_id}-agents.json --master-socket ~/.cache/bridget-core/bridget.sock")
        }));
    }

    Ok(json!({
        "status": "ok",
        "machine_id": machine_id,
        "effective_user": effective_user,
        "ssh_target": effective_ssh_dest,
        "steps": steps,
    }))
}

/// Construit le registre minimal d'un worker depuis le registre maitre, en
/// incluant sa tranche de `routing_policy` (`connections`, `model_catalog`,
/// `machine_policies`) pour que `candidate_probe` aboutisse immediatement.
pub(crate) fn build_worker_registry(reg: &Value, machine: &str) -> Result<Value, String> {
    let Some(m_entry) = reg["machines"].get(machine) else {
        return Err(format!(
            "machine_not_in_federation : « {machine} » n'est pas dans agents.json."
        ));
    };
    let allowed: Vec<String> = m_entry["allowed_agent_types"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|v| v.as_str().map(str::to_owned))
        .collect();
    let mut sub_agents = serde_json::Map::new();
    if let Some(all_agents) = reg["agents"].as_object() {
        for name in &allowed {
            if let Some(def) = all_agents.get(name) {
                sub_agents.insert(name.clone(), def.clone());
            }
        }
    }
    let mut worker_registry = json!({
        "agents": sub_agents,
        "machines": {
            machine: m_entry.clone()
        }
    });
    if let Some(policy) = reg.get("routing_policy").and_then(Value::as_object) {
        let mut machine_conns = Vec::new();
        let mut conn_ids = BTreeSet::new();
        if let Some(conns) = policy.get("connections").and_then(Value::as_array) {
            for conn in conns {
                if conn.get("machine_id").and_then(Value::as_str) == Some(machine) {
                    if let Some(cid) = conn.get("connection_id").and_then(Value::as_str) {
                        conn_ids.insert(cid.to_owned());
                    }
                    machine_conns.push(conn.clone());
                }
            }
        }
        let mut machine_catalog = serde_json::Map::new();
        if let Some(catalog) = policy.get("model_catalog").and_then(Value::as_object) {
            for cid in &conn_ids {
                if let Some(models) = catalog.get(cid) {
                    machine_catalog.insert(cid.clone(), models.clone());
                }
            }
        }
        let existing_policies = policy.get("machine_policies").and_then(Value::as_object);
        let machine_policy = existing_policies
            .and_then(|mp| mp.get(machine))
            .cloned()
            .unwrap_or_else(|| default_machine_policy(existing_policies));
        let mut mp_map = serde_json::Map::new();
        mp_map.insert(machine.to_owned(), machine_policy);
        worker_registry["routing_policy"] = json!({
            "version": policy.get("version").cloned().unwrap_or_else(|| json!(2)),
            "revision": policy.get("revision").cloned().unwrap_or_else(|| json!(1)),
            "enabled": policy.get("enabled").cloned().unwrap_or(Value::Bool(true)),
            "connections": machine_conns,
            "model_catalog": machine_catalog,
            "machine_policies": mp_map,
        });
    }
    Ok(worker_registry)
}

/// CLI maître : `bridget fleet worker-bundle <machine> [--json]`, retourne le secret
/// worker et le registre minimal extrait de `agents.json` pour installation par la console.
pub(crate) fn run_worker_bundle_cli(args: &[String]) -> Result<Value, String> {
    let machine = args
        .iter()
        .find(|a| !a.starts_with('-'))
        .cloned()
        .ok_or("usage : bridget fleet worker-bundle <machine> [--json]")?;
    if !crate::accounts_connect::valid_machine_id(&machine) {
        return Err("machine_id_invalid".into());
    }
    let config = crate::daemon::DaemonConfig::default();
    let namespace_root = config
        .db_path
        .parent()
        .ok_or("namespace_root_unavailable")?
        .to_path_buf();
    crate::heavy_work::require_local_master_authority(&namespace_root, &config.socket_path)?;
    let registry_path = namespace_root.join("agents.json");
    let raw = crate::registry::read_private_registry(&registry_path)?;
    let reg: Value = serde_json::from_str(&raw).map_err(|e| format!("registry_invalid : {e}"))?;
    let Some(m_entry) = reg["machines"].get(&machine) else {
        return Err(format!(
            "machine_not_in_federation : « {machine} » n'est pas dans agents.json."
        ));
    };
    let (secret, fp, _) = ensure_master_worker_credential(&namespace_root, &machine)?;
    let worker_registry = build_worker_registry(&reg, &machine)?;
    let vault_rec = load_vault_record(&namespace_root, &machine).ok().flatten();
    Ok(json!({
        "machine_id": machine,
        "worker_id": m_entry["worker_id"].as_str().unwrap_or(""),
        "credential_secret": secret,
        "credential_fingerprint": fp,
        "registry_fingerprint_matches": m_entry["credential_fingerprint"].as_str() == Some(fp.as_str()),
        "worker_registry_json": serde_json::to_string_pretty(&worker_registry).map_err(|e| e.to_string())?,
        "dedicated_unix_user": vault_rec.as_ref().and_then(|v| v.dedicated_unix_user.clone()),
        "remote_user": vault_rec.as_ref().map(|v| v.remote_user.clone()),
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
            ssh_hostname: Some("100.68.151.98".into()),
            ssh_port: Some(22),
            mode: DeploymentMode::EphemeralThirdParty,
            dedicated_unix_user: Some("francois".into()),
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
        let parsed = crate::registry::AgentRegistry::from_json(&serialized, &reg_path).expect(
            "le registre généré doit passer toutes les validations AgentRegistry::from_json",
        );
        assert!(parsed.machines().contains_key("vps-client"));

        // Régression : si le profil de base hérite CLAUDE_CONFIG_DIR ou CODEX_HOME
        // dans pass_env, l'agent isolé/coffre doit les retirer pour passer la validation.
        let mut base_with_env = sample_registry();
        base_with_env["agents"]["claude"]["pass_env"] = json!(["CLAUDE_CONFIG_DIR", "CUSTOM_FLAG"]);
        base_with_env["agents"]["codex"]["pass_env"] = json!(["CODEX_HOME", "CUSTOM_FLAG"]);
        let (next2, _, _) = plan_registry_addition(&base_with_env, &input).unwrap();
        assert_eq!(
            next2["agents"]["claude-vps-client-vault"]["pass_env"],
            json!(["CUSTOM_FLAG"])
        );
        assert_eq!(
            next2["agents"]["codex-vps-client-vault"]["pass_env"],
            json!(["CUSTOM_FLAG"])
        );
        let serialized2 = serde_json::to_string_pretty(&next2).unwrap();
        crate::registry::AgentRegistry::from_json(&serialized2, &reg_path)
            .expect("le registre coffre doit être valide même si pass_env source hérite CLAUDE_CONFIG_DIR/CODEX_HOME");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn spec322_fleet_add_rejects_duplicate_machine_and_sha_mismatch() {
        let base = sample_registry();
        let dup = AddMachinePlanInput {
            machine_id: "cartae".into(),
            display_name: None,
            ssh_host: "cartae".into(),
            ssh_hostname: None,
            ssh_port: None,
            mode: DeploymentMode::Dedicated,
            dedicated_unix_user: None,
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
            ssh_hostname: None,
            ssh_port: None,
            mode: DeploymentMode::SharedUser,
            dedicated_unix_user: Some("bridget_fr".into()),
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

    #[test]
    fn spec322_axes_combine_dedicated_user_and_encrypted_vault() {
        let (mode, ded, user, home) = resolve_axes_to_mode(
            true,
            Some("bridget_francois"),
            VaultOs::Linux,
            "invite",
            "/home/invite",
        )
        .unwrap();
        assert_eq!(mode, DeploymentMode::EphemeralThirdParty);
        assert_eq!(ded.as_deref(), Some("bridget_francois"));
        assert_eq!(user, "bridget_francois");
        assert_eq!(home, "/home/bridget_francois");

        assert!(
            resolve_axes_to_mode(true, Some("root"), VaultOs::Linux, "invite", "/home/invite")
                .is_err(),
            "root doit être refusé comme compte dédié"
        );
    }

    #[test]
    fn spec322_tailscale_json_parser_separates_self_and_third_party() {
        let sample = json!({
            "Self": { "UserID": 1001 },
            "User": {
                "1001": { "LoginName": "guthubrx@github" },
                "2002": { "LoginName": "compte-x@example.com" }
            },
            "Peer": {
                "p1": {
                    "HostName": "ines",
                    "DNSName": "ines.tail51c5b0.ts.net.",
                    "TailscaleIPs": ["100.68.151.98"],
                    "OS": "linux",
                    "Online": true,
                    "UserID": 2002
                },
                "p2": {
                    "HostName": "bridget-cartae",
                    "DNSName": "bridget-cartae.tailcfbac4.ts.net.",
                    "TailscaleIPs": ["100.114.71.70"],
                    "OS": "linux",
                    "Online": true,
                    "UserID": 1001
                }
            }
        });
        let parsed = parse_tailscale_status_json(&sample.to_string()).unwrap();
        assert_eq!(parsed["available"], true);
        assert_eq!(parsed["self_login"], "guthubrx@github");
        let peers = parsed["peers"].as_array().unwrap();
        assert_eq!(peers.len(), 2);
        let ines = peers.iter().find(|p| p["hostname"] == "ines").unwrap();
        assert_eq!(ines["is_self_owner"], false);
        assert_eq!(ines["ipv4"], "100.68.151.98");
        let cartae = peers
            .iter()
            .find(|p| p["hostname"] == "bridget-cartae")
            .unwrap();
        assert_eq!(cartae["is_self_owner"], true);
    }

    #[test]
    fn fleet_add_populates_machine_policy_and_worker_bundle_routing_policy() {
        let dir = std::env::temp_dir().join(format!("bridget-fadd-rp-{}", uuid::Uuid::new_v4()));
        crate::environment::ensure_private_directory(&dir).unwrap();
        let reg_path = dir.join("agents.json");
        let base = sample_registry();
        let input = AddMachinePlanInput {
            machine_id: "berges".into(),
            display_name: Some("Berges".into()),
            ssh_host: "berges".into(),
            ssh_hostname: Some("100.72.245.86".into()),
            ssh_port: Some(22),
            mode: DeploymentMode::Dedicated,
            dedicated_unix_user: None,
            remote_os: VaultOs::Linux,
            remote_user: "moi".into(),
            remote_home: "/home/moi".into(),
            engines: vec!["codex".into(), "claude".into(), "antigravity".into()],
            worker_id: None,
            credential_fingerprint: None,
        };
        let (next, summary, _) = plan_registry_addition(&base, &input).unwrap();
        // Une liste pleine refuse l'ajout avec son motif, au lieu de la dépasser.
        let mut full = base.clone();
        full["routing_policy"]["model_catalog"]["plein"] = (0
            ..crate::registry::MAX_CATALOGUE_ROWS_WRITTEN)
            .map(|index| json!({"model": format!("modele-{index}")}))
            .collect();
        assert!(
            plan_registry_addition(&full, &input)
                .unwrap_err()
                .starts_with("account_registry_full")
        );
        assert_eq!(summary["machine_policy_added"], true);
        assert_eq!(
            next["routing_policy"]["machine_policies"]["berges"]["enabled"],
            true
        );
        assert!(next["agents"].get("antigravity").is_some());

        let worker_reg = build_worker_registry(&next, "berges").unwrap();
        let worker_text = serde_json::to_string_pretty(&worker_reg).unwrap();
        let parsed = crate::registry::AgentRegistry::from_json(&worker_text, &reg_path)
            .expect("le registre worker genere doit etre valide et complet");
        let rp = parsed
            .routing_policy()
            .expect("routing_policy doit etre present dans worker-bundle");
        assert!(rp.enabled);
        assert!(
            rp.machine_policies
                .get("berges")
                .is_some_and(|mp| mp.enabled),
            "machine_policies[berges] doit etre actif dans le worker-bundle"
        );
        assert!(
            parsed
                .routing_candidates()
                .is_some_and(|cands| cands.len() >= 3),
            "les candidats routables de berges doivent etre presents"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn preflight_git_version_parser_enforces_2_44_minimum() {
        assert_eq!(
            parse_git_version_ready("git version 2.56.0"),
            (Some("2.56.0".into()), true)
        );
        assert_eq!(
            parse_git_version_ready("git version 2.44.0"),
            (Some("2.44.0".into()), true)
        );
        assert_eq!(
            parse_git_version_ready("git version 2.43.0"),
            (Some("2.43.0".into()), false)
        );
        assert_eq!(parse_git_version_ready(""), (None, false));
    }
}
