use super::*;

#[test]
fn permissions_and_routing_are_closed() {
    assert!(!allowed("bridget_stop", &json!({})));
    assert!(!allowed("bridget_grant", &json!({})));
    assert!(allowed("bridget_capabilities", &json!({"compact":false})));
    assert!(!allowed("bridget_capabilities", &json!({"extra":"option"})));
    assert!(!allowed("bridget_send", &json!({"to":"un nom"})));
    assert!(!allowed("bridget_send", &json!({"to":"12345"})));
    let id = Uuid::new_v4().to_string();
    let message = json!({"id":id,"to":Uuid::new_v4().to_string(),"body":"Bonjour","issued_at":4,"reply":true,"reply_timeout":3600});
    assert!(allowed("bridget_send", &message));
    let mut other = message.clone();
    other["cross_project_reason"] = json!("Demande du projet de plans");
    assert!(allowed("bridget_send", &other));
    for (field, value) in [
        ("intent", json!("interrupt")),
        ("cross_project_reason", json!(" ")),
        ("cross_project_reason", json!("essai\n")),
        ("cross_project_reason", json!("é".repeat(257))),
        ("reply_timeout", json!(9999)),
        ("to", json!("Paul")),
    ] {
        let mut other = message.clone();
        other[field] = value;
        assert!(!allowed("bridget_send", &other));
    }
    let mission = json!({"cwd":std::env::current_dir().unwrap(),"request_id":id,"task":"Vérifier",
        "workspace":{"strategy":"shared"},"resume_on_limit":false,"reply_timeout":3600,
        "quota_fallback_authorized":false,"posture":"discovery"});
    assert!(allowed("bridget_auto_delegate", &mission));
    let mut pinned = mission.clone();
    pinned["model"] = json!("modele");
    pinned["pin"] = json!({"model":"modele","reason":"Seul modèle retenu","strict":true});
    assert!(allowed("bridget_auto_delegate", &pinned));
    for (field, value) in [
        ("cwd", json!("/")),
        ("quota_fallback_authorized", json!(true)),
        ("project_id", json!("autre")),
        ("posture", json!("autre")),
        // Réservé aux sessions Codex : Bridget le refuse à Bridget Desktop.
        ("child_requests", json!("forward")),
        ("workspace", json!({"strategy":"shared","base_ref":"autre"})),
        (
            "pin",
            json!({"reason":"autre","model":"autre","strict":true}),
        ),
        ("machine_id", json!("autre")),
    ] {
        let mut other = mission.clone();
        other[field] = value;
        assert!(!allowed("bridget_auto_delegate", &other), "{field}");
    }
    assert!(allowed("bridget_task_status", &json!({"task_id":id})));
    assert!(!allowed("bridget_task_status", &json!({"task_id":"1"})));
    assert!(!allowed(
        "bridget_task_cancel",
        &json!({"task_id":id,"other":"x"})
    ));
    assert!(allowed(
        "bridget_task_respond",
        &json!({"task_id":id,"request_id":"r","decision":"decline"})
    ));
    assert!(!allowed(
        "bridget_task_respond",
        &json!({"task_id":id,"request_id":"r","decision":"decline","answer":{}})
    ));
    assert!(allowed(
        "bridget_task_continue",
        &json!({"task_id":id,"request_id":id,"task":"Relire"})
    ));
    assert!(!allowed(
        "bridget_ledger",
        &json!({"view":"all","limit":200})
    ));
    assert!(!allowed("bridget_journal", &json!({})));
}

#[test]
fn inbox_survives_restart_until_confirmed() {
    let dir = std::env::temp_dir().join(format!("bridget-desk-{}", Uuid::new_v4()));
    crate::environment::ensure_private_directory(&dir).unwrap();
    let file = dir.join("inbox.sqlite");
    let msg = bridget_core::BridgetMessage::new("source", "desk", "texte reçu");
    {
        let db = open_inbox(&file).unwrap();
        persist(&db, &msg).unwrap();
        persist(&db, &msg).unwrap();
    }
    let db = open_inbox(&file).unwrap();
    let mut replay = Replay::open(&db).unwrap();
    let rows = replay.pending(&db).unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["body"], "texte reçu");
    assert!(replay.settle(&db, &msg.id, true).unwrap().is_empty());
    assert!(Replay::open(&db).unwrap().pending(&db).unwrap().is_empty());
    drop(db);
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn distinct_project_keys_cannot_select_an_existing_agent() {
    let a = Connection::open_in_memory().unwrap();
    let b = Connection::open_in_memory().unwrap();
    assert!(identity(&a, false).is_err());
    let first = identity(&a, true).unwrap();
    assert_ne!(first, identity(&b, true).unwrap());
    assert_eq!(first, identity(&a, false).unwrap());
    assert!(bridget_core::router::validate_agent_id(&first.0).is_ok());
    assert_ne!(first.0, first.1);
    a.execute("UPDATE owner SET instance='cassé'", []).unwrap();
    assert!(identity(&a, false).is_err());
    a.execute("UPDATE owner SET instance=?1", [first.1])
        .unwrap();
    a.execute("UPDATE owner SET id='cassé'", []).unwrap();
    assert!(identity(&a, false).is_err());
}

