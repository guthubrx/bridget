//! Programmations sur l'unique connexion Store ; aucune remise réseau ici.
use super::{Store, StoreError};
use crate::agent_profile::personal::PersonalInbox;
use crate::wake_schedules::{FrozenWake, WakePhase, WakeSchedule, validate_schedule};
use bridget_transport::protocol::WakeTarget;
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};

pub(crate) fn ensure_schema(conn: &Connection) -> Result<(), StoreError> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS wake_schedules(
        schedule_id TEXT PRIMARY KEY, owner TEXT NOT NULL, next_at INTEGER NOT NULL,
        cancelled_at INTEGER, payload TEXT NOT NULL CHECK(json_valid(payload)));
        CREATE INDEX IF NOT EXISTS wake_schedules_owner ON wake_schedules(owner,schedule_id);
        CREATE INDEX IF NOT EXISTS wake_schedules_due ON wake_schedules(cancelled_at,next_at);
        CREATE TABLE IF NOT EXISTS wake_profile_bindings(
          schedule_id TEXT PRIMARY KEY, address TEXT NOT NULL, profile TEXT NOT NULL,
          generation INTEGER NOT NULL, revision INTEGER NOT NULL, due_at INTEGER NOT NULL,
          label_digest TEXT NOT NULL);
        CREATE TRIGGER IF NOT EXISTS wake_profile_gc AFTER DELETE ON wake_schedules
          BEGIN DELETE FROM wake_profile_bindings WHERE schedule_id=OLD.schedule_id; END;
        CREATE TABLE IF NOT EXISTS wake_permanent_owners(
          schedule_id TEXT PRIMARY KEY, address TEXT NOT NULL, profile TEXT NOT NULL,
          operator_id TEXT NOT NULL, project_id TEXT NOT NULL,
          generation INTEGER NOT NULL, revision INTEGER NOT NULL);
        CREATE TRIGGER IF NOT EXISTS wake_permanent_owners_gc AFTER DELETE ON wake_schedules
          BEGIN DELETE FROM wake_permanent_owners WHERE schedule_id=OLD.schedule_id; END;",
    )
    .map_err(StoreError::Sqlite)
}
fn decode(payload: &str) -> Result<WakeSchedule, StoreError> {
    let mut schedule: WakeSchedule = serde_json::from_str(payload)
        .map_err(|_| StoreError::Invariant("wake schedule illisible"))?;
    validate_schedule(&schedule).map_err(StoreError::Invariant)?;
    if let Some(wake) = schedule.occurrence.as_mut() {
        wake.freeze_canonical().map_err(StoreError::Invariant)?;
    }
    Ok(schedule)
}
// Le rappel conserve la version exacte du profil. La clé de session et le
// titre ne sont jamais des preuves. Aucun rappel historique n'est rattaché.
fn bind_profile(
    tx: &Connection,
    s: &WakeSchedule,
    managed: Option<Option<i64>>,
    grant: Option<PersonalInbox<'_>>,
) -> Result<(), StoreError> {
    let invalid = StoreError::Invariant("wake_profile_unverified");
    let WakeTarget::Agent { id } = &s.target else {
        return if grant.is_none() {
            Ok(())
        } else {
            Err(invalid)
        };
    };
    let Some(grant) = grant else {
        if crate::agent_profile::personal::reserved(tx, id).map_err(StoreError::Sqlite)? {
            return Err(invalid);
        }
        return Ok(());
    };
    // La révision attestée avant la demande doit encore être active dans cette
    // transaction. Ne jamais substituer le titulaire trouvé à l'enregistrement.
    if grant.address != id || !grant.current(tx).map_err(StoreError::Sqlite)? {
        return Err(invalid);
    }
    if managed != Some(Some(s.next_at))
        || s.next_at <= s.anchor_at
        || s.next_at >= i64::MAX - 601
        || !matches!(s.cadence, bridget_transport::protocol::WakeCadence::Interval { seconds } if seconds == i64::MAX as u64 / 2)
        || s.owner_native.is_some()
        || s.probe.is_some()
        || s.watch.is_some()
        || s.label.trim().is_empty()
    {
        return Err(invalid);
    }
    let scope = s
        .owner_project
        .as_ref()
        .and_then(crate::agent_profile::personal::project_scope)
        .ok_or(StoreError::Invariant("wake_profile_unverified"))?;
    if grant.binding.operator != s.owner || grant.binding.project != scope {
        return Err(invalid);
    }
    tx.execute(
        "INSERT INTO wake_profile_bindings(schedule_id,address,profile,generation,revision,due_at,label_digest)
         VALUES(?1,?2,?3,?4,?5,?6,?7)",
        params![s.schedule_id,id,grant.binding.profile,grant.binding.generation,grant.revision,
            s.next_at,crate::threads::digest(&[s.label.as_bytes()])],
    ).map_err(StoreError::Sqlite)?;
    Ok(())
}

