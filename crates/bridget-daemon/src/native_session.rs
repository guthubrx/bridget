//! Sessions des enfants natifs. Les identifiants fournisseur restent sur
//! l'hôte d'exécution.

use bridget_transport::fsutil::{create_private_dir, write_private_file_atomic};
use bridget_transport::{ManagedSession, managed_session::ResumeConfirmation};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

pub(crate) const MISSING: &str = "resume_session_missing";
const MARKER: &str = "native_session";
const REJECTED: &str = "resume_rejected";

pub(crate) fn record_rejection(
    root: &Path,
    child: &str,
    mission: &str,
) -> Result<(), &'static str> {
    uuid::Uuid::parse_str(mission).map_err(|_| MISSING)?;
    // Le reçu de la mission conserve son refus. Le marqueur protège surtout
    // sa relance, sans interdire une autre mission de l'agent stable.
    write_private_file_atomic(&directory(root, child)?.join(REJECTED), mission.as_bytes())
        .map_err(|_| MISSING)
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Launch {
    pub source_child: String,
    pub deadline_at: i64,
}

impl Launch {
    // Réserver deux secondes à l'enregistrement de l'enfant avant
    // l'échéance absolue de son bail, y compris après un lancement retardé.
    pub(crate) fn remaining(&self) -> std::time::Duration {
        use std::time::{Duration, SystemTime, UNIX_EPOCH};
        Duration::from_secs(self.deadline_at.max(0) as u64)
            .saturating_sub(
                SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap_or(Duration::MAX),
            )
            .saturating_sub(Duration::from_secs(2))
    }
}

fn filename(protocol: &str) -> Option<&'static str> {
    match protocol {
        "codex_app_server" => Some("codex_provider_thread"),
        "claude_stream_json" => Some("claude_provider_session"),
        "acp" => Some("acp_provider_session"),
        _ => None,
    }
}

fn directory(root: &Path, child: &str) -> Result<PathBuf, &'static str> {
    uuid::Uuid::parse_str(child).map_err(|_| MISSING)?;
    let dir = root.join(child);
    if root.is_symlink() || dir.is_symlink() {
        return Err(MISSING);
    }
    Ok(dir)
}

fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 1024 && !id.starts_with('-') && !id.chars().any(char::is_control)
}

pub(crate) fn load(root: &Path, child: &str, protocol: &str) -> Option<String> {
    let path = directory(root, child).ok()?.join(filename(protocol)?);
    let raw = bridget_transport::fsutil::read_bounded_regular(&path, 1024).ok()?;
    let id = raw.trim();
    valid_id(id).then(|| id.to_owned())
}

type Session = Box<dyn ManagedSession>;
type Error = Box<dyn std::error::Error>;

