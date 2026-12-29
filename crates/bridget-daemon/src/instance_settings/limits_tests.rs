use super::*;
use serde_json::json;
use std::os::unix::fs::PermissionsExt;

fn edit(scope: &Value, revision: u64, choice: Value) -> Value {
    json!({"section":"limits", "action":"set", "scope":scope, "rule":"work_seconds", "revision":revision,"choice":choice})
}

fn sample() -> (PathBuf, Value, Value, Value, Value) {
    let dir = std::env::temp_dir().join(format!("bridget-limits-{}", uuid::Uuid::new_v4()));
    let project = "b".repeat(64);
    let agent = uuid::Uuid::new_v4().to_string();
    (
        dir.join("settings.json"),
        json!({}),
        json!({"project":project}),
        json!({"project":project,"agent":agent}),
        json!({"project":project,"agent":agent,"work":uuid::Uuid::new_v4().to_string()}),
    )
}

fn read(path: &Path, scope: &Value) -> Value {
    request(
        path,
        json!({"section":"limits","action":"read","scope":scope,"rule":"work_seconds"}),
    )
    .unwrap()
}

#[test]
fn limites363_cascade_preview_restore_and_legacy_writer() {
    let (path, global, project, agent, work) = sample();
    let dir = path.parent().unwrap();
    let initial = read(&path, &work);
    assert_eq!(
        initial["effective"],
        json!({"source":"factory","choice":{"mode":"off"}})
    );
    let queue = request(
        &path,
        json!({"section":"limits","action":"read","scope":work,"rule":"queue_messages"}),
    )
    .unwrap();
    assert_eq!(queue["effective"], initial["effective"]);
    let mut preview = edit(&global, 0, json!({"mode":"limit","value":3600}));
    preview["action"] = json!("preview");
    let result = request(&path, preview).unwrap();
    assert_eq!(result["effective"]["choice"]["value"], 3600);
    assert_eq!(result["revision"], 0);
    assert!(!dir.exists());
    for (i, (scope, choice)) in [
        (&global, json!({"mode":"limit","value":3600})),
        (&project, json!({"mode":"warn","value":480})),
        (&agent, json!({"mode":"off"})),
        (&work, json!({"mode":"limit","value":90000})),
    ]
    .into_iter()
    .enumerate()
    {
        let changed = request(&path, edit(scope, i as u64, choice.clone())).unwrap();
        assert_eq!(changed["revision"], i + 1);
        assert_eq!(read(&path, &work)["effective"]["choice"], choice);
    }
    assert_eq!(
        fs::metadata(document_path(&path))
            .unwrap()
            .permissions()
            .mode()
            & 0o777,
        0o600
    );
    let mut other = work.clone();
    other["agent"] = json!(uuid::Uuid::new_v4().to_string());
    assert_eq!(read(&path, &other)["effective"]["source"], "project");
    other["project"] = json!("c".repeat(64));
    assert_eq!(read(&path, &other)["effective"]["source"], "instance");
    let mut sibling = edit(&work, 4, json!({"mode":"limit","value":100}));
    sibling["rule"] = json!("queue_messages");
    request(&path, sibling.clone()).unwrap();
    for (i, (scope, source)) in [
        (&work, "agent"),
        (&agent, "project"),
        (&project, "instance"),
        (&global, "factory"),
    ]
    .into_iter()
    .enumerate()
    {
        request(&path, edit(scope, 5 + i as u64, json!({"mode":"inherit"}))).unwrap();
        assert_eq!(read(&path, &work)["effective"]["source"], source);
    }
    let previous = read(&path, &work);
    assert_eq!(previous["history"].as_array().unwrap().len(), 2);
    assert_eq!(previous["history"][1]["before"]["value"], 90000);
    super::super::mutate_settings_section_at_path(
        &path,
        &json!({"section":"full_restore","settings":{"version":1}}),
    )
    .unwrap();
    assert_eq!(read(&path, &work), previous);
    let other = request(
        &path,
        json!({"section":"limits","action":"read","scope":work,"rule":"queue_messages"}),
    )
    .unwrap();
    assert_eq!(other["effective"]["choice"]["value"], 100);
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn limites363_two_editors_one_revision_and_no_blind_retry() {
    let (path, global, ..) = sample();
    let a = edit(&global, 0, json!({"mode":"limit","value":1}));
    let b = edit(&global, 0, json!({"mode":"limit","value":2}));
    let gate = std::sync::Barrier::new(2);
    let results = std::thread::scope(|s| {
        let first = s.spawn(|| {
            gate.wait();
            request(&path, a)
        });
        gate.wait();
        let second = request(&path, b);
        [first.join().unwrap(), second]
    });
    assert_eq!(results.iter().filter(|r| r.is_ok()).count(), 1);
    let before = read(&path, &global);
    assert_eq!(before["revision"], 1);
    assert!(
        request(&path, edit(&global, 0, json!({"mode":"off"})))
            .unwrap_err()
            .contains("révision")
    );
    assert_eq!(read(&path, &global), before);
    fs::remove_dir_all(path.parent().unwrap()).unwrap();
}

#[test]
fn limites363_reject_invalid_scope_modes_unknown_fields_and_corruption() {
    let (path, global, _, _, work) = sample();
    for bad in [
        json!({"mode":"limit","value":0}),
        json!({"mode":"off","value":2}),
        json!({"mode":"warn"}),
        json!({"mode":"limit","value":1.5}),
        json!({"mode":"limit","value":u64::MAX}),
        json!({"mode":"inherit","override":true}),
    ] {
        assert!(
            request(&path, edit(&global, 0, bad.clone())).is_err(),
            "{bad}"
        );
    }
    for bad in [
        json!({"agent":work["agent"]}),
        json!({"project":work["project"],"work":work["work"]}),
        json!({"project":null}),
        json!({"project":"  "}),
        json!({"admin":true}),
    ] {
        assert!(
            request(&path, edit(&bad, 0, json!({"mode":"off"}))).is_err(),
            "{bad}"
        );
    }
    let mut payload = edit(&global, 0, json!({"mode":"limit","value":12}));
    payload["rule"] = json!("permissions");
    assert!(request(&path, payload).is_err());
    let dir = path.parent().unwrap();
    assert!(!dir.exists());
    fs::create_dir(dir).unwrap();
    for text in [
        "{",
        r#"{"version":2,"revision":0,"entries":[],"history":[]}"#,
    ] {
        fs::write(document_path(&path), text).unwrap();
        assert!(request(&path, edit(&global, 0, json!({"mode":"off"}))).is_err());
        assert_eq!(fs::read_to_string(document_path(&path)).unwrap(), text);
    }
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn limites363_private_lock_noop_and_ambiguous_request() {
    let (path, global, ..) = sample();
    let mut mutation = edit(&global, 0, json!({"mode":"warn","value":600}));
    mutation["operator"] = json!(true);
    assert!(request(&path, mutation.clone()).is_err());
    mutation.as_object_mut().unwrap().remove("operator");
    let file = document_path(&path);
    let lock = lock_document(&file).unwrap();
    assert!(request(&path, mutation.clone()).is_err());
    assert!(!file.exists());
    drop(lock);
    let first = request(&path, mutation.clone()).unwrap();
    mutation["revision"] = json!(1);
    assert_eq!(request(&path, mutation.clone()).unwrap(), first);
    fs::set_permissions(&file, fs::Permissions::from_mode(0o644)).unwrap();
    assert!(request(&path, mutation.clone()).is_err());
    fs::remove_file(&file).unwrap();
    std::os::unix::fs::symlink(&path, &file).unwrap();
    assert!(request(&path, mutation).is_err());
    assert!(file.is_symlink());
    fs::remove_dir_all(path.parent().unwrap()).unwrap();
}

#[test]
fn limites363_history_must_explain_effective_values_even_after_rotation() {
    let (path, global, project, ..) = sample();
    request(&path, edit(&global, 0, json!({"mode":"off"}))).unwrap();
    let file = document_path(&path);
    let load = || serde_json::from_slice::<Value>(&fs::read(&file).unwrap()).unwrap();
    let check_corrupt = |bad: Value| {
        let original = fs::read(&file).unwrap();
        let data = serde_json::to_vec(&bad).unwrap();
        fs::write(&file, &data).unwrap();
        assert!(
            request(
                &path,
                edit(
                    &global,
                    bad["revision"].as_u64().unwrap(),
                    json!({"mode":"inherit"})
                )
            )
            .is_err()
        );
        assert_eq!(fs::read(&file).unwrap(), data);
        fs::write(&file, original).unwrap();
    };
    let mut bad = load();
    bad["history"][0]["before"] = json!({"mode":"warn","value":2});
    check_corrupt(bad);
    let mut policy = Policy::load(&file).unwrap();
    let scope: Scope = serde_json::from_value(project.clone()).unwrap();
    for value in 1..=RECENT_CHANGES as u64 + 1 {
        policy
            .set(&scope, Rule::WorkSeconds, Choice::Limit { value }, true)
            .unwrap();
    }
    fs::write(&file, serde_json::to_vec(&policy).unwrap()).unwrap();
    assert_eq!(read(&path, &global)["effective"]["choice"]["mode"], "off");
    assert_eq!(read(&path, &project)["history_from"], 3);
    let mut bad = load();
    bad["history"][1]["before"] = json!({"mode":"off"});
    check_corrupt(bad);
    let mut bad = load();
    bad["entries"][1]["choice"] = json!({"mode":"off"});
    check_corrupt(bad);
    fs::remove_dir_all(path.parent().unwrap()).unwrap();
}

#[test]
fn limites363_duree_de_projet_ne_prolonge_pas_la_demande_et_ne_touche_pas_les_voisins() {
    let (path, global, project, _, _) = sample();
    let scope = || Some(project["project"].as_str().unwrap().to_owned());
    request(
        &path,
        edit(&global, 0, json!({"mode":"limit","value":39600})),
    )
    .unwrap();
    request(&path, edit(&project, 1, json!({"mode":"off"}))).unwrap();
    let read = || WorkRules::load(Ok(path.clone()));
    let inherited = read().for_project(Some("e".repeat(64))).unwrap().unwrap();
    assert_eq!(inherited.constrain(i64::MAX), 39600);
    assert_eq!(inherited.constrain(120), 120);
    assert_eq!(
        read()
            .for_project(scope())
            .unwrap()
            .unwrap()
            .constrain(i64::MAX),
        i64::MAX
    );
    request(
        &path,
        edit(&project, 2, json!({"mode":"warn","value":7200})),
    )
    .unwrap();
    let warning = read().for_project(scope()).unwrap().unwrap();
    assert_eq!(warning.constrain(i64::MAX), i64::MAX);
    assert!(warning.view(None).get("warning").is_none());
    assert!(warning.view(Some(7199)).get("warning").is_none());
    assert!(warning.view(Some(7200))["warning"].is_string());
    assert_eq!(warning.view(None)["source"], "project");
    request(&path, edit(&project, 3, json!({"mode":"inherit"}))).unwrap();
    assert_eq!(
        read()
            .for_project(scope())
            .unwrap()
            .unwrap()
            .constrain(i64::MAX),
        39600
    );
    assert_eq!(warning.constrain(i64::MAX), i64::MAX);
    std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
}

#[test]
fn limites363_duree_du_fil_prioritaire_et_isolee_de_ses_voisins() {
    let (path, _, project, agent, work) = sample();
    for (revision, (scope, choice)) in [
        (&project, json!({"mode":"limit","value":36000})),
        (&agent, json!({"mode":"warn","value":7200})),
        (&work, json!({"mode":"off"})),
    ]
    .into_iter()
    .enumerate()
    {
        request(&path, edit(scope, revision as u64, choice)).unwrap();
    }
    let rules = WorkRules::load(Ok(path.clone()));
    let resolve = |address: &str, thread: &str| {
        rules
            .for_work((work["project"].as_str().unwrap().into(), address, thread))
            .unwrap()
            .unwrap()
    };
    let address = work["agent"].as_str().unwrap();
    let thread = work["work"].as_str().unwrap();
    let other = uuid::Uuid::new_v4().to_string();
    let chosen = resolve(address, thread);
    assert_eq!(chosen.source, "work");
    assert_eq!(chosen.constrain(i64::MAX), i64::MAX);
    assert_eq!(chosen.constrain(120), 120);
    let sibling = resolve(address, &other);
    assert_eq!(sibling.source, "agent");
    assert!(sibling.view(Some(7200))["warning"].is_string());
    assert_eq!(sibling.constrain(i64::MAX), i64::MAX);
    let neighbor = resolve(&other, thread);
    assert_eq!(neighbor.source, "project");
    assert_eq!(neighbor.constrain(i64::MAX), 36000);
    std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
}

#[test]
fn limites363_la_fin_decriture_libere_le_verrou_meme_si_un_descripteur_est_duplique() {
    let (path, global, ..) = sample();
    let file = document_path(&path);
    let lock = lock_document(&file).unwrap();
    // Une duplication conserve la même description ouverte, comme lors d'un fork.
    let duplicate = lock.0.try_clone().unwrap();
    let mutation = edit(&global, 0, json!({"mode":"limit","value":600}));
    assert!(request(&path, mutation.clone()).is_err());
    drop(lock);
    assert_eq!(request(&path, mutation).unwrap()["revision"], 1);
    drop(duplicate);
    fs::remove_dir_all(path.parent().unwrap()).unwrap();
}

#[test]
fn limites363_toutes_les_regles_catalogue_et_lecture_effective() {
    let (path, global, project, ..) = sample();
    let project_id = project["project"].as_str().unwrap();
    assert_eq!(
        effective_limit(&path, None, Rule::DelegationDepth).unwrap(),
        Some(32)
    );
    assert_eq!(
        effective_limit(&path, None, Rule::GraphSteps).unwrap(),
        Some(256)
    );
    assert_eq!(
        effective_limit(&path, None, Rule::GraphMapItems).unwrap(),
        Some(1_000)
    );
    assert_eq!(
        effective_limit(&path, None, Rule::GraphMapConcurrency).unwrap(),
        None
    );
    assert_eq!(
        effective_limit(&path, None, Rule::GraphBudgetRounds).unwrap(),
        Some(4_096)
    );
    assert_eq!(
        effective_limit(&path, None, Rule::ThreadMembers).unwrap(),
        Some(256)
    );
    assert_eq!(
        serde_json::to_string(&Rule::WakePreparations24h).unwrap(),
        "\"wake_preparations_24h\""
    );
    assert_eq!(
        serde_json::from_str::<Rule>("\"wake_preparations_24h\"").unwrap(),
        Rule::WakePreparations24h
    );
    assert_eq!(
        effective_limit(&path, None, Rule::PieceRetentionDays).unwrap(),
        Some(30)
    );
    // Une surcharge sur une règle laisse ses voisines intactes.
    request(
        &path,
        json!({"section":"limits","action":"set","scope":global,"rule":"delegation_depth","revision":0,"choice":{"mode":"limit","value":48}}),
    )
    .unwrap();
    assert_eq!(
        effective_limit(&path, Some(project_id), Rule::DelegationDepth).unwrap(),
        Some(48)
    );
    assert_eq!(
        effective_limit(&path, Some(project_id), Rule::GraphSteps).unwrap(),
        Some(256)
    );
    // Désactiver une durée de conservation retire la borne automatique.
    request(
        &path,
        json!({"section":"limits","action":"set","scope":project,"rule":"piece_retention_days","revision":1,"choice":{"mode":"off"}}),
    )
    .unwrap();
    assert_eq!(
        effective_limit(&path, Some(project_id), Rule::PieceRetentionDays).unwrap(),
        None
    );
    assert_eq!(
        effective_limit(&path, None, Rule::PieceRetentionDays).unwrap(),
        Some(30)
    );
    fs::remove_dir_all(path.parent().unwrap()).unwrap();
}
