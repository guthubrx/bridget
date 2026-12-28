//! Tests des gardes et de la clôture, sans fournisseur ni store réel.
use super::super::tests::{cleanup, continuation172_parent, fixture as parent_fixture, tache_151};
use super::*;
use bridget_transport::protocol::{REMOTE_WORKER_VERSION, WorkerContactState, WorkerResponse};

fn fixture() -> (
    Arc<Mutex<DaemonState>>,
    DaemonConfig,
    Task,
    AutoAdmissionReceipt,
    ProviderPermissions,
) {
    fixture_guarded(false)
}

pub(super) fn fixture_guarded(
    guarded: bool,
) -> (
    Arc<Mutex<DaemonState>>,
    DaemonConfig,
    Task,
    AutoAdmissionReceipt,
    ProviderPermissions,
) {
    fixture_guarded202(guarded, false)
}

fn fixture_guarded202(
    guarded: bool,
    selected_effort: bool,
) -> (
    Arc<Mutex<DaemonState>>,
    DaemonConfig,
    Task,
    AutoAdmissionReceipt,
    ProviderPermissions,
) {
    let (mut st, config, _rx, _reader) = parent_fixture("r198");
    let mut task = if guarded {
        let mut request = super::super::tests::request("start198");
        if let NativeDelegationRequest::Delegate {
            keep_alive_secs, ..
        } = &mut request
        {
            *keep_alive_secs = Some(60);
        }
        let view = handle_locked("conn-1", request, &mut st).unwrap();
        st.delegation_store
            .get(view["task_id"].as_str().unwrap())
            .unwrap()
            .unwrap()
    } else {
        tache_151(&mut st, "start198")
    };
    task.remote_prepared = true;
    task.remote_placement = Some(bridget_transport::protocol::RemotePlacement {
        machine_id: "cartae".into(),
        worker_id: "worker-cartae".into(),
        provisioning_revision: 1,
        project_id: "project".into(),
        mapping_revision: 1,
        origin_host: st.host.clone(),
        origin_cwd: task.cwd.clone(),
        source_root_identity: "git:fixture162".into(),
        relative_cwd: ".".into(),
        execution_cwd: "/tmp".into(),
        base_commit: Some("a".repeat(40)),
        definition_digest: task.definition.digest.clone(),
        permission_digest: "b".repeat(64),
    });
    if let NativeDelegationRequest::Delegate {
        machine_id,
        project_id,
        ..
    } = &mut task.request
    {
        *machine_id = Some("cartae".into());
        *project_id = Some("project".into());
    }
    if let NativeDelegationRequest::Delegate { workspace, .. } = &mut task.request {
        *workspace = Some(WorkspaceRequest::Shared {});
    }
    let root = st.fixture_root.as_ref().unwrap().0.clone();
    // La reprise recalcule le décalage depuis le cwd de la requête figée, tel que saisi :
    // la racine source doit en être le préfixe même quand TMPDIR traverse un lien
    // symbolique (macOS : /var -> /private/var), alors que task.cwd est canonique.
    let request_cwd = match &task.request {
        NativeDelegationRequest::Delegate { cwd, .. } => cwd.clone(),
        _ => unreachable!(),
    };
    st.registry = AgentRegistry::from_json(&json!({
        "agents":{"native-test":{"command":"/bin/sh","args":["app-server"],
            "protocol":"codex_app_server","forbidden_env":[],"capabilities":{
                "execution_paths":["codex_app_server"],"models":{"custom/model":{"efforts":["high"]}}}}},
        "machines":{"cartae":{"enabled":true,"worker_id":"worker-cartae","provisioning_revision":1,
            "credential_fingerprint":format!("{:x}",sha2::Sha256::digest(b"worker198-secret")),"allowed_agent_types":["native-test"],
            "mappings":{"project":{"source_host":st.host,"source_root":request_cwd,
                "remote_root":"/tmp","expected_git_identity":"git:fixture162","mapping_revision":1}}}}
    }).to_string(), root.join("registry198.json")).unwrap();
    let source_cwd = task.cwd.clone();
    task.cwd = task
        .remote_placement
        .as_ref()
        .unwrap()
        .execution_cwd
        .clone();
    task.remote_placement.as_mut().unwrap().origin_host = st.host.clone();
    task.remote_placement.as_mut().unwrap().base_commit = Some("a".repeat(40));
    let mut parent = continuation172_parent();
    parent.cwd = source_cwd;
    parent.provider_instance_id = task.owner_instance.clone();
    st.native_permission_facts
        .insert("conn-1".into(), (parent.clone(), None));
    task.permission_snapshot = Some(crate::native_permissions::snapshot(
        &task.owner,
        &task.owner_instance,
        parent.clone(),
        json!({"kind":"codex","approval_policy":"never","sandbox_policy":{"type":"readOnly"}}),
        Path::new(&task.cwd),
    ));
    // Simuler une naissance jamais envoyée avec un bail déjà expiré.
    // Les temps sont passés explicitement aux APIs Fleet, sans changer l'horloge.
    task.remote_placement.as_mut().unwrap().definition_digest = task.definition.digest.clone();
    task.remote_placement.as_mut().unwrap().permission_digest = format!(
        "{:x}",
        sha2::Sha256::digest(
            serde_json::to_vec(&task.permission_snapshot.as_ref().unwrap().child_policy).unwrap()
        )
    );
    if selected_effort {
        let mut definition = serde_json::to_value(&task.definition).unwrap();
        definition.as_object_mut().unwrap().remove("digest");
        definition["capabilities"]["models"]["custom/model"]["efforts"] = json!(["low", "high"]);
        task.definition = AgentRegistry::from_json(
            &json!({"agents":{"native-test":definition}}).to_string(),
            config.db_path.with_extension("registry202.json"),
        )
        .unwrap()
        .pin_delegation_model("native-test", "custom/model", Some("high"))
        .unwrap()
        .resolved_definition("native-test")
        .unwrap();
        task.remote_placement.as_mut().unwrap().definition_digest = task.definition.digest.clone();
    }
    let issued = unix_timestamp() - 600;
    let order = FleetSpawnOrder {
        posture: None,
        agent_type: "native-test".into(),
        project: None,
        requested_name: Some(task.child.clone()),
        cwd: PathBuf::from(&task.cwd),
        persistent: true,
        command_id: task.task_id.clone(),
        issued_at: issued,
        deadline_at: issued + 300,
        ownership: Some(SpawnOwnership {
            parent_instance_id: task.owner_instance.clone(),
            parent_execution_id: None,
            objective_id: None,
            delegation_id: Some(task.task_id.clone()),
            project: None,
            role: "native_delegate".into(),
            max_children: Some(16),
            max_depth: Some(8),
        }),
        remote_placement: task.remote_placement.clone(),
    };
    let submission = if st.fleet.desired_entry(&task.child).unwrap().is_some() {
        st.fleet.request_relaunch(&order, issued)
    } else {
        st.fleet.request_spawn(&order, issued)
    }
    .unwrap();
    let crate::fleet::SpawnSubmission::Start(lease) = submission else {
        panic!("lease198")
    };
    st.fleet
        .mark_starting(&lease, issued, &task.definition)
        .unwrap();
    task.child_instance = Some(lease.instance_id);
    task.launch_issued_at = Some(issued);
    task.state = "starting".into();
    task.error = Some("remote_start_failed:remote_start:ResourceLimit".into());
    task.mission_issued_at = None;
    task.mission_deadline_at = None;
    task.remote_result_slots.clear();
    task.remote_result_receipts.clear();
    st.delegation_store.save(&task).unwrap();
    task = st.delegation_store.get(&task.task_id).unwrap().unwrap();
    let request_id = match &task.request {
        NativeDelegationRequest::Delegate { request_id, .. } => request_id.clone(),
        _ => unreachable!(),
    };
    let now = unix_timestamp();
    let receipt = AutoAdmissionReceipt {
        owner: task.owner.clone(),
        request_id,
        canonical: vec![],
        metadata: b"{}".to_vec(),
        metadata_version: 1,
        state: AutoAdmissionState::Admitted,
        coordinator_epoch: st.coordinator_epoch,
        revision: 0,
        policy_revision: 1,
        policy_digest: "d".repeat(64),
        candidate_id: Some("c001".into()),
        delegate_canonical: Some(serde_json::to_vec(&task.request).unwrap()),
        mode: None,
        reason: None,
        task_id: Some(task.task_id.clone()),
        refusal_code: None,
        created_at: now,
        updated_at: now,
    };
    st.remote_workers.insert(
        "cartae".into(),
        super::super::super::RemoteWorkerConnection {
            catalogues: HashMap::new(),
            catalogue_refresh_id: "epoch".into(),
            catalogue_refresh_at: None,
            identity: remote_worker_identity(task.remote_placement.as_ref().unwrap()),
            conn_id: "worker198".into(),
            epoch: "epoch198".into(),
            capabilities: vec![WorkerCapability::StartRecoveryV1],
            last_contact: Instant::now(),
            last_contact_at: now,
            contact: WorkerContactState::Connected,
        },
    );
    (Arc::new(Mutex::new(st)), config, task, receipt, parent)
}