fn profile_envelope(s: &WakeSchedule, w: &FrozenWake) -> bool {
    w.source == crate::wake_schedules::WakeSource::Scheduled
        && w.id == format!("wake:{}:{}", s.schedule_id, w.due_at)
        && w.owner == s.owner
        && w.owner_project == s.owner_project
        && w.target == s.target
        && w.owner_native.is_none()
        && w.thread_operation_id.is_none()
        && w.label == s.label
        && w.issued_at >= w.due_at
        && w.issued_at < w.grace_until
        && w.body == format!("Réveil programmé par {}\n{}", s.owner, s.label)
}

fn profile_bound(db: &Connection, id: &str) -> Result<bool, StoreError> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM wake_profile_bindings WHERE schedule_id=?1)",
        [id],
        |row| row.get(0),
    )
    .map_err(StoreError::Sqlite)
}

fn profile_current(db: &Connection, s: &WakeSchedule) -> Result<bool, StoreError> {
    let bound = profile_bound(db, &s.schedule_id)?;
    let WakeTarget::Agent { id } = &s.target else {
        return Ok(!bound);
    };
    if !bound {
        return crate::agent_profile::personal::reserved(db, id)
            .map(|taken| !taken)
            .map_err(StoreError::Sqlite);
    }
    let Some(scope) = s
        .owner_project
        .as_ref()
        .and_then(crate::agent_profile::personal::project_scope)
    else {
        return Ok(false);
    };
    if s.owner_native.is_some()
        || s.probe.is_some()
        || s.watch.is_some()
        || s.cancelled_at.is_some()
    {
        return Ok(false);
    }
    if s.occurrence
        .as_ref()
        .is_some_and(|w| !profile_envelope(s, w))
    {
        return Ok(false);
    }
    let due = s.occurrence.as_ref().map_or(s.next_at, |w| w.due_at);
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM wake_profile_bindings b
          JOIN desktop_profile_addresses a ON a.address=b.address
          JOIN wake_limits l ON l.schedule_id=b.schedule_id
          WHERE b.schedule_id=?1 AND b.address=?2 AND b.label_digest=?3 AND b.due_at=?4
            AND l.once_at=b.due_at AND a.archived=0 AND a.operator_id=?5 AND a.project_id=?6
            AND a.profile_id=b.profile AND a.generation=b.generation AND a.revision=b.revision)",
        params![
            s.schedule_id,
            id,
            crate::threads::digest(&[s.label.as_bytes()]),
            due,
            s.owner,
            scope
        ],
        |row| row.get(0),
    )
    .map_err(StoreError::Sqlite)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct PermanentWakeOwner {
    pub address: String,
    pub profile: String,
    pub operator_id: String,
    pub project_id: String,
    pub generation: i64,
    pub revision: i64,
}

impl Store {
    pub(crate) fn wake_is_profile(&self, id: &str) -> Result<bool, StoreError> {
        profile_bound(&self.conn, id)
    }

    pub(crate) fn wake_profile_current(&self, s: &WakeSchedule) -> Result<bool, StoreError> {
        profile_current(&self.conn, s)
    }

    pub(crate) fn wake_permanent_owner(
        &self,
        id: &str,
    ) -> Result<Option<PermanentWakeOwner>, StoreError> {
        self.conn
            .query_row(
                "SELECT address,profile,operator_id,project_id,generation,revision
                 FROM wake_permanent_owners WHERE schedule_id=?1",
                [id],
                |r| {
                    Ok(PermanentWakeOwner {
                        address: r.get(0)?,
                        profile: r.get(1)?,
                        operator_id: r.get(2)?,
                        project_id: r.get(3)?,
                        generation: r.get(4)?,
                        revision: r.get(5)?,
                    })
                },
            )
            .optional()
            .map_err(StoreError::Sqlite)
    }

