//! Relais d'origine sur le worker provisionné, corrélé à son époque actuelle.
use super::*;
use bridget_transport::poison::RecoverPoison;
use bridget_transport::protocol::{
    OriginProofOperation, OriginProofRequest, OriginProofResponse, OriginProofResult,
    WORKER_STALE_SECS, WorkerCapability, WorkerContactState, WorkerIdentity, WorkerRefusal,
};
use std::path::Path;
pub(super) struct Pending {
    pub conn_id: String,
    pub epoch: String,
    worker: WorkerIdentity,
    reply: mpsc::SyncSender<OriginProofResult>,
}
/// Retourne l'identité synthétique d'un graphe actif (`prepare_exec_conn`) pour `owner`
/// lorsque le parent est momentanément déconnecté (ex. redémarrage T3 Code).
/// L'hôte provient uniquement du `communication_project` attesté à la soumission du graphe.
fn attested_graph_exec_identity(
    st: &DaemonState,
    owner: &str,
) -> Option<(String, String, Option<String>)> {
    st.graph_exec_identities
        .iter()
        .find(|(_, (o, _, _))| o == owner)
        .map(|(conn_id, (_, instance, project))| {
            let host = project
                .as_ref()
                .map(|p| p.host.clone())
                .filter(|h| bridget_core::host_is_attested(h));
            (conn_id.clone(), instance.clone(), host)
        })
}

/// L'hôte vient de la présence primaire, jamais du paramètre d'un outil.
/// Si le parent est momentanément hors ligne pendant l'exécution d'un graphe déjà admis,
/// conserver l'hôte attesté de `graph_exec_identities` évite d'exécuter par erreur un
/// contrôle de chemin source sur le disque du maître (`st.host`).
pub(super) fn foreign_host(st: &DaemonState, owner: &str) -> Result<Option<String>, String> {
    let Some(route) = st.router.get_agent(owner) else {
        if let Some((_, _, Some(host))) = attested_graph_exec_identity(st, owner) {
            return Ok((host != st.host).then_some(host));
        }
        if let Some(grace) = active_hot_reload_grace_session(st, owner)
            && let Some(ref host) = grace.host
            && bridget_core::host_is_attested(host)
        {
            return Ok((host != &st.host).then(|| host.clone()));
        }
        return Ok(None);
    };
    let Some(instance) = st.conn_instances.get(&route.connection_id) else {
        return Err("origin_binding_unavailable".into());
    };
    let presence = st
        .presences
        .get(instance)
        .ok_or("origin_binding_unavailable")?;
    if !bridget_core::host_is_attested(&presence.host) {
        return Err("origin_binding_unavailable".into());
    }
    Ok((presence.host != st.host).then(|| presence.host.clone()))
}
/// Un fils garde sa machine de placement ; un parent natif garde sa présence primaire.
pub(super) fn host_for_owner(st: &DaemonState, owner: &str) -> Result<String, String> {
    if let Some(placement) = st
        .delegation_store
        .for_child(owner)?
        .and_then(|task| task.remote_placement)
    {
        return Ok(placement.machine_id);
    }
    Ok(foreign_host(st, owner)?.unwrap_or_else(|| st.host.clone()))
}

pub(super) fn worker_is_current(st: &DaemonState, host: &str) -> bool {
    let Some(provision) = st.registry.machines().get(host) else {
        return false;
    };
    st.remote_workers.get(host).is_some_and(|worker| {
        provision.enabled
            && provision.worker_id == worker.identity.worker_id
            && provision.provisioning_revision == worker.identity.provisioning_revision
            && worker.contact == WorkerContactState::Connected
            && worker.last_contact.elapsed() < Duration::from_secs(WORKER_STALE_SECS as u64)
            && worker
                .capabilities
                .contains(&WorkerCapability::OriginProofV1)
    })
}
fn shape_error(field: &'static str, reason: WorkerRefusal, same_machine: bool) -> String {
    let cause = match (field, reason, same_machine) {
        ("target_machine", WorkerRefusal::InvalidEnvelope, true) => "same_machine_target",
        (_, WorkerRefusal::InvalidEnvelope, _) => "invalid_envelope",
        (_, WorkerRefusal::PermissionsChanged, _) => "permissions_changed",
        (_, WorkerRefusal::ResourceLimit, _) => "resource_limit",
        _ => "unobserved",
    };
    format!("origin_request_invalid:{field}:{cause}")
}
/// Un cwd hors du dossier attesté du parent est un refus de périmètre, pas de forme.
fn cwd_outside_parent(operation: &OriginProofOperation) -> bool {
    match operation {
        OriginProofOperation::PrepareProject { parent, source, .. }
        | OriginProofOperation::Sources {
            parent,
            source: Some(source),
        } => !bridget_transport::protocol::provider_allows_source(parent, &source.cwd),
        _ => false,
    }
}

