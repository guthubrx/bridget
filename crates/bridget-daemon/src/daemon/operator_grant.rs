//! Mandat explicite d'une personne à un client de commande.
//! Le client n'atteste aucune politique fournisseur, même pour lui-même.
use super::*;
use bridget_transport::protocol::{
    CommunicationProject, CommunicationProjectSource, PresenceMode, ProviderPermissions,
};

pub(super) fn require_human(st: &DaemonState, conn: &str) -> Result<(), String> {
    if st.connection_roles.get(conn) != Some(&ConnectionRole::Client)
        || control_client_actor(st, conn).is_none()
        || st.conn_names.contains_key(conn)
        || !st
            .client_negotiations
            .get(conn)
            .is_some_and(|c| c.capabilities.contains(&ClientCapability::ControlStateV1))
    {
        return Err("human_principal_required".into());
    }
    Ok(())
}

#[derive(PartialEq, Eq)]
struct Binding {
    connection: String,
    instance: String,
    project: CommunicationProject,
}

fn registered(st: &DaemonState, agent: &str, host: &str) -> Result<Binding, String> {
    let route = st.router.get_agent(agent).ok_or("agent_unavailable")?;
    let connection = route.connection_id.clone();
    let (owner, instance) = live_connection_identity(st, &connection).ok_or("agent_unavailable")?;
    let p = st.presences.get(&instance).ok_or("agent_unavailable")?;
    if owner != agent
        || p.transport != "operator"
        || p.agent_type != "operator"
        || p.mode != Some(PresenceMode::Cli)
        || p.host != host
        || !bridget_core::host_is_attested(host)
        || st.conn_hosts.get(&connection).map(String::as_str) != Some(host)
        || st.auxiliary_connections.contains(&connection)
        || st.managed_by_instance.contains_key(&instance)
        || st.delegation_store.for_child(agent)?.is_some()
    {
        return Err("operator_binding_required".into());
    }
    let project = st
        .communication_projects
        .get(&connection)
        .and_then(|v| v.0.clone())
        .filter(|p| p.host == host)
        .ok_or("operator_project_required")?;
    Ok(Binding {
        connection,
        instance,
        project,
    })
}

pub(super) fn grant(
    state: &Arc<Mutex<DaemonState>>,
    conn: &str,
    agent: &str,
    host: &str,
    cwd: &str,
    posture: SpawnPosture,
) -> Result<Value, String> {
    let path = Path::new(cwd);
    if !path.is_absolute()
        || path.parent().is_none()
        || path
            .components()
            .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return Err("cwd_unavailable".into());
    }
    let decision = Uuid::new_v4();
    let (binding, local) = {
        let mut st = state.lock().recover_poison();
        require_human(&st, conn)?;
        let b = registered(&st, agent, host)?;
        st.operator_grants_in_progress
            .insert(agent.to_owned(), decision);
        (b, st.host == host)
    };
    // Ne jamais résoudre le chemin du poste sur le disque du maître.
    let project = if local {
        if path.canonicalize().ok().as_deref() != Some(path) {
            Err("cwd_unavailable".to_owned())
        } else {
            Ok(crate::communication::resolve_communication_project(
                cwd,
                host,
                CommunicationProjectSource::Git,
                None,
            ))
        }
    } else {
        super::super::origin_proof::communication_project(
            state,
            host,
            cwd,
            CommunicationProjectSource::Git,
            None,
        )
    };
    let mut st = state.lock().recover_poison();
    if st.operator_grants_in_progress.get(agent) != Some(&decision) {
        return Err("operator_grant_changed".into());
    }
    st.operator_grants_in_progress.remove(agent);
    if project?.as_ref() != Some(&binding.project) {
        return Err("operator_project_required".into());
    }
    require_human(&st, conn)?;
    if registered(&st, agent, host)? != binding
        || (!local && !super::super::origin_proof::worker_is_current(&st, host))
    {
        return Err("operator_binding_required".into());
    }
    let write = posture == SpawnPosture::Development;
    let mandate = ProviderPermissions {
        version: 1,
        source: "operator_grant".into(),
        run_id: decision.to_string(),
        provider_session_id: agent.into(),
        provider_instance_id: binding.instance,
        revision: 1,
        driver: "operator".into(),
        cwd: cwd.into(),
        runtime_mode: "approval-required".into(),
        interaction_mode: if write { "default" } else { "plan" }.into(),
        provider_policy: json!({"kind":"project","write":write,"network":false}),
    };
    bridget_transport::protocol::validate_permissions(&mandate, false)?;
    st.delegation_store
        .set_mandate(&mandate, &binding.project, posture)?;
    Ok(
        json!({"version":1,"status":"granted","agent_id":agent,"host":host,"cwd":cwd,"posture":posture,"operator":true}),
    )
}

/// Nom réservé à la clé que la commande dépose sur son propre poste.
pub(crate) const ACCESS_PROOF: &str = "desktop-access";