    pub(crate) fn wake_permanent_owner_current(
        &self,
        id: &str,
    ) -> Result<Option<PermanentWakeOwner>, StoreError> {
        self.conn
            .query_row(
                "SELECT p.address,p.profile,p.operator_id,p.project_id,p.generation,p.revision
                 FROM wake_permanent_owners p
                 JOIN desktop_profile_addresses a ON a.address=p.address
                 WHERE p.schedule_id=?1 AND a.archived=0
                   AND a.operator_id=p.operator_id AND a.project_id=p.project_id
                   AND a.profile_id=p.profile AND a.generation=p.generation
                   AND a.revision=p.revision",
                [id],
                |r| {
                    Ok(PermanentWakeOwner {
                        address: r.get(0)?,
                        profile: r.get(1)?,
                        operator_id: r.get(2)?,
                        project_id: r.get(3)?,
                        generation: r.get(4)?,
                        revision: r.get(5)?,
                    })
                },
            )
            .optional()
            .map_err(StoreError::Sqlite)
    }

    /// O(128+B), admission et retrait des seules annulées soldées dans une TX.
    #[cfg(test)]
    pub(crate) fn create_wake_schedule(&self, schedule: &WakeSchedule) -> Result<(), StoreError> {
        self.insert_wake(schedule, None)
    }
    #[cfg(test)]
    pub(crate) fn insert_wake(
        &self,
        schedule: &WakeSchedule,
        managed: Option<Option<i64>>,
    ) -> Result<(), StoreError> {
        self.insert_bound_wake(schedule, managed, None)
    }

    #[cfg(test)]
    pub(crate) fn insert_bound_wake(
        &self,
        schedule: &WakeSchedule,
        managed: Option<Option<i64>>,
        grant: Option<PersonalInbox<'_>>,
    ) -> Result<(), StoreError> {
        self.insert_bound_wake_with_limits(schedule, managed, grant, Some(16), Some(128))
    }

    pub(crate) fn insert_bound_wake_with_limits(
        &self,
        schedule: &WakeSchedule,
        managed: Option<Option<i64>>,
        grant: Option<PersonalInbox<'_>>,
        max_per_author: Option<i64>,
        max_total: Option<i64>,
    ) -> Result<(), StoreError> {
        self.insert_bound_wake_with_limits_and_permanent(
            schedule,
            managed,
            grant,
            None,
            max_per_author,
            max_total,
        )
    }

