//! Admission d'une nouvelle tâche dans une conversation close.
//! L'adresse d'agent reste stable ; chaque mission et instance garde sa propre autorité.
use super::*;
use crate::delegation::SessionResume;
use bridget_transport::protocol::{
    ResolvedAgentDefinition, WorkerCapability, WorkerSessionResume, validate_session_resume,
};

pub(super) const ROUTE: &str = "resume_route_unavailable";
pub(super) const WORKSPACE: &str = "resume_workspace_missing";
const UNAVAILABLE: &str = "resume_task_unavailable";
const ACTIVE: &str = "resume_task_active";

// Après un refus de négociation confirmé avant tout envoi, le nouveau
// processus n'a pas enregistré de session. Seule la référence précédente
// est réutilisable. Les droits et le dossier restent contrôlés par source et check.
pub(super) fn session_child(task: &Task) -> &str {
    if let Some(prior) = &task.session_resume
        && task.remote_placement.is_some()
        && task.state == "failed"
        && task.cleanup_done
        && (!task.guarded || task.guard_released)
        && task.round == 1
        && task.session_resumed.is_none()
        && !task.remote_session_saved
        && task.started_at.is_none()
        && task.mission_issued_at.is_none()
        && task.result.is_none()
        && task.error.as_deref() == Some("remote_start_failed:negotiation_failed:exit=1")
        && uuid::Uuid::parse_str(&prior.child_id).is_ok()
    {
        return &prior.child_id;
    }
    &task.child
}

pub(super) fn link(task: &Task) -> SessionResume {
    SessionResume {
        root_task_id: task.conversation().into(),
        child_id: session_child(task).into(),
    }
}

pub(super) fn eligible(task: &Task) -> bool {
    !requests_neutral_context(&task.request)
        && task.commit_view_prepare.is_none()
        && task.workspace.as_ref().is_none_or(|record| {
            matches!(
                record.strategy,
                crate::delegation::WorkspaceStrategy::Worktree
            )
        })
        && !matches!(
            task.request,
            NativeDelegationRequest::Delegate {
                workspace: Some(WorkspaceRequest::CommitView {}),
                ..
            }
        )
}

fn source(
    st: &DaemonState,
    owner: &str,
    instance: &str,
    id: &str,
    cwd: &str,
    workspace: Option<&WorkspaceRequest>,
    context: Option<MissionContext>,
) -> Result<Task, String> {
    let old = st.delegation_store.get(id)?.ok_or(UNAVAILABLE)?;
    if !can_own_task(st, &old, owner, instance)?
        || context.is_some()
        || !eligible(&old)
        || matches!(workspace, Some(WorkspaceRequest::CommitView {}))
    {
        return Err(UNAVAILABLE.into());
    }
    if !old.terminal()
        || !old.cleanup_done
        || old.idle_deadline_at.is_some()
        || old.guarded && !old.guard_released
        || st.router.get_agent(&old.child).is_some()
        || st
            .managed_spawns
            .values()
            .any(|spawn| spawn.lease.name == old.child)
        || st
            .presences
            .values()
            .any(|p| p.name == old.child && matches!(p.state.as_str(), "connected" | "busy"))
        || st
            .fleet
            .desired_entry(&old.child)
            .map_err(|_| ACTIVE)?
            .is_some_and(|entry| entry.lifecycle_state == DesiredLifecycleState::Running)
        || st.delegation_store.child_closure_pending(id)?
        || st.delegation_store.live_conversation(old.conversation())?
    {
        return Err(ACTIVE.into());
    }
    let NativeDelegationRequest::Delegate {
        cwd: original,
        workspace: strategy,
        ..
    } = &old.request
    else {
        return Err(UNAVAILABLE.into());
    };
    let invalid_workspace = if old.workspace.is_some() {
        "workspace_path_unsafe"
    } else {
        WORKSPACE
    };
    if original != cwd {
        return Err(invalid_workspace.into());
    }
    match (strategy, workspace, &old.workspace) {
        (
            None | Some(WorkspaceRequest::Shared {}),
            None | Some(WorkspaceRequest::Shared {}),
            None,
        ) => {}
        (
            Some(WorkspaceRequest::Worktree { .. }),
            Some(WorkspaceRequest::Worktree { branch, .. }),
            Some(record),
        ) if branch.as_ref().is_none_or(|name| name == &record.branch)
            && Path::new(&old.cwd).starts_with(&record.path) => {}
        _ => return Err(invalid_workspace.into()),
    }
    if old.remote_placement.is_none()
        && old.workspace.is_none()
        && (!Path::new(&old.cwd).is_dir()
            || std::fs::canonicalize(&old.cwd).ok().as_deref() != Some(Path::new(&old.cwd)))
    {
        return Err(WORKSPACE.into());
    }
    if old.child_instance.is_none() || uuid::Uuid::parse_str(&old.child).is_err() {
        return Err("resume_session_missing".into());
    }
    if let Some(remote) = &old.remote_placement {
        let provision = st.registry.machine(&remote.machine_id).map_err(|_| ROUTE)?;
        let worker = st.remote_workers.get(&remote.machine_id).ok_or(ROUTE)?;
        if provision.worker_id != remote.worker_id
            || !worker
                .capabilities
                .contains(&WorkerCapability::SessionResumeV1)
        {
            return Err(ROUTE.into());
        }
    }
    Ok(old)
}

