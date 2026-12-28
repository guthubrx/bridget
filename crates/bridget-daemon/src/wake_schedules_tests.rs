use super::*;
#[test]
#[allow(non_snake_case)] // nom des filtres documentés de la recette 158B/159
fn wake158B_groupe1_domaine_ferme_et_bornes() {
    let mut s = WakeSchedule {
        schedule_id: uuid::Uuid::new_v4().to_string(),
        owner: "owner".into(),
        owner_project: None,
        owner_native: None,
        target: WakeTarget::SelfTarget {},
        cadence: WakeCadence::Interval { seconds: 60 },
        label: "é".repeat(1024),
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
    assert!(validate_schedule(&s).is_ok());
    s.label.push('a');
    assert!(validate_schedule(&s).is_err());
    s.label.clear();
    s.cadence = WakeCadence::Interval { seconds: 59 };
    assert!(validate_schedule(&s).is_err());
    for (time, days) in [
        ("24:00", vec![1]),
        ("09:60", vec![1]),
        ("09:00", vec![]),
        ("09:00", vec![1, 1]),
        ("09:00", vec![8]),
    ] {
        s.cadence = WakeCadence::At {
            time: time.into(),
            weekdays: days,
        };
        assert!(validate_schedule(&s).is_err());
    }
    let mut value = serde_json::to_value(&s).unwrap();
    value["from"] = serde_json::json!("forged");
    assert!(serde_json::from_value::<WakeSchedule>(value).is_err());
    let mut frozen = FrozenWake {
        version: 1,
        source: WakeSource::Scheduled,
        target: WakeTarget::SelfTarget {},
        owner: "owner".into(),
        owner_project: None,
        owner_native: None,
        due_at: 60,
        issued_at: 60,
        grace_until: 660,
        id: "wake:example:60".into(),
        label: "complet".into(),
        body: "complet".into(),
        canonical_bytes: Vec::new(),
        thread_operation_id: None,
        delivery_id: None,
        phase: WakePhase::Prepared,
    };
    frozen.freeze_canonical().unwrap();
    let original = frozen.canonical_bytes.clone();
    frozen.phase = WakePhase::OutcomeUnknown;
    frozen.delivery_id = Some("delivery".into());
    frozen.freeze_canonical().unwrap();
    assert_eq!(frozen.canonical_bytes, original);
    let mut value: serde_json::Value = serde_json::from_slice(&original).unwrap();
    value["free_owner"] = serde_json::json!("forged");
    assert!(serde_json::from_value::<FrozenWake>(value).is_err());
}
#[test]
#[allow(non_snake_case)] // nom des filtres documentés de la recette 158B/159
fn wake158B_groupe2_calendrier_trou_fold_tz_et_date() {
    if let Ok(case) = std::env::var("BRIDGET_WAKE_CALENDAR158B_CASE") {
        if case == "zone_identity" {
            // SAFETY: structure C POD de `libc` pour laquelle le motif entièrement nul est une représentation valide.
            let mut winter: libc::tm = unsafe { std::mem::zeroed() };
            winter.tm_year = 126;
            winter.tm_mon = 0;
            winter.tm_mday = 1;
            // SAFETY: les pointeurs passés à timegm désignent des variables locales valides pendant l'appel.
            let epoch = (unsafe { libc::timegm(&mut winter) }) as i64;
            println!("WAKE158B_FP={}", timezone_fingerprint(epoch).unwrap());
            return;
        }
        // SAFETY: structure C POD de `libc` pour laquelle le motif entièrement nul est une représentation valide.
        let mut day: libc::tm = unsafe { std::mem::zeroed() };
        let (year, month, day_number, hour, minute, expected) = match case.as_str() {
            "utc" => (2026, 10, 12, 9, 0, Some((2026, 10, 12, 9, 0))),
            "gap" => (2026, 3, 29, 2, 30, None),
            "fold" => (2026, 10, 25, 2, 30, Some((2026, 10, 25, 0, 30))),
            "non_dst" => (2014, 10, 26, 1, 30, Some((2014, 10, 25, 21, 30))),
            _ => panic!("case inconnue"),
        };
        day.tm_year = year - 1900;
        day.tm_mon = month - 1;
        day.tm_mday = day_number;
        let before = std::time::Instant::now();
        let actual = first_civil_epoch(&day, hour, minute).unwrap();
        eprintln!("calendrier158B {case}: {:?}", before.elapsed());
        let expected = expected.map(|(y, m, d, h, min)| {
            // SAFETY: structure C POD de `libc` pour laquelle le motif entièrement nul est une représentation valide.
            let mut utc: libc::tm = unsafe { std::mem::zeroed() };
            utc.tm_year = y - 1900;
            utc.tm_mon = m - 1;
            utc.tm_mday = d;
            utc.tm_hour = h;
            utc.tm_min = min;
            // SAFETY: les pointeurs passés à timegm désignent des variables locales valides pendant l'appel.
            (unsafe { libc::timegm(&mut utc) }) as i64
        });
        assert_eq!(actual, expected);
        if case == "utc" {
            let now = actual.unwrap();
            let day = date(&local(now).unwrap());
            let mut s = WakeSchedule {
                schedule_id: uuid::Uuid::new_v4().to_string(),
                owner: "owner".into(),
                owner_project: None,
                owner_native: None,
                target: WakeTarget::SelfTarget {},
                cadence: WakeCadence::At {
                    time: "09:00".into(),
                    weekdays: vec![1, 2, 3, 4, 5, 6, 7],
                },
                label: String::new(),
                anchor_at: now,
                next_at: now,
                timezone: "ancienne-zone".into(),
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
            let first = calculate_cadence(&s, now).unwrap();
            assert_eq!(first.due_at, Some(now));
            assert_eq!(first.calendar_date, Some(day.clone()));
            assert_ne!(first.fingerprint, s.timezone);
            assert!(first.next_at > now);
            s.previous_calendar_date = Some(day);
            assert_eq!(calculate_cadence(&s, now).unwrap().due_at, None);
            // SAFETY: structure C POD de `libc` pour laquelle le motif entièrement nul est une représentation valide.
            let mut midnight: libc::tm = unsafe { std::mem::zeroed() };
            midnight.tm_year = 126;
            midnight.tm_mon = 9;
            midnight.tm_mday = 13;
            midnight.tm_hour = 0;
            midnight.tm_min = 1;
            // SAFETY: les pointeurs passés à timegm désignent des variables locales valides pendant l'appel.
            let after_midnight = (unsafe { libc::timegm(&mut midnight) }) as i64;
            s.cadence = WakeCadence::At {
                time: "23:59".into(),
                weekdays: vec![1, 2, 3, 4, 5, 6, 7],
            };
            s.next_at = after_midnight - 120;
            s.next_calendar_date = Some("2026-10-12".into());
            s.previous_calendar_date = None;
            let catchup = calculate_cadence(&s, after_midnight).unwrap();
            assert_eq!(catchup.due_at, Some(after_midnight - 120));
            assert_eq!(catchup.calendar_date, Some("2026-10-12".into()));
            assert!(catchup.next_at > after_midnight);
            assert_eq!(
                calculate_cadence(&s, after_midnight + 481).unwrap().due_at,
                None
            );
        }
        return;
    }
    for (case, zone) in [
        ("utc", "UTC"),
        ("gap", "Europe/Paris"),
        ("fold", "Europe/Paris"),
        ("non_dst", "Europe/Moscow"),
    ] {
        let status = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "wake_schedules::tests::wake158B_groupe2_calendrier_trou_fold_tz_et_date",
                "--nocapture",
            ])
            .env("TZ", zone)
            .env("BRIDGET_WAKE_CALENDAR158B_CASE", case)
            .status()
            .unwrap();
        assert!(status.success(), "{case}");
    }
    let mut fingerprints = Vec::new();
    for zone in ["Europe/Paris", "Africa/Algiers"] {
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "wake_schedules::tests::wake158B_groupe2_calendrier_trou_fold_tz_et_date",
                "--nocapture",
            ])
            .env("TZ", zone)
            .env("BRIDGET_WAKE_CALENDAR158B_CASE", "zone_identity")
            .output()
            .unwrap();
        assert!(output.status.success());
        let stdout = String::from_utf8(output.stdout).unwrap();
        let fp = stdout
            .lines()
            .find_map(|line| line.strip_prefix("WAKE158B_FP="))
            .unwrap();
        assert!(fp.starts_with("CET:3600:"));
        fingerprints.push(fp.to_string());
    }
    assert_ne!(fingerprints[0], fingerprints[1]);
}

