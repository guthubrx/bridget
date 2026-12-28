//! Résolution de la destination. L'admission et les reçus restent ceux de request_role.
use super::*;

pub(super) type Candidate = (SpecialistRecord, bool, u64);

fn available(st: &DaemonState, person: &SpecialistRecord, project: &str) -> Option<u8> {
    if !person.enabled
        || person.budget.max_duration_secs == Some(0)
        || person.budget.max_facturable_tokens == Some(0)
    {
        return None;
    }
    if let Some((_, instance)) = st
        .router
        .get_agent(&person.agent_id)
        .and_then(|route| live_connection_identity(st, &route.connection_id))
    {
        return match st.presences.get(&instance)?.state.as_str() {
            "connected" => Some(0),
            "busy" => Some(1),
            _ => None,
        };
    }
    (person.auto_start && validate_authority(person, project, false).is_ok()).then_some(2)
}

// Une seule lecture du registre. L'index specialist_requests_target retrouve
// la dernière attribution de chacun sans parcourir le journal des messages.
fn last_assignments(
    st: &DaemonState,
    role: &str,
) -> Result<std::collections::HashMap<String, i64>, String> {
    let mut stmt = st
        .store
        .connection()
        .prepare(
            "SELECT r.agent_id, COALESCE((SELECT s.rowid FROM specialist_requests s
        WHERE s.selected_agent_id=r.agent_id ORDER BY s.created_at DESC,s.rowid DESC LIMIT 1),0)
        FROM specialist_roles r WHERE r.role_id=?1 AND r.official=1",
        )
        .map_err(|_| "storage_unavailable")?;
    stmt.query_map([role], |r| Ok((r.get(0)?, r.get(1)?)))
        .and_then(|rows| rows.collect::<rusqlite::Result<_>>())
        .map_err(|_| "storage_unavailable".into())
}

pub(super) fn pick(
    st: &DaemonState,
    request: &SpecialistRequest,
    role: &str,
    project: &str,
    mut choices: Vec<Candidate>,
    dormant: &std::collections::HashSet<String>,
) -> Result<Candidate, String> {
    let SpecialistRequest::RequestRole {
        distribution,
        specialist_agent_id,
        ..
    } = request
    else {
        return Err("invalid_request".into());
    };
    if let Some(id) = specialist_agent_id {
        choices.retain(|(s, _, _)| s.agent_id == *id)
    }
    match distribution {
        // La fonction exige une preuve datée. Elle passe exclusivement par substitution::resolve.
        Some(RoleDistribution::Group | RoleDistribution::Function) => {
            return Err("invalid_request".into());
        }
        Some(RoleDistribution::Service) => choices.retain(|(_, official, _)| *official),
        _ => {}
    }
    if choices.is_empty() {
        return Err("role_not_found".into());
    }
    choices.retain(|(s, _, _)| !dormant.contains(&s.agent_id));
    if choices.is_empty() {
        return Err("role_dormant".into());
    }
    if *distribution == Some(RoleDistribution::Service) {
        let last = last_assignments(st, role)?;
        return choices
            .into_iter()
            .filter_map(|row| {
                let rank = available(st, &row.0, project)?;
                let previous = *last.get(&row.0.agent_id)?;
                Some(((rank, previous, row.0.agent_id.clone()), row))
            })
            .min_by_key(|(key, _)| key.clone())
            .map(|(_, row)| row)
            .ok_or_else(|| "service_unavailable".into());
    }
    choices
        .into_iter()
        .min_by_key(|(c, official, _)| {
            (
                !*official,
                !c.enabled,
                !c.scope.projects.iter().any(|v| v == project),
                st.router
                    .get_agent(&c.agent_id)
                    .and_then(|r| live_connection_identity(st, &r.connection_id))
                    .is_none(),
                !c.durable,
                c.agent_id.clone(),
            )
        })
        .ok_or_else(|| "role_not_found".into())
}

pub(super) fn group(
    st: &mut DaemonState,
    conn: &str,
    p: &SpecialistPrincipal,
    request: &SpecialistRequest,
    controls: &mut Vec<DeferredControl>,
) -> Result<Value, String> {
    let SpecialistRequest::RequestRole {
        request_id: key,
        project_id: project,
        task,
        role_id: role,
        ..
    } = request
    else {
        return Err("invalid_request".into());
    };
    if !p.allowed_projects.iter().any(|v| v == "*" || v == project) {
        return Err("role_scope_denied".into());
    }
    if task.trim().is_empty() || task.len() > 32_000 {
        return Err("invalid_request".into());
    }
    let owner = p.agent_id.as_deref().unwrap_or("human");
    let canonical = serde_json::to_vec(request).map_err(|_| "invalid_request")?;
    let child_request = |id: &str| {
        let child_key = format!(
            "group:{:x}",
            Sha256::digest(serde_json::to_vec(&(owner, key, &canonical, id)).expect("group key"))
        );
        json!({"version":1,"action":"request_role","distribution":"person","specialist_agent_id":id,
                "request_id":child_key,"role_id":role,"project_id":project,"task":task})
    };
    if st
        .execution_store
        .specialist_request(owner, key, None)
        .map_err(|_| "storage_unavailable")?
        .is_some()
    {
        return Err("envelope_mismatch".into());
    }
    let previous = st
        .execution_store
        .specialist_composition(owner, key, Some(&canonical))
        .map_err(|e| {
            if matches!(e, rusqlite::Error::InvalidParameterName(_)) {
                "envelope_mismatch"
            } else {
                "storage_unavailable"
            }
        })?;
    let plan = if let Some(plan) = previous {
        plan
    } else {
        if p.agent_id.is_some() {
            guard_child_admission(st, owner)?
        }
        if crate::referent_control::read(st.store.connection())
            .map_err(|_| "control_state_unavailable")?
            .paused
        {
            return Err("referent_paused".into());
        }
        let choices = profiles(st)?
            .versioned_candidates(role, Some(project))
            .map_err(|e| e.0)?;
        let mut members = Vec::new();
        for (person, official, revision) in choices {
            if !official || !person.enabled {
                continue;
            }
            if members.len() >= 32 {
                return Err("group_too_large".into());
            }
            let id = &person.agent_id;
            members.push(json!({"key":id,"depends_on":[],"role_revision":revision,"recipient_revision":person.revision,
                "request":child_request(id)}));
        }
        if members.is_empty() {
            return Err("role_not_found".into());
        }
        st.execution_store
            .reserve_specialist_composition(
                owner,
                key,
                &canonical,
                &json!({"project_id":project,"distribution":"group","members":members}),
                unix_timestamp(),
            )
            .map_err(|_| "storage_unavailable")?
    };
    if plan["distribution"] != "group" || plan["project_id"].as_str() != Some(project.as_str()) {
        return Err("storage_unavailable".into());
    }
    // Vérifier tout le plan avant le premier départ, y compris à la reprise.
    let members = plan["members"].as_array().ok_or("storage_unavailable")?;
    if !(1..=32).contains(&members.len()) {
        return Err("storage_unavailable".into());
    }
    let mut ids = std::collections::HashSet::new();
    for member in members {
        let id = member["key"].as_str().ok_or("storage_unavailable")?;
        if !ids.insert(id)
            || member["request"] != child_request(id)
            || member["depends_on"] != json!([])
            || !member["role_revision"].is_u64()
            || !member["recipient_revision"].is_u64()
        {
            return Err("storage_unavailable".into());
        }
    }
    run_composition(st, conn, p, key, project, &plan, controls)
}