    pub(crate) fn insert_bound_wake_with_limits_and_permanent(
        &self,
        schedule: &WakeSchedule,
        managed: Option<Option<i64>>,
        grant: Option<PersonalInbox<'_>>,
        permanent: Option<&PermanentWakeOwner>,
        max_per_author: Option<i64>,
        max_total: Option<i64>,
    ) -> Result<(), StoreError> {
        validate_schedule(schedule).map_err(StoreError::Invariant)?;
        if schedule.cancelled_at.is_some()
            || schedule.occurrence.is_some()
            || (matches!(
                &schedule.cadence,
                bridget_transport::protocol::WakeCadence::At { .. }
            ) && schedule.next_calendar_date.is_none())
        {
            return Err(StoreError::Invariant("invalid_request"));
        }
        let author_cap = max_per_author.unwrap_or(10_000).clamp(1, 10_000);
        let total_cap = max_total.unwrap_or(10_000).clamp(1, 10_000);
        let tx = rusqlite::Transaction::new_unchecked(&self.conn, TransactionBehavior::Immediate)
            .map_err(StoreError::Sqlite)?;
        for owner_only in [true, false] {
            let cap = if owner_only { author_cap } else { total_cap };
            loop {
                let count: i64 = if owner_only {
                    tx.query_row(
                        "SELECT count(*) FROM wake_schedules WHERE owner=?1",
                        [&schedule.owner],
                        |r| r.get(0),
                    )
                } else {
                    tx.query_row("SELECT count(*) FROM wake_schedules", [], |r| r.get(0))
                }
                .map_err(StoreError::Sqlite)?;
                if count < cap {
                    break;
                }
                let removable:Option<String>=tx.query_row("SELECT schedule_id FROM wake_schedules WHERE cancelled_at IS NOT NULL AND (?1=0 OR owner=?2) AND (json_extract(payload,'$.occurrence') IS NULL OR json_extract(payload,'$.occurrence.phase') IN ('committed_thread','confirmed','outcome_unknown','missed_before_departure','owner_unavailable')) ORDER BY cancelled_at,schedule_id LIMIT 1",params![owner_only as i32,schedule.owner],|r|r.get(0)).optional().map_err(StoreError::Sqlite)?;
                let id = removable.ok_or(StoreError::Invariant("schedule_limit"))?;
                tx.execute("DELETE FROM wake_schedules WHERE schedule_id=?1", [id])
                    .map_err(StoreError::Sqlite)?;
            }
        }
        let payload = serde_json::to_string(schedule)
            .map_err(|_| StoreError::Invariant("invalid_request"))?;
        tx.execute("INSERT INTO wake_schedules(schedule_id,owner,next_at,cancelled_at,payload) VALUES(?1,?2,?3,NULL,?4)",params![schedule.schedule_id,schedule.owner,schedule.next_at,payload]).map_err(StoreError::Sqlite)?;
        bind_profile(&tx, schedule, managed, grant)?;
        if let Some(perm) = permanent {
            let inbox = PersonalInbox {
                binding: crate::agent_profile::personal::ProfileBinding {
                    operator: &perm.operator_id,
                    project: &perm.project_id,
                    profile: &perm.profile,
                    generation: perm.generation,
                },
                address: &perm.address,
                revision: perm.revision,
            };
            if schedule.owner_native.is_some() || !inbox.current(&tx).map_err(StoreError::Sqlite)? {
                return Err(StoreError::Invariant("wake_profile_unverified"));
            }
            tx.execute(
                "INSERT INTO wake_permanent_owners(schedule_id,address,profile,operator_id,project_id,generation,revision)
                 VALUES(?1,?2,?3,?4,?5,?6,?7)",
                params![
                    schedule.schedule_id,
                    perm.address,
                    perm.profile,
                    perm.operator_id,
                    perm.project_id,
                    perm.generation,
                    perm.revision,
                ],
            )
            .map_err(StoreError::Sqlite)?;
        }
        if let Some(once) = managed {
            super::wake_limits::admit(&tx, schedule, once)?;
        }
        tx.commit().map_err(StoreError::Sqlite)
    }
    /// O(N+B). owner=None réservé au chemin humain attesté, jamais MCP.
    pub(crate) fn list_wake_schedules(
        &self,
        owner: Option<&str>,
    ) -> Result<Vec<WakeSchedule>, StoreError> {
        let mut statement=self.conn.prepare("SELECT payload FROM wake_schedules WHERE (?1 IS NULL OR owner=?1) ORDER BY cancelled_at IS NOT NULL, next_at, schedule_id LIMIT 10000").map_err(StoreError::Sqlite)?;
        let rows = statement
            .query_map([owner], |r| r.get::<_, String>(0))
            .map_err(StoreError::Sqlite)?;
        rows.map(|row| decode(&row.map_err(StoreError::Sqlite)?))
            .collect()
    }
    pub(crate) fn wake_schedule(&self, id: &str) -> Result<Option<WakeSchedule>, StoreError> {
        self.conn
            .query_row(
                "SELECT payload FROM wake_schedules WHERE schedule_id=?1",
                [id],
                |r| r.get::<_, String>(0),
            )
            .optional()
            .map_err(StoreError::Sqlite)?
            .map(|p| decode(&p))
            .transpose()
    }
    /// O(log128+B). Remplace une programmation active de ce propriétaire (action
    /// `update`) ; renvoie false si elle est annulée ou appartient à un autre agent.
    pub(crate) fn replace_wake_schedule(
        &self,
        owner: &str,
        schedule: &WakeSchedule,
    ) -> Result<bool, StoreError> {
        validate_schedule(schedule).map_err(StoreError::Invariant)?;
        if schedule.owner != owner || schedule.cancelled_at.is_some() {
            return Err(StoreError::Invariant("not_owner"));
        }
        let payload = serde_json::to_string(schedule)
            .map_err(|_| StoreError::Invariant("invalid_request"))?;
        let changed = self
            .conn
            .execute(
                "UPDATE wake_schedules SET next_at=?1,payload=?2 WHERE schedule_id=?3 AND owner=?4 AND cancelled_at IS NULL
                  AND NOT EXISTS(SELECT 1 FROM wake_profile_bindings WHERE schedule_id=?3)",
                params![schedule.next_at, payload, schedule.schedule_id, owner],
            )
            .map_err(StoreError::Sqlite)?;
        Ok(changed == 1)
    }
    /// O(log128+B). Annule le futur ; n'invente aucun résultat d'une remise.
    pub(crate) fn cancel_wake_schedule(
        &self,
        owner: Option<&str>,
        id: &str,
        now: i64,
    ) -> Result<bool, StoreError> {
        let tx = rusqlite::Transaction::new_unchecked(&self.conn, TransactionBehavior::Immediate)
            .map_err(StoreError::Sqlite)?;
        let payload: String = tx
            .query_row(
                "SELECT payload FROM wake_schedules WHERE schedule_id=?1",
                [id],
                |r| r.get(0),
            )
            .optional()
            .map_err(StoreError::Sqlite)?
            .ok_or(StoreError::Invariant("target_unknown"))?;
        let mut schedule = decode(&payload)?;
        if owner.is_some_and(|owner| owner != schedule.owner) {
            return Err(StoreError::Invariant("not_owner"));
        }
        if schedule.cancelled_at.is_some() {
            return Ok(false);
        }
        schedule.cancelled_at = Some(now);
        let payload = serde_json::to_string(&schedule)
            .map_err(|_| StoreError::Invariant("invalid_request"))?;
        tx.execute(
            "UPDATE wake_schedules SET cancelled_at=?1,payload=?2 WHERE schedule_id=?3",
            params![now, payload, id],
        )
        .map_err(StoreError::Sqlite)?;
        tx.commit().map_err(StoreError::Sqlite)?;
        Ok(true)
    }
    /// O(log128+B). Avancement sans gel : saut ancien ou nouvelle zone future.
    pub(crate) fn advance_wake_calendar(
        &self,
        id: &str,
        expected_next_at: i64,
        calculated_tz: &str,
        current_tz: &str,
        next_at: i64,
        next_calendar_date: Option<&str>,
        now: i64,
    ) -> Result<bool, StoreError> {
        if calculated_tz != current_tz || next_at <= now {
            return Ok(false);
        }
        let tx = rusqlite::Transaction::new_unchecked(&self.conn, TransactionBehavior::Immediate)
            .map_err(StoreError::Sqlite)?;
        let payload:Option<String>=tx.query_row("SELECT payload FROM wake_schedules WHERE schedule_id=?1 AND next_at=?2 AND cancelled_at IS NULL",params![id,expected_next_at],|r|r.get(0)).optional().map_err(StoreError::Sqlite)?;
        let Some(payload) = payload else {
            return Ok(false);
        };
        let mut schedule = decode(&payload)?;
        if schedule
            .occurrence
            .as_ref()
            .is_some_and(|w| !w.phase.terminal())
        {
            return Ok(false);
        }
        if matches!(
            &schedule.cadence,
            bridget_transport::protocol::WakeCadence::At { .. }
        ) && next_calendar_date.is_none()
        {
            return Err(StoreError::Invariant("calendar_unavailable"));
        }
        schedule.next_at = next_at;
        schedule.next_calendar_date = next_calendar_date.map(str::to_owned);
        schedule.timezone = current_tz.into();
        let payload = serde_json::to_string(&schedule)
            .map_err(|_| StoreError::Invariant("invalid_request"))?;
        let changed=tx.execute("UPDATE wake_schedules SET next_at=?1,payload=?2 WHERE schedule_id=?3 AND next_at=?4 AND cancelled_at IS NULL",params![next_at,payload,id,expected_next_at]).map_err(StoreError::Sqlite)?;
        tx.commit().map_err(StoreError::Sqlite)?;
        Ok(changed == 1)
    }
    /// O(log128+B). Avance une programmation munie d'une sonde déterministe muette
    /// (0 jeton LLM) en mémorisant l'empreinte observée et en incrémentant le compteur.
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn record_wake_probe_suppressed(
        &self,
        id: &str,
        expected_next_at: i64,
        calculated_tz: &str,
        current_tz: &str,
        next_at: i64,
        calendar_date: Option<&str>,
        next_calendar_date: Option<&str>,
        digest: &str,
        exit_code: Option<i32>,
        observed_at: i64,
    ) -> Result<bool, StoreError> {
        if calculated_tz != current_tz {
            return Ok(false);
        }
        let tx = rusqlite::Transaction::new_unchecked(&self.conn, TransactionBehavior::Immediate)
            .map_err(StoreError::Sqlite)?;
        let payload: Option<String> = tx
            .query_row(
                "SELECT payload FROM wake_schedules WHERE schedule_id=?1 AND next_at=?2 AND cancelled_at IS NULL",
                params![id, expected_next_at],
                |r| r.get(0),
            )
            .optional()
            .map_err(StoreError::Sqlite)?;
        let Some(payload) = payload else {
            return Ok(false);
        };
        let mut schedule = decode(&payload)?;
        if schedule
            .occurrence
            .as_ref()
            .is_some_and(|w| !w.phase.terminal())
        {
            return Ok(false);
        }
        if matches!(
            &schedule.cadence,
            bridget_transport::protocol::WakeCadence::At { .. }
        ) && next_calendar_date.is_none()
        {
            return Err(StoreError::Invariant("calendar_unavailable"));
        }
        schedule.next_at = next_at;
        schedule.next_calendar_date = next_calendar_date.map(str::to_owned);
        schedule.timezone = current_tz.into();
        if let Some(day) = calendar_date {
            schedule.previous_calendar_date = Some(day.into());
        }
        schedule.last_probe_digest = Some(digest.to_owned());
        schedule.last_probe_exit = exit_code;
        schedule.last_probe_at = Some(observed_at);
        schedule.probe_suppressed_count = schedule.probe_suppressed_count.saturating_add(1);
        let payload = serde_json::to_string(&schedule)
            .map_err(|_| StoreError::Invariant("invalid_request"))?;
        let changed = tx
            .execute(
                "UPDATE wake_schedules SET next_at=?1,payload=?2 WHERE schedule_id=?3 AND next_at=?4 AND cancelled_at IS NULL",
                params![next_at, payload, id, expected_next_at],
            )
            .map_err(StoreError::Sqlite)?;
        tx.commit().map_err(StoreError::Sqlite)?;
        Ok(changed == 1)
    }
    /// O(log128+B). Avance une surveillance native muette (`watch`, 0 jeton LLM) en
    /// mémorisant empreinte, empreinte fichiers et horodate d'activité.
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn record_wake_watch_suppressed(
        &self,
        id: &str,
        expected_next_at: i64,
        calculated_tz: &str,
        current_tz: &str,
        next_at: i64,
        calendar_date: Option<&str>,
        next_calendar_date: Option<&str>,
        digest: &str,
        path_digest: Option<&str>,
        activity_at: i64,
        observed_at: i64,
    ) -> Result<bool, StoreError> {
        if calculated_tz != current_tz {
            return Ok(false);
        }
        let tx = rusqlite::Transaction::new_unchecked(&self.conn, TransactionBehavior::Immediate)
            .map_err(StoreError::Sqlite)?;
        let payload: Option<String> = tx
            .query_row(
                "SELECT payload FROM wake_schedules WHERE schedule_id=?1 AND next_at=?2 AND cancelled_at IS NULL",
                params![id, expected_next_at],
                |r| r.get(0),
            )
            .optional()
            .map_err(StoreError::Sqlite)?;
        let Some(payload) = payload else {
            return Ok(false);
        };
        let mut schedule = decode(&payload)?;
        if schedule
            .occurrence
            .as_ref()
            .is_some_and(|w| !w.phase.terminal())
        {
            return Ok(false);
        }
        if matches!(
            &schedule.cadence,
            bridget_transport::protocol::WakeCadence::At { .. }
        ) && next_calendar_date.is_none()
        {
            return Err(StoreError::Invariant("calendar_unavailable"));
        }
        schedule.next_at = next_at;
        schedule.next_calendar_date = next_calendar_date.map(str::to_owned);
        schedule.timezone = current_tz.into();
        if let Some(day) = calendar_date {
            schedule.previous_calendar_date = Some(day.into());
        }
        schedule.last_probe_digest = Some(digest.to_owned());
        schedule.last_path_digest = path_digest.map(str::to_owned);
        schedule.last_activity_at = Some(activity_at);
        schedule.last_probe_at = Some(observed_at);
        schedule.probe_suppressed_count = schedule.probe_suppressed_count.saturating_add(1);
        let payload = serde_json::to_string(&schedule)
            .map_err(|_| StoreError::Invariant("invalid_request"))?;
        let changed = tx
            .execute(
                "UPDATE wake_schedules SET next_at=?1,payload=?2 WHERE schedule_id=?3 AND next_at=?4 AND cancelled_at IS NULL",
                params![next_at, payload, id, expected_next_at],
            )
            .map_err(StoreError::Sqlite)?;
        tx.commit().map_err(StoreError::Sqlite)?;
        Ok(changed == 1)
    }
    /// O(log128+B). Mémorise l'observation d'une sonde `watch` ayant réveillé la cible.
    pub(crate) fn update_wake_watch_observation(
        &self,
        id: &str,
        digest: &str,
        path_digest: Option<&str>,
        activity_at: i64,
        observed_at: i64,
    ) -> Result<bool, StoreError> {
        let tx = rusqlite::Transaction::new_unchecked(&self.conn, TransactionBehavior::Immediate)
            .map_err(StoreError::Sqlite)?;
        let payload: Option<String> = tx
            .query_row(
                "SELECT payload FROM wake_schedules WHERE schedule_id=?1",
                [id],
                |r| r.get(0),
            )
            .optional()
            .map_err(StoreError::Sqlite)?;
        let Some(payload) = payload else {
            return Ok(false);
        };
        let mut schedule = decode(&payload)?;
        schedule.last_probe_digest = Some(digest.to_owned());
        schedule.last_path_digest = path_digest.map(str::to_owned);
        schedule.last_activity_at = Some(activity_at);
        schedule.last_probe_at = Some(observed_at);
        schedule.last_wake_at = Some(observed_at);
        let payload = serde_json::to_string(&schedule)
            .map_err(|_| StoreError::Invariant("invalid_request"))?;
        let changed = tx
            .execute(
                "UPDATE wake_schedules SET payload=?1 WHERE schedule_id=?2",
                params![payload, id],
            )
            .map_err(StoreError::Sqlite)?;
        tx.commit().map_err(StoreError::Sqlite)?;
        Ok(changed == 1)
    }
    /// O(log128+B). Mémorise la dernière observation d'une sonde ayant déclenché un réveil.
    pub(crate) fn update_wake_probe_observation(
        &self,
        id: &str,
        digest: &str,
        exit_code: Option<i32>,
        observed_at: i64,
    ) -> Result<bool, StoreError> {
        let tx = rusqlite::Transaction::new_unchecked(&self.conn, TransactionBehavior::Immediate)
            .map_err(StoreError::Sqlite)?;
        let payload: Option<String> = tx
            .query_row(
                "SELECT payload FROM wake_schedules WHERE schedule_id=?1",
                [id],
                |r| r.get(0),
            )
            .optional()
            .map_err(StoreError::Sqlite)?;
        let Some(payload) = payload else {
            return Ok(false);
        };
        let mut schedule = decode(&payload)?;
        schedule.last_probe_digest = Some(digest.to_owned());
        schedule.last_probe_exit = exit_code;
        schedule.last_probe_at = Some(observed_at);
        schedule.last_wake_at = Some(observed_at);
        let payload = serde_json::to_string(&schedule)
            .map_err(|_| StoreError::Invariant("invalid_request"))?;
        let changed = tx
            .execute(
                "UPDATE wake_schedules SET payload=?1 WHERE schedule_id=?2",
                params![payload, id],
            )
            .map_err(StoreError::Sqlite)?;
        tx.commit().map_err(StoreError::Sqlite)?;
        Ok(changed == 1)
    }
    /// O(log128+B). CAS de l'échéance ET du canon ; fingerprint observé au puits.
    pub(crate) fn freeze_wake_occurrence(
        &self,
        id: &str,
        expected_next_at: i64,
        calculated_tz: &str,
        current_tz: &str,
        wake: &FrozenWake,
        next_at: i64,
        calendar_date: Option<&str>,
        next_calendar_date: Option<&str>,
    ) -> Result<bool, StoreError> {
        if calculated_tz != current_tz {
            return Ok(false);
        }
        let tx = rusqlite::Transaction::new_unchecked(&self.conn, TransactionBehavior::Immediate)
            .map_err(StoreError::Sqlite)?;
        let payload:Option<String>=tx.query_row("SELECT payload FROM wake_schedules WHERE schedule_id=?1 AND next_at=?2 AND cancelled_at IS NULL",params![id,expected_next_at],|r|r.get(0)).optional().map_err(StoreError::Sqlite)?;
        let Some(payload) = payload else {
            return Ok(false);
        };
        let mut schedule = decode(&payload)?;
        if schedule
            .occurrence
            .as_ref()
            .is_some_and(|w| !w.phase.terminal())
        {
            return Ok(false);
        }
        if wake.source != crate::wake_schedules::WakeSource::Scheduled
            || wake.owner != schedule.owner
            || wake.target != schedule.target
            || wake.owner_project != schedule.owner_project
            || wake.owner_native != schedule.owner_native
            || wake.label != schedule.label
            || wake.due_at < expected_next_at
            || next_at <= wake.due_at
            || wake.phase != WakePhase::Prepared
            || wake.id != format!("wake:{}:{}", id, wake.due_at)
        {
            return Err(StoreError::Invariant("invalid_request"));
        }
        let mut frozen = wake.clone();
        frozen.freeze_canonical().map_err(StoreError::Invariant)?;
        if !wake.canonical_bytes.is_empty() && frozen.canonical_bytes != wake.canonical_bytes {
            return Err(StoreError::Invariant("envelope_mismatch"));
        }
        if let WakeTarget::Agent { id: address } = &schedule.target
            && crate::agent_profile::personal::reserved(&tx, address).map_err(StoreError::Sqlite)?
            && (wake.due_at != expected_next_at || !profile_envelope(&schedule, &frozen))
        {
            return Ok(false);
        }
        if !profile_current(&tx, &schedule)? {
            return Ok(false);
        }
        if !super::wake_limits::reserve(&tx, &schedule, &wake.id, wake.issued_at)? {
            return Ok(false);
        }
        schedule.occurrence = Some(frozen);
        if matches!(
            &schedule.cadence,
            bridget_transport::protocol::WakeCadence::At { .. }
        ) && next_calendar_date.is_none()
        {
            return Err(StoreError::Invariant("calendar_unavailable"));
        }
        schedule.next_at = next_at;
        schedule.next_calendar_date = next_calendar_date.map(str::to_owned);
        schedule.timezone = current_tz.into();
        if let Some(day) = calendar_date {
            schedule.previous_calendar_date = Some(day.into());
        }
        let payload = serde_json::to_string(&schedule)
            .map_err(|_| StoreError::Invariant("invalid_request"))?;
        let changed=tx.execute("UPDATE wake_schedules SET next_at=?1,payload=?2 WHERE schedule_id=?3 AND next_at=?4 AND cancelled_at IS NULL",params![next_at,payload,id,expected_next_at]).map_err(StoreError::Sqlite)?;
        tx.commit().map_err(StoreError::Sqlite)?;
        Ok(changed == 1)
    }
    /// O(log128+B). Seule la preuve courante peut avancer la phase et next_at.
    pub(crate) fn settle_wake_occurrence(
        &self,
        id: &str,
        key: &str,
        phase: WakePhase,
        next_at: i64,
        next_calendar_date: Option<&str>,
    ) -> Result<bool, StoreError> {
        let tx = rusqlite::Transaction::new_unchecked(&self.conn, TransactionBehavior::Immediate)
            .map_err(StoreError::Sqlite)?;
        let payload: Option<String> = tx
            .query_row(
                "SELECT payload FROM wake_schedules WHERE schedule_id=?1",
                [id],
                |r| r.get(0),
            )
            .optional()
            .map_err(StoreError::Sqlite)?;
        let Some(payload) = payload else {
            return Ok(false);
        };
        let mut schedule = decode(&payload)?;
        if matches!(phase, WakePhase::Confirmed | WakePhase::DispatchingAgent)
            && profile_bound(&tx, id)?
        {
            let enabled: bool = tx
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM wake_limits WHERE schedule_id=?1 AND paused=0)",
                    [id],
                    |row| row.get(0),
                )
                .map_err(StoreError::Sqlite)?;
            if !enabled || !profile_current(&tx, &schedule)? {
                return Ok(false);
            }
        }
        let Some(wake) = schedule.occurrence.as_mut() else {
            return Ok(false);
        };
        if wake.id != key || wake.phase.terminal() {
            return Ok(false);
        }
        if phase == WakePhase::Prepared
            || (wake.phase == WakePhase::DispatchingAgent
                && !matches!(phase, WakePhase::Confirmed | WakePhase::OutcomeUnknown))
        {
            return Err(StoreError::Invariant("invalid_request"));
        }
        if matches!(phase, WakePhase::Confirmed | WakePhase::CommittedThread) {
            tx.execute(
                "UPDATE wake_limits SET confirmed=confirmed+1 WHERE schedule_id=?1",
                [id],
            )
            .map_err(StoreError::Sqlite)?;
        }
        wake.phase = phase;
        if wake.phase.terminal() {
            if next_at <= wake.due_at || next_at < schedule.next_at {
                return Err(StoreError::Invariant("invalid_request"));
            }
            if matches!(
                &schedule.cadence,
                bridget_transport::protocol::WakeCadence::At { .. }
            ) && next_calendar_date.is_none()
            {
                return Err(StoreError::Invariant("calendar_unavailable"));
            }
            schedule.next_at = next_at;
            schedule.next_calendar_date = next_calendar_date.map(str::to_owned);
        }
        let payload = serde_json::to_string(&schedule)
            .map_err(|_| StoreError::Invariant("invalid_request"))?;
        tx.execute(
            "UPDATE wake_schedules SET next_at=?1,payload=?2 WHERE schedule_id=?3",
            params![schedule.next_at, payload, id],
        )
        .map_err(StoreError::Sqlite)?;
        tx.commit().map_err(StoreError::Sqlite)?;
        Ok(true)
    }
}

#[cfg(test)]
#[path = "wake_schedules_tests.rs"]
mod tests;
