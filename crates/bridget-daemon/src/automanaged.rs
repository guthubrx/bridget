//! Gestion `automanaged` (active par défaut) :
//! - Auto-référencement additif des nouveaux modèles annoncés par les fournisseurs
//!   (Codex, Antigravity, Cursor et Claude) dans les registres `agents.json` (verrouillés et validés).
//! - Mise à jour périodique des CLI fournisseurs (`claude`, `codex`, `agy`) via leurs
//!   commandes officielles, sans interrompre les missions en cours.
//!
//! Configuration privée : `~/.cache/bridget-core/automanaged.json` (absent => actif par défaut).
//! État privé           : `~/.cache/bridget-core/automanaged-state.json`.

use crate::cli_table::table_println as println;
use crate::registry::AgentRegistry;
use bridget_transport::provider_catalogue::catalogue_token;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::os::unix::io::AsRawFd;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

pub(crate) const DEFAULT_INTERVAL_SECS: u64 = 21600; // 6 heures
const CLI_UPDATE_TIMEOUT_SECS: u64 = 180;
const MODEL_PROBE_TIMEOUT_SECS: u64 = 12;

fn default_true() -> bool {
    true
}
fn default_interval() -> u64 {
    DEFAULT_INTERVAL_SECS
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct AutomanagedConfig {
    /// Désactivé par défaut (lot 1) : les mises à jour automatiques de CLI externes
    /// (`claude update`, `npm install -g`, etc.) changent les protocoles à chaud et
    /// doivent être activées explicitement via `bridget automanaged set cli-updates on`.
    #[serde(default)]
    pub cli_updates: bool,
    #[serde(default = "default_true")]
    pub model_sync: bool,
    #[serde(default = "default_interval")]
    pub interval_secs: u64,
}

impl Default for AutomanagedConfig {
    fn default() -> Self {
        Self {
            cli_updates: false,
            model_sync: true,
            interval_secs: DEFAULT_INTERVAL_SECS,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct CliUpdateOutcome {
    pub engine: String,
    pub command: String,
    pub method: String,
    pub version_before: Option<String>,
    pub version_after: Option<String>,
    pub status: String,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct RegistryModelSyncOutcome {
    pub registry_path: String,
    pub added: BTreeMap<String, Vec<String>>,
    pub total_added: usize,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub removed: BTreeMap<String, Vec<String>>,
    #[serde(default)]
    pub total_removed: usize,
    pub status: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub(crate) struct AutomanagedState {
    pub last_run_at: Option<i64>,
    pub last_cli_check_at: Option<i64>,
    pub last_model_sync_at: Option<i64>,
    #[serde(default)]
    pub last_model_success_at: Option<i64>,
    #[serde(default)]
    pub cli_results: Vec<CliUpdateOutcome>,
    #[serde(default)]
    pub model_results: Vec<RegistryModelSyncOutcome>,
    /// Compteur d'absences consécutives par `<connection_id>::<model>` avant élagage
    /// effectif (exige `>= 2` sondes saines consécutives pour éviter un retrait sur
    /// sonde partielle ou dégradée).
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub missing_model_strikes: BTreeMap<String, u32>,
    pub last_error: Option<String>,
}

#[derive(Debug, Clone)]
pub(crate) struct DiscoveredModel {
    pub model: String,
    pub supported_efforts: Vec<String>,
    pub default_effort: Option<String>,
}

fn now_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64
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

pub(crate) fn config_path() -> Result<PathBuf, String> {
    Ok(state_dir()?.join("automanaged.json"))
}

pub(crate) fn state_path() -> Result<PathBuf, String> {
    Ok(state_dir()?.join("automanaged-state.json"))
}

pub(crate) fn load_config() -> AutomanagedConfig {
    let Ok(path) = config_path() else {
        return AutomanagedConfig::default();
    };
    let Ok(raw) = fs::read_to_string(&path) else {
        return AutomanagedConfig::default();
    };
    serde_json::from_str(&raw).unwrap_or_default()
}

pub(crate) fn save_config(cfg: &AutomanagedConfig) -> Result<(), String> {
    let dir = state_dir()?;
    crate::environment::ensure_private_directory(&dir)?;
    let path = dir.join("automanaged.json");
    let raw = serde_json::to_string_pretty(cfg).map_err(|e| e.to_string())?;
    write_atomic_private(&path, format!("{raw}\n").as_bytes())
}

pub(crate) fn load_state() -> AutomanagedState {
    let Ok(path) = state_path() else {
        return AutomanagedState::default();
    };
    let Ok(raw) = fs::read_to_string(&path) else {
        return AutomanagedState::default();
    };
    serde_json::from_str(&raw).unwrap_or_default()
}

fn save_state(st: &AutomanagedState) -> Result<(), String> {
    let dir = state_dir()?;
    crate::environment::ensure_private_directory(&dir)?;
    let path = dir.join("automanaged-state.json");
    let raw = serde_json::to_string_pretty(st).map_err(|e| e.to_string())?;
    write_atomic_private(&path, format!("{raw}\n").as_bytes())
}

fn write_atomic_private(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = path.parent().ok_or("dossier parent manquant")?;
    let tmp = parent.join(format!(
        ".{}.tmp-{}",
        path.file_name().and_then(|n| n.to_str()).unwrap_or("file"),
        uuid::Uuid::new_v4().simple()
    ));
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&tmp)
        .map_err(|e| e.to_string())?;
    file.write_all(bytes).map_err(|e| e.to_string())?;
    file.sync_all().map_err(|e| e.to_string())?;
    drop(file);
    fs::rename(&tmp, path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        e.to_string()
    })?;
    let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
    Ok(())
}

const WAIT_BOUNDED_MAX_STREAM_BYTES: usize = 16 * 1024 * 1024;

fn read_stream_bounded<R: std::io::Read>(mut reader: R, max_bytes: usize) -> Vec<u8> {
    let mut out = Vec::new();
    let mut buf = [0u8; 8192];
    loop {
        match reader.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                let remaining = max_bytes.saturating_sub(out.len());
                if remaining > 0 {
                    out.extend_from_slice(&buf[..n.min(remaining)]);
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
    }
    out
}

fn wait_bounded(mut child: Child, timeout_secs: u64) -> Result<std::process::Output, String> {
    // Drainer stdout et stderr en parallèle pendant l'attente pour éviter tout interblocage
    // sur le tampon de tube OS (64 Kio) quand la sortie dépasse 64 Kio (catalogue observé
    // ou réponse `initialize` de Claude).
    let stdout_handle = child.stdout.take().map(|out| {
        std::thread::spawn(move || read_stream_bounded(out, WAIT_BOUNDED_MAX_STREAM_BYTES))
    });
    let stderr_handle = child.stderr.take().map(|err| {
        std::thread::spawn(move || read_stream_bounded(err, WAIT_BOUNDED_MAX_STREAM_BYTES))
    });

    let deadline = Instant::now() + Duration::from_secs(timeout_secs);
    let status = loop {
        if let Some(status) = child.try_wait().map_err(|e| e.to_string())? {
            break status;
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            if let Some(h) = stdout_handle {
                let _ = h.join();
            }
            if let Some(h) = stderr_handle {
                let _ = h.join();
            }
            return Err("delai depasse".into());
        }
        std::thread::sleep(Duration::from_millis(25));
    };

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

fn is_legacy_alias_connection(connection_id: &str) -> bool {
    connection_id.ends_with("-haiku213")
        || connection_id.ends_with("-terra213")
        || connection_id.ends_with("-models62")
}

/// Filtre les modèles candidats à l'auto-référencement pour éviter qu'un catalogue
/// tiers pléthorique (ex. Cursor qui expose 250+ variantes `-fast`/`-thinking` de
/// modèles déjà disponibles sur leurs moteurs natifs) ne sature `MAX_ROUTING_CANDIDATES`.
fn is_automanaged_model_eligible(engine: &str, model: &str) -> bool {
    if engine == "cursor" {
        return model == "auto" || (model.starts_with("composer-") && !model.ends_with("-fast"));
    }
    true
}

fn engine_sync_priority(engine: &str) -> u8 {
    match engine {
        "codex" => 0,
        "claude" => 1,
        "antigravity" => 2,
        "cursor" => 3,
        _ => 4,
    }
}

/// Fusionne de manière strictement additive les nouveaux modèles annoncés dans un objet
/// JSON `agents.json` (sans jamais retirer ni modifier un modèle déjà déclaré),
/// en respectant le plafond `MAX_ROUTING_CANDIDATES` avec priorité aux moteurs natifs.
/// Retourne les modèles ajoutés par `connection_id`.
pub(crate) fn merge_discovered_models_into_registry_value(
    value: &mut Value,
    discovered_by_connection: &BTreeMap<String, Vec<DiscoveredModel>>,
) -> BTreeMap<String, Vec<String>> {
    let mut added_by_conn: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let Some(mut connections) = value
        .pointer("/routing_policy/connections")
        .and_then(Value::as_array)
        .cloned()
    else {
        return added_by_conn;
    };
    connections.sort_by(|a, b| {
        let ea = a.get("engine").and_then(Value::as_str).unwrap_or("");
        let eb = b.get("engine").and_then(Value::as_str).unwrap_or("");
        let ca = a.get("connection_id").and_then(Value::as_str).unwrap_or("");
        let cb = b.get("connection_id").and_then(Value::as_str).unwrap_or("");
        engine_sync_priority(ea)
            .cmp(&engine_sync_priority(eb))
            .then_with(|| ca.cmp(cb))
    });

    let mut current_candidates = crate::registry::catalogue_rows(value);
    let mut left_out = 0usize;
    let max_candidates = crate::registry::MAX_CATALOGUE_ROWS_WRITTEN;

    let mut any_change = false;
    for conn in &connections {
        let Some(cid) = conn.get("connection_id").and_then(Value::as_str) else {
            continue;
        };
        let Some(engine) = conn.get("engine").and_then(Value::as_str) else {
            continue;
        };
        let Some(agent_type) = conn.get("agent_type").and_then(Value::as_str) else {
            continue;
        };
        if !conn
            .get("enabled")
            .and_then(Value::as_bool)
            .unwrap_or(false)
        {
            continue;
        }
        if is_legacy_alias_connection(cid) {
            continue;
        }
        let Some(discovered) = discovered_by_connection.get(cid) else {
            continue;
        };
        if discovered.is_empty() {
            continue;
        }

        // Vérifier que l'agent existe dans `agents`.
        let has_agent = value
            .get("agents")
            .and_then(Value::as_object)
            .is_some_and(|m| m.contains_key(agent_type));
        if !has_agent {
            continue;
        }

        let mut added_here = Vec::new();
        for item in discovered {
            if !is_automanaged_model_eligible(engine, &item.model) {
                continue;
            }
            if !catalogue_token(&item.model) {
                continue;
            }
            if !item.supported_efforts.iter().all(|e| catalogue_token(e)) {
                continue;
            }
            let valid_default = item
                .default_effort
                .as_deref()
                .filter(|d| item.supported_efforts.iter().any(|e| e == d))
                .map(str::to_string)
                .or_else(|| item.supported_efforts.first().cloned());

            // Vérifier le budget avant d'ajouter une nouvelle entrée dans `model_catalog`.
            let needs_catalog_slot = value
                .pointer(&format!("/routing_policy/model_catalog/{cid}"))
                .and_then(Value::as_array)
                .is_some_and(|catalog| {
                    !catalog.iter().any(|m| {
                        m.get("model").and_then(Value::as_str) == Some(item.model.as_str())
                    })
                });
            if needs_catalog_slot && current_candidates >= max_candidates {
                left_out += 1;
                continue;
            }

            // 1. Ajouter dans `agents.<agent_type>.capabilities.models` si absent,
            // ou compléter `efforts` si l'entrée existante est vide alors que le CLI expose des efforts.
            let mut touched = false;
            if let Some(cap_models) = value
                .pointer_mut(&format!("/agents/{agent_type}/capabilities/models"))
                .and_then(Value::as_object_mut)
            {
                let needs_efforts = !item.supported_efforts.is_empty()
                    && cap_models
                        .get(&item.model)
                        .and_then(|v| v.get("efforts"))
                        .and_then(Value::as_array)
                        .is_none_or(Vec::is_empty);
                if !cap_models.contains_key(&item.model) {
                    cap_models.insert(
                        item.model.clone(),
                        json!({ "efforts": item.supported_efforts }),
                    );
                    touched = true;
                } else if needs_efforts {
                    // Mettre à jour `efforts` sur place sans écraser d'autres clés
                    // explicites de la définition (notamment `service_tiers`).
                    if let Some(obj) = cap_models
                        .get_mut(&item.model)
                        .and_then(Value::as_object_mut)
                    {
                        obj.insert("efforts".to_string(), json!(item.supported_efforts));
                    } else {
                        cap_models.insert(
                            item.model.clone(),
                            json!({ "efforts": item.supported_efforts }),
                        );
                    }
                    touched = true;
                }
            }

            // 2. Ajouter dans `routing_policy.model_catalog.<cid>` si absent,
            // ou compléter `supported_efforts` / `default_effort` si vide sur une entrée existante.
            if let Some(catalog) = value
                .pointer_mut(&format!("/routing_policy/model_catalog/{cid}"))
                .and_then(Value::as_array_mut)
            {
                if needs_catalog_slot {
                    let provenance = if engine == "codex" {
                        "codex_model_list"
                    } else {
                        "declared"
                    };
                    catalog.push(json!({
                        "model": item.model,
                        "supported_efforts": item.supported_efforts,
                        "default_effort": valid_default,
                        "provenance": provenance,
                        "observed_at": now_secs()
                    }));
                    current_candidates += 1;
                    touched = true;
                } else if !item.supported_efforts.is_empty()
                    && let Some(existing) = catalog.iter_mut().find(|m| {
                        m.get("model").and_then(Value::as_str) == Some(item.model.as_str())
                    })
                    && existing
                        .get("supported_efforts")
                        .and_then(Value::as_array)
                        .is_none_or(Vec::is_empty)
                    && let Some(obj) = existing.as_object_mut()
                {
                    obj.insert(
                        "supported_efforts".to_string(),
                        json!(item.supported_efforts),
                    );
                    if obj.get("default_effort").is_none_or(Value::is_null) {
                        obj.insert("default_effort".to_string(), json!(valid_default));
                    }
                    obj.insert("observed_at".to_string(), json!(now_secs()));
                    touched = true;
                }
            }

            if touched {
                added_here.push(item.model.clone());
                any_change = true;
            }
        }
        if !added_here.is_empty() {
            added_by_conn.insert(cid.to_string(), added_here);
        }
    }

    if left_out > 0 {
        eprintln!(
            "bridget_catalogue_full {}",
            json!({"rows": current_candidates, "limit": max_candidates, "models_left_out": left_out})
        );
    }

    if any_change
        && let Some(rev) = value
            .pointer("/routing_policy/revision")
            .and_then(Value::as_u64)
        && let Some(next_rev) = rev.checked_add(1)
    {
        value["routing_policy"]["revision"] = json!(next_rev);
    }

    added_by_conn
}

/// Nombre de sondes saines consécutives où un modèle doit être absent avant d'être
/// retiré du catalogue `routing_policy.model_catalog`.
const RETIRED_MODEL_MIN_CONSECUTIVE_MISSES: u32 = 2;
const LARGE_CATALOGUE_MIN: usize = 10;

/// Retire du catalogue (`routing_policy.model_catalog.<cid>`) les modèles qui ne sont plus
/// annoncés par une sonde live saine, en un seul passage (utilitaire direct/tests).
#[cfg(test)]
pub(crate) fn prune_retired_models_in_registry_value(
    value: &mut Value,
    discovered_by_connection: &BTreeMap<String, Vec<DiscoveredModel>>,
) -> BTreeMap<String, Vec<String>> {
    let mut strikes = BTreeMap::new();
    prune_retired_models_with_strikes(value, discovered_by_connection, "", &mut strikes, 1)
}

/// Retire du catalogue (`routing_policy.model_catalog.<cid>`) les modèles absents pendant
/// au moins `min_consecutive_misses` sondes live saines consécutives (`>= 3` modèles éligibles
/// découverts, ou `>= 2` lorsque le catalogue déclaré contient au plus 3 entrées),
/// puis nettoie `agents.<agent_type>.capabilities.models` pour les modèles qui ne sont plus
/// référencés par aucune connexion utilisant cet `agent_type`.
pub(crate) fn prune_retired_models_with_strikes(
    value: &mut Value,
    discovered_by_connection: &BTreeMap<String, Vec<DiscoveredModel>>,
    registry_scope: &str,
    missing_strikes: &mut BTreeMap<String, u32>,
    min_consecutive_misses: u32,
) -> BTreeMap<String, Vec<String>> {
    let required_misses = min_consecutive_misses.max(1);
    let mut removed_by_conn: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let Some(connections) = value
        .pointer("/routing_policy/connections")
        .and_then(Value::as_array)
        .cloned()
    else {
        return removed_by_conn;
    };

    let mut pruned_agent_types: BTreeSet<String> = BTreeSet::new();
    let mut any_change = false;

    for conn in &connections {
        let Some(cid) = conn.get("connection_id").and_then(Value::as_str) else {
            continue;
        };
        let Some(engine) = conn.get("engine").and_then(Value::as_str) else {
            continue;
        };
        let Some(agent_type) = conn.get("agent_type").and_then(Value::as_str) else {
            continue;
        };
        if !conn
            .get("enabled")
            .and_then(Value::as_bool)
            .unwrap_or(false)
            || is_legacy_alias_connection(cid)
        {
            continue;
        }
        // Le menu de Claude Code ne montre que la génération courante : une absence n'y prouve
        // pas un retrait (Opus 5.5 et Sonnet 5.5 répondent encore sans y figurer).
        if engine == "claude" {
            continue;
        }
        let Some(discovered) = discovered_by_connection.get(cid) else {
            continue;
        };
        let mut live_models: BTreeSet<String> = discovered
            .iter()
            .filter(|item| is_automanaged_model_eligible(engine, &item.model))
            .map(|item| item.model.clone())
            .collect();
        if engine == "cursor" && !live_models.is_empty() {
            live_models.insert("auto".to_string());
        }

        let Some(catalog) = value
            .pointer_mut(&format!("/routing_policy/model_catalog/{cid}"))
            .and_then(Value::as_array_mut)
        else {
            continue;
        };
        let declared_len = catalog.len();
        // Ne jamais purger sur une sonde vide ou tronquée : exiger >= 3 modèles live
        // pour les catalogues fournis, ou >= 2 pour les petits catalogues (<= 3 entrées).
        let min_healthy_live = if declared_len <= 3 { 2 } else { 3 };
        if live_models.len() < min_healthy_live {
            continue;
        }
        // Une liste qui perd d'un coup plus d'un tiers d'un grand catalogue décrit l'état
        // du compte (quota épuisé, réponse passagère), pas un retrait de modèles.
        let missing = catalog
            .iter()
            .filter_map(|entry| entry.get("model").and_then(Value::as_str))
            .filter(|model| !live_models.contains(*model))
            .count();
        if declared_len >= LARGE_CATALOGUE_MIN && missing * 3 > declared_len {
            continue;
        }

        let mut removed_here = Vec::new();
        catalog.retain(|entry| {
            let Some(m) = entry.get("model").and_then(Value::as_str) else {
                return true;
            };
            let strike_key = if registry_scope.is_empty() {
                format!("{cid}::{m}")
            } else {
                format!("{registry_scope}::{cid}::{m}")
            };
            if live_models.contains(m) {
                missing_strikes.remove(&strike_key);
                true
            } else {
                let count = missing_strikes.entry(strike_key.clone()).or_insert(0);
                *count = count.saturating_add(1);
                if *count >= required_misses {
                    missing_strikes.remove(&strike_key);
                    removed_here.push(m.to_string());
                    false
                } else {
                    true
                }
            }
        });
        if !removed_here.is_empty() {
            any_change = true;
            pruned_agent_types.insert(agent_type.to_string());
            removed_by_conn.insert(cid.to_string(), removed_here);
        }
    }

    // Ne retirer un modèle de `agents.<agent_type>.capabilities.models` que s'il n'est plus
    // référencé par aucune connexion active utilisant cet `agent_type`.
    for agent_type in &pruned_agent_types {
        let mut still_used: BTreeSet<String> = BTreeSet::new();
        for conn in &connections {
            if conn.get("agent_type").and_then(Value::as_str) != Some(agent_type.as_str()) {
                continue;
            }
            let Some(cid) = conn.get("connection_id").and_then(Value::as_str) else {
                continue;
            };
            if let Some(cat) = value
                .pointer(&format!("/routing_policy/model_catalog/{cid}"))
                .and_then(Value::as_array)
            {
                for entry in cat {
                    if let Some(m) = entry.get("model").and_then(Value::as_str) {
                        still_used.insert(m.to_string());
                    }
                }
            }
        }
        if !still_used.is_empty()
            && let Some(cap_models) = value
                .pointer_mut(&format!("/agents/{agent_type}/capabilities/models"))
                .and_then(Value::as_object_mut)
        {
            cap_models.retain(|m, _| still_used.contains(m));
        }
    }

    if any_change
        && let Some(rev) = value
            .pointer("/routing_policy/revision")
            .and_then(Value::as_u64)
        && let Some(next_rev) = rev.checked_add(1)
    {
        value["routing_policy"]["revision"] = json!(next_rev);
    }

    removed_by_conn
}

/// Extrait les modèles live (`connection_catalogues` en état `reported_models`)
/// et les options déjà promues par le maître (`options`) depuis la sortie JSON de
/// `delegate --catalogue --observed --json`.
fn parse_observed_catalogue_response(
    parsed: &Value,
) -> (
    BTreeMap<String, Vec<DiscoveredModel>>,
    BTreeMap<String, Vec<DiscoveredModel>>,
) {
    let mut reported: BTreeMap<String, Vec<DiscoveredModel>> = BTreeMap::new();
    let cats = parsed
        .get("connection_catalogues")
        .or_else(|| parsed.pointer("/fleet/connection_catalogues"))
        .and_then(Value::as_array);
    if let Some(cats) = cats {
        for entry in cats {
            if entry.get("status").and_then(Value::as_str) != Some("reported_models") {
                continue;
            }
            let Some(cid) = entry.get("connection_id").and_then(Value::as_str) else {
                continue;
            };
            let Some(models) = entry.get("models").and_then(Value::as_array) else {
                continue;
            };
            let mut list = Vec::new();
            for m in models {
                let Some(name) = m.get("model").and_then(Value::as_str) else {
                    continue;
                };
                let efforts: Vec<String> = m
                    .get("supported_efforts")
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .filter_map(Value::as_str)
                            .map(str::to_string)
                            .collect()
                    })
                    .unwrap_or_default();
                let default_effort = m
                    .get("default_effort")
                    .and_then(Value::as_str)
                    .map(str::to_string);
                list.push(DiscoveredModel {
                    model: name.to_string(),
                    supported_efforts: efforts,
                    default_effort,
                });
            }
            if !list.is_empty() {
                reported.insert(cid.to_string(), list);
            }
        }
    }

    let mut master_options: BTreeMap<String, Vec<DiscoveredModel>> = BTreeMap::new();
    let opts = parsed
        .get("options")
        .or_else(|| parsed.pointer("/fleet/options"))
        .and_then(Value::as_array);
    if let Some(opts) = opts {
        for o in opts {
            let Some(cid) = o.get("connection_id").and_then(Value::as_str) else {
                continue;
            };
            let Some(name) = o.get("model").and_then(Value::as_str) else {
                continue;
            };
            let efforts: Vec<String> = o
                .get("supported_efforts")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .map(str::to_string)
                        .collect()
                })
                .unwrap_or_default();
            let default_effort = o
                .get("default_effort")
                .and_then(Value::as_str)
                .map(str::to_string);
            let entry = master_options.entry(cid.to_string()).or_default();
            if !entry.iter().any(|existing| existing.model == name) {
                entry.push(DiscoveredModel {
                    model: name.to_string(),
                    supported_efforts: efforts,
                    default_effort,
                });
            }
        }
    }

    (reported, master_options)
}

/// Construit la carte de synchronisation finale sans jamais réinjecter de modèles
/// périmés issus de `master_options` dans une connexion déjà fraîchement sondée
/// (`live_discovered`). Pour les connexions absentes de `live_discovered` (ex. worker
/// en `definition_changed` non sondable localement), `master_options` est conservé
/// afin de permettre la convergence maître -> worker aussi bien en ajout qu'en retrait.
fn build_effective_discovered_models(
    live_discovered: &BTreeMap<String, Vec<DiscoveredModel>>,
    master_options: BTreeMap<String, Vec<DiscoveredModel>>,
) -> BTreeMap<String, Vec<DiscoveredModel>> {
    let mut effective = live_discovered.clone();
    for (cid, models) in master_options {
        if !live_discovered.contains_key(&cid) {
            effective.insert(cid, models);
        }
    }
    effective
}

/// Collecte les modèles actuellement annoncés par le daemon (`delegate --catalogue --observed --json`)
/// et par les CLI locaux en repli si le daemon n'a pas encore publié la connexion, puis complète
/// avec `master_options` uniquement les connexions absentes des sondes live.
fn collect_discovered_models(
    local_registries: &[PathBuf],
) -> BTreeMap<String, Vec<DiscoveredModel>> {
    let mut by_conn: BTreeMap<String, Vec<DiscoveredModel>> = BTreeMap::new();
    let mut master_options: BTreeMap<String, Vec<DiscoveredModel>> = BTreeMap::new();

    // 1. Source principale : catalogues live déjà observés par les workers (Codex + Antigravity).
    if let Ok(exe) = std::env::current_exe()
        && let Ok(child) = Command::new(exe)
            .args(["delegate", "--catalogue", "--observed", "--json"])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
        && let Ok(out) = wait_bounded(child, MODEL_PROBE_TIMEOUT_SECS)
        && out.status.success()
        && let Ok(parsed) = serde_json::from_slice::<Value>(&out.stdout)
    {
        let (reported, opts) = parse_observed_catalogue_response(&parsed);
        by_conn = reported;
        master_options = opts;
    }

    // 2. Complément direct local pour Antigravity (`agy models`), Cursor (`cursor-agent --list-models`)
    // et Claude (`stream-json` `initialize`, métadonnées seules, 0 jeton) si non encore présents.
    let mut probed_agy_cmds: BTreeMap<(String, Option<String>), Vec<DiscoveredModel>> =
        BTreeMap::new();
    let mut probed_cursor_cmds: BTreeMap<String, Vec<DiscoveredModel>> = BTreeMap::new();
    let mut probed_claude_cmds: BTreeMap<(String, Option<String>), Vec<DiscoveredModel>> =
        BTreeMap::new();
    for reg_path in local_registries {
        let Ok(raw) = crate::registry::read_private_registry(reg_path) else {
            continue;
        };
        let Ok(registry) = AgentRegistry::from_json(&raw, reg_path) else {
            continue;
        };
        let Some(policy) = registry.routing_policy() else {
            continue;
        };
        #[cfg(not(target_os = "macos"))]
        let local_agy_homes = {
            let mut homes: BTreeMap<String, String> = BTreeMap::new();
            for conn in &policy.connections {
                if !conn.enabled || conn.engine != "antigravity" {
                    continue;
                }
                if let Ok(def) = registry.get(&conn.agent_type)
                    && let Some(home) = def.antigravity_home.as_deref()
                    && Path::new(home).exists()
                    && let Some(group) = antigravity_account_group(&conn.connection_id)
                {
                    homes.entry(group).or_insert_with(|| home.to_string());
                }
            }
            homes
        };
        for conn in &policy.connections {
            if !conn.enabled || by_conn.contains_key(&conn.connection_id) {
                continue;
            }
            if is_legacy_alias_connection(&conn.connection_id) {
                continue;
            }
            let Ok(def) = registry.get(&conn.agent_type) else {
                continue;
            };
            if conn.engine == "antigravity" {
                let agy_home = if let Some(declared) = def.antigravity_home.as_deref() {
                    #[cfg(target_os = "macos")]
                    {
                        let _ = declared;
                        continue;
                    }
                    #[cfg(not(target_os = "macos"))]
                    {
                        let Some(resolved) = resolve_local_antigravity_home(
                            &conn.connection_id,
                            declared,
                            &local_agy_homes,
                        ) else {
                            continue;
                        };
                        Some(resolved)
                    }
                } else {
                    None
                };
                let cmd = resolve_local_probe_command(&def.command);
                let key = (cmd.clone(), agy_home.clone());
                let models = probed_agy_cmds
                    .entry(key)
                    .or_insert_with(|| probe_local_agy_models(&cmd, agy_home.as_deref()));
                if !models.is_empty() {
                    by_conn.insert(conn.connection_id.clone(), models.clone());
                }
            } else if conn.engine == "cursor" {
                let cmd = resolve_local_probe_command(&def.command);
                let models = probed_cursor_cmds
                    .entry(cmd.clone())
                    .or_insert_with(|| probe_local_cursor_models(&cmd));
                if !models.is_empty() {
                    by_conn.insert(conn.connection_id.clone(), models.clone());
                }
            } else if conn.engine == "claude" {
                let base = Path::new(&def.command)
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("");
                if base == "gclaude"
                    || conn.connection_id.starts_with("glm")
                    || conn.agent_type == "glm"
                {
                    continue;
                }
                let cmd = resolve_local_probe_command(&def.command);
                let cfg_dir = def
                    .claude_config_dir
                    .as_deref()
                    .filter(|p| Path::new(p).exists())
                    .map(str::to_string);
                let key = (cmd.clone(), cfg_dir.clone());
                let models = probed_claude_cmds
                    .entry(key)
                    .or_insert_with(|| probe_local_claude_models(&cmd, cfg_dir.as_deref()));
                if !models.is_empty() {
                    by_conn.insert(conn.connection_id.clone(), models.clone());
                }
            }
        }
    }

    // 3. Convergence maître -> worker uniquement pour les connexions sans sonde live
    // locale : ne jamais écraser ni polluer une connexion fraîchement sondée.
    build_effective_discovered_models(&by_conn, master_options)
}

/// Résout un binaire local équivalent si la définition d'une connexion distante
/// porte un chemin d'un autre OS (ex. `/Users/moi/.local/bin/claude` vu depuis Linux `cartae`).
fn resolve_local_probe_command(declared: &str) -> String {
    let p = Path::new(declared);
    if p.exists() {
        return declared.to_string();
    }
    let Some(base) = p.file_name().and_then(|n| n.to_str()) else {
        return declared.to_string();
    };
    if let Ok(home) = std::env::var("HOME") {
        let local_bin = PathBuf::from(home).join(".local").join("bin").join(base);
        if local_bin.exists() {
            return local_bin.to_string_lossy().into_owned();
        }
    }
    base.to_string()
}

/// Analyse la sortie NDJSON de `claude --input-format stream-json --output-format stream-json --verbose --print`
/// après envoi d'une requête `control_request` `initialize` (métadonnées seules, 0 jeton).
pub(crate) fn parse_claude_initialize_models(raw: &str) -> Vec<DiscoveredModel> {
    let mut seen = BTreeSet::new();
    let mut models = Vec::new();
    for line in raw.lines() {
        let trimmed = line.trim();
        if !trimmed.starts_with('{') {
            continue;
        }
        let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        if val.get("type").and_then(Value::as_str) != Some("control_response") {
            continue;
        }
        if val.pointer("/response/subtype").and_then(Value::as_str) != Some("success") {
            continue;
        }
        let Some(entries) = val
            .pointer("/response/response/models")
            .and_then(Value::as_array)
        else {
            continue;
        };
        for item in entries {
            let candidate = item
                .get("resolvedModel")
                .and_then(Value::as_str)
                .or_else(|| {
                    item.get("value")
                        .and_then(Value::as_str)
                        .filter(|v| v.contains('-'))
                });
            let Some(model) = candidate else {
                continue;
            };
            if !catalogue_token(model) || !seen.insert(model.to_string()) {
                continue;
            }
            let supported_efforts: Vec<String> = item
                .get("supportedEffortLevels")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .filter(|e| catalogue_token(e))
                        .map(str::to_string)
                        .collect()
                })
                .unwrap_or_default();
            let default_effort = if supported_efforts.iter().any(|e| e == "medium") {
                Some("medium".to_string())
            } else {
                supported_efforts.first().cloned()
            };
            models.push(DiscoveredModel {
                model: model.to_string(),
                supported_efforts,
                default_effort,
            });
        }
    }
    models.sort_by(|a, b| a.model.cmp(&b.model));
    models
}

