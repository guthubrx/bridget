//! Connexion et changement de compte facilités multi-machines et multi-fournisseurs.
//!
//! Fournit :
//! - `bridget accounts status [--json]` : diagnostic parallèle sur les machines connues
//! - `bridget accounts login [--connection ID] [--machine M] [--from C --prepare-id N] [--logout-first]`
//! - `bridget accounts ui` : fenêtre web strictement locale (`127.0.0.1`, jeton aléatoire)
//!
//! Aucun jeton ni secret n'est stocké par Bridget : chaque fournisseur conserve
//! ses propres identifiants dans son dossier privé ou son trousseau système.

use crate::cli_table::table_println as println;
use crate::registry::AgentRegistry;
use bridget_transport::protocol::{DaemonToWrapper, WrapperToDaemon};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct FederationMaster {
    pub host: String,
    pub core_dir: PathBuf,
    pub is_local: bool,
}

impl FederationMaster {
    pub(crate) fn registry_path(&self) -> PathBuf {
        self.core_dir.join("agents.json")
    }

    pub(crate) fn arbitrage_path(&self) -> PathBuf {
        self.core_dir.join("account-arbitrage.json")
    }

    pub(crate) fn db_path(&self) -> PathBuf {
        self.core_dir.join("bridget.db")
    }

    pub(crate) fn is_master_host(&self, machine_id: &str) -> bool {
        self.host == machine_id
    }
}

/// Dossier core local (`$BRIDGET_HOME`, sinon `$HOME/.cache/bridget-core`).
pub(crate) fn local_core_dir() -> Option<PathBuf> {
    if let Ok(home_dir) = std::env::var("BRIDGET_HOME")
        && !home_dir.trim().is_empty()
    {
        return Some(PathBuf::from(home_dir.trim()));
    }
    if let Ok(home) = std::env::var("HOME")
        && !home.trim().is_empty()
    {
        return Some(
            PathBuf::from(home.trim())
                .join(".cache")
                .join("bridget-core"),
        );
    }
    None
}

/// Déduit le dossier utilisateur (`home_prefix`) depuis un chemin de registre
/// (ex. `/Users/alice/.cache/bridget-core/...` -> `/Users/alice`,
/// `/home/bob/.config/bridget/agents.json` -> `/home/bob`), sans nom d'utilisateur en dur.
pub(crate) fn derive_home_prefix_from_path(registry_path: &str) -> Option<String> {
    for marker in ["/.cache/", "/.config/"] {
        if let Some((prefix, _)) = registry_path.split_once(marker)
            && !prefix.is_empty()
        {
            return Some(prefix.to_string());
        }
    }
    None
}

fn query_live_daemon_identity() -> Option<(String, Option<PathBuf>)> {
    if cfg!(test) {
        return None;
    }
    let ns = crate::environment::Namespace::from_environment().ok()?;
    let mut conn = crate::communication::client::DaemonConnection::connect_until(
        &ns.socket,
        Instant::now() + Duration::from_millis(1200),
    )
    .ok()?;
    match conn
        .exchange(&WrapperToDaemon::DaemonIdentityRequest)
        .ok()?
    {
        DaemonToWrapper::DaemonIdentityReport { host, db_path, .. }
            if bridget_core::host_is_attested(&host) && valid_machine_id(&host) =>
        {
            let dir = Path::new(&db_path)
                .parent()
                .filter(|p| !p.as_os_str().is_empty())
                .map(Path::to_path_buf);
            Some((host, dir))
        }
        _ => None,
    }
}

fn resolve_federation_master_from_parts(
    local_machine: &str,
    env_master: Option<&str>,
    env_core_dir: Option<&str>,
    daemon_identity: Option<(String, Option<PathBuf>)>,
    local_dir: Option<PathBuf>,
    local_has_master_store: bool,
) -> Option<FederationMaster> {
    if let Some(host) = env_master
        .map(str::trim)
        .filter(|h| !h.is_empty() && valid_machine_id(h))
    {
        let is_local = host == local_machine;
        let core_dir = env_core_dir
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .or_else(|| {
                if is_local {
                    local_dir.clone()
                } else {
                    daemon_identity
                        .as_ref()
                        .filter(|(h, _)| h == host)
                        .and_then(|(_, d)| d.clone())
                }
            })
            .unwrap_or_else(|| PathBuf::from(".cache/bridget-core"));
        return Some(FederationMaster {
            host: host.to_string(),
            core_dir,
            is_local,
        });
    }
    if let Some((host, dir)) = daemon_identity {
        let is_local = host == local_machine;
        let core_dir = dir
            .or_else(|| if is_local { local_dir.clone() } else { None })
            .unwrap_or_else(|| PathBuf::from(".cache/bridget-core"));
        return Some(FederationMaster {
            host,
            core_dir,
            is_local,
        });
    }
    if local_has_master_store
        && let Some(core_dir) = local_dir
        && valid_machine_id(local_machine)
    {
        return Some(FederationMaster {
            host: local_machine.to_string(),
            core_dir,
            is_local: true,
        });
    }
    None
}

/// Résout dynamiquement le maître de fédération courant sans aucun nom de machine en dur :
/// 1) variable `BRIDGET_MASTER_HOST` (et `BRIDGET_MASTER_CORE_DIR` optionnelle),
/// 2) identité attestée du daemon connecté sur `bridget.sock` (`DaemonIdentityReport`),
/// 3) détection locale si `bridget.db` + `agents.json` sont présents sur cette machine.
///
/// Retourne `None` en mode autonome hors fédération.
pub(crate) fn resolve_federation_master() -> Option<FederationMaster> {
    const CACHE_TTL_SECS: u64 = 15;
    static CACHE: OnceLock<Mutex<Option<(Instant, Option<FederationMaster>)>>> = OnceLock::new();

    if cfg!(test) {
        let env_master = std::env::var("BRIDGET_MASTER_HOST").ok();
        let env_core = std::env::var("BRIDGET_MASTER_CORE_DIR").ok();
        env_master.as_ref()?;
        let local_machine = local_machine_name();
        return resolve_federation_master_from_parts(
            &local_machine,
            env_master.as_deref(),
            env_core.as_deref(),
            None,
            local_core_dir(),
            false,
        );
    }

    if let Ok(env_master) = std::env::var("BRIDGET_MASTER_HOST")
        && !env_master.trim().is_empty()
    {
        let local_machine = local_machine_name();
        let env_core = std::env::var("BRIDGET_MASTER_CORE_DIR").ok();
        let local_dir = local_core_dir();
        let daemon_identity = if env_core.is_none() {
            query_live_daemon_identity()
        } else {
            None
        };
        return resolve_federation_master_from_parts(
            &local_machine,
            Some(&env_master),
            env_core.as_deref(),
            daemon_identity,
            local_dir,
            false,
        );
    }

    let cell = CACHE.get_or_init(|| Mutex::new(None));
    if let Ok(guard) = cell.lock()
        && let Some((at, cached)) = guard.as_ref()
        && at.elapsed() < Duration::from_secs(CACHE_TTL_SECS)
    {
        return cached.clone();
    }

    let local_machine = local_machine_name();
    let local_dir = local_core_dir();
    let local_has_master_store = local_dir.as_ref().is_some_and(|d| {
        d.join("bridget.db").is_file()
            && d.join("agents.json").is_file()
            && !d
                .join(format!("worker-{local_machine}-agents.json"))
                .is_file()
    });
    let daemon_identity = query_live_daemon_identity();
    let resolved = resolve_federation_master_from_parts(
        &local_machine,
        None,
        None,
        daemon_identity,
        local_dir,
        local_has_master_store,
    );
    if let Ok(mut guard) = cell.lock() {
        *guard = Some((Instant::now(), resolved.clone()));
    }
    resolved
}

pub(crate) fn is_local_federation_master(local_machine: &str) -> bool {
    resolve_federation_master().is_some_and(|m| m.is_local || m.host == local_machine)
}

pub(crate) fn is_master_host(machine_id: &str) -> bool {
    resolve_federation_master().is_some_and(|m| m.is_master_host(machine_id))
}

const PROBE_TIMEOUT_SECS: u64 = 15;
const DEFAULT_SSH_CONNECT_TIMEOUT: &str = "12";

const CLEAR_AUTH_ENV: &[&str] = &[
    "OPENAI_API_KEY",
    "CODEX_API_KEY",
    "OPENAI_ACCESS_TOKEN",
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "AGY_ADC_AUTH",
];

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct ConnectionTarget {
    pub connection_id: String,
    pub machine_id: String,
    pub engine: String,
    pub agent_type: String,
    pub enabled: bool,
    pub display_name: Option<String>,
    pub managed: bool,
    pub command: String,
    pub profile_dir: Option<String>,
    pub registry_path: String,
    /// Machine qui tient ce registre : un même chemin existe sur plusieurs machines.
    pub registry_host: String,
    pub is_local: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct ConnectionStatus {
    pub connection_id: String,
    pub machine_id: String,
    pub engine: String,
    pub agent_type: String,
    pub enabled: bool,
    pub display_name: Option<String>,
    pub managed: bool,
    pub profile_dir: Option<String>,
    #[serde(default)]
    pub registry_path: String,
    #[serde(default)]
    pub registry_host: String,
    pub is_local: bool,
    pub auth_state: String,
    pub detail: String,
    #[serde(default)]
    pub account_label: String,
    #[serde(default)]
    pub covered_connections: Vec<String>,
    /// Email du compte fournisseur réellement connecté, lu par la sonde (sans secret).
    #[serde(default)]
    pub account_email: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct FleetAuthStatus {
    pub local_machine: String,
    pub checked_at: i64,
    pub machines: Vec<String>,
    #[serde(default)]
    pub known_machines: Vec<String>,
    pub connections: Vec<ConnectionStatus>,
}

pub(crate) fn run(args: &[String]) {
    let sub = args.first().map(String::as_str).unwrap_or("");
    let rest = if args.is_empty() { &[][..] } else { &args[1..] };
    let result = match sub {
        "status" => cmd_status(rest),
        "login" => cmd_login(rest),
        "ui" => crate::console_ui::cmd_ui(rest),
        _ => Err(format!("sous-commande accounts inconnue : {sub}")),
    };
    if let Err(error) = result {
        eprintln!("bridget accounts {sub} : {error}");
        crate::cli_table::exit(1);
    }
}

fn now_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64
}

pub(crate) fn local_machine_name() -> String {
    let host = crate::build_info::local_host();
    if host.is_empty() {
        "local".to_string()
    } else {
        host
    }
}

/// Echappe une valeur en argument POSIX sûr entre quotes simples.
pub(crate) fn sh_quote(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 2);
    out.push('\'');
    for ch in value.chars() {
        if ch == '\'' {
            out.push_str("'\"'\"'");
        } else {
            out.push(ch);
        }
    }
    out.push('\'');
    out
}

/// Valide un identifiant de machine utilisé comme hôte SSH (lettres, chiffres, `.`, `_`, `-`).
pub(crate) fn valid_machine_id(machine: &str) -> bool {
    !machine.is_empty()
        && machine.len() <= 64
        && !machine.starts_with('-')
        && machine
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
}

/// Indique si une URL HTTPS correspond à un flux de connexion OAuth / authentification
/// (et non à un lien de documentation ou d'aide imprimé par le CLI).
fn is_oauth_url(url: &str) -> bool {
    let lower = url.to_ascii_lowercase();
    lower.contains("accounts.google.com")
        || lower.contains("oauth")
        || lower.contains("authorize")
        || lower.contains("auth.openai.com")
        || lower.contains("claude.ai/")
        || lower.contains("console.anthropic.com")
        || lower.contains("login")
        || lower.contains("device")
}

/// Extrait la première URL HTTPS d'authentification présente dans une ligne texte.
pub(crate) fn extract_auth_url(text: &str) -> Option<String> {
    let cleaned = strip_ansi(text);
    for token in cleaned.split_whitespace() {
        let candidate = token
            .trim_matches(|c: char| matches!(c, '(' | ')' | '<' | '>' | '"' | '\'' | ',' | ';'));
        if candidate.starts_with("https://") && candidate.len() > 16 && is_oauth_url(candidate) {
            return Some(candidate.to_string());
        }
    }
    None
}

/// Extrait un code d'appareil OAuth autonome (ex. `3T34-UASYE` pour `codex login --device-auth`).
pub(crate) fn extract_device_code(text: &str) -> Option<String> {
    let cleaned = strip_ansi(text);
    for raw_line in cleaned.lines() {
        let trimmed = raw_line.trim();
        let Some((left, right)) = trimmed.split_once('-') else {
            continue;
        };
        if (4..=5).contains(&left.len())
            && (4..=5).contains(&right.len())
            && left
                .bytes()
                .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
            && right
                .bytes()
                .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
        {
            return Some(trimmed.to_string());
        }
    }
    None
}

/// Retire les séquences ANSI d'échappement pour un affichage lisible.
pub(crate) fn strip_ansi(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\x1b' {
            if matches!(chars.peek(), Some('[')) {
                let _ = chars.next();
                for c in chars.by_ref() {
                    if ('@'..='~').contains(&c) {
                        break;
                    }
                }
            } else if matches!(chars.peek(), Some(']')) {
                let _ = chars.next();
                while let Some(c) = chars.next() {
                    if c == '\x07' || (c == '\x1b' && matches!(chars.peek(), Some('\\'))) {
                        if c == '\x1b' {
                            let _ = chars.next();
                        }
                        break;
                    }
                }
            }
            continue;
        }
        if ch == '\r' {
            continue;
        }
        out.push(ch);
    }
    out
}