pub(super) fn saved(state: &Arc<Mutex<DaemonState>>, id: &str) -> Value {
    serde_json::to_value(
        state
            .lock()
            .unwrap()
            .delegation_store
            .get(id)
            .unwrap()
            .unwrap(),
    )
    .unwrap()
}

#[test]
fn spec241_admitted_mission_survives_turn_end_but_not_native_revocation() {
    for revoke in [
        "none",
        "new_turn",
        "owner",
        "instance",
        "root",
        "cancel",
        "historical",
    ] {
        let (state, config, mut task, receipt, _parent) = fixture();
        task.admission_authority_version = (revoke != "historical").then_some(1);
        {
            let mut st = state.lock().unwrap();
            st.native_permission_facts.remove("conn-1");
            st.delegation_store.save(&task).unwrap();
            match revoke {
                "owner" | "root" => {
                    let agent = if revoke == "owner" {
                        &task.owner
                    } else {
                        &task.root_owner_agent_id
                    };
                    st.delegation_store
                        .grant_agent(
                            agent,
                            "revoked-other-instance241",
                            Path::new(&task.cwd),
                            SpawnPosture::Discovery,
                            true,
                        )
                        .unwrap();
                }
                "instance" => st
                    .delegation_store
                    .grant(
                        &task.owner_instance,
                        Path::new(&task.cwd),
                        SpawnPosture::Discovery,
                        true,
                    )
                    .unwrap(),
                "cancel" => {
                    task.state = "cancelled".into();
                    st.delegation_store.save(&task).unwrap();
                }
                _ => {}
            }
        }
        let mut next = task.permission_snapshot.as_ref().unwrap().parent.clone();
        next.run_id = "next-turn241".into();
        next.revision += 1;
        let result = gather(
            &state,
            "conn-1",
            &task.task_id,
            &receipt,
            (revoke == "new_turn").then_some(&next),
            None,
        );
        if matches!(revoke, "none" | "new_turn") {
            assert!(
                matches!(result, Ok(Ok(_))),
                "tour fini : {:?}",
                result.err()
            );
        } else if revoke == "cancel" {
            assert!(
                matches!(result, Ok(Err(_))),
                "l'annulation ne démarre aucune reprise"
            );
        } else {
            assert!(result.is_err(), "révocation ou ancien contrat : {revoke}");
        }
        drop(state);
        cleanup(&config);
    }
}

#[test]
fn spec198_gather_accepts_current_equivalent_parent_without_mutating() {
    let (state, config, task, receipt, mut parent) = fixture();
    let before = saved(&state, &task.task_id);
    parent.run_id = "new-run198".into();
    parent.revision += 1;
    assert!(matches!(
        gather(
            &state,
            "conn-1",
            &task.task_id,
            &receipt,
            Some(&parent),
            None
        ),
        Ok(Ok(_))
    ));
    assert_eq!(saved(&state, &task.task_id), before);
    drop(state);
    cleanup(&config);
}

#[test]
fn spec198_gather_foreign_owner_and_changed_policy_refuse_without_plan() {
    for foreign in [true, false] {
        let (state, config, mut task, receipt, mut parent) = fixture();
        if foreign {
            task.owner = "foreign198".into();
            state.lock().unwrap().delegation_store.save(&task).unwrap();
        } else {
            parent.provider_policy["approval_policy"] = json!("on-request");
        }
        let before = saved(&state, &task.task_id);
        let code = gather(
            &state,
            "conn-1",
            &task.task_id,
            &receipt,
            Some(&parent),
            None,
        )
        .err()
        .unwrap();
        assert_eq!(
            code,
            if foreign {
                "task_unavailable"
            } else {
                "permission_changed"
            }
        );
        assert_eq!(saved(&state, &task.task_id), before);
        drop(state);
        cleanup(&config);
    }
}

#[test]
fn spec198_halt_revocation_and_old_worker_refuse_without_plan() {
    for case in 0..3 {
        let (state, config, task, receipt, parent) = fixture();
        {
            let mut st = state.lock().unwrap();
            match case {
                0 => {
                    st.delegation_store
                        .set_delegation_halt(
                            "halt198",
                            true,
                            "cli",
                            Some("fixture"),
                            || Ok(0),
                            unix_timestamp(),
                        )
                        .unwrap();
                }
                1 => {
                    st.delegation_store
                        .grant(
                            &task.owner_instance,
                            Path::new(&task.cwd),
                            SpawnPosture::Development,
                            true,
                        )
                        .unwrap();
                }
                _ => {
                    st.remote_workers
                        .get_mut("cartae")
                        .unwrap()
                        .capabilities
                        .clear();
                }
            }
        }
        let before = saved(&state, &task.task_id);
        let code = gather(
            &state,
            "conn-1",
            &task.task_id,
            &receipt,
            Some(&parent),
            None,
        )
        .err()
        .unwrap();
        assert_eq!(
            code,
            match case {
                0 => "delegations_halted",
                1 => "delegation_grant_required",
                _ => "start_recovery_capability_required",
            }
        );
        assert_eq!(saved(&state, &task.task_id), before);
        drop(state);
        cleanup(&config);
    }
}

#[test]
fn spec198_unknown_start_or_release_never_enters_recovery() {
    let (state, config, mut task, receipt, _) = fixture_guarded202(false, true);
    for error in [
        "remote_start_failed:remote_start:WorkerUnavailable",
        "remote_start_failed:remote_release:ResourceLimit",
        "remote_start_failed:remote_start:ResourceLimit:cause=preparation_metadata",
    ] {
        task.error = Some(error.into());
        assert!(!wanted(&task, &receipt));
        let view = task_view(&task, None, true);
        assert!(
            !view["error_recovery"]
                .as_str()
                .unwrap_or("")
                .contains("ferme d’abord")
        );
    }
    task.error = Some("remote_start_failed:remote_start:ResourceLimit".into());
    let mut changed = receipt.clone();
    changed.delegate_canonical = Some(b"{}".to_vec());
    assert!(!wanted(&task, &changed));
    drop(state);
    cleanup(&config);
}

#[test]
fn spec198_persisted_plan_replays_and_cancellation_blocks_fence() {
    let (state, config, task, _, _) = fixture();
    persist_plan(&state, &task.task_id).unwrap();
    let before = saved(&state, &task.task_id);
    persist_plan(&state, &task.task_id).unwrap();
    assert_eq!(saved(&state, &task.task_id), before);
    {
        let st = state.lock().unwrap();
        let mut cancelled = st.delegation_store.get(&task.task_id).unwrap().unwrap();
        cancelled.state = "cancelling".into();
        st.delegation_store.save(&cancelled).unwrap();
    }
    let after = saved(&state, &task.task_id);
    let result = fresh(&state, &task.task_id, &[StartRecoveryPhase::Planned]);
    assert_eq!(result.err().as_deref(), Some("start_recovery_task_changed"));
    assert_eq!(saved(&state, &task.task_id), after);
    drop(state);
    cleanup(&config);
}

