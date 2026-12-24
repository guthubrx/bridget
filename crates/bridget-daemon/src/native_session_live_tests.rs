//! Qualification volontaire dans un processus de test dédié. Deux tours
//! payants au maximum, aucun serveur Bridget, aucun identifiant préexistant.
use super::{CheckedContract, ProviderObservation, ProviderOperation, program_digest};
use bridget_core::BridgetMessage;
use bridget_transport::acp::AcpSessionConfig;
use bridget_transport::codex_app_server::CodexThreadBootstrap;
use bridget_transport::managed_session::ResumeConfirmation;
use bridget_transport::{
    AcpOptions, AcpTransport, ClaudeStreamJsonOptions, ClaudeStreamJsonTransport,
    CodexAppServerOptions, CodexAppServerTransport, ManagedEventKind, ManagedSession,
    ManagedTerminal, TransportError,
};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};
use uuid::Uuid;

struct Scratch(PathBuf, PathBuf);

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::env::set_current_dir(&self.0);
        let _ = fs::remove_dir_all(&self.1);
    }
}

fn codex_observation(program: &str, root: &Path) -> ProviderObservation {
    let dir = root.join("schemas");
    let status = Command::new(program)
        .args(["app-server", "generate-json-schema", "--out"])
        .arg(&dir)
        .output()
        .unwrap();
    assert!(status.status.success());
    let digest = program_digest(Path::new(program)).unwrap();
    let proof = CheckedContract::from_schemas(&dir, program, &digest).unwrap();
    assert!(proof.is_compatible() && proof.operations.contains(&ProviderOperation::Resume));
    let version = Command::new(program).arg("--version").output().unwrap();
    ProviderObservation {
        binary_path: program.into(),
        binary_digest: digest,
        binary_version: String::from_utf8(version.stdout).unwrap().trim().into(),
        contract_version: proof.contract,
        operations: proof.operations,
    }
}

fn turn(session: &mut dyn ManagedSession, prompt: &str) -> String {
    let mut message = BridgetMessage::new("parent", "test", prompt);
    message.reply = true;
    session.deliver(&message).unwrap();
    let deadline = Instant::now() + Duration::from_secs(60);
    while Instant::now() < deadline {
        for event in session.drain_events() {
            match event.kind {
                ManagedEventKind::TurnFinished {
                    terminal, response, ..
                } => {
                    assert_eq!(terminal, ManagedTerminal::Completed, "échec de tour");
                    return response;
                }
                ManagedEventKind::DeliveryRejected { reason, .. } => {
                    let cause = reason
                        .split_whitespace()
                        .take(12)
                        .filter(|word| !word.contains('@'))
                        .collect::<Vec<_>>()
                        .join(" ");
                    panic!("consigne refusée, cause {cause}")
                }
                _ => {}
            }
        }
        assert!(session.is_alive(), "processus terminé");
        std::thread::sleep(Duration::from_millis(25));
    }
    panic!("tour non terminé en 60 secondes")
}