#[test]
fn wake_probe_decision_and_backward_compat_deserialization() {
    use bridget_transport::protocol::{WakeProbeSpec, WakeProbeTrigger};

    // Nonzero : vert => 0 jeton (muet), rouge / timeout / erreur => réveil.
    assert!(!probe_should_wake(
        WakeProbeTrigger::Nonzero,
        None,
        Some(0),
        false,
        None,
        "d1"
    ));
    assert!(probe_should_wake(
        WakeProbeTrigger::Nonzero,
        None,
        Some(1),
        false,
        None,
        "d2"
    ));
    assert!(probe_should_wake(
        WakeProbeTrigger::Nonzero,
        None,
        Some(0),
        true,
        None,
        "d3"
    ));
    assert!(probe_should_wake(
        WakeProbeTrigger::Nonzero,
        None,
        None,
        false,
        Some("probe_spawn_failed"),
        "d4"
    ));

    // Change : 1er passage vert enregistre silencieusement la baseline ; identique => muet ; différent => réveil.
    assert!(!probe_should_wake(
        WakeProbeTrigger::Change,
        None,
        Some(0),
        false,
        None,
        "base"
    ));
    assert!(probe_should_wake(
        WakeProbeTrigger::Change,
        None,
        Some(2),
        false,
        None,
        "err-first"
    ));
    assert!(!probe_should_wake(
        WakeProbeTrigger::Change,
        Some("base"),
        Some(0),
        false,
        None,
        "base"
    ));
    assert!(probe_should_wake(
        WakeProbeTrigger::Change,
        Some("base"),
        Some(0),
        false,
        None,
        "changed"
    ));

    // Always : réveille toujours.
    assert!(probe_should_wake(
        WakeProbeTrigger::Always,
        Some("base"),
        Some(0),
        false,
        None,
        "base"
    ));

    // Rétrocompatibilité JSON : un ancien WakeSchedule sans champs probe se désérialise sans erreur.
    let legacy_json = serde_json::json!({
        "schedule_id": uuid::Uuid::new_v4().to_string(),
        "owner": "agent-1",
        "owner_project": null,
        "owner_native": null,
        "target": { "kind": "self" },
        "cadence": { "kind": "interval", "seconds": 300 },
        "label": "legacy",
        "anchor_at": 100,
        "next_at": 400,
        "timezone": "UTC:0",
        "next_calendar_date": null,
        "previous_calendar_date": null,
        "occurrence": null,
        "cancelled_at": null
    });
    let decoded: WakeSchedule = serde_json::from_value(legacy_json).unwrap();
    assert!(decoded.probe.is_none());
    assert_eq!(decoded.probe_suppressed_count, 0);

    let mut with_shell = decoded.clone();
    with_shell.probe = Some(WakeProbeSpec {
        argv: vec!["bash".into(), "-c".into(), "true".into()],
        cwd: None,
        timeout_secs: 10,
        trigger_on: WakeProbeTrigger::Nonzero,
        fallback_after_secs: None,
    });
    assert!(validate_schedule(&with_shell).is_err());

    let mut valid_probe = decoded;
    valid_probe.probe = Some(WakeProbeSpec {
        argv: vec!["/usr/bin/true".into()],
        cwd: None,
        timeout_secs: 10,
        trigger_on: WakeProbeTrigger::Nonzero,
        fallback_after_secs: Some(900),
    });
    assert!(validate_schedule(&valid_probe).is_ok());
}