fn probe_local_claude_models(
    command: &str,
    claude_config_dir: Option<&str>,
) -> Vec<DiscoveredModel> {
    let mut cmd = Command::new(command);
    cmd.args([
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--verbose",
        "--print",
    ])
    .env_remove("ANTHROPIC_API_KEY")
    .env_remove("ANTHROPIC_AUTH_TOKEN")
    .env_remove("CLAUDE_CODE_OAUTH_TOKEN")
    .stdin(Stdio::piped())
    .stdout(Stdio::piped())
    .stderr(Stdio::null());
    if let Some(dir) = claude_config_dir {
        cmd.env("CLAUDE_CONFIG_DIR", dir);
    }
    let Ok(mut child) = cmd.spawn() else {
        return Vec::new();
    };
    if let Some(mut stdin) = child.stdin.take() {
        let req = r#"{"type":"control_request","request_id":"bridget-init","request":{"subtype":"initialize"}}"#;
        let _ = writeln!(stdin, "{req}");
        let _ = stdin.flush();
    }
    let Ok(out) = wait_bounded(child, MODEL_PROBE_TIMEOUT_SECS) else {
        return Vec::new();
    };
    if !out.status.success() {
        return Vec::new();
    }
    let text = String::from_utf8_lossy(&out.stdout);
    parse_claude_initialize_models(&text)
}