fn exchange(
    state: &Arc<Mutex<DaemonState>>,
    host: &str,
    expected_worker: Option<&WorkerIdentity>,
    mut operation: OriginProofOperation,
    budget: Duration,
) -> Result<OriginProofResult, String> {
    let deadline = Instant::now() + budget;
    let (tx, rx) = mpsc::sync_channel(1);
    let (writer, request, connection) = {
        let mut st = state.lock().recover_poison();
        if !worker_is_current(&st, host) {
            return Err("origin_worker_unavailable".into());
        }
        let worker = st
            .remote_workers
            .get(host)
            .ok_or("origin_worker_unavailable")?;
        if expected_worker.is_some_and(|expected| expected != &worker.identity) {
            return Err("origin_worker_unavailable".into());
        }
        if let OriginProofOperation::PrepareProject { return_context, .. } = &mut operation {
            *return_context = worker
                .capabilities
                .contains(&WorkerCapability::OriginProjectContextV1);
        }
        let view_source = match &operation {
            OriginProofOperation::Sources { source, .. } => source.as_ref(),
            OriginProofOperation::PrepareProject { source, .. } => Some(source),
            _ => None,
        }
        .is_some_and(|source| {
            matches!(
                source.workspace,
                Some(bridget_transport::protocol::WorkspaceRequest::CommitView {})
            )
        });
        // La même capacité couvre la préparation source sans checkout et le créateur.
        // Un ancien lecteur ne reçoit jamais cette demande qu'il pourrait mal préparer.
        if view_source && !crate::workspace_git::COMMIT_VIEW_LAUNCH_ENABLED {
            return Err("workspace_commit_view_not_enabled".into());
        }
        // Un ancien worker fermerait sa liaison en recevant une demande inconnue.
        if matches!(operation, OriginProofOperation::PrivateIdentity { .. })
            && !worker
                .capabilities
                .contains(&WorkerCapability::PrivateIdentityV1)
        {
            return Err("operator_host_outdated".into());
        }
        if view_source
            && (!worker
                .capabilities
                .contains(&WorkerCapability::WorkspaceViewCreateV1)
                || !worker
                    .capabilities
                    .contains(&WorkerCapability::WorkspaceViewV1))
        {
            return Err("origin_commit_view_unsupported".into());
        }
        let request = OriginProofRequest {
            version: 1,
            correlation_id: Uuid::new_v4().to_string(),
            connection_epoch: worker.epoch.clone(),
            worker: worker.identity.clone(),
            expires_at_ms: crate::origin_proof::now_ms().saturating_add(budget.as_millis() as i64),
            request: operation,
        };
        let same_machine = matches!(&request.request,OriginProofOperation::PrepareProject {target_machine,..}
            if target_machine==&request.worker.machine_id);
        let outside_parent = cwd_outside_parent(&request.request);
        request
            .validate_shape_detailed()
            .map_err(|(field, reason)| {
                if field == "cwd" && outside_parent {
                    "cwd_outside_parent_project".to_owned()
                } else {
                    shape_error(field, reason, same_machine)
                }
            })?;
        let connection = worker.conn_id.clone();
        let writer = st
            .connections
            .get(&connection)
            .cloned()
            .ok_or("origin_worker_unavailable")?;
        if st.pending_origin_proofs.len() >= crate::origin_proof::MAX_ORIGIN_PROOFS {
            return Err("origin_proof_busy".into());
        }
        st.pending_origin_proofs.insert(
            request.correlation_id.clone(),
            Pending {
                conn_id: connection.clone(),
                epoch: request.connection_epoch.clone(),
                worker: request.worker.clone(),
                reply: tx,
            },
        );
        (writer, request, connection)
    };
    let preparation_target = match &request.request {
        OriginProofOperation::PrepareProject { target_machine, .. } => Some(target_machine.clone()),
        _ => None,
    };
    let preparation = preparation_target.is_some();
    let correlation = request.correlation_id.clone();
    let epoch = request.connection_epoch.clone();
    let identity = request.worker.clone();
    let sent = push_control_message_until(
        &writer,
        &DaemonToWrapper::OriginProofRequest { request },
        deadline,
    )
    .is_ok();
    let response = if sent {
        rx.recv_timeout(deadline.saturating_duration_since(Instant::now()))
            .ok()
    } else {
        None
    };
    if let (
        Some(target),
        Some(OriginProofResult::ProjectPrepared {
            preparation_error: Some(code),
            ..
        }),
    ) = (preparation_target, response.as_ref())
        && let Some(event) =
            preparation_failure_diagnostic279(&correlation, host, &target, code, unix_now_secs())
    {
        eprintln!("bridget_project_preparation_result {}", event);
    }
    let mut st = state.lock().recover_poison();
    st.pending_origin_proofs.remove(&correlation);
    if Instant::now() >= deadline
        || !st.remote_workers.get(host).is_some_and(|w| {
            w.conn_id == connection
                && w.epoch == epoch
                && w.identity == identity
                && w.contact == WorkerContactState::Connected
        })
    {
        return Err("origin_proof_unavailable".into());
    }
    checked_response(response, preparation)
}

fn checked_response(
    response: Option<OriginProofResult>,
    preparation: bool,
) -> Result<OriginProofResult, String> {
    match response {
        Some(OriginProofResult::Rejected {
            reason: WorkerRefusal::ResourceLimit,
        }) => Err(if preparation {
            "origin_project_preparation_busy"
        } else {
            "origin_proof_busy"
        }
        .into()),
        Some(OriginProofResult::Rejected { reason }) => {
            let reason =
                serde_json::to_value(reason).map_err(|_| "origin_proof_unavailable".to_owned())?;
            Err(format!(
                "origin_proof_rejected:{}",
                reason.as_str().ok_or("origin_proof_unavailable")?
            ))
        }
        None => Err("origin_proof_unavailable".into()),
        Some(result) => Ok(result),
    }
}

/// Garder une capacité ou une liaison indisponible distincte d'un refus de preuve.
pub(super) fn attestation_failure(code: String) -> String {
    if rejected_reason(&code).is_some() {
        return code;
    }
    match code.as_str() {
        "origin_proof_busy"
        | "origin_project_preparation_busy"
        | "origin_proof_unavailable"
        | "origin_worker_unavailable"
        | "origin_binding_unavailable" => code,
        _ => "permission_attestation_unavailable".into(),
    }
}

