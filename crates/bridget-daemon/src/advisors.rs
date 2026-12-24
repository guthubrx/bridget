//! Conseillers de l'utilisateur : agents qui peuvent guider les autres en son nom.
//! Seule une personne écrit ce registre. Un conseiller ne transmet ce rôle à
//! personne et n'obtient ni droit de fichier, ni propriété de mission.
use bridget_transport::protocol::{AdvisorScope, CommunicationProject};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};

/// Rôle donné : tous les agents, ou un projet fixé au moment de la nomination.
/// Un agent qui change de dossier n'emporte pas le rôle dans l'autre projet.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Role {
    Project(CommunicationProject),
    All,
}

impl Role {
    pub(crate) fn scope(&self) -> AdvisorScope {
        match self {
            Self::Project(_) => AdvisorScope::Project,
            Self::All => AdvisorScope::All,
        }
    }

    fn columns(&self) -> (&'static str, Option<&str>, Option<&str>) {
        match self {
            Self::Project(p) => ("project", Some(&p.host), Some(&p.root)),
            Self::All => ("all", None, None),
        }
    }
}

pub(crate) fn ensure_schema(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS advisors (
            agent_id TEXT PRIMARY KEY,
            scope TEXT NOT NULL CHECK (scope IN ('project','all')),
            host TEXT,
            root TEXT,
            granted_at INTEGER NOT NULL,
            CHECK ((scope='project') = (host IS NOT NULL AND root IS NOT NULL))
        );
        CREATE TABLE IF NOT EXISTS advisor_events (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            at INTEGER NOT NULL,
            agent_id TEXT NOT NULL,
            scope TEXT CHECK (scope IN ('project','all')),
            host TEXT,
            root TEXT
        );",
    )
}

/// Rôle absent = retrait. Répéter le même choix n'ajoute aucun événement.
pub(crate) fn set(
    conn: &Connection,
    agent: &str,
    role: Option<&Role>,
    now: i64,
) -> rusqlite::Result<()> {
    let tx = conn.unchecked_transaction()?;
    set_in(&tx, agent, role, now)?;
    tx.commit()
}

fn set_in(tx: &Connection, agent: &str, role: Option<&Role>, now: i64) -> rusqlite::Result<()> {
    if role_of(tx, agent)?.as_ref() == role {
        return Ok(());
    }
    let (scope, host, root) = role.map_or((None, None, None), |role| {
        let (scope, host, root) = role.columns();
        (Some(scope), host, root)
    });
    if scope.is_some() {
        tx.execute(
            "INSERT INTO advisors(agent_id,scope,host,root,granted_at) VALUES(?1,?2,?3,?4,?5)
             ON CONFLICT(agent_id) DO UPDATE SET scope=excluded.scope,host=excluded.host,
                root=excluded.root,granted_at=excluded.granted_at",
            params![agent, scope, host, root, now],
        )?;
    } else {
        tx.execute("DELETE FROM advisors WHERE agent_id=?1", [agent])?;
    }
    tx.execute(
        "INSERT INTO advisor_events(at,agent_id,scope,host,root) VALUES(?1,?2,?3,?4,?5)",
        params![now, agent, scope, host, root],
    )?;
    Ok(())
}

/// O(log n), relu à chaque décision : un retrait prend effet immédiatement.
pub(crate) fn role_of(conn: &Connection, agent: &str) -> rusqlite::Result<Option<Role>> {
    Ok(conn
        .query_row(
            "SELECT scope,host,root FROM advisors WHERE agent_id=?1",
            [agent],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, Option<String>>(2)?,
                ))
            },
        )
        .optional()?
        .and_then(|(scope, host, root)| match (scope.as_str(), host, root) {
            ("project", Some(host), Some(root)) => {
                Some(Role::Project(CommunicationProject { host, root }))
            }
            ("all", _, _) => Some(Role::All),
            _ => None,
        }))
}

pub(crate) fn agents(conn: &Connection) -> rusqlite::Result<Vec<String>> {
    conn.prepare("SELECT agent_id FROM advisors")?
        .query_map([], |row| row.get(0))?
        .collect()
}

/// Le même agent change d'identifiant : déplacer son rôle, sans jamais le copier.
pub(crate) fn follow(
    tx: &rusqlite::Transaction<'_>,
    from: &str,
    to: &str,
    now: i64,
) -> rusqlite::Result<()> {
    if let Some(role) = role_of(tx, from)? {
        set_in(tx, from, None, now)?;
        set_in(tx, to, Some(&role), now)?;
    }
    Ok(())
}

pub(crate) fn list(conn: &Connection) -> rusqlite::Result<Vec<Value>> {
    conn.prepare(
        "SELECT agent_id,scope,root,granted_at FROM advisors ORDER BY granted_at,agent_id",
    )?
    .query_map([], |row| {
        Ok(json!({
            "agent_id": row.get::<_, String>(0)?,
            "scope": row.get::<_, String>(1)?,
            "project": row.get::<_, Option<String>>(2)?,
            "granted_at": row.get::<_, i64>(3)?,
        }))
    })?
    .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn le_registre_garde_un_role_par_agent_et_la_trace_des_choix() {
        let conn = Connection::open_in_memory().unwrap();
        ensure_schema(&conn).unwrap();
        ensure_schema(&conn).unwrap();
        let role = |root: &str| {
            Role::Project(CommunicationProject {
                host: "h".into(),
                root: root.into(),
            })
        };
        assert_eq!(role_of(&conn, "a").unwrap(), None);
        set(&conn, "a", None, 1).unwrap();
        set(&conn, "a", Some(&role("p")), 2).unwrap();
        set(&conn, "a", Some(&role("p")), 3).unwrap();
        assert_eq!(role_of(&conn, "a").unwrap(), Some(role("p")));
        set(&conn, "a", Some(&role("q")), 4).unwrap();
        set(&conn, "a", Some(&Role::All), 5).unwrap();
        assert_eq!(role_of(&conn, "a").unwrap(), Some(Role::All));
        assert_eq!(list(&conn).unwrap().len(), 1);
        set(&conn, "a", None, 6).unwrap();
        assert_eq!(role_of(&conn, "a").unwrap(), None);
        let events: Vec<(Option<String>, Option<String>)> = conn
            .prepare("SELECT scope,root FROM advisor_events ORDER BY id")
            .unwrap()
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        let project = |root: &str| (Some("project".to_string()), Some(root.to_string()));
        assert_eq!(
            events,
            [
                project("p"),
                project("q"),
                (Some("all".into()), None),
                (None, None)
            ]
        );
    }

    #[test]
    fn revision339_advisor_follow_atomique_meme_sur_erreur_insert() {
        let conn = Connection::open_in_memory().unwrap();
        ensure_schema(&conn).unwrap();
        set(&conn, "a", Some(&Role::All), 1).unwrap();
        conn.execute_batch("CREATE TRIGGER refus BEFORE INSERT ON advisors WHEN NEW.agent_id='b' BEGIN SELECT RAISE(ABORT,'fixture'); END;").unwrap();
        {
            let tx = conn.unchecked_transaction().unwrap();
            assert!(follow(&tx, "a", "b", 2).is_err());
        }
        assert_eq!(role_of(&conn, "a").unwrap(), Some(Role::All));
        assert_eq!(role_of(&conn, "b").unwrap(), None);
        assert_eq!(
            conn.query_row("SELECT count(*) FROM advisor_events", [], |r| r
                .get::<_, usize>(0))
                .unwrap(),
            1
        );
    }
}