fn probe_local_cursor_models(command: &str) -> Vec<DiscoveredModel> {
    #[cfg(target_os = "macos")]
    {
        let has_keychain = std::env::var_os("HOME").is_some_and(|h| {
            Path::new(&h)
                .join("Library/Keychains/login.keychain-db")
                .is_file()
        });
        if !has_keychain {
            return Vec::new();
        }
    }
    let mut cmd = Command::new(command);
    cmd.arg("--list-models")
        .env_remove("CURSOR_API_KEY")
        .env_remove("OPENAI_API_KEY")
        .env_remove("ANTHROPIC_API_KEY")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let Ok(child) = cmd.spawn() else {
        return Vec::new();
    };
    let Ok(out) = wait_bounded(child, MODEL_PROBE_TIMEOUT_SECS) else {
        return Vec::new();
    };
    if !out.status.success() {
        return Vec::new();
    }
    let text = String::from_utf8_lossy(&out.stdout);
    crate::provider_catalogue::parse_cursor_models(&text)
        .into_iter()
        .map(|m| DiscoveredModel {
            model: m.model,
            supported_efforts: m.supported_efforts,
            default_effort: m.default_effort,
        })
        .collect()
}

#[cfg_attr(target_os = "macos", allow(dead_code))]
fn antigravity_account_group(connection_id: &str) -> Option<String> {
    let parts: Vec<&str> = connection_id.split('-').collect();
    if parts.len() >= 4
        && parts[0] == "account"
        && parts[1] == "antigravity"
        && !parts[2].is_empty()
    {
        return Some(format!("account-antigravity-{}", parts[2]));
    }
    None
}