/// Lit localement le registre maître de fédération (`$BRIDGET_HOME/agents.json` ou
/// `$HOME/.cache/bridget-core/agents.json`) lorsque le processus tourne déjà sur le maître.
fn read_local_master_registry(master: Option<&FederationMaster>) -> Option<(PathBuf, String)> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(m) = master
        && m.is_local
    {
        candidates.push(m.registry_path());
    }
    if let Some(dir) = local_core_dir() {
        let p = dir.join("agents.json");
        if !candidates.contains(&p) {
            candidates.push(p);
        }
    }
    if let Ok(home) = std::env::var("HOME")
        && !home.trim().is_empty()
    {
        let p = PathBuf::from(home.trim())
            .join(".cache")
            .join("bridget-core")
            .join("agents.json");
        if !candidates.contains(&p) {
            candidates.push(p);
        }
    }
    for path in candidates {
        if !path.is_file() {
            continue;
        }
        if let Ok(raw) = crate::registry::read_private_registry(&path) {
            return Some((path, raw));
        }
    }
    None
}

fn load_master_registry_into_fleet(
    master_path: &Path,
    master_raw: &str,
    master_host: &str,
    local_machine: &str,
    known_machines: &mut BTreeSet<String>,
    remote_machines: &mut Vec<String>,
) -> Vec<ConnectionTarget> {
    if let Ok(reg) = AgentRegistry::from_json(master_raw, master_path) {
        for name in reg.machines().keys() {
            if name != "local" && valid_machine_id(name) {
                known_machines.insert(name.clone());
            }
            if name != local_machine
                && name != "local"
                && valid_machine_id(name)
                && !remote_machines.iter().any(|m| m == name)
            {
                remote_machines.push(name.clone());
            }
        }
    }
    let targets = extract_connections_from_registry(
        master_raw,
        master_path,
        master_host,
        local_machine,
        None,
    );
    for t in &targets {
        known_machines.insert(t.machine_id.clone());
    }
    targets
}