pub(super) fn rejected_reason(code: &str) -> Option<WorkerRefusal> {
    serde_json::from_value(serde_json::json!(
        code.strip_prefix("origin_proof_rejected:")?
    ))
    .ok()
}

pub(super) fn rejection_message(reason: WorkerRefusal) -> &'static str {
    match reason {
        WorkerRefusal::PermissionsChanged => {
            "Conservez cette clé et la tâche éventuelle, puis vérifiez le tour actif et sa preuve de droits. L’hôte d’origine a refusé cette preuve ; elle peut ne plus appartenir au tour courant. Aucun droit nouveau n’est accordé. Relisez l’état natif avant toute reprise, sans mission de remplacement. Ce refus concerne cette opération ; les autres travaux autorisés suivent leur propre état."
        }
        WorkerRefusal::Unauthorized => {
            "Conservez cette clé et la tâche éventuelle, puis faites vérifier l’identité et le rattachement sur l’hôte d’origine. Cet hôte a explicitement refusé le contrôle. Aucun changement de droits ni rejeu ne résout ce seul constat. Les autres travaux autorisés suivent leur propre état."
        }
        WorkerRefusal::PrepareExpired => {
            "Conservez cette clé et la tâche éventuelle, puis faites vérifier l’échéance du contrôle sur l’hôte d’origine. Cet hôte a répondu que le contrôle était expiré. Relisez l’état natif avant toute reprise, sans mission de remplacement. Les autres travaux autorisés suivent leur propre état."
        }
        _ => {
            "Conservez cette clé et la tâche éventuelle, puis faites vérifier le motif technique renvoyé par l’hôte d’origine. Cet hôte a explicitement refusé le contrôle ; ce code seul ne prouve ni panne globale ni changement de droits. Relisez l’état natif avant toute reprise, sans mission de remplacement. Les autres travaux autorisés suivent leur propre état."
        }
    }
}
#[cfg(test)]
mod capacity221_tests {
    use super::*;
    #[test]
    fn spec240_attestation_preserves_transient_causes_and_still_refuses_unknown() {
        for code in [
            "origin_proof_busy",
            "origin_project_preparation_busy",
            "origin_proof_unavailable",
            "origin_worker_unavailable",
            "origin_binding_unavailable",
        ] {
            assert_eq!(attestation_failure(code.into()), code);
        }
        for code in [
            "permission_attestation_unavailable",
            "unauthorized",
            "unknown with secret",
        ] {
            assert_eq!(
                attestation_failure(code.into()),
                "permission_attestation_unavailable"
            );
        }
    }
    #[test]
    fn spec243_cwd_hors_du_parent_est_un_refus_de_perimetre() {
        let parent:bridget_transport::protocol::ProviderPermissions=serde_json::from_value(serde_json::json!({
            "version":1,"source":"provider_turn","run_id":"run:243","provider_session_id":"session-243",
            "provider_instance_id":"codex","revision":1,"driver":"codex_app_server","cwd":"/source/project",
            "runtime_mode":"full-access","interaction_mode":"default",
            "provider_policy":{"kind":"codex","approval_policy":"never",
                "approvals_reviewer":"user","sandbox_policy":{"type":"readOnly"}}
        })).unwrap();
        let source = |cwd: &str| bridget_transport::protocol::WorkerSourceBase {
            cwd: cwd.into(),
            expected_base_commit: None,
            workspace: None,
            workload: bridget_transport::protocol::AutoDelegateWorkload::General,
        };
        let sources = |cwd: &str| OriginProofOperation::Sources {
            parent: parent.clone(),
            source: Some(source(cwd)),
        };
        assert!(cwd_outside_parent(&sources("/source/autre")));
        assert!(cwd_outside_parent(&sources("/source/project-voisin")));
        assert!(!cwd_outside_parent(&sources("/source/project")));
        assert!(!cwd_outside_parent(&sources(
            "/source/project/sous-dossier"
        )));
        assert!(!cwd_outside_parent(&OriginProofOperation::Sources {
            parent: parent.clone(),
            source: None
        }));
    }

    #[test]
    fn spec236_origin_refusal_cause_distinguishes_same_machine_and_invalid_values() {
        assert_eq!(
            shape_error("target_machine", WorkerRefusal::InvalidEnvelope, true),
            "origin_request_invalid:target_machine:same_machine_target"
        );
        assert_eq!(
            shape_error("target_machine", WorkerRefusal::InvalidEnvelope, false),
            "origin_request_invalid:target_machine:invalid_envelope"
        );
        assert_eq!(
            shape_error("parent", WorkerRefusal::PermissionsChanged, true),
            "origin_request_invalid:parent:permissions_changed"
        );
        assert_eq!(
            shape_error("envelope", WorkerRefusal::ResourceLimit, true),
            "origin_request_invalid:envelope:resource_limit"
        );
    }