#[cfg_attr(target_os = "macos", allow(dead_code))]
fn resolve_local_antigravity_home(
    connection_id: &str,
    declared_home: &str,
    local_homes_by_group: &BTreeMap<String, String>,
) -> Option<String> {
    if Path::new(declared_home).exists() {
        return Some(declared_home.to_string());
    }
    let group = antigravity_account_group(connection_id)?;
    local_homes_by_group.get(&group).cloned()
}

fn probe_local_agy_models(command: &str, antigravity_home: Option<&str>) -> Vec<DiscoveredModel> {
    if let Some(dir) = antigravity_home {
        let mut env: BTreeMap<String, String> = std::env::vars()
            .filter(|(k, _)| {
                !matches!(
                    k.as_str(),
                    "GEMINI_API_KEY" | "GOOGLE_API_KEY" | "AGY_ADC_AUTH"
                ) && !crate::accounts_connect::ANTIGRAVITY_HEADLESS_UNSET_ENV.contains(&k.as_str())
            })
            .collect();
        env.insert("NO_BROWSER".into(), "true".into());
        env.insert("BROWSER".into(), "/bin/false".into());
        let stopping = std::sync::atomic::AtomicBool::new(false);
        return match crate::provider_catalogue::probe_antigravity_acp_models(
            command,
            dir,
            &env,
            std::time::Duration::from_secs(MODEL_PROBE_TIMEOUT_SECS),
            &stopping,
        ) {
            crate::provider_catalogue::AntigravityAcpProbe::Models(models) => models
                .into_iter()
                .map(|m| DiscoveredModel {
                    model: m.model,
                    supported_efforts: m.supported_efforts,
                    default_effort: m.default_effort,
                })
                .collect(),
            crate::provider_catalogue::AntigravityAcpProbe::SignInRequired
            | crate::provider_catalogue::AntigravityAcpProbe::Unavailable(_) => Vec::new(),
        };
    }
    let mut cmd = Command::new(command);
    cmd.arg("models")
        .env_remove("GEMINI_API_KEY")
        .env_remove("GOOGLE_API_KEY")
        .env_remove("AGY_ADC_AUTH")
        .env("NO_BROWSER", "true")
        .env("BROWSER", "/bin/false")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    for key in crate::accounts_connect::ANTIGRAVITY_HEADLESS_UNSET_ENV {
        cmd.env_remove(key);
    }
    #[cfg(target_os = "linux")]
    if std::env::var_os("SSH_CLIENT").is_none_or(|v| v.is_empty())
        && std::env::var_os("SSH_CONNECTION").is_none_or(|v| v.is_empty())
        && crate::accounts_connect::has_antigravity_file_token(
            std::env::var_os("HOME").as_deref().map(Path::new),
            None,
        )
    {
        cmd.env("SSH_CLIENT", "1");
    }
    let Ok(child) = cmd.spawn() else {
        return Vec::new();
    };
    let Ok(out) = wait_bounded(child, MODEL_PROBE_TIMEOUT_SECS) else {
        return Vec::new();
    };
    if !out.status.success() {
        return Vec::new();
    }
    let text = String::from_utf8_lossy(&out.stdout);
    crate::provider_catalogue::parse_antigravity_models(&text)
        .into_iter()
        .map(|m| DiscoveredModel {
            model: m.model,
            supported_efforts: m.supported_efforts,
            default_effort: m.default_effort,
        })
        .collect()
}

fn discover_registries_under_home(home: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let mut seen = BTreeSet::new();
    let mut add = |p: PathBuf| {
        if p.is_file() && seen.insert(p.clone()) {
            out.push(p);
        }
    };
    let dirs = [
        home.join(".cache").join("bridget-core"),
        home.join(".config").join("bridget"),
    ];
    for dir in dirs {
        add(dir.join("agents.json"));
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        let mut workers = Vec::new();
        for entry in entries.flatten() {
            let path = entry.path();
            let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            if name.starts_with("worker-") && name.ends_with("-agents.json") && path.is_file() {
                workers.push(path);
            }
        }
        workers.sort();
        for path in workers {
            add(path);
        }
    }
    out
}

fn discover_local_registries(explicit: Option<&Path>) -> Vec<PathBuf> {
    if let Some(p) = explicit {
        return vec![p.to_path_buf()];
    }
    let mut out = Vec::new();
    let mut seen = BTreeSet::new();
    let mut add = |p: PathBuf| {
        if p.exists() && seen.insert(p.clone()) {
            out.push(p);
        }
    };
    if let Ok(primary) = crate::registry::config_path() {
        add(primary);
    }
    if let Ok(home) = std::env::var("HOME") {
        for path in discover_registries_under_home(&PathBuf::from(home)) {
            add(path);
        }
    }
    out
}

fn sync_one_registry(
    reg_path: &Path,
    discovered: &BTreeMap<String, Vec<DiscoveredModel>>,
    dry_run: bool,
    missing_strikes: &mut BTreeMap<String, u32>,
) -> RegistryModelSyncOutcome {
    let path_str = reg_path.to_string_lossy().into_owned();
    let Some(parent) = reg_path.parent() else {
        return RegistryModelSyncOutcome {
            registry_path: path_str,
            added: BTreeMap::new(),
            total_added: 0,
            removed: BTreeMap::new(),
            total_removed: 0,
            status: "parent_missing".into(),
        };
    };
    let lock_path = parent.join("project-preparation.lock");
    let lock_file = match OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .open(&lock_path)
    {
        Ok(f) => f,
        Err(e) => {
            return RegistryModelSyncOutcome {
                registry_path: path_str,
                added: BTreeMap::new(),
                total_added: 0,
                removed: BTreeMap::new(),
                total_removed: 0,
                status: format!("lock_error: {e}"),
            };
        }
    };
    // SAFETY: descripteur ouvert détenu pendant toute la mise à jour atomique.
    if unsafe { libc::flock(lock_file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
        return RegistryModelSyncOutcome {
            registry_path: path_str,
            added: BTreeMap::new(),
            total_added: 0,
            removed: BTreeMap::new(),
            total_removed: 0,
            status: "registry_busy".into(),
        };
    }

    let raw = match crate::registry::read_private_registry(reg_path) {
        Ok(r) => r,
        Err(e) => {
            return RegistryModelSyncOutcome {
                registry_path: path_str,
                added: BTreeMap::new(),
                total_added: 0,
                removed: BTreeMap::new(),
                total_removed: 0,
                status: format!("read_error: {e}"),
            };
        }
    };
    let mut value: Value = match serde_json::from_str(&raw) {
        Ok(v) => v,
        Err(e) => {
            return RegistryModelSyncOutcome {
                registry_path: path_str,
                added: BTreeMap::new(),
                total_added: 0,
                removed: BTreeMap::new(),
                total_removed: 0,
                status: format!("json_error: {e}"),
            };
        }
    };
    let added = merge_discovered_models_into_registry_value(&mut value, discovered);
    let removed = prune_retired_models_with_strikes(
        &mut value,
        discovered,
        &path_str,
        missing_strikes,
        RETIRED_MODEL_MIN_CONSECUTIVE_MISSES,
    );
    let total_added: usize = added.values().map(Vec::len).sum();
    let total_removed: usize = removed.values().map(Vec::len).sum();
    if total_added == 0 && total_removed == 0 {
        return RegistryModelSyncOutcome {
            registry_path: path_str,
            added,
            total_added: 0,
            removed,
            total_removed: 0,
            status: "up_to_date".into(),
        };
    }

    let serialized = match serde_json::to_string_pretty(&value) {
        Ok(s) => format!("{s}\n"),
        Err(e) => {
            return RegistryModelSyncOutcome {
                registry_path: path_str,
                added: BTreeMap::new(),
                total_added: 0,
                removed: BTreeMap::new(),
                total_removed: 0,
                status: format!("serialize_error: {e}"),
            };
        }
    };

    // Valider strictement avant toute écriture disque.
    if let Err(e) = AgentRegistry::from_json(&serialized, reg_path) {
        return RegistryModelSyncOutcome {
            registry_path: path_str,
            added: BTreeMap::new(),
            total_added: 0,
            removed: BTreeMap::new(),
            total_removed: 0,
            status: format!("validation_refused: {e}"),
        };
    }

    if dry_run {
        return RegistryModelSyncOutcome {
            registry_path: path_str,
            added,
            total_added,
            removed,
            total_removed,
            status: "dry_run".into(),
        };
    }

    let backup = parent.join(format!(
        "{}.bak-automanaged",
        reg_path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("agents.json")
    ));
    let _ = write_atomic_private(&backup, raw.as_bytes());
    match write_atomic_private(reg_path, serialized.as_bytes()) {
        Ok(()) => RegistryModelSyncOutcome {
            registry_path: path_str,
            added,
            total_added,
            removed,
            total_removed,
            status: "updated".into(),
        },
        Err(e) => RegistryModelSyncOutcome {
            registry_path: path_str,
            added: BTreeMap::new(),
            total_added: 0,
            removed: BTreeMap::new(),
            total_removed: 0,
            status: format!("write_error: {e}"),
        },
    }
}

fn read_cli_version(cmd: &str) -> Option<String> {
    let child = Command::new(cmd)
        .arg("--version")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .ok()?;
    let out = wait_bounded(child, 8).ok()?;
    let text = format!(
        "{} {}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    text.split_whitespace()
        .find(|tok| {
            let clean = tok.trim_start_matches('v');
            clean.split('.').count() >= 3
                && clean
                    .split('.')
                    .take(3)
                    .all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()))
        })
        .map(|t| t.trim_start_matches('v').to_string())
}

