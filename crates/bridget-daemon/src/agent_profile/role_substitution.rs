//! Une suppléance modifie seulement la destination des nouvelles demandes de fonction.
//! La personne choisie conserve son propre mandat, ses droits et sa mémoire.
use super::*;

pub(super) const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS specialist_substitutions (
    role_id TEXT NOT NULL, project_id TEXT NOT NULL, revision INTEGER NOT NULL,
    starts_at INTEGER NOT NULL, ends_at INTEGER NOT NULL, assignment_json TEXT,
    PRIMARY KEY(role_id,project_id)
);";

type Candidate = (SpecialistRecord, bool, u64);

struct Assignment {
    revision: u64,
    starts: i64,
    ends: i64,
    members: Option<Value>,
}

fn read(db: &Connection, role: &str, project: &str) -> Result<Assignment, SpecialistError> {
    let row=db.query_row("SELECT revision,starts_at,ends_at,assignment_json FROM specialist_substitutions WHERE role_id=?1 AND project_id=?2",params![role,project],|row|Ok((row.get::<_,u64>(0)?,row.get::<_,i64>(1)?,row.get::<_,i64>(2)?,row.get::<_,Option<String>>(3)?))).optional()?;
    let Some((revision, starts, ends, raw)) = row else {
        return Ok(Assignment {
            revision: 0,
            starts: 0,
            ends: 0,
            members: None,
        });
    };
    Ok(Assignment {
        revision,
        starts,
        ends,
        members: raw.as_deref().map(serde_json::from_str).transpose()?,
    })
}

fn holder(candidates: &[Candidate]) -> Result<&Candidate, SpecialistError> {
    let mut iter = candidates.iter().filter(|(_, official, _)| *official);
    let primary = iter.next().ok_or(SpecialistError("role_not_found"))?;
    if iter.next().is_some() {
        return Err(SpecialistError("role_ambiguous"));
    }
    Ok(primary)
}

fn identity(candidate: &Candidate) -> Value {
    json!({"agent_id":candidate.0.agent_id,"profile_revision":candidate.0.revision,"role_revision":candidate.2})
}

// Une boîte n'est jamais un agent. Le spécialiste doit déjà avoir été
// habilité séparément pour la définition approuvée de ce profil.
fn verify_profile(
    db: &Connection,
    link: &DesktopRoleProfile,
    deputy: &SpecialistRecord,
    project: &str,
) -> Result<(), SpecialistError> {
    let grant = deputy
        .grant
        .as_ref()
        .ok_or(SpecialistError("mandate_required"))?;
    if deputy.profile_id.as_deref() != Some(link.profile_id.as_str())
        || grant.profile_id != deputy.profile_id
        || grant.profile_revision != deputy.profile_revision
        || grant.revoked_at.is_some()
        || !grant.allowed_projects.permits(project)
        || !db.query_row(
            "SELECT EXISTS(SELECT 1 FROM desktop_profile_addresses a
            JOIN specialist_definitions d ON d.profile_id=a.profile_id
            WHERE a.address=?1 AND a.profile_id=?2 AND a.generation=?3 AND a.revision=?4
            AND a.archived=0 AND d.revision=?5 AND d.approved_ref IS NOT NULL)",
            params![
                link.address,
                link.profile_id,
                link.generation,
                link.revision,
                deputy.profile_revision
            ],
            |r| r.get::<_, bool>(0),
        )?
    {
        return Err(SpecialistError("role_changed"));
    }
    Ok(())
}

pub(crate) fn resolve(
    db: &Connection,
    role: &str,
    project: &str,
    now: i64,
) -> Result<(Candidate, Value), SpecialistError> {
    if now <= 0 {
        return Err(SpecialistError("role_changed"));
    }
    let candidates = scoped_candidates(db, role, Some(project))?;
    let primary = holder(&candidates)?;
    let assignment = read(db, role, project)?;
    let mut proof = json!({"revision":assignment.revision,"holder":identity(primary)});
    if let Some(members) = assignment.members {
        if now < assignment.starts || assignment.ends <= assignment.starts {
            return Err(SpecialistError("role_changed"));
        }
        if now < assignment.ends {
            if members["holder"] != identity(primary) || !primary.0.enabled {
                return Err(SpecialistError("role_changed"));
            }
            let mut selected = members["deputy"].clone();
            let desktop = selected
                .as_object_mut()
                .ok_or(SpecialistError("role_changed"))?
                .remove("desktop_profile");
            let deputy = candidates
                .iter()
                .find(|row| {
                    row.0.agent_id != primary.0.agent_id
                        && row.0.enabled
                        && identity(row) == selected
                })
                .ok_or(SpecialistError("role_changed"))?;
            if let Some(link) = desktop {
                verify_profile(db, &serde_json::from_value(link)?, &deputy.0, project)?;
                proof["desktop_profile_bound"] = json!(true);
            }
            proof["deputy"] = identity(deputy);
            proof["expires_at"] = json!(assignment.ends);
            return Ok((deputy.clone(), proof));
        }
    }
    Ok((primary.clone(), proof))
}