/// Un seul lancement. Une erreur de négociation interdit toute consigne.
pub(crate) fn start(
    root: &Path,
    child: &str,
    protocol: &str,
    mission: &str,
    launch: Option<&Launch>,
    spawn: impl FnOnce(Option<&str>) -> Result<Session, Error>,
) -> Result<(Session, Option<bool>), Error> {
    // Les lancements historiques sans identité native UUID ne produisent
    // pas de référence de reprise et conservent leur chemin d'origine.
    if launch.is_none() && (uuid::Uuid::parse_str(child).is_err() || filename(protocol).is_none()) {
        return Ok((spawn(None)?, None));
    }
    let file = filename(protocol).ok_or(MISSING)?;
    let prepare = || -> Result<std::path::PathBuf, Error> {
        let dir = directory(root, child)?;
        create_private_dir(&dir)?;
        write_private_file_atomic(&dir.join(MARKER), file.as_bytes())?;
        Ok(dir)
    };
    let dir = match prepare() {
        Ok(dir) => dir,
        Err(error) if launch.is_none() => {
            log::warn!(
                "Marqueur de session indisponible pour {child}, poursuite du lancement ordinaire : {error}"
            );
            return Ok((spawn(None)?, None));
        }
        Err(error) => return Err(error),
    };
    let (transport, resumed) = if let Some(launch) = launch {
        if launch.remaining().is_zero() {
            return Err("spawn_timeout".into());
        }
        match fs::symlink_metadata(dir.join(REJECTED)) {
            Ok(_) => {
                let recorded =
                    bridget_transport::fsutil::read_bounded_regular(&dir.join(REJECTED), 64)
                        .map_err(|_| MISSING)?;
                let rejected_mission = recorded.trim();
                // Le marqueur historique « 1 » reste bloquant sans preuve de
                // génération. Un UUID confirme exactement quelle mission a échoué.
                if uuid::Uuid::parse_str(rejected_mission).is_err() || rejected_mission == mission {
                    return Err(MISSING.into());
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
        let id = load(root, &launch.source_child, protocol).ok_or(MISSING)?;
        let transport = spawn(Some(&id)).map_err(|error| -> Error {
            if let Some(bridget_transport::TransportError::DeliveryFailed(reason)) =
                error.downcast_ref()
            {
                if reason == MISSING
                    || reason.starts_with("thread/resume Codex retourne un autre fil")
                    || reason.starts_with("thread/resume:")
                        && reason.contains("codex_thread_not_found")
                {
                    return MISSING.into();
                }
                if reason == "spawn_timeout" {
                    return "spawn_timeout".into();
                }
            }
            error
        })?;
        let resumed = match transport.resume_confirmation() {
            Some(ResumeConfirmation::Pending) => None,
            Some(ResumeConfirmation::Rejected) => return Err(MISSING.into()),
            _ if transport.durable_session_id().as_ref() == Some(&id) => Some(true),
            _ => return Err(MISSING.into()),
        };
        (transport, resumed)
    } else {
        (spawn(None)?, None)
    };
    // Claude écrit dès system/init, parfois après le premier envoi.
    if protocol != "claude_stream_json" {
        let id = transport.durable_session_id();
        if let Some(id) = id.filter(|id| valid_id(id))
            && let Err(error) = write_private_file_atomic(&dir.join(file), id.as_bytes())
        {
            if launch.is_some() {
                return Err(error.into());
            }
            log::warn!("Identifiant de session non conservé pour {child} : {error}");
        }
    }
    Ok((transport, resumed))
}

/// O(n) par entretien, n répertoires d'enfants. Ne toucher ni aux journaux
/// ni aux sessions persistantes, et conserver les deux bouts des reprises.
pub(crate) fn collect(root: &Path, now: i64, live: &HashSet<&str>) {
    if root.is_symlink() {
        return;
    }
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    let retention = crate::disk_maintenance::conversation_retention_secs();
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(child) = name.to_str().filter(|s| !live.contains(s)) else {
            continue;
        };
        let Ok(dir) = directory(root, child) else {
            continue;
        };
        let marker = dir.join(MARKER);
        let Ok(file) = bridget_transport::fsutil::read_bounded_regular(&marker, 64) else {
            continue;
        };
        let modified = fs::symlink_metadata(&marker)
            .and_then(|m| m.modified())
            .ok()
            .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok());
        if !matches!(
            file.as_str(),
            "claude_provider_session" | "codex_provider_thread" | "acp_provider_session"
        ) || modified.is_none_or(|t| now.saturating_sub(t.as_secs() as i64) <= retention)
        {
            continue;
        }
        if [dir.join(file), dir.join(REJECTED)]
            .iter()
            .all(|path| match fs::remove_file(path) {
                Ok(()) => true,
                Err(error) => error.kind() == std::io::ErrorKind::NotFound,
            })
        {
            let _ = fs::remove_file(marker);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn child() -> String {
        uuid::Uuid::new_v4().to_string()
    }

    #[test]
    fn revision6_reprise_preserve_la_cause_du_refus() {
        let root = std::env::temp_dir().join(child());
        let launch = Launch {
            source_child: child(),
            deadline_at: i64::MAX,
        };
        let source = root.join(&launch.source_child);
        create_private_dir(&source).unwrap();
        write_private_file_atomic(&source.join("codex_provider_thread"), b"fil").unwrap();
        for cause in [
            "workspace_trust_required",
            "command_missing",
            "model_not_accepted",
            "timeout",
            "thread/resume: erreur Codex (code -32600)",
        ] {
            let result = start(
                &root,
                &child(),
                "codex_app_server",
                &child(),
                Some(&launch),
                |id| {
                    assert_eq!(id, Some("fil"));
                    Err(bridget_transport::TransportError::DeliveryFailed(cause.into()).into())
                },
            );
            let err = result.err().unwrap();
            assert!(
                matches!(err.downcast_ref(), Some(bridget_transport::TransportError::DeliveryFailed(reason)) if reason == cause)
            );
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn resume339_bail_expire_interdit_la_reprise() {
        let root = std::env::temp_dir().join(format!("bridget-bail-{}", uuid::Uuid::new_v4()));
        let child = uuid::Uuid::new_v4().to_string();
        let source = uuid::Uuid::new_v4().to_string();
        let launch = Launch {
            source_child: source,
            deadline_at: 0,
        };
        assert!(launch.remaining().is_zero());
        let result = start(
            &root,
            &child,
            "claude_stream_json",
            &uuid::Uuid::new_v4().to_string(),
            Some(&launch),
            |_| panic!("bail expiré"),
        );
        assert_eq!(result.err().unwrap().to_string(), "spawn_timeout");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn resume339_conservation_bornee_sans_supprimer_source_vivante_ni_journal() {
        let root = std::env::temp_dir().join(child());
        let name = child();
        let dir = root.join(&name);
        create_private_dir(&dir).unwrap();
        let file = filename("codex_app_server").unwrap();
        write_private_file_atomic(&dir.join(file), b"fil").unwrap();
        write_private_file_atomic(&dir.join(MARKER), file.as_bytes()).unwrap();
        write_private_file_atomic(&dir.join("journal.jsonl"), b"{}").unwrap();
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs() as i64;
        collect(&root, now + 29 * 86400, &HashSet::new());
        assert_eq!(
            load(&root, &name, "codex_app_server").as_deref(),
            Some("fil")
        );
        collect(&root, now + 31 * 86400, &HashSet::from([name.as_str()]));
        assert!(dir.join(file).exists());
        collect(&root, now + 31 * 86400, &HashSet::new());
        assert!(!dir.join(file).exists());
        assert!(dir.join("journal.jsonl").exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn revision4_marqueur_ordinaire_facultatif() {
        let root = std::env::temp_dir().join(child());
        fs::create_dir(&root).unwrap();
        std::os::unix::fs::symlink(&root, root.join("sessions")).unwrap();
        let err = start(
            &root.join("sessions"),
            &child(),
            "acp",
            &child(),
            None,
            |id| {
                assert_eq!(id, None);
                Err("démarrage effectué".into())
            },
        )
        .err()
        .unwrap();
        assert_eq!(err.to_string(), "démarrage effectué");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn revision339_refus_persistant_bloque_la_relance() {
        let root = std::env::temp_dir().join(child());
        let new = child();
        let refused = child();
        record_rejection(&root, &new, &refused).unwrap();
        let launch = Launch {
            source_child: child(),
            deadline_at: i64::MAX,
        };
        let source = root.join(&launch.source_child);
        create_private_dir(&source).unwrap();
        write_private_file_atomic(&source.join("codex_provider_thread"), b"session").unwrap();
        assert_eq!(
            start(
                &root,
                &new,
                "codex_app_server",
                &refused,
                Some(&launch),
                |_| panic!("rejet déjà consigné")
            )
            .err()
            .unwrap()
            .to_string(),
            MISSING
        );
        let next = child();
        let new_attempt = start(
            &root,
            &new,
            "codex_app_server",
            &next,
            Some(&launch),
            |id| {
                assert_eq!(id, Some("session"));
                Err("nouvelle mission admise".into())
            },
        );
        assert_eq!(
            new_attempt.err().unwrap().to_string(),
            "nouvelle mission admise"
        );
        assert_eq!(
            bridget_transport::fsutil::read_bounded_regular(&root.join(&new).join(REJECTED), 64)
                .unwrap(),
            refused
        );
        write_private_file_atomic(&root.join(&new).join(REJECTED), b"1").unwrap();
        assert_eq!(
            start(
                &root,
                &new,
                "codex_app_server",
                &next,
                Some(&launch),
                |_| panic!("rejet historique sans mission")
            )
            .err()
            .unwrap()
            .to_string(),
            MISSING
        );
        fs::remove_dir_all(root).unwrap();
    }
}
