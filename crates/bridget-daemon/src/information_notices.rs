//! Avis « information » : déposés sans réveil, montrés une seule fois à leur
//! destinataire, joints à la réponse d'un outil Bridget qu'il appelle lui-même.
use bridget_transport::protocol::InformationNoticeV1;
use rusqlite::{Connection, params};

pub(crate) const SCHEMA: &str = "CREATE TABLE IF NOT EXISTS information_notices(
    target TEXT NOT NULL,
    id TEXT NOT NULL,
    sender TEXT NOT NULL,
    ts INTEGER NOT NULL,
    body TEXT NOT NULL,
    shown_at INTEGER,
    PRIMARY KEY(target,id)
);
CREATE INDEX IF NOT EXISTS information_notices_pending ON information_notices(target,shown_at,ts);";

/// Un avis plus ancien n'est plus montré : il est seulement marqué, sans surprise tardive.
const MAX_NOTICE_AGE_SECS: i64 = 7 * 86400;

/// Prend au plus `max_notices` avis jamais montrés, dans un budget de `max_bytes`,
/// et les marque montrés dans la même transaction. O(P log P), P avis en attente.
pub(crate) fn take(
    conn: &Connection,
    target: &str,
    max_notices: u8,
    max_bytes: u32,
    now: i64,
) -> rusqlite::Result<(Vec<InformationNoticeV1>, u32)> {
    let tx = rusqlite::Transaction::new_unchecked(conn, rusqlite::TransactionBehavior::Immediate)?;
    tx.execute_batch(SCHEMA)?;
    tx.execute(
        "UPDATE information_notices SET shown_at=?3 WHERE target=?1 AND shown_at IS NULL AND ts<?2",
        params![target, now - MAX_NOTICE_AGE_SECS, now],
    )?;
    let pending: Vec<(String, String, i64, String)> = {
        let mut statement = tx.prepare(
            "SELECT id,sender,ts,body FROM information_notices
             WHERE target=?1 AND shown_at IS NULL ORDER BY ts,id",
        )?;
        let rows = statement.query_map(params![target], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
        })?;
        rows.collect::<rusqlite::Result<_>>()?
    };
    let mut budget = max_bytes as usize;
    let mut notices = Vec::new();
    for (id, from, sent_at, body) in &pending {
        if notices.len() >= usize::from(max_notices) || budget < 120 {
            break;
        }
        let (text, truncated) = if body.len() <= budget {
            (body.clone(), false)
        } else {
            let mut cut = budget.saturating_sub(3);
            while cut > 0 && !body.is_char_boundary(cut) {
                cut -= 1;
            }
            (format!("{}...", &body[..cut]), true)
        };
        budget = budget.saturating_sub(text.len());
        tx.execute(
            "UPDATE information_notices SET shown_at=?3 WHERE target=?1 AND id=?2",
            params![target, id, now],
        )?;
        notices.push(InformationNoticeV1 {
            id: id.clone(),
            from: from.clone(),
            sent_at: *sent_at,
            body: text,
            truncated,
        });
    }
    let remaining = (pending.len() - notices.len()) as u32;
    tx.commit()?;
    Ok((notices, remaining))
}

/// Dépose un avis système (sans réveil) pour un agent ; montré une fois à sa
/// prochaine réponse d'outil. Un même id n'est déposé qu'une fois.
pub(crate) fn post(
    conn: &Connection,
    target: &str,
    id: &str,
    body: &str,
    now: i64,
) -> rusqlite::Result<()> {
    conn.execute_batch(SCHEMA)?;
    conn.execute(
        "INSERT OR IGNORE INTO information_notices(target,id,sender,ts,body,shown_at) VALUES(?1,?2,'bridget',?3,?4,NULL)",
        params![target, id, now, body],
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn insert(conn: &Connection, target: &str, id: &str, ts: i64, body: &str) {
        conn.execute_batch(SCHEMA).unwrap();
        conn.execute(
            "INSERT INTO information_notices(target,id,sender,ts,body,shown_at) VALUES(?1,?2,'s',?3,?4,NULL)",
            params![target, id, ts, body],
        )
        .unwrap();
    }

    #[test]
    fn avis_montres_une_seule_fois_dans_l_ordre_et_le_budget() {
        let conn = Connection::open_in_memory().unwrap();
        let now = 1_000_000;
        insert(&conn, "a", "1", now - 30, "premier");
        insert(&conn, "a", "2", now - 20, &"é".repeat(400));
        insert(&conn, "a", "3", now - 10, "troisième");
        insert(&conn, "b", "9", now - 10, "pas pour a");
        insert(&conn, "a", "0", now - 8 * 86400, "trop ancien");
        let (first, remaining) = take(&conn, "a", 2, 500, now).unwrap();
        assert_eq!(
            first.iter().map(|n| n.id.as_str()).collect::<Vec<_>>(),
            ["1", "2"]
        );
        assert!(!first[0].truncated && first[1].truncated);
        assert!(first.iter().map(|n| n.body.len()).sum::<usize>() <= 500);
        assert_eq!(remaining, 1);
        let (second, remaining) = take(&conn, "a", 2, 500, now).unwrap();
        assert_eq!(
            second.iter().map(|n| n.id.as_str()).collect::<Vec<_>>(),
            ["3"]
        );
        assert_eq!(remaining, 0);
        assert!(take(&conn, "a", 2, 500, now).unwrap().0.is_empty());
        assert_eq!(take(&conn, "b", 2, 500, now).unwrap().0.len(), 1);
    }
}