/// Choisir l'adresse conservée de cette conversation. Pour une ancienne
/// conversation qui a déjà changé d'adresse, un mandat actif porté par une
/// génération attestée désigne l'agent que l'utilisateur a habilité.
pub(super) fn stable_agent(st: &DaemonState, source: &Task) -> Result<String, String> {
    let latest = st
        .delegation_store
        .latest_conversation_task(source.conversation())?
        .ok_or(UNAVAILABLE)?;
    if latest.owner != source.owner {
        return Err(UNAVAILABLE.into());
    }
    let previous_session_child = session_child(&latest);
    // Une réservation ancienne refusée avant le démarrage n'a jamais donné
    // une nouvelle adresse utilisable à l'utilisateur.
    let latest = if previous_session_child != latest.child {
        st.delegation_store
            .for_child(previous_session_child)?
            .filter(|task| {
                task.owner == source.owner && task.conversation() == source.conversation()
            })
            .ok_or(UNAVAILABLE)?
    } else if latest.child_instance.is_none() {
        source.clone()
    } else {
        latest
    };
    let store = crate::agent_profile::AgentProfileStore::open(&st.db_path)
        .map_err(|_| "storage_unavailable")?;
    let mut holders = Vec::new();
    for agent in store
        .active_grant_agents()
        .map_err(|_| "storage_unavailable")?
    {
        if let Some(previous) = st.delegation_store.for_child(&agent)?
            && previous.owner == source.owner
            && previous.conversation() == source.conversation()
        {
            holders.push(previous);
        }
    }
    // Une ancienne conversation peut avoir plusieurs concessions distinctes.
    // Ne jamais les fusionner ni adopter l'adresse d'un autre agent.
    let candidate = match holders.len() {
        0 => latest,
        1 => holders.pop().unwrap(),
        _ => return Err("resume_identity_conflict".into()),
    };
    let child = &candidate.child;
    if !candidate.terminal()
        || !candidate.cleanup_done
        || candidate.idle_deadline_at.is_some()
        || candidate.guarded && !candidate.guard_released
        || uuid::Uuid::parse_str(child).is_err()
        || st.router.get_agent(child).is_some()
        || st
            .managed_spawns
            .values()
            .any(|spawn| &spawn.lease.name == child)
        || st
            .presences
            .values()
            .any(|p| &p.name == child && matches!(p.state.as_str(), "connected" | "busy"))
        || st
            .delegation_store
            .child_closure_pending(&candidate.task_id)?
    {
        return Err(ACTIVE.into());
    }
    if st
        .fleet
        .desired_entry(child)
        .map_err(|_| ACTIVE)?
        .is_some_and(|entry| entry.lifecycle_state != DesiredLifecycleState::Stopped)
    {
        return Err(ACTIVE.into());
    }
    Ok(child.clone())
}