    #[test]
    fn spec221_origin_busy_is_capacity_not_a_permission_change() {
        assert_eq!(
            checked_response(
                Some(OriginProofResult::Rejected {
                    reason: WorkerRefusal::ResourceLimit
                }),
                false
            ),
            Err("origin_proof_busy".into())
        );
        assert_eq!(
            checked_response(
                Some(OriginProofResult::Rejected {
                    reason: WorkerRefusal::ResourceLimit
                }),
                true
            ),
            Err("origin_project_preparation_busy".into())
        );
        assert_eq!(
            checked_response(None, false),
            Err("origin_proof_unavailable".into())
        );
        for (reason, label) in [
            (WorkerRefusal::PermissionsChanged, "permissions_changed"),
            (WorkerRefusal::Unauthorized, "unauthorized"),
            (WorkerRefusal::PrepareExpired, "prepare_expired"),
        ] {
            let code = format!("origin_proof_rejected:{label}");
            assert_eq!(
                checked_response(Some(OriginProofResult::Rejected { reason }), false),
                Err(code.clone())
            );
            assert_eq!(attestation_failure(code.clone()), code);
            assert_eq!(rejected_reason(&code), Some(reason));
        }
        assert!(rejected_reason("origin_proof_rejected:unknown secret").is_none());
        let ok = OriginProofResult::CommunicationProject { project: None };
        assert_eq!(checked_response(Some(ok.clone()), false), Ok(ok));
    }
}
pub(super) fn communication_project(
    state: &Arc<Mutex<DaemonState>>,
    host: &str,
    root: &str,
    source: bridget_transport::protocol::CommunicationProjectSource,
    worktree: Option<&str>,
) -> Result<Option<bridget_transport::protocol::CommunicationProject>, String> {
    let result = exchange(
        state,
        host,
        None,
        OriginProofOperation::CommunicationProject {
            root: root.to_owned(),
            source,
            worktree: worktree.map(str::to_owned),
        },
        Duration::from_secs(10),
    )?;
    match result {
        OriginProofResult::CommunicationProject { project } => Ok(project),
        _ => Err("origin_proof_unavailable".into()),
    }
}

/// Le poste annoncé conserve-t-il bien cette clé ? Hors du verrou principal.
pub(super) fn holds_credential(
    state: &Arc<Mutex<DaemonState>>,
    host: &str,
    agent_id: &str,
    instance_id: &str,
    credential: &bridget_transport::protocol::IdentityCredential,
) -> Result<bool, String> {
    let digest = crate::mcp_identity::credential_digest(credential);
    let local = {
        let st = state.lock().recover_poison();
        (host == st.host).then(|| st.socket_path.parent().map(Path::to_path_buf))
    };
    if let Some(root) = local {
        return Ok(root.is_some_and(|root| {
            crate::mcp_identity::holds_credential(&root, agent_id, instance_id, &digest)
        }));
    }
    match exchange(
        state,
        host,
        None,
        OriginProofOperation::PrivateIdentity {
            agent_id: agent_id.to_owned(),
            instance_id: instance_id.to_owned(),
            digest,
        },
        Duration::from_secs(10),
    )? {
        OriginProofResult::PrivateIdentity { known } => Ok(known),
        _ => Err("origin_proof_unavailable".into()),
    }
}

/// Lecture bornée des métadonnées fichiers/dossiers sur le maître ou un worker connecté.
/// Utilisée par `bridget_wake` (`watch.paths`) à 0 jeton, sans shell.
pub(super) fn stat_paths(
    state: &Arc<Mutex<DaemonState>>,
    host: &str,
    paths: Vec<String>,
) -> Result<Vec<bridget_transport::protocol::WatchedPathStat>, String> {
    let is_local = {
        let st = state.lock().recover_poison();
        host == st.host
    };
    if is_local {
        return crate::origin_proof::stat_watched_paths(&paths).map_err(|refusal| match refusal {
            bridget_transport::protocol::WorkerRefusal::FilesystemAccessDenied => {
                "path_unreadable (droit refusé ou lien invalide)".into()
            }
            _ => "invalid_watch_path".into(),
        });
    }
    let result = exchange(
        state,
        host,
        None,
        OriginProofOperation::StatPaths { paths },
        Duration::from_secs(10),
    )?;
    match result {
        OriginProofResult::PathsStatted { entries } => Ok(entries),
        _ => Err("origin_proof_unavailable".into()),
    }
}
pub(super) fn receive(
    st: &mut DaemonState,
    connection: &str,
    response: OriginProofResponse,
) -> Option<DaemonToWrapper> {
    let invalid = || {
        Some(DaemonToWrapper::WorkerRejected {
            reason: bridget_transport::protocol::WorkerRefusal::StaleConnection,
        })
    };
    let Some(worker) = st.remote_workers.get(&response.worker.machine_id) else {
        return invalid();
    };
    if worker.conn_id != connection
        || worker.epoch != response.connection_epoch
        || worker.identity != response.worker
        || !worker
            .capabilities
            .contains(&WorkerCapability::OriginProofV1)
        || response.validate_shape().is_err()
    {
        return invalid();
    }
    let pending = st.pending_origin_proofs.get(&response.correlation_id)?;
    if pending.conn_id != connection
        || pending.epoch != response.connection_epoch
        || pending.worker != response.worker
    {
        return invalid();
    }
    let pending = st
        .pending_origin_proofs
        .remove(&response.correlation_id)
        .unwrap();
    let _ = pending.reply.try_send(response.response);
    None
}
/// Autorité de reprise bornée après redémarrage à chaud de `bridget-core` :
/// utilisée uniquement quand la session T3 a déjà été attestée avant bascule
/// (`HotReloadGraceSession` fraîche) et que le worker d'origine est vivant pour
/// exécuter `OriginProofOperation::Attest`. Reste strictement fail-closed sur
/// identité, instance, hôte, projet et absence de liaison contradictoire.
fn verify_hot_reload_grace_authority(
    st: &DaemonState,
    owner: &str,
    instance: &str,
    thread: &str,
    host: &Option<String>,
) -> Result<(), String> {
    if crate::t3code::stable_uuid(thread) != owner
        || crate::t3code::stable_uuid(&format!("instance:{thread}")) != instance
    {
        return Err("origin_binding_unavailable".into());
    }
    let Some(grace) = active_hot_reload_grace_session(st, owner) else {
        return Err("origin_binding_unavailable".into());
    };
    if grace.instance_id != instance || grace.t3_thread_binding.as_deref() != Some(thread) {
        return Err("origin_binding_unavailable".into());
    }
    if grace.communication_project.is_none()
        || agent_communication_project(st, owner) != grace.communication_project
    {
        return Err("permission_attestation_unavailable".into());
    }
    // Le projet sauvegardé doit appartenir à l'hôte qui réatteste, et ne pas être en conflit.
    let resolved_host = host.as_deref().unwrap_or(st.host.as_str());
    if grace
        .communication_project
        .as_ref()
        .is_some_and(|project| project.host != resolved_host)
        || st
            .router
            .get_agent(routing_agent_id(owner))
            .and_then(|route| st.communication_projects.get(&route.connection_id))
            .is_some_and(|fact| fact.2)
    {
        return Err("permission_attestation_unavailable".into());
    }
    let host_ok = match host {
        Some(host_id) => {
            grace.host.as_deref() == Some(host_id.as_str()) && worker_is_current(st, host_id)
        }
        // Sans hôte attesté dans la grâce, seul un projet du maître passe (contrôlé ci-dessus).
        None => grace.host.as_deref().is_none_or(|h| h == st.host),
    };
    if !host_ok {
        return Err("origin_binding_unavailable".into());
    }
    if st
        .t3_thread_bindings
        .values()
        .any(|bound| bound.as_deref() == Some(thread))
    {
        return Err("origin_binding_unavailable".into());
    }
    Ok(())
}