fn is_homebrew_path(cmd: &str) -> bool {
    let p = Path::new(cmd);
    let resolved = fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
    let s = resolved.to_string_lossy();
    s.contains("/opt/homebrew/") || s.contains("/usr/local/Caskroom/")
}

/// Met à jour les CLI fournisseurs locaux (`claude`, `codex`, `agy`) via leurs
/// commandes officielles sans interrompre les missions en cours.
fn run_local_cli_updates(registries: &[PathBuf], dry_run: bool) -> Vec<CliUpdateOutcome> {
    // Repérer un binaire officiel par moteur parmi les registres locaux.
    let mut targets: BTreeMap<String, String> = BTreeMap::new();
    for reg_path in registries {
        let Ok(raw) = crate::registry::read_private_registry(reg_path) else {
            continue;
        };
        let Ok(reg) = AgentRegistry::from_json(&raw, reg_path) else {
            continue;
        };
        let Some(policy) = reg.routing_policy() else {
            continue;
        };
        for conn in &policy.connections {
            if !conn.enabled
                || !matches!(
                    conn.engine.as_str(),
                    "claude" | "codex" | "antigravity" | "cursor"
                )
            {
                continue;
            }
            let Ok(def) = reg.get(&conn.agent_type) else {
                continue;
            };
            // Ignorer les wrappers (gclaude, codex-pro) : la mise à jour du binaire principal suffit.
            let base = Path::new(&def.command)
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("");
            if matches!(base, "gclaude" | "codex-pro") {
                continue;
            }
            if Path::new(&def.command).exists() {
                targets
                    .entry(conn.engine.clone())
                    .or_insert_with(|| def.command.clone());
            }
        }
    }

    let mut outcomes = Vec::new();
    for (engine, command) in targets {
        let before = read_cli_version(&command);
        let (method, prog, args): (&str, String, Vec<String>) = match engine.as_str() {
            "claude" => ("claude update", command.clone(), vec!["update".into()]),
            "codex" => {
                if cfg!(target_os = "macos") && is_homebrew_path(&command) {
                    (
                        "brew upgrade --cask codex",
                        "/opt/homebrew/bin/brew".into(),
                        vec!["upgrade".into(), "--cask".into(), "codex".into()],
                    )
                } else {
                    ("codex update", command.clone(), vec!["update".into()])
                }
            }
            "antigravity" => ("agy update", command.clone(), vec!["update".into()]),
            "cursor" => (
                "cursor-agent update",
                command.clone(),
                vec!["update".into()],
            ),
            _ => continue,
        };
        if dry_run {
            outcomes.push(CliUpdateOutcome {
                engine,
                command,
                method: method.into(),
                version_before: before.clone(),
                version_after: before,
                status: "dry_run".into(),
                detail: "simulation uniquement".into(),
            });
            continue;
        }
        let result = Command::new(&prog)
            .args(&args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| e.to_string())
            .and_then(|c| wait_bounded(c, CLI_UPDATE_TIMEOUT_SECS));
        let after = read_cli_version(&command);
        match result {
            Ok(out) if out.status.success() => {
                let status = if before != after && after.is_some() {
                    "updated"
                } else {
                    "up_to_date"
                };
                outcomes.push(CliUpdateOutcome {
                    engine,
                    command,
                    method: method.into(),
                    version_before: before,
                    version_after: after,
                    status: status.into(),
                    detail: "commande officielle terminee".into(),
                });
            }
            Ok(out) => {
                let msg = String::from_utf8_lossy(&out.stderr)
                    .lines()
                    .next()
                    .unwrap_or("echec")
                    .trim()
                    .chars()
                    .take(160)
                    .collect();
                outcomes.push(CliUpdateOutcome {
                    engine,
                    command,
                    method: method.into(),
                    version_before: before,
                    version_after: after,
                    status: "error".into(),
                    detail: msg,
                });
            }
            Err(e) => {
                outcomes.push(CliUpdateOutcome {
                    engine,
                    command,
                    method: method.into(),
                    version_before: before,
                    version_after: after,
                    status: "error".into(),
                    detail: e,
                });
            }
        }
    }
    outcomes
}

/// Exécute la synchronisation `automanaged` locale (appelable depuis CLI, UI ou `update.py`).
pub(crate) fn execute_sync(
    run_cli: bool,
    run_models: bool,
    explicit_registry: Option<&Path>,
    dry_run: bool,
) -> Result<AutomanagedState, String> {
    let registries = discover_local_registries(explicit_registry);
    let mut state = load_state();
    let now = now_secs();
    state.last_run_at = Some(now);
    state.last_error = None;

    if run_cli {
        state.cli_results = run_local_cli_updates(&registries, dry_run);
        state.last_cli_check_at = Some(now);
    }
    if run_models {
        let discovered = collect_discovered_models(&registries);
        let mut strikes = state.missing_model_strikes.clone();
        state.model_results = registries
            .iter()
            .map(|p| sync_one_registry(p, &discovered, dry_run, &mut strikes))
            .collect();
        if !dry_run {
            state.missing_model_strikes = strikes;
        }
        state.last_model_sync_at = Some(now);
        if !dry_run
            && !state.model_results.is_empty()
            && state
                .model_results
                .iter()
                .all(|r| matches!(r.status.as_str(), "updated" | "up_to_date"))
        {
            state.last_model_success_at = Some(now_secs());
        }
        if let Some(failed) = state
            .model_results
            .iter()
            .find(|r| !matches!(r.status.as_str(), "updated" | "up_to_date" | "dry_run"))
        {
            state.last_error = Some(format!("{}: {}", failed.registry_path, failed.status));
        } else if !dry_run
            && state
                .model_results
                .iter()
                .any(|r| r.status == "updated" && (r.total_added > 0 || r.total_removed > 0))
            && let Ok(exe) = std::env::current_exe()
            && let Ok(child) = Command::new(exe)
                .args(["delegate", "--catalogue", "--refresh-models", "--json"])
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .spawn()
        {
            let _ = wait_bounded(child, MODEL_PROBE_TIMEOUT_SECS);
        }
    }
    if !dry_run {
        save_state(&state)?;
    }
    Ok(state)
}

pub(crate) fn status_payload() -> Value {
    let cfg = load_config();
    let st = load_state();
    json!({
        "config": cfg,
        "state": st,
        "config_path": config_path().ok().map(|p| p.to_string_lossy().into_owned()),
        "state_path": state_path().ok().map(|p| p.to_string_lossy().into_owned()),
    })
}

pub(crate) fn run(args: &[String]) {
    let sub = args.first().map(String::as_str).unwrap_or("status");
    let rest = if args.is_empty() { &[][..] } else { &args[1..] };
    let res = match sub {
        "status" => cmd_status(rest),
        "on" => cmd_toggle(rest, true),
        "off" => cmd_toggle(rest, false),
        "sync" => cmd_sync(rest),
        _ => Err(
            "Usage : bridget automanaged <status|on|off|sync> [--cli] [--models] [--dry-run] [--registry PATH] [--quiet] [--json]"
                .into(),
        ),
    };
    if let Err(e) = res {
        eprintln!("bridget automanaged : {e}");
        crate::cli_table::exit(1);
    }
}

fn cmd_status(args: &[String]) -> Result<(), String> {
    let json_mode = args.iter().any(|a| a == "--json");
    let payload = status_payload();
    if json_mode {
        println!(
            "{}",
            serde_json::to_string_pretty(&payload).unwrap_or_default()
        );
        return Ok(());
    }
    let cfg = load_config();
    let st = load_state();
    println!(
        "Mode automanaged : CLI={} | Modeles={} | Intervalle={}h",
        if cfg.cli_updates {
            "ACTIF"
        } else {
            "DESACTIVE"
        },
        if cfg.model_sync { "ACTIF" } else { "DESACTIVE" },
        cfg.interval_secs / 3600
    );
    if let Some(ts) = st.last_run_at {
        println!("Dernier passage : unix {ts}");
    } else {
        println!("Dernier passage : jamais execute");
    }
    if let Some(ts) = st.last_model_success_at {
        println!(
            "Dernière synchronisation réussie des modèles il y a {} min",
            now_secs().saturating_sub(ts) / 60
        );
    } else {
        println!("Aucune synchronisation réussie des modèles attestée");
    }
    for cli in &st.cli_results {
        println!(
            "  CLI {:12} {:10} {} -> {} ({})",
            cli.engine,
            cli.status,
            cli.version_before.as_deref().unwrap_or("?"),
            cli.version_after.as_deref().unwrap_or("?"),
            cli.method
        );
    }
    for reg in &st.model_results {
        println!(
            "  Modeles {:10} +{} ({})",
            reg.status, reg.total_added, reg.registry_path
        );
    }
    Ok(())
}

fn cmd_toggle(args: &[String], enable: bool) -> Result<(), String> {
    let mut cli_flag = false;
    let mut models_flag = false;
    let mut json_mode = false;
    for a in args {
        match a.as_str() {
            "--cli" => cli_flag = true,
            "--models" => models_flag = true,
            "--json" => json_mode = true,
            other => return Err(format!("option inconnue : {other}")),
        }
    }
    let mut cfg = load_config();
    if !cli_flag && !models_flag {
        cfg.cli_updates = enable;
        cfg.model_sync = enable;
    } else {
        if cli_flag {
            cfg.cli_updates = enable;
        }
        if models_flag {
            cfg.model_sync = enable;
        }
    }
    save_config(&cfg)?;
    if json_mode {
        println!(
            "{}",
            serde_json::to_string_pretty(&status_payload()).unwrap_or_default()
        );
    } else {
        println!(
            "Automanaged mis a jour : CLI={} | Modeles={}",
            if cfg.cli_updates {
                "ACTIF"
            } else {
                "DESACTIVE"
            },
            if cfg.model_sync { "ACTIF" } else { "DESACTIVE" }
        );
    }
    Ok(())
}