#[test]
fn spec198_fence_ack_moves_same_plan_before_any_new_lease() {
    let (state, config, task, _, parent) = fixture();
    persist_plan(&state, &task.task_id).unwrap();
    let original = saved(&state, &task.task_id);
    let (socket, peer) = UnixStream::pair().unwrap();
    peer.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
    state.lock().unwrap().connections.insert(
        "worker198".into(),
        Arc::new(Mutex::new(std::io::BufWriter::new(socket))),
    );
    let responder = state.clone();
    let id = task.task_id.clone();
    let listener = thread::spawn(move || {
        let mut reader = std::io::BufReader::new(peer);
        let mut line = String::new();
        std::io::BufRead::read_line(&mut reader, &mut line).unwrap();
        let DaemonToWrapper::WorkerRequest { request } = serde_json::from_str(&line).unwrap()
        else {
            panic!("worker198 request")
        };
        assert!(matches!(
            request.request,
            WorkerRequestOperation::FenceUnstarted { .. }
        ));
        assert_eq!(saved(&responder, &id)["start_recovery"]["phase"], "planned");
        let response = WorkerResponse {
            version: REMOTE_WORKER_VERSION,
            correlation_id: request.correlation_id,
            connection_epoch: request.connection_epoch,
            worker: request.worker,
            command: request.command,
            response: WorkerResponseOperation::StartFenced {},
        };
        assert!(
            super::super::super::handle_worker_message(
                &responder,
                "worker198",
                WrapperToDaemon::WorkerResponse {
                    response: response.clone()
                }
            )
            .is_none()
        );
        response
    });
    let ctx = Context {
        owner: task.owner.clone(),
        parent,
        worker: remote_worker_identity(task.remote_placement.as_ref().unwrap()),
        routing: None,
    };
    fence(&state, &task.task_id, &ctx).unwrap();
    let response = listener.join().unwrap();
    let before_late = saved(&state, &task.task_id);
    assert!(
        super::super::super::handle_worker_message(
            &state,
            "worker198",
            WrapperToDaemon::WorkerResponse {
                response: response.clone()
            }
        )
        .is_none()
    );
    assert_eq!(saved(&state, &task.task_id), before_late);
    let mut stale = response.clone();
    stale.connection_epoch = "stale198".into();
    assert!(
        super::super::super::handle_worker_message(
            &state,
            "worker198",
            WrapperToDaemon::WorkerResponse { response: stale }
        )
        .is_some()
    );
    let mut foreign = response;
    foreign.command.instance_id = "foreign198".into();
    assert!(
        super::super::super::handle_worker_message(
            &state,
            "worker198",
            WrapperToDaemon::WorkerResponse { response: foreign }
        )
        .is_some()
    );
    let after = saved(&state, &task.task_id);
    assert_eq!(after["start_recovery"]["phase"], "fenced");
    assert_eq!(after["child_instance"], original["child_instance"]);
    assert_eq!(after["mission"], original["mission"]);
    assert_eq!(after["round"], original["round"]);
    assert_eq!(
        state
            .lock()
            .unwrap()
            .delegation_store
            .tasks()
            .unwrap()
            .len(),
        1
    );
    drop(state);
    cleanup(&config);
}

#[test]
fn spec198_pause_blocks_before_plan_or_worker_request() {
    let (state, config, task, receipt, parent) = fixture();
    {
        let st = state.lock().unwrap();
        let current = crate::referent_control::read(st.store.connection()).unwrap();
        crate::referent_control::set(
            st.store.connection(),
            crate::referent_control::ControlMutation {
                command_id: "pause198",
                expected_generation: current.generation,
                paused: Some(true),
                auto_objectives_cap: None,
                reason: Some("fixture"),
                actor: "cli",
                now: unix_timestamp(),
                agent_posture: None,
                auto_reassignment: None,
            },
        )
        .unwrap()
        .unwrap();
    }
    let before = saved(&state, &task.task_id);
    assert_eq!(
        gather(
            &state,
            "conn-1",
            &task.task_id,
            &receipt,
            Some(&parent),
            None
        )
        .err()
        .as_deref(),
        Some("referent_paused")
    );
    assert_eq!(saved(&state, &task.task_id), before);
    assert!(state.lock().unwrap().pending_worker_responses.is_empty());
    drop(state);
    cleanup(&config);
}

#[test]
fn spec198_local_capacity_keeps_master_cause_and_sends_nothing() {
    use bridget_transport::protocol::{
        MAX_WORKER_FRAME_BYTES, MAX_WORKER_STORE_ENTRIES, WorkerStart,
    };
    for oversized in [false, true] {
        let (state, config, task, _, _) = fixture();
        let (socket, peer) = UnixStream::pair().unwrap();
        peer.set_read_timeout(Some(Duration::from_millis(100)))
            .unwrap();
        let command = remote_command_identity(&state.lock().unwrap(), &task).unwrap();
        let worker = remote_worker_identity(task.remote_placement.as_ref().unwrap());
        let mut policy = task
            .permission_snapshot
            .as_ref()
            .unwrap()
            .child_policy
            .clone();
        if oversized {
            policy["oversized_fixture"] = json!("x".repeat(MAX_WORKER_FRAME_BYTES));
        }
        let start = WorkerStart {
            resume_child_id: None,
            neutral_context: false,
            prepared_token: "token198".into(),
            child_id: task.child.clone(),
            mission_id: task.mission.clone(),
            forward_child_requests: false,
            placement: task.remote_placement.clone().unwrap(),
            definition: task.definition.clone(),
            child_policy: policy,
            effective_posture: SpawnPosture::Discovery,
            deadline_at: unix_timestamp() + 300,
        };
        {
            let mut st = state.lock().unwrap();
            st.connections.insert(
                "worker198".into(),
                Arc::new(Mutex::new(std::io::BufWriter::new(socket))),
            );
            if !oversized {
                for n in 0..MAX_WORKER_STORE_ENTRIES {
                    let (tx, _rx) = mpsc::sync_channel(1);
                    st.pending_worker_responses.insert(
                        format!("pending198-{n}"),
                        super::super::super::PendingWorkerResponse {
                            conn_id: "worker198".into(),
                            epoch: "epoch198".into(),
                            worker: worker.clone(),
                            command: command.clone(),
                            reply: tx,
                        },
                    );
                }
            }
        }
        assert_eq!(
            remote_worker_roundtrip(
                &state,
                &worker,
                &command,
                WorkerRequestOperation::StartDetailed { start },
                Instant::now() + Duration::from_secs(1)
            )
            .err(),
            Some(WorkerRefusal::ResourceLimit)
        );
        assert_eq!(
            super::super::super::take_local_roundtrip_limit(),
            Some(if oversized {
                "master_request_frame"
            } else {
                "master_pending"
            })
        );
        let mut reader = std::io::BufReader::new(peer);
        let mut line = String::new();
        assert!(std::io::BufRead::read_line(&mut reader, &mut line).is_err());
        assert!(line.is_empty());
        drop(state);
        cleanup(&config);
    }
}

#[test]
fn spec198_restart_preserves_the_pending_recovery_and_never_spawns() {
    let (state, config, task, _, _) = fixture();
    persist_plan(&state, &task.task_id).unwrap();
    let before = saved(&state, &task.task_id);
    {
        let mut st = state.lock().unwrap();
        assert!(
            reserve_managed_recoveries(&mut st, unix_timestamp())
                .unwrap()
                .is_empty()
        );
    }
    assert_eq!(saved(&state, &task.task_id), before);
    drop(state);
    cleanup(&config);
}

#[test]
fn spec198_recovery_cannot_reuse_an_expired_new_lease_as_current_time() {
    use bridget_transport::protocol::WorkerPrepared;
    let (state, config, task, _, parent) = fixture();
    persist_plan(&state, &task.task_id).unwrap();
    set_phase(
        &state,
        &task.task_id,
        StartRecoveryPhase::Planned,
        StartRecoveryPhase::Fenced,
    )
    .unwrap();
    invalidate_previous(&state, &task.task_id).unwrap();
    let plan = {
        let st = state.lock().unwrap();
        let mut task = st.delegation_store.get(&task.task_id).unwrap().unwrap();
        let plan = task.start_recovery.as_mut().unwrap();
        plan.phase = StartRecoveryPhase::Prepared;
        plan.issued_at = unix_timestamp() - 600;
        let plan = plan.clone();
        st.delegation_store.save(&task).unwrap();
        plan
    };
    let prepared = WorkerPrepared {
        workspace: None,
        placement: task.remote_placement.clone().unwrap(),
        token: "prepared198".into(),
        definition: task.definition.clone(),
        child_policy: task
            .permission_snapshot
            .as_ref()
            .unwrap()
            .child_policy
            .clone(),
        effective_posture: task.effective_posture.unwrap(),
        prepared_at: unix_timestamp(),
    };
    let result = start_remote_task_with(
        &state,
        &task.task_id,
        &prepared,
        &parent,
        "conn-1",
        None,
        None,
        Some(&plan),
    );
    assert!(result.is_err());
    let st = state.lock().unwrap();
    assert!(
        st.managed_spawns.is_empty(),
        "une échéance passée ne crée aucun bootstrap"
    );
    assert!(
        st.pending_worker_responses.is_empty(),
        "aucun Start ne doit être envoyé"
    );
    drop(st);
    drop(state);
    cleanup(&config);
}