fn read_remote_home_file(machine: &str, rel_path: &str) -> Option<(PathBuf, String)> {
    if !valid_machine_id(machine) {
        return None;
    }
    let rel = rel_path.trim_start_matches('/');
    let cmd = format!(
        "p=\"$HOME/\"{}; [ -r \"$p\" ] && printf '%s\\n' \"$p\" && cat \"$p\" 2>/dev/null",
        sh_quote(rel)
    );
    let output = Command::new("ssh")
        .args([
            "-o",
            "BatchMode=yes",
            "-o",
            &format!("ConnectTimeout={DEFAULT_SSH_CONNECT_TIMEOUT}"),
            machine,
            &cmd,
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    if !output.status.success() || output.stdout.is_empty() {
        return None;
    }
    let text = String::from_utf8(output.stdout).ok()?;
    let (first_line, rest) = text.split_once('\n')?;
    if first_line.is_empty() || rest.is_empty() {
        return None;
    }
    Some((PathBuf::from(first_line.trim()), rest.to_string()))
}

pub(crate) fn extract_connections_from_registry(
    raw: &str,
    path: &Path,
    default_machine: &str,
    local_machine: &str,
    only_machine: Option<&str>,
) -> Vec<ConnectionTarget> {
    let Ok(registry) = AgentRegistry::from_json(raw, path) else {
        return Vec::new();
    };
    let Some(policy) = registry.routing_policy() else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for conn in &policy.connections {
        if !matches!(
            conn.engine.as_str(),
            "claude" | "codex" | "antigravity" | "cursor" | "gemini"
        ) {
            continue;
        }
        let machine_id = if conn.machine_id == "local" {
            default_machine.to_string()
        } else {
            conn.machine_id.clone()
        };
        if let Some(filter) = only_machine
            && machine_id != filter
        {
            continue;
        }
        let Ok(def) = registry.get(&conn.agent_type) else {
            continue;
        };
        let profile_dir = match conn.engine.as_str() {
            "claude" => def.claude_config_dir.clone(),
            "codex" => def.codex_home.clone(),
            "antigravity" => def.antigravity_home.clone(),
            _ => None,
        };
        out.push(ConnectionTarget {
            connection_id: conn.connection_id.clone(),
            machine_id: machine_id.clone(),
            engine: conn.engine.clone(),
            agent_type: conn.agent_type.clone(),
            enabled: conn.enabled,
            display_name: conn.display_name.clone(),
            managed: conn.connection_id.starts_with("account-"),
            command: def.command.clone(),
            profile_dir,
            registry_path: path.to_string_lossy().into_owned(),
            registry_host: default_machine.to_string(),
            is_local: machine_id == local_machine,
        });
    }
    out
}

/// Charge toutes les connexions connues sur la machine locale et sur les serveurs
/// joignables de la fédération (en fusionnant le registre maître et les registres worker),
/// ainsi que la liste complète des machines connues (y compris sans connexion ou hors ligne).
pub(crate) fn load_fleet_connections_with_machines(
    registry_override: Option<&Path>,
) -> Result<(String, Vec<String>, Vec<ConnectionTarget>), String> {
    let local_machine = local_machine_name();
    let local_path = match registry_override {
        Some(p) => p.to_path_buf(),
        None => crate::registry::config_path()?,
    };
    let local_raw = crate::registry::read_private_registry(&local_path)
        .map_err(|e| format!("registre local illisible ({}): {e}", local_path.display()))?;

    let mut known_machines: BTreeSet<String> = BTreeSet::new();
    known_machines.insert(local_machine.clone());
    if let Ok(reg) = AgentRegistry::from_json(&local_raw, &local_path) {
        for name in reg.machines().keys() {
            if name != "local" && valid_machine_id(name) {
                known_machines.insert(name.clone());
            }
        }
    }

    let mut by_key: BTreeMap<(String, String), ConnectionTarget> = BTreeMap::new();
    let local_only_filter = if registry_override.is_some() {
        None
    } else {
        Some(local_machine.as_str())
    };
    for target in extract_connections_from_registry(
        &local_raw,
        &local_path,
        &local_machine,
        &local_machine,
        local_only_filter,
    ) {
        known_machines.insert(target.machine_id.clone());
        by_key.insert(
            (target.machine_id.clone(), target.connection_id.clone()),
            target,
        );
    }

    // Si un registre explicite est fourni (--registry), ne pas interroger d'autres hôtes en SSH.
    if registry_override.is_some() {
        return Ok((
            local_machine,
            known_machines.into_iter().collect(),
            by_key.into_values().collect(),
        ));
    }

    // Découvrir les machines de la fédération depuis le registre local et/ou le maître attesté.
    let mut remote_machines: Vec<String> = Vec::new();
    if let Ok(reg) = AgentRegistry::from_json(&local_raw, &local_path) {
        for name in reg.machines().keys() {
            if name != &local_machine && name != "local" && valid_machine_id(name) {
                remote_machines.push(name.clone());
            }
        }
    }
    let master = resolve_federation_master();
    let master_host = master.as_ref().map(|m| m.host.clone());
    let running_on_master = master
        .as_ref()
        .is_some_and(|m| m.is_local || m.host == local_machine);
    if let Some(ref mh) = master_host
        && !running_on_master
        && !remote_machines.iter().any(|m| m == mh)
    {
        remote_machines.push(mh.clone());
        known_machines.insert(mh.clone());
    }

    // Lire la liste complète des machines et connexions de la fédération depuis le registre
    // maître (en local si l'on tourne déjà sur le maître, sinon par SSH vers le maître résolu).
    let master_source = if running_on_master {
        read_local_master_registry(master.as_ref())
    } else if let Some(ref mh) = master_host {
        read_remote_home_file(mh, ".cache/bridget-core/agents.json")
    } else {
        None
    };
    let mut master_connections = Vec::new();
    if let Some((master_path, master_raw)) = master_source {
        let mh_label = master_host.as_deref().unwrap_or(&local_machine);
        master_connections = load_master_registry_into_fleet(
            &master_path,
            &master_raw,
            mh_label,
            &local_machine,
            &mut known_machines,
            &mut remote_machines,
        );
    }
    for target in master_connections {
        known_machines.insert(target.machine_id.clone());
        by_key
            .entry((target.machine_id.clone(), target.connection_id.clone()))
            .or_insert(target);
    }

    // Sur le serveur maître lui-même, le registre maître local contient déjà toute la flotte
    // et les postes workers derrière NAT ne sont pas joignables en SSH sortant depuis le maître.
    if running_on_master {
        return Ok((
            local_machine,
            known_machines.into_iter().collect(),
            by_key.into_values().collect(),
        ));
    }

    // Lire en parallèle le registre worker privé de chaque machine distante (Linux ou macOS)
    // pour récupérer les chemins de binaires locaux réels et les comptes isolés préparés.
    let handles: Vec<_> = remote_machines
        .into_iter()
        .map(|machine| {
            let local_m = local_machine.clone();
            let is_master_target = master_host.as_deref() == Some(machine.as_str());
            std::thread::spawn(move || {
                let candidates = if is_master_target {
                    vec![
                        ".cache/bridget-core/agents.json",
                        ".config/bridget/agents.json",
                    ]
                } else {
                    vec![
                        ".config/bridget/agents.json",
                        ".cache/bridget-core/agents.json",
                    ]
                };
                for rel_path in candidates {
                    if let Some((p, raw)) = read_remote_home_file(&machine, rel_path) {
                        let found = extract_connections_from_registry(
                            &raw,
                            &p,
                            &machine,
                            &local_m,
                            Some(&machine),
                        );
                        if !found.is_empty() {
                            return found;
                        }
                    }
                }
                Vec::new()
            })
        })
        .collect();

    for handle in handles {
        if let Ok(items) = handle.join() {
            for target in items {
                known_machines.insert(target.machine_id.clone());
                by_key.insert(
                    (target.machine_id.clone(), target.connection_id.clone()),
                    target,
                );
            }
        }
    }

    Ok((
        local_machine,
        known_machines.into_iter().collect(),
        by_key.into_values().collect(),
    ))
}

/// Charge toutes les connexions connues sur la machine locale et sur les serveurs
/// joignables de la fédération (en fusionnant le registre maître et les registres worker).
pub(crate) fn load_fleet_connections(
    registry_override: Option<&Path>,
) -> Result<(String, Vec<ConnectionTarget>), String> {
    let (local_machine, _, targets) = load_fleet_connections_with_machines(registry_override)?;
    Ok((local_machine, targets))
}

fn unset_auth_env_args() -> String {
    CLEAR_AUTH_ENV
        .iter()
        .map(|k| format!("-u {k}"))
        .collect::<Vec<_>>()
        .join(" ")
}

fn env_prefix_for(engine: &str, profile: &str) -> String {
    let unset_env = unset_auth_env_args();
    if profile.is_empty() {
        return format!("env {unset_env}");
    }
    match engine {
        "claude" => format!(
            "env {unset_env} CLAUDE_CONFIG_DIR={} ANTHROPIC_CONFIG_DIR={}",
            sh_quote(profile),
            sh_quote(&format!("{profile}/anthropic"))
        ),
        "codex" => format!("env {unset_env} CODEX_HOME={}", sh_quote(profile)),
        _ => format!("env {unset_env}"),
    }
}

fn cmd_missing_condition(raw_cmd: &str) -> String {
    let quoted = sh_quote(raw_cmd);
    if raw_cmd.contains('/') {
        format!("[ ! -x {quoted} ]")
    } else {
        format!("! command -v {quoted} >/dev/null 2>&1")
    }
}

/// Variables d'environnement de session graphique Linux à retirer pour toute
/// invocation non interactive d'Antigravity (`agy`), afin d'interdire toute
/// ouverture de navigateur local (`xdg-open`) par une sonde ou une mission
/// en arrière-plan sur un poste Linux de bureau.
pub(crate) const ANTIGRAVITY_HEADLESS_UNSET_ENV: &[&str] = &[
    "DISPLAY",
    "WAYLAND_DISPLAY",
    "DBUS_SESSION_BUS_ADDRESS",
    "XDG_CURRENT_DESKTOP",
    "XDG_SESSION_DESKTOP",
    "XDG_SESSION_TYPE",
    "XDG_RUNTIME_DIR",
    "KDE_FULL_SESSION",
    "KDE_SESSION_VERSION",
    "GNOME_DESKTOP_SESSION_ID",
    "DESKTOP_SESSION",
];

/// Arguments pour `env` retirant les variables de session graphique et
/// neutralisant tout lancement de navigateur pour une sonde `agy` en arrière-plan.
pub(crate) fn antigravity_headless_env_args() -> String {
    let mut parts = Vec::with_capacity(ANTIGRAVITY_HEADLESS_UNSET_ENV.len() + 2);
    for key in ANTIGRAVITY_HEADLESS_UNSET_ENV {
        parts.push(format!("-u {key}"));
    }
    parts.push("NO_BROWSER=true".to_string());
    parts.push("BROWSER=/bin/false".to_string());
    parts.join(" ")
}

/// Préfixe `env` portable retirant les variables de session graphique et
/// neutralisant tout lancement de navigateur pour une sonde `agy` en arrière-plan.
pub(crate) fn antigravity_headless_env_prefix() -> String {
    format!("env {}", antigravity_headless_env_args())
}

/// Retourne `true` si le dossier donné contient un jeton OAuth fichier
/// Antigravity (`antigravity-oauth-token-unified` ou `antigravity-oauth-token`).
pub(crate) fn has_antigravity_file_token_in_dir(dir: &Path) -> bool {
    ["antigravity-oauth-token-unified", "antigravity-oauth-token"]
        .iter()
        .any(|name| {
            dir.join(name)
                .metadata()
                .is_ok_and(|meta| meta.is_file() && meta.len() > 0)
        })
}

/// Retourne `true` si un jeton OAuth fichier Antigravity existe pour le profil
/// donné (ou pour le répertoire par défaut `$HOME/.gemini/antigravity-cli`).
pub(crate) fn has_antigravity_file_token(home: Option<&Path>, profile: Option<&str>) -> bool {
    if let Some(p) = profile.filter(|s| !s.trim().is_empty()) {
        let base = Path::new(p);
        return [
            base.join("antigravity-bridget"),
            base.join("antigravity-cli"),
            base.to_path_buf(),
        ]
        .iter()
        .any(|dir| has_antigravity_file_token_in_dir(dir));
    }
    home.is_some_and(|h| {
        has_antigravity_file_token_in_dir(&h.join(".gemini").join("antigravity-cli"))
    })
}

/// Fragment shell qui place dans `$_age` l'email Google réellement utilisé par Antigravity.
///
/// Sources, dans l'ordre : `antigravity-oauth-token-unified` / `antigravity-oauth-token`
/// (`id_token_email`, Linux) puis la ligne `applyAuthResult: email=` du dernier journal
/// `cli.log` (macOS, jeton dans le trousseau).
/// `~/.gemini/google_accounts.json` appartient à Gemini CLI et n'est jamais lu ici.
pub(crate) fn antigravity_email_shell(profile: &str) -> String {
    let dirs = if profile.trim().is_empty() {
        "\"$HOME/.gemini/antigravity-cli\"".to_string()
    } else {
        let p = sh_quote(profile);
        format!("{p}/antigravity-bridget {p}/antigravity-cli {p}")
    };
    // Sur macOS, `agy` stocke son jeton actif dans le trousseau et écrit immédiatement
    // l'email réellement authentifié dans `cli.log`, même si un ancien fichier
    // `antigravity-oauth-token` subsiste sur disque. Si `cli.log` est plus récent que
    // le fichier jeton (ou si aucun fichier jeton n'existe), on lit `cli.log` en premier.
    // Sur macOS, le fichier jeton est ignoré par `agy` : le journal le plus récent qui
    // nomme un compte fait foi, sinon un ancien fichier masque le compte réellement actif.
    format!(
        "_age=''; for _d in {dirs}; do \
         if [ \"$(uname -s)\" = Darwin ]; then for _lf in $(ls -t \"$_d/cli.log\" \"$_d\"/log/*.log 2>/dev/null | head -n 10); do _age=$(grep -h 'applyAuthResult: email=' \"$_lf\" 2>/dev/null | tail -n 1 | sed 's/.*email=\\([^, ]*\\).*/\\1/'); [ -n \"$_age\" ] && break; done; [ -n \"$_age\" ] && break; fi; \
         _tf=''; if [ -f \"$_d/antigravity-oauth-token-unified\" ] && [ -s \"$_d/antigravity-oauth-token-unified\" ] && [ -r \"$_d/antigravity-oauth-token-unified\" ]; then _tf=\"$_d/antigravity-oauth-token-unified\"; elif [ -f \"$_d/antigravity-oauth-token\" ] && [ -s \"$_d/antigravity-oauth-token\" ] && [ -r \"$_d/antigravity-oauth-token\" ]; then _tf=\"$_d/antigravity-oauth-token\"; fi; \
         if [ -r \"$_d/cli.log\" ] && {{ [ -z \"$_tf\" ] || [ \"$_d/cli.log\" -nt \"$_tf\" ]; }}; then _age=$(grep -h 'applyAuthResult: email=' \"$_d/cli.log\" 2>/dev/null | tail -n 1 | sed 's/.*email=\\([^, ]*\\).*/\\1/'); fi; \
         if [ -z \"$_age\" ] && [ -n \"$_tf\" ]; then _age=$(sed -n 's/.*\"id_token_email\"[[:space:]]*:[[:space:]]*\"\\([^\"]*\\)\".*/\\1/p' \"$_tf\" 2>/dev/null | head -n 1); fi; \
         if [ -z \"$_age\" ] && [ -r \"$_d/cli.log\" ]; then _age=$(grep -h 'applyAuthResult: email=' \"$_d/cli.log\" 2>/dev/null | tail -n 1 | sed 's/.*email=\\([^, ]*\\).*/\\1/'); fi; \
         if [ -z \"$_age\" ] && [ -d \"$_d/log\" ]; then for _lf in $(ls -t \"$_d\"/log/*.log 2>/dev/null | head -n 10); do _age=$(grep -h 'applyAuthResult: email=' \"$_lf\" 2>/dev/null | tail -n 1 | sed 's/.*email=\\([^, ]*\\).*/\\1/'); [ -n \"$_age\" ] && break; done; fi; \
         [ -n \"$_age\" ] && break; done"
    )
}

/// Lance une commande avec une limite de temps portable (macOS n'a pas `timeout`)
/// et affiche sa sortie combinée tronquée aux 4000 derniers caractères.
const PY_BOUNDED_RUN: &str = "python3 -c 'import subprocess,sys\ntry:\n r=subprocess.run(sys.argv[1:],stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,timeout=10,text=True)\n print(r.stdout[-4000:])\nexcept Exception as e:\n print(\"BRIDGET_PROBE_FAILED\",e)'";

/// Fragment shell qui place dans `$_cem` l'email du compte ChatGPT de Codex (`auth.json`, jeton `id_token`).
fn codex_email_shell(profile: &str) -> String {
    let home = if profile.trim().is_empty() {
        "\"$HOME/.codex\"".to_string()
    } else {
        sh_quote(profile)
    };
    format!(
        "_cem=$(python3 -c 'import json,base64,sys\ntry:\n t=json.load(open(sys.argv[1]))[\"tokens\"][\"id_token\"].split(\".\")[1]\n t+=\"=\"*(-len(t)%4)\n print(json.loads(base64.urlsafe_b64decode(t)).get(\"email\",\"\"))\nexcept Exception:\n pass' {home}/auth.json 2>/dev/null)"
    )
}

/// Construit le script shell de diagnostic léger pour toutes les connexions d'une machine.
/// Aucun secret n'est affiché : uniquement `id<TAB>state<TAB>detail<TAB>email`.
fn build_probe_script(targets: &[ConnectionTarget]) -> String {
    let mut script = String::from(crate::keychain_unlock::PRELUDE);
    script.push_str(
        "PATH=\"$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:$PATH\"\n",
    );
    for t in targets {
        let id = sh_quote(&t.connection_id);
        let cmd = sh_quote(&t.command);
        let missing = cmd_missing_condition(&t.command);
        let profile = t.profile_dir.as_deref().unwrap_or("");
        let env_prefix = env_prefix_for(&t.engine, profile);
        match t.engine.as_str() {
            "claude" => {
                // Fichier de compte du profil : `<profil>/.claude.json`, ou `~/.claude.json`.
                let cj = if profile.is_empty() {
                    "\"$HOME/.claude.json\"".to_string()
                } else {
                    sh_quote(&format!("{profile}/.claude.json"))
                };
                script.push_str(&format!(
                    "if {missing}; then printf '%s\\tbinary_missing\\tbinaire absent\\n' {id}; else\n\
                     out=$({env_prefix} {cmd} auth status 2>&1 || true)\n\
                     _cj={cj}\n\
                     if [ \"$(uname -s)\" = Darwin ] && printf '%s' \"$out\" | grep -qiE '\"loggedIn\"[[:space:]]*:[[:space:]]*false' && [ -r \"$_cj\" ] && ! grep -q '\"oauthAccount\"' \"$_cj\"; then\n\
                       printf '%s\\tunauthenticated\\tnon connecte (aucun compte dans ce profil)\\n' {id}\n\
                     elif [ \"$(uname -s)\" = Darwin ] && ! security show-keychain-info \"$HOME/Library/Keychains/login.keychain-db\" >/dev/null 2>&1 && printf '%s' \"$out\" | grep -qiE '\"loggedIn\"[[:space:]]*:[[:space:]]*false' && _ce=$(sed -n 's/.*\"emailAddress\"[[:space:]]*:[[:space:]]*\"\\([^\"]*@[^\"]*\\)\".*/\\1/p' \"$_cj\" 2>/dev/null | head -n 1) && [ -n \"$_ce\" ]; then\n\
                       printf '%s\\tauthenticated\\t%s (compte enregistré ; trousseau verrouillé en SSH)\\t%s\\n' {id} \"$_ce\" \"$_ce\"\n\
                     elif [ \"$(uname -s)\" = Darwin ] && ! security show-keychain-info \"$HOME/Library/Keychains/login.keychain-db\" >/dev/null 2>&1 && printf '%s' \"$out\" | grep -qiE '\"loggedIn\"[[:space:]]*:[[:space:]]*false'; then\n\
                       printf '%s\\tkeychain_locked\\tTrousseau macOS verrouillé en SSH : état Claude inconnu (déverrouillez-le depuis la fiche de cette machine)\\n' {id}\n\
                     elif printf '%s' \"$out\" | grep -qiE '\"loggedIn\"[[:space:]]*:[[:space:]]*false|not logged in|unauthenticated'; then\n\
                       printf '%s\\tunauthenticated\\tnon connecte\\n' {id}\n\
                     elif printf '%s' \"$out\" | grep -qiE '\"loggedIn\"[[:space:]]*:[[:space:]]*true|logged in|authenticated'; then\n\
                       email=$(printf '%s' \"$out\" | sed -n 's/.*\"email\"[[:space:]]*:[[:space:]]*\"\\([^\"]*\\)\".*/\\1/p' | head -n 1)\n\
                       printf '%s\\tauthenticated\\t%s\\t%s\\n' {id} \"${{email:-connecte}}\" \"$email\"\n\
                     else\n\
                       printf '%s\\tunknown\\tetat non reconnu, a verifier\\n' {id}\n\
                     fi; fi\n"
                ));
            }
            "codex" => {
                let email_sh = codex_email_shell(profile);
                script.push_str(&format!(
                    "if {missing}; then printf '%s\\tbinary_missing\\tbinaire absent\\n' {id}; else\n\
                     out=$({env_prefix} {cmd} login status 2>&1 || true)\n\
                     if printf '%s' \"$out\" | grep -qiE 'not logged in|logged out'; then\n\
                       printf '%s\\tunauthenticated\\tnon connecte\\n' {id}\n\
                     elif printf '%s' \"$out\" | grep -qi 'logged in'; then\n\
                       line=$(printf '%s' \"$out\" | head -n 1 | tr '\\t\\r\\n' '   ')\n\
                       {email_sh}\n\
                       printf '%s\\tauthenticated\\t%s\\t%s\\n' {id} \"$line\" \"$_cem\"\n\
                     else\n\
                       printf '%s\\tunknown\\tetat non reconnu, a verifier\\n' {id}\n\
                     fi; fi\n"
                ));
            }
            "antigravity" => {
                // Sonde réelle `agy -p /usage` (0 jeton) : seule elle révèle un compte refusé
                // par Google (HTTP 403, vérification demandée). `agy models` répond même dans ce cas.
                let email_sh = antigravity_email_shell(profile);
                if !profile.is_empty() {
                    // Profil isolé : la sonde /usage ne sait pas encore cibler ce dossier
                    // (connexion via `--gemini-dir`) ; on garde le contrôle des fichiers du profil.
                    let p = sh_quote(profile);
                    script.push_str(&format!(
                        "if {missing}; then printf '%s\\tbinary_missing\\tagy absent\\n' {id}; else\n\
                         {email_sh}\n\
                         if [ -d {p} ] && [ -n \"$(find {p} -maxdepth 3 -type f \\( -name 'antigravity-oauth-token-unified' -o -name 'antigravity-oauth-token' -o -name 'oauth_creds.json' -o -name 'jetski_state.pbtxt' -o -name 'credentials.json' \\) -size +0c 2>/dev/null | head -n 1)\" ]; then\n\
                           printf '%s\\tauthenticated\\t%s\\t%s\\n' {id} \"${{_age:-profil isole present}}\" \"$_age\"\n\
                         else\n\
                           printf '%s\\tunauthenticated\\tprofil isole vide (connexion Google requise)\\n' {id}\n\
                         fi; fi\n"
                    ));
                    continue;
                }
                let usage_env = env_prefix.clone();
                let headless_args = antigravity_headless_env_args();
                script.push_str(&format!(
                    "if {missing}; then printf '%s\\tbinary_missing\\tagy absent\\n' {id}; else\n\
                     _ssh_env=''; if [ \"$(uname -s)\" = \"Linux\" ] && [ -z \"${{SSH_CLIENT:-}}\" ] && [ -z \"${{SSH_CONNECTION:-}}\" ] && {{ {{ [ -f \"$HOME/.gemini/antigravity-cli/antigravity-oauth-token-unified\" ] && [ -s \"$HOME/.gemini/antigravity-cli/antigravity-oauth-token-unified\" ] && [ -r \"$HOME/.gemini/antigravity-cli/antigravity-oauth-token-unified\" ]; }} || {{ [ -f \"$HOME/.gemini/antigravity-cli/antigravity-oauth-token\" ] && [ -s \"$HOME/.gemini/antigravity-cli/antigravity-oauth-token\" ] && [ -r \"$HOME/.gemini/antigravity-cli/antigravity-oauth-token\" ]; }}; }}; then _ssh_env='SSH_CLIENT=1'; fi\n\
                     out=$({usage_env} {headless_args} $_ssh_env {PY_BOUNDED_RUN} {cmd} -p /usage --output-format json 2>&1)\n\
                     {email_sh}\n\
                     if printf '%s' \"$out\" | grep -q '\"status\"[[:space:]]*:[[:space:]]*\"SUCCESS\"'; then\n\
                       printf '%s\\tauthenticated\\t%s\\t%s\\n' {id} \"${{_age:-compte Google actif (email non lu)}}\" \"$_age\"\n\
                     elif printf '%s' \"$out\" | grep -qiE 'verify your account|not eligible|eligibility'; then\n\
                       printf '%s\\tunauthenticated\\tGoogle refuse %s : vérification du compte demandée. Ouvrez agy sur un poste avec navigateur et suivez la page Google, ou cliquez Changer pour un autre compte.\\t%s\\n' {id} \"${{_age:-ce compte}}\" \"$_age\"\n\
                     elif printf '%s' \"$out\" | grep -qiE 'BRIDGET_PROBE_FAILED'; then\n\
                       printf '%s\\tunknown\\tsonde agy /usage sans réponse en 10 s (état du compte inconnu)\\t%s\\n' {id} \"$_age\"\n\
                     elif printf '%s' \"$out\" | grep -qiE 'sign in|log ?in|unauthenticated|oauth|credentials'; then\n\
                       printf '%s\\tunauthenticated\\tconnexion Google requise\\t%s\\n' {id} \"$_age\"\n\
                     else\n\
                       msg=$(printf '%s' \"$out\" | tr '\\t\\r\\n' '   ' | cut -c1-160)\n\
                       printf '%s\\tunknown\\tréponse agy /usage inattendue : %s\\t%s\\n' {id} \"$msg\" \"$_age\"\n\
                     fi; fi\n"
                ));
            }
            "cursor" => {
                script.push_str(&format!(
                    "if {missing}; then printf '%s\\tbinary_missing\\tcursor-agent absent\\n' {id};\n\
                     elif [ \"$(uname -s)\" = \"Darwin\" ] && ! ({env_prefix} sh -c '[ -f \"$HOME/Library/Keychains/login.keychain-db\" ]'); then\n\
                       printf '%s\\tunauthenticated\\ttrousseau macOS absent dans ce profil HOME\\n' {id};\n\
                     else\n\
                     _cst=$({env_prefix} {PY_BOUNDED_RUN} {cmd} status 2>&1 | tr -d '\\033' | sed 's/\\[[0-9;]*[a-zA-Z]//g')\n\
                     _cue=$(printf '%s\\n' \"$_cst\" | sed -n 's/.*Logged in as \\([^ ]*@[^ ]*\\).*/\\1/p' | head -n 1)\n\
                     if [ -z \"$_cue\" ] && [ -r \"$HOME/.cursor/cli-config.json\" ]; then\n\
                       _cue=$(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print(((d.get(\"authInfo\") or {{}}).get(\"email\") or \"\").strip())' \"$HOME/.cursor/cli-config.json\" 2>/dev/null || true)\n\
                     fi\n\
                     if printf '%s' \"$_cst\" | grep -qiE 'Logged in as '; then\n\
                       printf '%s\\tauthenticated\\t%s\\t%s\\n' {id} \"${{_cue:-connecté}}\" \"$_cue\"\n\
                     elif printf '%s' \"$_cst\" | grep -qiE 'keychain is locked|User interaction is not allowed|unlock-keychain'; then\n\
                       if [ -n \"$_cue\" ]; then\n\
                         printf '%s\\tkeychain_locked\\tTrousseau macOS verrouillé (%s déjà enregistré ; déverrouillez-le depuis la fiche de cette machine)\\t%s\\n' {id} \"$_cue\" \"$_cue\"\n\
                       else\n\
                         printf '%s\\tkeychain_locked\\tTrousseau macOS verrouillé en SSH (déverrouillez-le depuis la fiche de cette machine)\\n' {id}\n\
                       fi\n\
                     else\n\
                     out=$({env_prefix} {cmd} --list-models 2>&1 || true)\n\
                     if printf '%s' \"$out\" | grep -qiE 'keychain is locked|User interaction is not allowed|unlock-keychain'; then\n\
                       if [ -n \"$_cue\" ]; then\n\
                         printf '%s\\tkeychain_locked\\tTrousseau macOS verrouillé (%s déjà enregistré ; déverrouillez-le depuis la fiche de cette machine)\\t%s\\n' {id} \"$_cue\" \"$_cue\"\n\
                       else\n\
                         printf '%s\\tkeychain_locked\\tTrousseau macOS verrouillé en SSH (déverrouillez-le depuis la fiche de cette machine)\\n' {id}\n\
                       fi\n\
                     elif printf '%s' \"$out\" | grep -qiE 'Authentication required|not logged in|run .?agent login'; then\n\
                       printf '%s\\tunauthenticated\\tsession expiree ou non connectee (cursor-agent login)\\n' {id}\n\
                     else\n\
                       cnt=$(printf '%s\\n' \"$out\" | grep -E '^[[:space:]]*(auto|[a-z0-9]+-[a-z0-9._-]+)' | wc -l | tr -d ' ')\n\
                       if [ \"${{cnt:-0}}\" -gt 0 ]; then\n\
                         printf '%s\\tauthenticated\\t%s modeles visibles\\t%s\\n' {id} \"$cnt\" \"$_cue\"\n\
                       else\n\
                         printf '%s\\tunauthenticated\\tsession Cursor non authentifiee\\n' {id}\n\
                       fi\n\
                     fi; fi; fi\n"
                ));
            }
            "gemini" => {
                script.push_str(&format!(
                    "if {missing}; then printf '%s\\tbinary_missing\\tgemini absent\\n' {id}; else\n\
                     _gem=$(sed -n 's/.*\"active\"[[:space:]]*:[[:space:]]*\"\\([^\"]*\\)\".*/\\1/p' \"$HOME/.gemini/google_accounts.json\" 2>/dev/null | head -n 1)\n\
                     if [ -s \"$HOME/.gemini/oauth_creds.json\" ] || [ -s \"$HOME/.gemini/google_accounts.json\" ]; then\n\
                       printf '%s\\tauthenticated\\t%s\\t%s\\n' {id} \"${{_gem:-session Google presente (~/.gemini)}}\" \"$_gem\"\n\
                     else\n\
                       printf '%s\\tunauthenticated\\tnon connecte (lancer gemini)\\n' {id}\n\
                     fi; fi\n"
                ));
            }
            _ => {
                script.push_str(&format!(
                    "printf '%s\\tunsupported\\tmoteur non gere\\n' {id}\n"
                ));
            }
        }
    }
    script
}

/// Plafond mémoire par flux (stdout / stderr) pour `wait_child_output_bounded` (4 Mio).
const MAX_CHILD_STREAM_BYTES: usize = 4 * 1024 * 1024;

fn drain_stream_bounded<R: std::io::Read + Send + 'static>(
    mut stream: R,
    max_bytes: usize,
) -> std::thread::JoinHandle<Vec<u8>> {
    std::thread::spawn(move || {
        let mut out = Vec::new();
        let mut chunk = [0u8; 8192];
        loop {
            match stream.read(&mut chunk) {
                Ok(0) => break,
                Ok(n) => {
                    if out.len() < max_bytes {
                        let keep = n.min(max_bytes - out.len());
                        out.extend_from_slice(&chunk[..keep]);
                    }
                }
                Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(_) => break,
            }
        }
        out
    })
}

/// Attend un sous-processus avec délai borné en drainant `stdout` et `stderr` en
/// parallèle (évite tout interblocage de pipe au-delà de 64 Kio) et en bornant
/// chaque flux à 4 Mio.
pub(crate) fn wait_child_output_bounded(
    mut child: Child,
    stdin_payload: Option<&[u8]>,
    timeout_secs: u64,
) -> std::io::Result<std::process::Output> {
    let stdout_handle = child
        .stdout
        .take()
        .map(|s| drain_stream_bounded(s, MAX_CHILD_STREAM_BYTES));
    let stderr_handle = child
        .stderr
        .take()
        .map(|s| drain_stream_bounded(s, MAX_CHILD_STREAM_BYTES));
    let stdin_handle = if let Some(payload) = stdin_payload
        && let Some(mut stdin) = child.stdin.take()
    {
        let owned = payload.to_vec();
        Some(std::thread::spawn(move || {
            let _ = stdin.write_all(&owned);
        }))
    } else {
        drop(child.stdin.take());
        None
    };

    let deadline = Instant::now() + Duration::from_secs(timeout_secs);
    let status = loop {
        if let Some(status) = child.try_wait()? {
            break status;
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            if let Some(h) = stdin_handle {
                let _ = h.join();
            }
            if let Some(h) = stdout_handle {
                let _ = h.join();
            }
            if let Some(h) = stderr_handle {
                let _ = h.join();
            }
            return Err(std::io::Error::new(
                std::io::ErrorKind::TimedOut,
                "délai dépassé",
            ));
        }
        std::thread::sleep(Duration::from_millis(25));
    };
    if let Some(h) = stdin_handle {
        let _ = h.join();
    }
    let stdout = stdout_handle
        .and_then(|h| h.join().ok())
        .unwrap_or_default();
    let stderr = stderr_handle
        .and_then(|h| h.join().ok())
        .unwrap_or_default();
    Ok(std::process::Output {
        status,
        stdout,
        stderr,
    })
}

fn account_group_key(t: &ConnectionTarget) -> (String, String, String) {
    let base = Path::new(&t.command)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(&t.command)
        .to_string();
    let profile = t.profile_dir.clone().unwrap_or_default();
    (t.engine.clone(), base, profile)
}

fn friendly_account_label(t: &ConnectionTarget) -> String {
    if t.managed {
        let name = t
            .connection_id
            .strip_prefix("account-")
            .unwrap_or(&t.connection_id);
        let eng = match t.engine.as_str() {
            "claude" => "Claude",
            "codex" => "Codex",
            "antigravity" => "Antigravity",
            "cursor" => "Cursor",
            "gemini" => "Gemini",
            other => other,
        };
        return format!("{eng} ({name})");
    }
    let base = Path::new(&t.command)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(&t.command);
    match (t.engine.as_str(), base) {
        ("claude", "gclaude") => "GLM (gclaude)".to_string(),
        ("claude", _) => "Claude".to_string(),
        ("codex", "codex-pro") => "Codex Pro".to_string(),
        ("codex", _) => "Codex".to_string(),
        ("antigravity", _) => "Antigravity".to_string(),
        ("cursor", _) => "Cursor".to_string(),
        ("gemini", _) => "Gemini".to_string(),
        (other, _) => other.to_string(),
    }
}

/// GLM tourne par Claude Code (`gclaude`) et reste déclaré `engine: claude` pour
/// le lancement. Exposé tel quel, il apparaissait comme un profil Claude dans les
/// fenêtres de connexion de la console. L'interface reçoit donc `glm` ; le login
/// relit toujours la cible dans le registre.
fn exposed_engine(t: &ConnectionTarget) -> String {
    let base = Path::new(&t.command).file_name().and_then(|n| n.to_str());
    if t.engine == "claude" && base == Some("gclaude") {
        "glm".to_string()
    } else {
        t.engine.clone()
    }
}

fn primary_connection_rank(t: &ConnectionTarget) -> (u8, usize, String) {
    let penalty = if t.connection_id.ends_with("-haiku213")
        || t.connection_id.ends_with("-terra213")
        || t.connection_id.ends_with("-models62")
    {
        2
    } else if !t.enabled {
        3
    } else if t.connection_id.ends_with("-native") {
        1
    } else {
        0
    };
    (penalty, t.connection_id.len(), t.connection_id.clone())
}

/// Regroupe les connexions de routage d'une machine par vrai compte fournisseur
/// `(engine, binaire, dossier_profil)` afin de n'afficher et ne sonder chaque compte qu'une fois.
pub(crate) fn group_machine_accounts(
    targets: Vec<ConnectionTarget>,
) -> Vec<(ConnectionTarget, Vec<String>, bool)> {
    let mut by_account: BTreeMap<(String, String, String), Vec<ConnectionTarget>> = BTreeMap::new();
    for t in targets {
        by_account.entry(account_group_key(&t)).or_default().push(t);
    }
    let mut grouped = Vec::with_capacity(by_account.len());
    for mut items in by_account.into_values() {
        items.sort_by_key(primary_connection_rank);
        let any_enabled = items.iter().any(|t| t.enabled);
        let mut covered: Vec<String> = items.iter().map(|t| t.connection_id.clone()).collect();
        covered.sort();
        let primary = items.into_iter().next().unwrap();
        grouped.push((primary, covered, any_enabled));
    }
    grouped
}

const OFFICIAL_DISCOVERY_CLIS: &[(&str, &str)] = &[
    ("claude", "claude"),
    ("codex", "codex"),
    ("antigravity", "agy"),
    ("cursor", "cursor-agent"),
    ("gemini", "gemini"),
];

/// Construit une cible synthétique de connexion pour un CLI officiel installé sur une machine
/// mais non encore déclaré dans `agents.json` (`connection_id = "detected-<engine>-<machine>"`).
pub(crate) fn synthetic_detected_target(
    connection_id: &str,
    machine_id: &str,
    local_machine: &str,
) -> Option<ConnectionTarget> {
    if !valid_machine_id(machine_id) {
        return None;
    }
    let rest = connection_id.strip_prefix("detected-")?;
    let suffix = format!("-{machine_id}");
    let engine = rest.strip_suffix(&suffix)?;
    let &(_, binary) = OFFICIAL_DISCOVERY_CLIS
        .iter()
        .find(|&&(eng, _)| eng == engine)?;
    Some(ConnectionTarget {
        connection_id: connection_id.to_string(),
        machine_id: machine_id.to_string(),
        engine: engine.to_string(),
        agent_type: engine.to_string(),
        enabled: false,
        display_name: None,
        managed: false,
        command: binary.to_string(),
        profile_dir: None,
        registry_path: String::new(),
        registry_host: String::new(),
        is_local: machine_id == local_machine,
    })
}

fn probe_machine(
    machine: String,
    is_local: bool,
    targets: Vec<ConnectionTarget>,
) -> Vec<ConnectionStatus> {
    let grouped = group_machine_accounts(targets);
    let primaries: Vec<ConnectionTarget> = grouped.iter().map(|(t, _, _)| t.clone()).collect();
    let covered_engines: BTreeSet<&str> = primaries.iter().map(|t| t.engine.as_str()).collect();
    let mut detected_candidates: Vec<ConnectionTarget> = Vec::new();
    for &(eng, bin) in OFFICIAL_DISCOVERY_CLIS {
        if !covered_engines.contains(eng) {
            detected_candidates.push(ConnectionTarget {
                connection_id: format!("detected-{eng}-{machine}"),
                machine_id: machine.clone(),
                engine: eng.to_string(),
                agent_type: eng.to_string(),
                enabled: false,
                display_name: None,
                managed: false,
                command: bin.to_string(),
                profile_dir: None,
                registry_path: String::new(),
                registry_host: String::new(),
                is_local,
            });
        }
    }
    let mut all_probe_targets = primaries.clone();
    all_probe_targets.extend(detected_candidates.iter().cloned());
    let script = build_probe_script(&all_probe_targets);
    let output = if is_local {
        Command::new("bash")
            .arg("-lc")
            .arg(&script)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .and_then(|child| wait_child_output_bounded(child, None, PROBE_TIMEOUT_SECS))
    } else if valid_machine_id(&machine) {
        Command::new("ssh")
            .args([
                "-o",
                "BatchMode=yes",
                "-o",
                &format!("ConnectTimeout={DEFAULT_SSH_CONNECT_TIMEOUT}"),
                &machine,
                "bash -s",
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .and_then(|child| {
                wait_child_output_bounded(child, Some(script.as_bytes()), PROBE_TIMEOUT_SECS)
            })
    } else {
        Err(std::io::Error::other("identifiant machine invalide"))
    };

    let mut parsed: HashMap<String, (String, String, Option<String>)> = HashMap::new();
    let reachable = match output {
        Ok(out) if out.status.success() => {
            parsed = parse_probe_output(&String::from_utf8_lossy(&out.stdout));
            true
        }
        _ => false,
    };

    let mut statuses: Vec<ConnectionStatus> = grouped
        .into_iter()
        .map(|(t, covered, any_enabled)| {
            let (auth_state, detail, account_email) = if !reachable {
                (
                    "machine_unreachable".to_string(),
                    "machine injoignable en SSH".to_string(),
                    None,
                )
            } else if let Some(row) = parsed.remove(&t.connection_id) {
                row
            } else {
                (
                    "unknown".to_string(),
                    "statut non retourne".to_string(),
                    None,
                )
            };
            let account_label = friendly_account_label(&t);
            let engine = exposed_engine(&t);
            ConnectionStatus {
                connection_id: t.connection_id,
                machine_id: t.machine_id,
                engine,
                agent_type: t.agent_type,
                enabled: any_enabled,
                display_name: t.display_name,
                managed: t.managed,
                profile_dir: t.profile_dir,
                registry_path: t.registry_path,
                registry_host: t.registry_host,
                is_local: t.is_local,
                auth_state,
                detail,
                account_label,
                covered_connections: covered,
                account_email,
            }
        })
        .collect();

    // Ajouter tout CLI officiel réellement présent sur disque (même hors agents.json)
    // afin qu'il apparaisse immédiatement dans Comptes (« À connecter » ou « Connecté »).
    if reachable {
        for cand in detected_candidates {
            if let Some((auth_state, raw_detail, account_email)) =
                parsed.remove(&cand.connection_id)
                && auth_state != "binary_missing"
            {
                let account_label = friendly_account_label(&cand);
                let detail = if raw_detail.is_empty() {
                    "CLI installé (hors registre)".to_string()
                } else {
                    format!("CLI installé (hors registre) · {raw_detail}")
                };
                statuses.push(ConnectionStatus {
                    connection_id: cand.connection_id.clone(),
                    machine_id: cand.machine_id,
                    engine: cand.engine,
                    agent_type: cand.agent_type,
                    enabled: false,
                    display_name: None,
                    managed: false,
                    profile_dir: None,
                    registry_path: String::new(),
                    registry_host: String::new(),
                    is_local: cand.is_local,
                    auth_state,
                    detail,
                    account_label,
                    covered_connections: vec![cand.connection_id],
                    account_email,
                });
            }
        }
    }
    statuses
}

/// Lit les lignes `id<TAB>état<TAB>détail[<TAB>email]` produites par le script de sonde.
fn parse_probe_output(text: &str) -> HashMap<String, (String, String, Option<String>)> {
    let mut parsed = HashMap::new();
    for line in text.lines() {
        let mut parts = line.splitn(4, '\t');
        if let (Some(id), Some(state), Some(detail)) = (parts.next(), parts.next(), parts.next()) {
            let email = parts
                .next()
                .map(str::trim)
                .filter(|e| e.contains('@') && e.len() <= 160 && !e.contains(' '))
                .map(str::to_string);
            parsed.insert(
                id.to_string(),
                (state.to_string(), detail.trim().to_string(), email),
            );
        }
    }
    parsed
}

pub(crate) fn collect_fleet_status(
    registry_override: Option<&Path>,
) -> Result<FleetAuthStatus, String> {
    let (local_machine, known_machines, targets) =
        load_fleet_connections_with_machines(registry_override)?;
    let mut grouped: BTreeMap<String, Vec<ConnectionTarget>> = BTreeMap::new();
    if registry_override.is_none() {
        for m in &known_machines {
            grouped.entry(m.clone()).or_default();
        }
    }
    for target in targets {
        grouped
            .entry(target.machine_id.clone())
            .or_default()
            .push(target);
    }
    let machines: Vec<String> = grouped.keys().cloned().collect();
    let handles: Vec<_> = grouped
        .into_iter()
        .map(|(machine, items)| {
            let is_local = machine == local_machine;
            std::thread::spawn(move || probe_machine(machine, is_local, items))
        })
        .collect();
    let mut connections = Vec::new();
    for handle in handles {
        if let Ok(mut rows) = handle.join() {
            connections.append(&mut rows);
        }
    }
    connections.sort_by(|a, b| {
        a.machine_id
            .cmp(&b.machine_id)
            .then_with(|| a.engine.cmp(&b.engine))
            .then_with(|| a.connection_id.cmp(&b.connection_id))
    });
    Ok(FleetAuthStatus {
        local_machine,
        checked_at: now_secs(),
        machines,
        known_machines,
        connections,
    })
}

fn cmd_status(args: &[String]) -> Result<(), String> {
    let mut json_mode = false;
    let mut registry: Option<PathBuf> = None;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--json" => {
                json_mode = true;
                i += 1;
            }
            "--registry" => {
                let value = args.get(i + 1).ok_or("--registry exige un chemin")?;
                registry = Some(PathBuf::from(value));
                i += 2;
            }
            other => return Err(format!("option inconnue : {other}")),
        }
    }
    let status = collect_fleet_status(registry.as_deref())?;
    if json_mode {
        println!(
            "{}",
            serde_json::to_string_pretty(&status).map_err(|e| e.to_string())?
        );
        return Ok(());
    }
    println!(
        "Statut d'authentification des fournisseurs (depuis {}) :",
        status.local_machine
    );
    for row in &status.connections {
        let badge = match row.auth_state.as_str() {
            "authenticated" => "OK",
            "unauthenticated" => "A CONNECTER",
            "keychain_locked" => "TROUSSEAU VERROUILLE",
            "binary_missing" => "ABSENT",
            "machine_unreachable" => "HORS LIGNE",
            _ => "INCONNU",
        };
        let label = if row.account_label.is_empty() {
            row.connection_id.as_str()
        } else {
            row.account_label.as_str()
        };
        let extra = if row.covered_connections.len() > 1 {
            format!(" [couvre: {}]", row.covered_connections.join(", "))
        } else {
            String::new()
        };
        let detail = match row.account_email.as_deref() {
            Some(email) if !row.detail.contains(email) => format!("{email} · {}", row.detail),
            _ => row.detail.clone(),
        };
        println!(
            "  [{:<11}] {:<14} {:<18} ({:<24}) : {}{}",
            badge, row.machine_id, label, row.connection_id, detail, extra
        );
    }
    Ok(())
}

