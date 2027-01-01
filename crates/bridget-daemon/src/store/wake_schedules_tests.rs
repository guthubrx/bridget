use super::*;
use crate::wake_schedules::{WakeSource, calculate_cadence};
use bridget_transport::protocol::{WakeCadence, WakeTarget};
#[test]
#[allow(non_snake_case)] // nom des filtres documentés de la recette 158B/159
fn wake158B_groupe1_sql_limites_physiques_et_annulees() {
    let dir =
        std::env::temp_dir().join(format!("bridget-wake-bounds158B-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir(&dir).unwrap();
    std::fs::set_permissions(
        &dir,
        <std::fs::Permissions as std::os::unix::fs::PermissionsExt>::from_mode(0o700),
    )
    .unwrap();
    let store = Store::open(&dir.join("wake.sqlite")).unwrap();
    let mut s = WakeSchedule {
        schedule_id: uuid::Uuid::new_v4().to_string(),
        owner: "owner0".into(),
        owner_project: None,
        owner_native: None,
        target: WakeTarget::SelfTarget {},
        cadence: WakeCadence::Interval { seconds: 60 },
        label: String::new(),
        anchor_at: 0,
        next_at: 60,
        timezone: "UTC:0".into(),
        next_calendar_date: None,
        previous_calendar_date: None,
        occurrence: None,
        cancelled_at: None,
        probe: None,
        watch: None,
        last_probe_digest: None,
        last_probe_exit: None,
        last_probe_at: None,
        last_wake_at: None,
        last_activity_at: None,
        last_path_digest: None,
        probe_suppressed_count: 0,
    };
    for owner in 0..8 {
        for _ in 0..16 {
            s.owner = format!("owner{owner}");
            s.schedule_id = uuid::Uuid::new_v4().to_string();
            store.create_wake_schedule(&s).unwrap();
        }
    }
    assert_eq!(store.list_wake_schedules(None).unwrap().len(), 128);
    s.schedule_id = uuid::Uuid::new_v4().to_string();
    assert!(
        store
            .create_wake_schedule(&s)
            .unwrap_err()
            .to_string()
            .contains("schedule_limit")
    );
    assert_eq!(store.list_wake_schedules(None).unwrap().len(), 128);
    let first = store.list_wake_schedules(Some("owner7")).unwrap()[0]
        .schedule_id
        .clone();
    let mut held = FrozenWake {
        version: 1,
        source: WakeSource::Scheduled,
        target: s.target.clone(),
        owner: s.owner.clone(),
        owner_project: s.owner_project.clone(),
        owner_native: None,
        due_at: 60,
        issued_at: 60,
        grace_until: 660,
        id: format!("wake:{first}:60"),
        label: String::new(),
        body: String::new(),
        canonical_bytes: Vec::new(),
        thread_operation_id: None,
        delivery_id: None,
        phase: WakePhase::Prepared,
    };
    held.freeze_canonical().unwrap();
    assert!(
        store
            .freeze_wake_occurrence(&first, 60, "UTC:0", "UTC:0", &held, 120, None, None)
            .unwrap()
    );
    assert!(
        store
            .cancel_wake_schedule(Some("foreign"), &first, 1)
            .is_err()
    );
    assert!(
        store
            .cancel_wake_schedule(Some("owner7"), &first, 2)
            .unwrap()
    );
    assert!(
        !store
            .cancel_wake_schedule(Some("owner7"), &first, 3)
            .unwrap()
    );
    assert_eq!(store.list_wake_schedules(None).unwrap().len(), 128);
    assert!(
        store
            .create_wake_schedule(&s)
            .unwrap_err()
            .to_string()
            .contains("schedule_limit")
    );
    assert_eq!(store.list_wake_schedules(None).unwrap().len(), 128);
    assert!(
        store
            .settle_wake_occurrence(&first, &held.id, WakePhase::OwnerUnavailable, 120, None)
            .unwrap()
    );
    store.create_wake_schedule(&s).unwrap();
    assert_eq!(store.list_wake_schedules(None).unwrap().len(), 128);
    assert_eq!(store.list_wake_schedules(Some("owner7")).unwrap().len(), 16);
    assert!(
        store
            .cancel_wake_schedule(Some("owner7"), &first, 4)
            .is_err()
    );
    drop(store);
    std::fs::remove_dir_all(dir).unwrap();
}
#[test]
#[allow(non_snake_case)] // nom des filtres documentés de la recette 158B/159
fn wake158B_groupe3_intervalle_gel_restart_et_frontieres() {
    let dir =
        std::env::temp_dir().join(format!("bridget-wake-freeze158B-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir(&dir).unwrap();
    std::fs::set_permissions(
        &dir,
        <std::fs::Permissions as std::os::unix::fs::PermissionsExt>::from_mode(0o700),
    )
    .unwrap();
    let path = dir.join("wake.sqlite");
    let store = Store::open(&path).unwrap();
    let s = WakeSchedule {
        schedule_id: uuid::Uuid::new_v4().to_string(),
        owner: "owner".into(),
        owner_project: None,
        owner_native: None,
        target: WakeTarget::Thread {
            id: uuid::Uuid::new_v4().to_string(),
        },
        cadence: WakeCadence::Interval { seconds: 60 },
        label: "étiquette entière".into(),
        anchor_at: 0,
        next_at: 60,
        timezone: String::new(),
        next_calendar_date: None,
        previous_calendar_date: None,
        occurrence: None,
        cancelled_at: None,
        probe: None,
        watch: None,
        last_probe_digest: None,
        last_probe_exit: None,
        last_probe_at: None,
        last_wake_at: None,
        last_activity_at: None,
        last_path_digest: None,
        probe_suppressed_count: 0,
    };
    store.create_wake_schedule(&s).unwrap();
    let calc = calculate_cadence(&s, 601).unwrap();
    assert_eq!(calc.due_at, Some(600));
    assert_eq!(calc.next_at, 660);
    let mut wake = FrozenWake {
        version: 1,
        source: WakeSource::Scheduled,
        target: s.target.clone(),
        owner: s.owner.clone(),
        owner_project: s.owner_project.clone(),
        owner_native: None,
        due_at: 600,
        issued_at: 601,
        grace_until: 1200,
        id: format!("wake:{}:600", s.schedule_id),
        label: s.label.clone(),
        body: s.label.clone(),
        canonical_bytes: Vec::new(),
        thread_operation_id: Some(uuid::Uuid::new_v4().to_string()),
        delivery_id: None,
        phase: WakePhase::Prepared,
    };
    wake.freeze_canonical().unwrap();
    assert!(
        !store
            .freeze_wake_occurrence(
                &s.schedule_id,
                60,
                &calc.fingerprint,
                "obsolete",
                &wake,
                660,
                None,
                None
            )
            .unwrap()
    );
    assert!(
        store
            .wake_schedule(&s.schedule_id)
            .unwrap()
            .unwrap()
            .occurrence
            .is_none()
    );
    assert!(
        store
            .freeze_wake_occurrence(
                &s.schedule_id,
                60,
                &calc.fingerprint,
                &calc.fingerprint,
                &wake,
                660,
                None,
                None
            )
            .unwrap()
    );
    assert!(
        !store
            .freeze_wake_occurrence(
                &s.schedule_id,
                60,
                &calc.fingerprint,
                &calc.fingerprint,
                &wake,
                660,
                None,
                None
            )
            .unwrap()
    );
    assert!(
        !store
            .advance_wake_calendar(
                &s.schedule_id,
                660,
                &calc.fingerprint,
                &calc.fingerprint,
                720,
                None,
                601
            )
            .unwrap()
    );
    drop(store);
    let store = Store::open(&path).unwrap();
    let loaded = store
        .wake_schedule(&s.schedule_id)
        .unwrap()
        .unwrap()
        .occurrence
        .unwrap();
    assert_eq!(loaded, wake);
    assert!(
        store
            .settle_wake_occurrence(
                &s.schedule_id,
                &wake.id,
                WakePhase::OutcomeUnknown,
                1260,
                None
            )
            .unwrap()
    );
    assert!(
        !store
            .settle_wake_occurrence(&s.schedule_id, &wake.id, WakePhase::Confirmed, 1260, None)
            .unwrap()
    );
    let saved = store.wake_schedule(&s.schedule_id).unwrap().unwrap();
    assert_eq!(
        saved.occurrence.unwrap().canonical_bytes,
        wake.canonical_bytes
    );
    assert_eq!(saved.next_at, 1260);
    // Une occurrence fixe bloquée deux jours avance aussi sa date civile.
    let mut fixed = s.clone();
    fixed.schedule_id = uuid::Uuid::new_v4().to_string();
    fixed.cadence = WakeCadence::At {
        time: "09:00".into(),
        weekdays: vec![1, 2, 3, 4, 5, 6, 7],
    };
    fixed.next_at = 1_791_804_000;
    let initial = calculate_cadence(&fixed, fixed.next_at).unwrap();
    fixed.next_at = initial.next_at;
    fixed.timezone = initial.fingerprint.clone();
    fixed.next_calendar_date = initial.next_calendar_date.clone();
    store.create_wake_schedule(&fixed).unwrap();
    let due = calculate_cadence(&fixed, fixed.next_at).unwrap();
    let mut held = wake.clone();
    held.id = format!("wake:{}:{}", fixed.schedule_id, fixed.next_at);
    held.due_at = fixed.next_at;
    held.issued_at = fixed.next_at;
    held.grace_until = fixed.next_at + 600;
    held.thread_operation_id = Some(uuid::Uuid::new_v4().to_string());
    held.phase = WakePhase::Prepared;
    held.freeze_canonical().unwrap();
    assert!(
        store
            .freeze_wake_occurrence(
                &fixed.schedule_id,
                fixed.next_at,
                &due.fingerprint,
                &due.fingerprint,
                &held,
                due.next_at,
                due.calendar_date.as_deref(),
                due.next_calendar_date.as_deref()
            )
            .unwrap()
    );
    let blocked = store.wake_schedule(&fixed.schedule_id).unwrap().unwrap();
    let late = held.due_at + 2 * 86400 + 3600;
    let future = calculate_cadence(&blocked, late).unwrap();
    assert!(future.next_at > late);
    assert_ne!(blocked.next_calendar_date, future.next_calendar_date);
    assert!(
        store
            .settle_wake_occurrence(
                &fixed.schedule_id,
                &held.id,
                WakePhase::OutcomeUnknown,
                future.next_at,
                None
            )
            .is_err()
    );
    assert_eq!(
        store.wake_schedule(&fixed.schedule_id).unwrap().unwrap(),
        blocked
    );
    assert!(
        store
            .settle_wake_occurrence(
                &fixed.schedule_id,
                &held.id,
                WakePhase::OutcomeUnknown,
                future.next_at,
                future.next_calendar_date.as_deref()
            )
            .unwrap()
    );
    let resumed = store.wake_schedule(&fixed.schedule_id).unwrap().unwrap();
    assert_eq!(resumed.next_at, future.next_at);
    assert_eq!(resumed.next_calendar_date, future.next_calendar_date);
    assert_eq!(
        resumed.occurrence.as_ref().unwrap().canonical_bytes,
        held.canonical_bytes
    );
    let next_due = calculate_cadence(&resumed, resumed.next_at + 1).unwrap();
    assert_eq!(next_due.calendar_date, resumed.next_calendar_date);
    drop(store);
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn wake361_expiration_compatibility_and_owner_budget() {
    use bridget_transport::protocol::WakeManagement;
    let dir = std::env::temp_dir().join(format!("bridget-wake-budget361-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir(&dir).unwrap();
    std::fs::set_permissions(
        &dir,
        <std::fs::Permissions as std::os::unix::fs::PermissionsExt>::from_mode(0o700),
    )
    .unwrap();
    let store = Store::open(&dir.join("wake.sqlite")).unwrap();
    let mut s = limited_schedule362();
    let legacy = s.clone();
    store.create_wake_schedule(&legacy).unwrap();
    assert!(store.wake_limit(&legacy, 0).unwrap().is_none());
    s.schedule_id = uuid::Uuid::new_v4().to_string();
    s.cadence = WakeCadence::Once { at: 60 };
    assert_eq!(calculate_cadence(&s, 0).unwrap().next_at, 60);
    assert_eq!(calculate_cadence(&s, 120).unwrap().due_at, Some(60));
    s.cadence = WakeCadence::Interval { seconds: 60 };
    let first = s.schedule_id.clone();
    store.insert_wake(&s, Some(Some(60))).unwrap();
    assert!(
        store
            .manage_wakes(std::slice::from_ref(&first), WakeManagement::Permanent, 30)
            .is_err()
    );
    assert!(
        store
            .manage_wakes(
                &[first.clone(), legacy.schedule_id.clone()],
                WakeManagement::Pause,
                30
            )
            .is_err()
    );
    assert!(!store.wake_limit(&s, 30).unwrap().unwrap().paused);
    let mut held = FrozenWake {
        version: 1,
        source: WakeSource::Scheduled,
        target: s.target.clone(),
        owner: s.owner.clone(),
        owner_project: None,
        owner_native: None,
        due_at: 60,
        issued_at: 60,
        grace_until: 660,
        id: format!("wake:{first}:60"),
        label: String::new(),
        body: String::new(),
        canonical_bytes: Vec::new(),
        thread_operation_id: None,
        delivery_id: None,
        phase: WakePhase::Prepared,
    };
    held.freeze_canonical().unwrap();
    assert!(
        store
            .freeze_wake_occurrence(&first, 60, "UTC:0", "UTC:0", &held, 661, None, None)
            .unwrap()
    );
    assert!(
        !store
            .freeze_wake_occurrence(&first, 60, "UTC:0", "UTC:0", &held, 661, None, None)
            .unwrap()
    );
    drop(store);
    let store = Store::open(&dir.join("wake.sqlite")).unwrap();
    assert!(
        store
            .settle_wake_occurrence(&first, &held.id, WakePhase::Confirmed, 661, None)
            .unwrap()
    );
    let limit = store.wake_limit(&s, 70).unwrap().unwrap();
    assert_eq!((limit.prepared, limit.confirmed), (1, 1));
    assert!(limit.expired(&s, 70));
    s.schedule_id = uuid::Uuid::new_v4().to_string();
    store.insert_wake(&s, Some(None)).unwrap();
    let ids = std::slice::from_ref(&s.schedule_id);
    store.manage_wakes(ids, WakeManagement::Pause, 70).unwrap();
    assert!(!super::super::wake_limits::reserve(store.connection(), &s, "paused", 70).unwrap());
    store.manage_wakes(ids, WakeManagement::Resume, 70).unwrap();
    assert!(
        store
            .wake_limit(&s, 70)
            .unwrap()
            .unwrap()
            .expired(&s, 86400)
    );
    store
        .manage_wakes(ids, WakeManagement::Permanent, 70)
        .unwrap();
    let limit_cap = super::super::wake_limits::LIMIT;
    assert_eq!(limit_cap, 10_000);
    // 1 départ déjà enregistré à t=60 ; pré-remplir jusqu'à LIMIT-1 puis réserver le dernier.
    store
        .connection()
        .execute(
            "WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt WHERE x < ?2)
             INSERT INTO wake_departures(occurrence, owner, issued_at)
             SELECT 'seed-' || x, ?1, 70 FROM cnt",
            rusqlite::params![&s.owner, limit_cap - 2],
        )
        .unwrap();
    assert!(super::super::wake_limits::reserve(store.connection(), &s, "key-last", 70).unwrap());
    assert!(!super::super::wake_limits::reserve(store.connection(), &s, "over", 80).unwrap());
    assert_eq!(
        store.wake_limit(&s, 80).unwrap().unwrap().resume_at,
        Some(86460)
    );
    assert!(super::super::wake_limits::reserve(store.connection(), &s, "after", 86460).unwrap());
    assert_eq!(
        store.wake_schedule(&legacy.schedule_id).unwrap().unwrap(),
        legacy
    );
    drop(store);
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn desktop362_wake_retains_only_the_original_profile_authority() {
    use crate::agent_profile::{
        AgentProfileStore,
        personal::{PersonalInbox, ProfileBinding, project_scope},
    };
    use bridget_transport::protocol::CommunicationProject;
    let id = || uuid::Uuid::new_v4().to_string();
    let dir = std::env::temp_dir().join(format!("bridget-wake362-{}", id()));
    std::fs::create_dir(&dir).unwrap();
    std::fs::set_permissions(
        &dir,
        <std::fs::Permissions as std::os::unix::fs::PermissionsExt>::from_mode(0o700),
    )
    .unwrap();
    let path = dir.join("wake.sqlite");
    let store = Store::open(&path).unwrap();
    let mut registry = AgentProfileStore::open(&path).unwrap();
    let operator = id();
    let profile = id();
    let project = CommunicationProject {
        host: "machine-test".into(),
        root: "/projet".into(),
    };
    let scope = project_scope(&project).unwrap();
    registry.ensure_agent_ids([&operator]).unwrap();
    let b = ProfileBinding {
        operator: &operator,
        profile: &profile,
        project: &scope,
        generation: 0,
    };
    let address = registry.reserve_personal_address(b).unwrap();
    let mut s = WakeSchedule {
        schedule_id: id(),
        owner: operator.clone(),
        owner_project: Some(project),
        owner_native: None,
        target: WakeTarget::Agent {
            id: address.address.clone(),
        },
        cadence: WakeCadence::Interval {
            seconds: i64::MAX as u64 / 2,
        },
        label: "Reprendre la vérification".into(),
        anchor_at: 0,
        next_at: 60,
        timezone: "UTC:0".into(),
        next_calendar_date: None,
        previous_calendar_date: None,
        occurrence: None,
        cancelled_at: None,
        probe: None,
        watch: None,
        last_probe_digest: None,
        last_probe_exit: None,
        last_probe_at: None,
        last_wake_at: None,
        last_activity_at: None,
        last_path_digest: None,
        probe_suppressed_count: 0,
    };
    let grant = PersonalInbox {
        binding: b,
        address: &address.address,
        revision: address.revision,
    };
    let mut wrong = s.clone();
    wrong.owner = id();
    assert!(
        store
            .insert_bound_wake(&wrong, Some(Some(60)), Some(grant))
            .is_err()
    );
    wrong = s.clone();
    wrong.owner_project.as_mut().unwrap().root = "/ailleurs".into();
    assert!(
        store
            .insert_bound_wake(&wrong, Some(Some(60)), Some(grant))
            .is_err()
    );
    assert!(store.insert_wake(&s, None).is_err());
    assert!(store.wake_schedule(&s.schedule_id).unwrap().is_none());
    assert!(store.insert_wake(&s, Some(Some(60))).is_err());
    store
        .insert_bound_wake(&s, Some(Some(60)), Some(grant))
        .unwrap();
    drop(store);
    let store = Store::open(&path).unwrap();
    let check = |s: &WakeSchedule| store.wake_profile_current(s).unwrap();
    assert!(check(&s));
    wrong = s.clone();
    wrong.label.push('!');
    assert!(!check(&wrong));
    assert!(!store.replace_wake_schedule(&operator, &wrong).unwrap());
    wrong = s.clone();
    wrong.target = WakeTarget::SelfTarget {};
    assert!(!check(&wrong));
    wrong.target = WakeTarget::Agent { id: id() };
    assert!(!check(&wrong));
    let archived = registry.set_personal_archive(b, &address, true).unwrap();
    assert!(!check(&s));
    let reopened = registry.set_personal_archive(b, &archived, false).unwrap();
    assert!(!check(&s));
    let event = FrozenWake {
        version: 1,
        source: WakeSource::Scheduled,
        target: s.target.clone(),
        owner: s.owner.clone(),
        owner_project: s.owner_project.clone(),
        owner_native: None,
        due_at: 60,
        issued_at: 60,
        grace_until: 660,
        id: format!("wake:{}:60", s.schedule_id),
        label: s.label.clone(),
        body: format!("Réveil programmé par {}\n{}", s.owner, s.label),
        canonical_bytes: Vec::new(),
        thread_operation_id: None,
        delivery_id: None,
        phase: WakePhase::Prepared,
    };
    let freeze = |s: &WakeSchedule, w: &FrozenWake| {
        store
            .freeze_wake_occurrence(&s.schedule_id, 60, "UTC:0", "UTC:0", w, 120, None, None)
            .unwrap()
    };
    assert!(!freeze(&s, &event));
    assert_eq!(store.wake_limit(&s, 60).unwrap().unwrap().prepared, 0);
    s.schedule_id = id();
    assert!(
        store
            .insert_bound_wake(&s, Some(Some(60)), Some(grant))
            .is_err()
    );
    assert!(store.wake_schedule(&s.schedule_id).unwrap().is_none());
    let current = PersonalInbox {
        revision: reopened.revision,
        ..grant
    };
    store
        .insert_bound_wake(&s, Some(Some(60)), Some(current))
        .unwrap();
    let fresh = FrozenWake {
        id: format!("wake:{}:60", s.schedule_id),
        ..event
    };
    let mut forged = fresh.clone();
    forged.body.push('!');
    assert!(!freeze(&s, &forged));
    forged = fresh.clone();
    forged.issued_at = forged.grace_until;
    assert!(!freeze(&s, &forged));
    forged = fresh.clone();
    forged.due_at += 1;
    forged.issued_at += 1;
    forged.grace_until += 1;
    forged.id = format!("wake:{}:61", s.schedule_id);
    assert!(!freeze(&s, &forged));
    assert_eq!(store.wake_limit(&s, 60).unwrap().unwrap().prepared, 0);
    assert!(freeze(&s, &fresh));
    assert!(!freeze(&s, &fresh));
    assert_eq!(store.wake_limit(&s, 60).unwrap().unwrap().prepared, 1);
    let mut frozen = store.wake_schedule(&s.schedule_id).unwrap().unwrap();
    assert!(check(&frozen));
    frozen.occurrence.as_mut().unwrap().body.push('!');
    assert!(!check(&frozen));
    registry.set_personal_archive(b, &reopened, true).unwrap();
    assert!(!check(
        &store.wake_schedule(&s.schedule_id).unwrap().unwrap()
    ));
    drop(registry);
    drop(store);
    std::fs::remove_dir_all(dir).unwrap();
}

fn limited_schedule362() -> WakeSchedule {
    WakeSchedule {
        schedule_id: uuid::Uuid::new_v4().to_string(),
        owner: "owner0".into(),
        owner_project: None,
        owner_native: None,
        target: WakeTarget::SelfTarget {},
        cadence: WakeCadence::Interval { seconds: 60 },
        label: String::new(),
        anchor_at: 0,
        next_at: 60,
        timezone: "UTC:0".into(),
        next_calendar_date: None,
        previous_calendar_date: None,
        occurrence: None,
        cancelled_at: None,
        probe: None,
        watch: None,
        last_probe_digest: None,
        last_probe_exit: None,
        last_probe_at: None,
        last_wake_at: None,
        last_activity_at: None,
        last_path_digest: None,
        probe_suppressed_count: 0,
    }
}

fn prepared362(s: &WakeSchedule, due: i64) -> FrozenWake {
    let mut held = FrozenWake {
        version: 1,
        source: WakeSource::Scheduled,
        target: s.target.clone(),
        owner: s.owner.clone(),
        owner_project: None,
        owner_native: None,
        due_at: due,
        issued_at: due,
        grace_until: due + 600,
        id: format!("wake:{}:{due}", s.schedule_id),
        label: String::new(),
        body: String::new(),
        canonical_bytes: Vec::new(),
        thread_operation_id: None,
        delivery_id: None,
        phase: WakePhase::Prepared,
    };

    held.freeze_canonical().unwrap();
    held
}

#[test]
fn desktop362_closed_reminder_cannot_be_extended_or_reserved_again() {
    use bridget_transport::protocol::WakeManagement;
    let dir = std::env::temp_dir().join(format!("bridget-wake-end362-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir(&dir).unwrap();
    std::fs::set_permissions(
        &dir,
        <std::fs::Permissions as std::os::unix::fs::PermissionsExt>::from_mode(0o700),
    )
    .unwrap();
    let db = dir.join("wake.sqlite");
    let store = Store::open(&db).unwrap();
    let s = limited_schedule362();
    let id = &s.schedule_id;
    store.insert_wake(&s, Some(None)).unwrap();
    let first = prepared362(&s, 60);
    assert!(
        store
            .freeze_wake_occurrence(id, 60, "UTC:0", "UTC:0", &first, 120, None, None)
            .unwrap()
    );
    assert!(
        store
            .settle_wake_occurrence(id, &first.id, WakePhase::Confirmed, 120, None)
            .unwrap()
    );
    drop(store);
    let store = Store::open(&db).unwrap();
    let current = store.wake_schedule(id).unwrap().unwrap();
    assert!(
        store
            .wake_limit(&current, 70)
            .unwrap()
            .unwrap()
            .expired(&current, 70)
    );
    // Le nettoyage périodique n'a pas encore annulé le rappel consommé.
    // Les mêmes règles s'appliquent aux nouveaux ordres entre ces deux instants.
    let extended = store
        .manage_wakes(std::slice::from_ref(id), WakeManagement::Permanent, 70)
        .is_ok();
    let repeated = store
        .freeze_wake_occurrence(
            id,
            120,
            "UTC:0",
            "UTC:0",
            &prepared362(&s, 120),
            180,
            None,
            None,
        )
        .unwrap();
    assert_eq!((extended, repeated), (false, false));
    assert_eq!(store.wake_schedule(id).unwrap().unwrap(), current);
    let limit = store.wake_limit(&current, 120).unwrap().unwrap();
    assert_eq!(
        (limit.prepared, limit.confirmed, limit.owner_prepared_24h),
        (1, 1, 1)
    );
    drop(store);
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn desktop362_silent_probes_and_unknown_outcomes_keep_separate_budgets() {
    let dir = std::env::temp_dir().join(format!("bridget-wake-meter362-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir(&dir).unwrap();
    std::fs::set_permissions(
        &dir,
        <std::fs::Permissions as std::os::unix::fs::PermissionsExt>::from_mode(0o700),
    )
    .unwrap();
    let db = dir.join("wake.sqlite");
    let store = Store::open(&db).unwrap();
    let legacy = limited_schedule362();
    store.create_wake_schedule(&legacy).unwrap();
    let mut s = limited_schedule362();
    s.probe = Some(serde_json::from_value(serde_json::json!({"argv":["/usr/bin/true"]})).unwrap());
    let id = &s.schedule_id;
    store.insert_wake(&s, Some(None)).unwrap();
    let other = limited_schedule362();
    store.insert_wake(&other, Some(None)).unwrap();
    let peer = WakeSchedule {
        owner: "owner1".into(),
        ..limited_schedule362()
    };
    store.insert_wake(&peer, Some(None)).unwrap();
    assert!(
        store
            .record_wake_probe_suppressed(
                id,
                60,
                "UTC:0",
                "UTC:0",
                120,
                None,
                None,
                "silence",
                Some(0),
                60
            )
            .unwrap()
    );
    assert_eq!(
        store
            .wake_limit(&s, 60)
            .unwrap()
            .unwrap()
            .owner_prepared_24h,
        0
    );
    for n in 1..=24 {
        let due = 60 + n * 60;
        let wake = prepared362(&s, due);
        assert!(
            store
                .freeze_wake_occurrence(id, due, "UTC:0", "UTC:0", &wake, due + 60, None, None)
                .unwrap()
        );
        let phase = if n == 1 {
            WakePhase::OutcomeUnknown
        } else {
            WakePhase::Confirmed
        };
        assert!(
            store
                .settle_wake_occurrence(id, &wake.id, phase, due + 60, None)
                .unwrap()
        );
        assert!(
            !store
                .settle_wake_occurrence(id, &wake.id, WakePhase::Confirmed, due + 60, None)
                .unwrap()
        );
    }
    drop(store);
    let store = Store::open(&db).unwrap();
    let limits = store.wake_limits(1560).unwrap();
    let limit = &limits[id];
    assert_eq!(
        (
            limit.prepared,
            limit.confirmed,
            limit.owner_prepared_24h,
            limit.owner_limit_24h
        ),
        (24, 23, 24, super::super::wake_limits::LIMIT)
    );
    assert_eq!(limits[&other.schedule_id].resume_at, None);
    // Compléter jusqu'au plafond 24 h (10 000) pour vérifier le blocage et resume_at.
    let remaining = super::super::wake_limits::LIMIT - 24;
    store
        .connection()
        .execute(
            "WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt WHERE x < ?2)
             INSERT INTO wake_departures(occurrence, owner, issued_at)
             SELECT 'seed-cap-' || x, ?1, 1500 FROM cnt",
            rusqlite::params![&s.owner, remaining],
        )
        .unwrap();
    let limits = store.wake_limits(1560).unwrap();
    assert_eq!(
        store
            .wake_schedule(id)
            .unwrap()
            .unwrap()
            .probe_suppressed_count,
        1
    );
    assert_eq!(limits[&other.schedule_id].resume_at, Some(86520));
    assert_eq!(limits[&peer.schedule_id].owner_prepared_24h, 0);
    assert!(!limits.contains_key(&legacy.schedule_id));
    assert!(
        !store
            .freeze_wake_occurrence(
                &other.schedule_id,
                60,
                "UTC:0",
                "UTC:0",
                &prepared362(&other, 1560),
                1620,
                None,
                None
            )
            .unwrap()
    );
    assert!(
        store
            .freeze_wake_occurrence(
                &peer.schedule_id,
                60,
                "UTC:0",
                "UTC:0",
                &prepared362(&peer, 1560),
                1620,
                None,
                None
            )
            .unwrap()
    );
    assert_eq!(
        store.wake_schedule(&legacy.schedule_id).unwrap().unwrap(),
        legacy
    );
    drop(store);
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn wake_permanent_owner_survives_and_invalidates_on_archive() {
    use crate::agent_profile::{
        AgentProfileStore,
        personal::{ProfileBinding, project_scope},
    };
    use crate::store::wake_schedules::PermanentWakeOwner;
    use bridget_transport::protocol::CommunicationProject;

    let id = || uuid::Uuid::new_v4().to_string();
    let dir = std::env::temp_dir().join(format!("bridget-wake-perm-{}", id()));
    std::fs::create_dir(&dir).unwrap();
    std::fs::set_permissions(
        &dir,
        <std::fs::Permissions as std::os::unix::fs::PermissionsExt>::from_mode(0o700),
    )
    .unwrap();
    let path = dir.join("wake.sqlite");
    let store = Store::open(&path).unwrap();
    let mut profiles = AgentProfileStore::open(&path).unwrap();
    let operator = id();
    let profile_id = id();
    let owner_agent = id();
    let project = CommunicationProject {
        host: "monordinateur".into(),
        root: "/tmp/proj-perm".into(),
    };
    let scope = project_scope(&project).unwrap();
    profiles.ensure_agent_ids([&operator]).unwrap();
    let binding = ProfileBinding {
        operator: &operator,
        project: &scope,
        profile: &profile_id,
        generation: 0,
    };
    let addr = profiles.reserve_personal_address(binding).unwrap();
    let perm = PermanentWakeOwner {
        address: addr.address.clone(),
        profile: profile_id.clone(),
        operator_id: operator.clone(),
        project_id: scope.clone(),
        generation: 0,
        revision: addr.revision,
    };
    let s = WakeSchedule {
        schedule_id: id(),
        owner: owner_agent.clone(),
        owner_project: Some(project),
        owner_native: None,
        target: WakeTarget::SelfTarget {},
        cadence: WakeCadence::Interval { seconds: 60 },
        label: "Suivi permanent".into(),
        anchor_at: 1_000,
        next_at: 1_060,
        timezone: "UTC:0".into(),
        next_calendar_date: None,
        previous_calendar_date: None,
        occurrence: None,
        cancelled_at: None,
        probe: None,
        watch: None,
        last_probe_digest: None,
        last_probe_exit: None,
        last_probe_at: None,
        last_wake_at: None,
        last_activity_at: Some(1_000),
        last_path_digest: None,
        probe_suppressed_count: 0,
    };
    store
        .insert_bound_wake_with_limits_and_permanent(
            &s,
            Some(None),
            None,
            Some(&perm),
            Some(16),
            Some(128),
        )
        .unwrap();
    assert_eq!(
        store.wake_permanent_owner(&s.schedule_id).unwrap(),
        Some(perm.clone())
    );
    assert_eq!(
        store.wake_permanent_owner_current(&s.schedule_id).unwrap(),
        Some(perm)
    );

    // Archivage du profil : le rattachement existe toujours mais n'est plus courant.
    profiles.set_personal_archive(binding, &addr, true).unwrap();
    assert!(
        store
            .wake_permanent_owner(&s.schedule_id)
            .unwrap()
            .is_some()
    );
    assert!(
        store
            .wake_permanent_owner_current(&s.schedule_id)
            .unwrap()
            .is_none()
    );

    drop(profiles);
    drop(store);
    std::fs::remove_dir_all(dir).unwrap();
}