/// Une personne ouvre ou ferme l'accès complet d'un poste entier. Aucun agent
/// ni Bridget Desktop lui-même ne peut émettre cette décision. L'ouverture
/// exige une clé retrouvée sur ce poste : un autre poste ne peut pas la prendre.
pub(super) fn access(
    state: &Arc<Mutex<DaemonState>>,
    conn: &str,
    host: &str,
    full: bool,
    proof: Option<&bridget_transport::protocol::IdentityCredential>,
) -> Result<Value, String> {
    let authorized = |st: &DaemonState| -> Result<(), String> {
        require_human(st, conn)?;
        if control_client_actor(st, conn) != Some("cli")
            || st.peer_uids.get(conn).copied() != Some(bridget_transport::fsutil::effective_uid())
        {
            return Err("human_principal_required".into());
        }
        Ok(())
    };
    {
        let st = state.lock().recover_poison();
        authorized(&st)?;
        if !bridget_core::host_is_attested(host) {
            return Err("operator_host_required".into());
        }
    }
    if full {
        let proof = proof.ok_or("operator_host_required")?;
        if !super::super::origin_proof::holds_credential(
            state,
            host,
            ACCESS_PROOF,
            ACCESS_PROOF,
            proof,
        )? {
            return Err("operator_host_required".into());
        }
    }
    let clients = {
        let mut st = state.lock().recover_poison();
        authorized(&st)?;
        st.delegation_store.set_operator_host(host, full)?;
        let clients = st
            .presences
            .iter()
            .filter(|(_, p)| p.transport == "operator" && p.host == host)
            .map(|(instance, p)| (instance.clone(), p.name.clone()))
            .collect::<Vec<_>>();
        // Une décision plus ancienne encore en vérification ne survit pas.
        for (_, agent) in &clients {
            st.operator_grants_in_progress.remove(agent);
        }
        st.conn_instances
            .iter()
            .filter(|(_, instance)| clients.iter().any(|(known, _)| known == *instance))
            .map(|(conn, _)| conn.clone())
            .collect::<Vec<_>>()
    };
    if full && !clients.is_empty() {
        // La décision est enregistrée : ne pas faire attendre sa réponse. Un
        // client pas encore prêt recevra son mandat à sa prochaine annonce.
        let state = state.clone();
        let _ = std::thread::Builder::new()
            .name("bridget-desktop-access".into())
            .spawn(move || {
                for client in clients {
                    // Un poste occupé répond d'habitude à l'essai suivant.
                    for pause in [1, 3, 6, 0] {
                        let Err(code) = open(&state, &client) else {
                            break;
                        };
                        warn!("mandat de Bridget Desktop non établi : {code}");
                        if pause == 0
                            || !matches!(
                                code.as_str(),
                                "origin_worker_unavailable"
                                    | "origin_proof_busy"
                                    | "origin_proof_unavailable"
                            )
                        {
                            break;
                        }
                        std::thread::sleep(std::time::Duration::from_secs(pause));
                    }
                }
            });
    }
    Ok(
        json!({"version":1,"status":if full {"granted"} else {"revoked"},"host":host,"access":"full"}),
    )
}

fn eligible(st: &DaemonState, conn: &str) -> Result<Option<Binding>, String> {
    if cfg!(feature = "operator-recovery") {
        return Ok(None);
    }
    let Some((agent, instance)) = live_connection_identity(st, conn) else {
        return Ok(None);
    };
    let Some(host) = st
        .presences
        .get(&instance)
        .filter(|p| p.transport == "operator")
        .map(|p| p.host.clone())
    else {
        return Ok(None);
    };
    if !st.delegation_store.operator_host(&host)?
        || st.delegation_store.revoked_agent(&agent)?
        || st.delegation_store.revoked(&instance)?
        || st.operator_grants_in_progress.contains_key(&agent)
        || st.delegation_store.own_decision(&agent, &instance)?
    {
        return Ok(None);
    }
    registered(st, &agent, &host).map(Some)
}

/// Établir le mandat complet d'un projet reconnu, depuis la décision prise pour
/// son poste. Appelé à l'annonce du projet, jamais pendant une simple lecture.
/// Une décision propre à ce client l'emporte. Vrai si un mandat a été écrit.
pub(crate) fn open(state: &Arc<Mutex<DaemonState>>, conn: &str) -> Result<bool, String> {
    let (agent, binding, credential) = {
        let st = state.lock().recover_poison();
        let Some(binding) = eligible(&st, conn)? else {
            return Ok(false);
        };
        let (agent, _) = live_connection_identity(&st, conn).ok_or("agent_unavailable")?;
        let credential = st
            .identity_credentials
            .get(conn)
            .cloned()
            .ok_or("operator_host_required")?;
        (agent, binding, credential)
    };
    // Le nom du poste est déclaré par le client. Sa clé, elle, ne peut se
    // trouver que sur la machine où il tourne.
    if !super::super::origin_proof::holds_credential(
        state,
        &binding.project.host,
        &agent,
        &binding.instance,
        &credential,
    )? {
        return Err("operator_host_required".into());
    }
    let st = state.lock().recover_poison();
    if eligible(&st, conn)?.as_ref() != Some(&binding) {
        return Err("operator_grant_changed".into());
    }
    // Un dépôt est rattaché par son dossier `.git` : le projet est son parent.
    let root = Path::new(&binding.project.root);
    let cwd = if root.ends_with(".git") {
        root.parent().unwrap_or(root)
    } else {
        root
    };
    let mandate = ProviderPermissions {
        version: 1,
        source: "operator_grant".into(),
        run_id: Uuid::new_v4().to_string(),
        provider_session_id: agent,
        provider_instance_id: binding.instance.clone(),
        revision: 1,
        driver: "operator".into(),
        cwd: cwd.to_string_lossy().into_owned(),
        runtime_mode: "full-access".into(),
        interaction_mode: "default".into(),
        provider_policy: bridget_transport::protocol::operator_full_policy(),
    };
    bridget_transport::protocol::validate_permissions(&mandate, false)?;
    st.delegation_store
        .set_mandate(&mandate, &binding.project, SpawnPosture::Development)?;
    Ok(true)
}