pub(super) fn reattest(
    connection: &str,
    proof: &bridget_transport::protocol::NativePermissionProof,
    state: &Arc<Mutex<DaemonState>>,
) -> Result<crate::t3code_mcp::SessionProof, String> {
    let binding = {
        let st = state.lock().recover_poison();
        let (owner, instance) =
            live_connection_identity(&st, connection).ok_or("origin_binding_unavailable")?;
        let (primary_opt, thread) = if let Some(route) = st.router.get_agent(&owner) {
            let primary = route.connection_id.clone();
            if let Some(thread) = st.t3_thread_bindings.get(&primary).and_then(|t| t.clone()) {
                (Some(primary), thread)
            } else if let Some(grace) = active_hot_reload_grace_session(&st, &owner)
                && grace.instance_id == instance
                && let Some(thread) = grace.t3_thread_binding.clone()
            {
                (None, thread)
            } else {
                return Err("origin_binding_unavailable".into());
            }
        } else if let Some(grace) = active_hot_reload_grace_session(&st, &owner)
            && grace.instance_id == instance
            && let Some(thread) = grace.t3_thread_binding.clone()
        {
            (None, thread)
        } else {
            return Err("origin_binding_unavailable".into());
        };
        let host = foreign_host(&st, &owner)?;
        if let Some(ref host_id) = host
            && !worker_is_current(&st, host_id)
        {
            return Err("origin_worker_unavailable".into());
        }
        if primary_opt.is_some() {
            human_authority_guard(&st, &thread, &agent_communication_project(&st, &owner))
                .map_err(|err| match err {
                    bridget_transport::protocol::HumanThreadViewError::BindingUnavailable => {
                        "origin_binding_unavailable"
                    }
                    _ => "permission_attestation_unavailable",
                })?;
        } else {
            verify_hot_reload_grace_authority(&st, &owner, &instance, &thread, &host)?;
        }
        (owner, instance, primary_opt, thread, host)
    };
    let attested = match &binding.4 {
        None => {
            crate::t3code_mcp::reattest(proof).map_err(|_| "permission_attestation_unavailable")?
        }
        Some(host) => {
            let result = exchange(
                state,
                host,
                None,
                OriginProofOperation::Attest {
                    expected_thread: binding.3.clone(),
                    proof: proof.clone(),
                },
                Duration::from_secs(35),
            )?;
            let OriginProofResult::Attested { proof } = result else {
                return Err("permission_attestation_unavailable".into());
            };
            proof
        }
    };
    let st = state.lock().recover_poison();
    if let Some(ref host_id) = binding.4
        && !worker_is_current(&st, host_id)
    {
        return Err("origin_worker_unavailable".into());
    }
    if attested.thread_id != binding.3 {
        return Err("permission_attestation_unavailable".into());
    }
    let primary_still_consistent = match &binding.2 {
        Some(primary) => st
            .router
            .get_agent(&binding.0)
            .is_some_and(|r| r.connection_id == *primary),
        None => {
            active_hot_reload_grace_session(&st, &binding.0)
                .is_some_and(|g| g.instance_id == binding.1)
                || st
                    .router
                    .get_agent(&binding.0)
                    .and_then(|r| st.conn_instances.get(&r.connection_id))
                    .is_some_and(|inst| inst == &binding.1)
        }
    };
    if live_connection_identity(&st, connection) != Some((binding.0.clone(), binding.1.clone()))
        || !primary_still_consistent
        || foreign_host(&st, &binding.0)? != binding.4
    {
        return Err("origin_binding_unavailable".into());
    }
    let live_binding_present = st
        .t3_thread_bindings
        .values()
        .any(|bound| bound.as_deref() == Some(binding.3.as_str()));
    if binding.2.is_some() || live_binding_present {
        if let Err(err) = human_authority_guard(
            &st,
            &binding.3,
            &agent_communication_project(&st, &binding.0),
        ) {
            return Err(match err {
                bridget_transport::protocol::HumanThreadViewError::BindingUnavailable => {
                    "origin_binding_unavailable".into()
                }
                _ => "permission_attestation_unavailable".into(),
            });
        }
    } else {
        verify_hot_reload_grace_authority(&st, &binding.0, &binding.1, &binding.3, &binding.4)?;
    }
    Ok(attested)
}
fn source_in_parent211(
    parent: &bridget_transport::protocol::ProviderPermissions,
    source: Option<&bridget_transport::protocol::WorkerSourceBase>,
) -> Result<(), String> {
    if source.is_some_and(|s| {
        let p = std::path::Path::new(&s.cwd);
        !p.is_absolute()
            || p.components()
                .any(|c| matches!(c, std::path::Component::ParentDir))
            || crate::lifecycle::source_root(parent, p).is_err()
    }) {
        return Err("cwd_outside_parent_project".into());
    }
    Ok(())
}
pub(super) fn sources(
    state: &Arc<Mutex<DaemonState>>,
    owner: &str,
    parent: &bridget_transport::protocol::ProviderPermissions,
    source: Option<bridget_transport::protocol::WorkerSourceBase>,
    authority_task: Option<&crate::delegation::Task>,
) -> Result<Option<(String, Option<String>)>, String> {
    source_in_parent211(parent, source.as_ref())?;
    let operation = OriginProofOperation::Sources {
        parent: parent.clone(),
        source,
    };
    if authority_task.is_some_and(|task| task.owner != owner) {
        return Err("admission_authority_invalid".into());
    }
    let result = if let Some(task) = authority_task
        && let Some(admitted) = task.admitted_parent()?
    {
        if admitted != parent {
            return Err("admission_authority_invalid".into());
        }
        let host = {
            let st = state.lock().recover_poison();
            let current = st
                .delegation_store
                .get(&task.task_id)?
                .ok_or("task_unavailable")?;
            super::native_delegation::recheck_remote_dispatch(&st, &current, task)?;
            if current.state != task.state
                || matches!(current.state.as_str(), "cancelled" | "failed")
                || current.guard_released != task.guard_released
            {
                return Err("remote_task_changed".into());
            }
            let host = &task
                .remote_placement
                .as_ref()
                .ok_or("remote_placement_missing")?
                .origin_host;
            if *host == st.host {
                return Ok(None);
            }
            host.clone()
        };
        // L'hôte vient de la Task attestée. Aucune route de tour, ni credential,
        // n'est nécessaire pour relire les mêmes fichiers sur cet hôte provisionné.
        let response = exchange(state, &host, None, operation, Duration::from_secs(30))?;
        let st = state.lock().recover_poison();
        let current = st
            .delegation_store
            .get(&task.task_id)?
            .ok_or("task_unavailable")?;
        super::native_delegation::recheck_remote_dispatch(&st, &current, task)?;
        if current.state != task.state || current.guard_released != task.guard_released {
            return Err("remote_task_changed".into());
        }
        if let OriginProofResult::Sources {
            permission_digest, ..
        } = &response
        {
            use sha2::Digest;
            let expected = format!(
                "{:x}",
                sha2::Sha256::digest(
                    serde_json::to_vec(parent).map_err(|_| "origin_proof_unavailable")?
                )
            );
            if *permission_digest != expected {
                return Err("remote_parent_proof_changed".into());
            }
        }
        Some(response)
    } else {
        parent_operation(
            state,
            owner,
            parent,
            operation,
            Duration::from_secs(30),
            authority_task,
        )?
    };
    match result {
        None => Ok(None),
        Some(OriginProofResult::Sources {
            permission_digest,
            source_error,
        }) => Ok(Some((permission_digest, source_error))),
        _ => Err("origin_proof_unavailable".into()),
    }
}
pub(super) fn prepare_project(
    state: &Arc<Mutex<DaemonState>>,
    owner: &str,
    parent: &bridget_transport::protocol::ProviderPermissions,
    source: bridget_transport::protocol::WorkerSourceBase,
    target_machine: &str,
    project_id: Option<&str>,
    deadline: Instant,
) -> Result<(), String> {
    source_in_parent211(parent, Some(&source))?;
    let budget = deadline
        .saturating_duration_since(Instant::now())
        .min(Duration::from_secs(595));
    if budget.is_zero() {
        return Err("project_preparation_timeout".into());
    }
    let (registry_path, expected, origin_host) = {
        let st = state.lock().recover_poison();
        let registry = AgentRegistry::load_from_path_quiet(st.registry.source().to_path_buf())?;
        (
            registry.source().to_path_buf(),
            registry.machine(target_machine)?.clone(),
            host_for_owner(&st, owner)?,
        )
    };
    // exchange choisit return_context sur la capacité négociée de la connexion
    // réellement utilisée, pas sur un numéro de version ni un ancien snapshot.
    let result = parent_operation(
        state,
        owner,
        parent,
        OriginProofOperation::PrepareProject {
            parent: parent.clone(),
            source: source.clone(),
            target_machine: target_machine.to_owned(),
            project_id: project_id.map(str::to_owned),
            return_context: false,
        },
        budget,
        None,
    )?
    .ok_or("origin_binding_unavailable")?;
    let OriginProofResult::ProjectPrepared {
        preparation_error,
        project,
        ..
    } = result
    else {
        return Err("origin_proof_unavailable".into());
    };
    if let Some(error) = preparation_error {
        return Err(error);
    }
    let Some(project) = project else {
        // Un ancien worker reste utilisable pour un mapping déjà connu. Son
        // succès sans contexte ne prouve pas le raccordement d'un nouveau projet.
        return AgentRegistry::load_from_path_quiet(registry_path)?
            .select_project_mapping(
                target_machine,
                project_id,
                &origin_host,
                Path::new(&source.cwd),
            )
            .map(|_| ())
            .map_err(|_| "project_preparation_context_missing".into());
    };
    if project.target.machine_id != target_machine
        || project.target.worker_id != expected.worker_id
        || project.target.provisioning_revision != expected.provisioning_revision
        || project.credential_fingerprint != expected.credential_fingerprint
    {
        return Err("project_preparation_machine_mismatch".into());
    }
    if project_id.is_some_and(|id| id != project.project_id) {
        return Err("project_mapping_mismatch".into());
    }
    let mapping: crate::registry::ProjectMapping = serde_json::from_value(project.mapping.clone())
        .map_err(|_| "project_mapping_invalid".to_owned())?;
    let mut validated = expected.clone();
    validated
        .mappings
        .insert(project.project_id.clone(), mapping);
    crate::registry::validate_machines(&std::collections::BTreeMap::from([(
        target_machine.to_owned(),
        validated,
    )]))?;
    crate::project_preparation::prepare_until(
        &serde_json::json!({
            "operation":"publish_prepared","registry":registry_path,"machine_id":target_machine,
            "authority":{"worker_id":expected.worker_id,"provisioning_revision":expected.provisioning_revision,
                "credential_fingerprint":expected.credential_fingerprint},
            "origin_host":origin_host,"source_root":crate::lifecycle::source_root(parent,Path::new(&source.cwd))?,"cwd":source.cwd,
            "project_id":project.project_id,"mapping":project.mapping
        }),
        deadline,
    )
}
pub(super) fn catalogue(
    state: &Arc<Mutex<DaemonState>>,
    owner: &str,
    parent: &bridget_transport::protocol::ProviderPermissions,
    blocked: Vec<String>,
) -> Result<Vec<serde_json::Value>, String> {
    let result = parent_operation(
        state,
        owner,
        parent,
        OriginProofOperation::Catalogue {
            parent: parent.clone(),
            blocked,
        },
        Duration::from_secs(30),
        None,
    )?
    .ok_or("origin_binding_unavailable")?;
    match result {
        OriginProofResult::Catalogue { entries, .. } => Ok(entries),
        _ => Err("origin_proof_unavailable".into()),
    }
}
#[derive(PartialEq, Eq)]
enum ParentBindingKind {
    LiveRoute { conn_id: String, instance: String },
    GraphExec { conn_id: String, instance: String },
}

