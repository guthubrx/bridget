//! Conseillers de l'utilisateur : agents qui peuvent guider les autres en son nom.
//! Seule une personne écrit ce registre. Un conseiller ne transmet ce rôle à
//! personne et n'obtient ni droit de fichier, ni propriété de mission.
use bridget_transport::protocol::AdvisorScope;
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};

pub(crate) fn ensure_schema(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS advisors (
            agent_id TEXT PRIMARY KEY,
            scope TEXT NOT NULL CHECK (scope IN ('project','all')),
            granted_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS advisor_events (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            at INTEGER NOT NULL,
            agent_id TEXT NOT NULL,
            scope TEXT CHECK (scope IN ('project','all'))
        );",
    )
}

fn label(scope: AdvisorScope) -> &'static str {
    match scope {
        AdvisorScope::Project => "project",
        AdvisorScope::All => "all",
    }
}

/// Portée absente = retrait. Répéter le même choix n'ajoute aucun événement.
pub(crate) fn set(
    conn: &Connection,
    agent: &str,
    scope: Option<AdvisorScope>,
    now: i64,
) -> rusqlite::Result<()> {
    if scope_of(conn, agent)? == scope {
        return Ok(());
    }
    let tx = conn.unchecked_transaction()?;
    match scope {
        Some(scope) => tx.execute(
            "INSERT INTO advisors(agent_id,scope,granted_at) VALUES(?1,?2,?3)
             ON CONFLICT(agent_id) DO UPDATE SET scope=excluded.scope,granted_at=excluded.granted_at",
            params![agent, label(scope), now],
        )?,
        None => tx.execute("DELETE FROM advisors WHERE agent_id=?1", [agent])?,
    };
    tx.execute(
        "INSERT INTO advisor_events(at,agent_id,scope) VALUES(?1,?2,?3)",
        params![now, agent, scope.map(label)],
    )?;
    tx.commit()
}

/// O(log n), relu à chaque décision : un retrait prend effet immédiatement.
pub(crate) fn scope_of(conn: &Connection, agent: &str) -> rusqlite::Result<Option<AdvisorScope>> {
    Ok(conn
        .query_row(
            "SELECT scope FROM advisors WHERE agent_id=?1",
            [agent],
            |row| row.get::<_, String>(0),
        )
        .optional()?
        .and_then(|scope| match scope.as_str() {
            "project" => Some(AdvisorScope::Project),
            "all" => Some(AdvisorScope::All),
            _ => None,
        }))
}

pub(crate) fn list(conn: &Connection) -> rusqlite::Result<Vec<Value>> {
    conn.prepare("SELECT agent_id,scope,granted_at FROM advisors ORDER BY granted_at,agent_id")?
        .query_map([], |row| {
            Ok(json!({
                "agent_id": row.get::<_, String>(0)?,
                "scope": row.get::<_, String>(1)?,
                "granted_at": row.get::<_, i64>(2)?,
            }))
        })?
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn le_registre_garde_une_portee_par_agent_et_la_trace_des_choix() {
        let conn = Connection::open_in_memory().unwrap();
        ensure_schema(&conn).unwrap();
        ensure_schema(&conn).unwrap();
        assert_eq!(scope_of(&conn, "a").unwrap(), None);
        set(&conn, "a", None, 1).unwrap();
        set(&conn, "a", Some(AdvisorScope::Project), 2).unwrap();
        set(&conn, "a", Some(AdvisorScope::Project), 3).unwrap();
        set(&conn, "a", Some(AdvisorScope::All), 4).unwrap();
        assert_eq!(scope_of(&conn, "a").unwrap(), Some(AdvisorScope::All));
        assert_eq!(list(&conn).unwrap().len(), 1);
        set(&conn, "a", None, 5).unwrap();
        assert_eq!(scope_of(&conn, "a").unwrap(), None);
        let events: Vec<Option<String>> = conn
            .prepare("SELECT scope FROM advisor_events ORDER BY id")
            .unwrap()
            .query_map([], |row| row.get(0))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert_eq!(events, [Some("project".into()), Some("all".into()), None]);
    }
}