/// Indique si la machine locale dispose d'une session graphique capable d'ouvrir
/// un navigateur sur son propre `127.0.0.1` (faux en SSH ou sur un serveur Linux headless).
pub(crate) fn local_host_has_browser() -> bool {
    if std::env::var_os("SSH_CONNECTION").is_some() {
        return false;
    }
    #[cfg(target_os = "macos")]
    {
        true
    }
    #[cfg(not(target_os = "macos"))]
    {
        std::env::var_os("DISPLAY").is_some_and(|v| !v.is_empty())
            || std::env::var_os("WAYLAND_DISPLAY").is_some_and(|v| !v.is_empty())
    }
}

/// Construit la commande shell de connexion (et optionnellement déconnexion préalable)
/// pour un moteur et un profil donné, en tenant compte du fait que le navigateur de
/// l'utilisateur tourne ou non sur la même machine que le processus CLI.
pub(crate) fn build_login_shell_command_with_browser(
    target: &ConnectionTarget,
    logout_first: bool,
    browser_is_local: bool,
) -> String {
    let path_setup =
        "export PATH=\"$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:$PATH\"";
    let cmd = sh_quote(&target.command);
    let profile = target.profile_dir.as_deref().unwrap_or("");
    let env_prefix = env_prefix_for(&target.engine, profile);
    let body = match target.engine.as_str() {
        // Incident inc-20261208-accb3184 : `auth logout` effaçait les identifiants
        // dès l'ouverture de la fenêtre, coupant les tâches en cours sur ce profil
        // et le laissant vide si la connexion était abandonnée. `auth login` remplace
        // le compte à la réussite seulement (vérifié sur Claude Code 2.1.339).
        "claude" => format!("{env_prefix} {cmd} auth login"),
        "codex" => {
            // Utiliser le callback local 127.0.0.1:1455 uniquement si le CLI et le navigateur
            // de l'utilisateur tournent sur la même machine. Dans tous les autres cas
            // (machine distante, console web HTTPS/reverse proxy, serveur Linux headless),
            // `--device-auth` fonctionne depuis n'importe quel navigateur sans port 1455.
            let login = if target.is_local && browser_is_local {
                format!("{env_prefix} {cmd} login")
            } else {
                format!("{env_prefix} {cmd} login --device-auth")
            };
            if logout_first {
                // Changer de compte sans jamais vider le profil : se connecter dans un
                // dossier temporaire, puis remplacer auth.json seulement à la réussite.
                // Une fenêtre abandonnée laisse l'ancien compte intact (cartae, 08/12/2026 :
                // `logout` puis connexion non terminée = Codex déconnecté deux jours).
                let home = if profile.is_empty() {
                    "\"$HOME/.codex\"".to_string()
                } else {
                    sh_quote(profile)
                };
                let temp_login = login.replacen(
                    &format!("{env_prefix} {cmd}"),
                    &format!("{env_prefix} CODEX_HOME=\"$_bt\" {cmd}"),
                    1,
                );
                // Profil privé (0700) exigé au lancement : sans umask, `mkdir -p` créait 0755
                // et le worker refusait le compte (macbook-m1, 10/12/2026).
                format!(
                    "umask 077 && _bt=$(mktemp -d) && trap 'rm -rf \"$_bt\"' EXIT && {temp_login} && mkdir -p {home} && chmod 700 {home} && cp \"$_bt/auth.json\" {home}/.auth.json.bridget-new && chmod 600 {home}/.auth.json.bridget-new && mv -f {home}/.auth.json.bridget-new {home}/auth.json"
                )
            } else if profile.is_empty() {
                login
            } else {
                // Première connexion : Codex crée CODEX_HOME lui-même ; le rendre privé.
                format!("umask 077 && {login} && chmod 700 {}", sh_quote(profile))
            }
        }
        "antigravity" => {
            let mut flags = String::from("acp");
            if !profile.is_empty() {
                flags.push_str(&format!(
                    " --gemini-dir {} --app-data-dir antigravity-bridget",
                    sh_quote(profile)
                ));
            }
            flags.push_str(" --login");
            let bridget_bin = bridget_bin_quoted(target.is_local);
            format!(
                "{env_prefix} {cmd} {flags} && (if [ \"$(uname -s)\" = \"Darwin\" ]; then {bridget_bin} accounts vault-save >/dev/null 2>&1 || true; fi)"
            )
        }
        "cursor" => {
            if logout_first {
                format!(
                    "{env_prefix} {cmd} logout >/dev/null 2>&1 || true; {env_prefix} {cmd} login"
                )
            } else {
                format!(
                    "_cs=$({env_prefix} {cmd} status 2>&1); printf '%s\\n' \"$_cs\"; if ! printf '%s' \"$_cs\" | grep -qi 'Logged in as '; then {env_prefix} {cmd} login; fi"
                )
            }
        }
        "gemini" => {
            let clear = if logout_first {
                "rm -f \"$HOME/.gemini/oauth_creds.json\" \"$HOME/.gemini/google_accounts.json\" 2>/dev/null || true; "
            } else {
                ""
            };
            format!(
                "{clear}stty cols 512 rows 40 2>/dev/null || true; _bs=$(mktemp); (i=0; while [ \"$i\" -lt 600 ]; do if [ -s \"$HOME/.gemini/oauth_creds.json\" ] && [ \"$HOME/.gemini/oauth_creds.json\" -nt \"$_bs\" ]; then sleep 1; printf '\\n[Bridget] GEMINI_AUTH_OK\\n'; break; fi; sleep 1; i=$((i+1)); done; rm -f \"$_bs\") & _bw=$!; trap 'kill \"$_bw\" 2>/dev/null || true; rm -f \"$_bs\"' EXIT; NO_BROWSER=true TERM=xterm-256color {env_prefix} {cmd} --skip-trust"
            )
        }
        _ => format!(
            "printf 'Moteur non pris en charge : %s\\n' {} && exit 1",
            sh_quote(&target.engine)
        ),
    };
    // Chaque connexion SSH vers un Mac commence avec le trousseau `login.keychain-db`
    // verrouillé, même quand l'écran est allumé. Pour les moteurs qui y écrivent leurs
    // jetons (Cursor, Claude, Antigravity), on réemploie le mot de passe conservé avec
    // accord ; à défaut, `security unlock-keychain` le demande dans cette session.
    let keychain_guard = if !target.is_local
        && matches!(target.engine.as_str(), "cursor" | "claude" | "antigravity")
    {
        format!(
            "{}if [ \"$(uname -s)\" = \"Darwin\" ] && ! security show-keychain-info \"$HOME/Library/Keychains/login.keychain-db\" >/dev/null 2>&1; then \
             printf '[Bridget] KEYCHAIN_LOCKED\\n'; \
             if security unlock-keychain \"$HOME/Library/Keychains/login.keychain-db\"; then \
               printf '[Bridget] KEYCHAIN_UNLOCKED\\n'; \
             else \
               printf '[Bridget] KEYCHAIN_FAILED\\n'; exit 1; \
             fi; fi; ",
            crate::keychain_unlock::PRELUDE
        )
    } else {
        String::new()
    };
    format!("{path_setup}; {keychain_guard}{body}")
}