fn parent_operation(
    state: &Arc<Mutex<DaemonState>>,
    owner: &str,
    parent: &bridget_transport::protocol::ProviderPermissions,
    operation: OriginProofOperation,
    budget: Duration,
    interactive_task: Option<&crate::delegation::Task>,
) -> Result<Option<OriginProofResult>, String> {
    let binding = {
        let st = state.lock().recover_poison();
        // Le placement natif est une identité de worker ; le nom affiché
        // par le système peut être différent (par exemple backup / sysle2).
        let host = host_for_owner(&st, owner)?;
        // Une coupure après le contrôle de session peut faire disparaître la route.
        // Comparer sous le même verrou avant tout accès au disque du coordinateur.
        if let Some(task) = interactive_task {
            let placement = task
                .remote_placement
                .as_ref()
                .ok_or("remote_placement_missing")?;
            if host != placement.origin_host {
                return Err("origin_binding_unavailable".into());
            }
        }
        if host == st.host {
            return Ok(None);
        }
        let kind = if let Some(route) = st.router.get_agent(owner) {
            let instance = st
                .conn_instances
                .get(&route.connection_id)
                .cloned()
                .ok_or("origin_binding_unavailable")?;
            ParentBindingKind::LiveRoute {
                conn_id: route.connection_id.clone(),
                instance,
            }
        } else if let Some((conn_id, instance, Some(attested_host))) =
            attested_graph_exec_identity(&st, owner)
            && attested_host == host
            && !st.delegation_store.revoked_agent(owner)?
            && !st.delegation_store.revoked(&instance)?
        {
            // Pendant un redémarrage du client parent (ex. T3 Code), un graphe déjà admis
            // conserve son hôte d'origine attesté sans repli trompeur sur le disque du maître.
            ParentBindingKind::GraphExec { conn_id, instance }
        } else {
            return Err("origin_binding_unavailable".into());
        };
        let worker = st
            .delegation_store
            .for_child(owner)?
            .and_then(|task| task.remote_placement)
            .map(|placement| WorkerIdentity {
                machine_id: placement.machine_id,
                worker_id: placement.worker_id,
                provisioning_revision: placement.provisioning_revision,
            });
        (host, kind, worker)
    };
    let expected_kind = match &operation {
        OriginProofOperation::Sources { .. } => 0,
        OriginProofOperation::PrepareProject { .. } => 1,
        OriginProofOperation::Catalogue { .. } => 2,
        _ => return Err("origin_proof_unavailable".into()),
    };
    let result = exchange(state, &binding.0, binding.2.as_ref(), operation, budget)?;
    let st = state.lock().recover_poison();
    let current_worker = st
        .delegation_store
        .for_child(owner)?
        .and_then(|task| task.remote_placement)
        .map(|placement| WorkerIdentity {
            machine_id: placement.machine_id,
            worker_id: placement.worker_id,
            provisioning_revision: placement.provisioning_revision,
        });
    let binding_valid = match &binding.1 {
        ParentBindingKind::LiveRoute { conn_id, instance } => {
            st.router
                .get_agent(owner)
                .is_some_and(|r| r.connection_id == *conn_id)
                && st.conn_instances.get(conn_id) == Some(instance)
        }
        ParentBindingKind::GraphExec { conn_id, instance } => {
            st.graph_exec_identities
                .get(conn_id)
                .is_some_and(|(o, inst, _)| o == owner && inst == instance)
                && !st.delegation_store.revoked_agent(owner)?
                && !st.delegation_store.revoked(instance)?
        }
    };
    if !binding_valid || host_for_owner(&st, owner)? != binding.0 || current_worker != binding.2 {
        return Err("origin_binding_unavailable".into());
    }
    if binding.2.as_ref().is_some_and(|expected| {
        !worker_is_current(&st, &binding.0)
            || st
                .remote_workers
                .get(&binding.0)
                .is_none_or(|worker| &worker.identity != expected)
    }) {
        return Err("origin_worker_unavailable".into());
    }
    let permission_digest = match (&result, expected_kind) {
        (
            OriginProofResult::Sources {
                permission_digest, ..
            },
            0,
        )
        | (
            OriginProofResult::ProjectPrepared {
                permission_digest, ..
            },
            1,
        )
        | (
            OriginProofResult::Catalogue {
                permission_digest, ..
            },
            2,
        ) => permission_digest,
        _ => return Err("origin_proof_unavailable".into()),
    };
    use sha2::Digest;
    let expected = format!(
        "{:x}",
        sha2::Sha256::digest(serde_json::to_vec(parent).map_err(|_| "origin_proof_unavailable")?)
    );
    if permission_digest != &expected {
        return Err("remote_parent_proof_changed".into());
    }
    Ok(Some(result))
}