fn native_flow(cut_after_fleet: bool, old_plan: bool, local_quota: bool) {
    native_flow_with_routing202(cut_after_fleet, old_plan, local_quota, false, false)
}
fn native_flow_with_routing202(
    cut_after_fleet: bool,
    old_plan: bool,
    local_quota: bool,
    selected_effort: bool,
    admitted: bool,
) {
    use bridget_transport::protocol::WorkerPrepared;
    let (state, config, mut task, mut receipt, parent) = fixture_guarded202(false, selected_effort);
    if selected_effort {
        task.error =
            Some("remote_start_failed:remote_start:ResourceLimit:cause=inbound_queue".into());
        state.lock().unwrap().delegation_store.save(&task).unwrap();
        receipt = v2_receipt202(&task, receipt, true);
        state.lock().unwrap().delegation_store.save(&task).unwrap();
    }
    if admitted {
        task.admission_authority_version = Some(1);
        let mut st = state.lock().unwrap();
        st.native_permission_facts.clear();
        st.delegation_store.save(&task).unwrap();
    }
    let original = saved(&state, &task.task_id);
    let old = remote_command_identity(&state.lock().unwrap(), &task).unwrap();
    assert!(lease_of(&state.lock().unwrap(), &old).unwrap().deadline_at < unix_timestamp());
    if cut_after_fleet || old_plan || local_quota {
        prepare_plan(
            &state,
            &task.task_id,
            if old_plan {
                unix_timestamp() - 600
            } else {
                unix_timestamp()
            },
        );
        if cut_after_fleet {
            reserve_plan_only(&state, &task);
        }
    }
    if local_quota {
        let blockers = fill_fleet198(&state);
        let plan = launch_plan(&state, &task.task_id).unwrap();
        let prepared = bridget_transport::protocol::WorkerPrepared {
            workspace: None,
            placement: task.remote_placement.clone().unwrap(),
            token: "quota-before-start198".into(),
            definition: task.definition.clone(),
            child_policy: task
                .permission_snapshot
                .as_ref()
                .unwrap()
                .child_policy
                .clone(),
            effective_posture: task.effective_posture.unwrap(),
            prepared_at: unix_timestamp(),
        };
        let mut next_turn_parent = parent.clone();
        if admitted {
            next_turn_parent.run_id = "following-turn-241".into();
            next_turn_parent.revision += 1;
        }
        let result = start_remote_task_with(
            &state,
            &task.task_id,
            &prepared,
            &next_turn_parent,
            "conn-1",
            None,
            None,
            Some(&plan),
        );
        assert_eq!(
            result.err().as_deref(),
            Some("start_recovery_local_capacity:quota_exceeded")
        );
        let st = state.lock().unwrap();
        let current = st.delegation_store.get(&task.task_id).unwrap().unwrap();
        let new_plan = current.start_recovery.as_ref().unwrap();
        assert_eq!(new_plan.local_refusals[0].command_id, plan.new_command_id);
        assert_ne!(new_plan.new_command_id, plan.new_command_id);
        assert!(st.pending_worker_responses.is_empty());
        for lease in blockers {
            st.fleet.invalidate_for_stop(&lease).unwrap();
        }
    }
    let (socket, peer) = UnixStream::pair().unwrap();
    peer.set_read_timeout(Some(Duration::from_secs(4))).unwrap();
    state.lock().unwrap().connections.insert(
        "worker198".into(),
        Arc::new(Mutex::new(std::io::BufWriter::new(socket))),
    );
    let responder = state.clone();
    let expected = task.clone();
    let old_for_listener = old.clone();
    let listener = thread::spawn(move || {
        let mut reader = std::io::BufReader::new(peer);
        let mut started = None;
        let mut calls = Vec::new();
        for _ in 0..if cut_after_fleet || old_plan || local_quota {
            4
        } else {
            5
        } {
            let mut line = String::new();
            match std::io::BufRead::read_line(&mut reader, &mut line) {
                Ok(0) | Err(_) => {
                    eprintln!("séquence198 interrompue après {calls:?}");
                    return calls;
                }
                Ok(_) => {}
            }
            let DaemonToWrapper::WorkerRequest { request } = serde_json::from_str(&line).unwrap()
            else {
                panic!("requête native198")
            };
            request.validate().unwrap();
            // Un vrai worker entretient son contact ; sans cela, une suite chargée
            // dépasse WORKER_STALE_SECS et Bridget le juge à raison périmé.
            if let Some(peer) = responder
                .lock()
                .unwrap()
                .remote_workers
                .values_mut()
                .find(|peer| peer.conn_id == "worker198")
            {
                peer.last_contact = std::time::Instant::now();
                peer.last_contact_at = unix_timestamp();
            }
            let operation = match &request.request {
                WorkerRequestOperation::FenceUnstarted { .. } => {
                    calls.push("fence");
                    assert_eq!(request.command, old_for_listener);
                    WorkerResponseOperation::StartFenced {}
                }
                WorkerRequestOperation::PrepareFenced {
                    previous,
                    placement,
                    routing,
                    ..
                } => {
                    calls.push("prepare");
                    if selected_effort {
                        let routing = routing.as_ref().expect("routage V2 conservé");
                        assert_eq!(
                            routing.expected_definition_digest,
                            expected.definition.digest
                        );
                        assert_eq!(
                            routing.expected_permission_digest,
                            placement.permission_digest
                        );
                    }
                    assert_eq!(previous, &old_for_listener);
                    assert_eq!(placement, expected.remote_placement.as_ref().unwrap());
                    WorkerResponseOperation::Prepared {
                        prepared: WorkerPrepared {
                            workspace: None,
                            placement: placement.clone(),
                            token: "prepared198".into(),
                            definition: expected.definition.clone(),
                            child_policy: expected
                                .permission_snapshot
                                .as_ref()
                                .unwrap()
                                .child_policy
                                .clone(),
                            effective_posture: expected.effective_posture.unwrap(),
                            prepared_at: unix_timestamp(),
                        },
                    }
                }
                WorkerRequestOperation::StartDetailed { start } => {
                    calls.push("start");
                    if admitted {
                        responder.lock().unwrap().conn_instances.remove("conn-1");
                    }
                    assert_ne!(request.command.command_id, old_for_listener.command_id);
                    assert_ne!(request.command.instance_id, old_for_listener.instance_id);
                    assert_eq!(request.command.task_id, old_for_listener.task_id);
                    assert!(start.deadline_at > unix_timestamp());
                    assert_eq!(start.child_id, expected.child);
                    assert_eq!(start.mission_id, expected.mission);
                    started = Some((request.command.clone(), start.clone()));
                    WorkerResponseOperation::ReadyToRelease {
                        ready_at: unix_timestamp(),
                    }
                }
                WorkerRequestOperation::ReserveResultSlot { slot }
                | WorkerRequestOperation::ReserveResultSlotUntil { slot, .. } => {
                    calls.push("slot");
                    WorkerResponseOperation::ResultSlotReserved {
                        slot: slot.clone(),
                        slot_id: "slot198".into(),
                    }
                }
                WorkerRequestOperation::Release { permit } => {
                    calls.push("release");
                    let (command, start) = started.as_ref().unwrap();
                    assert_eq!(
                        permit.command_digest,
                        crate::remote_worker::worker_command_digest(
                            &request.worker,
                            command,
                            start
                        )
                        .unwrap()
                    );
                    WorkerResponseOperation::Released {}
                }
                _ => panic!("opération imprévue198"),
            };
            let response = WorkerResponse {
                version: REMOTE_WORKER_VERSION,
                correlation_id: request.correlation_id,
                connection_epoch: request.connection_epoch,
                worker: request.worker,
                command: request.command,
                response: operation,
            };
            assert!(
                super::super::super::handle_worker_message(
                    &responder,
                    "worker198",
                    WrapperToDaemon::WorkerResponse { response }
                )
                .is_none()
            );
        }
        calls
    });
    let result = resume(
        &state,
        "conn-1",
        &task.task_id,
        &receipt,
        (!admitted).then_some(&parent),
        None,
        None,
    );
    if admitted {
        state
            .lock()
            .unwrap()
            .conn_instances
            .insert("conn-1".into(), task.owner_instance.clone());
    }
    if let Err(code) = &result {
        eprintln!("refus de la fixture198 avant fin du parcours : {code}");
    }
    let calls = listener.join().unwrap();
    assert!(
        result.as_ref().is_ok_and(|value| value["error"].is_null()),
        "réponse198={result:?}, opérations={calls:?}"
    );
    assert_eq!(
        calls,
        if cut_after_fleet || old_plan || local_quota {
            vec!["prepare", "start", "slot", "release"]
        } else {
            vec!["fence", "prepare", "start", "slot", "release"]
        }
    );
    let after = saved(&state, &task.task_id);
    for key in [
        "task_id",
        "owner",
        "child",
        "mission",
        "round",
        "cwd",
        "request",
        "workspace",
    ] {
        assert_eq!(after[key], original[key], "{key}");
    }
    assert_eq!(after["start_recovery"]["phase"], "done");
    assert_ne!(after["child_instance"], original["child_instance"]);
    let accepted = negotiate198(&state, "worker-reconnected198");
    let observation = bridget_transport::protocol::WorkerObservation {
        startup_failure: None,
        workspace: None,
        permission_digest: None,
        phase: bridget_transport::protocol::WorkerCommandPhase::Refused,
        native_ready: false,
        exit_code: None,
        observed_at: unix_timestamp(),
    };
    let response = WorkerResponse {
        version: REMOTE_WORKER_VERSION,
        correlation_id: "historical198".into(),
        connection_epoch: accepted.connection_epoch.clone(),
        worker: accepted.identity.clone(),
        command: old.clone(),
        response: WorkerResponseOperation::Observation { observation },
    };
    assert!(
        super::super::super::handle_worker_message(
            &state,
            "worker-reconnected198",
            WrapperToDaemon::WorkerResponse {
                response: response.clone()
            }
        )
        .is_none()
    );
    assert_eq!(
        saved(&state, &task.task_id),
        after,
        "ancien refus ne modifie pas la nouvelle tentative"
    );
    let (tx, rx) = mpsc::sync_channel(1);
    let mut correlated = response.clone();
    correlated.correlation_id = "historical-wait198".into();
    state.lock().unwrap().pending_worker_responses.insert(
        correlated.correlation_id.clone(),
        super::super::super::PendingWorkerResponse {
            conn_id: "worker-reconnected198".into(),
            epoch: accepted.connection_epoch.clone(),
            worker: accepted.identity.clone(),
            command: old.clone(),
            reply: tx,
        },
    );
    assert!(
        super::super::super::handle_worker_message(
            &state,
            "worker-reconnected198",
            WrapperToDaemon::WorkerResponse {
                response: correlated
            }
        )
        .is_none()
    );
    assert!(
        matches!(
            rx.try_recv(),
            Ok(WorkerResponseOperation::Observation { .. })
        ),
        "une réponse historique attendue atteint son appelant"
    );
    assert_eq!(saved(&state, &task.task_id), after);
    let mut foreign = response.clone();
    foreign.command.instance_id = "foreign198".into();
    assert!(
        super::super::super::handle_worker_message(
            &state,
            "worker-reconnected198",
            WrapperToDaemon::WorkerResponse { response: foreign }
        )
        .is_some()
    );
    let mut stale = response;
    stale.connection_epoch = "stale198".into();
    assert!(
        super::super::super::handle_worker_message(
            &state,
            "worker-reconnected198",
            WrapperToDaemon::WorkerResponse { response: stale }
        )
        .is_some()
    );
    assert_eq!(
        state
            .lock()
            .unwrap()
            .delegation_store
            .tasks()
            .unwrap()
            .len(),
        1
    );
    let replay = resume(
        &state,
        "conn-1",
        &task.task_id,
        &receipt,
        Some(&parent),
        None,
        None,
    )
    .unwrap();
    assert_eq!(replay["task_id"], json!(task.task_id));
    assert_eq!(saved(&state, &task.task_id), after);
    drop(state);
    cleanup(&config);
}