#[test]
fn spec607_watch_missions_double_detente_stale_autocancel_and_paths() {
    let base_schedule = |watch: WakeWatchSpec| WakeSchedule {
        schedule_id: uuid::Uuid::new_v4().to_string(),
        owner: "0caf843a-96fa-49b3-9bac-d4af07097d19".into(),
        owner_project: None,
        owner_native: None,
        target: WakeTarget::SelfTarget {},
        cadence: WakeCadence::Interval { seconds: 120 },
        label: "suivi test 607".into(),
        anchor_at: 1_000,
        next_at: 1_120,
        timezone: "UTC:0".into(),
        next_calendar_date: None,
        previous_calendar_date: None,
        occurrence: None,
        cancelled_at: None,
        probe: None,
        watch: Some(watch),
        last_probe_digest: None,
        last_probe_exit: None,
        last_probe_at: None,
        last_wake_at: None,
        last_activity_at: Some(1_000),
        last_path_digest: None,
        probe_suppressed_count: 0,
    };

    // Validation : watch vide refuse ; watch + probe ensemble refuse ; path avec '..' refuse.
    assert!(validate_wake_watch(&WakeWatchSpec::default()).is_err());
    let bad_path = WakeWatchSpec {
        paths: vec!["/tmp/../etc/passwd".into()],
        ..Default::default()
    };
    assert!(validate_wake_watch(&bad_path).is_err());

    let watch = WakeWatchSpec {
        missions: true,
        paths: vec!["/tmp/rendu".into()],
        stale_after_secs: Some(300),
        fallback_after_secs: Some(900),
        wake_on_path_change: false,
        auto_cancel_when_idle: true,
        auto_recover_technical: true,
        ..Default::default()
    };
    let mut sched = base_schedule(watch.clone());
    assert!(validate_schedule(&sched).is_ok());

    let running_task = WatchedTaskSummary {
        task_id: "11111111-1111-4111-8111-111111111111".into(),
        state: "working".into(),
        updated_at: 1_100,
        started_at: Some(1_010),
        delivered: false,
        acknowledged: false,
        waiting_input: false,
        quota_hold: false,
        restart_resumes: 0,
        error: None,
        request_id: "req-1".into(),
        child_busy: false,
    };
    let path_v1 = Ok(vec![WatchedPathStat {
        path: "/tmp/rendu".into(),
        exists: true,
        is_dir: true,
        entry_count: 3,
        total_bytes: 1024,
        max_mtime_secs: 1_110,
    }]);

    // 1) Travail actif en cours : silence a 0 jeton.
    let d1 = evaluate_wake_watch(
        &sched,
        &watch,
        std::slice::from_ref(&running_task),
        &[],
        Some(&path_v1),
        Some("monordinateur"),
        1_120,
    );
    match d1 {
        WatchDecision::Suppress {
            digest,
            path_digest,
            activity_at,
        } => {
            sched.last_probe_digest = Some(digest);
            sched.last_path_digest = path_digest;
            sched.last_activity_at = Some(activity_at);
            sched.last_probe_at = Some(1_120);
            sched.probe_suppressed_count += 1;
        }
        other => panic!("Suppress attendu, recu {other:?}"),
    }

    // 2) Fichier modifie dans Edition-13/ (wake_on_path_change=false) : prouve le progres, 0 jeton !
    let path_v2 = Ok(vec![WatchedPathStat {
        path: "/tmp/rendu".into(),
        exists: true,
        is_dir: true,
        entry_count: 4,
        total_bytes: 4096,
        max_mtime_secs: 1_400,
    }]);
    let d2 = evaluate_wake_watch(
        &sched,
        &watch,
        std::slice::from_ref(&running_task),
        &[],
        Some(&path_v2),
        Some("monordinateur"),
        1_420,
    );
    match d2 {
        WatchDecision::Suppress {
            digest,
            path_digest,
            activity_at,
        } => {
            assert!(activity_at >= 1_400);
            sched.last_probe_digest = Some(digest);
            sched.last_path_digest = path_digest;
            sched.last_activity_at = Some(activity_at);
            sched.probe_suppressed_count += 1;
        }
        other => panic!("Suppress attendu pendant progres fichier, recu {other:?}"),
    }

    // 3) Inactivite depassee (>= 300s sans nouveau mouvement) : reveil immediat !
    let d_stale = evaluate_wake_watch(
        &sched,
        &watch,
        std::slice::from_ref(&running_task),
        &[],
        Some(&path_v2),
        Some("monordinateur"),
        1_750,
    );
    assert!(
        matches!(d_stale, WatchDecision::Wake { ref trigger_reason, .. } if trigger_reason.contains("inactivité dépassée")),
        "Wake inactivite attendu, recu {d_stale:?}"
    );

    let mut observed = sched.clone();
    observed.last_wake_at = Some(1750);
    assert!(matches!(
        evaluate_watch_policy(
            true,
            &observed,
            &watch,
            std::slice::from_ref(&running_task),
            &[],
            Some(&path_v2),
            Some("monordinateur"),
            3600
        ),
        WatchDecision::Suppress { .. }
    ));

    // 4) Double detente : si l'activite reste fraiche mais fallback_after_secs (900s) est atteint -> reveil de secours.
    let mut fresh_task = running_task.clone();
    fresh_task.updated_at = 1_900;
    let d_fallback = evaluate_wake_watch(
        &sched,
        &watch,
        std::slice::from_ref(&fresh_task),
        &[],
        Some(&path_v2),
        Some("monordinateur"),
        1_910,
    );
    assert!(
        matches!(d_fallback, WatchDecision::Wake { ref trigger_reason, .. } if trigger_reason.contains("réveil de secours")),
        "Wake secours attendu, recu {d_fallback:?}"
    );

    // 5) Resultat disponible non acquitte : reveil immediat.
    let mut done_task = running_task.clone();
    done_task.state = "result_available".into();
    done_task.updated_at = 1_450;
    let d_done = evaluate_wake_watch(
        &sched,
        &watch,
        std::slice::from_ref(&done_task),
        &[],
        Some(&path_v2),
        Some("monordinateur"),
        1_460,
    );
    assert!(
        matches!(d_done, WatchDecision::Wake { ref trigger_reason, .. } if trigger_reason.contains("résultat disponible")),
        "Wake resultat attendu, recu {d_done:?}"
    );

    // 6) Toutes les missions closes et acquittees + auto_cancel_when_idle=true -> AutoCancel a 0 jeton.
    done_task.acknowledged = true;
    let d_cancel = evaluate_wake_watch(
        &sched,
        &watch,
        std::slice::from_ref(&done_task),
        &[],
        None,
        None,
        1_480,
    );
    assert!(matches!(d_cancel, WatchDecision::AutoCancel { .. }));

    // 7) Stat chemins reels sans shell.
    let tmp_dir = std::env::temp_dir().join(format!("bridget-stat607-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&tmp_dir).unwrap();
    let f1 = tmp_dir.join("clip.mp4");
    std::fs::write(&f1, b"hello-video").unwrap();
    let stats = crate::origin_proof::stat_watched_paths(&[
        tmp_dir.to_string_lossy().into_owned(),
        f1.to_string_lossy().into_owned(),
        tmp_dir.join("absent.txt").to_string_lossy().into_owned(),
    ])
    .unwrap();
    assert_eq!(stats.len(), 3);
    assert!(
        stats[0].exists
            && stats[0].is_dir
            && stats[0].entry_count == 1
            && stats[0].total_bytes == 11
    );
    assert!(stats[1].exists && !stats[1].is_dir && stats[1].total_bytes == 11);
    assert!(!stats[2].exists);
    std::fs::remove_dir_all(tmp_dir).unwrap();
}

/// Durcissements issus de la relecture indépendante 1910013e (13/12/2026).
#[test]
fn watch_durcissements_relecture_1910013e() {
    let schedule = |watch: WakeWatchSpec| WakeSchedule {
        schedule_id: uuid::Uuid::new_v4().to_string(),
        owner: "0caf843a-96fa-49b3-9bac-d4af07097d19".into(),
        owner_project: None,
        owner_native: None,
        target: WakeTarget::SelfTarget {},
        cadence: WakeCadence::Interval { seconds: 120 },
        label: "durcissements".into(),
        anchor_at: 1_000,
        next_at: 1_120,
        timezone: "UTC:0".into(),
        next_calendar_date: None,
        previous_calendar_date: None,
        occurrence: None,
        cancelled_at: None,
        probe: None,
        watch: Some(watch),
        last_probe_digest: None,
        last_probe_exit: None,
        last_probe_at: None,
        last_wake_at: None,
        last_activity_at: Some(1_000),
        last_path_digest: None,
        probe_suppressed_count: 0,
    };
    let task = |state: &str, error: Option<&str>, ack: bool| WatchedTaskSummary {
        task_id: "22222222-2222-4222-8222-222222222222".into(),
        state: state.into(),
        updated_at: 1_050,
        started_at: None,
        delivered: false,
        acknowledged: ack,
        waiting_input: false,
        quota_hold: false,
        restart_resumes: 0,
        error: error.map(str::to_owned),
        request_id: "vraie-request-id".into(),
        child_busy: false,
    };
    let reason = |d: WatchDecision| match d {
        WatchDecision::Wake { trigger_reason, .. } => trigger_reason,
        other => panic!("réveil attendu, reçu {other:?}"),
    };

    // 1) WorkerUnavailable : issue inconnue, jamais présenté comme rejouable.
    let watch = WakeWatchSpec {
        missions: true,
        auto_recover_technical: true,
        ..Default::default()
    };
    let r = reason(evaluate_wake_watch(
        &schedule(watch.clone()),
        &watch,
        &[task(
            "failed",
            Some("remote_start_failed:remote_start:WorkerUnavailable"),
            false,
        )],
        &[],
        None,
        None,
        1_100,
    ));
    assert!(r.starts_with("échec mission"), "{r}");
    let r = reason(evaluate_wake_watch(
        &schedule(watch.clone()),
        &watch,
        &[task(
            "failed",
            Some("remote_start_failed:remote_prepare:git"),
            false,
        )],
        &[],
        None,
        None,
        1_100,
    ));
    assert!(
        r.contains("nouvelle demande") && r.contains("vraie-request-id"),
        "{r}"
    );
    assert!(!r.contains("rejeu sûr"), "{r}");

    // 3) Mission annulée non acquittée : réveil, pas d'auto-annulation silencieuse.
    let idle = WakeWatchSpec {
        missions: true,
        auto_cancel_when_idle: true,
        ..Default::default()
    };
    let r = reason(evaluate_wake_watch(
        &schedule(idle.clone()),
        &idle,
        &[task("cancelled", None, false)],
        &[],
        None,
        None,
        1_100,
    ));
    assert!(r.contains("annulée"), "{r}");

    // 2) Mission urgente déjà signalée + fichier qui change (wake_on_path_change=false) :
    //    pas de nouveau réveil avant le seuil d'inactivité.
    let mixed = WakeWatchSpec {
        missions: true,
        paths: vec!["/tmp/rendu".into()],
        stale_after_secs: Some(600),
        ..Default::default()
    };
    let mut s = schedule(mixed.clone());
    let p1 = Ok(vec![WatchedPathStat {
        path: "/tmp/rendu".into(),
        exists: true,
        is_dir: true,
        entry_count: 1,
        total_bytes: 10,
        max_mtime_secs: 1_090,
    }]);
    let done = [task("result_available", None, false)];
    match evaluate_wake_watch(&s, &mixed, &done, &[], Some(&p1), Some("m"), 1_100) {
        WatchDecision::Wake {
            digest,
            path_digest,
            ..
        } => {
            s.last_probe_digest = Some(digest);
            s.last_path_digest = path_digest;
            s.last_wake_at = Some(1_100);
        }
        other => panic!("premier réveil attendu : {other:?}"),
    }
    let p2 = Ok(vec![WatchedPathStat {
        path: "/tmp/rendu".into(),
        exists: true,
        is_dir: true,
        entry_count: 2,
        total_bytes: 20,
        max_mtime_secs: 1_200,
    }]);
    assert!(matches!(
        evaluate_wake_watch(&s, &mixed, &done, &[], Some(&p2), Some("m"), 1_220),
        WatchDecision::Suppress { .. }
    ));

    // 4) Toutes les missions actives en attente quota, graphe en cours : pas d'alerte d'inactivité.
    let quota = WakeWatchSpec {
        missions: true,
        auto_recover_technical: true,
        stale_after_secs: Some(60),
        ..Default::default()
    };
    let mut held = task("working", None, false);
    held.quota_hold = true;
    held.updated_at = 1_000;
    let graph = WatchedGraphSummary {
        graph_id: "graph-quota".into(),
        state: "running".into(),
        updated_at: 1_000,
        notice_sent: false,
        running_steps: 1,
        done_steps: 0,
        failed_steps: 0,
        total_steps: 2,
    };
    let mut qs = schedule(quota.clone());
    qs.last_probe_digest = Some("x".into());
    qs.last_wake_at = Some(1_000);
    let d = evaluate_wake_watch(&qs, &quota, &[held], &[graph], None, None, 2_000);
    assert!(
        !matches!(d, WatchDecision::Wake { ref trigger_reason, .. } if trigger_reason.contains("inactivité")),
        "{d:?}"
    );

    // 5) Hôte avec espace refusé à la programmation.
    let spaced = WakeWatchSpec {
        paths: vec!["/tmp/x".into()],
        host: Some(" monordinateur".into()),
        ..Default::default()
    };
    assert!(validate_wake_watch(&spaced).unwrap_err().contains("espace"));
}

/// Signalement Parix 13/12 15 h 56 : missions en plein travail signalées inactives.
/// Un agent en plein tour avec un lien vivant compte comme une activité.
#[test]
fn watch_agent_en_plein_tour_n_est_pas_inactif() {
    let watch = WakeWatchSpec {
        missions: true,
        stale_after_secs: Some(1200),
        ..Default::default()
    };
    let schedule = WakeSchedule {
        schedule_id: uuid::Uuid::new_v4().to_string(),
        owner: "84afcde7-dfaf-42af-93cb-020b63c5f53c".into(),
        owner_project: None,
        owner_native: None,
        target: WakeTarget::SelfTarget {},
        cadence: WakeCadence::Interval { seconds: 180 },
        label: "plein tour".into(),
        anchor_at: 1_000,
        next_at: 1_180,
        timezone: "UTC:0".into(),
        next_calendar_date: None,
        previous_calendar_date: None,
        occurrence: None,
        cancelled_at: None,
        probe: None,
        watch: Some(watch.clone()),
        last_probe_digest: Some("x".into()),
        last_probe_exit: None,
        last_probe_at: Some(1_000),
        last_wake_at: Some(1_000),
        last_activity_at: Some(1_000),
        last_path_digest: None,
        probe_suppressed_count: 0,
    };
    let mut task = WatchedTaskSummary {
        task_id: "33333333-3333-4333-8333-333333333333".into(),
        state: "working".into(),
        updated_at: 1_000,
        started_at: Some(1_000),
        delivered: false,
        acknowledged: false,
        waiting_input: false,
        quota_hold: false,
        restart_resumes: 0,
        error: None,
        request_id: "r".into(),
        child_busy: true,
    };
    let now = 1_000 + 3_000;
    let mut schedule = schedule;
    match evaluate_wake_watch(
        &schedule,
        &watch,
        std::slice::from_ref(&task),
        &[],
        None,
        None,
        now,
    ) {
        WatchDecision::Suppress { digest, .. } => schedule.last_probe_digest = Some(digest),
        other => panic!("silence attendu pendant le tour : {other:?}"),
    }
    task.child_busy = false;
    let decision = evaluate_wake_watch(
        &schedule,
        &watch,
        std::slice::from_ref(&task),
        &[],
        None,
        None,
        now,
    );
    assert!(
        matches!(&decision, WatchDecision::Wake { trigger_reason, .. } if trigger_reason.contains("inactivité")),
        "{decision:?}"
    );
}

/// Veille 6882aa8d (22/12/2026) : une coupure du poste ne doit pas passer pour
/// une modification du fichier, ni masquer une modification réelle.
#[test]
fn watch_path_error_keeps_last_valid_state() {
    let watch = WakeWatchSpec {
        paths: vec!["/depot/a.py".into()],
        wake_on_path_change: true,
        stale_after_secs: Some(600),
        ..Default::default()
    };
    let file = |exists: bool, bytes: u64, mtime: i64| {
        Ok(vec![WatchedPathStat {
            path: "/depot/a.py".into(),
            exists,
            is_dir: false,
            entry_count: usize::from(exists) as _,
            total_bytes: bytes,
            max_mtime_secs: mtime,
        }])
    };
    let down = || Err("origin_worker_unavailable".to_string());
    // Rejoue une suite de relevés et rend le motif de réveil de chacun.
    let play = |steps: &[Result<Vec<WatchedPathStat>, String>]| -> Vec<Option<String>> {
        let mut schedule = WakeSchedule {
            schedule_id: uuid::Uuid::new_v4().to_string(),
            owner: "owner".into(),
            owner_project: None,
            owner_native: None,
            target: WakeTarget::SelfTarget {},
            cadence: WakeCadence::Interval { seconds: 60 },
            label: "fichier".into(),
            anchor_at: 1_000,
            next_at: 1_060,
            timezone: "UTC:0".into(),
            next_calendar_date: None,
            previous_calendar_date: None,
            occurrence: None,
            cancelled_at: None,
            probe: None,
            watch: Some(watch.clone()),
            last_probe_digest: None,
            last_probe_exit: None,
            last_probe_at: None,
            last_wake_at: None,
            last_activity_at: Some(1_000),
            last_path_digest: None,
            probe_suppressed_count: 0,
        };
        let mut now = 1_000;
        steps
            .iter()
            .map(|paths| {
                now += 60;
                let (reason, digest, path_digest, activity_at) = match evaluate_wake_watch(
                    &schedule,
                    &watch,
                    &[],
                    &[],
                    Some(paths),
                    Some("poste"),
                    now,
                ) {
                    WatchDecision::Wake {
                        trigger_reason,
                        digest,
                        path_digest,
                        activity_at,
                        ..
                    } => {
                        schedule.last_wake_at = Some(now);
                        (Some(trigger_reason), digest, path_digest, activity_at)
                    }
                    WatchDecision::Suppress {
                        digest,
                        path_digest,
                        activity_at,
                    } => (None, digest, path_digest, activity_at),
                    other => panic!("décision inattendue : {other:?}"),
                };
                schedule.last_probe_digest = Some(digest);
                schedule.last_path_digest = path_digest;
                schedule.last_activity_at = Some(activity_at);
                schedule.last_probe_at = Some(now);
                // L'état enregistré reste relisible par la structure fermée.
                let stored = serde_json::to_string(&schedule).unwrap();
                schedule = serde_json::from_str(&stored).unwrap();
                reason
            })
            .collect()
    };
    let changed = |r: &Option<String>| r.as_deref().is_some_and(|r| r.contains("modification"));
    let unavailable = |r: &Option<String>| r.as_deref().is_some_and(|r| r.contains("indisponible"));

    // Stable, erreur, erreur, stable, suppression : un réveil par événement réel.
    let r = play(&[
        file(true, 4026, 900),
        down(),
        down(),
        file(true, 4026, 900),
        file(true, 4026, 900),
        file(false, 0, 0),
    ]);
    assert_eq!(r[0], None);
    assert!(unavailable(&r[1]), "{r:?}");
    assert_eq!((&r[2], &r[3], &r[4]), (&None, &None, &None), "{r:?}");
    assert!(changed(&r[5]), "{r:?}");

    // Modifié ou supprimé pendant la coupure : vu au retour.
    for after in [file(true, 5000, 1_100), file(false, 0, 0)] {
        let r = play(&[file(true, 4026, 900), down(), after]);
        assert!(changed(&r[2]), "{r:?}");
    }

    // Erreur dès le premier relevé : le premier état lu sert de référence.
    let r = play(&[down(), file(true, 4026, 900), file(true, 4027, 1_150)]);
    assert!(unavailable(&r[0]) && changed(&r[2]), "{r:?}");
    assert_eq!(r[1], None);

    // Une coupure n'est pas une activité : elle ne repousse pas l'alerte d'inactivité.
    let mut steps = vec![file(true, 4026, 900), down()];
    steps.extend((0..10).map(|_| file(true, 4026, 900)));
    let r = play(&steps);
    assert!(
        r[2..].iter().flatten().any(|r| r.contains("inactivité")),
        "{r:?}"
    );
}

#[test]
fn wake361_stable_failure_is_silent_until_recovery_and_relapse() {
    let failed = |prev, managed| {
        probe_due(
            managed,
            WakeProbeTrigger::Nonzero,
            prev,
            Some(1),
            false,
            None,
            "error",
        )
    };
    assert!(failed(None, true));
    assert!(!failed(Some("error"), true));
    assert!(failed(Some("error"), false));
    assert!(!probe_due(
        true,
        WakeProbeTrigger::Nonzero,
        Some("error"),
        Some(0),
        false,
        None,
        "ok"
    ));
    assert!(failed(Some("ok"), true));
    assert!(!probe_due(
        true,
        WakeProbeTrigger::Always,
        Some("ok"),
        Some(0),
        false,
        None,
        "ok"
    ));
}