#[cfg(test)]
#[path = "origin_proof_tests.rs"]
mod tests;

#[cfg(test)]
mod source211_tests {
    use super::*;
    #[test]
    fn spec211_source_scope_is_refused_before_relay_without_wider_rights() {
        let parent = bridget_transport::protocol::ProviderPermissions {
            version: 1,
            source: "provider_turn".into(),
            run_id: "run".into(),
            provider_session_id: "session".into(),
            provider_instance_id: "instance".into(),
            revision: 1,
            driver: "codex_app_server".into(),
            cwd: "/project/.worktrees/parent".into(),
            runtime_mode: "full-access".into(),
            interaction_mode: "default".into(),
            provider_policy: serde_json::json!({"kind":"codex"}),
        };
        let mut source = bridget_transport::protocol::WorkerSourceBase {
            cwd: parent.cwd.clone(),
            expected_base_commit: None,
            workspace: None,
            workload: bridget_transport::protocol::AutoDelegateWorkload::General,
        };
        assert!(source_in_parent211(&parent, Some(&source)).is_ok());
        source.cwd = "/project/.worktrees/parent/sub".into();
        assert!(source_in_parent211(&parent, Some(&source)).is_ok());
        for cwd in [
            "/project",
            "/project/.worktrees/sibling",
            "/project/.worktrees/parent/../sibling",
            "relative",
        ] {
            source.cwd = cwd.into();
            assert_eq!(
                source_in_parent211(&parent, Some(&source)),
                Err("cwd_outside_parent_project".into())
            );
        }
    }
}