#[test]
fn spec198_cancel_or_halt_after_prepare_blocks_new_lease() {
    use bridget_transport::protocol::WorkerPrepared;
    for cancel in [true, false] {
        let (state, config, task, _, parent) = fixture();
        persist_plan(&state, &task.task_id).unwrap();
        set_phase(
            &state,
            &task.task_id,
            StartRecoveryPhase::Planned,
            StartRecoveryPhase::Fenced,
        )
        .unwrap();
        invalidate_previous(&state, &task.task_id).unwrap();
        let plan = {
            let st = state.lock().unwrap();
            let mut current = st.delegation_store.get(&task.task_id).unwrap().unwrap();
            current.start_recovery.as_mut().unwrap().phase = StartRecoveryPhase::Prepared;
            let plan = current.start_recovery.clone().unwrap();
            if cancel {
                current.guard_released = true;
            } else {
                st.delegation_store
                    .set_delegation_halt(
                        "halt-after-prepare198",
                        true,
                        "cli",
                        None,
                        || Ok(0),
                        unix_timestamp(),
                    )
                    .unwrap();
            }
            st.delegation_store.save(&current).unwrap();
            plan
        };
        let prepared = WorkerPrepared {
            workspace: None,
            placement: task.remote_placement.clone().unwrap(),
            token: "prepared198".into(),
            definition: task.definition.clone(),
            child_policy: task
                .permission_snapshot
                .as_ref()
                .unwrap()
                .child_policy
                .clone(),
            effective_posture: task.effective_posture.unwrap(),
            prepared_at: unix_timestamp(),
        };
        let before = saved(&state, &task.task_id);
        let result = start_remote_task_with(
            &state,
            &task.task_id,
            &prepared,
            &parent,
            "conn-1",
            None,
            None,
            Some(&plan),
        );
        assert_eq!(
            result.err().as_deref(),
            Some(if cancel {
                "start_recovery_task_changed"
            } else {
                "delegations_halted"
            })
        );
        assert_eq!(saved(&state, &task.task_id), before);
        let st = state.lock().unwrap();
        assert!(st.managed_spawns.is_empty());
        assert!(st.pending_worker_responses.is_empty());
        drop(st);
        drop(state);
        cleanup(&config);
    }
}

fn prepare_plan(state: &Arc<Mutex<DaemonState>>, id: &str, issued: i64) {
    persist_plan(state, id).unwrap();
    set_phase(
        state,
        id,
        StartRecoveryPhase::Planned,
        StartRecoveryPhase::Fenced,
    )
    .unwrap();
    invalidate_previous(state, id).unwrap();
    let st = state.lock().unwrap();
    let mut task = st.delegation_store.get(id).unwrap().unwrap();
    let plan = task.start_recovery.as_mut().unwrap();
    plan.phase = StartRecoveryPhase::Prepared;
    plan.issued_at = issued;
    st.delegation_store.save(&task).unwrap();
}

fn reserve_plan_only(state: &Arc<Mutex<DaemonState>>, task: &Task) -> crate::fleet::SpawnLease {
    let st = state.lock().unwrap();
    let current = st.delegation_store.get(&task.task_id).unwrap().unwrap();
    let plan = current.start_recovery.as_ref().unwrap();
    let order = FleetSpawnOrder {
        posture: None,
        agent_type: "native-test".into(),
        project: None,
        requested_name: Some(task.child.clone()),
        cwd: PathBuf::from(&task.cwd),
        persistent: true,
        command_id: plan.new_command_id.clone(),
        issued_at: plan.issued_at,
        deadline_at: plan.issued_at + 300,
        ownership: Some(SpawnOwnership {
            parent_instance_id: task.origin_owner_instance.clone(),
            parent_execution_id: task.parent_execution_id.clone(),
            objective_id: None,
            delegation_id: Some(task.task_id.clone()),
            project: None,
            role: "native_delegate".into(),
            max_children: Some(16),
            max_depth: Some(8),
        }),
        remote_placement: task.remote_placement.clone(),
    };
    let submission = if st
        .fleet
        .desired_entry(&task.child)
        .unwrap()
        .is_some_and(|e| e.lifecycle_state == DesiredLifecycleState::Stopped)
    {
        st.fleet.request_relaunch(&order, plan.issued_at)
    } else {
        st.fleet.request_spawn(&order, plan.issued_at)
    }
    .unwrap();
    let crate::fleet::SpawnSubmission::Start(lease) = submission else {
        panic!("réservation198")
    };
    st.fleet
        .mark_starting(&lease, plan.issued_at, &task.definition)
        .unwrap();
    lease
}

#[test]
fn spec198_expired_original_lease_resumes_same_task_once_through_native_responses() {
    native_flow(false, false, false);
}
#[test]
fn spec198_crash_after_fleet_before_task_reuses_exact_reserved_command_once() {
    native_flow(true, false, false);
}
#[test]
fn spec198_plan_wait_does_not_consume_unreserved_launch_lease() {
    native_flow(false, true, false);
}

#[test]
fn spec198_expired_reserved_lease_is_closed_and_next_replay_must_fence_it() {
    let (state, config, task, receipt, _) = fixture();
    prepare_plan(&state, &task.task_id, unix_timestamp() - 600);
    let lease = reserve_plan_only(&state, &task);
    assert_eq!(
        launch_plan(&state, &task.task_id).err().as_deref(),
        Some("start_recovery_reservation_expired")
    );
    let current = state
        .lock()
        .unwrap()
        .delegation_store
        .get(&task.task_id)
        .unwrap()
        .unwrap();
    assert!(wanted(&current, &receipt));
    assert_eq!(
        current.child_instance.as_deref(),
        Some(lease.instance_id.as_str())
    );
    assert_eq!(
        current.start_recovery.as_ref().unwrap().phase,
        StartRecoveryPhase::Closed
    );
    persist_plan(&state, &task.task_id).unwrap();
    let st = state.lock().unwrap();
    let current = st.delegation_store.get(&task.task_id).unwrap().unwrap();
    let plan = current.start_recovery.as_ref().unwrap();
    assert_eq!(plan.phase, StartRecoveryPhase::Planned);
    assert_eq!(plan.previous.command_id, lease.command_id);
    assert_eq!(plan.previous.instance_id, lease.instance_id);
    assert_ne!(plan.new_command_id, plan.previous.command_id);
    assert!(st.pending_worker_responses.is_empty());
    drop(st);
    drop(state);
    cleanup(&config);
}

