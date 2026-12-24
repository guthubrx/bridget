//! Admission d'une nouvelle tâche dans une conversation close.
//! Aucune permission ni identité d'enfant n'est héritée.
use super::*;
use crate::delegation::{SessionResume, WorkspaceStrategy};
use bridget_transport::protocol::{
    ResolvedAgentDefinition, WorkerSessionResume, validate_session_resume,
};

pub(super) const ROUTE: &str = "resume_route_unavailable";
pub(super) const WORKSPACE: &str = "resume_workspace_missing";
const UNAVAILABLE: &str = "resume_task_unavailable";
const ACTIVE: &str = "resume_task_active";

fn conversation(task: &Task) -> &str {
    // Un repli attesté commence une conversation distincte. Sans preuve
    // d'issue, conserver le verrou de la conversation demandée.
    task.session_resume
        .as_ref()
        .filter(|_| {
            task.session_resumed != Some(false)
                || (task.state == "failed"
                    && task.error.as_deref() == Some("resume_session_missing")
                    && task.mission_issued_at.is_none())
        })
        .map_or(&task.task_id, |resume| &resume.root_task_id)
}

pub(super) fn link(task: &Task) -> SessionResume {
    SessionResume {
        root_task_id: conversation(task).into(),
        child_id: task.child.clone(),
    }
}

/// Une reprise donne un nouvel identifiant au même agent. Le rôle donné par
/// l'utilisateur le suit, y compris après une reprise échouée puis recommencée.
/// Le propriétaire de la tâche a déjà été vérifié. Un seul identifiant le garde.
pub(super) fn keep_advisor(st: &DaemonState, old: &Task, new: &Task) -> Result<(), String> {
    let conn = st.store.connection();
    for agent in crate::advisors::agents(conn).map_err(|error| error.to_string())? {
        let holder = st.delegation_store.for_child(&agent)?;
        if agent == new.child
            || holder.is_none_or(|task| {
                task.owner != old.owner
                    || (agent != old.child && conversation(&task) != conversation(old))
            })
        {
            continue;
        }
        crate::advisors::follow(conn, &agent, &new.child, unix_timestamp())
            .map_err(|error| error.to_string())?;
    }
    Ok(())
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
        || requests_neutral_context(&old.request)
        || old.commit_view_prepare.is_some()
        || matches!(workspace, Some(WorkspaceRequest::CommitView {}))
        || old
            .workspace
            .as_ref()
            .is_some_and(|w| matches!(w.strategy, WorkspaceStrategy::CommitView))
        || matches!(
            old.request,
            NativeDelegationRequest::Delegate {
                workspace: Some(WorkspaceRequest::CommitView {}),
                ..
            }
        )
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
        || st.delegation_store.live_conversation(conversation(&old))?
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
    Ok(old)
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
    if candidates.next().is_some()
        || request
            .project_id
            .as_ref()
            .is_some_and(|p| project_id.as_ref() != Some(p))
        || [
            (request.machine_id.as_ref(), &candidate.machine_id),
            (
                pin.and_then(|p| p.machine_id.as_ref()),
                &candidate.machine_id,
            ),
            (request.engine.as_ref(), &candidate.engine),
            (pin.and_then(|p| p.engine.as_ref()), &candidate.engine),
            (request.model.as_ref(), model),
            (pin.and_then(|p| p.model.as_ref()), model),
            (request.connection_id.as_ref(), &candidate.connection_id),
        ]
        .into_iter()
        .any(|(asked, expected)| asked.is_some_and(|v| v != expected))
    {
        return Err(ROUTE.into());
    }
    if let Some(remote) = &old.remote_placement
        && !st
            .remote_workers
            .get(&remote.machine_id)
            .is_some_and(|worker| {
                worker
                    .capabilities
                    .contains(&bridget_transport::protocol::WorkerCapability::SessionResumeV1)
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
        resume_fallback_context,
        task,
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
    validate_session_resume(
        resume_task_id.as_deref(),
        resume_fallback_context.as_ref(),
        task,
    )?;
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
    if let Some(remote) = &old.remote_placement {
        let provision = st.registry.machine(&remote.machine_id).map_err(|_| ROUTE)?;
        if provision.worker_id != remote.worker_id
            || !st
                .remote_workers
                .get(&remote.machine_id)
                .is_some_and(|session| {
                    session
                        .capabilities
                        .contains(&bridget_transport::protocol::WorkerCapability::SessionResumeV1)
                })
        {
            return Err(ROUTE.into());
        }
    } else {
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
        if resume_fallback_context.is_none()
            && crate::native_session::load(&root, &old.child, &old.definition.protocol).is_none()
        {
            return Err("resume_session_missing".into());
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

pub(super) fn worker_request(
    child: &str,
    task: &Task,
    fallback_allowed: bool,
) -> WorkerSessionResume {
    let worktree = task.workspace.as_ref().map(|record| {
        let mut anchor = record.clone();
        anchor.commits.clear();
        json!(anchor)
    });
    WorkerSessionResume {
        child_id: child.into(),
        execution_cwd: task.cwd.clone(),
        fallback_allowed,
        worktree,
    }
}
