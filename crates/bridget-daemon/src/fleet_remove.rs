//! Spec 320 : retirer un serveur de la fédération, sur le maître seulement.
//!
//! Le calcul est pur sur le JSON du registre ; l'application reprend les gardes
//! de la console (verrou, empreinte, validation, sauvegarde, écriture atomique).
//! Aucune tâche, aucun résultat ni fichier du serveur retiré n'est effacé.
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::os::unix::fs::OpenOptionsExt;
use std::os::unix::io::AsRawFd;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

/// Retrait calculé : registre suivant et résumé lisible. O(C + A + M + taille JSON).
pub(crate) fn plan_registry_removal(
    registry: &Value,
    machine: &str,
) -> Result<(Value, Value), String> {
    let machines = registry["machines"]
        .as_object()
        .ok_or("registry_without_machines")?;
    let entry = machines.get(machine).ok_or_else(|| {
        format!("machine_not_in_federation : « {machine} » n'est pas dans la section machines du registre maître.")
    })?;
    let mut next = registry.clone();
    let connections = registry["routing_policy"]["connections"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    let (removed, kept): (Vec<_>, Vec<_>) = connections
        .into_iter()
        .partition(|c| c["machine_id"].as_str() == Some(machine));
    let removed_ids: BTreeSet<String> = removed
        .iter()
        .filter_map(|c| c["connection_id"].as_str().map(str::to_owned))
        .collect();
    let mut candidates: BTreeSet<String> = removed
        .iter()
        .filter_map(|c| c["agent_type"].as_str().map(str::to_owned))
        .collect();
    candidates.extend(
        entry["allowed_agent_types"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|v| v.as_str().map(str::to_owned)),
    );
    // Une définition reste si une autre connexion ou un autre serveur l'emploie.
    let mut still_used: BTreeSet<String> = kept
        .iter()
        .filter_map(|c| c["agent_type"].as_str().map(str::to_owned))
        .collect();
    for (_, other) in machines.iter().filter(|(id, _)| id.as_str() != machine) {
        still_used.extend(
            other["allowed_agent_types"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|v| v.as_str().map(str::to_owned)),
        );
    }
    let agents = registry["agents"].as_object();
    let exclusive: Vec<String> = candidates
        .iter()
        .filter(|a| !still_used.contains(*a) && agents.is_some_and(|m| m.contains_key(*a)))
        .cloned()
        .collect();
    let shared: Vec<String> = candidates
        .iter()
        .filter(|a| still_used.contains(*a))
        .cloned()
        .collect();

    next["machines"]
        .as_object_mut()
        .expect("objet vérifié")
        .remove(machine);
    if let Some(policy) = next["routing_policy"].as_object_mut() {
        policy.insert("connections".into(), Value::Array(kept));
        if let Some(catalog) = policy
            .get_mut("model_catalog")
            .and_then(Value::as_object_mut)
        {
            catalog.retain(|id, _| !removed_ids.contains(id));
        }
        if let Some(policies) = policy
            .get_mut("machine_policies")
            .and_then(Value::as_object_mut)
        {
            policies.remove(machine);
        }
        if let Some(revision) = policy.get("revision").and_then(Value::as_u64) {
            policy.insert("revision".into(), json!(revision + 1));
        }
    }
    if let Some(agents) = next["agents"].as_object_mut() {
        for agent in &exclusive {
            agents.remove(agent);
        }
    }
    let mut dangling = Vec::new();
    find_references(&next, "", &removed_ids, &mut dangling);
    if !dangling.is_empty() {
        return Err(format!(
            "connection_still_referenced : une connexion de « {machine} » reste citée à {}. Retirez d'abord cette référence (par exemple le décideur léger d'une autre machine), puis relancez l'aperçu.",
            dangling.join(", ")
        ));
    }
    let summary = json!({
        "machine_id": machine,
        "display_name": entry["display_name"],
        "connections": removed_ids,
        "agent_types_removed": exclusive,
        "agent_types_kept_shared": shared,
    });
    Ok((next, summary))
}

fn find_references(value: &Value, path: &str, ids: &BTreeSet<String>, out: &mut Vec<String>) {
    match value {
        Value::String(text) if ids.contains(text) => out.push(path.to_owned()),
        Value::Array(items) => {
            for (i, item) in items.iter().enumerate() {
                find_references(item, &format!("{path}[{i}]"), ids, out);
            }
        }
        Value::Object(map) => {
            for (key, item) in map {
                if ids.contains(key) {
                    out.push(format!("{path}/{key}"));
                }
                find_references(item, &format!("{path}/{key}"), ids, out);
            }
        }
        _ => {}
    }
}

fn sha256_hex(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn federation_dir(machine: &str) -> Option<PathBuf> {
    let home = std::env::var_os("HOME")?;
    Some(
        PathBuf::from(home)
            .join(".local/share/bridget-federation")
            .join(machine),
    )
}

fn write_private(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(path)
        .map_err(|e| format!("écriture impossible ({}) : {e}", path.display()))?;
    file.write_all(bytes)
        .and_then(|_| file.sync_all())
        .map_err(|e| format!("synchronisation impossible ({}) : {e}", path.display()))
}

/// Applique le retrait sous le verrou du registre. Retourne la sauvegarde écrite.
fn apply_registry(
    registry_path: &Path,
    expected_sha: &str,
    machine: &str,
) -> Result<(PathBuf, Value), String> {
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
    let (next, summary) = plan_registry_removal(&value, machine)?;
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
        ".fleet-remove-{}.tmp",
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
    Ok((backup, summary))
}

fn heavy_work_step(namespace_root: &Path, machine: &str, apply: bool) -> Value {
    match crate::heavy_work::load_policy(namespace_root) {
        Ok(Some(mut policy)) if policy.machines.contains_key(machine) => {
            if !apply {
                return json!({"state":"to_remove"});
            }
            policy.machines.remove(machine);
            match crate::heavy_work::write_policy_atomic(namespace_root, &policy) {
                Ok((_, backup)) => json!({"state":"removed","backup":backup}),
                Err(e) => json!({"state":"failed","detail":e}),
            }
        }
        Ok(_) => json!({"state":"absent"}),
        Err(e) => json!({"state":"failed","detail":e}),
    }
}

fn federation_step(machine: &str, apply: bool, local_only: bool) -> Value {
    let Some(dir) = federation_dir(machine).filter(|d| d.is_dir()) else {
        return json!({"state":"absent"});
    };
    if !apply {
        return json!({"state":"to_remove","path":dir});
    }
    let Ok(exe) = std::env::current_exe() else {
        return json!({"state":"failed","detail":"exécutable Bridget introuvable"});
    };
    let mut cmd = std::process::Command::new(exe);
    cmd.args(["federate", "remove", "--label", machine]);
    if local_only {
        cmd.arg("--local-only");
    }
    let output = cmd.stdin(std::process::Stdio::null()).output();
    match output {
        Ok(out) if out.status.success() && !dir.exists() => {
            json!({"state": if local_only { "removed_local_only" } else { "removed" }})
        }
        Ok(out) => json!({
            "state":"stopped_files_kept",
            "path":dir,
            "detail":String::from_utf8_lossy(&out.stderr).trim().chars().take(600).collect::<String>(),
            "action": if local_only {
                format!("La purge locale a échoué ; vérifiez les fichiers dans {}", dir.display())
            } else {
                format!("Le tunnel est arrêté mais ses fichiers restent, car le serveur ne répond pas. Si le serveur est définitivement supprimé, relancez avec « Serveur sans accès SSH » (ou sur le maître : bridget federate remove --label {machine} --local-only).")
            },
        }),
        Err(e) => json!({"state":"failed","detail":e.to_string()}),
    }
}

/// `bridget fleet remove-machine <id> [--apply --confirm <id> --expect-sha <sha>] [--local-only]`.
pub(crate) fn run_cli(args: &[String]) -> Result<Value, String> {
    let mut machine = None;
    let (mut apply, mut local_only, mut confirm, mut expected) = (false, false, None, None);
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--apply" => apply = true,
            "--local-only" => local_only = true,
            "--json" => {}
            "--confirm" if i + 1 < args.len() => {
                confirm = Some(args[i + 1].clone());
                i += 1;
            }
            "--expect-sha" if i + 1 < args.len() => {
                expected = Some(args[i + 1].clone());
                i += 1;
            }
            other if !other.starts_with('-') && machine.is_none() => {
                machine = Some(other.to_owned())
            }
            other => return Err(format!("argument inconnu : {other}")),
        }
        i += 1;
    }
    let machine = machine.ok_or("usage : bridget fleet remove-machine <machine> [--apply --confirm <machine> --expect-sha <sha>] [--local-only]")?;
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
    let local = crate::build_info::local_host();
    if machine == local {
        return Err(format!(
            "machine_is_master : « {machine} » exécute cette commande ; le maître ne peut pas se retirer lui-même."
        ));
    }
    let registry_path = namespace_root.join("agents.json");
    let raw = crate::registry::read_private_registry(&registry_path)?;
    let sha = sha256_hex(raw.as_bytes());
    let value: Value =
        serde_json::from_str(&raw).map_err(|e| format!("registry_invalid : {e}"))?;
    let in_registry = value["machines"]
        .as_object()
        .is_some_and(|m| m.contains_key(&machine));
    if !apply {
        let mut reg_summary = if in_registry {
            let (_, mut summary) = plan_registry_removal(&value, &machine)?;
            summary["state"] = json!("to_remove");
            summary
        } else {
            json!({
                "machine_id": machine,
                "state": "absent",
                "connections": [],
                "agent_types_removed": [],
                "agent_types_kept_shared": [],
            })
        };
        let hw = heavy_work_step(&namespace_root, &machine, false);
        let fed = federation_step(&machine, false, local_only);
        let nothing_on_master =
            !in_registry && hw["state"] == "absent" && fed["state"] == "absent";
        reg_summary["in_registry"] = json!(in_registry);
        return Ok(json!({
            "applied": false,
            "nothing_on_master": nothing_on_master,
            "registry_sha256": sha,
            "registry": reg_summary,
            "heavy_work": hw,
            "federation": fed
        }));
    }
    if confirm.as_deref() != Some(machine.as_str()) {
        return Err(format!(
            "confirmation_mismatch : tapez exactement « {machine} » pour confirmer."
        ));
    }
    let expected = expected
        .ok_or("expect_sha_required : relancez l'aperçu pour obtenir l'empreinte du registre.")?;
    let (backup, summary) = if in_registry {
        let (backup, mut summary) = apply_registry(&registry_path, &expected, &machine)?;
        summary["state"] = json!("removed");
        (Some(backup), summary)
    } else {
        if sha != expected {
            return Err("registry_changed : le registre a changé depuis l'aperçu ; relancez l'aperçu avant de confirmer.".into());
        }
        (
            None,
            json!({
                "machine_id": machine,
                "state": "absent",
                "connections": [],
                "agent_types_removed": [],
                "agent_types_kept_shared": [],
            }),
        )
    };
    let hot_reload = if in_registry {
        crate::registry::AgentRegistry::try_hot_reload_summary(&config.socket_path)
    } else {
        json!({"status": "skipped", "reloaded": false, "detail": "aucune modification de agents.json"})
    };
    Ok(json!({
        "applied": true,
        "registry": summary,
        "registry_backup": backup,
        "hot_reload": hot_reload,
        "heavy_work": heavy_work_step(&namespace_root, &machine, true),
        "federation": federation_step(&machine, true, local_only)
    }))
}

#[cfg(test)]
#[path = "fleet_remove_tests.rs"]
mod tests;