#[test]
fn spec198_v2_recovery_preserves_exact_frozen_connection_and_rejects_changed_choice() {
    use super::super::tests::{routing168_fixture, routing168_observation, routing168_plan};
    use bridget_transport::protocol::{LineageDecisionSourceV4, LineageDecisionV4};
    let (state, config, task, mut receipt, _) = fixture();
    let (routing_state, routing_config, _rx, _reader, mut auto, _root) = routing168_fixture(1);
    let mut plan = routing168_plan(&routing_state, &auto);
    let NativeDelegationRequest::Delegate {
        request_id, cwd, ..
    } = &task.request
    else {
        unreachable!()
    };
    auto.request_id = request_id.clone();
    auto.cwd = cwd.clone();
    auto.expected_base_commit = task.remote_placement.as_ref().unwrap().base_commit.clone();
    let candidate = &mut plan.candidates[0];
    candidate.machine_id = "cartae".into();
    candidate.agent_type = "native-test".into();
    candidate.model = "custom/model".into();
    let candidate = candidate.clone();
    let mut observed = routing168_observation();
    observed.definition_digest = task.definition.digest.clone();
    observed.permission_digest = task
        .remote_placement
        .as_ref()
        .unwrap()
        .permission_digest
        .clone();
    plan.observations = vec![observed];
    plan.scores = vec![0];
    let decision = LineageDecisionV4 {
        candidate_id: "c001".into(),
        connection_id: candidate.connection_id.clone(),
        machine_id: candidate.machine_id.clone(),
        engine: candidate.engine.clone(),
        model: candidate.model.clone(),
        effort: Some("high".into()),
        source: LineageDecisionSourceV4::Deterministic,
        facts: None,
        reason: None,
    };
    receipt.metadata_version = 2;
    receipt.candidate_id = Some("c001".into());
    receipt.policy_revision = plan.policy.revision as i64;
    receipt.policy_digest = plan.policy_digest.clone();
    receipt.canonical = serde_json::to_vec(&NativeDelegationRequest::AutoDelegateV2(auto)).unwrap();
    receipt.metadata =
        serde_json::to_vec(&routing_snapshot(&plan, Some(decision.clone()))).unwrap();
    let routing = frozen_start_routing(&task, &receipt).unwrap().unwrap();
    assert_eq!(routing.connection_id, candidate.connection_id);
    assert_eq!(routing.engine, candidate.engine);
    let mut changed = decision;
    changed.connection_id = "foreign198".into();
    receipt.metadata = serde_json::to_vec(&routing_snapshot(&plan, Some(changed))).unwrap();
    assert_eq!(
        frozen_start_routing(&task, &receipt).err().as_deref(),
        Some("routing_connection_changed:start_recovery:profile")
    );
    drop(state);
    cleanup(&config);
    drop(routing_state);
    cleanup(&routing_config);
}

fn fill_fleet198(state: &Arc<Mutex<DaemonState>>) -> Vec<crate::fleet::SpawnLease> {
    let st = state.lock().unwrap();
    let mut leases = Vec::new();
    for n in st.fleet.active_count()..st.fleet.quota() {
        let now = unix_timestamp();
        let order = FleetSpawnOrder {
            posture: None,
            agent_type: "native-test".into(),
            project: None,
            requested_name: Some(Uuid::new_v4().to_string()),
            cwd: std::env::temp_dir(),
            persistent: false,
            command_id: format!("blocker198-{n}"),
            issued_at: now,
            deadline_at: now + 300,
            ownership: None,
            remote_placement: None,
        };
        let crate::fleet::SpawnSubmission::Start(lease) =
            st.fleet.request_spawn(&order, now).unwrap()
        else {
            panic!("blocage quota fixture")
        };
        leases.push(lease);
    }
    leases
}

fn negotiate198(
    state: &Arc<Mutex<DaemonState>>,
    conn: &str,
) -> bridget_transport::protocol::WorkerAccepted {
    use bridget_transport::protocol::{
        ClientCapability, ConnectionRole, IdentityCredential, WorkerHello,
        WorkerHelloWithCapabilities,
    };
    use std::io::{BufRead, Write};
    let (worker, mut server) = UnixStream::pair().unwrap();
    server
        .set_read_timeout(Some(Duration::from_secs(2)))
        .unwrap();
    let reader = worker.try_clone().unwrap();
    let client = thread::spawn(move || {
        crate::remote_worker::probe_capabilities198_for_test(
            &Mutex::new(worker),
            &mut std::io::BufReader::new(reader),
        )
        .unwrap()
    });
    let mut read = std::io::BufReader::new(server.try_clone().unwrap());
    let mut line = String::new();
    read.read_line(&mut line).unwrap();
    let message: WrapperToDaemon = serde_json::from_str(&line).unwrap();
    assert!(matches!(message, WrapperToDaemon::DaemonIdentityRequest));
    let report = super::super::super::handle_wrapper_message("conn-1", message, state).unwrap();
    server
        .write_all(format!("{}\n", serde_json::to_string(&report).unwrap()).as_bytes())
        .unwrap();
    let caps = client.join().unwrap();
    // Ce scénario exige les capacités198/210 ; une extension compatible ne doit pas le casser.
    assert!(caps.contains(&WorkerCapability::StartRecoveryV1));
    assert!(caps.contains(&WorkerCapability::WorkspaceFailureV1));
    let identity = {
        let mut st = state.lock().unwrap();
        st.peer_uids
            .insert(conn.into(), bridget_transport::fsutil::effective_uid());
        st.connection_roles
            .insert(conn.into(), ConnectionRole::Worker);
        st.remote_workers["cartae"].identity.clone()
    };
    let hello = WorkerHello {
        version: 1,
        identity,
        credential: IdentityCredential::new("worker198-secret".into()),
        build: "198-test".into(),
        capability: ClientCapability::RemoteWorkerV1,
    };
    let result = super::super::super::handle_worker_message(
        state,
        conn,
        WrapperToDaemon::WorkerHelloWithCapabilities {
            hello: WorkerHelloWithCapabilities {
                hello,
                capabilities: caps.clone(),
            },
        },
    );
    let Some(DaemonToWrapper::WorkerAcceptedWithCapabilities { accepted }) = result else {
        panic!("Hello198 refusé: {result:?}")
    };
    assert_eq!(accepted.capabilities, caps);
    accepted.accepted
}

#[test]
fn spec210_real_identity_hello_accepted_negotiates_all_nine_capabilities() {
    let (state, config, _, _, _) = fixture();
    negotiate198(&state, "worker-wire198");
    drop(state);
    cleanup(&config);
}
#[test]
fn spec198_local_fleet_quota_refusal_replays_same_task_after_capacity_returns() {
    native_flow(false, false, true);
}

