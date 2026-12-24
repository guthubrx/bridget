//! Sessions des enfants natifs. Les identifiants fournisseur restent sur
//! l'hôte d'exécution. Le contexte de repli ne transite jamais par argv ou env.

use bridget_transport::fsutil::{create_private_dir, write_private_file_atomic};
use bridget_transport::protocol::ResumeFallbackContext;
use bridget_transport::{ManagedSession, TransportError};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

pub(crate) const RETENTION_SECS: i64 = 90 * 24 * 3600;
const MISSING: &str = "resume_session_missing";
const MARKER: &str = "native_session";
const FALLBACK: &str = "resume_input";
const USED_FALLBACK: &str = "resume_used_fallback";
const REJECTED: &str = "resume_rejected";

pub(crate) fn record_rejection(root: &Path, child: &str) -> Result<(), &'static str> {
    write_private_file_atomic(&directory(root, child)?.join(REJECTED), b"1").map_err(|_| MISSING)
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Launch {
    pub source_child: String,
    #[serde(default)]
    deadline_at: Option<i64>,
    fallback: bool,
}

impl Launch {
    // Réserver deux secondes à l'enregistrement de l'enfant avant
    // l'échéance absolue de son bail, y compris après un lancement retardé.
    pub(crate) fn remaining(&self) -> std::time::Duration {
        use std::time::{Duration, SystemTime, UNIX_EPOCH};
        let Some(deadline) = self.deadline_at else {
            return Duration::MAX;
        };
        Duration::from_secs(deadline.max(0) as u64)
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

/// Seul l'indicateur de présence entre dans le bootstrap. Fichier 0600
/// consommé avant le lancement et réécrit depuis le canon privé si nécessaire.
pub(crate) fn stage(
    root: &Path,
    child: &str,
    source_child: &str,
    deadline_at: i64,
    fallback: Option<&ResumeFallbackContext>,
) -> Result<Launch, &'static str> {
    directory(root, source_child)?;
    let dir = directory(root, child)?;
    let rejection = fs::symlink_metadata(dir.join(REJECTED));
    if !matches!(rejection, Err(error) if error.kind() == std::io::ErrorKind::NotFound) {
        return Err(MISSING);
    }
    if let Some(context) = fallback {
        create_private_dir(&dir).map_err(|_| MISSING)?;
        if !dir.join(MARKER).exists() {
            write_private_file_atomic(&dir.join(MARKER), FALLBACK.as_bytes())
                .map_err(|_| MISSING)?;
        }
        write_private_file_atomic(&dir.join(FALLBACK), context.0.as_bytes())
            .map_err(|_| MISSING)?;
    }
    Ok(Launch {
        source_child: source_child.into(),
        deadline_at: Some(deadline_at),
        fallback: fallback.is_some(),
    })
}

type Session = Box<dyn ManagedSession>;
type Error = Box<dyn std::error::Error>;

/// Une seule tentative de reprise. Aucun repli si l'arrêt du processus
/// précédent est incertain. La consigne n'est envoyée qu'après le retour.
pub(crate) fn start(
    root: &Path,
    child: &str,
    mission: &str,
    protocol: &str,
    launch: Option<&Launch>,
    mut spawn: impl FnMut(Option<&str>) -> Result<Session, Error>,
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
        let input = dir.join(FALLBACK);
        let fallback = if launch.fallback {
            let context = bridget_transport::fsutil::read_bounded_regular(&input, 65536)
                .map_err(|_| MISSING)?;
            fs::remove_file(input)?;
            if context.trim().is_empty() {
                return Err(MISSING.into());
            }
            Some(context)
        } else {
            None
        };
        if launch.remaining().is_zero() {
            return Err(MISSING.into());
        }
        let existing = load(root, child, protocol);
        // Une reprise technique du même enfant conserve le choix de repli,
        // même si le premier processus est mort avant JournalReady.
        let used_fallback =
            match bridget_transport::fsutil::read_bounded_regular(&dir.join(USED_FALLBACK), 1) {
                Ok(value) if value == "1" => true,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => false,
                _ => return Err(MISSING.into()),
            };
        let requested = if used_fallback {
            existing.clone()
        } else {
            existing
                .clone()
                .or_else(|| load(root, &launch.source_child, protocol))
        };
        let attempt = requested.as_deref().map(|id| spawn(Some(id)));
        match attempt {
            Some(Ok(mut transport)) => {
                use bridget_transport::managed_session::ResumeConfirmation;
                let confirmation = transport.resume_confirmation();
                let pending = confirmation == Some(ResumeConfirmation::Pending);
                if confirmation == Some(ResumeConfirmation::Rejected)
                    || (!pending && transport.durable_session_id() != requested)
                {
                    transport.stop();
                    return Err(MISSING.into());
                }
                // Le démon et le worker ne fournissent le résumé que
                // tant que l'émission initiale n'a pas été enregistrée.
                // Un fil peut déjà exister si le démarrage a été interrompu
                // entre sa création et la première remise.
                if used_fallback && let Some(context) = fallback {
                    transport.set_resume_fallback(mission, context)?;
                }
                (
                    transport,
                    (!pending || used_fallback).then_some(!used_fallback),
                )
            }
            Some(Err(error))
                if matches!(
                    error.downcast_ref::<TransportError>(),
                    Some(TransportError::StartUnconfirmed { .. })
                ) =>
            {
                return Err(error);
            }
            _ => {
                let context = fallback.ok_or(MISSING)?;
                if existing.is_some() || launch.remaining().is_zero() {
                    // Un redémarrage du même enfant ne doit pas revenir
                    // silencieusement au fil d'origine après un repli.
                    return Err(MISSING.into());
                }
                // Le transport ACP a récolté son enfant et fermé sa sortie.
                // Dans le groupe isolé d'un wrapper géré, un petit-enfant
                // peut pourtant avoir fermé stdout et continuer à travailler.
                // SAFETY: getpgrp ne lit que le groupe du processus courant.
                let group = unsafe { libc::getpgrp() };
                if protocol == "acp"
                    && requested.is_some()
                    && group == std::process::id() as i32
                    && !matches!(
                        crate::managed_process::group_member_count(std::process::id()),
                        Ok(1)
                    )
                {
                    return Err(
                        "resume_session_missing: arrêt des descendants ACP non confirmé".into(),
                    );
                }
                write_private_file_atomic(&dir.join(USED_FALLBACK), b"1")?;
                let mut fresh = spawn(None)?;
                fresh.set_resume_fallback(mission, context)?;
                (fresh, Some(false))
            }
        }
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
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(child) = name.to_str() else { continue };
        if live.contains(child) {
            continue;
        }
        let Ok(dir) = directory(root, child) else {
            continue;
        };
        let marker = dir.join(MARKER);
        let Ok(meta) = fs::symlink_metadata(&marker) else {
            continue;
        };
        if !meta.is_file() || meta.len() > 64 {
            continue;
        }
        let Some(timestamp) = meta
            .modified()
            .ok()
            .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        else {
            continue;
        };
        if now.saturating_sub(timestamp.as_secs() as i64) <= RETENTION_SECS {
            continue;
        }
        let Ok(file) = bridget_transport::fsutil::read_bounded_regular(&marker, 64) else {
            continue;
        };
        if !matches!(
            file.as_str(),
            "claude_provider_session" | "codex_provider_thread" | "acp_provider_session" | FALLBACK
        ) {
            continue;
        }
        if [
            dir.join(file),
            dir.join(FALLBACK),
            dir.join(USED_FALLBACK),
            dir.join(REJECTED),
        ]
        .iter()
        .all(|path| match fs::remove_file(path) {
            Ok(()) => true,
            Err(error) => error.kind() == std::io::ErrorKind::NotFound,
        }) {
            let _ = fs::remove_file(marker);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use bridget_transport::{ClaudeStreamJsonOptions, ClaudeStreamJsonTransport};
    use std::os::unix::fs::PermissionsExt;
    use std::time::{Duration, Instant};

    fn child() -> String {
        uuid::Uuid::new_v4().to_string()
    }

    #[test]
    fn resume339_bail_expire_interdit_la_reprise_et_le_repli() {
        let root = std::env::temp_dir().join(format!("bridget-bail-{}", uuid::Uuid::new_v4()));
        let child = uuid::Uuid::new_v4().to_string();
        let source = uuid::Uuid::new_v4().to_string();
        let context = ResumeFallbackContext("privé".into());
        let launch = stage(&root, &child, &source, 0, Some(&context)).unwrap();
        assert!(launch.remaining().is_zero());
        let result = start(
            &root,
            &child,
            "test",
            "claude_stream_json",
            Some(&launch),
            |_| panic!("bail expiré"),
        );
        assert_eq!(result.err().unwrap().to_string(), MISSING);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn resume339_repli_uniquement_avant_la_mission_et_hors_journal() {
        let root = std::env::temp_dir().join(child());
        let source = child();
        let mission = child();
        let dir = root.join(&source);
        create_private_dir(&dir).unwrap();
        write_private_file_atomic(&dir.join("claude_provider_session"), b"ancien").unwrap();
        let fake = root.join("claude");
        fs::write(
            &fake,
            r#"#!/bin/sh
if [ "$1" = "--resume" ]; then
  [ "$2" = "ancien" ] || exit 7
  shift 2
  if [ "$1" = "refus" ]; then
    echo '{"type":"result","is_error":true}'
    exit 1
  fi
  echo '{"type":"system","subtype":"init","session_id":"ancien"}'
else
  echo '{"type":"system","subtype":"init","session_id":"neuf"}'
fi
while IFS= read -r line; do
  printf '%s\n' "$line" >> "$2"
  echo '{"type":"result","is_error":false,"terminal_reason":"completed","result":"ok"}'
done
"#,
        )
        .unwrap();
        fs::set_permissions(&fake, fs::Permissions::from_mode(0o700)).unwrap();
        for (mode, allow) in [("refus", false), ("refus", true), ("accord", true)] {
            let new = child();
            let trace = root.join(format!("{new}.input"));
            let secret = "SENTINELLE-339";
            let context = ResumeFallbackContext(secret.into());
            let launch = stage(&root, &new, &source, i64::MAX, allow.then_some(&context)).unwrap();
            assert!(!serde_json::to_string(&launch).unwrap().contains(secret));
            let mut attempts = Vec::new();
            let result = start(
                &root,
                &new,
                &mission,
                "claude_stream_json",
                Some(&launch),
                |id| {
                    attempts.push(id.map(str::to_owned));
                    let options = ClaudeStreamJsonOptions {
                        command: fake.to_string_lossy().into_owned(),
                        args: vec![mode.into(), trace.to_string_lossy().into_owned()],
                        provider_kind: "claude".into(),
                        queue_capacity: 2,
                        notify_timeout_secs: 2,
                        provider_observation: None,
                        session_store_root: Some(root.clone()),
                        agent_name: Some(new.clone()),
                        neutral: None,
                    };
                    assert!(!options.args.join(" ").contains(secret));
                    Ok(Box::new(match id {
                        Some(id) => {
                            ClaudeStreamJsonTransport::spawn_resuming(options, &[], false, id)?
                        }
                        None => ClaudeStreamJsonTransport::spawn(options)?,
                    }))
                },
            );
            assert!(!root.join(&new).join(FALLBACK).exists());
            assert_eq!(attempts[0].as_deref(), Some("ancien"));
            if !allow {
                assert_eq!(result.err().unwrap().to_string(), MISSING);
                assert_eq!(attempts.len(), 1);
                assert!(!trace.exists());
                continue;
            }
            let (mut session, resumed) = result.unwrap();
            assert_eq!(resumed, Some(mode == "accord"));
            assert_eq!(attempts.len(), if mode == "accord" { 1 } else { 2 });
            let journal = root.join("journal");
            session.activate_journal(&journal, &new, None).unwrap();
            let mut message = bridget_core::BridgetMessage::new("parent", &new, "CONSIGNE-339");
            message.id = mission.clone();
            message.reply = true;
            session.deliver(&message).unwrap();
            let until = Instant::now() + Duration::from_secs(3);
            while !trace.exists() || fs::read_to_string(&trace).unwrap_or_default().is_empty() {
                assert!(Instant::now() < until);
                std::thread::sleep(Duration::from_millis(10));
            }
            session.stop();
            let sent = fs::read_to_string(&trace).unwrap();
            assert_eq!(sent.matches(secret).count(), usize::from(mode == "refus"));
            let prompt = sent.find("CONSIGNE-339").unwrap();
            assert!(sent.find(secret).is_none_or(|pos| pos < prompt));
            for entry in fs::read_dir(journal.join(&new)).unwrap() {
                assert!(
                    !fs::read_to_string(entry.unwrap().path())
                        .unwrap()
                        .contains(secret)
                );
            }
            assert_eq!(
                load(&root, &new, "claude_stream_json").as_deref(),
                Some(if mode == "accord" { "ancien" } else { "neuf" })
            );
            assert_eq!(
                load(&root, &source, "claude_stream_json").as_deref(),
                Some("ancien")
            );
        }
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
        collect(&root, now + 89 * 86400, &HashSet::new());
        assert_eq!(
            load(&root, &name, "codex_app_server").as_deref(),
            Some("fil")
        );
        collect(&root, now + 91 * 86400, &HashSet::from([name.as_str()]));
        assert!(dir.join(file).exists());
        collect(&root, now + 91 * 86400, &HashSet::new());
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
            "mission",
            "acp",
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
    fn revision339_marqueur_repli_symbolique_refuse_avant_spawn() {
        let root = std::env::temp_dir().join(format!("resume339-{}", uuid::Uuid::new_v4()));
        let child = uuid::Uuid::new_v4().to_string();
        let source = uuid::Uuid::new_v4().to_string();
        let launch = stage(&root, &child, &source, i64::MAX, None).unwrap();
        let dir = root.join(&child);
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("codex_provider_thread"), "fil").unwrap();
        fs::write(root.join("autre"), "1").unwrap();
        std::os::unix::fs::symlink(root.join("autre"), dir.join(USED_FALLBACK)).unwrap();
        let res = start(
            &root,
            &child,
            "test",
            "codex_app_server",
            Some(&launch),
            |_| panic!("marqueur suivi"),
        );
        assert_eq!(res.err().unwrap().to_string(), MISSING);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn revision4_acp_descendant_sans_stdout_interdit_le_repli() {
        use std::os::unix::process::CommandExt;
        use std::process::{Command, Stdio};
        // Le groupe de ce sous-test n'inclut ni cargo ni les autres tests.
        if std::env::var_os("BRIDGET_TEST_ACP_WRAPPER_GROUP").is_none() {
            let output = Command::new(std::env::current_exe().unwrap())
                .arg("revision4_acp_descendant_sans_stdout_interdit_le_repli")
                .env("BRIDGET_TEST_ACP_WRAPPER_GROUP", "1")
                .process_group(0)
                .output()
                .unwrap();
            assert!(output.status.success(), "{output:?}");
            return;
        }
        let root = std::env::temp_dir().join(child());
        let new = child();
        let source = child();
        let launch = stage(
            &root,
            &new,
            &source,
            i64::MAX,
            Some(&ResumeFallbackContext("privé".into())),
        )
        .unwrap();
        create_private_dir(&root.join(&source)).unwrap();
        write_private_file_atomic(&root.join(&source).join("acp_provider_session"), b"ancien")
            .unwrap();
        let mut survivor = Command::new("sleep")
            .arg("8")
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let mut attempts = Vec::new();
        let error = start(&root, &new, "mission", "acp", Some(&launch), |id| {
            attempts.push(id.map(str::to_owned));
            Err("session/load refusé".into())
        })
        .err()
        .unwrap();
        survivor.kill().unwrap();
        survivor.wait().unwrap();
        assert_eq!(attempts, [Some("ancien".to_owned())]);
        assert!(error.to_string().contains("descendants ACP"));
        assert!(!root.join(&new).join(USED_FALLBACK).exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn revision339_acp_aucun_repli_si_le_groupe_survit() {
        use bridget_transport::{
            AcpOptions, AcpTransport, acp::AcpSessionConfig, managed_session::StartupBudget,
        };
        let root = std::env::temp_dir().join(child());
        let new = child();
        let source = child();
        let launch = stage(
            &root,
            &new,
            &source,
            i64::MAX,
            Some(&ResumeFallbackContext("privé".into())),
        )
        .unwrap();
        create_private_dir(&root.join(&source)).unwrap();
        write_private_file_atomic(&root.join(source).join("acp_provider_session"), b"ancien")
            .unwrap();
        let mut calls = 0;
        let budget = StartupBudget::new(Duration::from_secs(1), None);
        let script = r#"
import signal, sys, time
signal.signal(signal.SIGTERM, signal.SIG_IGN)
signal.signal(signal.SIGINT, signal.SIG_IGN)
sys.stdin.readline()
print('{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentCapabilities":{"loadSession":false}}}', flush=True)
time.sleep(6)
"#;
        let result = budget.run(|| {
            start(&root, &new, "mission", "acp", Some(&launch), |id| {
                calls += 1;
                assert_eq!(id, Some("ancien"));
                let options = AcpOptions {
                    command: "python3".into(),
                    args: vec!["-c".into(), script.into()],
                    permissions: "deny".into(),
                    queue_capacity: 2,
                    notify_timeout_secs: 2,
                    provider_observation: None,
                };
                let config = AcpSessionConfig {
                    resume_session_id: id.map(str::to_string),
                    ..Default::default()
                };
                Ok(Box::new(AcpTransport::spawn_with_session_config(
                    options,
                    false,
                    &[],
                    vec![],
                    config,
                )?))
            })
        });
        assert_eq!(calls, 1);
        let mut error = result.err().unwrap();
        let Some(TransportError::StartUnconfirmed { owner, .. }) = error.downcast_mut() else {
            panic!("arrêt indûment confirmé : {error}");
        };
        let pid = owner.process_id();
        assert!(crate::managed_process::group_exists(pid).unwrap());
        // Un repli reste interdit. L'abandon final du lancement doit en
        // revanche fermer le groupe dont le wrapper est encore propriétaire.
        drop(error);
        assert!(!crate::managed_process::group_exists(pid).unwrap());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn revision339_refus_persistant_bloque_la_relance() {
        let root = std::env::temp_dir().join(child());
        let new = child();
        record_rejection(&root, &new).unwrap();
        assert_eq!(
            stage(&root, &new, &child(), i64::MAX, None).err(),
            Some(MISSING)
        );
        fs::remove_dir_all(root).unwrap();
    }
}