/// Construit la commande shell de connexion (compatibilité CLI) en détectant
/// automatiquement si l'hôte courant dispose d'un navigateur local.
pub(crate) fn build_login_shell_command(target: &ConnectionTarget, logout_first: bool) -> String {
    let browser_is_local = target.is_local && (cfg!(test) || local_host_has_browser());
    build_login_shell_command_with_browser(target, logout_first, browser_is_local)
}

fn bridget_bin_quoted(is_local: bool) -> String {
    if is_local {
        let exe = std::env::current_exe()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_else(|_| "bridget".to_string());
        sh_quote(&exe)
    } else {
        "\"$HOME/.local/bin/bridget\"".to_string()
    }
}

fn parse_json_payload(raw: &str) -> Result<Value, String> {
    if let Ok(v) = serde_json::from_str::<Value>(raw.trim()) {
        return Ok(v);
    }
    // Tolère une éventuelle bannière de shell avant la ligne JSON.
    for line in raw.lines().rev() {
        let trimmed = line.trim();
        if trimmed.starts_with('{')
            && let Ok(v) = serde_json::from_str::<Value>(trimmed)
        {
            return Ok(v);
        }
    }
    Err(format!("sortie JSON illisible : {}", raw.trim()))
}

pub(crate) fn build_ssh_login_args(target: &ConnectionTarget, login_cmd: String) -> Vec<String> {
    vec![
        "-tt".to_string(),
        "-o".to_string(),
        "ControlMaster=no".to_string(),
        "-o".to_string(),
        "ControlPath=none".to_string(),
        "-o".to_string(),
        "ControlPersist=no".to_string(),
        "-o".to_string(),
        "ServerAliveInterval=15".to_string(),
        "-o".to_string(),
        format!("ConnectTimeout={DEFAULT_SSH_CONNECT_TIMEOUT}"),
        target.machine_id.clone(),
        login_cmd,
    ]
}