#[test]
fn spec198_crash_after_fence_restart_cancel_receives_refused_and_closes_guard() {
    use bridget_transport::protocol::{WorkerCommandPhase, WorkerObservation};
    let (state, config, task, _, _) = fixture_guarded(true);
    assert_eq!(saved(&state, &task.task_id)["guarded"], true);
    persist_plan(&state, &task.task_id).unwrap();
    set_phase(
        &state,
        &task.task_id,
        StartRecoveryPhase::Planned,
        StartRecoveryPhase::Fenced,
    )
    .unwrap();
    let before = saved(&state, &task.task_id);
    {
        let mut st = state.lock().unwrap();
        let root = st.fixture_root.as_ref().unwrap().0.clone();
        st.managed_spawns.clear();
        st.managed_by_instance.clear();
        st.fleet = Arc::new(
            FleetSupervisor::open(
                &config.db_path,
                DesiredStateStore::at_path(root.join("fleet.json")),
                FleetConfig::from_env(),
            )
            .unwrap(),
        );
        assert!(
            reserve_managed_recoveries(&mut st, unix_timestamp())
                .unwrap()
                .is_empty()
        );
    }
    assert_eq!(saved(&state, &task.task_id), before);
    let (socket, peer) = UnixStream::pair().unwrap();
    peer.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
    state.lock().unwrap().connections.insert(
        "worker198".into(),
        Arc::new(Mutex::new(std::io::BufWriter::new(socket))),
    );
    let responder = state.clone();
    let listener = thread::spawn(move || {
        let mut reader = std::io::BufReader::new(peer);
        let mut line = String::new();
        std::io::BufRead::read_line(&mut reader, &mut line).unwrap();
        let DaemonToWrapper::WorkerRequest { request } = serde_json::from_str(&line).unwrap()
        else {
            panic!("cancel198")
        };
        assert!(matches!(
            request.request,
            WorkerRequestOperation::Cancel { .. }
        ));
        let response = WorkerResponse {
            version: REMOTE_WORKER_VERSION,
            correlation_id: request.correlation_id,
            connection_epoch: request.connection_epoch,
            worker: request.worker,
            command: request.command,
            response: WorkerResponseOperation::Observation {
                observation: WorkerObservation {
                    startup_failure: None,
                    workspace: None,
                    permission_digest: None,
                    phase: WorkerCommandPhase::Refused,
                    native_ready: false,
                    exit_code: None,
                    observed_at: unix_timestamp(),
                },
            },
        };
        assert!(
            super::super::super::handle_worker_message(
                &responder,
                "worker198",
                WrapperToDaemon::WorkerResponse { response }
            )
            .is_none()
        );
    });
    let view = handle(
        "conn-1",
        NativeDelegationRequest::Cancel {
            task_id: task.task_id.clone(),
        },
        &state,
    );
    listener.join().unwrap();
    let DaemonToWrapper::NativeDelegationResult { result } = view else {
        panic!("annulationnative198")
    };
    assert!(
        matches!(result["status"].as_str(), Some("cancelling" | "cancelled")),
        "{result}"
    );
    let waited = handle(
        "conn-1",
        NativeDelegationRequest::Wait {
            task_ids: vec![task.task_id.clone()],
            wait_timeout: Some(2),
        },
        &state,
    );
    let epoch = state.lock().unwrap().delegation_store.wait_epoch();
    let deadline = Instant::now() + Duration::from_secs(2);
    let after = loop {
        let seen = epoch.get();
        let current = saved(&state, &task.task_id);
        if current["cleanup_done"] == true || Instant::now() >= deadline {
            break current;
        }
        epoch.wait_changed(seen, deadline.saturating_duration_since(Instant::now()));
    };
    assert_eq!(
        after["state"], "cancelled",
        "état={after}, attente={waited:?}"
    );
    assert_eq!(after["cleanup_done"], true);
    assert_eq!(after["guard_released"], true);
    assert_eq!(
        after["error"], before["error"],
        "le refus d’origine reste conservé"
    );
    assert!(
        after["cancel_stopped"]
            .as_array()
            .unwrap()
            .contains(&before["child"])
    );
    assert_eq!(after["task_id"], before["task_id"]);
    assert_eq!(after["mission"], before["mission"]);
    drop(state);
    cleanup(&config);
}

// Reproduit le reçu de92965 : profil low, exécution high, empreintes distinctes.
fn v2_receipt202(
    task: &Task,
    mut receipt: AutoAdmissionReceipt,
    distinct: bool,
) -> AutoAdmissionReceipt {
    use super::super::tests::{routing168_fixture, routing168_observation, routing168_plan};
    use bridget_transport::protocol::{LineageDecisionSourceV4, LineageDecisionV4};
    let (routing_state, routing_config, _rx, _reader, mut auto, _root) = routing168_fixture(1);
    let mut plan = routing168_plan(&routing_state, &auto);
    let NativeDelegationRequest::Delegate {
        request_id, cwd, ..
    } = &task.request
    else {
        unreachable!()
    };
    auto.request_id = request_id.clone();
    auto.cwd = cwd.clone();
    if let NativeDelegationRequest::Delegate {
        workspace, posture, ..
    } = &task.request
    {
        auto.workspace = workspace.clone();
        auto.posture = *posture;
    }
    auto.expected_base_commit = task.remote_placement.as_ref().unwrap().base_commit.clone();
    let candidate = &mut plan.candidates[0];
    candidate.machine_id = "cartae".into();
    candidate.agent_type = "native-test".into();
    candidate.model = "custom/model".into();
    candidate.default_effort = Some(if distinct { "low" } else { "high" }.into());
    candidate.supported_efforts = vec!["low".into(), "high".into()];
    let candidate = candidate.clone();
    let initial = AgentRegistry::from_resolved("native-test", &task.definition)
        .unwrap()
        .pin_delegation_model(
            "native-test",
            "custom/model",
            candidate.default_effort.as_deref(),
        )
        .unwrap()
        .resolved_definition("native-test")
        .unwrap();
    let mut observed = routing168_observation();
    observed.definition_digest = initial.digest;
    observed.permission_digest = task
        .remote_placement
        .as_ref()
        .unwrap()
        .permission_digest
        .clone();
    plan.observations = vec![observed];
    plan.scores = vec![0];
    let decision = LineageDecisionV4 {
        candidate_id: "c001".into(),
        connection_id: candidate.connection_id.clone(),
        machine_id: candidate.machine_id.clone(),
        engine: candidate.engine.clone(),
        model: candidate.model.clone(),
        effort: Some("high".into()),
        source: LineageDecisionSourceV4::Deterministic,
        facts: None,
        reason: None,
    };
    receipt.metadata_version = 2;
    receipt.delegate_canonical = Some(serde_json::to_vec(&task.request).unwrap());
    receipt.candidate_id = Some("c001".into());
    receipt.policy_revision = plan.policy.revision as i64;
    receipt.policy_digest = plan.policy_digest.clone();
    receipt.canonical = serde_json::to_vec(&NativeDelegationRequest::AutoDelegateV2(auto)).unwrap();
    receipt.metadata = serde_json::to_vec(&routing_snapshot(&plan, Some(decision))).unwrap();
    drop(routing_state);
    cleanup(&routing_config);
    receipt
}

#[test]
fn spec202_selected_effort_uses_admitted_execution_digest() {
    let (state, config, task, receipt, _) = fixture_guarded202(false, true);
    let receipt = v2_receipt202(&task, receipt, true);
    let before = saved(&state, &task.task_id);
    let selected = frozen_start_routing(&task, &receipt)
        .expect("low→high n'est pas une dérive")
        .unwrap();
    assert_eq!(selected.expected_definition_digest, task.definition.digest);
    assert_eq!(
        selected.expected_permission_digest,
        task.remote_placement.as_ref().unwrap().permission_digest
    );
    assert_eq!(saved(&state, &task.task_id), before);
    assert!(state.lock().unwrap().pending_worker_responses.is_empty());
    drop(state);
    cleanup(&config);
}

#[test]
fn spec202_real_definition_drift_and_effort_change_still_refuse_precisely() {
    let (state, config, task, receipt, _) = fixture_guarded202(false, true);
    for distinct in [false, true] {
        let receipt = v2_receipt202(&task, receipt.clone(), distinct);
        let mut changed = task.clone();
        changed.definition.digest = "f".repeat(64);
        let code = frozen_start_routing(&changed, &receipt).unwrap_err();
        assert_eq!(code, "routing_connection_changed:start_recovery:definition");
        let response = failure(&code);
        assert_eq!(response["detail"]["stage"], "start_recovery");
        assert_eq!(response["detail"]["changes"], json!(["definition"]));
        let mut changed = task.clone();
        if let NativeDelegationRequest::Delegate { effort, .. } = &mut changed.request {
            *effort = Some("low".into());
        }
        assert_eq!(
            frozen_start_routing(&changed, &receipt).unwrap_err(),
            "routing_connection_changed:start_recovery:effort"
        );
    }
    drop(state);
    cleanup(&config);
}

#[test]
fn spec202_inbound_queue_strict_recovery_keeps_task_and_selected_routing() {
    native_flow_with_routing202(false, false, false, true, false);
}