#[test]
fn desktop_reopens_only_its_own_receipt() {
    let dir = std::env::temp_dir().join(format!("bridget-desk-{}", Uuid::new_v4()));
    ensure_private_directory(&dir).unwrap();
    let file = dir.join("inbox.sqlite");
    let key = Uuid::new_v4().to_string();
    let task = Uuid::new_v4().to_string();
    let owner;
    {
        let _lease = acquire(&file).unwrap();
        assert!(acquire(&file).is_err());
        let db = open_inbox(&file).unwrap();
        owner = identity(&db, true).unwrap();
        remember(
            &db,
            &key,
            &json!({"task_id":task,"round":2,"result":"privé"}),
        )
        .unwrap();
        assert!(remember(&db, &key, &json!({"task_id":Uuid::new_v4().to_string()})).is_err());
    }
    {
        let _lease = acquire(&file).unwrap();
        let db = open_inbox(&file).unwrap();
        assert_eq!(identity(&db, false).unwrap(), owner);
        assert_eq!(
            receipt(&db, &key).unwrap(),
            json!({"task_id":task,"round":2})
        );
        assert_eq!(
            receipt(&db, &Uuid::new_v4().to_string()).unwrap(),
            Value::Null
        );
    }
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn pending_inbox_continues_after_each_batch_and_skips_live_messages() {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch("CREATE TABLE inbox(id TEXT PRIMARY KEY, message TEXT NOT NULL)")
        .unwrap();
    for i in 0..1031 {
        persist(&db, &BridgetMessage::new("source", "desk", i.to_string())).unwrap();
    }
    let mut replay = Replay::open(&db).unwrap();
    let mut page = replay.pending(&db).unwrap();
    let live = BridgetMessage::new("source", "desk", "en direct");
    persist(&db, &live).unwrap();
    assert!(replay.settle(&db, "ancien", true).unwrap().is_empty());
    assert!(replay.pending(&db).unwrap().is_empty());
    let mut count = 0;
    while !page.is_empty() {
        assert!(page.len() <= 64);
        let mut next = Vec::new();
        for message in page {
            assert_eq!(message["body"], count.to_string());
            next.extend(
                replay
                    .settle(&db, message["id"].as_str().unwrap(), true)
                    .unwrap(),
            );
            count += 1;
        }
        page = next;
    }
    assert_eq!(count, 1031);
    let remaining = Replay::open(&db).unwrap().pending(&db).unwrap();
    assert_eq!(remaining.len(), 1);
    assert_eq!(remaining[0]["id"], live.id);
}

#[test]
fn crash_before_owner_creation_does_not_replace_an_existing_identity() {
    let dir = std::env::temp_dir().join(format!("bridget-desk-{}", Uuid::new_v4()));
    crate::environment::ensure_private_directory(&dir).unwrap();
    let file = dir.join("inbox.sqlite");
    drop(open_inbox(&file).unwrap());
    let db = open_inbox(&file).unwrap();
    assert!(restore_identity(&db, true).is_err());
    let created = restore_identity(&db, false).unwrap();
    assert_eq!(restore_identity(&db, false).unwrap(), created);
    assert_eq!(restore_identity(&db, true).unwrap(), created);
    db.execute("DELETE FROM owner", []).unwrap();
    assert!(restore_identity(&db, false).is_err());
    db.execute("DROP TABLE owner", []).unwrap();
    persist(
        &db,
        &BridgetMessage::new("source", "desk", "ancien message"),
    )
    .unwrap();
    assert!(restore_identity(&db, false).is_err());
    drop(db);
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn deferring_an_unreadable_message_preserves_it_and_releases_following_pages() {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch(
        "CREATE TABLE inbox(id TEXT PRIMARY KEY, message TEXT NOT NULL);
        INSERT INTO inbox VALUES('cassé','{');",
    )
    .unwrap();
    for i in 0..130 {
        persist(&db, &BridgetMessage::new("source", "desk", i.to_string())).unwrap();
    }
    let mut replay = Replay::open(&db).unwrap();
    let mut page = replay.pending(&db).unwrap();
    let mut processed = 0;
    let mut retry = Vec::new();
    while !page.is_empty() {
        let mut next = Vec::new();
        for msg in page {
            let id = msg["id"].as_str().unwrap();
            let defer = id == "cassé" || msg["body"] == "0";
            if defer {
                retry.push(id.to_owned());
                assert!(retry.len() <= 2);
            } else {
                processed += 1
            }
            next.extend(replay.settle(&db, id, !defer).unwrap());
        }
        page = next;
    }
    assert_eq!(processed, 129);
    let remaining = Replay::open(&db).unwrap().pending(&db).unwrap();
    assert_eq!(
        remaining
            .iter()
            .map(|m| m["id"].as_str().unwrap())
            .collect::<Vec<_>>(),
        retry
    );
}

#[test]
fn human_choices_are_scoped_to_the_requested_task_and_signal_an_incomplete_page() {
    use bridget_transport::protocol::{
        HumanInboxItemFrame, HumanInboxKind, HumanInboxProducer, HumanInboxState, HumanInboxSubject,
    };
    let task = Uuid::new_v4().to_string();
    let mut entries: Vec<_> = (0..135)
        .map(|i| HumanInboxItemFrame {
            id: format!("d{i}"),
            dedup_key: "clé privée".into(),
            kind: HumanInboxKind::InterventionRequired,
            subject: HumanInboxSubject {
                objective_id: None,
                delegation_id: Some(Uuid::new_v4().to_string()),
                message_id: None,
                project_id: None,
                agent_id: None,
            },
            context: "{}".into(),
            options: vec!["decline".into()],
            state: HumanInboxState::Open,
            producer: HumanInboxProducer::Daemon,
            created_at: 1,
            resolved_at: None,
            occurrences: 1,
            decision: None,
            acked_at: None,
        })
        .collect();
    entries[134].subject.delegation_id = Some(task.clone());
    let partial = attention(&task, entries.clone(), 640);
    assert_eq!(partial["truncated"], true);
    assert_eq!(
        partial["items"],
        json!([{"id":"d134","context":"{}","options":["decline"]}])
    );
    assert_eq!(attention(&task, entries, 135)["truncated"], false);
}

#[test]
fn historical_mapping_is_the_existing_identity_without_registration() {
    let ids = history_identities(br#"["local","mcp:launch:ref"]"#.as_slice()).unwrap();
    assert_eq!(ids[0], crate::t3code::stable_uuid("local"));
    assert_eq!(ids[1], crate::t3code::stable_uuid("mcp:launch:ref"));
    assert!(history_identities(br#"[""]"#.as_slice()).is_err());
    assert!(history_identities(br#"["bad\nname"]"#.as_slice()).is_err());
}

/// Les messages construits par le Bureau passent le filtre et sont compris par
/// le même code que celui qui les transmet.
#[test]
fn waking_an_agent_and_naming_an_advisor_reach_the_service() {
    let id = Uuid::new_v4().to_string();
    let mission = json!({"cwd":std::env::current_dir().unwrap(),"request_id":id,"task":"Et ensuite ?",
        "resume_task_id":Uuid::new_v4().to_string(),"resume_fallback_context":"Résumé",
        "expected_base_commit":"a".repeat(40),"posture":"development","workspace":{"strategy":"worktree"},
        "quota_fallback_authorized":false,"resume_on_limit":true,"reply_timeout":3600,
        "keep_alive_secs":1800});
    assert!(allowed("bridget_auto_delegate", &mission));
    // Le filtre et le service évoluent ensemble : chaque champ envoyé est connu.
    let tools = crate::delegation_mcp::tools(&json!({}));
    let known = &tools
        .iter()
        .find(|tool| tool["name"] == "bridget_auto_delegate")
        .unwrap()["inputSchema"]["properties"];
    for field in mission.as_object().unwrap().keys() {
        assert!(known.get(field).is_some(), "{field}");
    }
    let limit = 65536 - "Et ensuite ?".len();
    for (field, value, accepted) in [
        ("resume_task_id", json!("ancienne"), false),
        ("resume_task_id", Value::Null, false),
        ("resume_fallback_context", json!(" "), false),
        ("resume_fallback_context", json!("x".repeat(limit)), true),
        (
            "resume_fallback_context",
            json!("x".repeat(limit + 1)),
            false,
        ),
    ] {
        let mut other = mission.clone();
        other[field] = value;
        assert_eq!(
            allowed("bridget_auto_delegate", &other),
            accepted,
            "{field}"
        );
    }
    let mut orphan = mission.clone();
    orphan.as_object_mut().unwrap().remove("resume_task_id");
    assert!(!allowed("bridget_auto_delegate", &orphan));

    let notice = json!({"to":Uuid::new_v4().to_string(),"body":"Je te nomme conseiller.","reply":false,
        "id":id,"issued_at":1798112000});
    assert!(allowed("bridget_send", &notice));
    for field in ["id", "issued_at"] {
        let mut incomplete = notice.clone();
        incomplete.as_object_mut().unwrap().remove(field);
        assert!(!allowed("bridget_send", &incomplete), "{field}");
    }
}
