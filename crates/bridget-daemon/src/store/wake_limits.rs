//! Les lignes sans politique sont les programmations historiques. Ne jamais les migrer implicitement.
use super::{Store, StoreError};
use crate::wake_schedules::WakeSchedule;
use rusqlite::{Connection, OptionalExtension, params};
use serde::Serialize;

pub(crate) const DAY: i64 = 86_400;
pub(crate) const LIMIT: i64 = 24;

#[derive(Debug, Clone, Serialize)]
pub(crate) struct WakeLimit {
    pub expires_at: Option<i64>,
    pub once_at: Option<i64>,
    pub paused: bool,
    pub prepared: i64,
    pub confirmed: i64,
    pub owner_prepared_24h: i64,
    pub owner_limit_24h: i64,
    pub resume_at: Option<i64>,
}

pub(super) fn ensure_schema(db: &Connection) -> Result<(), StoreError> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS wake_limits(
        schedule_id TEXT PRIMARY KEY, expires_at INTEGER, once_at INTEGER,
        paused INTEGER NOT NULL DEFAULT 0, prepared INTEGER NOT NULL DEFAULT 0,
        confirmed INTEGER NOT NULL DEFAULT 0);
        CREATE TRIGGER IF NOT EXISTS wake_limits_gc AFTER DELETE ON wake_schedules
        BEGIN DELETE FROM wake_limits WHERE schedule_id=OLD.schedule_id; END;
        CREATE TABLE IF NOT EXISTS wake_departures(
        occurrence TEXT PRIMARY KEY, owner TEXT NOT NULL, issued_at INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS wake_owner_window ON wake_departures(owner,issued_at);
        CREATE INDEX IF NOT EXISTS wake_gc ON wake_departures(issued_at);",
    )
    .map_err(StoreError::Sqlite)
}

pub(super) fn admit(
    db: &Connection,
    s: &WakeSchedule,
    once: Option<i64>,
) -> Result<(), StoreError> {
    // Le premier rendez-vous du calendrier reste possible même après 24 h.
    let expires = s
        .anchor_at
        .saturating_add(DAY)
        .max(s.next_at.saturating_add(600));
    db.execute(
        "INSERT INTO wake_limits(schedule_id, expires_at, once_at) VALUES(?1,?2,?3)",
        params![s.schedule_id, expires, once],
    )
    .map_err(StoreError::Sqlite)?;
    Ok(())
}

pub(super) fn reserve(
    db: &Connection,
    s: &WakeSchedule,
    key: &str,
    now: i64,
) -> Result<bool, StoreError> {
    let Some(limit) = lookup(db, s, now)? else {
        return Ok(true);
    };
    if limit.paused
        || limit.resume_at.is_some()
        || limit.expires_at.is_some_and(|at| now >= at)
        || (limit.once_at.is_some() && limit.prepared > 0)
    {
        return Ok(false);
    }
    db.execute(
        "DELETE FROM wake_departures WHERE issued_at<=?1",
        [now.saturating_sub(DAY)],
    )
    .map_err(StoreError::Sqlite)?;
    db.execute(
        "INSERT INTO wake_departures(occurrence,owner,issued_at) VALUES(?1,?2,?3)",
        params![key, s.owner, now],
    )
    .map_err(StoreError::Sqlite)?;
    db.execute(
        "UPDATE wake_limits SET prepared=prepared+1 WHERE schedule_id=?1",
        [&s.schedule_id],
    )
    .map_err(StoreError::Sqlite)?;
    Ok(true)
}

const LIMITS_SQL: &str = "SELECT expires_at,once_at,paused,prepared,confirmed,
        (SELECT count(*) FROM wake_departures WHERE owner=s.owner AND issued_at>?1),
        (SELECT min(issued_at) FROM wake_departures WHERE owner=s.owner AND issued_at>?1),
        l.schedule_id
        FROM wake_limits l JOIN wake_schedules s ON s.schedule_id=l.schedule_id";