pub(super) fn status(
    db: &Connection,
    role: &str,
    project: &str,
    now: i64,
) -> Result<Value, SpecialistError> {
    let a = read(db, role, project)?;
    let within = a.members.is_some() && now >= a.starts && now < a.ends;
    let active = within && resolve(db, role, project, now).is_ok();
    Ok(
        json!({"revision":a.revision,"active":active,"needs_review":within && !active,"expires_at":a.members.map(|_|a.ends)}),
    )
}

// L'appelant a pris le savepoint de la commande et vérifié la décision humaine.
pub(super) fn change(
    db: &Connection,
    request: &SpecialistRequest,
    p: &SpecialistPrincipal,
    now: i64,
) -> Result<Value, SpecialistError> {
    let (role, project, expected, decision) = match request {
        SpecialistRequest::SetRoleSubstitute {
            role_id,
            project_id,
            expected_revision,
            specialist_agent_id,
            substitute_agent_id,
            expires_at,
            ..
        } => (
            role_id,
            project_id,
            *expected_revision,
            Some((specialist_agent_id, substitute_agent_id, *expires_at)),
        ),
        SpecialistRequest::ClearRoleSubstitute {
            role_id,
            project_id,
            expected_revision,
            ..
        } => (role_id, project_id, *expected_revision, None),
        _ => return Err(SpecialistError("invalid_request")),
    };
    if !p.human() {
        return Err(SpecialistError("human_principal_required"));
    }
    if project.trim().is_empty()
        || project.len() > 256
        || project.chars().any(char::is_control)
        || project == "*"
        || !p.permits(project)
        || !slug(role)
    {
        return Err(SpecialistError("role_scope_denied"));
    }
    let previous = read(db, role, project)?;
    if expected != previous.revision {
        return Err(SpecialistError("profile_version_conflict"));
    }
    let revision = expected
        .checked_add(1)
        .ok_or(SpecialistError("profile_version_conflict"))?;
    let (ends, members) = if let Some((from, to, until)) = decision {
        if now <= 0 || until <= now || from == to {
            return Err(SpecialistError("invalid_request"));
        }
        let candidates = scoped_candidates(db, role, Some(project))?;
        let primary = holder(&candidates)?;
        if primary.0.agent_id != *from || !primary.0.enabled {
            return Err(SpecialistError("role_changed"));
        }
        let deputy = candidates
            .iter()
            .find(|c| c.0.agent_id == *to && c.0.enabled)
            .ok_or(SpecialistError("role_not_found"))?;
        if !p.permits_record(&primary.0) || !p.permits_record(&deputy.0) {
            return Err(SpecialistError("role_scope_denied"));
        }
        let mut selected = identity(deputy);
        if let SpecialistRequest::SetRoleSubstitute {
            desktop_profile: Some(link),
            ..
        } = request
        {
            verify_profile(db, link, &deputy.0, project)?;
            // Un ancien lecteur ne reconnaît pas cette identité enrichie et refuse.
            selected["desktop_profile"] = serde_json::to_value(link)?;
        }
        (
            until,
            Some(json!({"holder":identity(primary),"deputy":selected})),
        )
    } else {
        if previous.members.is_none() {
            return Err(SpecialistError("role_not_found"));
        }
        (now, None)
    };
    db.execute("INSERT INTO specialist_substitutions(role_id,project_id,revision,starts_at,ends_at,assignment_json)
        VALUES(?1,?2,?3,?4,?5,?6) ON CONFLICT(role_id,project_id) DO UPDATE SET revision=excluded.revision,
        starts_at=excluded.starts_at,ends_at=excluded.ends_at,assignment_json=excluded.assignment_json",
        params![role,project,revision,now,ends,members.as_ref().map(Value::to_string)])?;
    Ok(
        json!({"role_id":role,"project_id":project,"revision":revision,"assignment":members,"starts_at":now,"expires_at":ends}),
    )
}