/// Une ancienne entrée arrêtée ne peut être relancée que si elle atteste la
/// même conversation. Chaque lancement reçoit sa propre commande et instance.
pub(super) fn needs_stable_relaunch(st: &DaemonState, task: &Task) -> Result<bool, String> {
    if task.session_resume.is_none() || st.fleet.knows_command(&task.task_id) {
        return Ok(false);
    }
    let Some(entry) = st.fleet.desired_entry(&task.child).map_err(|_| ACTIVE)? else {
        return Ok(false);
    };
    if entry.lifecycle_state != DesiredLifecycleState::Stopped {
        return Err(ACTIVE.into());
    }
    let prior_id = entry
        .agent_link
        .as_ref()
        .and_then(|link| link.delegation_id.as_deref())
        .unwrap_or(&entry.command_id);
    let prior = st.delegation_store.get(prior_id)?.ok_or(UNAVAILABLE)?;
    if prior.child != task.child
        || prior.owner != task.owner
        || prior.conversation() != task.conversation()
        || !prior.terminal()
        || !prior.cleanup_done
        || (prior.guarded && !prior.guard_released)
    {
        return Err(UNAVAILABLE.into());
    }
    Ok(true)
}

/// Relire le choix d'origine, y compris si l'appelant omet tous les axes.
/// Le canon public reste celui reçu. Seule la sélection devient contrainte.
pub(super) fn pin(
    st: &DaemonState,
    owner: &str,
    instance: &str,
    registry: &AgentRegistry,
    request: &AutoDelegateV2,
) -> Result<Option<AutoDelegateV2>, String> {
    let Some(id) = request.resume_task_id.as_deref() else {
        return Ok(None);
    };
    let old = source(
        st,
        owner,
        instance,
        id,
        &request.cwd,
        request.workspace.as_ref(),
        request.context,
    )?;
    let NativeDelegationRequest::Delegate {
        request_id,
        agent_type,
        model,
        machine_id,
        project_id,
        ..
    } = &old.request
    else {
        return Err(UNAVAILABLE.into());
    };
    let receipt = st
        .delegation_store
        .auto_admission_receipt(owner, request_id)?;
    let chosen = if let Some(receipt) = receipt.filter(|r| r.metadata_version == 2) {
        let plan = frozen_routing_plan(&receipt).map_err(|_| ROUTE)?;
        let index = routing_choice_index(&plan, receipt.candidate_id.as_deref().ok_or(ROUTE)?)
            .map_err(|_| ROUTE)?;
        Some(plan.candidates[index].clone())
    } else {
        None
    };
    let mut candidates = registry
        .routing_candidates()
        .ok_or(ROUTE)?
        .into_iter()
        .filter(|c| {
            c.enabled
                && &c.agent_type == agent_type
                && &c.model == model
                && machine_id.as_ref().map_or_else(
                    || routing_is_local(&c.machine_id, &st.host),
                    |m| m == &c.machine_id,
                )
                && chosen.as_ref().is_none_or(|prior| {
                    prior.connection_id == c.connection_id
                        && prior.engine == c.engine
                        && prior.machine_id == c.machine_id
                })
        });
    let candidate = candidates.next().ok_or(ROUTE)?;
    let pin = request.pin.as_ref();
    let conflicts =
        |asked: &Option<String>, expected: &String| asked.as_ref().is_some_and(|v| v != expected);
    if candidates.next().is_some()
        || request.project_id.is_some() && &request.project_id != project_id
        || conflicts(&request.machine_id, &candidate.machine_id)
        || conflicts(&request.engine, &candidate.engine)
        || conflicts(&request.model, model)
        || conflicts(&request.connection_id, &candidate.connection_id)
        || pin.is_some_and(|pin| {
            conflicts(&pin.machine_id, &candidate.machine_id)
                || conflicts(&pin.model, model)
                || conflicts(&pin.engine, &candidate.engine)
        })
    {
        return Err(ROUTE.into());
    }
    let mut pinned = request.clone();
    pinned.project_id = project_id.clone();
    pinned.machine_id = Some(candidate.machine_id);
    pinned.connection_id = Some(candidate.connection_id);
    pinned.engine = Some(candidate.engine);
    pinned.model = Some(candidate.model);
    Ok(Some(pinned))
}