fn read_limit(row: &rusqlite::Row<'_>) -> rusqlite::Result<WakeLimit> {
    let used: i64 = row.get(5)?;
    let first: Option<i64> = row.get(6)?;
    Ok(WakeLimit {
        expires_at: row.get(0)?,
        once_at: row.get(1)?,
        paused: row.get(2)?,
        prepared: row.get(3)?,
        confirmed: row.get(4)?,
        owner_prepared_24h: used,
        owner_limit_24h: LIMIT,
        resume_at: first
            .filter(|_| used >= LIMIT)
            .map(|t| t.saturating_add(DAY)),
    })
}

fn lookup(db: &Connection, s: &WakeSchedule, now: i64) -> Result<Option<WakeLimit>, StoreError> {
    db.query_row(
        &format!("{LIMITS_SQL} WHERE l.schedule_id=?2"),
        params![now.saturating_sub(DAY), s.schedule_id],
        read_limit,
    )
    .optional()
    .map_err(StoreError::Sqlite)
}

impl Store {
    /// Une seule lecture pour l'ensemble du passage, y compris si aucun rappel n'est géré.
    pub(crate) fn wake_limits(
        &self,
        now: i64,
    ) -> Result<std::collections::HashMap<String, WakeLimit>, StoreError> {
        let mut stmt = self
            .conn
            .prepare_cached(LIMITS_SQL)
            .map_err(StoreError::Sqlite)?;
        stmt.query_map([now.saturating_sub(DAY)], |row| {
            Ok((row.get(7)?, read_limit(row)?))
        })
        .map_err(StoreError::Sqlite)?
        .collect::<Result<_, _>>()
        .map_err(StoreError::Sqlite)
    }

    pub(crate) fn wake_limit(
        &self,
        s: &WakeSchedule,
        now: i64,
    ) -> Result<Option<WakeLimit>, StoreError> {
        lookup(&self.conn, s, now)
    }
    pub(crate) fn manage_wakes(
        &self,
        ids: &[String],
        operation: bridget_transport::protocol::WakeManagement,
        now: i64,
    ) -> Result<(), StoreError> {
        use bridget_transport::protocol::WakeManagement;
        if ids.is_empty() || ids.len() > 128 {
            return Err(StoreError::Invariant("invalid_request"));
        }
        let tx = rusqlite::Transaction::new_unchecked(
            &self.conn,
            rusqlite::TransactionBehavior::Immediate,
        )
        .map_err(StoreError::Sqlite)?;
        for id in ids {
            let item = self
                .wake_schedule(id)?
                .ok_or(StoreError::Invariant("target_unknown"))?;
            let limit = lookup(&tx, &item, now)?.ok_or(StoreError::Invariant("legacy_schedule"))?;
            if item.cancelled_at.is_some()
                || limit.expires_at.is_some_and(|at| at <= now)
                || item
                    .occurrence
                    .as_ref()
                    .is_some_and(|w| !w.phase.terminal())
            {
                return Err(StoreError::Invariant("wake_unavailable"));
            }
            let sql = match operation {
                WakeManagement::Pause => "UPDATE wake_limits SET paused=1 WHERE schedule_id=?1",
                WakeManagement::Resume => "UPDATE wake_limits SET paused=0 WHERE schedule_id=?1",
                WakeManagement::Permanent
                    if item.owner_native.is_none() && limit.once_at.is_none() =>
                {
                    "UPDATE wake_limits SET expires_at=NULL WHERE schedule_id=?1"
                }
                WakeManagement::Permanent => return Err(StoreError::Invariant("temporary_only")),
            };
            tx.execute(sql, [id]).map_err(StoreError::Sqlite)?;
        }
        tx.commit().map_err(StoreError::Sqlite)
    }
}

impl WakeLimit {
    pub(crate) fn expired(&self, s: &WakeSchedule, now: i64) -> bool {
        self.expires_at.is_some_and(|end| {
            now >= end
                || (self.prepared > 0
                    && (self.once_at.is_some() || (s.probe.is_none() && s.watch.is_none())))
        })
    }
}