pub(super) fn current(
    st: &DaemonState,
    agent: &str,
    instance: &str,
) -> Result<Option<ProviderPermissions>, String> {
    let Some((project, mandate)) = st.delegation_store.operator_mandate(agent, instance)? else {
        return Ok(None);
    };
    let b = registered(st, agent, &project.host)?;
    if b.instance != instance
        || b.project != project
        || mandate.source != "operator_grant"
        || mandate.provider_session_id != agent
        || mandate.provider_instance_id != instance
    {
        return Err("operator_binding_required".into());
    }
    bridget_transport::protocol::validate_permissions(&mandate, false)?;
    Ok(Some(mandate))
}

/// Le mandat qui a lancé ce travail est-il toujours enregistré ? Un travail déjà
/// commencé continue quand Bridget Desktop est fermé : au redémarrage du service,
/// son client n'est pas encore revenu. Seul un retrait l'arrête.
pub(super) fn still_recorded(st: &DaemonState, task: &Task) -> Result<(), String> {
    let Some(frozen) = task
        .permission_snapshot
        .as_ref()
        .map(|s| &s.parent)
        .filter(|p| p.source == "operator_grant")
    else {
        return recheck(st, task);
    };
    let recorded = st
        .delegation_store
        .operator_mandate(&task.owner, &task.owner_instance)
        .ok()
        .flatten()
        .map(|(_, mandate)| mandate);
    if st.delegation_store.revoked_agent(&task.owner)?
        || st.delegation_store.revoked(&task.owner_instance)?
        || recorded.as_ref() != Some(frozen)
        || bridget_transport::protocol::validate_permissions(frozen, false).is_err()
    {
        return Err("permission_not_inherited".into());
    }
    Ok(())
}

pub(super) fn recheck(st: &DaemonState, task: &Task) -> Result<(), String> {
    let parent = task.permission_snapshot.as_ref().map(|s| &s.parent);
    let Some(frozen) = parent.filter(|p| p.source == "operator_grant") else {
        // Un instantané absent ou remplacé ne transforme pas un client de commande
        // en session de modèle. Les anciennes tâches sans mandat restent distinctes.
        if st
            .presences
            .get(&task.owner_instance)
            .is_some_and(|p| p.transport == "operator")
            || (parent.is_none()
                && st
                    .delegation_store
                    .operator_mandate(&task.owner, &task.owner_instance)?
                    .is_some())
        {
            return Err("permission_not_inherited".into());
        }
        return Ok(());
    };
    if st.delegation_store.revoked_agent(&task.owner)?
        || st.delegation_store.revoked(&task.owner_instance)?
        || current(st, &task.owner, &task.owner_instance)?.as_ref() != Some(frozen)
    {
        return Err("permission_not_inherited".into());
    }
    Ok(())
}

/// Une révision change entre l'enregistrement de la mission et sa remise.
/// Si un suivi existe, seule la lecture de cette demande reste nécessaire.
/// Ne jamais déduire une admission de la seule date d'émission.
pub(super) fn prevent_delivery(
    st: &mut DaemonState,
    task: &mut Task,
    code: &str,
    now: i64,
) -> Result<(), String> {
    let tracked = st
        .store
        .get_request(&task.mission)
        .map_err(|e| e.to_string())?;
    if let Some(tracked) = tracked {
        if tracked.sender != task.owner
            || tracked.target != task.child
            || !st
                .delegation_store
                .for_mission(&task.mission)?
                .is_some_and(|v| v.task_id == task.task_id && v.round == task.round)
        {
            return fail_quota_task(st, task, "native_mission_invalid", now);
        }
        task.mission_deadline_at.get_or_insert_with(|| {
            tracked
                .created_at
                .saturating_add(task.reply_timeout.unwrap_or(MISSION_REPLY_LIMIT_SECS))
        });
        task.state = "working".into();
        return st.delegation_store.save(task);
    }
    if matches!(code, "agent_unavailable" | "operator_project_required")
        && parent_relink_pending(
            "native_sender_primary_absent",
            // Après un redémarrage, le client a le même délai pour revenir.
            task.mission_issued_at
                .unwrap_or(task.created_at)
                .max(st.started_at_unix),
            now,
        )
    {
        return Ok(());
    }
    fail_quota_task(st, task, code, now)
}