/// Prépare (preview + apply) un nouveau compte isolé sur la machine locale ou distante.
pub(crate) fn prepare_isolated_account(
    source: &ConnectionTarget,
    new_id: &str,
) -> Result<String, String> {
    if new_id.is_empty()
        || new_id.len() > 48
        || !new_id
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"_-".contains(&b))
        || !new_id.as_bytes()[0].is_ascii_alphanumeric()
    {
        return Err(
            "identifiant de compte invalide (minuscules, chiffres, - ou _, 1..48 caracteres)"
                .into(),
        );
    }
    let reg = sh_quote(&source.registry_path);
    let from = sh_quote(&source.connection_id);
    let id = sh_quote(new_id);
    let bin = bridget_bin_quoted(source.is_local);
    let preview_cmd = format!("{bin} accounts prepare --registry {reg} --from {from} --id {id}");
    let preview_out = run_shell_capture(source, &preview_cmd)?;
    let parsed =
        parse_json_payload(&preview_out).map_err(|e| format!("aperçu prepare illisible : {e}"))?;
    if parsed.get("status").and_then(Value::as_str) != Some("preview") {
        let msg = parsed
            .get("next_action")
            .or_else(|| parsed.get("code"))
            .and_then(Value::as_str)
            .unwrap_or(&preview_out);
        return Err(format!("préparation refusée : {msg}"));
    }
    let expected = parsed
        .get("expected")
        .and_then(Value::as_str)
        .ok_or("SHA attendu absent de l'aperçu")?;
    let apply_cmd = format!(
        "{bin} accounts prepare --registry {reg} --from {from} --id {id} --expected {} --apply",
        sh_quote(expected)
    );
    let (ok, apply_out) = run_shell_pty_capture(source, &apply_cmd)?;
    if !ok || !apply_out.contains("applied_local") {
        return Err(format!("application refusée : {apply_out}"));
    }
    Ok(format!("account-{new_id}"))
}

/// Active un compte isolé existant (`accounts enable`) sur sa machine cible.
pub(crate) fn enable_isolated_account(target: &ConnectionTarget) -> Result<(), String> {
    let raw_id = target
        .connection_id
        .strip_prefix("account-")
        .ok_or("seuls les comptes isolés account-* s'activent via accounts enable")?;
    let reg = sh_quote(&target.registry_path);
    let id = sh_quote(raw_id);
    let bin = bridget_bin_quoted(target.is_local);
    let preview_cmd = format!("{bin} accounts enable --registry {reg} --id {id}");
    let preview_out = run_shell_capture(target, &preview_cmd)?;
    let parsed =
        parse_json_payload(&preview_out).map_err(|e| format!("aperçu enable illisible : {e}"))?;
    let expected = parsed
        .get("expected")
        .and_then(Value::as_str)
        .ok_or("SHA attendu absent pour enable")?;
    let apply_cmd = format!(
        "{bin} accounts enable --registry {reg} --id {id} --expected {} --apply",
        sh_quote(expected)
    );
    let (ok, apply_out) = run_shell_pty_capture(target, &apply_cmd)?;
    if !ok || !apply_out.contains("applied_local") {
        return Err(format!("activation refusée : {apply_out}"));
    }
    Ok(())
}

fn run_shell_capture(target: &ConnectionTarget, shell_cmd: &str) -> Result<String, String> {
    let output = if target.is_local {
        Command::new("bash")
            .args(["-lc", shell_cmd])
            .stdin(Stdio::null())
            .output()
            .map_err(|e| e.to_string())?
    } else {
        if !valid_machine_id(&target.machine_id) {
            return Err("machine cible invalide".into());
        }
        Command::new("ssh")
            .args([
                "-o",
                "BatchMode=yes",
                "-o",
                &format!("ConnectTimeout={DEFAULT_SSH_CONNECT_TIMEOUT}"),
                &target.machine_id,
                shell_cmd,
            ])
            .stdin(Stdio::null())
            .output()
            .map_err(|e| e.to_string())?
    };
    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    let stderr = String::from_utf8_lossy(&output.stderr).into_owned();
    if !output.status.success() && stdout.trim().is_empty() {
        return Err(format!("échec commande : {stderr}"));
    }
    Ok(stdout)
}

fn run_shell_pty_capture(
    target: &ConnectionTarget,
    shell_cmd: &str,
) -> Result<(bool, String), String> {
    let output = if target.is_local {
        #[cfg(target_os = "macos")]
        {
            Command::new("/usr/bin/script")
                .args(["-q", "/dev/null", "bash", "-lc", shell_cmd])
                .stdin(Stdio::null())
                .output()
                .map_err(|e| e.to_string())?
        }
        #[cfg(not(target_os = "macos"))]
        {
            Command::new("/usr/bin/script")
                .args(["-q", "-e", "-c", shell_cmd, "/dev/null"])
                .stdin(Stdio::null())
                .output()
                .map_err(|e| e.to_string())?
        }
    } else {
        if !valid_machine_id(&target.machine_id) {
            return Err("machine cible invalide".into());
        }
        Command::new("ssh")
            .args([
                "-tt",
                "-o",
                "BatchMode=yes",
                "-o",
                &format!("ConnectTimeout={DEFAULT_SSH_CONNECT_TIMEOUT}"),
                &target.machine_id,
                shell_cmd,
            ])
            .stdin(Stdio::null())
            .output()
            .map_err(|e| e.to_string())?
    };
    Ok((
        output.status.success(),
        strip_ansi(&String::from_utf8_lossy(&output.stdout)),
    ))
}

pub(crate) fn open_browser(url: &str) {
    #[cfg(target_os = "macos")]
    let _ = Command::new("open").arg(url).spawn();
    #[cfg(not(target_os = "macos"))]
    let _ = Command::new("xdg-open").arg(url).spawn();
}

fn cmd_login(args: &[String]) -> Result<(), String> {
    let mut connection: Option<String> = None;
    let mut machine: Option<String> = None;
    let mut from: Option<String> = None;
    let mut prepare_id: Option<String> = None;
    let mut logout_first = false;
    let mut registry: Option<PathBuf> = None;

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--connection" | "--id" => {
                connection = Some(
                    args.get(i + 1)
                        .ok_or("--connection exige une valeur")?
                        .clone(),
                );
                i += 2;
            }
            "--machine" => {
                machine = Some(args.get(i + 1).ok_or("--machine exige une valeur")?.clone());
                i += 2;
            }
            "--from" => {
                from = Some(args.get(i + 1).ok_or("--from exige une valeur")?.clone());
                i += 2;
            }
            "--prepare-id" => {
                prepare_id = Some(
                    args.get(i + 1)
                        .ok_or("--prepare-id exige une valeur")?
                        .clone(),
                );
                i += 2;
            }
            "--registry" => {
                registry = Some(PathBuf::from(
                    args.get(i + 1).ok_or("--registry exige un chemin")?,
                ));
                i += 2;
            }
            "--logout-first" => {
                logout_first = true;
                i += 1;
            }
            other => return Err(format!("option inconnue : {other}")),
        }
    }

    let (_, mut targets) = load_fleet_connections(registry.as_deref())?;
    let mut created_account = false;
    let target = if let (Some(from_conn), Some(new_id)) = (from.as_deref(), prepare_id.as_deref()) {
        let source = find_target(&targets, from_conn, machine.as_deref())?;
        println!(
            "Préparation du compte isolé '{}' sur {} depuis {}...",
            new_id, source.machine_id, source.connection_id
        );
        let created_id = prepare_isolated_account(&source, new_id)?;
        created_account = true;
        let (_, refreshed) = load_fleet_connections(registry.as_deref())?;
        targets = refreshed;
        find_target(&targets, &created_id, Some(&source.machine_id))?
    } else if let Some(conn_id) = connection.as_deref() {
        find_target(&targets, conn_id, machine.as_deref())?
    } else {
        return Err(
            "préciser --connection <ID> [--machine <M>] ou --from <ID> --prepare-id <NOM> (ou utiliser bridget accounts ui)"
                .into(),
        );
    };

    let login_cmd = build_login_shell_command(&target, logout_first);
    println!(
        "Connexion {} ({}) sur {}...",
        target.connection_id, target.engine, target.machine_id
    );
    let status = if target.is_local {
        Command::new("bash")
            .args(["-lc", &login_cmd])
            .status()
            .map_err(|e| e.to_string())?
    } else {
        if !valid_machine_id(&target.machine_id) {
            return Err("machine cible invalide".into());
        }
        let ssh_args = build_ssh_login_args(&target, login_cmd);
        Command::new("ssh")
            .args(&ssh_args)
            .status()
            .map_err(|e| e.to_string())?
    };

    if !status.success() {
        return Err(format!("la connexion a échoué (code {:?})", status.code()));
    }
    if created_account {
        println!(
            "Activation du nouveau compte isolé {}...",
            target.connection_id
        );
        enable_isolated_account(&target)?;
    }
    println!(
        "Connexion terminée pour {} sur {}.",
        target.connection_id, target.machine_id
    );
    Ok(())
}