fn cmd_sync(args: &[String]) -> Result<(), String> {
    let mut cli_flag = false;
    let mut models_flag = false;
    let mut dry_run = false;
    let mut quiet = false;
    let mut json_mode = false;
    let mut respect_config = false;
    let mut registry: Option<PathBuf> = None;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--cli" => {
                cli_flag = true;
                i += 1;
            }
            "--models" => {
                models_flag = true;
                i += 1;
            }
            "--dry-run" => {
                dry_run = true;
                i += 1;
            }
            "--quiet" => {
                quiet = true;
                i += 1;
            }
            "--json" => {
                json_mode = true;
                i += 1;
            }
            "--if-due" => {
                respect_config = true;
                i += 1;
            }
            "--registry" => {
                registry = Some(PathBuf::from(
                    args.get(i + 1).ok_or("--registry exige un chemin")?,
                ));
                i += 2;
            }
            other => return Err(format!("option inconnue : {other}")),
        }
    }
    let cfg = load_config();
    let (run_cli, run_models) = if !cli_flag && !models_flag {
        if respect_config {
            let st = load_state();
            let now = now_secs();
            let due_cli = cfg.cli_updates
                && now.saturating_sub(st.last_cli_check_at.unwrap_or(0))
                    >= cfg.interval_secs as i64;
            let due_models = cfg.model_sync
                && now.saturating_sub(st.last_model_sync_at.unwrap_or(0))
                    >= cfg.interval_secs as i64;
            (due_cli, due_models)
        } else {
            (cfg.cli_updates, cfg.model_sync)
        }
    } else {
        (cli_flag, models_flag)
    };

    if !run_cli && !run_models {
        if json_mode {
            println!(
                "{}",
                json!({"status": "skipped", "reason": "not_due_or_disabled"})
            );
        } else if !quiet {
            println!("Automanaged : aucune synchronisation requise.");
        }
        return Ok(());
    }

    let state = execute_sync(run_cli, run_models, registry.as_deref(), dry_run)?;
    if json_mode {
        println!(
            "{}",
            serde_json::to_string_pretty(&state).unwrap_or_default()
        );
    } else if !quiet {
        for cli in &state.cli_results {
            println!(
                "  CLI {:12} {:10} {} -> {} ({})",
                cli.engine,
                cli.status,
                cli.version_before.as_deref().unwrap_or("?"),
                cli.version_after.as_deref().unwrap_or("?"),
                cli.detail
            );
        }
        for reg in &state.model_results {
            println!(
                "  Modeles {:10} +{} ({})",
                reg.status, reg.total_added, reg.registry_path
            );
            for (cid, mods) in &reg.added {
                println!("    {} : +{}", cid, mods.join(", "));
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn spec309_automanaged_defaults_enabled_and_additive_model_merge_preserves_existing() {
        let cfg = AutomanagedConfig::default();
        assert!(!cfg.cli_updates);
        assert!(cfg.model_sync);
        assert_eq!(cfg.interval_secs, DEFAULT_INTERVAL_SECS);

        let mut reg = json!({
            "agents": {
                "codex": {
                    "command": "/usr/local/bin/codex",
                    "args": ["app-server"],
                    "protocol": "codex_app_server",
                    "capabilities": {
                        "execution_paths": ["codex_app_server"],
                        "models": {
                            "gpt-6.1-sol": {"efforts": ["low", "high"]}
                        }
                    }
                },
                "codex-legacy": {
                    "command": "/usr/local/bin/codex",
                    "args": ["app-server"],
                    "protocol": "codex_app_server",
                    "capabilities": {
                        "execution_paths": ["codex_app_server"],
                        "models": {
                            "gpt-6.1-terra": {"efforts": ["high"]}
                        }
                    }
                }
            },
            "routing_policy": {
                "version": 2,
                "revision": 4,
                "enabled": true,
                "connections": [
                    {"connection_id": "codex-sysle2", "machine_id": "sysle2", "engine": "codex", "agent_type": "codex", "enabled": true},
                    {"connection_id": "codex-sysle2-terra213", "machine_id": "sysle2", "engine": "codex", "agent_type": "codex-legacy", "enabled": true}
                ],
                "model_catalog": {
                    "codex-sysle2": [
                        {"model": "gpt-6.1-sol", "supported_efforts": ["low", "high"], "default_effort": "low", "provenance": "codex_model_list", "observed_at": 100}
                    ],
                    "codex-sysle2-terra213": [
                        {"model": "gpt-6.1-terra", "supported_efforts": ["high"], "default_effort": "high", "provenance": "declared", "observed_at": null}
                    ]
                }
            }
        });

        let mut discovered = BTreeMap::new();
        discovered.insert(
            "codex-sysle2".to_string(),
            vec![
                DiscoveredModel {
                    model: "gpt-6.1-sol".into(),
                    supported_efforts: vec!["low".into(), "high".into()],
                    default_effort: Some("low".into()),
                },
                DiscoveredModel {
                    model: "gpt-6.3-sol".into(),
                    supported_efforts: vec!["medium".into(), "high".into(), "xhigh".into()],
                    default_effort: Some("high".into()),
                },
            ],
        );
        discovered.insert(
            "codex-sysle2-terra213".to_string(),
            vec![DiscoveredModel {
                model: "gpt-6.3-sol".into(),
                supported_efforts: vec!["high".into()],
                default_effort: Some("high".into()),
            }],
        );

        let added = merge_discovered_models_into_registry_value(&mut reg, &discovered);
        assert_eq!(
            added.get("codex-sysle2"),
            Some(&vec!["gpt-6.3-sol".to_string()])
        );
        // Les alias historiques (-terra213) ne sont pas pollués.
        assert!(!added.contains_key("codex-sysle2-terra213"));
        assert_eq!(reg["routing_policy"]["revision"], 5);
        assert!(reg["agents"]["codex"]["capabilities"]["models"]["gpt-6.1-sol"].is_object());
        assert!(reg["agents"]["codex"]["capabilities"]["models"]["gpt-6.3-sol"].is_object());
        let cat = reg["routing_policy"]["model_catalog"]["codex-sysle2"]
            .as_array()
            .unwrap();
        assert_eq!(cat.len(), 2);

        // Second passage idempotent : aucun doublon ni incrément de révision.
        let added_again = merge_discovered_models_into_registry_value(&mut reg, &discovered);
        assert!(added_again.is_empty());
        assert_eq!(reg["routing_policy"]["revision"], 5);
    }

    #[test]
    fn spec360_parse_claude_initialize_models_discovers_fable_and_deduplicates() {
        let raw = concat!(
            "{\"type\":\"system\",\"subtype\":\"hook_started\"}\n",
            "{\"type\":\"control_response\",\"response\":{\"subtype\":\"success\",\"request_id\":\"bridget-init\",\"response\":{\"models\":[",
            "{\"value\":\"default\",\"resolvedModel\":\"claude-opus-5-5\",\"supportedEffortLevels\":[\"low\",\"medium\",\"high\",\"xhigh\",\"max\"]},",
            "{\"value\":\"opus\",\"resolvedModel\":\"claude-opus-5-5\",\"supportedEffortLevels\":[\"low\",\"medium\",\"high\",\"xhigh\",\"max\"]},",
            "{\"value\":\"fable\",\"resolvedModel\":\"claude-fable-5-2\",\"supportedEffortLevels\":[\"low\",\"medium\",\"high\",\"xhigh\",\"max\"]},",
            "{\"value\":\"sonnet\",\"resolvedModel\":\"claude-sonnet-5-5\",\"supportedEffortLevels\":[\"low\",\"medium\",\"high\",\"xhigh\",\"max\"]},",
            "{\"value\":\"haiku\",\"resolvedModel\":\"claude-haiku-5-5\",\"supportedEffortLevels\":[\"low\",\"medium\",\"high\",\"xhigh\",\"max\"]}",
            "]}}}\n"
        );
        let parsed = parse_claude_initialize_models(raw);
        let names: Vec<&str> = parsed.iter().map(|m| m.model.as_str()).collect();
        assert_eq!(
            names,
            vec![
                "claude-fable-5-2",
                "claude-haiku-5-5",
                "claude-opus-5-5",
                "claude-sonnet-5-5"
            ]
        );
        let fable = parsed
            .iter()
            .find(|m| m.model == "claude-fable-5-2")
            .unwrap();
        assert_eq!(
            fable.supported_efforts,
            vec!["low", "medium", "high", "xhigh", "max"]
        );
        assert_eq!(fable.default_effort.as_deref(), Some("medium"));
    }

    #[test]
    fn cursor_third_party_flood_does_not_block_codex_autodiscovery_or_hit_candidate_limit() {
        let mut reg = json!({
            "agents": {
                "codex": {
                    "command": "/usr/local/bin/codex",
                    "args": ["app-server"],
                    "protocol": "codex_app_server",
                    "capabilities": {
                        "execution_paths": ["codex_app_server"],
                        "models": { "gpt-6.1-sol": {"efforts": ["high"]} }
                    }
                },
                "cursor": {
                    "command": "/usr/local/bin/cursor-agent",
                    "args": [],
                    "protocol": "acp",
                    "capabilities": {
                        "execution_paths": ["acp"],
                        "models": { "auto": {"efforts": []} }
                    }
                }
            },
            "routing_policy": {
                "version": 2,
                "revision": 1,
                "enabled": true,
                "connections": [
                    {"connection_id": "cursor-mac", "machine_id": "mac", "engine": "cursor", "agent_type": "cursor", "enabled": true},
                    {"connection_id": "codex-ksstore", "machine_id": "ksstore", "engine": "codex", "agent_type": "codex", "enabled": true}
                ],
                "model_catalog": {
                    "cursor-mac": [
                        {"model": "auto", "supported_efforts": [], "default_effort": null, "provenance": "declared", "observed_at": null}
                    ],
                    "codex-ksstore": [
                        {"model": "gpt-6.1-sol", "supported_efforts": ["high"], "default_effort": "high", "provenance": "codex_model_list", "observed_at": 100}
                    ]
                }
            }
        });

        let mut cursor_models = vec![
            DiscoveredModel {
                model: "auto".into(),
                supported_efforts: vec![],
                default_effort: None,
            },
            DiscoveredModel {
                model: "composer-2.5".into(),
                supported_efforts: vec![],
                default_effort: None,
            },
            DiscoveredModel {
                model: "composer-2.5-fast".into(),
                supported_efforts: vec![],
                default_effort: None,
            },
        ];
        for i in 0..300 {
            cursor_models.push(DiscoveredModel {
                model: format!("gpt-5.6-variant-{i}-fast"),
                supported_efforts: vec![],
                default_effort: None,
            });
        }
        let mut discovered = BTreeMap::new();
        discovered.insert("cursor-mac".to_string(), cursor_models);
        discovered.insert(
            "codex-ksstore".to_string(),
            vec![
                DiscoveredModel {
                    model: "gpt-6.2-astra".into(),
                    supported_efforts: vec!["high".into()],
                    default_effort: Some("high".into()),
                },
                DiscoveredModel {
                    model: "gpt-6.2-sol".into(),
                    supported_efforts: vec!["high".into()],
                    default_effort: Some("high".into()),
                },
            ],
        );

        let added = merge_discovered_models_into_registry_value(&mut reg, &discovered);
        assert_eq!(
            added.get("codex-ksstore"),
            Some(&vec![
                "gpt-6.2-astra".to_string(),
                "gpt-6.2-sol".to_string()
            ])
        );
        // Cursor n'ajoute que `composer-2.5` (jamais `-fast` ni les 300 variantes tierces).
        assert_eq!(
            added.get("cursor-mac"),
            Some(&vec!["composer-2.5".to_string()])
        );
        let total: usize = reg["routing_policy"]["model_catalog"]
            .as_object()
            .unwrap()
            .values()
            .map(|v| v.as_array().unwrap().len())
            .sum();
        assert!(total <= crate::registry::MAX_CATALOGUE_ROWS_WRITTEN);
    }

    #[test]
    fn wait_bounded_drains_large_stdout_without_pipe_deadlock() {
        // Génère 256 Kio sur stdout (> 4x le tampon de tube OS de 64 Kio) : sans drainage
        // concurrent, le sous-processus se bloquerait sur write() jusqu'au timeout.
        let child = Command::new("/bin/sh")
            .args([
                "-c",
                "dd if=/dev/zero bs=4096 count=64 2>/dev/null | tr '\\0' 'x'",
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn sh");
        let started = Instant::now();
        let out = wait_bounded(child, 5).expect("wait_bounded doit réussir sans interblocage");
        assert!(out.status.success());
        assert_eq!(out.stdout.len(), 256 * 1024);
        assert!(
            started.elapsed() < Duration::from_secs(4),
            "drainage trop lent : {:?}",
            started.elapsed()
        );
    }

    #[test]
    fn observed_catalogue_options_heal_worker_definition_changed_without_blocking_local_probes() {
        let payload = json!({
            "connection_catalogues": [
                {
                    "connection_id": "codex-cartae-normal",
                    "status": "reported_models",
                    "models": [
                        {"model": "gpt-6.2-astra", "supported_efforts": ["high", "ultra"], "default_effort": "low"}
                    ]
                },
                {
                    "connection_id": "codex-ksstore",
                    "status": "definition_changed",
                    "models": []
                }
            ],
            "options": [
                {
                    "connection_id": "codex-ksstore",
                    "model": "gpt-6.2-astra",
                    "supported_efforts": ["low", "medium", "high", "xhigh", "max", "ultra"],
                    "default_effort": "low"
                },
                {
                    "connection_id": "codex-ksstore",
                    "model": "gpt-6.2-sol",
                    "supported_efforts": ["low", "medium", "high", "xhigh", "max", "ultra"],
                    "default_effort": "low"
                }
            ]
        });
        let (reported, master_options) = parse_observed_catalogue_response(&payload);
        // Avant l'étape 3, `codex-ksstore` (definition_changed) est absent de `reported`
        // pour ne pas bloquer d'éventuelles sondes locales.
        assert!(reported.contains_key("codex-cartae-normal"));
        assert!(!reported.contains_key("codex-ksstore"));

        // Après convergence avec les options promues par le maître, `codex-ksstore`
        // (absent des sondes live) récupère les modèles exacts pour reconverger son `definition_digest`.
        let effective = build_effective_discovered_models(&reported, master_options);
        let ks: Vec<&str> = effective["codex-ksstore"]
            .iter()
            .map(|m| m.model.as_str())
            .collect();
        assert_eq!(ks, vec!["gpt-6.2-astra", "gpt-6.2-sol"]);
    }

    #[test]
    fn spec405_backfills_empty_supported_efforts_on_existing_claude_models() {
        let mut reg = json!({
            "agents": {
                "claude-mac": {
                    "capabilities": {
                        "models": {
                            "claude-sonnet-5-5": {"efforts": []},
                            "claude-fable-5-2": {"efforts": ["low", "medium", "high"]}
                        }
                    }
                }
            },
            "routing_policy": {
                "revision": 10,
                "connections": [
                    {"connection_id": "claude-mac", "engine": "claude", "agent_type": "claude-mac", "enabled": true}
                ],
                "model_catalog": {
                    "claude-mac": [
                        {"model": "claude-sonnet-5-5", "supported_efforts": [], "default_effort": null, "provenance": "declared", "observed_at": null},
                        {"model": "claude-fable-5-2", "supported_efforts": ["low", "medium", "high"], "default_effort": "medium", "provenance": "declared", "observed_at": 100}
                    ]
                }
            }
        });
        let mut by_conn = BTreeMap::new();
        by_conn.insert(
            "claude-mac".to_string(),
            vec![
                DiscoveredModel {
                    model: "claude-sonnet-5-5".into(),
                    supported_efforts: vec!["low".into(), "medium".into(), "high".into()],
                    default_effort: Some("medium".into()),
                },
                DiscoveredModel {
                    model: "claude-fable-5-2".into(),
                    supported_efforts: vec![
                        "low".into(),
                        "medium".into(),
                        "high".into(),
                        "max".into(),
                    ],
                    default_effort: Some("medium".into()),
                },
            ],
        );
        let added = merge_discovered_models_into_registry_value(&mut reg, &by_conn);
        assert_eq!(added["claude-mac"], vec!["claude-sonnet-5-5"]);
        assert_eq!(
            reg.pointer("/agents/claude-mac/capabilities/models/claude-sonnet-5-5/efforts")
                .unwrap(),
            &json!(["low", "medium", "high"])
        );
        let sonnet = reg
            .pointer("/routing_policy/model_catalog/claude-mac/0")
            .unwrap();
        assert_eq!(
            sonnet["supported_efforts"],
            json!(["low", "medium", "high"])
        );
        assert_eq!(sonnet["default_effort"], json!("medium"));
        // Entrée déjà renseignée : ne pas écraser ni réviser inutilement.
        let fable = reg
            .pointer("/routing_policy/model_catalog/claude-mac/1")
            .unwrap();
        assert_eq!(fable["supported_efforts"], json!(["low", "medium", "high"]));
        assert_eq!(reg["routing_policy"]["revision"], json!(11));
    }

    #[test]
    fn inc20261226_automanaged_backfill_preserves_explicit_service_tiers() {
        let mut reg = json!({
            "agents": {
                "codex-berges": {
                    "capabilities": {
                        "models": {
                            "gpt-6.3-astra": {
                                "efforts": [],
                                "service_tiers": ["priority"]
                            }
                        }
                    }
                }
            },
            "routing_policy": {
                "revision": 42,
                "connections": [
                    {"connection_id": "codex-berges", "engine": "codex", "agent_type": "codex-berges", "enabled": true}
                ],
                "model_catalog": {
                    "codex-berges": [
                        {
                            "model": "gpt-6.3-astra",
                            "supported_efforts": [],
                            "default_effort": null,
                            "service_tiers": ["priority"],
                            "provenance": "codex_model_list",
                            "observed_at": 100
                        }
                    ]
                }
            }
        });
        let mut by_conn = BTreeMap::new();
        by_conn.insert(
            "codex-berges".to_string(),
            vec![DiscoveredModel {
                model: "gpt-6.3-astra".into(),
                supported_efforts: vec!["low".into(), "medium".into(), "high".into()],
                default_effort: Some("medium".into()),
            }],
        );
        let added = merge_discovered_models_into_registry_value(&mut reg, &by_conn);
        assert_eq!(added["codex-berges"], vec!["gpt-6.3-astra"]);
        assert_eq!(
            reg.pointer("/agents/codex-berges/capabilities/models/gpt-6.3-astra/efforts")
                .unwrap(),
            &json!(["low", "medium", "high"])
        );
        assert_eq!(
            reg.pointer("/agents/codex-berges/capabilities/models/gpt-6.3-astra/service_tiers")
                .unwrap(),
            &json!(["priority"])
        );
        assert_eq!(
            reg.pointer("/routing_policy/model_catalog/codex-berges/0/service_tiers")
                .unwrap(),
            &json!(["priority"])
        );
    }

    #[test]
    fn lot505_automanaged_prunes_retired_models_from_catalog_and_capabilities() {
        let mut reg = json!({
            "agents": {
                "antigravity": {
                    "command": "/home/moi/.local/bin/agy",
                    "args": ["acp"],
                    "protocol": "acp",
                    "capabilities": {
                        "execution_paths": ["acp"],
                        "models": {
                            "gemini-4-carbon-high": {"efforts": []},
                            "gemini-4-neon-high": {"efforts": []},
                            "gpt-oss-120b-medium": {"efforts": []}
                        }
                    }
                }
            },
            "routing_policy": {
                "version": 2,
                "revision": 20,
                "enabled": true,
                "connections": [
                    {"connection_id": "antigravity-ksstore", "machine_id": "ksstore", "engine": "antigravity", "agent_type": "antigravity", "enabled": true}
                ],
                "model_catalog": {
                    "antigravity-ksstore": [
                        {"model": "gemini-4-carbon-high", "supported_efforts": [], "default_effort": null, "provenance": "declared", "observed_at": 100},
                        {"model": "gemini-4-neon-high", "supported_efforts": [], "default_effort": null, "provenance": "declared", "observed_at": 100},
                        {"model": "gpt-oss-120b-medium", "supported_efforts": [], "default_effort": null, "provenance": "declared", "observed_at": 100}
                    ]
                }
            }
        });
        let mut by_conn = BTreeMap::new();
        by_conn.insert(
            "antigravity-ksstore".to_string(),
            vec![
                DiscoveredModel {
                    model: "gemini-4-carbon-high".into(),
                    supported_efforts: vec![],
                    default_effort: None,
                },
                DiscoveredModel {
                    model: "gemini-4-neon-high".into(),
                    supported_efforts: vec![],
                    default_effort: None,
                },
            ],
        );
        let removed = prune_retired_models_in_registry_value(&mut reg, &by_conn);
        assert_eq!(
            removed.get("antigravity-ksstore"),
            Some(&vec!["gpt-oss-120b-medium".to_string()])
        );
        let cat = reg["routing_policy"]["model_catalog"]["antigravity-ksstore"]
            .as_array()
            .unwrap();
        assert_eq!(cat.len(), 2);
        assert!(
            reg.pointer("/agents/antigravity/capabilities/models/gpt-oss-120b-medium")
                .is_none()
        );
        assert_eq!(reg["routing_policy"]["revision"], json!(21));
    }

    #[test]
    fn lot1_prune_retired_models_requires_two_consecutive_healthy_probes() {
        let mut reg = json!({
            "agents": {
                "antigravity": {
                    "command": "/usr/local/bin/agy",
                    "args": ["acp"],
                    "protocol": "acp",
                    "capabilities": {
                        "models": {
                            "gemini-4-carbon-high": {},
                            "gemini-4-neon-high": {},
                            "gemini-4-flash": {},
                            "gpt-oss-120b-medium": {}
                        }
                    }
                }
            },
            "routing_policy": {
                "version": 2,
                "revision": 30,
                "enabled": true,
                "connections": [
                    {"connection_id": "antigravity-ksstore", "machine_id": "ksstore", "engine": "antigravity", "agent_type": "antigravity", "enabled": true}
                ],
                "model_catalog": {
                    "antigravity-ksstore": [
                        {"model": "gemini-4-carbon-high", "supported_efforts": [], "default_effort": null, "provenance": "declared", "observed_at": 100},
                        {"model": "gemini-4-neon-high", "supported_efforts": [], "default_effort": null, "provenance": "declared", "observed_at": 100},
                        {"model": "gemini-4-flash", "supported_efforts": [], "default_effort": null, "provenance": "declared", "observed_at": 100},
                        {"model": "gpt-oss-120b-medium", "supported_efforts": [], "default_effort": null, "provenance": "declared", "observed_at": 100}
                    ]
                }
            }
        });
        let mut strikes = BTreeMap::new();
        let mut degraded = BTreeMap::new();
        degraded.insert(
            "antigravity-ksstore".to_string(),
            vec![
                DiscoveredModel {
                    model: "gemini-4-carbon-high".into(),
                    supported_efforts: vec![],
                    default_effort: None,
                },
                DiscoveredModel {
                    model: "gemini-4-neon-high".into(),
                    supported_efforts: vec![],
                    default_effort: None,
                },
            ],
        );
        // Sonde degradee (< 3 modeles sur un catalogue de 4) -> aucun strike, aucun retrait.
        let r0 = prune_retired_models_with_strikes(&mut reg, &degraded, "reg-a", &mut strikes, 2);
        assert!(r0.is_empty());
        assert!(strikes.is_empty());

        let mut healthy = BTreeMap::new();
        healthy.insert(
            "antigravity-ksstore".to_string(),
            vec![
                DiscoveredModel {
                    model: "gemini-4-carbon-high".into(),
                    supported_efforts: vec![],
                    default_effort: None,
                },
                DiscoveredModel {
                    model: "gemini-4-neon-high".into(),
                    supported_efforts: vec![],
                    default_effort: None,
                },
                DiscoveredModel {
                    model: "gemini-4-flash".into(),
                    supported_efforts: vec![],
                    default_effort: None,
                },
            ],
        );
        // 1ere sonde saine sans gpt-oss-120b-medium -> strike = 1, pas encore retire.
        let r1 = prune_retired_models_with_strikes(&mut reg, &healthy, "reg-a", &mut strikes, 2);
        assert!(r1.is_empty());
        assert_eq!(
            strikes.get("reg-a::antigravity-ksstore::gpt-oss-120b-medium"),
            Some(&1)
        );

        // 2eme sonde saine consecutive -> retrait effectif et nettoyage du strike.
        let r2 = prune_retired_models_with_strikes(&mut reg, &healthy, "reg-a", &mut strikes, 2);
        assert_eq!(
            r2.get("antigravity-ksstore"),
            Some(&vec!["gpt-oss-120b-medium".to_string()])
        );
        assert!(!strikes.contains_key("reg-a::antigravity-ksstore::gpt-oss-120b-medium"));
    }

    #[test]
    fn antigravity_secondary_home_resolution_and_probe_env() {
        assert_eq!(
            antigravity_account_group("account-antigravity-gmail-monordinateur").as_deref(),
            Some("account-antigravity-gmail")
        );
        assert_eq!(
            antigravity_account_group("account-antigravity-invitee-macbook-m1").as_deref(),
            Some("account-antigravity-invitee")
        );
        assert_eq!(antigravity_account_group("antigravity-cartae"), None);

        let dir =
            std::env::temp_dir().join(format!("bridget-agy-home-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let existing = dir.to_string_lossy().to_string();

        let mut by_group = BTreeMap::new();
        by_group.insert("account-antigravity-gmail".to_string(), existing.clone());

        assert_eq!(
            resolve_local_antigravity_home(
                "account-antigravity-gmail-cartae",
                &existing,
                &by_group
            ),
            Some(existing.clone())
        );
        assert_eq!(
            resolve_local_antigravity_home(
                "account-antigravity-gmail-monordinateur",
                "/Users/absent/antigravity",
                &by_group
            ),
            Some(existing.clone())
        );
        assert_eq!(
            resolve_local_antigravity_home(
                "account-antigravity-inconnu-monordinateur",
                "/Users/absent/antigravity",
                &by_group
            ),
            None
        );

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let script_path = dir.join("fake-agy.sh");
            fs::write(
                &script_path,
                r#"#!/bin/sh
if [ "$1" = "acp" ]; then
  profile=""
  app_dir=""
  shift
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --gemini-dir) profile="$2"; shift 2 ;;
      --app-data-dir) app_dir="$2"; shift 2 ;;
      *) shift ;;
    esac
  done
  [ -n "$profile" ] && [ "$app_dir" = "antigravity-bridget" ] || exit 1
  IFS= read -r _init
  printf '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}\n'
  IFS= read -r _new
  printf '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"s-1","models":{"availableModels":[{"modelId":"gemini-helium-high"}]}}}\n'
  IFS= read -r _close || true
else
  printf 'gemini-4-neon-high\tGemini Neon (High)\n'
fi
"#,
            )
            .unwrap();
            fs::set_permissions(&script_path, fs::Permissions::from_mode(0o755)).unwrap();
            let cmd = script_path.to_string_lossy().to_string();
            let with_home = probe_local_agy_models(&cmd, Some(&existing));
            assert_eq!(
                with_home
                    .iter()
                    .map(|m| m.model.as_str())
                    .collect::<Vec<_>>(),
                vec!["gemini-helium-high"]
            );
            let default_home = probe_local_agy_models(&cmd, None);
            assert_eq!(
                default_home
                    .iter()
                    .map(|m| m.model.as_str())
                    .collect::<Vec<_>>(),
                vec!["gemini-4-neon-high"]
            );
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn discover_registries_under_home_finds_worker_files_and_ignores_backups() {
        let dir =
            std::env::temp_dir().join(format!("bridget-automanaged-reg-{}", uuid::Uuid::new_v4()));
        let cache = dir.join(".cache").join("bridget-core");
        let cfg = dir.join(".config").join("bridget");
        fs::create_dir_all(&cache).unwrap();
        fs::create_dir_all(&cfg).unwrap();
        let master = cache.join("agents.json");
        let mac_worker = cache.join("worker-monordinateur-agents.json");
        let berges_worker = cfg.join("worker-berges-agents.json");
        let backup = cache.join("worker-monordinateur-agents.json.bak");
        for f in [&master, &mac_worker, &berges_worker, &backup] {
            fs::write(f, "{}").unwrap();
        }
        let found = discover_registries_under_home(&dir);
        assert!(found.contains(&master));
        assert!(found.contains(&mac_worker));
        assert!(found.contains(&berges_worker));
        assert!(!found.contains(&backup));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn incident_649d22d9_master_options_never_block_pruning_of_live_probed_connection() {
        let mk = |name: &str| DiscoveredModel {
            model: name.to_string(),
            supported_efforts: Vec::new(),
            default_effort: None,
        };
        let mut live = BTreeMap::new();
        live.insert(
            "account-antigravity-gmail-cartae".to_string(),
            vec![
                mk("gemini-helium-high"),
                mk("gemini-helium-medium"),
                mk("gemini-4-hydrogen-high"),
                mk("gemini-4-hydrogen-medium"),
            ],
        );
        let mut master_options = BTreeMap::new();
        master_options.insert(
            "account-antigravity-gmail-cartae".to_string(),
            vec![
                mk("gemini-4-neon-high"),
                mk("gemini-helium-high"),
                mk("gemini-helium-medium"),
                mk("gemini-4-hydrogen-high"),
                mk("gemini-4-hydrogen-medium"),
            ],
        );
        master_options.insert(
            "remote-unprobed-conn".to_string(),
            vec![mk("claude-opus-5-6")],
        );

        let effective = build_effective_discovered_models(&live, master_options);
        // La connexion déjà sondée en direct ne reçoit PAS le modèle périmé de master_options.
        assert!(
            !effective["account-antigravity-gmail-cartae"]
                .iter()
                .any(|m| m.model == "gemini-4-neon-high")
        );
        // Une connexion distante absente des sondes live conserve bien la convergence master_options.
        assert!(
            effective["remote-unprobed-conn"]
                .iter()
                .any(|m| m.model == "claude-opus-5-6")
        );

        let mut reg = json!({
            "agents": {
                "account-antigravity-gmail-cartae": {
                    "command": "/home/moi/.local/bin/agy",
                    "capabilities": {
                        "models": {
                            "gemini-4-neon-high": {"efforts": []},
                            "gemini-helium-high": {"efforts": []},
                            "gemini-helium-medium": {"efforts": []},
                            "gemini-4-hydrogen-high": {"efforts": []},
                            "gemini-4-hydrogen-medium": {"efforts": []}
                        }
                    }
                }
            },
            "routing_policy": {
                "enabled": true,
                "connections": [{
                    "connection_id": "account-antigravity-gmail-cartae",
                    "engine": "antigravity",
                    "agent_type": "account-antigravity-gmail-cartae",
                    "enabled": true
                }],
                "model_catalog": {
                    "account-antigravity-gmail-cartae": [
                        {"model": "gemini-4-neon-high"},
                        {"model": "gemini-helium-high"},
                        {"model": "gemini-helium-medium"},
                        {"model": "gemini-4-hydrogen-high"},
                        {"model": "gemini-4-hydrogen-medium"}
                    ]
                }
            }
        });
        let mut strikes = BTreeMap::new();
        let added = merge_discovered_models_into_registry_value(&mut reg, &effective);
        assert!(added.is_empty());
        let removed_1 =
            prune_retired_models_with_strikes(&mut reg, &effective, "test", &mut strikes, 2);
        assert!(removed_1.is_empty());
        let removed_2 =
            prune_retired_models_with_strikes(&mut reg, &effective, "test", &mut strikes, 2);
        assert_eq!(
            removed_2.get("account-antigravity-gmail-cartae"),
            Some(&vec!["gemini-4-neon-high".to_string()])
        );
        assert!(
            reg.pointer(
                "/agents/account-antigravity-gmail-cartae/capabilities/models/gemini-4-neon-high"
            )
            .is_none()
        );
    }

    #[test]
    fn claude_model_absent_from_picker_is_never_pruned() {
        let mk = |name: &str| DiscoveredModel {
            model: name.to_string(),
            supported_efforts: Vec::new(),
            default_effort: None,
        };
        let live = vec![
            mk("claude-fable-5-2"),
            mk("claude-haiku-5-5"),
            mk("claude-opus-5-6"),
            mk("claude-sonnet-5-6"),
        ];
        for (engine, expected_removed) in [("claude", false), ("antigravity", true)] {
            let mut reg = json!({
                "agents": {"compte": {"command": "/bin/x", "capabilities": {"models": {
                    "claude-opus-5-5": {"efforts": []},
                    "claude-opus-5-6": {"efforts": []}
                }}}},
                "routing_policy": {
                    "enabled": true,
                    "connections": [{
                        "connection_id": "compte",
                        "engine": engine,
                        "agent_type": "compte",
                        "enabled": true
                    }],
                    "model_catalog": {"compte": [
                        {"model": "claude-opus-5-5"},
                        {"model": "claude-opus-5-6"}
                    ]}
                }
            });
            let discovered = BTreeMap::from([("compte".to_string(), live.clone())]);
            let mut strikes = BTreeMap::new();
            for _ in 0..3 {
                prune_retired_models_with_strikes(&mut reg, &discovered, "t", &mut strikes, 2);
            }
            let kept = reg.to_string().contains("claude-opus-5-5");
            assert_eq!(kept, !expected_removed, "moteur {engine}");
        }
    }

    #[test]
    fn large_catalogue_collapse_is_not_a_retirement() {
        // 22/12/2026 : 23 modèles déclarés, 8 annoncés (quota à 0 %), 14 (réponse passagère).
        for (live_count, expected_left) in [(8, 23), (14, 23), (20, 20)] {
            let names: Vec<String> = (0..23).map(|i| format!("modele-{i}")).collect();
            let mut reg = json!({
                "agents": {"a": {"command": "/bin/x", "capabilities": {"models": {}}}},
                "routing_policy": {
                    "connections": [{
                        "connection_id": "a", "engine": "antigravity",
                        "agent_type": "a", "enabled": true
                    }],
                    "model_catalog": {
                        "a": names.iter().map(|n| json!({"model": n})).collect::<Vec<_>>()
                    }
                }
            });
            let live = names[..live_count]
                .iter()
                .map(|n| DiscoveredModel {
                    model: n.clone(),
                    supported_efforts: Vec::new(),
                    default_effort: None,
                })
                .collect();
            let discovered = BTreeMap::from([("a".to_string(), live)]);
            let mut strikes = BTreeMap::new();
            for _ in 0..3 {
                prune_retired_models_with_strikes(&mut reg, &discovered, "t", &mut strikes, 2);
            }
            let left = reg["routing_policy"]["model_catalog"]["a"]
                .as_array()
                .unwrap();
            assert_eq!(left.len(), expected_left, "{live_count} annoncés");
        }
    }
}