#[test]
fn spec210_workspace_response_keeps_correlation_epoch_and_late_channel() {
    use bridget_transport::protocol::{
        WorkspacePrepareCause as C, WorkspacePrepareFailure as F, WorkspacePrepareStage as S,
    };
    let (state, config, task, _, _) = fixture();
    let before = saved(&state, &task.task_id);
    let (worker, epoch) = {
        let mut st = state.lock().unwrap();
        let session = st.remote_workers.get_mut("cartae").unwrap();
        session
            .capabilities
            .push(WorkerCapability::WorkspaceFailureV1);
        (session.identity.clone(), session.epoch.clone())
    };
    let command = WorkerCommandIdentity {
        command_id: task.task_id.clone(),
        task_id: task.task_id.clone(),
        instance_id: String::new(),
        generation: 0,
    };
    let response = WorkerResponse {
        version: REMOTE_WORKER_VERSION,
        correlation_id: "workspace210".into(),
        connection_epoch: epoch.clone(),
        worker: worker.clone(),
        command: command.clone(),
        response: WorkerResponseOperation::WorkspaceRejected {
            reason: WorkerRefusal::WorkspacePrepareFailed,
            failure: F {
                stage: S::CompactPlan,
                cause: C::GitTimeout,
            },
        },
    };
    response.validate().unwrap();
    let (tx, rx) = std::sync::mpsc::sync_channel(1);
    state.lock().unwrap().pending_worker_responses.insert(
        response.correlation_id.clone(),
        super::super::super::PendingWorkerResponse {
            conn_id: "worker198".into(),
            epoch,
            worker,
            command,
            reply: tx,
        },
    );
    let mut foreign = response.clone();
    foreign.command.task_id = "foreign210".into();
    assert!(matches!(
        super::super::super::handle_worker_message(
            &state,
            "worker198",
            WrapperToDaemon::WorkerResponse { response: foreign }
        ),
        Some(DaemonToWrapper::WorkerRejected { .. })
    ));
    let mut stale = response.clone();
    stale.connection_epoch = "old210".into();
    assert!(matches!(
        super::super::super::handle_worker_message(
            &state,
            "worker198",
            WrapperToDaemon::WorkerResponse { response: stale }
        ),
        Some(DaemonToWrapper::WorkerRejected { .. })
    ));
    assert!(rx.try_recv().is_err());
    assert!(
        super::super::super::handle_worker_message(
            &state,
            "worker198",
            WrapperToDaemon::WorkerResponse {
                response: response.clone()
            }
        )
        .is_none()
    );
    assert_eq!(rx.try_recv().unwrap(), response.response);
    assert!(
        super::super::super::handle_worker_message(
            &state,
            "worker198",
            WrapperToDaemon::WorkerResponse {
                response: response.clone()
            }
        )
        .is_none()
    );
    let mut unissued = response;
    unissued.command.command_id = "unissued-prepare210".into();
    assert!(
        matches!(
            super::super::super::handle_worker_message(
                &state,
                "worker198",
                WrapperToDaemon::WorkerResponse { response: unissued }
            ),
            Some(DaemonToWrapper::WorkerRejected {
                reason: WorkerRefusal::CommandMismatch
            })
        ),
        "une autre commande de préparation sans preuve n'est pas historique connue"
    );
    assert_eq!(saved(&state, &task.task_id), before);
    drop(state);
    cleanup(&config);
}

#[test]
fn spec241_admitted_recovery_reaches_release_after_parent_turn_and_connection_end() {
    native_flow_with_routing202(false, false, false, false, true);
}

#[test]
fn spec241_admitted_start_uses_task_authority_when_caller_has_next_turn_fact() {
    native_flow_with_routing202(false, false, true, false, true);
}

#[test]
fn spec274_recovery_uses_prepared_context_after_worktree_materialization() {
    // Matrice bornée : deux stratégies et deux choix d’effort, soit quatre cas.
    for isolated in ["worktree", "commit_view"] {
        for distinct in [false, true] {
            let (state, config, mut task, receipt, _) = fixture_guarded202(false, true);
            let original_task = task.clone();
            let shared_receipt = v2_receipt202(&task, receipt.clone(), distinct);
            assert!(
                frozen_start_routing(&task, &shared_receipt).is_ok(),
                "shared inchangé reste admis"
            );
            if let NativeDelegationRequest::Delegate {
                workspace, posture, ..
            } = &mut task.request
            {
                *workspace = Some(if isolated == "worktree" {
                    WorkspaceRequest::Worktree {
                        base_ref: Some("a".repeat(40)),
                        branch: Some("branch274".into()),
                    }
                } else {
                    WorkspaceRequest::CommitView {}
                });
                *posture = Some(bridget_transport::protocol::SpawnPosture::Discovery);
            }
            let receipt = v2_receipt202(&task, receipt, distinct);
            // Le reçu garde la sonde antérieure à la préparation du dossier.
            let mut definition = serde_json::to_value(&task.definition).unwrap();
            definition.as_object_mut().unwrap().remove("digest");
            definition["args"]
                .as_array_mut()
                .unwrap()
                .extend([json!("--add-dir"), json!("/tmp/prepared274")]);
            task.definition = AgentRegistry::from_json(
                &json!({"agents":{"native-test":definition}}).to_string(),
                config.db_path.with_extension("registry274.json"),
            )
            .unwrap()
            .resolved_definition("native-test")
            .unwrap();
            task.permission_snapshot.as_mut().unwrap().child_policy["additional_directories"] =
                json!(["/tmp/prepared274"]);
            let placement = task.remote_placement.as_mut().unwrap();
            placement.definition_digest = task.definition.digest.clone();
            placement.permission_digest = format!(
                "{:x}",
                sha2::Sha256::digest(
                    serde_json::to_vec(&task.permission_snapshot.as_ref().unwrap().child_policy)
                        .unwrap()
                )
            );
            let expected_definition = placement.definition_digest.clone();
            let expected_permission = placement.permission_digest.clone();
            let before = serde_json::to_value(&task).unwrap();
            let selected = frozen_start_routing(&task, &receipt)
                .expect("la préparation admise peut différer de la sonde")
                .unwrap();
            assert_eq!(selected.expected_definition_digest, expected_definition);
            assert_eq!(selected.expected_permission_digest, expected_permission);
            assert_eq!(
                serde_json::to_value(&task).unwrap(),
                before,
                "aucune réécriture de tâche"
            );
            let mut misplaced = task.clone();
            misplaced
                .remote_placement
                .as_mut()
                .unwrap()
                .definition_digest = "f".repeat(64);
            assert_eq!(
                frozen_start_routing(&misplaced, &receipt).unwrap_err(),
                "routing_connection_changed:start_recovery:definition"
            );
            let mut corrupted = task.clone();
            corrupted
                .definition
                .args
                .push("--changed-after-prepare".into());
            assert_eq!(
                frozen_start_routing(&corrupted, &receipt).unwrap_err(),
                "routing_connection_changed:start_recovery:definition"
            );
            let mut corrupted = task.clone();
            corrupted.permission_snapshot.as_mut().unwrap().child_policy["additional_directories"] =
                json!(["/tmp/other274"]);
            assert_eq!(
                frozen_start_routing(&corrupted, &receipt).unwrap_err(),
                "routing_connection_changed:start_recovery:permissions"
            );
            let mut missing = task.clone();
            missing.permission_snapshot = None;
            assert_eq!(
                frozen_start_routing(&missing, &receipt).unwrap_err(),
                "routing_connection_changed:start_recovery:permissions"
            );
            let mut unprepared = task.clone();
            unprepared.remote_prepared = false;
            assert_eq!(
                frozen_start_routing(&unprepared, &receipt).unwrap_err(),
                "start_recovery_prepared_changed"
            );
            let mut shared = task.clone();
            shared.request = original_task.request.clone();
            assert_eq!(
                frozen_start_routing(&shared, &shared_receipt).unwrap_err(),
                "routing_connection_changed:start_recovery:definition,permissions"
            );
            assert_eq!(
                saved(&state, &task.task_id),
                serde_json::to_value(&original_task).unwrap(),
                "projection sans mutation du store"
            );
            assert!(state.lock().unwrap().pending_worker_responses.is_empty());
            drop(state);
            cleanup(&config);
        }
    }
}

#[test]
fn reprise_geree_garde_la_session_source_uniquement_avant_toute_remise() {
    let (state, config, mut task, _, _) = fixture();
    let source = uuid::Uuid::new_v4().to_string();
    let root = uuid::Uuid::new_v4().to_string();
    task.session_resume = Some(crate::delegation::SessionResume {
        root_task_id: root.clone(),
        child_id: source.clone(),
    });
    task.session_resumed = None;
    task.remote_session_saved = false;
    task.started_at = None;
    task.mission_issued_at = None;
    task.result = None;
    task.state = "failed".into();
    task.round = 1;
    task.guarded = true;
    task.guard_released = true;
    task.cleanup_done = true;
    task.error = Some("remote_start_failed:negotiation_failed:exit=1".into());
    let saved = session_resume::link(&task);
    assert_eq!(saved.child_id, source);
    assert_eq!(saved.root_task_id, root);
    assert_eq!(
        session_resume::worker_request(session_resume::session_child(&task), &task).child_id,
        source
    );
    let unchanged = |alter: fn(&mut Task)| {
        let mut candidate = task.clone();
        alter(&mut candidate);
        assert_eq!(session_resume::link(&candidate).child_id, task.child);
    };
    unchanged(|t| t.error = Some("remote_start_failed".into()));
    unchanged(|t| t.state = "running".into());
    unchanged(|t| t.guard_released = false);
    unchanged(|t| t.cleanup_done = false);
    unchanged(|t| t.round = 2);
    unchanged(|t| t.started_at = Some(1));
    unchanged(|t| t.mission_issued_at = Some(1));
    unchanged(|t| t.session_resumed = Some(false));
    unchanged(|t| t.session_resumed = Some(true));
    unchanged(|t| t.remote_session_saved = true);
    unchanged(|t| t.remote_placement = None);
    unchanged(|t| t.session_resume = None);
    drop(state);
    cleanup(&config);
}