pub(crate) fn find_target(
    targets: &[ConnectionTarget],
    connection_id: &str,
    machine: Option<&str>,
) -> Result<ConnectionTarget, String> {
    let matches: Vec<_> = targets
        .iter()
        .filter(|t| t.connection_id == connection_id && machine.is_none_or(|m| t.machine_id == m))
        .cloned()
        .collect();
    match matches.len() {
        0 => Err(format!("connexion introuvable : {connection_id}")),
        1 => Ok(matches.into_iter().next().unwrap()),
        _ => Err(format!(
            "connexion '{connection_id}' présente sur plusieurs machines ; préciser --machine"
        )),
    }
}

/// Reconnaît strictement un code ou une URL de retour OAuth pour Antigravity, Gemini ou Claude.
pub(crate) fn looks_like_oauth_clipboard_code(engine: &str, raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.len() < 24 || trimmed.len() > 2048 || trimmed.chars().any(char::is_whitespace) {
        return false;
    }
    match engine {
        "antigravity" | "gemini" => {
            (trimmed.starts_with("4/0A") || trimmed.starts_with("4/")) && trimmed.len() >= 30
                || (trimmed.starts_with("https://antigravity.google/oauth-callback?")
                    && trimmed.contains("code="))
        }
        "claude" => {
            if trimmed.starts_with("https://platform.claude.com/oauth/code/callback?")
                && trimmed.contains("code=")
            {
                return true;
            }
            if let Some((left, right)) = trimmed.split_once('#') {
                left.len() >= 20
                    && right.len() >= 20
                    && left
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
                    && right
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
            } else {
                false
            }
        }
        _ => false,
    }
}