/// Appelé avant Prepare et de nouveau sous le verrou du puits d'insertion.
pub(super) fn check(
    st: &DaemonState,
    owner: &str,
    instance: &str,
    request: &NativeDelegationRequest,
) -> Result<Option<Task>, String> {
    let NativeDelegationRequest::Delegate {
        resume_task_id,
        machine_id,
        project_id,
        agent_type,
        model,
        cwd,
        context,
        workspace,
        fallback,
        ..
    } = request
    else {
        return Err(UNAVAILABLE.into());
    };
    validate_session_resume(resume_task_id.as_deref())?;
    let Some(id) = resume_task_id else {
        return Ok(None);
    };
    let old = source(st, owner, instance, id, cwd, workspace.as_ref(), *context)?;
    let NativeDelegationRequest::Delegate {
        machine_id: machine,
        project_id: project,
        agent_type: agent,
        model: original,
        ..
    } = &old.request
    else {
        return Err(UNAVAILABLE.into());
    };
    if !fallback.is_empty()
        || machine != machine_id
        || project != project_id
        || agent != agent_type
        || model != original
        || !matches!(
            old.definition.protocol.as_str(),
            "codex_app_server" | "claude_stream_json" | "acp"
        )
    {
        return Err(ROUTE.into());
    }
    if old.remote_placement.is_none() {
        let target = st
            .registry
            .resolved_definition(agent_type)
            .map_err(|_| ROUTE)?;
        verify_target(&old, &target, Path::new(&old.cwd))?;
        let root = st
            .db_path
            .parent()
            .ok_or("resume_session_missing")?
            .join("sessions");
        if crate::native_session::load(&root, &old.child, &old.definition.protocol).is_none() {
            return Err("resume_session_missing".into());
        }
        if target.protocol == "codex_app_server" {
            crate::provider_program_compat::resume_observation(
                &target.command,
                target.capabilities.observed.as_ref(),
                &st.source_env,
            )
            .map_err(|_| "resume_capability_unavailable")?;
        }
    }
    Ok(Some(old))
}

pub(super) fn verify_target(
    old: &Task,
    target: &ResolvedAgentDefinition,
    cwd: &Path,
) -> Result<(), String> {
    let prior = &old.definition;
    if prior.protocol != target.protocol
        || prior.command != target.command
        || prior.pass_env != target.pass_env
        || prior.forbidden_env != target.forbidden_env
        || prior.claude_config_dir != target.claude_config_dir
        || prior.codex_home != target.codex_home
        || prior.antigravity_home != target.antigravity_home
    {
        return Err(ROUTE.into());
    }
    if cwd != Path::new(&old.cwd) {
        return Err(WORKSPACE.into());
    }
    Ok(())
}

pub(super) fn worker_request(child: &str, task: &Task) -> WorkerSessionResume {
    let worktree = task.workspace.as_ref().map(|record| {
        let mut anchor = record.clone();
        anchor.commits.clear();
        json!(anchor)
    });
    WorkerSessionResume {
        child_id: child.into(),
        execution_cwd: task.cwd.clone(),
        worktree,
    }
}