#[test]
#[ignore = "moteur réel, deux tours facturables, exécuter seul avec BRIDGET_RESUME_REAL"]
fn resume339_moteur_reel() {
    let engine =
        std::env::var("BRIDGET_RESUME_REAL").expect("choisir claude, codex, cursor ou agy");
    let bin = match engine.as_str() {
        "cursor" => "cursor-agent",
        "claude" | "codex" | "agy" => &engine,
        _ => panic!("moteur inconnu"),
    };
    let executable = PathBuf::from(std::env::var_os("HOME").unwrap())
        .join(".local/bin")
        .join(bin)
        .canonicalize()
        .unwrap();
    let program = executable.to_str().unwrap();
    let root = std::env::temp_dir().join(format!("bridget-live-{}", Uuid::new_v4()));
    use std::os::unix::fs::DirBuilderExt;
    fs::DirBuilder::new().mode(0o700).create(&root).unwrap();
    let _scratch = Scratch(std::env::current_dir().unwrap(), root.clone());
    let project = root.join("project");
    fs::create_dir(&project).unwrap();
    std::env::set_current_dir(project).unwrap();
    let observation = (engine == "codex").then(|| codex_observation(program, &root));
    let launch = |id: Option<&str>| -> Result<Box<dyn ManagedSession>, TransportError> {
        let child = Uuid::new_v4().to_string();
        Ok(match engine.as_str() {
            "claude" => {
                let opts = ClaudeStreamJsonOptions {
                    command: program.into(),
                    args: ["--model", "haiku", "--tools", "", "--strict-mcp-config"]
                        .map(String::from)
                        .to_vec(),
                    provider_kind: "claude".into(),
                    queue_capacity: 2,
                    notify_timeout_secs: 15,
                    provider_observation: None,
                    neutral: None,
                    session_store_root: Some(root.join("sessions")),
                    agent_name: Some(child),
                };
                Box::new(match id {
                    Some(id) => ClaudeStreamJsonTransport::spawn_resuming(opts, &[], false, id)?,
                    None => ClaudeStreamJsonTransport::spawn_with_environment(opts, &[], false)?,
                })
            }
            "codex" => {
                let opts = CodexAppServerOptions {
                    command: program.into(),
                    args: [
                        "-c",
                        "sandbox_mode=\"read-only\"",
                        "-c",
                        "approval_policy=\"never\"",
                        "-c",
                        "model_reasoning_effort=\"low\"",
                        "-c",
                        "mcp_servers={}",
                        "app-server",
                    ]
                    .map(String::from)
                    .to_vec(),
                    model: Some("gpt-6-luna".into()),
                    queue_capacity: 2,
                    notify_timeout_secs: 15,
                    permissions: "deny".into(),
                    child_requests: false,
                    provider_observation: observation.clone(),
                    dynamic_tool_handler: None,
                    thread_bootstrap: id.map_or(CodexThreadBootstrap::Start, |id| {
                        CodexThreadBootstrap::Resume {
                            thread_id: id.to_owned(),
                        }
                    }),
                };
                Box::new(if id.is_some() {
                    CodexAppServerTransport::spawn_repair_with_environment(opts, &[], false)?
                } else {
                    CodexAppServerTransport::spawn_with_environment(opts, &[], false)?
                })
            }
            _ => {
                let cursor = engine == "cursor";
                Box::new(AcpTransport::spawn_with_session_config(
                    AcpOptions {
                        command: program.into(),
                        // Le test a créé lui-même ce dossier vide et privé.
                        args: if cursor {
                            vec!["--trust".into(), "acp".into()]
                        } else {
                            vec!["acp".into()]
                        },
                        queue_capacity: 2,
                        permissions: "deny".into(),
                        notify_timeout_secs: 15,
                        provider_observation: None,
                    },
                    false,
                    &[("PWD".into(), root.join("project").into_os_string())],
                    Vec::new(),
                    AcpSessionConfig {
                        resume_session_id: id.map(str::to_owned),
                        auth_method_id: Some(
                            if cursor {
                                "cursor_login"
                            } else {
                                "oauth-personal"
                            }
                            .into(),
                        ),
                        client_info: (!cursor).then(|| ("zed".into(), "0.0.0".into())),
                        session_mode: cursor.then(|| "plan".into()),
                        ..Default::default()
                    },
                )?)
            }
        })
    };
    let open = |id: Option<&str>| {
        if id.is_some() {
            bridget_transport::managed_session::StartupBudget::new(Duration::from_secs(20), None)
                .run(|| launch(id))
        } else {
            launch(id)
        }
    };
    let reject_unknown = || {
        let missing = Uuid::new_v4().to_string();
        let start = Instant::now();
        match open(Some(&missing)) {
            Err(TransportError::DeliveryFailed(reason)) => {
                let code = match engine.as_str() {
                    "claude" if reason == "resume_session_missing" => reason,
                    "codex"
                        if reason.starts_with("thread/resume:") && reason.contains("-32600") =>
                    {
                        "thread/resume -32600".into()
                    }
                    "cursor" | "agy" => {
                        let rpc: serde_json::Value =
                            serde_json::from_str(&reason).expect("refus ACP non corrélé");
                        let text = reason.to_ascii_lowercase();
                        assert!(
                            text.contains("not found")
                                || text.contains("does not exist")
                                || text.contains("unknown session"),
                            "refus ACP non confirmé, code {}",
                            rpc["code"]
                        );
                        format!("session/load {}", rpc["code"])
                    }
                    _ => panic!("refus inattendu"),
                };
                eprintln!(
                    "réel {engine} : session inexistante refusée en {:?} ({code})",
                    start.elapsed()
                );
            }
            Err(error) => panic!("autre erreur : {error}"),
            Ok(transport) => {
                transport.stop();
                panic!("session inconnue acceptée")
            }
        }
    };
    if std::env::var("BRIDGET_RESUME_MISSING_ONLY").as_deref() == Ok("1") {
        reject_unknown();
        return;
    }
    let word = format!(
        "LILAS{}",
        Uuid::new_v4().simple().to_string()[..8].to_uppercase()
    );
    let mut initial = open(None).unwrap();
    if matches!(engine.as_str(), "cursor" | "agy") {
        eprintln!(
            "réel {engine} : loadSession = {}",
            initial.durable_session_id().is_some()
        );
    }
    let answer = turn(
        initial.as_mut(),
        &format!(
            "Sans outil, mémorise uniquement pour cette conversation le mot {word}. Réponds uniquement OK."
        ),
    );
    assert!(answer.trim().to_uppercase().contains("OK"));
    let id = initial.durable_session_id();
    initial.stop();
    assert!(!initial.is_alive());
    drop(initial);
    eprintln!(
        "réel {engine} : apprentissage OK, processus arrêté, identifiant réutilisable = {}",
        id.is_some()
    );
    if let Some(id) = &id {
        let start = Instant::now();
        let mut next = open(Some(id)).unwrap();
        eprintln!(
            "réel {engine} : démarrage en {:?}, attente de system/init = {}",
            start.elapsed(),
            next.resume_confirmation() == Some(ResumeConfirmation::Pending)
        );
        let reply = turn(
            next.as_mut(),
            "Sans outil, redonne uniquement le mot mémorisé au tour précédent.",
        );
        assert_eq!(next.durable_session_id().as_ref(), Some(id));
        if engine == "claude" {
            assert_eq!(
                next.resume_confirmation(),
                Some(ResumeConfirmation::Confirmed)
            );
        }
        next.stop();
        assert!(!next.is_alive());
        drop(next);
        assert!(reply.contains(&word), "mot non retrouvé");
        eprintln!("réel {engine} : mot {word} retrouvé, identifiant inchangé, processus arrêté");
    }
    reject_unknown();
    assert!(
        id.is_some(),
        "loadSession non annoncé ou session non enregistrée"
    );
}