/// Extrait l'identifiant du compte affiché par le CLI après connexion réussie.
pub(crate) fn extract_logged_in_account(line: &str) -> Option<String> {
    let lower = line.to_ascii_lowercase();
    let idx = lower.find("logged in as ")?;
    let after = &line[idx + "logged in as ".len()..];
    let candidate = after
        .split_whitespace()
        .next()?
        .trim_end_matches(['.', ',', ';', ')', '"']);
    if candidate.contains('@') && candidate.len() >= 5 && candidate.len() <= 160 {
        Some(candidate.to_string())
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn spec483_glm_via_gclaude_is_exposed_as_glm_not_claude() {
        let target = |command: &str| ConnectionTarget {
            connection_id: "x".into(),
            machine_id: "srv".into(),
            engine: "claude".into(),
            agent_type: "x".into(),
            enabled: true,
            display_name: None,
            managed: false,
            command: command.into(),
            profile_dir: None,
            registry_path: String::new(),
            registry_host: String::new(),
            is_local: false,
        };
        assert_eq!(exposed_engine(&target("/home/u/.local/bin/gclaude")), "glm");
        assert_eq!(
            exposed_engine(&target("/home/u/.local/bin/claude")),
            "claude"
        );
    }

    #[test]
    fn probe_output_reads_optional_email_column() {
        let parsed = parse_probe_output(
            "agy\tauthenticated\tcompte-b@example.com\tcompte-b@example.com\n\
             cx\tauthenticated\tLogged in using ChatGPT\tcompte-e@example.com\n\
             cur\tkeychain_locked\tTrousseau macOS verrouillé\tuncompte@example.com\n\
             old\tauthenticated\t7 modeles visibles\n\
             bad\tunauthenticated\tnon connecte\tpas un email\n",
        );
        assert_eq!(parsed["agy"].2.as_deref(), Some("compte-b@example.com"));
        assert_eq!(parsed["cx"].1, "Logged in using ChatGPT");
        assert_eq!(parsed["cx"].2.as_deref(), Some("compte-e@example.com"));
        assert_eq!(parsed["cur"].0, "keychain_locked");
        assert_eq!(parsed["cur"].2.as_deref(), Some("uncompte@example.com"));
        assert_eq!(parsed["old"].2, None);
        assert_eq!(parsed["bad"].2, None);
    }

    #[test]
    fn antigravity_email_shell_never_reads_gemini_cli_accounts() {
        let sh = antigravity_email_shell("");
        assert!(sh.contains("antigravity-oauth-token-unified"));
        assert!(sh.contains("antigravity-oauth-token"));
        assert!(sh.contains("applyAuthResult: email="));
        assert!(!sh.contains("google_accounts.json"));
    }

    #[test]
    fn antigravity_email_follows_the_account_really_used() {
        let root = std::env::temp_dir().join(format!("bgem-{}", uuid::Uuid::new_v4().simple()));
        let data = root.join("antigravity-bridget");
        std::fs::create_dir_all(data.join("log")).unwrap();
        std::fs::write(
            data.join("log/acp-server-1.log"),
            "I applyAuthResult: email=actif@example.com, authMethod=consumer\n",
        )
        .unwrap();
        std::fs::write(
            data.join("log/acp-server-2.log"),
            "I ouverture sans authentification\n",
        )
        .unwrap();
        // Fichier jeton écrit après les journaux, comme celui laissé sur le Mac.
        std::fs::write(
            data.join("antigravity-oauth-token"),
            br#"{"id_token_email":"fichier@example.com"}"#,
        )
        .unwrap();
        let script = format!(
            "{}; printf %s \"$_age\"",
            antigravity_email_shell(root.to_str().unwrap())
        );
        let out = std::process::Command::new("/bin/sh")
            .args(["-c", &script])
            .output()
            .unwrap();
        let expected = if cfg!(target_os = "macos") {
            "actif@example.com"
        } else {
            "fichier@example.com"
        };
        assert_eq!(String::from_utf8_lossy(&out.stdout), expected);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn antigravity_headless_env_blocks_browser_and_strips_desktop_session() {
        let prefix = antigravity_headless_env_prefix();
        assert!(prefix.contains("NO_BROWSER=true"));
        assert!(prefix.contains("BROWSER=/bin/false"));
        for key in ANTIGRAVITY_HEADLESS_UNSET_ENV {
            assert!(
                prefix.contains(&format!("-u {key}")),
                "la variable de session graphique {key} doit être retirée"
            );
        }
    }

    #[test]
    fn antigravity_file_token_detects_unified_and_legacy_tokens() {
        let root =
            std::env::temp_dir().join(format!("bridget-agy-token-test-{}", uuid::Uuid::new_v4()));
        let cli_dir = root.join(".gemini").join("antigravity-cli");
        std::fs::create_dir_all(&cli_dir).unwrap();
        assert!(!has_antigravity_file_token(Some(&root), None));

        let unified = cli_dir.join("antigravity-oauth-token-unified");
        std::fs::write(&unified, b"").unwrap();
        assert!(
            !has_antigravity_file_token(Some(&root), None),
            "un fichier vide ne compte pas comme un jeton valide"
        );
        std::fs::write(&unified, br#"{"id_token_email":"test@example.com"}"#).unwrap();
        assert!(has_antigravity_file_token(Some(&root), None));

        let iso = root.join("isolated");
        let iso_sub = iso.join("antigravity-bridget");
        std::fs::create_dir_all(&iso_sub).unwrap();
        assert!(!has_antigravity_file_token(Some(&root), iso.to_str()));
        std::fs::write(iso_sub.join("antigravity-oauth-token"), b"tok").unwrap();
        assert!(has_antigravity_file_token(Some(&root), iso.to_str()));

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn antigravity_lifecycle_build_environment_strips_desktop_and_blocks_browser() {
        let def: crate::registry::AgentDefinition = serde_json::from_value(serde_json::json!({
            "command": "/usr/local/bin/agy",
            "args": ["acp"],
            "protocol": "acp",
            "pass_env": [
                "DISPLAY",
                "WAYLAND_DISPLAY",
                "DBUS_SESSION_BUS_ADDRESS",
                "XDG_CURRENT_DESKTOP"
            ]
        }))
        .expect("def agy");
        let mut source = crate::lifecycle::SourceEnvironment::new();
        source.insert("HOME".into(), "/tmp".into());
        source.insert("DISPLAY".into(), ":1".into());
        source.insert("WAYLAND_DISPLAY".into(), "wayland-0".into());
        source.insert(
            "DBUS_SESSION_BUS_ADDRESS".into(),
            "unix:path=/run/user/1000/bus".into(),
        );
        source.insert("XDG_CURRENT_DESKTOP".into(), "KDE".into());
        let env = crate::lifecycle::build_environment(&def, &source).expect("env agy");
        assert_eq!(env.get("NO_BROWSER").and_then(|v| v.to_str()), Some("true"));
        assert_eq!(
            env.get("BROWSER").and_then(|v| v.to_str()),
            Some("/bin/false")
        );
        for key in ANTIGRAVITY_HEADLESS_UNSET_ENV {
            assert!(
                !env.contains_key(*key),
                "build_environment ne doit jamais transmettre {key} à agy"
            );
        }
    }

    #[test]
    fn spec308_sh_quote_and_machine_validation() {
        assert_eq!(sh_quote("simple"), "'simple'");
        assert_eq!(sh_quote("a'b"), "'a'\"'\"'b'");
        assert!(valid_machine_id("cartae"));
        assert!(valid_machine_id("sysle2"));
        assert!(!valid_machine_id("-oProxyCommand=bad"));
        assert!(!valid_machine_id("host;rm -rf /"));
    }

    #[test]
    fn spec308_extract_auth_url_and_strip_ansi() {
        let raw = "\x1b[32mOpen this URL:\x1b[0m https://accounts.google.com/o/oauth2/v2/auth?client_id=123\r\n";
        assert_eq!(
            extract_auth_url(raw).as_deref(),
            Some("https://accounts.google.com/o/oauth2/v2/auth?client_id=123")
        );
        // Une URL de documentation générique ne doit pas être confondue avec un lien OAuth.
        assert_eq!(
            extract_auth_url("See docs at https://antigravity.google/docs/install.md"),
            None
        );
        assert_eq!(extract_auth_url("no link here"), None);
        assert_eq!(
            cmd_missing_condition("agy"),
            "! command -v 'agy' >/dev/null 2>&1"
        );
        assert_eq!(
            cmd_missing_condition("/usr/local/bin/agy"),
            "[ ! -x '/usr/local/bin/agy' ]"
        );
        assert!(looks_like_oauth_clipboard_code(
            "antigravity",
            "4/0AUn6Hd_0-XIlNMRKGGh-JY09C7sJGeSq0VEx0WH3C0Y5ET0V2uMCwRgQ2tQ5hRrap2puA"
        ));
        assert!(looks_like_oauth_clipboard_code(
            "antigravity",
            "https://antigravity.google/oauth-callback?state=abc&code=4/0AUn6Hd_0-1234567890"
        ));
        assert!(!looks_like_oauth_clipboard_code(
            "antigravity",
            "un texte ordinaire dans le presse-papiers"
        ));
        assert!(looks_like_oauth_clipboard_code(
            "claude",
            "abcdefghijklmnopqrstuvwx#0123456789abcdefghijkl"
        ));
        assert!(!looks_like_oauth_clipboard_code(
            "codex",
            "4/0AUn6Hd_0-123456789012345678901234"
        ));
        assert_eq!(
            extract_logged_in_account("Logged in as compte-a@example.com.\n").as_deref(),
            Some("compte-a@example.com")
        );
    }

    #[test]
    fn spec308_build_login_commands_isolate_profiles_and_clear_env() {
        let target = |engine: &str, cmd: &str, profile: Option<&str>| ConnectionTarget {
            connection_id: format!("{engine}-test"),
            machine_id: "cartae".into(),
            engine: engine.into(),
            agent_type: engine.into(),
            enabled: true,
            display_name: None,
            managed: profile.is_some(),
            command: cmd.into(),
            profile_dir: profile.map(str::to_string),
            registry_path: "/home/moi/.cache/bridget-core/agents.json".into(),
            registry_host: String::new(),
            is_local: false,
        };

        let agy_cmd = build_login_shell_command(
            &target(
                "antigravity",
                "/home/moi/.local/bin/agy",
                Some("/tmp/acc/antigravity"),
            ),
            false,
        );
        assert!(agy_cmd.contains("-u GEMINI_API_KEY"));
        assert!(agy_cmd.contains("--gemini-dir '/tmp/acc/antigravity'"));
        assert!(agy_cmd.contains("--app-data-dir antigravity-bridget --login"));
        assert!(agy_cmd.contains("security unlock-keychain"));
        assert!(agy_cmd.contains("[Bridget] KEYCHAIN_LOCKED"));

        let cursor_cmd = build_login_shell_command(
            &target("cursor", "/Users/moi/.local/bin/cursor-agent", None),
            false,
        );
        assert!(cursor_cmd.contains("security unlock-keychain"));
        assert!(cursor_cmd.contains("cursor-agent' login"));

        let claude_cmd = build_login_shell_command(
            &target(
                "claude",
                "/home/moi/.local/bin/claude",
                Some("/tmp/acc/claude"),
            ),
            true,
        );
        assert!(claude_cmd.contains("CLAUDE_CONFIG_DIR='/tmp/acc/claude'"));
        assert!(claude_cmd.contains("ANTHROPIC_CONFIG_DIR='/tmp/acc/claude/anthropic'"));
        assert!(!claude_cmd.contains("auth logout"));
        assert!(claude_cmd.contains("auth login"));

        let codex_cmd = build_login_shell_command(
            &target("codex", "/usr/local/bin/codex", Some("/tmp/acc/codex")),
            false,
        );
        assert!(codex_cmd.contains("CODEX_HOME='/tmp/acc/codex'"));
        assert!(codex_cmd.contains("-u OPENAI_API_KEY"));
        assert!(codex_cmd.contains("login --device-auth"));

        let mut local_codex = target("codex", "/usr/local/bin/codex", None);
        local_codex.is_local = true;
        let local_codex_cmd = build_login_shell_command(&local_codex, true);
        // Changer de compte ne vide jamais le profil : connexion en dossier temporaire,
        // remplacement d'auth.json seulement à la réussite.
        assert!(!local_codex_cmd.contains("logout"));
        assert!(local_codex_cmd.contains("CODEX_HOME=\"$_bt\""));
        assert!(
            local_codex_cmd.contains(
                "mv -f \"$HOME/.codex\"/.auth.json.bridget-new \"$HOME/.codex\"/auth.json"
            )
        );
        assert!(local_codex_cmd.contains(" login && mkdir -p "));
        assert!(!local_codex_cmd.contains("--device-auth"));

        let remote_codex = target("codex", "/home/moi/.local/bin/codex", None);
        let ssh_args = build_ssh_login_args(&remote_codex, codex_cmd);
        assert!(ssh_args.iter().any(|a| a == "ControlMaster=no"));
        assert!(ssh_args.iter().any(|a| a == "ControlPath=none"));
        assert!(ssh_args.iter().any(|a| a == "ControlPersist=no"));
        assert!(!ssh_args.iter().any(|a| a == "-L" || a.contains("1455")));

        assert_eq!(
            extract_device_code("   3T34-UASYE\r\n").as_deref(),
            Some("3T34-UASYE")
        );
        assert_eq!(
            extract_device_code("ABCD-EFGH").as_deref(),
            Some("ABCD-EFGH")
        );
        assert_eq!(extract_device_code("2026-11-26"), None);
        assert_eq!(extract_device_code("Enter this one-time code"), None);
        assert_eq!(extract_device_code("abcd-efgh"), None);
    }

    #[test]
    fn spec309_group_machine_accounts_deduplicates_shared_profiles() {
        let mk = |cid: &str, engine: &str, cmd: &str, profile: Option<&str>| ConnectionTarget {
            connection_id: cid.into(),
            machine_id: "sysle2".into(),
            engine: engine.into(),
            agent_type: cid.into(),
            enabled: true,
            display_name: None,
            managed: cid.starts_with("account-"),
            command: cmd.into(),
            profile_dir: profile.map(str::to_string),
            registry_path: "/home/moi/.config/bridget/agents.json".into(),
            registry_host: String::new(),
            is_local: false,
        };
        let grouped = group_machine_accounts(vec![
            mk(
                "claude-sysle2-haiku213",
                "claude",
                "/home/moi/.local/bin/claude",
                None,
            ),
            mk(
                "claude-sysle2-native",
                "claude",
                "/home/moi/.local/bin/claude",
                None,
            ),
            mk(
                "codex-sysle2-terra213",
                "codex",
                "/home/moi/.local/bin/codex",
                None,
            ),
            mk("codex-sysle2", "codex", "/home/moi/.local/bin/codex", None),
            mk(
                "codex-pro",
                "codex",
                "/Users/moi/.local/bin/codex-pro",
                None,
            ),
            mk(
                "antigravity-sysle2",
                "antigravity",
                "/home/moi/.local/bin/agy",
                None,
            ),
        ]);
        assert_eq!(grouped.len(), 4);
        let claude = grouped
            .iter()
            .find(|(t, _, _)| t.engine == "claude")
            .unwrap();
        assert_eq!(claude.0.connection_id, "claude-sysle2-native");
        assert_eq!(
            claude.1,
            vec!["claude-sysle2-haiku213", "claude-sysle2-native"]
        );
        let codex = grouped
            .iter()
            .find(|(t, _, _)| t.connection_id == "codex-sysle2")
            .unwrap();
        assert_eq!(codex.1, vec!["codex-sysle2", "codex-sysle2-terra213"]);
    }

    #[test]
    fn spec318_gemini_login_command_and_clipboard_code() {
        let target = ConnectionTarget {
            connection_id: "detected-gemini-ksstore".into(),
            machine_id: "ksstore".into(),
            engine: "gemini".into(),
            agent_type: "gemini".into(),
            enabled: false,
            display_name: None,
            managed: false,
            command: "gemini".into(),
            profile_dir: None,
            registry_path: String::new(),
            registry_host: String::new(),
            is_local: false,
        };
        let cmd = build_login_shell_command(&target, false);
        assert!(cmd.contains("NO_BROWSER=true"));
        assert!(cmd.contains("--skip-trust"));
        assert!(cmd.contains("stty cols 512"));
        assert!(cmd.contains("GEMINI_AUTH_OK"));
        assert!(!cmd.contains("rm -f \"$HOME/.gemini/oauth_creds.json\""));
        let logout_cmd = build_login_shell_command(&target, true);
        assert!(logout_cmd.contains("rm -f \"$HOME/.gemini/oauth_creds.json\""));
        assert!(looks_like_oauth_clipboard_code(
            "gemini",
            "4/0AeanS0a1234567890abcdefghijklmnopqrstuvwxyz"
        ));
        assert!(!looks_like_oauth_clipboard_code("gemini", "short"));
    }

    #[test]
    fn spec479_master_cartae_registry_populates_all_fleet_machines_and_connections() {
        let master_json = serde_json::json!({
            "agents": {
                "claude": { "command": "/home/moi/.local/bin/claude", "args": [], "protocol": "claude_stream_json" },
                "claude-mac": { "command": "/Users/moi/.local/bin/claude", "args": [], "protocol": "claude_stream_json" }
            },
            "machines": {
                "cartae": { "enabled": true, "worker_id": "worker-cartae", "credential_fingerprint": "0".repeat(64), "allowed_agent_types": ["claude"], "provisioning_revision": 1, "mappings": {} },
                "monordinateur": { "enabled": true, "worker_id": "worker-monordinateur", "credential_fingerprint": "1".repeat(64), "allowed_agent_types": ["claude-mac"], "provisioning_revision": 1, "mappings": {} },
                "macbook-m1": { "enabled": true, "worker_id": "worker-macbook-m1", "credential_fingerprint": "2".repeat(64), "allowed_agent_types": ["claude-mac"], "provisioning_revision": 1, "mappings": {} }
            },
            "routing_policy": {
                "version": 2,
                "revision": 1,
                "enabled": true,
                "connections": [
                    { "connection_id": "claude-cartae", "agent_type": "claude", "machine_id": "cartae", "engine": "claude", "enabled": true },
                    { "connection_id": "claude-mac", "agent_type": "claude-mac", "machine_id": "monordinateur", "engine": "claude", "enabled": true },
                    { "connection_id": "claude-macbook-m1", "agent_type": "claude-mac", "machine_id": "macbook-m1", "engine": "claude", "enabled": true }
                ],
                "model_catalog": {
                    "claude-cartae": [{"model": "claude-sonnet-5-5", "supported_efforts": [], "default_effort": null, "provenance": "declared", "observed_at": null}],
                    "claude-mac": [{"model": "claude-sonnet-5-5", "supported_efforts": [], "default_effort": null, "provenance": "declared", "observed_at": null}],
                    "claude-macbook-m1": [{"model": "claude-sonnet-5-5", "supported_efforts": [], "default_effort": null, "provenance": "declared", "observed_at": null}]
                },
                "machine_policies": {
                    "cartae": {"enabled": true},
                    "monordinateur": {"enabled": true},
                    "macbook-m1": {"enabled": true}
                }
            }
        })
        .to_string();
        AgentRegistry::from_json(
            &master_json,
            Path::new("/home/moi/.cache/bridget-core/agents.json"),
        )
        .expect("fixture registre maître valide");

        let mut known = BTreeSet::from(["cartae".to_string()]);
        let mut remote = Vec::new();
        let targets = load_master_registry_into_fleet(
            Path::new("/home/moi/.cache/bridget-core/agents.json"),
            &master_json,
            "cartae",
            "cartae",
            &mut known,
            &mut remote,
        );
        assert!(known.contains("cartae"));
        assert!(known.contains("monordinateur"));
        assert!(known.contains("macbook-m1"));
        assert!(targets.iter().any(|t| t.connection_id == "claude-mac"
            && t.machine_id == "monordinateur"
            && !t.is_local));
        assert!(
            targets
                .iter()
                .any(|t| t.connection_id == "claude-macbook-m1"
                    && t.machine_id == "macbook-m1"
                    && !t.is_local)
        );
        assert!(
            targets.iter().any(|t| t.connection_id == "claude-cartae"
                && t.machine_id == "cartae"
                && t.is_local)
        );
    }

    #[test]
    fn spec481_resolve_federation_master_is_generic_for_any_host_and_user() {
        // 1. Daemon distant arbitraire ("vps-paris", utilisateur "alice").
        let remote = resolve_federation_master_from_parts(
            "laptop-bob",
            None,
            None,
            Some((
                "vps-paris".to_string(),
                Some(PathBuf::from("/home/alice/.cache/bridget-core")),
            )),
            Some(PathBuf::from("/Users/bob/.cache/bridget-core")),
            false,
        )
        .expect("maître distant résolu");
        assert_eq!(remote.host, "vps-paris");
        assert!(!remote.is_local);
        assert_eq!(
            remote.registry_path(),
            PathBuf::from("/home/alice/.cache/bridget-core/agents.json")
        );
        assert_eq!(
            remote.arbitrage_path(),
            PathBuf::from("/home/alice/.cache/bridget-core/account-arbitrage.json")
        );
        assert!(remote.is_master_host("vps-paris"));
        assert!(!remote.is_master_host("laptop-bob"));

        // 2. Même machine locale qui héberge le maître (bridget.db + agents.json locaux).
        let local_master = resolve_federation_master_from_parts(
            "vps-paris",
            None,
            None,
            None,
            Some(PathBuf::from("/home/alice/.cache/bridget-core")),
            true,
        )
        .expect("maître local résolu");
        assert_eq!(local_master.host, "vps-paris");
        assert!(local_master.is_local);
        assert_eq!(
            local_master.db_path(),
            PathBuf::from("/home/alice/.cache/bridget-core/bridget.db")
        );

        // 3. Override explicite par BRIDGET_MASTER_HOST + BRIDGET_MASTER_CORE_DIR.
        let env_master = resolve_federation_master_from_parts(
            "worker-01",
            Some("hub-lyon"),
            Some("/srv/bridget"),
            None,
            None,
            false,
        )
        .expect("maître env résolu");
        assert_eq!(env_master.host, "hub-lyon");
        assert!(!env_master.is_local);
        assert_eq!(
            env_master.registry_path(),
            PathBuf::from("/srv/bridget/agents.json")
        );

        // 4. Mode autonome sans maître.
        let standalone = resolve_federation_master_from_parts(
            "solo-host",
            None,
            None,
            None,
            Some(PathBuf::from("/home/solo/.cache/bridget-core")),
            false,
        );
        assert!(standalone.is_none());

        // 5. Extraction générique du préfixe utilisateur sans nom en dur.
        assert_eq!(
            derive_home_prefix_from_path("/Users/alice/.cache/bridget-core/worker-mac-agents.json"),
            Some("/Users/alice".to_string())
        );
        assert_eq!(
            derive_home_prefix_from_path("/home/bob/.config/bridget/agents.json"),
            Some("/home/bob".to_string())
        );
        assert_eq!(derive_home_prefix_from_path("agents.json"), None);
    }

    #[test]
    fn spec482_codex_uses_device_auth_whenever_browser_is_remote_even_for_local_target() {
        let local_target = ConnectionTarget {
            connection_id: "codex-hub".into(),
            machine_id: "vps-paris".into(),
            engine: "codex".into(),
            agent_type: "codex".into(),
            enabled: true,
            display_name: None,
            managed: false,
            command: "codex".into(),
            profile_dir: None,
            registry_path: "/home/alice/.cache/bridget-core/agents.json".into(),
            registry_host: String::new(),
            is_local: true,
        };
        // Console distante ou serveur Linux sans navigateur -> --device-auth obligatoire.
        let remote_browser_cmd =
            build_login_shell_command_with_browser(&local_target, false, false);
        assert!(
            remote_browser_cmd.contains("login --device-auth"),
            "cmd={remote_browser_cmd}"
        );
        // Navigateur sur le même poste local -> callback 127.0.0.1:1455 direct conservé.
        let same_host_cmd = build_login_shell_command_with_browser(&local_target, false, true);
        assert!(same_host_cmd.ends_with("login"), "cmd={same_host_cmd}");
        assert!(!same_host_cmd.contains("--device-auth"));

        // Vérification sur la sortie réelle de `codex login --device-auth`.
        let sample = "1. Open this link in your browser and sign in to your account\n   https://auth.openai.com/codex/device\n\n2. Enter this one-time code (expires in 15 minutes)\n   QD30-EAZFJ\n";
        assert_eq!(
            extract_auth_url(sample).as_deref(),
            Some("https://auth.openai.com/codex/device")
        );
        assert_eq!(extract_device_code(sample).as_deref(), Some("QD30-EAZFJ"));
    }

    #[test]
    fn wait_child_output_bounded_drains_large_stdout_and_stderr_without_deadlock() {
        let child = Command::new("python3")
            .args([
                "-c",
                "import sys; sys.stdout.write('A'*262144); sys.stderr.write('B'*131072)",
            ])
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn python3");
        let out = wait_child_output_bounded(child, None, 10).expect("no deadlock on >64KiB pipes");
        assert!(out.status.success());
        assert_eq!(out.stdout.len(), 262_144);
        assert_eq!(out.stderr.len(), 131_072);
    }
}
