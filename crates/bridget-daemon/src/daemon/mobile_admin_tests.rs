use super::*;
#[test]
fn mobile177_bare_and_agent_connections_cannot_administer_devices() {
    let root = std::env::temp_dir().join(format!("bridget177-admin-{}", Uuid::new_v4()));
    use std::os::unix::fs::DirBuilderExt;
    std::fs::DirBuilder::new()
        .mode(0o700)
        .create(&root)
        .unwrap();
    let config = DaemonConfig {
        socket_path: root.join("s"),
        db_path: root.join("b.db"),
        log_path: root.join("log"),
        ..DaemonConfig::default()
    };
    let (tx, _) = mpsc::channel();
    let state = Arc::new(Mutex::new(DaemonState::new(&config, tx).unwrap()));
    let request = MobileAdministrationRequest::Configure {
        public_url: "https://bridget.example.net".into(),
        listen_addr: "127.0.0.1:9467".into(),
    };
    {
        let mut st = state.lock().unwrap();
        st.connection_roles
            .insert("agent".into(), ConnectionRole::Client);
        st.client_negotiations.insert(
            "agent".into(),
            NegotiatedClient {
                version: CLIENT_CONTRACT_VERSION,
                issuer_scope: crate::communication::issuer_scope("bridget-mobile-admin"),
                capabilities: vec![ClientCapability::MobileAdministrationV1],
            },
        );
        st.peer_uids
            .insert("agent".into(), bridget_transport::fsutil::effective_uid());
        st.conn_names
            .insert("agent".into(), Uuid::new_v4().to_string());
    }
    for id in ["bare", "agent"] {
        let response = handle(id, request.clone(), &state);
        assert!(
            matches!(response,DaemonToWrapper::MobileAdministrationResult {
                result:MobileAdministrationResult::Error {code}
            } if code=="human_principal_required")
        );
    }
    assert!(!root.join("mobile.json").exists());
    drop(state);
    let _ = std::fs::remove_dir_all(root);
}
#[test]
fn mobile177_admin_negotiates_on_real_unix_socket_and_rejects_unknown_fields() {
    use crate::communication::client::DaemonConnection;
    use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
    let root = std::env::temp_dir()
        .canonicalize()
        .unwrap()
        .join(format!("bridget177-wire-{}", Uuid::new_v4()));
    std::fs::DirBuilder::new()
        .mode(0o700)
        .create(&root)
        .unwrap();
    let config = DaemonConfig {
        socket_path: root.join("s"),
        db_path: root.join("b.db"),
        log_path: root.join("log"),
        ..DaemonConfig::default()
    };
    let (tx, _) = mpsc::channel();
    let state = Arc::new(Mutex::new(DaemonState::new(&config, tx).unwrap()));
    // Le lancement réel fixe umask 077 ; le test parallèle ne change pas l'umask global.
    for name in ["b.db", "b.db-shm", "b.db-wal"] {
        let path = root.join(name);
        if path.exists() {
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600)).unwrap();
        }
    }
    let listener = UnixListener::bind(&config.socket_path).unwrap();
    std::fs::set_permissions(&config.socket_path, std::fs::Permissions::from_mode(0o600)).unwrap();

    let shared = state.clone();
    let server = thread::spawn(move || {
        let (peer, _) = listener.accept().unwrap();
        handle_connection(peer, shared).unwrap();
    });
    let mut client = DaemonConnection::connect(&config.socket_path).unwrap();
    assert!(matches!(
        client
            .exchange(&WrapperToDaemon::RoleHandshake {
                role: ConnectionRole::Client
            })
            .unwrap(),
        DaemonToWrapper::RoleAccepted {
            role: ConnectionRole::Client
        }
    ));
    assert!(
        matches!(client.exchange(&WrapperToDaemon::ClientHello {contract_version:1,
            issuer_scope:crate::communication::issuer_scope("bridget-mobile-admin"),
            capabilities:vec![ClientCapability::MobileAdministrationV1]}).unwrap(),
            DaemonToWrapper::ClientWelcome {capabilities,..} if capabilities==[ClientCapability::MobileAdministrationV1])
    );
    let status = client
        .exchange(&WrapperToDaemon::MobileAdministration {
            request: MobileAdministrationRequest::Status,
        })
        .unwrap();
    assert!(matches!(
        status,
        DaemonToWrapper::MobileAdministrationResult {
            result: MobileAdministrationResult::Configuration {
                configured: false,
                ..
            }
        }
    ));
    assert!(!root.join("mobile-devices.db").exists());
    let applied = client
        .exchange(&WrapperToDaemon::MobileAdministration {
            request: MobileAdministrationRequest::Configure {
                public_url: "https://bridget.example.net".into(),
                listen_addr: "127.0.0.1:9467".into(),
            },
        })
        .unwrap();
    assert!(matches!(
        applied,
        DaemonToWrapper::MobileAdministrationResult {
            result: MobileAdministrationResult::Configuration {
                configured: true,
                ..
            }
        }
    ));
    assert_eq!(
        std::fs::metadata(root.join("mobile.json"))
            .unwrap()
            .permissions()
            .mode()
            & 0o777,
        0o600
    );
    assert!(
        serde_json::from_value::<MobileAdministrationRequest>(serde_json::json!({
            "action":"pair","scope":{},"actor":"human"
        }))
        .is_err()
    );
    drop(client);
    server.join().unwrap();
    drop(state);
    std::fs::remove_dir_all(root).unwrap();
}
#[test]
fn updates179_human_activation_blocks_delivery_and_sql_unknown_is_closed() {
    use bridget_transport::protocol::{
        IdentityCredential, MobileOperation, MobileOperationRequest, UpdateRequest as Q,
    };
    let root = std::env::temp_dir().join(format!("bridget179-gate-{}", Uuid::new_v4()));
    crate::environment::ensure_private_directory(&root).unwrap();
    let config = DaemonConfig {
        socket_path: root.join("s"),
        db_path: root.join("b.db"),
        log_path: root.join("log"),
        ..DaemonConfig::default()
    };
    let (tx, _) = mpsc::channel();
    let state = Arc::new(Mutex::new(DaemonState::new(&config, tx).unwrap()));
    {
        let mut st = state.lock().unwrap();
        st.connection_roles
            .insert("human".into(), ConnectionRole::Client);
        st.peer_uids
            .insert("human".into(), bridget_transport::fsutil::effective_uid());
        st.client_negotiations.insert(
            "human".into(),
            NegotiatedClient {
                version: CLIENT_CONTRACT_VERSION,
                issuer_scope: crate::communication::issuer_scope("bridget-mobile-admin"),
                capabilities: vec![ClientCapability::MobileAdministrationV1],
            },
        );
    }
    let token = Uuid::new_v4().to_string();
    let prepare = || MobileAdministrationRequest::Updates {
        request: Q::Prepare {
            token: token.clone(),
        },
    };
    assert!(
        matches!(handle("agent",prepare(),&state),DaemonToWrapper::MobileAdministrationResult{result:MobileAdministrationResult::Error{code}} if code=="human_principal_required")
    );
    assert!(
        matches!(handle("human",prepare(),&state),DaemonToWrapper::MobileAdministrationResult{result:MobileAdministrationResult::Updates{value}} if value["status"]=="ok")
    );
    let delivery = || WrapperToDaemon::MobileOperation {
        request: MobileOperationRequest {
            credential: IdentityCredential::new("invalid".into()),
            operation: MobileOperation::Questions {
                after: None,
                limit: 10,
            },
        },
    };
    assert!(matches!(
        handle_wrapper_message("other", delivery(), &state),
        Some(DaemonToWrapper::UpdateInProgress)
    ));
    assert!(matches!(
        handle(
            "human",
            MobileAdministrationRequest::Updates {
                request: Q::Finish { token }
            },
            &state
        ),
        DaemonToWrapper::MobileAdministrationResult {
            result: MobileAdministrationResult::Updates { .. }
        }
    ));
    assert!(!matches!(
        handle_wrapper_message("other", delivery(), &state),
        Some(DaemonToWrapper::UpdateInProgress)
    ));
    state
        .lock()
        .unwrap()
        .store
        .connection()
        .execute_batch("DROP TABLE auto_admission_receipts")
        .unwrap();
    assert!(
        matches!(handle("human",MobileAdministrationRequest::Updates{request:Q::Prepare{token:Uuid::new_v4().to_string()}},&state),DaemonToWrapper::MobileAdministrationResult{result:MobileAdministrationResult::Error{code}} if code=="update_activity_unknown")
    );
    assert!(
        matches!(handle("human",MobileAdministrationRequest::Updates{request:Q::Status},&state),
        DaemonToWrapper::MobileAdministrationResult{result:MobileAdministrationResult::Updates{value}}
            if value["activation"]["status"]=="unknown" && value["activation"]["code"]=="update_activity_unknown")
    );
    drop(state);
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn spec600_activation_blockers_ignore_retired_machines_and_unprepared_start_failures() {
    let known: std::collections::HashSet<&str> =
        ["cartae", "ksstore", "monordinateur"].into_iter().collect();
    let make_task =
        |tid: &str, state: &str, machine: Option<&str>, prepared: bool, err: Option<&str>| {
            let mut t = crate::delegation::lineage_test_task(
                tid, "owner-1", "inst-1", "inst-1", "child-1", None, state, 100,
            );
            t.cleanup_done = false;
            t.remote_prepared = prepared;
            t.error = err.map(str::to_owned);
            t.remote_placement = machine.map(|m| bridget_transport::protocol::RemotePlacement {
                machine_id: m.into(),
                worker_id: format!("worker-{m}"),
                provisioning_revision: 1,
                project_id: "proj-1".into(),
                mapping_revision: 1,
                origin_host: "monordinateur".into(),
                origin_cwd: "/tmp/repo".into(),
                source_root_identity: "/tmp/mirror.git".into(),
                relative_cwd: ".".into(),
                execution_cwd: "/tmp/wt".into(),
                base_commit: None,
                definition_digest: "def".into(),
                permission_digest: "perm".into(),
            });
            t
        };

    // 1) Machine retiree du parc (sysle2) -> ignoree meme si non terminale.
    let retired = make_task(
        "214f8726-12e1-4b21-91bd-17fc0b18cbe2",
        "starting",
        Some("sysle2"),
        true,
        Some("remote_start_failed:remote_start:WorkerUnavailable"),
    );
    assert_eq!(
        task_blocks_activation(&retired, "cartae", &known),
        ("retired_machine", false)
    );

    // 2) Echec avant preparation distante (remote_prepared=false) -> ignore.
    let unprepared = make_task(
        "74e2de18-385d-41f3-bab3-dff44aeab98f",
        "cancelled",
        Some("cartae"),
        false,
        Some("remote_start_failed:remote_commit_view_prepare:resource_limit:cause=unknown"),
    );
    assert_eq!(
        task_blocks_activation(&unprepared, "cartae", &known),
        ("unprepared_remote_start_failed", false)
    );

    // 3) Vraie tache active sur machine connue -> continue de bloquer.
    let active = make_task(
        "2299d39d-ff4e-451c-b505-aaa994a5f8c6",
        "working",
        Some("monordinateur"),
        true,
        None,
    );
    assert_eq!(
        task_blocks_activation(&active, "cartae", &known),
        ("active_or_unconfirmed", true)
    );

    // 4) Echec distant apres preparation (remote_prepared=true) sur machine active -> continue de bloquer.
    let prepared_fail = make_task(
        "9670e641-c7c0-4aab-afff-944281c2a4ca",
        "cancelled",
        Some("cartae"),
        true,
        Some("remote_start_failed:remote_spawn_not_new"),
    );
    assert_eq!(
        task_blocks_activation(&prepared_fail, "cartae", &known),
        ("active_or_unconfirmed", true)
    );
}
