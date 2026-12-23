//! Session 149 — E2E transport du refus can_use_tool (S149-33 branche c,
//! oracle G-P-08 côté transport). Le CLI Claude est remplacé par `/bin/sh` qui
//! parle le flux JSON : aucune mission fournisseur, aucun modèle. Chaque test
//! atteste le request_id exact, l'absence de succès silencieux et le refus
//! nommé `provider_permission_denied`.

use bridget_core::BridgetMessage;
use bridget_transport::managed_session::{ManagedEventKind, ManagedSession, ManagedTerminal};
use bridget_transport::transport::Transport;
use bridget_transport::{ClaudeStreamJsonOptions, ClaudeStreamJsonTransport};
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::time::{Duration, Instant};

fn message(id: &str) -> BridgetMessage {
    let mut message = BridgetMessage::new("bridget", "claude", "mission-149");
    message.id = id.to_string();
    message.reply = true;
    message
}

/// Fixture privée : script faux CLI 0600 dans un dossier 0700, fichier de
/// capture séparé. Le transport reçoit `["-c", script, "--", capture]`.
fn fixture(label: &str, body: &str) -> (ClaudeStreamJsonOptions, PathBuf) {
    let root = std::env::temp_dir().join(format!(
        "bridget-np149e-{}-{}-{}",
        label,
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    fs::create_dir_all(&root).unwrap();
    fs::set_permissions(&root, fs::Permissions::from_mode(0o700)).unwrap();
    let script = root.join("cli.sh");
    fs::write(&script, body).unwrap();
    fs::set_permissions(&script, fs::Permissions::from_mode(0o600)).unwrap();
    let capture = root.join("capture.jsonl");
    let options = ClaudeStreamJsonOptions {
        neutral: None,
        command: "/bin/sh".to_string(),
        args: vec![
            "-c".to_string(),
            fs::read_to_string(&script).unwrap(),
            "--".to_string(),
            capture.to_string_lossy().into_owned(),
        ],
        provider_kind: "claude".to_string(),
        queue_capacity: 4,
        notify_timeout_secs: 4,
        provider_observation: None,
        session_store_root: None,
        agent_name: None,
    };
    (options, capture)
}

fn attendre(
    transport: &ClaudeStreamJsonTransport,
    condition: impl Fn(&ManagedEventKind) -> bool,
) -> bool {
    let deadline = Instant::now() + Duration::from_secs(8);
    while Instant::now() < deadline {
        // Vérifier tout le lot, même si le refus précède une fin de tour parasite.
        let mut trouve = false;
        for event in transport.drain_events() {
            trouve |= condition(&event.kind);
        }
        if trouve {
            return true;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    false
}

fn verifier_refus(transport: &ClaudeStreamJsonTransport) {
    assert!(
        attendre(transport, |kind| match kind {
            ManagedEventKind::DeliveryRejected { message_id, reason } => {
                assert_eq!(message_id, "mission-149");
                assert_eq!(reason, "provider_permission_denied");
                true
            }
            ManagedEventKind::TurnFinished { .. } => panic!("tour refusé marqué terminé"),
            _ => false,
        }),
        "refus nommé attendu malgré le résultat « OK »"
    );
}

/// Le faux CLI demande un outil, reçoit le refus du transport, le copie tel
/// quel dans la capture, puis rend un résultat apparemment vertueux (« OK »).
const SCRIPT_DENY: &str = r#"IFS= read -r prompt || exit 1
printf '%s\n' '{"type":"control_request","request_id":"perm-149","request":{"subtype":"can_use_tool","tool_name":"Bash","input":{}}}'
IFS= read -r line || exit 1
printf '%s\n' "$line" > "$1"
printf '%s\n' '{"type":"assistant","message":{"id":"msg-149","role":"assistant","content":[{"type":"text","text":"OK"}]}}'
printf '%s\n' '{"type":"result","is_error":false,"terminal_reason":"completed"}'
"#;

#[test]
fn native149_can_use_tool_deny_est_correle_par_request_id_exact_et_refuse_la_remise() {
    let (options, capture) = fixture("deny", SCRIPT_DENY);
    let mut transport = ClaudeStreamJsonTransport::spawn(options).unwrap();
    transport.deliver(&message("mission-149")).unwrap();
    verifier_refus(&transport);
    // stop rejoint les deux fils. Aucun événement ne peut arriver après cette lecture.
    transport.stop();
    assert!(
        !transport
            .drain_events()
            .iter()
            .any(|event| matches!(event.kind, ManagedEventKind::TurnFinished { .. })),
        "aucun TurnFinished sur un tour refusé"
    );
    let trace: serde_json::Value = serde_json::from_slice(&fs::read(&capture).unwrap()).unwrap();
    assert_eq!(trace["type"], "control_response");
    assert_eq!(trace["response"]["request_id"], "perm-149");
    let decision = &trace["response"]["response"];
    assert_eq!(decision["behavior"], "deny");
    assert_eq!(decision["message"], "provider_permission_denied");
    let _ = fs::remove_dir_all(capture.parent().unwrap());
}

#[test]
fn native149_remise_positive_termine_le_tour_sans_refus() {
    let script = concat!(
        "while IFS= read -r line; do ",
        "printf '%s\\n' '{\"type\":\"assistant\",\"message\":{\"id\":\"msg-ok\",\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"OK\"}]}}'; ",
        "printf '%s\\n' '{\"type\":\"result\",\"is_error\":false,\"terminal_reason\":\"completed\",\"result\":\"OK\"}'; ",
        "done"
    );
    let (options, capture) = fixture("positif", script);
    let mut transport = ClaudeStreamJsonTransport::spawn(options).unwrap();
    transport.deliver(&message("mission-149")).unwrap();
    let mut refuse = false;
    let deadline = Instant::now() + Duration::from_secs(8);
    let mut termine = false;
    while Instant::now() < deadline && (!termine || refuse) {
        for event in transport.drain_events() {
            termine |= matches!(
                event.kind,
                ManagedEventKind::TurnFinished {
                    ref message,
                    terminal: ManagedTerminal::Completed,
                    ..
                } if message.id == "mission-149"
            );
            refuse |= matches!(event.kind, ManagedEventKind::DeliveryRejected { .. });
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    assert!(termine, "le tour positif doit finir en Completed");
    assert!(!refuse, "aucun refus nommé sans demande de permission");
    assert!(
        fs::read_to_string(&capture).unwrap_or_default().is_empty(),
        "aucune réponse de contrôle sans demande"
    );
    transport.stop();
    let _ = fs::remove_dir_all(capture.parent().unwrap());
}

/// Lot 171 : un outil refusé par Claude ou un hook ne fait plus échouer le
/// tour. Le compte rendu est remis, précédé du nombre de refus conservés.
#[test]
fn native149_result_avec_permission_denials_est_refuse_sans_trame() {
    let script = concat!(
        "while IFS= read -r line; do ",
        "printf '%s\\n' '{\"type\":\"result\",\"is_error\":false,\"terminal_reason\":\"completed\",",
        "\"permission_denials\":[{\"tool_name\":\"Bash\",\"request_id\":\"perm-149\"}]}'; ",
        "done"
    );
    let (options, capture) = fixture("denials", script);
    let mut transport = ClaudeStreamJsonTransport::spawn(options).unwrap();
    transport.deliver(&message("mission-149")).unwrap();
    assert!(
        attendre(&transport, |kind| matches!(
            kind,
            ManagedEventKind::TurnFinished {
                message,
                terminal: ManagedTerminal::Completed,
                response,
                ..
            } if message.id == "mission-149" && response.contains("1 appel(s) d'outil refusé(s)")
        )),
        "le tour terminé est remis avec la mention du refus"
    );
    transport.stop();
    assert!(
        fs::read_to_string(&capture).unwrap_or_default().is_empty(),
        "aucune trame de contrôle n'a été émise"
    );
    let _ = fs::remove_dir_all(capture.parent().unwrap());
}

#[test]
fn native149_control_request_sans_request_id_n_obtient_aucune_reponse() {
    // Le flux est ordonné. La trame suivant la demande invalide doit être
    // celle du prochain tour. Une réponse parasite serait capturée à sa place.
    let script = r#"IFS= read -r prompt || exit 1
printf '%s\n' '{"type":"control_request","request":{"subtype":"can_use_tool","tool_name":"Bash"}}'
printf '%s\n' '{"type":"result","is_error":false,"terminal_reason":"completed"}'
IFS= read -r line || exit 1
printf '%s\n' "$line" > "$1"
printf '%s\n' '{"type":"result","is_error":false,"terminal_reason":"completed","result":"OK"}'
"#;
    let (options, capture) = fixture("sans-id", script);
    let mut transport = ClaudeStreamJsonTransport::spawn(options).unwrap();
    transport.deliver(&message("mission-149")).unwrap();
    verifier_refus(&transport);
    transport.deliver(&message("suite-149")).unwrap();
    assert!(
        attendre(&transport, |kind| matches!(
            kind,
            ManagedEventKind::TurnFinished { message, terminal: ManagedTerminal::Completed, .. }
                if message.id == "suite-149"
        )),
        "le tour suivant doit réussir"
    );
    transport.stop();
    let trace: serde_json::Value = serde_json::from_slice(&fs::read(&capture).unwrap()).unwrap();
    assert_eq!(trace["type"], "user", "réponse parasite : {trace}");
    assert!(
        trace["message"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("suite-149")
    );
    let _ = fs::remove_dir_all(capture.parent().unwrap());
}

/// Régression revue r1 (F2) : le cwd fait partie du fait — à session et
/// politique identiques, un cwd mué incrémente la révision observée.
#[test]
fn native149_fait_claude_incremente_la_revision_quand_le_cwd_change() {
    let script = concat!(
        "printf '%s\\n' '{\"type\":\"system\",\"permissionMode\":\"default\",\"session_id\":\"s-149\",\"cwd\":\"/private/tmp/claude-149-a\",\"tools\":[\"Read\",\"Glob\"]}'\n",
        "line=\"\"\n",
        "IFS= read -r line\n",
        "printf '%s\\n' '{\"type\":\"system\",\"permissionMode\":\"default\",\"session_id\":\"s-149\",\"cwd\":\"/private/tmp/claude-149-b\",\"tools\":[\"Read\",\"Glob\"]}'\n",
        "sleep 6\n"
    );
    let (options, capture) = fixture("revision-cwd", script);
    let mut transport = ClaudeStreamJsonTransport::spawn(options).unwrap();
    let deadline = Instant::now() + Duration::from_secs(8);
    let mut revision_a = None;
    while Instant::now() < deadline {
        if let Some((session, _, revision, cwd)) = transport.provider_permissions()
            && session == "s-149"
            && cwd.as_deref() == Some("/private/tmp/claude-149-a")
        {
            revision_a = Some(revision);
            break;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    let revision_a = revision_a.unwrap_or_else(|| panic!("première observation manquante"));
    // La remise d'un tour fait avancer le flux : le second system event porte
    // le même mode, le même outillage et la même session, seul le cwd change.
    transport.deliver(&message("mission-149")).unwrap();
    let mut revision_b = None;
    let deadline = Instant::now() + Duration::from_secs(8);
    while Instant::now() < deadline {
        if let Some((session, _, revision, cwd)) = transport.provider_permissions()
            && session == "s-149"
            && cwd.as_deref() == Some("/private/tmp/claude-149-b")
        {
            revision_b = Some(revision);
            break;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    transport.stop();
    let revision_b =
        revision_b.unwrap_or_else(|| panic!("observation après mutation du cwd manquante"));
    assert_eq!(
        revision_b,
        revision_a + 1,
        "un cwd mué à politique identique doit incrémenter la révision d'une unité"
    );
    let _ = fs::remove_dir_all(capture.parent().unwrap());
}