// Même corrélation sur le maître et la source, sans contenu de mission ni stderr.
fn preparation_failure_diagnostic279(
    correlation: &str,
    source: &str,
    target: &str,
    code: &str,
    at: i64,
) -> Option<serde_json::Value> {
    if Uuid::parse_str(correlation).is_err()
        || code != "project_preparation_process_failed"
        || [source, target].iter().any(|h| {
            h.len() > 255 || h.chars().any(char::is_control) || !bridget_core::host_is_attested(h)
        })
    {
        return None;
    }
    Some(
        serde_json::json!({"version":1,"scope":"this_request","correlation_id":correlation,
        "source_machine":source,"target_machine":target,"code":code,"observed_at_unix":at}),
    )
}
#[cfg(test)]
#[test]
fn spec279_preparation_master_log_joins_source_without_free_text() {
    let id = "27900000-0000-4000-8000-000000000001";
    let log = preparation_failure_diagnostic279(
        id,
        "source",
        "target",
        "project_preparation_process_failed",
        123,
    )
    .unwrap();
    assert_eq!(log["correlation_id"], id);
    assert_eq!(log["observed_at_unix"], 123);
    assert_eq!(log["source_machine"], "source");
    assert_eq!(log["target_machine"], "target");
    assert!(
        preparation_failure_diagnostic279(id, "source", "target", "private stderr", 123).is_none()
    );
    assert!(
        preparation_failure_diagnostic279(
            "private token",
            "source",
            "target",
            "project_preparation_process_failed",
            123
        )
        .is_none()
    );
    assert!(
        preparation_failure_diagnostic279(
            id,
            "private\nhost",
            "target",
            "project_preparation_process_failed",
            123
        )
        .is_none()
    );
}
