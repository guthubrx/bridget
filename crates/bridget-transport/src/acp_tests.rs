use crate::poison::RecoverPoison;
#[test]
fn spec100_acp_correlates_permission_path_and_separate_edit_kind() {
    let mut memory = std::collections::HashMap::new();
    for id in ["permission", "separate"] {
        let start = serde_json::json!({"params":{"update":{"toolCallId":id,"title":"Write File","kind":"edit","status":"in_progress"}}});
        super::tool_call_journal_payload(&start, &mut memory);
        if id == "permission" {
            let permission = serde_json::json!({"params":{"toolCall":{"toolCallId":id,"title":"Write","rawInput":{"path":"/p/x"}}}});
            super::permission_tool_journal_payload(&permission, &mut memory);
        } else {
            let args = serde_json::json!({"params":{"update":{"toolCallId":id,"rawInput":{"path":"/p/x"}}}});
            super::tool_call_journal_payload(&args, &mut memory);
        }
        let end = serde_json::json!({"params":{"update":{"toolCallId":id,"status":"completed"}}});
        assert_eq!(
            super::tool_call_journal_payload(&end, &mut memory)["write_completed_path"],
            "/p/x"
        );
        assert!(
            super::tool_call_journal_payload(&end, &mut memory)
                .get("write_completed_path")
                .is_none()
        );
    }
}

#[test]
fn spec100_acp_correlates_completed_write_not_read_or_failure() {
    let mut memory = std::collections::HashMap::new();
    let start = serde_json::json!({"params":{"update":{"sessionUpdate":"tool_call","toolCallId":"w","title":"Write","kind":"edit","rawInput":{"content":"x".repeat(2000),"path":"/project/x"},"status":"in_progress"}}});
    assert!(
        super::tool_call_journal_payload(&start, &mut memory)
            .get("write_completed_path")
            .is_none()
    );
    let end = serde_json::json!({"params":{"update":{"sessionUpdate":"tool_call_update","toolCallId":"w","status":"completed"}}});
    assert_eq!(
        super::tool_call_journal_payload(&end, &mut memory)["write_completed_path"],
        "/project/x"
    );
    assert!(
        super::tool_call_journal_payload(&end, &mut memory)
            .get("write_completed_path")
            .is_none()
    );
    let read = serde_json::json!({"params":{"update":{"toolCallId":"r","title":"Read","kind":"read","rawInput":{"path":"/project/x"},"status":"completed"}}});
    assert!(
        super::tool_call_journal_payload(&read, &mut memory)
            .get("write_completed_path")
            .is_none()
    );
    let mut failed = start.clone();
    failed["params"]["update"]["toolCallId"] = serde_json::json!("failure");
    failed["params"]["update"]["status"] = serde_json::json!("failed");
    assert!(
        super::tool_call_journal_payload(&failed, &mut memory)
            .get("write_completed_path")
            .is_none()
    );
    failed["params"]["update"]["status"] = serde_json::json!("completed");
    assert!(
        super::tool_call_journal_payload(&failed, &mut memory)
            .get("write_completed_path")
            .is_none()
    );
}

#[test]
fn spec100_acp_saturation_does_not_rearm_completed_writes() {
    let mut memory = std::collections::HashMap::new();
    let write = serde_json::json!({"params":{"update":{"toolCallId":"original","title":"Write","rawInput":{"path":"/p/x"},"status":"completed"}}});
    assert!(
        super::tool_call_journal_payload(&write, &mut memory)
            .get("write_completed_path")
            .is_some()
    );
    for index in 0..300 {
        let other = serde_json::json!({"params":{"update":{"toolCallId":format!("other-{index}"),"title":"Read","rawInput":{"path":"/p/x"},"status":"completed"}}});
        super::tool_call_journal_payload(&other, &mut memory);
    }
    assert_eq!(memory.len(), 256);
    assert!(
        super::tool_call_journal_payload(&write, &mut memory)
            .get("write_completed_path")
            .is_none()
    );
    let permission = serde_json::json!({"params":{"toolCall":{"toolCallId":"new","title":"Write","rawInput":{"path":"/p/x"}}}});
    assert!(super::permission_tool_journal_payload(&permission, &mut memory).is_none());
    assert_eq!(memory.len(), 256);
}
use super::*;
use std::time::Instant;

fn queue() -> Arc<(Mutex<QueueState>, Condvar)> {
    Arc::new((
        Mutex::new(QueueState {
            messages: VecDeque::new(),
            active: None,
            closed: false,
            provider_eof: false,
        }),
        Condvar::new(),
    ))
}

fn message(id: &str) -> BridgetMessage {
    let mut message = BridgetMessage::new("alice", "bob", id);
    message.id = id.to_string();
    message
}

#[test]
fn evenement_interne_est_explicitement_distingue_de_la_ligne_source() {
    let event = ManagedEvent::internal(
        ManagedEventSource::Acp,
        acp_event_bytes(&AcpEvent::Update {
            detail: "octets source".to_string(),
        }),
        ManagedEventKind::Update {
            detail: "octets source".to_string(),
        },
    );
    assert_eq!(event.source, ManagedEventSource::Acp);
    assert_eq!(
        event.origin,
        crate::managed_session::ManagedEventOrigin::Internal
    );
    assert_eq!(
        event.raw,
        br#"{"detail":"octets source","kind":"update"}"#.to_vec()
    );
    assert!(matches!(
        event.kind,
        ManagedEventKind::Update { detail } if detail == "octets source"
    ));
}

#[test]
fn terminal_acp_est_normalise_avant_la_frontiere_commune() {
    assert_eq!(
        terminal_from_acp_stop_reason("end_turn"),
        ManagedTerminal::Completed
    );
    assert_eq!(
        terminal_from_acp_stop_reason("cancelled"),
        ManagedTerminal::Cancelled
    );
    assert_eq!(
        terminal_from_acp_stop_reason("provider-overloaded"),
        ManagedTerminal::Failed {
            detail: "terminal ACP: provider-overloaded".to_string(),
        }
    );
}

#[test]
fn prompt_preserves_the_body_byte_for_byte() {
    let mut message = BridgetMessage::new("alice", "bob", "'\"$x\nligne");
    message.id = "mcp-38210-6a8a7fc7-1".to_string();
    let prompt = prompt_for(&message);
    assert!(prompt.starts_with("[message Bridget de alice — réponse attendue : non]"));
    assert!(prompt.ends_with(&message.body));
}

#[test]
fn spec105_acp_contrat_explicite_et_corps_intact() {
    for requested in [false, true] {
        let mut msg = BridgetMessage::new("alice", "bob", "Texte ' et \" et\nseconde ligne");
        msg.reply = requested;
        msg.in_reply_to = Some("parent".into());
        let prompt = prompt_for(&msg);
        assert!(prompt.contains(&msg.id));
        assert!(prompt.contains("parent"));
        assert!(prompt.ends_with(&msg.body));
        assert_eq!(prompt.contains("Pas d'accusé de réception"), !requested);
        assert_eq!(prompt.contains("relaie automatiquement"), requested);
    }
}

#[test]
fn generic_fixture_covers_json_rpc_matrix() {
    let lines = include_str!("../tests/fixtures/acp/generic.jsonl")
        .lines()
        .collect::<Vec<_>>();
    let notification: Value = serde_json::from_str(lines[0]).unwrap();
    assert_eq!(
        update_text(&notification, Some("fixture-session")),
        Some("premier")
    );

    let tool_update: Value = serde_json::from_str(lines[1]).unwrap();
    assert_eq!(update_text(&tool_update, Some("fixture-session")), None);

    let permission: Value = serde_json::from_str(lines[2]).unwrap();
    assert_eq!(
        permission_response(&permission, "allow", false).unwrap().0["result"],
        json!({"outcome":{"outcome":"selected","optionId":"allow-1"}})
    );
    assert_eq!(
        permission_response(&permission, "allow", false).unwrap().1,
        json!({
            "tool":"inconnu",
            "options":[
                {"optionId":"allow-1","kind":"allow_once"},
                {"optionId":"reject-1","kind":"reject_once"}
            ],
            "decision":{"outcome":"selected","option_id":"allow-1"}
        })
    );
    assert_eq!(
        permission_response(&permission, "deny", false).unwrap().0["result"]["outcome"]["optionId"],
        "reject-1"
    );
    let invalid_permission = json!({
        "id": "permission-invalid",
        "params": { "options": [
            {"optionId": "bogus", "kind": "allow_bogus"},
            {"optionId": 7, "kind": "allow_once"}
        ]}
    });
    assert_eq!(
        permission_response(&invalid_permission, "allow", false)
            .unwrap()
            .0["result"],
        json!({"outcome":{"outcome":"cancelled"}})
    );
    assert_eq!(
        permission_response(&invalid_permission, "allow", false)
            .unwrap()
            .1["decision"],
        json!({"outcome":"cancelled"})
    );

    let numeric: Value = serde_json::from_str(lines[3]).unwrap();
    let string: Value = serde_json::from_str(lines[4]).unwrap();
    assert_eq!(rpc_response(&numeric).unwrap().0, "9");
    assert_eq!(rpc_response(&string).unwrap().0, "\"string-9\"");

    let error: Value = serde_json::from_str(lines[5]).unwrap();
    assert!(
        rpc_response(&error)
            .unwrap()
            .1
            .unwrap_err()
            .contains("refus")
    );

    let unknown: Value = serde_json::from_str(lines[6]).unwrap();
    assert_eq!(
        method_not_found_response(&unknown, "server/inconnu").unwrap()["error"]["code"],
        -32601
    );
    assert!(serde_json::from_str::<Value>(lines[7]).is_err());
}

#[test]
fn tool_call_journal_prefers_title_then_name_then_kind() {
    let update = |fields: Value| json!({"params":{"update":fields}});
    let mut tool_memory = HashMap::new();
    let titled = tool_call_journal_payload(
        &update(json!({
            "toolCallId":"tool-1", "title":"Read src/main.rs", "name":"read_file", "kind":"read",
            "content":{"text":"lecture"}
        })),
        &mut tool_memory,
    );
    assert_eq!(titled["tool"], "Read src/main.rs");
    assert_eq!(titled["title"], "Read src/main.rs");
    assert_eq!(titled["tool_call_id"], "tool-1");
    assert_eq!(titled["name"], "read_file");
    assert_eq!(titled["tool_kind"], "read");
    assert_eq!(titled["summary"], "lecture");

    let titled_update = tool_call_journal_payload(
        &update(json!({"toolCallId":"tool-1", "content":{"text":"terminé"}})),
        &mut tool_memory,
    );
    assert_eq!(titled_update["tool"], "Read src/main.rs");
    assert_eq!(titled_update["title"], "Read src/main.rs");
    assert_eq!(titled_update["tool_call_id"], "tool-1");
    assert_eq!(titled_update["summary"], "terminé");

    let named = tool_call_journal_payload(
        &update(json!({"name":"Bash cargo test", "kind":"execute"})),
        &mut tool_memory,
    );
    assert_eq!(named["tool"], "Bash cargo test");
    assert!(named.get("title").is_some());

    let unknown_kind =
        tool_call_journal_payload(&update(json!({"kind":"quantum_wrench"})), &mut tool_memory);
    assert_eq!(unknown_kind["tool"], "quantum_wrench");
    assert_eq!(unknown_kind["tool_kind"], "quantum_wrench");
}

/// Mesure Cursor 2026-08-27 : tool_call initial « Read File » + rawInput {},
/// puis tool_call_update titre enrichi + rawInput.path. Mutant qui ignore
/// rawInput ou fige le premier titre → meurt.
#[test]
#[allow(non_snake_case)]
fn TEMOIN_TOOL_acp_retranscrit_rawInput_et_titre_enrichi() {
    let update = |fields: Value| {
        json!({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "sessionId": "fixture-session",
                "update": fields
            }
        })
    };
    let mut tool_memory = HashMap::new();
    let first = tool_call_journal_payload(
        &update(json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "call-mesure-read",
            "title": "Read File",
            "kind": "read",
            "status": "pending",
            "rawInput": {}
        })),
        &mut tool_memory,
    );
    assert_eq!(first["tool"], "Read File");
    assert!(first.get("detail").is_none() || first["detail"] == "");

    let enriched = tool_call_journal_payload(
        &update(json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "call-mesure-read",
            "title": "Read /tmp/bt/mesure-sentinel.txt",
            "rawInput": {"path": "/tmp/bt/mesure-sentinel.txt"},
            "locations": [{"path": "/tmp/bt/mesure-sentinel.txt"}]
        })),
        &mut tool_memory,
    );
    assert_eq!(
        enriched["text"].as_str(),
        Some("Read /tmp/bt/mesure-sentinel.txt"),
        "titre enrichi en dur, payload={}",
        enriched
    );
    assert_eq!(
        enriched["tool"].as_str(),
        Some("Read /tmp/bt/mesure-sentinel.txt"),
        "champ tool en dur, payload={}",
        enriched
    );
    assert_eq!(
        enriched["detail"].as_str(),
        Some(r#"{"path":"/tmp/bt/mesure-sentinel.txt"}"#),
        "rawInput en dur (pas une présence vide), payload={}",
        enriched
    );
}

/// Mesure Cursor MCP : tool_call titre « MCP: tool », puis permission
/// `bridget-bridget_ledger: bridget_ledger`. Mutant qui laisse MCP: tool → meurt.
#[test]
#[allow(non_snake_case)]
fn TEMOIN_TOOL_acp_permission_remplace_MCP_tool_par_vrai_nom() {
    let mut tool_memory = HashMap::new();
    let generic = tool_call_journal_payload(
        &json!({
            "params": {"update": {
                "sessionUpdate": "tool_call",
                "toolCallId": "call-mesure-mcp",
                "title": "MCP: tool",
                "kind": "other",
                "rawInput": {}
            }}
        }),
        &mut tool_memory,
    );
    assert_eq!(generic["tool"], "MCP: tool");

    let from_permission = permission_tool_journal_payload(
        &json!({
            "params": {
                "toolCall": {
                    "toolCallId": "call-mesure-mcp",
                    "title": "bridget-bridget_ledger: bridget_ledger",
                    "kind": "other",
                    "status": "pending"
                }
            }
        }),
        &mut tool_memory,
    )
    .expect("la permission doit produire un acte tool nommé");
    assert_eq!(
        from_permission["text"].as_str(),
        Some("bridget-bridget_ledger: bridget_ledger"),
        "nom MCP en dur, payload={}",
        from_permission
    );
    assert_eq!(
        from_permission["tool"].as_str(),
        Some("bridget-bridget_ledger: bridget_ledger"),
        "champ tool en dur, payload={}",
        from_permission
    );

    let later = tool_call_journal_payload(
        &json!({
            "params": {"update": {
                "sessionUpdate": "tool_call_update",
                "toolCallId": "call-mesure-mcp",
                "status": "completed"
            }}
        }),
        &mut tool_memory,
    );
    assert_eq!(
        later["tool"].as_str(),
        Some("bridget-bridget_ledger: bridget_ledger"),
        "le cache ne doit pas retomber sur MCP: tool, payload={}",
        later
    );
}

fn session_update(session_update: &str, text: &str) -> Value {
    json!({
        "jsonrpc": "2.0",
        "method": "session/update",
        "params": {
            "sessionId": "fixture-session",
            "update": {
                "sessionUpdate": session_update,
                "content": { "type": "text", "text": text }
            }
        }
    })
}

fn session_tool_call(title: &str, summary: &str) -> Value {
    json!({
        "jsonrpc": "2.0",
        "method": "session/update",
        "params": {
            "sessionId": "fixture-session",
            "update": {
                "sessionUpdate": "tool_call",
                "toolCallId": "tool-1",
                "title": title,
                "kind": "read",
                "content": { "type": "text", "text": summary }
            }
        }
    })
}

/// Simule le chemin productif : chunks → reasoning_raw → take terminal.
fn accumulate_thought_then_take(chunks: &[&str]) -> Value {
    let reasoning_raw = Arc::new(Mutex::new(String::new()));
    for chunk in chunks {
        let update = session_update("agent_thought_chunk", chunk);
        let thought =
            update_thought_text(&update, Some("fixture-session")).expect("thought_chunk productif");
        reasoning_raw.lock().recover_poison().push_str(thought);
    }
    take_reasoning_journal_payload(&reasoning_raw)
}

/// T4.4 — présence de pensée → ligne terminale available true (pipeline réel).
#[test]
fn agent_thought_chunk_rend_reasoning_available_true() {
    // Ordre documenté : PENSÉE puis MESSAGES puis OUTILS — seul le raw compte.
    let terminal = accumulate_thought_then_take(&["je vais lire ", "le fichier"]);
    assert_eq!(terminal["available"], true);
    assert_eq!(terminal["raw"], "je vais lire le fichier");
    assert_eq!(terminal["summary"], "je vais lire le fichier");

    let mut tool_memory = HashMap::new();
    let act = tool_call_journal_payload(
        &session_tool_call("Read src/main.rs", "lecture"),
        &mut tool_memory,
    );
    assert_eq!(act["kind"], "tool");
    assert_eq!(act["text"], "Read src/main.rs");
    assert_eq!(act["detail"], "lecture");
    // Un second take sur le même accumulateur vide → available:false (unicité).
    let second = accumulate_thought_then_take(&[]);
    assert_eq!(second, json!({ "available": false }));
}

/// T4.5 — aucun chunk de pensée → ligne terminale available false
/// (cas Gemini : chunk jamais émis). Pas de summary/raw vides.
#[test]
fn flux_sans_thought_chunk_rend_reasoning_available_false() {
    let terminal = accumulate_thought_then_take(&[]);
    assert_eq!(terminal, json!({ "available": false }));
    assert!(terminal.get("summary").is_none());
    assert!(terminal.get("raw").is_none());

    let mut tool_memory = HashMap::new();
    let act = tool_call_journal_payload(
        &session_tool_call("Bash cargo test", "ok"),
        &mut tool_memory,
    );
    assert_eq!(act["kind"], "tool");
    assert_eq!(act["text"], "Bash cargo test");
}

/// Unicité du terminal : take vide le buffer — un second take ne rejoue pas.
#[test]
fn reasoning_terminal_est_unique_par_prise() {
    let reasoning_raw = Arc::new(Mutex::new(String::from("une seule fois")));
    let first = take_reasoning_journal_payload(&reasoning_raw);
    let second = take_reasoning_journal_payload(&reasoning_raw);
    assert_eq!(first["available"], true);
    assert_eq!(first["raw"], "une seule fois");
    assert_eq!(second, json!({ "available": false }));
    assert!(reasoning_raw.lock().recover_poison().is_empty());
}

/// T4.6 — mutant : si l'on rétablissait le filtre qui n'accepte que
/// `agent_message_chunk`, ce test meurt. Nom du test mort sous mutant :
/// `agent_thought_chunk_rend_reasoning_available_true`.
#[test]
fn thought_chunk_n_est_plus_rejete_par_le_filtre_de_session_update() {
    let thought = session_update("agent_thought_chunk", "pensée");
    assert!(
        update_text(&thought, Some("fixture-session")).is_none(),
        "la pensée ne doit pas alimenter le message"
    );
    assert_eq!(
        update_thought_text(&thought, Some("fixture-session")),
        Some("pensée")
    );
    assert_eq!(
        update_chunk_text(&thought, Some("fixture-session"), "agent_thought_chunk"),
        Some("pensée")
    );
}

#[test]
fn codex_spike_fixture_collects_text_then_stop_reason() {
    let mut text = String::new();
    let mut stop_reason = None;
    for line in include_str!("../tests/fixtures/acp/codex-spike.jsonl").lines() {
        let value: Value = serde_json::from_str(line).unwrap();
        if let Some(chunk) = update_text(&value, Some("spike-session")) {
            text.push_str(chunk);
        }
        if let Some((_, Ok(result))) = rpc_response(&value) {
            stop_reason = result
                .get("stopReason")
                .and_then(Value::as_str)
                .map(str::to_string);
        }
    }
    assert_eq!(text, "SPIKE_ACP_OK");
    assert_eq!(stop_reason.as_deref(), Some("end_turn"));
}

#[test]
fn claude_spike_fixture_collects_text_then_stop_reason() {
    let mut text = String::new();
    let mut stop_reason = None;
    for line in include_str!("../tests/fixtures/acp/claude-spike.jsonl").lines() {
        let value: Value = serde_json::from_str(line).unwrap();
        if let Some(chunk) = update_text(&value, Some("claude-spike-session")) {
            text.push_str(chunk);
        }
        if let Some((_, Ok(result))) = rpc_response(&value) {
            stop_reason = result
                .get("stopReason")
                .and_then(Value::as_str)
                .map(str::to_string);
        }
    }
    assert_eq!(text, "CLAUDE_ACP_OK");
    assert_eq!(stop_reason.as_deref(), Some("end_turn"));
}

#[test]
fn responses_are_correlated_by_exact_id_even_out_of_order() {
    let waiters: Waiters = Arc::new(Mutex::new(HashMap::new()));
    let (numeric_sender, numeric_receiver) = mpsc::channel();
    let (string_sender, string_receiver) = mpsc::channel();
    waiters
        .lock()
        .unwrap()
        .insert("2".to_string(), numeric_sender);
    waiters
        .lock()
        .unwrap()
        .insert("\"two\"".to_string(), string_sender);
    for value in [
        json!({"id":"two","result":"second"}),
        json!({"id":2,"result":"first"}),
    ] {
        let (id, result) = rpc_response(&value).unwrap();
        waiters
            .lock()
            .unwrap()
            .remove(&id)
            .unwrap()
            .send(result)
            .unwrap();
    }
    assert_eq!(numeric_receiver.recv().unwrap().unwrap(), "first");
    assert_eq!(string_receiver.recv().unwrap().unwrap(), "second");
}

#[test]
fn eof_fails_every_pending_waiter() {
    let waiters: Waiters = Arc::new(Mutex::new(HashMap::new()));
    let (sender, receiver) = mpsc::channel();
    waiters.lock().unwrap().insert("1".to_string(), sender);
    fail_waiters(&waiters, "EOF ACP");
    assert_eq!(receiver.recv().unwrap().unwrap_err(), "EOF ACP");
    assert!(waiters.lock().unwrap().is_empty());
}

#[test]
fn incompatible_protocol_version_is_explicit() {
    assert!(ensure_protocol_version(&json!({"protocolVersion": 1})).is_ok());
    assert_eq!(
        ensure_protocol_version(&json!({"protocolVersion": 2}))
            .unwrap_err()
            .to_string(),
        "livraison échouée: version ACP incompatible"
    );
}

#[test]
fn session_acp_recoit_le_serveur_mcp_ephemere() {
    let script = r#"
read initialize
echo '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}'
read session
case "$session" in
  *'"name":"bridget"'*) ;;
  *) exit 31 ;;
esac
echo '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"fixture-session"}}'
while read line; do :; done
"#;
    let transport = AcpTransport::spawn_with_environment_and_mcp(
        AcpOptions {
            command: "sh".to_string(),
            args: vec!["-c".to_string(), script.to_string()],
            queue_capacity: 1,
            permissions: "allow".to_string(),
            notify_timeout_secs: 1,
            provider_observation: None,
        },
        &[],
        vec![json!({ "name": "bridget", "command": "bridget", "args": ["mcp"], "env": [] })],
    )
    .unwrap();
    transport.shutdown();
}

#[test]
fn queue_is_fifo_and_capacity_rejection_is_terminal() {
    let queue = queue();
    assert!(enqueue(&queue, 2, message("first")));
    assert!(enqueue(&queue, 2, message("second")));
    assert!(!enqueue(&queue, 2, message("third")));
    let (state, _) = &*queue;
    let state = state.lock().unwrap();
    assert_eq!(
        state
            .messages
            .iter()
            .map(|message| message.id.as_str())
            .collect::<Vec<_>>(),
        vec!["first", "second"]
    );
}

#[test]
fn saturated_journal_becomes_a_terminal_event() {
    let journal = Arc::new(Mutex::new(Some(
        crate::journal::JournalWriter::saturated_for_test(),
    )));
    let events = Arc::new(Mutex::new(AcpEventQueue::default()));
    record_or_terminal(
        &journal,
        &events,
        "update",
        Some("m1"),
        json!({"kind":"text","content":"x"}),
    );
    assert!(
        matches!(events.lock().unwrap().pop_front(), Some(AcpEvent::JournalFailed { detail }) if detail == "journal ACP saturé")
    );
}

#[test]
fn expired_delivery_is_rejected_before_it_reaches_the_prompt_queue() {
    let mut message = message("expired");
    message.deadline_at = Some(0);
    assert!(message_expired(&message));
}

#[test]
fn queued_message_is_purged_by_id_without_reordering_others() {
    let queue = queue();
    enqueue(&queue, 3, message("first"));
    enqueue(&queue, 3, message("cancel"));
    enqueue(&queue, 3, message("last"));
    let (state, _) = &*queue;
    let mut state = state.lock().unwrap();
    let index = state
        .messages
        .iter()
        .position(|message| message.id == "cancel")
        .unwrap();
    assert_eq!(state.messages.remove(index).unwrap().id, "cancel");
    assert_eq!(
        state
            .messages
            .iter()
            .map(|message| message.id.as_str())
            .collect::<Vec<_>>(),
        vec!["first", "last"]
    );
}

#[test]
fn taille_evenement_bornee_et_message_terminal_preserve() {
    // La file ne réserve pas un BridgetMessage complet pour chaque delta.
    // Remettre le message inline fait dépasser cette borne structurelle.
    assert!(std::mem::size_of::<AcpEvent>() <= 8 * std::mem::size_of::<usize>());
    let original = message("terminal-boxed");
    let expected = serde_json::to_vec(&original).unwrap();
    let event = finish_turn(
        original,
        "réponse".to_string(),
        Vec::new(),
        Ok(json!({"stopReason":"end_turn"})),
    );
    let ManagedEventKind::TurnFinished {
        message,
        response,
        terminal,
    } = managed_kind(event)
    else {
        panic!("fin de tour attendue");
    };
    assert_eq!(serde_json::to_vec(&message).unwrap(), expected);
    assert_eq!(response, "réponse");
    assert!(matches!(terminal, ManagedTerminal::Completed));
}

#[test]
fn turn_normal_empty_and_error_have_distinct_events() {
    match finish_turn(
        message("normal"),
        "réponse".to_string(),
        Vec::new(),
        Ok(json!({"stopReason":"end_turn"})),
    ) {
        AcpEvent::TurnFinished {
            response,
            stop_reason,
            ..
        } => {
            assert_eq!(response, "réponse");
            assert_eq!(stop_reason, "end_turn");
        }
        _ => panic!("tour normal attendu"),
    }
    match finish_turn(
        message("empty"),
        String::new(),
        Vec::new(),
        Ok(json!({"stopReason":"end_turn"})),
    ) {
        AcpEvent::TurnFinished { response, .. } => assert!(response.is_empty()),
        _ => panic!("tour vide attendu"),
    }
    match finish_turn(
        message("error"),
        String::new(),
        Vec::new(),
        Err(TransportError::DeliveryFailed("refus".to_string())),
    ) {
        AcpEvent::DeliveryRejected { message_id, reason } => {
            assert_eq!(message_id, "error");
            assert!(reason.contains("refus"));
        }
        _ => panic!("refus attendu"),
    }
}

#[test]
fn terminal_banners_reject_successful_acp_turn_when_they_are_the_entire_response() {
    let finish = |response: &str, stop_reason| {
        managed_kind(finish_turn(
            message("verification"),
            response.to_string(),
            Vec::new(),
            Ok(json!({ "stopReason": stop_reason })),
        ))
    };
    for (banner, expected) in [
        ("\n⚠ Verification Required\n", VERIFICATION_REQUIRED),
        ("⚠\u{fe0f} Verification Required", VERIFICATION_REQUIRED),
        (
            "\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n",
            PROVIDER_NOT_FOUND,
        ),
        (
            "⚠ agent executor error: generating and executing: unknown model key MODEL_PLACEHOLDER_M532: model not found",
            PROVIDER_MODEL_NOT_FOUND,
        ),
        (
            "⚠\u{fe0f} agent executor error: generating and executing: unknown model key provider-model.42: model not found",
            PROVIDER_MODEL_NOT_FOUND,
        ),
    ] {
        assert!(matches!(
            finish(banner, "end_turn"),
            ManagedEventKind::DeliveryRejected { message_id, reason }
                if message_id == "verification" && reason == expected
        ));
    }
    for report in [
        "Verification Required",
        "Le message est « ⚠ Verification Required ».",
        "⚠ Verification Required\n\nLa revue est terminée.",
        "```\n⚠ Verification Required\n```",
        "NOT_FOUND (code 404): Requested entity was not found.",
        "⚠ NOT_FOUND (code 404): Requested entity was not found.\n\nCe cas est couvert.",
        "Le message est « ⚠ NOT_FOUND (code 404): Requested entity was not found. ».",
        "⚠ agent executor error: generating and executing: unknown model key MODEL_PLACEHOLDER_M532: model not found\n\nCas couvert.",
        "⚠ agent executor error: generating and executing: unknown model key : model not found",
        "⚠ agent executor error: generating and executing: unknown model key clé citée: model not found",
    ] {
        assert!(matches!(
            finish(report, "end_turn"),
            ManagedEventKind::TurnFinished {
                terminal: ManagedTerminal::Completed,
                ..
            }
        ));
    }
    assert!(matches!(
        finish("⚠ Verification Required", "cancelled"),
        ManagedEventKind::TurnFinished {
            terminal: ManagedTerminal::Cancelled,
            ..
        }
    ));
}

#[test]
fn shutdown_is_idempotent_before_a_process_is_spawned() {
    let alive = AtomicBool::new(true);
    assert!(alive.swap(false, Ordering::SeqCst));
    assert!(!alive.swap(false, Ordering::SeqCst));
}

#[test]
fn false_adapter_exercises_stdio_reader_writer_and_prompt() {
    let script = r#"
read request
echo '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}'
read request
echo '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"fixture-session"}}'
read request
echo '{"jsonrpc":"2.0","id":"permission-1","method":"session/request_permission","params":{"sessionId":"fixture-session","options":[{"optionId":"allow-1","kind":"allow_once"},{"optionId":"reject-1","kind":"reject_once"}]}}'
read permission
echo '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"fixture-session","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"réponse"}}}}'
echo '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn"}}'
"#;
    let mut transport = AcpTransport::spawn(AcpOptions {
        command: "sh".to_string(),
        args: vec!["-c".to_string(), script.to_string()],
        queue_capacity: 2,
        permissions: "allow".to_string(),
        notify_timeout_secs: 1,
        provider_observation: None,
    })
    .unwrap();
    let message = message("fixture-message");
    transport.deliver(&message).unwrap();
    for _ in 0..20 {
        thread::sleep(Duration::from_millis(10));
        let events = transport.drain_events();
        if events.iter().any(|event| matches!(event, AcpEvent::TurnFinished { response, stop_reason, .. } if response == "réponse" && stop_reason == "end_turn")) {
                return;
            }
    }
    panic!("le faux adaptateur n'a pas terminé le tour");
}

#[test]
fn anomalie_acp_ne_ferme_le_tour_qu_apres_un_terminal_atteste() {
    let root = std::env::temp_dir().join(format!(
        "bridget-acp-terminalite-{}-{}",
        std::process::id(),
        SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let release = root.join("release-terminal");
    std::fs::create_dir_all(&root).unwrap();
    let script = r#"
read request
echo '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}'
read request
echo '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"fixture-session"}}'
read request
echo '{"jsonrpc":"2.0","method":"vendor/future","params":{"future":true}}'
echo '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"fixture-session","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"le tour continue"}}}}'
while [ ! -f "__RELEASE_TERMINAL__" ]; do sleep 0.01; done
echo '{"jsonrpc":"2.0","id":3,"error":{"code":-32000,"message":"refus fournisseur"}}'
while read request; do :; done
"#
        .replace(
            "__RELEASE_TERMINAL__",
            &release.display().to_string(),
        );
    let mut transport = AcpTransport::spawn(AcpOptions {
        command: "sh".to_string(),
        args: vec!["-c".to_string(), script],
        queue_capacity: 1,
        permissions: "allow".to_string(),
        notify_timeout_secs: 5,
        provider_observation: None,
    })
    .unwrap();
    transport.enable_journal(&root, "acp-live").unwrap();
    transport.deliver(&message("message-live")).unwrap();

    let mut saw_protocol_error = false;
    let mut saw_continuation = false;
    for _ in 0..100 {
        thread::sleep(Duration::from_millis(10));
        for event in transport.drain_events() {
            saw_protocol_error |= matches!(
                event,
                AcpEvent::Error { ref detail }
                    if detail == "notification ACP inconnue: vendor/future"
            );
            saw_continuation |= matches!(
                event,
                AcpEvent::Update { ref detail } if detail == "le tour continue"
            );
        }
        if saw_protocol_error && saw_continuation {
            break;
        }
    }
    assert!(saw_protocol_error, "le faux ACP n'a pas émis son anomalie");
    assert!(saw_continuation, "le faux ACP n'a pas poursuivi le prompt");
    assert!(
        matches!(transport.state(), TurnState::InProgress { ref message_id, .. } if message_id == "message-live"),
        "l'anomalie protocole ne doit pas terminer le tour"
    );

    let read_events = || {
        let mut events = std::fs::read_dir(root.join("acp-live"))
            .unwrap()
            .filter_map(Result::ok)
            .flat_map(|entry| crate::journal::valid_events(&entry.path()))
            .collect::<Vec<_>>();
        events.sort_by_key(|event| event["seq"].as_u64());
        events
    };
    let before_terminal = (0..100)
        .find_map(|_| {
            let events = read_events();
            if events.iter().any(|event| event["event"] == "update") {
                Some(events)
            } else {
                thread::sleep(Duration::from_millis(10));
                None
            }
        })
        .expect("journal ACP non terminal non écrit");
    let protocol_error = before_terminal
        .iter()
        .find(|event| event["event"] == "error")
        .expect("anomalie ACP absente du journal");
    assert!(protocol_error["payload"].get("terminal_kind").is_none());
    assert!(
        before_terminal
            .iter()
            .any(|event| event["event"] == "update")
    );
    assert!(!before_terminal.iter().any(|event| {
        event["event"] == "turn_end"
            || event["payload"].get("terminal_kind") == Some(&json!("turn_failed"))
    }));

    std::fs::write(&release, b"go").unwrap();
    let mut rejected = false;
    for _ in 0..100 {
        thread::sleep(Duration::from_millis(10));
        rejected |= transport.drain_events().iter().any(
                |event| matches!(event, AcpEvent::DeliveryRejected { message_id, .. } if message_id == "message-live"),
            );
        if rejected {
            break;
        }
    }
    assert!(rejected, "le vrai terminal du faux ACP n'a pas été observé");
    transport.shutdown();
    let after_terminal = read_events();
    let correlated_errors = after_terminal
        .iter()
        .filter(|event| event["event"] == "error" && event["message_id"] == "message-live")
        .collect::<Vec<_>>();
    let terminal_kind = correlated_errors
        .last()
        .and_then(|event| event["payload"].get("terminal_kind"))
        .cloned();
    let _ = std::fs::remove_dir_all(&root);
    assert_eq!(correlated_errors.len(), 2, "anomalie et terminal attendus");
    assert_eq!(terminal_kind, Some(json!("turn_failed")));
}

#[test]
fn raw_source_line_survives_unusual_spacing_and_unknown_notification() {
    let raw = r#" { "method" : "vendor/future" , "params" : { "future" : true } }"#;
    let script = format!(
        r#"
read request
echo '{{"jsonrpc":"2.0","id":1,"result":{{"protocolVersion":1}}}}'
read request
echo '{{"jsonrpc":"2.0","id":2,"result":{{"sessionId":"fixture-session"}}}}'
printf '%s\n' '{raw}'
while read request; do :; done
"#
    );
    let transport = AcpTransport::spawn(AcpOptions {
        command: "sh".to_string(),
        args: vec!["-c".to_string(), script],
        queue_capacity: 1,
        permissions: "allow".to_string(),
        notify_timeout_secs: 1,
        provider_observation: None,
    })
    .unwrap();

    for _ in 0..20 {
        thread::sleep(Duration::from_millis(10));
        let events = ManagedSession::drain_events(&transport);
        if let Some(event) = events.into_iter().find(|event| {
                matches!(event.kind, ManagedEventKind::Error { ref detail } if detail == "notification ACP inconnue: vendor/future")
            }) {
                assert_eq!(event.source, ManagedEventSource::Acp);
                assert_eq!(event.origin, crate::managed_session::ManagedEventOrigin::SourceLine);
                assert_eq!(event.raw, raw.as_bytes());
                return;
            }
    }
    panic!("la notification source inconnue n'a pas traversé la frontière");
}

fn observation_case(view_count: usize, root: &std::path::Path) -> Vec<Duration> {
    const TURNS: usize = 200;
    let script = r#"
read request
echo '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}'
read request
echo '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"fixture-session"}}'
id=3
while read request; do
  printf '{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"end_turn"}}\n' "$id"
  id=$((id + 1))
done
"#;
    let mut transport = AcpTransport::spawn(AcpOptions {
        command: "sh".to_string(),
        args: vec!["-c".to_string(), script.to_string()],
        queue_capacity: 1,
        permissions: "allow".to_string(),
        notify_timeout_secs: 1,
        provider_observation: None,
    })
    .unwrap();
    transport.enable_journal(root, "codex-bench").unwrap();
    let views = (0..view_count)
        .map(|_| Arc::new(Mutex::new(Vec::<Vec<u8>>::new())))
        .collect::<Vec<_>>();
    for turn in 0..TURNS {
        let message = BridgetMessage::new("humain", "codex-bench", format!("tour-{turn}"));
        transport.deliver(&message).unwrap();
        let deadline = Instant::now() + Duration::from_secs(2);
        loop {
            let finished = transport.drain_events().into_iter().any(|event| {
                    matches!(event, AcpEvent::TurnFinished { message: done, .. } if done.id == message.id)
                });
            if finished {
                // Deux vues attach simulées consomment la même projection
                // sans jamais entrer dans le thread d'append JSONL.
                let projection = format!("{}:{}", message.id, message.body).into_bytes();
                for view in &views {
                    view.lock().unwrap().push(projection.clone());
                }
                break;
            }
            assert!(Instant::now() < deadline, "tour déterministe non terminé");
            thread::sleep(Duration::from_millis(1));
        }
    }
    let journal = transport
        .journal
        .lock()
        .unwrap()
        .clone()
        .expect("journal activé");
    journal.stop();
    let latencies = journal.take_append_latencies();
    transport.shutdown();
    assert!(views.iter().all(|view| view.lock().unwrap().len() == TURNS));
    latencies
}

fn p95(samples: &[Duration]) -> Duration {
    let mut ordered = samples.to_vec();
    ordered.sort_unstable();
    ordered[(ordered.len() * 95).div_ceil(100).saturating_sub(1)]
}

#[test]
#[ignore = "remplacé par le banc SC-005 à vues attach réelles"]
fn sc005_deux_vues_ne_degradent_pas_le_p95_d_append_de_plus_de_cinq_pourcent() {
    const TURNS: usize = 200;
    let root = std::env::temp_dir().join(format!(
        "bridget-sc005-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let baseline = observation_case(0, &root.join("zero"));
    let observed = observation_case(2, &root.join("two"));
    assert!(
        baseline.len() >= TURNS && observed.len() >= TURNS,
        "append instrumentés insuffisants : 0 vue={}, 2 vues={}",
        baseline.len(),
        observed.len()
    );
    let baseline_p95 = p95(&baseline);
    let observed_p95 = p95(&observed);
    eprintln!(
        "SC-005 append p95: 0 vue={baseline_p95:?} ({} échantillons), 2 vues={observed_p95:?} ({} échantillons)",
        baseline.len(),
        observed.len(),
    );
    assert!(
        observed_p95.as_nanos() * 100 < baseline_p95.as_nanos() * 105,
        "p95 append 2 vues={observed_p95:?}, 0 vue={baseline_p95:?}"
    );
    let _ = std::fs::remove_dir_all(root);
}

// Après le flush, le lecteur peut observer la réponse du faux adaptateur
// avant que le fil d'écriture ait signalé l'envoi. Exiger les deux preuves.
fn assert_prompt_observed(events: &mpsc::Receiver<AcpEvent>, id: &str, marker: &str) {
    let receive = || {
        events
            .recv_timeout(Duration::from_secs(2))
            .expect("événement ACP attendu")
    };
    match (receive(), receive()) {
        (AcpEvent::PromptDispatched { message_id }, AcpEvent::Update { detail })
        | (AcpEvent::Update { detail }, AcpEvent::PromptDispatched { message_id }) => {
            assert_eq!(message_id, id);
            assert_eq!(detail, marker);
        }
        pair => panic!("envoi et lecture du prompt attendus pour {id}, reçu {pair:?}"),
    }
}

#[test]
fn prompt_dispatched_suit_le_flush_et_le_faux_adaptateur_lit_la_frame() {
    let script = r#"
read initialize
echo '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}'
read session
echo '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"fixture-session"}}'
read prompt
echo '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"fixture-session","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"prompt-lu"}}}}'
echo '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn"}}'
"#;
    let (observer, observed_events) = mpsc::channel();
    let mut transport = AcpTransport::spawn_with_clock_and_cancel_grace(
        AcpOptions {
            command: "sh".to_string(),
            args: vec!["-c".to_string(), script.to_string()],
            queue_capacity: 1,
            permissions: "allow".to_string(),
            notify_timeout_secs: 1,
            provider_observation: None,
        },
        Arc::new(SystemTime::now),
        CANCEL_GRACE,
        CANCEL_POLL,
        Some(observer),
    )
    .unwrap();
    transport.deliver(&message("prompt-dispatched")).unwrap();
    assert_prompt_observed(&observed_events, "prompt-dispatched", "prompt-lu");
}

#[test]
fn echec_avant_flush_n_emet_pas_prompt_dispatched() {
    let root = std::env::temp_dir().join(format!(
        "bridget-acp-flush-before-dispatch-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&root);
    std::fs::create_dir_all(&root).unwrap();
    let stdin_closed = root.join("stdin-closed");
    let script = r#"
read initialize
echo '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}'
read session
exec 0<&-
touch "__BRIDGET_STDIN_CLOSED__"
echo '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"fixture-session"}}'
sleep 30
"#
    .replace(
        "__BRIDGET_STDIN_CLOSED__",
        &stdin_closed.display().to_string(),
    );
    let (observer, observed_events) = mpsc::channel();
    let mut transport = AcpTransport::spawn_with_clock_and_cancel_grace(
        AcpOptions {
            command: "sh".to_string(),
            args: vec!["-c".to_string(), script],
            queue_capacity: 1,
            permissions: "allow".to_string(),
            notify_timeout_secs: 1,
            provider_observation: None,
        },
        Arc::new(SystemTime::now),
        CANCEL_GRACE,
        CANCEL_POLL,
        Some(observer),
    )
    .unwrap();
    // La réponse session/new n'est écrite par l'adaptateur qu'après la
    // fermeture de stdin et ce jalon. spawn() est donc une barrière : le
    // prompt ne peut pas être tenté contre un lecteur encore ouvert.
    assert!(
        stdin_closed.exists(),
        "le jalon de fermeture stdin est absent"
    );
    transport.deliver(&message("flush-failed")).unwrap();
    match observed_events.recv_timeout(Duration::from_secs(2)) {
        Ok(AcpEvent::DeliveryRejected { message_id, .. }) => {
            assert_eq!(message_id, "flush-failed")
        }
        Ok(AcpEvent::PromptDispatched { .. }) => {
            panic!("un échec avant flush ne peut pas être acquitté")
        }
        Ok(other) => panic!("issue ACP inattendue: {other:?}"),
        Err(error) => panic!("échec de flush non observé: {error}"),
    }
    drop(transport);
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn enabled_journal_records_a_complete_transport_turn() {
    let script = r#"
read request
echo '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}'
read request
echo '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"fixture-session"}}'
read request
echo '{"jsonrpc":"2.0","id":"permission-1","method":"session/request_permission","params":{"sessionId":"fixture-session","options":[{"optionId":"allow-1","kind":"allow_once"},{"optionId":"reject-1","kind":"reject_once"}]}}'
read permission
echo '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"fixture-session","update":{"sessionUpdate":"tool_call","toolCallId":"tool-1","title":"Read src/main.rs","name":"read_file","kind":"read","content":{"type":"text","text":"lecture"}}}}'
echo '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"fixture-session","update":{"sessionUpdate":"tool_call_update","toolCallId":"tool-1","content":{"type":"text","text":"analyse"}}}}'
echo '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"fixture-session","update":{"sessionUpdate":"tool_call_update","toolCallId":"tool-1","content":{"type":"text","text":"terminé"}}}}'
echo '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"fixture-session","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"réponse"}}}}'
echo '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn"}}'
"#;
    let root = std::env::temp_dir().join(format!("bridget-acp-journal-{}", std::process::id()));
    let mut transport = AcpTransport::spawn(AcpOptions {
        command: "sh".to_string(),
        args: vec!["-c".to_string(), script.to_string()],
        queue_capacity: 2,
        permissions: "allow".to_string(),
        notify_timeout_secs: 1,
        provider_observation: None,
    })
    .unwrap();
    transport.enable_journal(&root, "codex-1").unwrap();
    transport.deliver(&message("journal-message")).unwrap();
    for _ in 0..30 {
        thread::sleep(Duration::from_millis(10));
        if transport
            .drain_events()
            .iter()
            .any(|event| matches!(event, AcpEvent::TurnFinished { .. }))
        {
            transport.shutdown();
            let path = std::fs::read_dir(root.join("codex-1"))
                .unwrap()
                .next()
                .unwrap()
                .unwrap()
                .path();
            let events = crate::journal::valid_events(&path)
                .into_iter()
                .map(|mut event| {
                    event.as_object_mut().unwrap().remove("seq");
                    event.as_object_mut().unwrap().remove("ts");
                    event
                })
                .collect::<Vec<_>>();
            assert!(events.contains(&json!({
                "v": 1, "session_id": "fixture-session", "event": "turn_start",
                "message_id": "journal-message",
                "payload": {"from":"alice", "reply":false, "body":"journal-message"}
            })));
            assert!(events.contains(&json!({
                "v": 1, "session_id": "fixture-session", "event": "update",
                "message_id": "journal-message",
                "payload": {"kind":"text", "content":"réponse"}
            })));
            assert!(events.contains(&json!({
                "v": 1, "session_id": "fixture-session", "event": "update",
                "message_id": "journal-message",
                "payload": {
                    "kind":"tool", "text":"Read src/main.rs", "detail":"lecture",
                    "tool_call_id":"tool-1", "tool":"Read src/main.rs",
                    "title":"Read src/main.rs", "name":"read_file",
                    "tool_kind":"read", "summary":"lecture"
                }
            })));
            for summary in ["analyse", "terminé"] {
                assert!(
                    events.contains(&json!({
                        "v": 1, "session_id": "fixture-session", "event": "update",
                        "message_id": "journal-message",
                        "payload": {
                            "kind":"tool", "text":"Read src/main.rs", "detail":summary,
                            "tool_call_id":"tool-1", "tool":"Read src/main.rs",
                            "title":"Read src/main.rs", "summary":summary
                        }
                    })),
                    "la mise à jour ACP {summary} doit porter le titre corrélé"
                );
            }
            assert!(events.contains(&json!({
                "v": 1, "session_id": "fixture-session", "event": "permission",
                "message_id": "journal-message",
                "payload": {
                    "tool":"inconnu",
                    "options":[
                        {"optionId":"allow-1","kind":"allow_once"},
                        {"optionId":"reject-1","kind":"reject_once"}
                    ],
                    "decision":{"outcome":"selected","option_id":"allow-1"}
                }
            })));
            assert!(
                events.contains(&json!({
                    "v": 1, "session_id": "fixture-session", "event": "reasoning",
                    "message_id": "journal-message",
                    "payload": {"available": false}
                })),
                "sans thought_chunk : ligne terminale available:false"
            );
            let reasoning_lines: Vec<_> = events
                .iter()
                .filter(|event| event["event"] == "reasoning")
                .collect();
            assert_eq!(
                reasoning_lines.len(),
                1,
                "exactement un event=reasoning terminal par tour, got {reasoning_lines:?}"
            );
            assert!(events.contains(&json!({
                "v": 1, "session_id": "fixture-session", "event": "turn_end",
                "message_id": "journal-message",
                "payload": {"stop_reason":"end_turn"}
            })));
            // L'EOF peut être lu juste avant ou juste après le résultat
            // terminal du tour : le journal conserve alors, de façon
            // légitime, le message courant ou aucun message corrélé.
            assert!(events.iter().any(|event| {
                event["event"] == "error"
                    && match event.get("message_id") {
                        None => true,
                        Some(serde_json::Value::String(id)) => id == "journal-message",
                        _ => false,
                    }
            }));
            std::fs::remove_dir_all(root).unwrap();
            return;
        }
    }
    panic!("le tour journalisé n'a pas terminé");
}

#[test]
fn false_adapter_handles_permission_during_a_prompt() {
    let script = r#"
read request
echo '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}'
read request
echo '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"fixture-session"}}'
read request
echo '{"jsonrpc":"2.0","id":"permission-1","method":"session/request_permission","params":{"sessionId":"fixture-session","options":[{"optionId":"allow-1","kind":"allow_once"}]}}'
read permission
echo '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn"}}'
"#;
    let mut transport = AcpTransport::spawn(AcpOptions {
        command: "sh".to_string(),
        args: vec!["-c".to_string(), script.to_string()],
        queue_capacity: 2,
        permissions: "allow".to_string(),
        notify_timeout_secs: 1,
        provider_observation: None,
    })
    .unwrap();
    transport.deliver(&message("permission-message")).unwrap();
    for _ in 0..20 {
        thread::sleep(Duration::from_millis(10));
        if transport
            .drain_events()
            .iter()
            .any(|event| matches!(event, AcpEvent::TurnFinished { .. }))
        {
            return;
        }
    }
    panic!("la permission pendant le prompt n'a pas été traitée");
}

#[test]
fn false_adapter_asserts_the_raw_official_permission_envelope() {
    let script = r#"
read request
echo '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}'
read request
echo '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"fixture-session"}}'
read request
echo '{"jsonrpc":"2.0","id":"permission-1","method":"session/request_permission","params":{"sessionId":"fixture-session","options":[{"optionId":"allow-1","kind":"allow_once"}]}}'
read permission
case "$permission" in
  *'"result":{"outcome":{"optionId":"allow-1","outcome":"selected"}}'*)
    echo '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn"}}' ;;
  *) exit 12 ;;
esac
"#;
    let mut transport = AcpTransport::spawn(AcpOptions {
        command: "sh".to_string(),
        args: vec!["-c".to_string(), script.to_string()],
        queue_capacity: 2,
        permissions: "allow".to_string(),
        notify_timeout_secs: 1,
        provider_observation: None,
    })
    .unwrap();
    transport.deliver(&message("permission-raw")).unwrap();
    for _ in 0..30 {
        thread::sleep(Duration::from_millis(10));
        if transport
            .drain_events()
            .iter()
            .any(|event| matches!(event, AcpEvent::TurnFinished { .. }))
        {
            return;
        }
    }
    panic!("l'enveloppe brute de permission officielle n'a pas été acceptée");
}

#[test]
fn foreign_session_update_is_ignored_and_diagnosed() {
    let script = r#"
read request
echo '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}'
read request
echo '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"fixture-session"}}'
read request
echo '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"foreign-session","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"interdit"}}}}'
echo '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn"}}'
"#;
    let mut transport = AcpTransport::spawn(AcpOptions {
        command: "sh".to_string(),
        args: vec!["-c".to_string(), script.to_string()],
        queue_capacity: 2,
        permissions: "allow".to_string(),
        notify_timeout_secs: 1,
        provider_observation: None,
    })
    .unwrap();
    transport.deliver(&message("foreign-update")).unwrap();
    for _ in 0..30 {
        thread::sleep(Duration::from_millis(10));
        let events = transport.drain_events();
        if events.iter().any(
            |event| matches!(event, AcpEvent::TurnFinished { response, .. } if response.is_empty()),
        ) {
            assert!(events.iter().any(|event| matches!(event, AcpEvent::Error { detail } if detail.contains("session étrangère"))));
            return;
        }
    }
    panic!("l'update de session étrangère n'a pas été diagnostiquée");
}

/// Le même verrou protège le retrait FIFO et le passage file -> actif.
#[test]
fn guidance156_acp_cancel_queued_atomique() {
    let script = r#"
read request
echo '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}'
read request
echo '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"fixture-session"}}'
read first_prompt
read cancel
echo '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"cancelled"}}'
cat >/dev/null
"#;
    let mut transport = AcpTransport::spawn(AcpOptions {
        command: "sh".into(),
        args: vec!["-c".into(), script.into()],
        queue_capacity: 4,
        permissions: "allow".into(),
        notify_timeout_secs: 30,
        provider_observation: None,
    })
    .unwrap();
    transport.deliver(&message("active")).unwrap();
    let deadline = Instant::now() + Duration::from_secs(2);
    while !transport.drain_events().iter().any(|event| {
        matches!(
            event, AcpEvent::PromptDispatched { message_id } if message_id == "active"
        )
    }) {
        assert!(Instant::now() < deadline, "prompt actif non écrit");
        thread::sleep(Duration::from_millis(5));
    }
    for id in ["first", "remove", "race", "last"] {
        transport.deliver(&message(id)).unwrap();
    }
    assert!(!ManagedSession::cancel_queued(
        &transport,
        "active",
        "file seulement"
    ));
    assert!(ManagedSession::cancel_queued(
        &transport,
        "remove",
        "file seulement"
    ));
    assert!(!ManagedSession::cancel_queued(
        &transport,
        "absent",
        "file seulement"
    ));
    let rejected = transport.drain_events();
    assert!(
        matches!(rejected.as_slice(), [AcpEvent::DeliveryRejected { message_id, reason }]
            if message_id == "remove" && reason == "file seulement")
    );

    let (lock, _) = &*transport.queue;
    let mut queue = lock.lock().unwrap();
    let original_active = queue.active.take().expect("tour actif");
    assert!(!original_active.cancelled.load(Ordering::SeqCst));
    assert_eq!(
        queue
            .messages
            .iter()
            .map(|m| m.id.as_str())
            .collect::<Vec<_>>(),
        vec!["first", "race", "last"]
    );
    let (cancellation, cancelled_rx) = mpsc::channel();
    let cancelled = Arc::new(AtomicBool::new(false));
    // Le worker peut gagner le verrou et rendre la remise active avant
    // cancel_queued. Le retrait doit alors refuser sans envoyer cancel.
    thread::scope(|scope| {
        let (entered_tx, entered_rx) = mpsc::channel();
        let session = &transport;
        let attempt = scope.spawn(move || {
            entered_tx.send(()).unwrap();
            ManagedSession::cancel_queued(session, "race", "file seulement")
        });
        entered_rx.recv_timeout(Duration::from_secs(1)).unwrap();
        let index = queue.messages.iter().position(|m| m.id == "race").unwrap();
        let promoted = queue.messages.remove(index).unwrap();
        queue.active = Some(ActiveTurn {
            message_id: promoted.id,
            cancellation,
            cancelled: cancelled.clone(),
            frame_observed: Arc::new(AtomicBool::new(false)),
        });
        drop(queue);
        assert!(
            !attempt.join().unwrap(),
            "une remise devenue active ne doit pas être annulée"
        );
    });
    assert!(!cancelled.load(Ordering::SeqCst));
    assert!(matches!(
        cancelled_rx.try_recv(),
        Err(mpsc::TryRecvError::Empty)
    ));
    let mut queue = lock.lock().unwrap();
    assert_eq!(queue.active.as_ref().unwrap().message_id, "race");
    assert_eq!(
        queue
            .messages
            .iter()
            .map(|m| m.id.as_str())
            .collect::<Vec<_>>(),
        vec!["first", "last"]
    );
    queue.active = Some(original_active);
    drop(queue);
    for id in ["first", "last"] {
        assert!(ManagedSession::cancel_queued(&transport, id, "fin fixture"));
    }
    assert!(transport.cancel_delivery("active", "fin fixture"));
    transport.shutdown();
}

#[test]
fn cancelled_turn_waits_for_adapter_before_the_next_prompt() {
    let script = r#"
read request
echo '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}'
read request
echo '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"fixture-session"}}'
read first_prompt
read cancel
echo '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"cancelled"}}'
read second_prompt
echo '{"jsonrpc":"2.0","id":4,"result":{"stopReason":"end_turn"}}'
"#;
    let mut transport = AcpTransport::spawn(AcpOptions {
        command: "sh".to_string(),
        args: vec!["-c".to_string(), script.to_string()],
        queue_capacity: 2,
        permissions: "allow".to_string(),
        notify_timeout_secs: 1,
        provider_observation: None,
    })
    .unwrap();
    transport.deliver(&message("cancelled")).unwrap();
    transport.deliver(&message("next")).unwrap();
    for _ in 0..30 {
        thread::sleep(Duration::from_millis(10));
        if matches!(transport.state(), TurnState::InProgress { ref message_id, .. } if message_id == "cancelled")
        {
            break;
        }
    }
    assert!(transport.cancel_delivery("cancelled", "annulation daemon"));
    let mut rejected = false;
    let mut next_finished = false;
    for _ in 0..60 {
        thread::sleep(Duration::from_millis(10));
        for event in transport.drain_events() {
            rejected |= matches!(event, AcpEvent::DeliveryRejected { ref message_id, .. } if message_id == "cancelled");
            next_finished |=
                matches!(event, AcpEvent::TurnFinished { message, .. } if message.id == "next");
        }
        if rejected && next_finished {
            return;
        }
    }
    panic!("le tour annulé a empêché ou contaminé le prompt suivant");
}

#[test]
fn message_humain_actif_interrompt_le_tour_acp_et_garde_fifo() {
    let script = r#"
read request
echo '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}'
read request
echo '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"fixture-session"}}'
read first_prompt
read cancel
echo '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"cancelled"}}'
read human_prompt
echo '{"jsonrpc":"2.0","id":4,"result":{"stopReason":"end_turn"}}'
read system_prompt
echo '{"jsonrpc":"2.0","id":5,"result":{"stopReason":"end_turn"}}'
"#;
    let mut transport = AcpTransport::spawn(AcpOptions {
        command: "sh".to_string(),
        args: vec!["-c".to_string(), script.to_string()],
        queue_capacity: 3,
        permissions: "allow".to_string(),
        notify_timeout_secs: 1,
        provider_observation: None,
    })
    .unwrap();
    transport.deliver(&message("acp-actif")).unwrap();
    let start_deadline = Instant::now() + Duration::from_secs(2);
    while !transport.is_busy() && Instant::now() < start_deadline {
        thread::sleep(Duration::from_millis(10));
    }
    assert!(transport.is_busy(), "le tour ACP initial doit être actif");

    let mut human = message("acp-humain");
    human.from = "superviseur".to_string();
    human.origin = Some(MessageOrigin::Human);
    transport.deliver(&human).unwrap();
    transport.deliver(&message("acp-systeme")).unwrap();

    let deadline = Instant::now() + Duration::from_secs(3);
    let mut active_rejected = false;
    let mut completed = Vec::new();
    while Instant::now() < deadline {
        for event in transport.drain_events() {
            match event {
                AcpEvent::DeliveryRejected { message_id, .. } if message_id == "acp-actif" => {
                    active_rejected = true;
                }
                AcpEvent::TurnFinished { message, .. } => completed.push(message.id),
                _ => {}
            }
        }
        if active_rejected && completed == vec!["acp-humain".to_string(), "acp-systeme".to_string()]
        {
            return;
        }
        thread::sleep(Duration::from_millis(10));
    }
    panic!(
        "le message humain devait interrompre seulement le tour actif et rester avant le système, annulé={active_rejected}, terminés={completed:?}"
    );
}

#[test]
fn active_reply_deadline_uses_cancel_grace_then_drains_queue() {
    let script = r#"
read request
echo '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}'
read request
echo '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"fixture-session"}}'
read prompt
echo '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"fixture-session","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"prompt-observe"}}}}'
read -r cancel
case "$cancel" in *'"method":"session/cancel"'*) ;; *) exit 1 ;; esac
echo '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"fixture-session","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"cancel-observe"}}}}'
read -r next_request
"#;
    let now = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .unwrap()
        .as_secs();
    let observed_now = Arc::new(AtomicU64::new(now));
    let clock_now = observed_now.clone();
    let clock: Clock = Arc::new(move || {
        SystemTime::UNIX_EPOCH + Duration::from_secs(clock_now.load(Ordering::SeqCst))
    });
    let (observer, observed_events) = mpsc::channel();
    let mut transport = AcpTransport::spawn_with_clock_and_cancel_grace(
        AcpOptions {
            command: "sh".to_string(),
            args: vec!["-c".to_string(), script.to_string()],
            queue_capacity: 2,
            permissions: "allow".to_string(),
            notify_timeout_secs: 1,
            provider_observation: None,
        },
        clock,
        Duration::from_millis(100),
        Duration::from_millis(10),
        Some(observer),
    )
    .unwrap();
    let mut active = message("deadline-active");
    active.reply = true;
    active.deadline_at = Some(now + 1);
    transport.deliver(&active).unwrap();
    transport.deliver(&message("deadline-queued")).unwrap();
    assert_prompt_observed(&observed_events, "deadline-active", "prompt-observe");
    // Le canal de test voit la ligne avant son traitement. Attendre la publication
    // de la réponse par le transport avant de faire avancer l'horloge simulée.
    let deadline = Instant::now() + Duration::from_secs(2);
    while !transport
        .drain_events()
        .iter()
        .any(|event| matches!(event, AcpEvent::Update { detail } if detail == "prompt-observe"))
    {
        assert!(Instant::now() < deadline, "réponse ACP non prise en compte");
        thread::sleep(Duration::from_millis(1));
    }
    observed_now.store(now + 1, Ordering::SeqCst);
    assert!(
        matches!(
            observed_events.recv_timeout(Duration::from_secs(2)),
            Ok(AcpEvent::Update { detail }) if detail == "cancel-observe"
        ),
        "le faux adaptateur n'a pas observé session/cancel avant la grâce"
    );
    assert!(
        matches!(
            observed_events.recv_timeout(Duration::from_secs(2)),
            Ok(AcpEvent::DeliveryRejected { message_id, reason })
                if message_id == "deadline-active"
                    && reason.contains("timeout ACP pour session/prompt")
                    && !reason.contains("provider_output_unobserved")
        ),
        "l'échéance injectée après une activité ACP observée ne doit pas marquer provider_output_unobserved"
    );
    let terminal_events = transport.drain_events();
    assert!(
        terminal_events.iter().any(|event| matches!(
            event,
            AcpEvent::DeliveryRejected { message_id, .. } if message_id == "deadline-queued"
        )),
        "la file n'a pas été drainée après l'annulation forcée"
    );
}

#[test]
fn ignored_cancel_kills_transport_and_drains_the_queue() {
    let script = r#"
read request
echo '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}'
read request
echo '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"fixture-session"}}'
read prompt
read cancel
sleep 2
"#;
    let mut transport = AcpTransport::spawn(AcpOptions {
        command: "sh".to_string(),
        args: vec!["-c".to_string(), script.to_string()],
        queue_capacity: 2,
        permissions: "allow".to_string(),
        notify_timeout_secs: 1,
        provider_observation: None,
    })
    .unwrap();
    transport.deliver(&message("active")).unwrap();
    transport.deliver(&message("queued")).unwrap();
    for _ in 0..30 {
        thread::sleep(Duration::from_millis(10));
        if matches!(transport.state(), TurnState::InProgress { ref message_id, .. } if message_id == "active")
        {
            break;
        }
    }
    assert!(transport.cancel_delivery("active", "annulation daemon"));
    let deadline = Instant::now() + CANCEL_GRACE + Duration::from_secs(1);
    let mut active_rejected = false;
    let mut queued_rejected = false;
    loop {
        for event in transport.drain_events() {
            active_rejected |= matches!(
                event,
                AcpEvent::DeliveryRejected { ref message_id, .. } if message_id == "active"
            );
            queued_rejected |= matches!(
                event,
                AcpEvent::DeliveryRejected { ref message_id, .. } if message_id == "queued"
            );
        }
        if active_rejected && queued_rejected {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "l'arrêt ACP n'a pas publié tous ses rejets (active={active_rejected}, queued={queued_rejected})"
        );
        thread::sleep(Duration::from_millis(10));
    }
    assert!(!transport.is_alive());
}

#[test]
fn notification_timeout_uses_cancel_grace_then_forced_drain() {
    let script = r#"
read request
echo '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}'
read request
echo '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"fixture-session"}}'
read prompt
read cancel
sleep 2
"#;
    let mut transport = AcpTransport::spawn(AcpOptions {
        command: "sh".to_string(),
        args: vec!["-c".to_string(), script.to_string()],
        queue_capacity: 2,
        permissions: "allow".to_string(),
        notify_timeout_secs: 0,
        provider_observation: None,
    })
    .unwrap();
    transport.deliver(&message("timeout-active")).unwrap();
    transport.deliver(&message("timeout-queued")).unwrap();
    thread::sleep(CANCEL_GRACE + Duration::from_millis(100));
    assert!(!transport.is_alive());
    let events = transport.drain_events();
    assert!(events.iter().any(|event| matches!(event, AcpEvent::DeliveryRejected { message_id, reason } if message_id == "timeout-active" && reason.contains("timeout ACP pour session/prompt:provider_output_unobserved"))));
    assert!(events.iter().any(|event| matches!(event, AcpEvent::DeliveryRejected { message_id, .. } if message_id == "timeout-queued")));
}

/// ORACLE — un mandat reply=false (tous les mandats le service compagnon) honore
/// `deadline_at` absolu du daemon, PAS le notify_timeout figé au spawn.
/// Mutant : remettre `(!reply).then_some(notify_timeout)` exclusif → meurt.
/// Preuve d'abord qu'un tour normal aboutit (sinon projection vide).
#[test]
#[allow(non_snake_case)]
fn TEMOIN_deadline_daemon_sauve_un_tour_reply_false_malgre_notify_fige() {
    let root = std::env::temp_dir().join(format!(
        "bridget-acp-deadline-hot-{}-{}",
        std::process::id(),
        SystemTime::now()
            .duration_since(SystemTime::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let _ = std::fs::remove_dir_all(&root);
    std::fs::create_dir_all(&root).unwrap();

    // Tour normal : aboutit malgré notify_timeout=1 (complète avant 1 s).
    let script_ok = r#"
read request
echo '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}'
read request
echo '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"fixture-session"}}'
read prompt
echo '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn"}}'
"#;
    let mut transport_ok = AcpTransport::spawn(AcpOptions {
        command: "sh".to_string(),
        args: vec!["-c".to_string(), script_ok.to_string()],
        queue_capacity: 2,
        permissions: "allow".to_string(),
        notify_timeout_secs: 1,
        provider_observation: None,
    })
    .unwrap();
    transport_ok.enable_journal(&root, "ok").unwrap();
    let mut ok_msg = message("tour-normal");
    ok_msg.reply = false;
    transport_ok.deliver(&ok_msg).unwrap();
    let mut saw_ok = false;
    for _ in 0..50 {
        thread::sleep(Duration::from_millis(20));
        if transport_ok.drain_events().iter().any(|event| {
            matches!(
                event,
                AcpEvent::TurnFinished { message, .. } if message.id == "tour-normal"
            )
        }) {
            saw_ok = true;
            break;
        }
    }
    assert!(
        saw_ok,
        "contrôle positif : un tour court doit aboutir d'abord"
    );

    // Tour long : notify figé à 1 s, mais deadline_at (daemon) à +30 s.
    // Le faux ACP répond après 2 s → survit grâce au deadline daemon.
    let script_long = r#"
read request
echo '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}'
read request
echo '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"fixture-session"}}'
read prompt
sleep 2
echo '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn"}}'
"#;
    let now = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .unwrap()
        .as_secs();
    let mut transport_long = AcpTransport::spawn(AcpOptions {
        command: "sh".to_string(),
        args: vec!["-c".to_string(), script_long.to_string()],
        queue_capacity: 2,
        permissions: "allow".to_string(),
        notify_timeout_secs: 1,
        provider_observation: None,
    })
    .unwrap();
    transport_long.enable_journal(&root, "long").unwrap();
    let mut long_msg = message("tour-deadline-hot");
    long_msg.reply = false;
    long_msg.deadline_at = Some(now + 30);
    transport_long.deliver(&long_msg).unwrap();
    let mut saw_long = false;
    let mut saw_timeout = false;
    for _ in 0..200 {
        thread::sleep(Duration::from_millis(50));
        for event in transport_long.drain_events() {
            match event {
                AcpEvent::TurnFinished { message, .. } if message.id == "tour-deadline-hot" => {
                    saw_long = true;
                }
                AcpEvent::DeliveryRejected { message_id, reason }
                    if message_id == "tour-deadline-hot" && reason.contains("timeout ACP") =>
                {
                    saw_timeout = true;
                }
                _ => {}
            }
        }
        if saw_long || saw_timeout {
            break;
        }
    }
    assert!(
        saw_long && !saw_timeout,
        "deadline_at daemon doit sauver reply=false malgré notify_timeout=1 ; \
             finished={saw_long} timeout={saw_timeout}"
    );

    // Sans deadline_at, le même script tombe à 1 s — le signal est DIT.
    let mut transport_kill = AcpTransport::spawn(AcpOptions {
        command: "sh".to_string(),
        args: vec!["-c".to_string(), script_long.to_string()],
        queue_capacity: 2,
        permissions: "allow".to_string(),
        notify_timeout_secs: 1,
        provider_observation: None,
    })
    .unwrap();
    transport_kill.enable_journal(&root, "kill").unwrap();
    let mut kill_msg = message("tour-tue");
    kill_msg.reply = false;
    // pas de deadline_at → notify_timeout figé gagne
    transport_kill.deliver(&kill_msg).unwrap();
    let mut kill_reason = None;
    for _ in 0..80 {
        thread::sleep(Duration::from_millis(50));
        for event in transport_kill.drain_events() {
            if let AcpEvent::DeliveryRejected { message_id, reason } = event
                && message_id == "tour-tue"
            {
                kill_reason = Some(reason);
            }
        }
        if kill_reason.is_some() {
            break;
        }
    }
    let kill_reason = kill_reason.expect("sans deadline, le tour long doit être tué");
    assert!(
        kill_reason.contains("timeout ACP"),
        "signal d'échéance attendu, reçu {kill_reason}"
    );
    let kill_events = std::fs::read_dir(root.join("kill"))
        .unwrap()
        .filter_map(Result::ok)
        .flat_map(|entry| crate::journal::valid_events(&entry.path()))
        .collect::<Vec<_>>();
    let terminal = kill_events
        .iter()
        .find(|event| event["event"] == "error" && event["message_id"] == "tour-tue");
    assert!(
        terminal.is_some_and(|event| { event["payload"]["terminal_kind"] == json!("turn_failed") }),
        "un tour tué DOIT porter terminal_kind=turn_failed ; reçu {kill_events:?}"
    );
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn false_adapter_eof_rejects_an_active_turn() {
    let script = r#"
read request
echo '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}'
read request
echo '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"fixture-session"}}'
read request
exit 0
"#;
    let mut transport = AcpTransport::spawn(AcpOptions {
        command: "sh".to_string(),
        args: vec!["-c".to_string(), script.to_string()],
        queue_capacity: 2,
        permissions: "allow".to_string(),
        notify_timeout_secs: 1,
        provider_observation: None,
    })
    .unwrap();
    transport.deliver(&message("eof-message")).unwrap();
    transport.deliver(&message("eof-queued")).unwrap();
    for _ in 0..20 {
        thread::sleep(Duration::from_millis(10));
        let events = transport.drain_events();
        if events.iter().any(|event| matches!(event, AcpEvent::DeliveryRejected { message_id, reason } if message_id == "eof-message" && reason.contains("EOF ACP")))
                && events.iter().any(|event| matches!(event, AcpEvent::DeliveryRejected { message_id, reason } if message_id == "eof-queued" && reason.contains("EOF ACP"))) {
                return;
            }
    }
    panic!("EOF actif non propagé au tour");
}
#[test]
fn consigne_privee_preserve_le_corps_visible_du_message() {
    let mut message = message("profile-body");
    message.body = "Demande utilisateur visible.".to_string();
    let prompt =
        prompt_for_with_private_instructions(&message, Some("Privilégie les sources attestées."));

    assert!(prompt.contains("Privilégie les sources attestées."));
    assert!(prompt.ends_with(&message.body));
    assert!(prompt_for(&message).ends_with(&message.body));
    assert!(prompt_for(&message).contains(&message.id));
}

#[test]
fn spec133_acp_affiche_la_delegation_sans_session_native() {
    let mut message = message("delegated-acp");
    message.delegated_origin = Some(bridget_core::DelegatedOrigin {
        provider: "claude".into(),
        child_ref: "0123456789abcdef".into(),
    });
    let prompt = prompt_for(&message);
    assert!(prompt.contains("via sous-agent claude 0123456789abcdef"));
    assert!(prompt.contains("\"delegated_origin\""));
    assert!(!prompt.contains("session-native-secrete"));
}
#[test]
fn edit159_promote_transport_acp_enfile() {
    let script = r#"
read initialize
echo '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}'
read session
echo '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"fixture-session"}}'
read prompt
echo '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn"}}'
while read remaining; do :; done
"#;
    let mut transport = AcpTransport::spawn(AcpOptions {
        command: "sh".into(),
        args: vec!["-c".into(), script.into()],
        queue_capacity: 2,
        permissions: "allow".into(),
        notify_timeout_secs: 2,
        provider_observation: None,
    })
    .unwrap();
    let mut promoted = message("acp-promoted159");
    promoted.intent = Some(MessageIntent::SteerCurrent);
    promoted.references.push("steer-or-queue".into());
    transport.deliver(&promoted).unwrap();
    let deadline = Instant::now() + Duration::from_secs(3);
    let mut finished = false;
    while Instant::now() < deadline && !finished {
        for event in transport.drain_events() {
            assert!(
                !matches!(&event, AcpEvent::DeliveryRejected { message_id, .. } if message_id == "acp-promoted159")
            );
            finished |= matches!(&event, AcpEvent::TurnFinished { message, .. } if message.id == "acp-promoted159");
        }
        if !finished {
            thread::sleep(Duration::from_millis(10));
        }
    }
    transport.stop();
    assert!(
        finished,
        "ACP traite la promotion comme une remise FIFO ordinaire"
    );
}

#[test]
fn spec308_acp_session_config_sends_client_info_authenticate_mode_and_model() {
    let script = r#"
read initialize
echo "$initialize" | grep -q '"name":"zed"' || exit 11
echo '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}'
read auth
echo "$auth" | grep -q '"method":"authenticate"' || exit 12
echo "$auth" | grep -q '"methodId":"oauth-personal"' || exit 13
echo '{"jsonrpc":"2.0","id":2,"result":{}}'
read session
echo '{"jsonrpc":"2.0","id":3,"result":{"sessionId":"agy-session","configOptions":[{"id":"model","type":"select"},{"id":"thought","category":"thought_level","type":"select"}]}}'
read set_mode
echo "$set_mode" | grep -q '"method":"session/set_mode"' || exit 14
echo "$set_mode" | grep -q '"modeId":"yolo"' || exit 15
echo '{"jsonrpc":"2.0","id":4,"result":{}}'
read set_model
echo "$set_model" | grep -q '"method":"session/set_config_option"' || exit 16
echo "$set_model" | grep -q '"value":"gemini-4-neon-high"' || exit 17
echo '{"jsonrpc":"2.0","id":5,"result":{}}'
read set_effort
echo "$set_effort" | grep -q '"configId":"thought"' || exit 18
echo "$set_effort" | grep -q '"value":"high"' || exit 19
echo '{"jsonrpc":"2.0","id":6,"result":{}}'
while read remaining; do :; done
"#;
    let transport = AcpTransport::spawn_with_session_config(
        AcpOptions {
            command: "sh".into(),
            args: vec!["-c".into(), script.into()],
            queue_capacity: 2,
            permissions: "allow".into(),
            notify_timeout_secs: 2,
            provider_observation: None,
        },
        false,
        &[],
        Vec::new(),
        AcpSessionConfig {
            resume_session_id: None,
            client_info: Some(("zed".into(), "0.0.0".into())),
            auth_method_id: Some("oauth-personal".into()),
            session_mode: Some("yolo".into()),
            model: Some("gemini-4-neon-high".into()),
            effort: Some("high".into()),
        },
    )
    .unwrap();
    transport.shutdown();
}

#[test]
fn spec493_individual_quota_banner_is_recognized() {
    assert!(is_acp_quota_exhausted_banner(
        "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 97h48m18s."
    ));
}

#[test]
fn spec511_cursor_retriable_error_banner_is_rejected_not_normal_result() {
    let real_crash = "Je démarre la mission de capture GLB : lecture des consignes, du roadmap et des outils navigateur existants.\n\nError: RetriableError: [internal] read EADDRNOTAVAIL";
    let detected = acp_trailing_retriable_error_banner(real_crash);
    assert_eq!(
        detected.as_deref(),
        Some("Error: RetriableError: [internal] read EADDRNOTAVAIL")
    );
    let event = finish_turn(
        message("m-bb75f095"),
        real_crash.to_string(),
        Vec::new(),
        Ok(serde_json::json!({ "stopReason": "end_turn" })),
    );
    match event {
        AcpEvent::DeliveryRejected { message_id, reason } => {
            assert_eq!(message_id, "m-bb75f095");
            assert!(reason.starts_with("acp_retriable_error :"), "{reason}");
            assert!(reason.contains("EADDRNOTAVAIL"), "{reason}");
        }
        other => panic!("DeliveryRejected attendu, recu: {other:?}"),
    }

    // Aucun faux positif sur un compte rendu citant l'erreur ou suivi d'une conclusion.
    assert!(
        acp_trailing_retriable_error_banner(
            "J'ai vu le message « Error: RetriableError: [internal] read EADDRNOTAVAIL »."
        )
        .is_none()
    );
    assert!(acp_trailing_retriable_error_banner(
        "Erreur observee :\nError: RetriableError: [internal] read EADDRNOTAVAIL\nCorrectif applique et tests verts."
    ).is_none());
}

#[test]
fn spec489_provider_eof_reason_survives_mission_stop() {
    let script = r#"
read initialize
echo '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}'
read session
echo '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"s"}}'
read prompt
exit 0
"#;
    let mut transport = AcpTransport::spawn(AcpOptions {
        command: "sh".into(),
        args: vec!["-c".into(), script.into()],
        queue_capacity: 2,
        permissions: "allow".into(),
        notify_timeout_secs: 5,
        provider_observation: None,
    })
    .unwrap();
    transport.deliver(&message("msg-eof")).unwrap();
    let deadline = Instant::now() + Duration::from_secs(3);
    while Instant::now() < deadline && transport.alive.load(Ordering::SeqCst) {
        thread::sleep(Duration::from_millis(10));
    }
    let active = {
        let (queue, _) = &*transport.queue;
        let queue = queue.lock().recover_poison();
        assert!(queue.provider_eof, "fin de flux du programme enregistrée");
        queue.active.is_some()
    };
    if active {
        assert!(transport.cancel_delivery("msg-eof", "wrapper natif arrêté"));
    }
    let deadline = Instant::now() + Duration::from_secs(3);
    let mut reasons = Vec::new();
    while Instant::now() < deadline {
        for event in transport.drain_events() {
            if let AcpEvent::DeliveryRejected { reason, .. } = event {
                reasons.push(reason);
            }
        }
        if !reasons.is_empty() {
            break;
        }
        thread::sleep(Duration::from_millis(10));
    }
    transport.shutdown();
    assert!(
        reasons.iter().all(|r| !r.contains("wrapper natif arrêté")),
        "la cause réelle ne doit pas être masquée : {reasons:?}"
    );
}

#[test]
fn spec376_acp_model_refused_by_program_is_reported_as_model_not_accepted() {
    // agy 1.5.19 : un modèle absent du compte répond -32602 « Unknown model ID ».
    let script = r#"
read initialize
echo '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}'
read session
echo '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"agy-session","configOptions":[{"id":"model","type":"select"}]}}'
read set_model
echo '{"jsonrpc":"2.0","id":3,"error":{"code":-32602,"message":"Unknown model ID: gemini-4-neon-high"}}'
while read remaining; do :; done
"#;
    let error = AcpTransport::spawn_with_session_config(
        AcpOptions {
            command: "sh".into(),
            args: vec!["-c".into(), script.into()],
            queue_capacity: 2,
            permissions: "allow".into(),
            notify_timeout_secs: 2,
            provider_observation: None,
        },
        false,
        &[],
        Vec::new(),
        AcpSessionConfig {
            model: Some("gemini-4-neon-high".into()),
            ..AcpSessionConfig::default()
        },
    )
    .err()
    .expect("le refus du modèle doit faire échouer l'ouverture de session")
    .to_string();
    assert!(error.contains(MODEL_NOT_ACCEPTED), "{error}");
    assert!(error.contains("gemini-4-neon-high"), "{error}");
}

#[test]
fn spec452_acp_resolves_cursor_model_option_by_name_and_prefix_without_substituting_unknown() {
    // Cursor ACP 2026.12 expose `default[]` (name="Auto") et `composer-2.5[fast=true]` (name="composer-2.5").
    let cursor_options = r#"[{"id":"model","category":"model","type":"select","currentValue":"default[]","options":[{"value":"default[]","name":"Auto"},{"value":"composer-2.5[fast=true]","name":"composer-2.5"}]}]"#;
    let script_auto = format!(
        r#"
read initialize
echo '{{"jsonrpc":"2.0","id":1,"result":{{"protocolVersion":1}}}}'
read session
echo '{{"jsonrpc":"2.0","id":2,"result":{{"sessionId":"cursor-sess","configOptions":{cursor_options}}}}}'
read set_model
echo "$set_model" | grep -q '"value":"default\[\]"' || exit 21
echo '{{"jsonrpc":"2.0","id":3,"result":{{}}}}'
while read remaining; do :; done
"#
    );
    let t_auto = AcpTransport::spawn_with_session_config(
        AcpOptions {
            command: "sh".into(),
            args: vec!["-c".into(), script_auto],
            queue_capacity: 2,
            permissions: "allow".into(),
            notify_timeout_secs: 2,
            provider_observation: None,
        },
        false,
        &[],
        Vec::new(),
        AcpSessionConfig {
            model: Some("auto".into()),
            ..AcpSessionConfig::default()
        },
    )
    .expect("auto doit se resoudre en default[] sur Cursor ACP");
    t_auto.shutdown();

    let script_composer = format!(
        r#"
read initialize
echo '{{"jsonrpc":"2.0","id":1,"result":{{"protocolVersion":1}}}}'
read session
echo '{{"jsonrpc":"2.0","id":2,"result":{{"sessionId":"cursor-sess","configOptions":{cursor_options}}}}}'
read set_model
echo "$set_model" | grep -q '"value":"composer-2.5\[fast=true\]"' || exit 22
echo '{{"jsonrpc":"2.0","id":3,"result":{{}}}}'
while read remaining; do :; done
"#
    );
    let t_comp = AcpTransport::spawn_with_session_config(
        AcpOptions {
            command: "sh".into(),
            args: vec!["-c".into(), script_composer],
            queue_capacity: 2,
            permissions: "allow".into(),
            notify_timeout_secs: 2,
            provider_observation: None,
        },
        false,
        &[],
        Vec::new(),
        AcpSessionConfig {
            model: Some("composer-2.5".into()),
            ..AcpSessionConfig::default()
        },
    )
    .expect("composer-2.5 doit se resoudre en composer-2.5[fast=true]");
    t_comp.shutdown();

    // Un modele inconnu n'est JAMAIS substitue : il reste transmis tel quel et echoue honnetement.
    let script_unknown = format!(
        r#"
read initialize
echo '{{"jsonrpc":"2.0","id":1,"result":{{"protocolVersion":1}}}}'
read session
echo '{{"jsonrpc":"2.0","id":2,"result":{{"sessionId":"cursor-sess","configOptions":{cursor_options}}}}}'
read set_model
echo "$set_model" | grep -q '"value":"modele-inexistant"' || exit 23
echo '{{"jsonrpc":"2.0","id":3,"error":{{"code":-32602,"message":"Invalid model value: modele-inexistant"}}}}'
while read remaining; do :; done
"#
    );
    let err = AcpTransport::spawn_with_session_config(
        AcpOptions {
            command: "sh".into(),
            args: vec!["-c".into(), script_unknown],
            queue_capacity: 2,
            permissions: "allow".into(),
            notify_timeout_secs: 2,
            provider_observation: None,
        },
        false,
        &[],
        Vec::new(),
        AcpSessionConfig {
            model: Some("modele-inexistant".into()),
            ..AcpSessionConfig::default()
        },
    )
    .err()
    .expect("un modele inconnu doit echouer sans substitution")
    .to_string();
    assert!(err.contains(MODEL_NOT_ACCEPTED), "{err}");
    assert!(err.contains("modele-inexistant"), "{err}");
}

#[test]
fn spec325_acp_empty_turn_after_denied_permission_returns_explicit_rejection() {
    let script = r#"
read initialize
echo '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}'
read session
echo '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"agy-session"}}'
read prompt
echo '{"jsonrpc":"2.0","id":"perm-1","method":"session/request_permission","params":{"sessionId":"agy-session","toolCall":{"toolCallId":"tc-1","title":"File /var/tmp/hors-workspace.md"},"options":[{"optionId":"allow-1","kind":"allow_once"},{"optionId":"reject-1","kind":"reject_once"}]}}'
read perm_reply
echo '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn"}}'
while read remaining; do :; done
"#;
    let mut transport = AcpTransport::spawn(AcpOptions {
        command: "sh".into(),
        args: vec!["-c".into(), script.into()],
        queue_capacity: 2,
        permissions: "deny".into(),
        notify_timeout_secs: 5,
        provider_observation: None,
    })
    .unwrap();
    transport.deliver(&message("msg-perm-empty")).unwrap();
    let deadline = Instant::now() + Duration::from_secs(3);
    let mut rejected = None;
    while Instant::now() < deadline && rejected.is_none() {
        for event in transport.drain_events() {
            if let AcpEvent::DeliveryRejected { message_id, reason } = event {
                rejected = Some((message_id, reason));
                break;
            }
            assert!(
                !matches!(event, AcpEvent::TurnFinished { .. }),
                "un tour vide après refus de permission ne doit pas passer en TurnFinished"
            );
        }
        thread::sleep(Duration::from_millis(10));
    }
    transport.shutdown();
    let (message_id, reason) = rejected.expect("rejet explicite attendu");
    assert_eq!(message_id, "msg-perm-empty");
    assert!(reason.contains("acp_permission_denied"), "reason={reason}");
    assert!(
        reason.contains("File /var/tmp/hors-workspace.md"),
        "reason={reason}"
    );
}

#[test]
fn spec325_acp_non_empty_turn_after_denied_permission_still_succeeds() {
    let script = r#"
read initialize
echo '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}'
read session
echo '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"agy-session"}}'
read prompt
echo '{"jsonrpc":"2.0","id":"perm-1","method":"session/request_permission","params":{"sessionId":"agy-session","toolCall":{"toolCallId":"tc-1","title":"Run shell"},"options":[{"optionId":"allow-1","kind":"allow_once"},{"optionId":"reject-1","kind":"reject_once"}]}}'
read perm_reply
echo '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"agy-session","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Réponse utile malgré refus"}}}}'
echo '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn"}}'
while read remaining; do :; done
"#;
    let mut transport = AcpTransport::spawn(AcpOptions {
        command: "sh".into(),
        args: vec!["-c".into(), script.into()],
        queue_capacity: 2,
        permissions: "deny".into(),
        notify_timeout_secs: 5,
        provider_observation: None,
    })
    .unwrap();
    transport.deliver(&message("msg-perm-ok")).unwrap();
    let deadline = Instant::now() + Duration::from_secs(3);
    let mut finished = None;
    while Instant::now() < deadline && finished.is_none() {
        for event in transport.drain_events() {
            if let AcpEvent::TurnFinished {
                message, response, ..
            } = event
            {
                finished = Some((message.id, response));
                break;
            }
            assert!(
                !matches!(event, AcpEvent::DeliveryRejected { .. }),
                "une réponse non vide après refus de permission reste valide"
            );
        }
        thread::sleep(Duration::from_millis(10));
    }
    transport.shutdown();
    let (message_id, response) = finished.expect("TurnFinished attendu");
    assert_eq!(message_id, "msg-perm-ok");
    assert_eq!(response, "Réponse utile malgré refus");
}

#[test]
fn spec325_acp_deny_prompt_warns_against_shell_and_preserves_body() {
    let msg = message("corps-exact-325");
    let denied = prompt_for_acp_turn(&msg, None, "deny");
    assert!(denied.contains("Contraintes ACP actives"));
    assert!(denied.contains("sans commande shell"));
    assert!(denied.ends_with(&msg.body));

    let allowed = prompt_for_acp_turn(&msg, None, "allow");
    assert!(!allowed.contains("Contraintes ACP actives"));
    assert_eq!(allowed, prompt_for(&msg));
}

#[test]
fn spec333_acp_session_mode_maps_legacy_yolo_to_auto_when_advertised() {
    let script = r#"
read initialize
echo '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}'
read session
echo '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"agy-333","modes":{"currentModeId":"default","availableModes":[{"id":"default"},{"id":"auto"},{"id":"plan"}]}}}'
read set_mode
echo "$set_mode" | grep -q '"method":"session/set_mode"' || exit 14
echo "$set_mode" | grep -q '"modeId":"auto"' || exit 15
echo '{"jsonrpc":"2.0","id":3,"result":{}}'
sleep 5
"#;
    let transport = AcpTransport::spawn_with_session_config(
        AcpOptions {
            command: "/bin/sh".into(),
            args: vec!["-c".into(), script.into()],
            queue_capacity: 4,
            permissions: "allow".into(),
            notify_timeout_secs: 5,
            provider_observation: None,
        },
        false,
        &[],
        vec![],
        AcpSessionConfig {
            session_mode: Some("yolo".into()),
            ..Default::default()
        },
    )
    .expect("session ACP initialisée avec mode auto");
    assert_eq!(transport.session_id, "agy-333");
    transport.shutdown();
}

#[test]
fn spec401_acp_discovery_allows_read_only_bridget_mcp_tools_and_keeps_mutating_tools_denied() {
    let make_req = |title: &str, kind: Option<&str>| {
        let mut tool_call = json!({
            "toolCallId": "tc-401",
            "title": title,
        });
        if let Some(kind) = kind {
            tool_call["kind"] = json!(kind);
        }
        json!({
            "jsonrpc": "2.0",
            "id": "perm-401",
            "method": "session/request_permission",
            "params": {
                "sessionId": "agy-401",
                "toolCall": tool_call,
                "options": [
                    {"optionId": "allow-1", "kind": "allow_once"},
                    {"optionId": "reject-1", "kind": "reject_once"}
                ]
            }
        })
    };

    for allowed_title in [
        "Run mcp_bridget_bridget_read_commit_file",
        "mcp_bridget_bridget_read_commit_file",
        "mcp__bridget__bridget_read_commit_file",
        "Run mcp__bridget__bridget_read_commit_file",
        "bridget_read_commit_file",
        "MCP: bridget_read_commit_file",
        "bridget-bridget_read_commit_file: bridget_read_commit_file",
        "Run mcp_bridget_bridget_read_artifact",
        "Run mcp_bridget_bridget_status",
        "Run mcp_bridget_bridget_task_status",
    ] {
        let req = make_req(allowed_title, Some("execute"));
        let (reply, payload) = permission_response(&req, "deny", false).unwrap();
        assert_eq!(
            reply["result"]["outcome"]["optionId"], "allow-1",
            "l'outil lecture seule `{allowed_title}` doit être autorisé en discovery"
        );
        assert!(
            !permission_was_denied(&payload),
            "un outil autorisé ne doit pas être compté comme refusé (`{allowed_title}`)"
        );
    }

    for denied_title in [
        "Run shell",
        "File /var/tmp/hors-workspace.md",
        "Run echo mcp_bridget_bridget_read_commit_file",
        "Run bridget_read_commit_file",
        "Run mcp_bridget_bridget_send",
        "Run mcp_bridget_bridget_auto_delegate",
        "Run mcp_bridget_bridget_delegate_graph",
        "Run mcp_bridget_bridget_task_cancel",
        "Run mcp_bridget_bridget_specialists",
        "Run mcp_other_bridget_read_commit_file",
    ] {
        let req = make_req(denied_title, Some("execute"));
        let (reply, payload) = permission_response(&req, "deny", false).unwrap();
        assert_eq!(
            reply["result"]["outcome"]["optionId"], "reject-1",
            "`{denied_title}` doit rester refusé en discovery"
        );
        assert!(
            permission_was_denied(&payload),
            "`{denied_title}` doit être compté comme refusé"
        );
    }

    // Même un nom d'outil autorisé reste refusé si l'adaptateur déclare un kind destructif.
    for mutating_kind in ["edit", "delete", "write"] {
        let req = make_req(
            "Run mcp_bridget_bridget_read_commit_file",
            Some(mutating_kind),
        );
        let (reply, payload) = permission_response(&req, "deny", false).unwrap();
        assert_eq!(
            reply["result"]["outcome"]["optionId"], "reject-1",
            "kind={mutating_kind} doit rester refusé"
        );
        assert!(permission_was_denied(&payload));
    }
}

#[test]
fn spec401_acp_discovery_turn_allows_bridget_read_commit_file_without_false_denial() {
    let script = r#"
read initialize
echo '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}'
read session
echo '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"agy-401"}}'
read prompt
echo '{"jsonrpc":"2.0","id":"perm-401","method":"session/request_permission","params":{"sessionId":"agy-401","toolCall":{"toolCallId":"tc-401","kind":"execute","title":"Run mcp_bridget_bridget_read_commit_file"},"options":[{"optionId":"allow-1","kind":"allow_once"},{"optionId":"reject-1","kind":"reject_once"}]}}'
read perm_reply
echo "$perm_reply" | grep -q '"optionId":"allow-1"' || exit 41
echo '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"agy-401","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Fichier omis relu et vérifié"}}}}'
echo '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn"}}'
while read remaining; do :; done
"#;
    let mut transport = AcpTransport::spawn(AcpOptions {
        command: "sh".into(),
        args: vec!["-c".into(), script.into()],
        queue_capacity: 2,
        permissions: "deny".into(),
        notify_timeout_secs: 5,
        provider_observation: None,
    })
    .unwrap();
    transport.deliver(&message("msg-401-read-commit")).unwrap();
    let deadline = Instant::now() + Duration::from_secs(3);
    let mut finished = None;
    while Instant::now() < deadline && finished.is_none() {
        for event in transport.drain_events() {
            if let AcpEvent::TurnFinished {
                message, response, ..
            } = event
            {
                finished = Some((message.id, response));
                break;
            }
            assert!(
                !matches!(event, AcpEvent::DeliveryRejected { .. }),
                "bridget_read_commit_file en discovery ne doit pas provoquer acp_permission_denied: {event:?}"
            );
        }
        thread::sleep(Duration::from_millis(10));
    }
    transport.shutdown();
    let (message_id, response) = finished.expect("TurnFinished attendu");
    assert_eq!(message_id, "msg-401-read-commit");
    assert_eq!(response, "Fichier omis relu et vérifié");
}

#[test]
fn lot507_discovery_allows_mcp_tool_prefix_for_bridget_read_commit_file() {
    let req = json!({
        "jsonrpc": "2.0",
        "id": "perm-507",
        "method": "session/request_permission",
        "params": {
            "sessionId": "agy-507",
            "toolCall": {
                "toolCallId": "tc-507",
                "kind": "other",
                "title": "MCP Tool bridget_read_commit_file"
            },
            "options": [
                {"optionId": "allow-1", "kind": "allow_once"},
                {"optionId": "reject-1", "kind": "reject_once"}
            ]
        }
    });
    let (reply, payload) = permission_response(&req, "deny", false).unwrap();
    assert_eq!(reply["result"]["outcome"]["optionId"], "allow-1");
    assert!(!permission_was_denied(&payload));

    let write_req = json!({
        "jsonrpc": "2.0",
        "id": "perm-507-write",
        "method": "session/request_permission",
        "params": {
            "sessionId": "agy-507",
            "toolCall": {
                "toolCallId": "tc-507-w",
                "kind": "other",
                "title": "MCP Tool bridget_send"
            },
            "options": [
                {"optionId": "allow-1", "kind": "allow_once"},
                {"optionId": "reject-1", "kind": "reject_once"}
            ]
        }
    });
    let (reply_w, payload_w) = permission_response(&write_req, "deny", false).unwrap();
    assert_eq!(reply_w["result"]["outcome"]["optionId"], "reject-1");
    assert!(permission_was_denied(&payload_w));
}

#[test]
fn spec454_discovery_allows_self_commit_view_read_with_parent_dir_and_rejects_escape_or_write() {
    let root = std::env::temp_dir().join(format!("bridget-acp-454-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    let view_name = "9f0fc1fb6a159f824be52f0d7c1ce112";
    let view_dir = root.join(view_name);
    let other_dir = root.join("autre-vue");
    std::fs::create_dir_all(view_dir.join("docs")).unwrap();
    std::fs::create_dir_all(&other_dir).unwrap();
    std::fs::write(view_dir.join("docs/etat.md"), "ok\n").unwrap();
    std::fs::write(other_dir.join("secret.md"), "secret\n").unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(other_dir.join("secret.md"), view_dir.join("escape.md")).unwrap();

    let make_req = |tool_call: Value| {
        json!({
            "jsonrpc": "2.0",
            "id": "perm-454",
            "method": "session/request_permission",
            "params": {
                "sessionId": "agy-session",
                "toolCall": tool_call,
                "options": [
                    {"optionId": "allow-1", "kind": "allow_once"},
                    {"optionId": "reject-1", "kind": "reject_once"}
                ]
            }
        })
    };

    // 1) Lecture dans sa propre commit_view via `../<view_name>/docs/etat.md` -> AUTORISEE
    let self_read = make_req(json!({
        "toolCallId": "tc-1",
        "title": format!("File ../{view_name}/docs/etat.md")
    }));
    let (reply, payload) =
        permission_response_in_cwd(&self_read, "deny", false, Some(&view_dir)).unwrap();
    assert_eq!(reply["result"]["outcome"]["optionId"], "allow-1");
    assert!(!permission_was_denied(&payload));

    // 2) Lecture d'une autre vue via `../autre-vue/secret.md` -> REFUSEE
    let sibling_escape = make_req(json!({
        "toolCallId": "tc-2",
        "title": "File ../autre-vue/secret.md"
    }));
    let (reply, payload) =
        permission_response_in_cwd(&sibling_escape, "deny", false, Some(&view_dir)).unwrap();
    assert_eq!(reply["result"]["outcome"]["optionId"], "reject-1");
    assert!(permission_was_denied(&payload));

    // 3) Fichier absolu hors vue -> REFUSE
    let outside = make_req(json!({
        "toolCallId": "tc-3",
        "title": "File /var/tmp/hors-workspace.md"
    }));
    let (reply, _) = permission_response_in_cwd(&outside, "deny", false, Some(&view_dir)).unwrap();
    assert_eq!(reply["result"]["outcome"]["optionId"], "reject-1");

    // 4) Lien symbolique dans la vue pointant hors vue -> REFUSE
    #[cfg(unix)]
    {
        let symlink_escape = make_req(json!({
            "toolCallId": "tc-4",
            "title": format!("File ../{view_name}/escape.md")
        }));
        let (reply, _) =
            permission_response_in_cwd(&symlink_escape, "deny", false, Some(&view_dir)).unwrap();
        assert_eq!(reply["result"]["outcome"]["optionId"], "reject-1");
    }

    // 5) Ecriture (`kind: "edit"`) ou commande shell sur la vue -> REFUSEE
    let edit_self = make_req(json!({
        "toolCallId": "tc-5",
        "kind": "edit",
        "title": format!("File ../{view_name}/docs/etat.md")
    }));
    let (reply, _) =
        permission_response_in_cwd(&edit_self, "deny", false, Some(&view_dir)).unwrap();
    assert_eq!(reply["result"]["outcome"]["optionId"], "reject-1");

    let shell_cmd = make_req(json!({
        "toolCallId": "tc-6",
        "title": format!("File ../{view_name}/docs/etat.md"),
        "rawInput": {"command": "cat docs/etat.md"}
    }));
    let (reply, _) =
        permission_response_in_cwd(&shell_cmd, "deny", false, Some(&view_dir)).unwrap();
    assert_eq!(reply["result"]["outcome"]["optionId"], "reject-1");

    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn spec455_discovery_allows_nonexistent_commit_view_hash_typo_and_blocks_real_siblings_or_writes() {
    let root = std::env::temp_dir().join(format!("bridget-acp-455-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    let views_root = root.join(".bridget-commit-views");
    // Empreintes exactes des incidents reels de 03h07 et 07h58 (64 hex).
    let actual_key = "db1ae3d0518d6d9d989d354b972ec0b062b6ebb84aaec74bd5c906a355447a81";
    let stuttered_98 = "db1ae3d0518d6d9d989d354b972ec0b062b6ebb84aaec74bd5c906a354b972ec0b062b6ebb84aaec74bd5c906a355447a81";
    let flipped_64 = "db1ae3d0518d6d9d989d354b972ec0b062b6ebb84aaec74bd5c906a355447a82";
    let existing_sibling = "db1ae3d0518d6d9d989d354b972ec0b062b6ebb84aaec74bd5c906a355447a89";
    let unrelated_64 = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    let view_dir = views_root.join(actual_key);
    let subdir_cwd = view_dir.join("crates/parix-sentinelle-3d");
    let sibling_dir = views_root.join(existing_sibling);
    std::fs::create_dir_all(&subdir_cwd).unwrap();
    std::fs::create_dir_all(&sibling_dir).unwrap();
    std::fs::write(sibling_dir.join("secret.rs"), "secret\n").unwrap();

    let make_req = |tool_call: Value| {
        json!({
            "jsonrpc": "2.0",
            "id": "perm-455",
            "method": "session/request_permission",
            "params": {
                "sessionId": "agy-455",
                "toolCall": tool_call,
                "options": [
                    {"optionId": "allow-1", "kind": "allow_once"},
                    {"optionId": "reject-1", "kind": "reject_once"}
                ]
            }
        })
    };

    // 1) Hash begaye de 98 hex inexistant -> AUTORISE pour renvoyer ENOENT sans tuer le tour.
    let stutter_req = make_req(json!({
        "toolCallId": "tc-stutter",
        "title": format!("File ../{stuttered_98}/crates/parix-sentinelle-3d/src/bin/reparer_uv_textures/main.rs")
    }));
    let (reply, payload) =
        permission_response_in_cwd(&stutter_req, "deny", false, Some(&view_dir)).unwrap();
    assert_eq!(reply["result"]["outcome"]["optionId"], "allow-1");
    assert!(!permission_was_denied(&payload));

    // 2) Chemin absolu avec 1 chiffre hex inverse (64 hex inexistant, prefixe commun >= 8)
    //    depuis un sous-dossier de la commit_view (`../../../<flipped_64>/...`) -> AUTORISE.
    let flipped_abs = views_root
        .join(flipped_64)
        .join("crates/parix-sentinelle-3d/src/main.rs");
    let flipped_req = make_req(json!({
        "toolCallId": "tc-flip",
        "kind": "read",
        "title": format!("File ../../../{flipped_64}/crates/parix-sentinelle-3d/src/main.rs"),
        "rawInput": {"Path": flipped_abs.to_string_lossy()}
    }));
    let (reply, _) =
        permission_response_in_cwd(&flipped_req, "deny", false, Some(&subdir_cwd)).unwrap();
    assert_eq!(reply["result"]["outcome"]["optionId"], "allow-1");

    // 3) Vue soeur EXISTANTE sur disque (meme avec prefixe proche) -> STRICTEMENT REFUSEE.
    let sibling_req = make_req(json!({
        "toolCallId": "tc-sibling",
        "title": format!("File ../{existing_sibling}/secret.rs")
    }));
    let (reply, payload) =
        permission_response_in_cwd(&sibling_req, "deny", false, Some(&view_dir)).unwrap();
    assert_eq!(reply["result"]["outcome"]["optionId"], "reject-1");
    assert!(permission_was_denied(&payload));

    // 4) Hash 64 hex sans lien avec la vue courante (sonde d'une autre vue) -> REFUSE.
    let unrelated_req = make_req(json!({
        "toolCallId": "tc-unrelated",
        "title": format!("File ../{unrelated_64}/secret.rs")
    }));
    let (reply, _) =
        permission_response_in_cwd(&unrelated_req, "deny", false, Some(&view_dir)).unwrap();
    assert_eq!(reply["result"]["outcome"]["optionId"], "reject-1");

    // 5) Traversal hors .bridget-commit-views via hash begaye -> REFUSE.
    let escape_req = make_req(json!({
        "toolCallId": "tc-escape",
        "title": format!("File ../{stuttered_98}/../../etc/passwd")
    }));
    let (reply, _) =
        permission_response_in_cwd(&escape_req, "deny", false, Some(&view_dir)).unwrap();
    assert_eq!(reply["result"]["outcome"]["optionId"], "reject-1");

    // 5b) Lot 505 : collage du prefixe `project_id` et du suffixe du hash de vue (sans
    //     `.bridget-commit-views`) vers un dossier inexistant -> AUTORISE pour renvoyer ENOENT.
    let projects_root =
        std::env::temp_dir().join(format!("bridget-acp-505-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&projects_root);
    let proj_id = "auto-54c0347616de987c5493e28c7690a30a";
    let view_key_505 = "34ab6db7ffa27a0e4044d2146096b6e3690f17ca43fab918f3e275aed2356fbe";
    let spliced_dir = "auto-54c0347616de987c5493e28c7690f17ca43fab918f3e275aed2356fbe";
    let view_505 = projects_root
        .join(proj_id)
        .join(".bridget-commit-views")
        .join(view_key_505);
    std::fs::create_dir_all(&view_505).unwrap();
    let splice_req = make_req(json!({
        "toolCallId": "tc-splice-505",
        "kind": "read",
        "title": format!("File ../../../{spliced_dir}/src/serveur/version-page.js")
    }));
    let (reply, payload) =
        permission_response_in_cwd(&splice_req, "deny", false, Some(&view_505)).unwrap();
    assert_eq!(reply["result"]["outcome"]["optionId"], "allow-1");
    assert!(!permission_was_denied(&payload));

    // Si un vrai dossier existe sous ce nom dans projects_root -> STRICTEMENT REFUSE.
    std::fs::create_dir_all(projects_root.join(spliced_dir)).unwrap();
    let (reply_existing, payload_existing) =
        permission_response_in_cwd(&splice_req, "deny", false, Some(&view_505)).unwrap();
    assert_eq!(reply_existing["result"]["outcome"]["optionId"], "reject-1");
    assert!(permission_was_denied(&payload_existing));
    let _ = std::fs::remove_dir_all(&projects_root);

    // 6) Ecriture sur un hash begaye -> REFUSEE.
    let write_typo = make_req(json!({
        "toolCallId": "tc-write",
        "kind": "edit",
        "title": format!("File ../{stuttered_98}/src/main.rs")
    }));
    let (reply, _) =
        permission_response_in_cwd(&write_typo, "deny", false, Some(&view_dir)).unwrap();
    assert_eq!(reply["result"]["outcome"]["optionId"], "reject-1");

    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn spec404_acp_usage_event_parses_camel_and_snake_case_and_emits_on_prompt_result() {
    let camel = json!({
        "stopReason": "end_turn",
        "usage": {
            "inputTokens": 30000,
            "outputTokens": 900,
            "cachedReadTokens": 24000,
            "cachedWriteTokens": 500
        }
    });
    assert!(matches!(
        acp_usage_event(&camel),
        Some(AcpEvent::UsageObserved {
            input_tokens: 6000,
            output_tokens: 900,
            cache_creation_input_tokens: 500,
            cache_read_input_tokens: 24000,
        })
    ));

    let snake = json!({
        "stopReason": "end_turn",
        "usage": {
            "input_tokens": 10000,
            "output_tokens": 350,
            "cache_read_input_tokens": 7000,
            "cache_creation_input_tokens": 100
        }
    });
    assert!(matches!(
        acp_usage_event(&snake),
        Some(AcpEvent::UsageObserved {
            input_tokens: 3000,
            output_tokens: 350,
            cache_creation_input_tokens: 100,
            cache_read_input_tokens: 7000,
        })
    ));
}

fn run_real_unlimited_turn(seconds: u64) {
    // La sonde coupe immédiatement si le transport ferme l'entrée ou annule le tour.
    let script = r#"
import json, select, sys
for result in ({"protocolVersion":1}, {"sessionId":"fixture-session"}, {"stopReason":"end_turn"}):
    request = json.loads(sys.stdin.readline())
    if "stopReason" in result:
        assert request["method"] == "session/prompt"
        if select.select([sys.stdin], [], [], int(sys.argv[1]))[0]:
            raise SystemExit("transport fermé ou demande inattendue")
    print(json.dumps({"jsonrpc":"2.0","id":request["id"],"result":result}),flush=True)
"#;
    let (observer, events) = mpsc::channel();
    let mut transport = AcpTransport::spawn_with_clock_and_cancel_grace(
        AcpOptions {
            command: "python3".into(),
            args: vec!["-I".into(), "-c".into(), script.into(), seconds.to_string()],
            queue_capacity: 1,
            permissions: "deny".into(),
            notify_timeout_secs: 1,
            provider_observation: None,
        },
        Arc::new(SystemTime::now),
        CANCEL_GRACE,
        CANCEL_POLL,
        Some(observer),
    )
    .unwrap();
    let mut input = message("duree363-horloge");
    input.reply = false;
    input.deadline_at = Some(i64::MAX as u64);
    let start = Instant::now();
    transport.deliver(&input).unwrap();
    let mut sent = false;
    let bound = Duration::from_secs(seconds + 30);
    loop {
        match events
            .recv_timeout(bound.saturating_sub(start.elapsed()))
            .unwrap()
        {
            AcpEvent::PromptDispatched { message_id } => {
                assert_eq!(message_id, input.id);
                assert!(!sent);
                sent = true;
                eprintln!(
                    "Début du tour fictif de {seconds} s à {:?}",
                    SystemTime::now()
                );
            }
            AcpEvent::TurnFinished {
                message,
                stop_reason,
                ..
            } => {
                assert!(sent);
                assert_eq!(message.id, input.id);
                assert_eq!(stop_reason, "end_turn");
                assert!(start.elapsed() >= Duration::from_secs(seconds));
                eprintln!("Tour terminé en {:?}", start.elapsed());
                break;
            }
            AcpEvent::DeliveryRejected { reason, .. } => panic!("{reason}"),
            AcpEvent::Error { detail } => panic!("{detail}"),
            _ => {}
        }
    }
}

#[test]
fn duree363_tour_reel_depasse_la_notification() {
    run_real_unlimited_turn(2);
}

#[test]
#[ignore = "qualification en parallèle sur douze heures réelles, sans compte ni modèle"]
fn duree363_douze_heures_reelles() {
    run_real_unlimited_turn(12 * 3600);
}

#[test]
fn duree363_tour_libre_et_date_explicite_apres_25h() {
    let poll = Duration::from_millis(20);
    let start = 1_798_500_000;
    for hours in [1, 8, 10, 12, 24, 25] {
        let elapsed = Duration::from_secs(hours * 3600);
        let now = Duration::from_secs(start) + elapsed;
        assert_eq!(
            prompt_poll_wait(Some(i64::MAX as u64), None, now, elapsed, poll),
            Some(poll)
        );
        assert_eq!(
            prompt_poll_wait(Some(start + 90_000), None, now, elapsed, poll),
            (hours < 25).then_some(poll)
        );
    }
}

#[test]
fn spec434_prompt_poll_wait_never_double_subtracts_elapsed_from_deadline_at() {
    let poll_interval = Duration::from_millis(20);
    // Tour de 3600 s demarre a t = 1000 s (deadline = 4600 s).
    // A t = 3100 s (35 min ecoulees > 25 min restantes), l'ancien code calculait
    // (4600 - 3100).saturating_sub(2100) == 0 -> boucle serree 100 % CPU.
    let wait = prompt_poll_wait(
        Some(4600),
        None,
        Duration::from_secs(3100),
        Duration::from_secs(2100),
        poll_interval,
    );
    assert_eq!(wait, Some(poll_interval));

    // Fin de fenetre sub-seconde (100 us avant deadline) : plancher anti-spin 1 ms.
    let subsec = prompt_poll_wait(
        Some(1000),
        None,
        Duration::from_secs(999) + Duration::from_micros(999_900),
        Duration::from_secs(500),
        poll_interval,
    );
    assert_eq!(subsec, Some(Duration::from_millis(1)));

    // Echeance absolue atteinte -> None.
    assert_eq!(
        prompt_poll_wait(
            Some(1000),
            None,
            Duration::from_secs(1000),
            Duration::from_secs(10),
            poll_interval,
        ),
        None
    );

    // Echeance relative atteinte -> None.
    assert_eq!(
        prompt_poll_wait(
            None,
            Some(Duration::from_secs(60)),
            Duration::from_secs(500),
            Duration::from_secs(60),
            poll_interval,
        ),
        None
    );

    // Si deadline_at et timeout sont tous deux presents, la plus proche borne gagne.
    assert_eq!(
        prompt_poll_wait(
            Some(2000),
            Some(Duration::from_secs(10)),
            Duration::from_secs(1000),
            Duration::from_secs(10),
            poll_interval,
        ),
        None
    );
}

#[test]
fn spec434_acp_prompt_does_not_busy_spin_in_second_half_of_deadline_window() {
    use std::sync::atomic::AtomicUsize;

    let script = r#"
read initialize
echo '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}'
read session
echo '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"agy-434"}}'
read prompt
sleep 2.3
echo '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"agy-434","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Reponse apres la moitie de la fenetre"}}}}'
echo '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn"}}'
while read remaining; do :; done
"#;
    let clock_calls = Arc::new(AtomicUsize::new(0));
    let clock_calls_ref = Arc::clone(&clock_calls);
    let clock = Arc::new(move || {
        clock_calls_ref.fetch_add(1, Ordering::Relaxed);
        SystemTime::now()
    });
    let mut transport = AcpTransport::spawn_with_clock_and_cancel_grace(
        AcpOptions {
            command: "sh".into(),
            args: vec!["-c".into(), script.into()],
            queue_capacity: 2,
            permissions: "allow".into(),
            notify_timeout_secs: 60,
            provider_observation: None,
        },
        clock,
        CANCEL_GRACE,
        Duration::from_millis(20),
        None,
    )
    .unwrap();

    // Fenetre deadline_at = now_secs + 4 s (3,0..4,0 s reels quelle que soit la fraction
    // de seconde) : le script dort 2,3 s, donc > 2,0 s (toujours dans la seconde moitie)
    // tout en gardant >= 0,7 s de marge avant l'expiration meme sur un runner CI charge.
    let now_secs = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .unwrap()
        .as_secs();
    let mut msg = message("msg-434-no-spin");
    msg.deadline_at = Some(now_secs + 4);
    transport.deliver(&msg).unwrap();

    let wait_until = Instant::now() + Duration::from_secs(7);
    let mut finished = None;
    while Instant::now() < wait_until && finished.is_none() {
        for event in transport.drain_events() {
            if let AcpEvent::TurnFinished {
                message, response, ..
            } = event
            {
                finished = Some((message.id, response));
                break;
            }
        }
        thread::sleep(Duration::from_millis(10));
    }
    transport.shutdown();

    let (message_id, response) = finished.expect("TurnFinished attendu");
    assert_eq!(message_id, "msg-434-no-spin");
    assert_eq!(response, "Reponse apres la moitie de la fenetre");
    let calls = clock_calls.load(Ordering::Relaxed);
    // Avec poll_interval=20 ms sur ~2,3 s, on attend ~115 iterations (<< 400).
    // Avant le correctif, la seconde moitie faisait > 100 000 iterations.
    assert!(
        calls < 400,
        "boucle serree detectee dans la seconde moitie de deadline_at : {calls} appels horloge"
    );
}

#[test]
fn inc_20261206_acp_third_party_quota_banner_rejected_as_usage_limit() {
    let banner = "\n⚠ Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 122h50m.\n";
    let ev = finish_turn(
        message("msg-quota-banner"),
        banner.to_string(),
        Vec::new(),
        Ok(json!({"stopReason": "end_turn"})),
    );
    match ev {
        AcpEvent::DeliveryRejected { message_id, reason } => {
            assert_eq!(message_id, "msg-quota-banner");
            assert_eq!(reason, "usage_limit");
        }
        other => panic!("attendu DeliveryRejected(usage_limit), recu {other:?}"),
    }

    // Une reponse technique ordinaire qui cite le texte ne doit jamais etre classee en usage_limit.
    let review = "Verdict : APPROUVE.\nJ'ai verifie la detection du bandeau \"Third-party quota reached\" dans acp.rs.\nAucun defaut restant.";
    let ok_ev = finish_turn(
        message("msg-review-ok"),
        review.to_string(),
        Vec::new(),
        Ok(json!({"stopReason": "end_turn"})),
    );
    assert!(
        matches!(ok_ev, AcpEvent::TurnFinished { .. }),
        "une revue technique ne doit pas declencher un faux positif usage_limit"
    );
}

#[test]
fn lot1_discovery_strict_allowlist_denies_unknown_kinds_and_write_payload_keys() {
    let root =
        std::env::temp_dir().join(format!("bridget-acp-lot1-allowlist-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    std::fs::create_dir_all(root.join("src")).unwrap();
    std::fs::write(root.join("src/lib.rs"), "pub fn ok() {}\n").unwrap();

    let make_req = |tool_call: Value| {
        json!({
            "jsonrpc": "2.0",
            "id": "perm-lot1",
            "method": "session/request_permission",
            "params": {
                "sessionId": "agy-session",
                "toolCall": tool_call,
                "options": [
                    {"optionId": "allow-1", "kind": "allow_once"},
                    {"optionId": "reject-1", "kind": "reject_once"}
                ]
            }
        })
    };

    // 1) kind = "other" meme sur un fichier interne -> REFUSE
    let other_kind = make_req(json!({
        "toolCallId": "tc-other",
        "kind": "other",
        "title": "File src/lib.rs"
    }));
    let (reply, payload) =
        permission_response_in_cwd(&other_kind, "deny", false, Some(&root)).unwrap();
    assert_eq!(reply["result"]["outcome"]["optionId"], "reject-1");
    assert!(permission_was_denied(&payload));

    // 2) kind = "fetch" -> REFUSE
    let fetch_kind = make_req(json!({
        "toolCallId": "tc-fetch",
        "kind": "fetch",
        "title": "File src/lib.rs"
    }));
    let (reply, _) = permission_response_in_cwd(&fetch_kind, "deny", false, Some(&root)).unwrap();
    assert_eq!(reply["result"]["outcome"]["optionId"], "reject-1");

    // 3) kind absent avec titre non liste-blanche -> REFUSE
    let custom_title = make_req(json!({
        "toolCallId": "tc-custom",
        "title": "Apply src/lib.rs",
        "locations": [{"path": "src/lib.rs"}]
    }));
    let (reply, _) = permission_response_in_cwd(&custom_title, "deny", false, Some(&root)).unwrap();
    assert_eq!(reply["result"]["outcome"]["optionId"], "reject-1");

    // 4) kind = "read" mais rawInput contient une cle d'ecriture (`file_text` / `new_content` / `body`) -> REFUSE
    for write_key in [
        "file_text",
        "new_content",
        "body",
        "text",
        "old_text",
        "new_text",
    ] {
        let disguised = make_req(json!({
            "toolCallId": format!("tc-{write_key}"),
            "kind": "read",
            "title": "File src/lib.rs",
            "rawInput": {"path": "src/lib.rs", write_key: "payload"}
        }));
        let (reply, _) =
            permission_response_in_cwd(&disguised, "deny", false, Some(&root)).unwrap();
        assert_eq!(
            reply["result"]["outcome"]["optionId"], "reject-1",
            "cle mutante {write_key} devait etre refusee en discovery"
        );
    }

    // 5) kind = "read" propre sur fichier interne -> AUTORISE
    let legit_read = make_req(json!({
        "toolCallId": "tc-legit",
        "kind": "read",
        "title": "Read src/lib.rs",
        "rawInput": {"path": "src/lib.rs"}
    }));
    let (reply, payload) =
        permission_response_in_cwd(&legit_read, "deny", false, Some(&root)).unwrap();
    assert_eq!(reply["result"]["outcome"]["optionId"], "allow-1");
    assert!(!permission_was_denied(&payload));

    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn plan_cursor_fait_partie_de_la_reponse_du_tour() {
    // Incident inc-20261210-0b18cf6f : Cursor a écrit tout son contre-examen dans
    // `cursor/create_plan` ; la réponse ne gardait que la phrase d'introduction.
    let script = r##"
read request
echo '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}'
read request
echo '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"fixture-session"}}'
read request
echo '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"fixture-session","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Introduction."}}}}'
printf '%s\n' '{"jsonrpc":"2.0","id":"plan-1","method":"cursor/create_plan","params":{"sessionId":"fixture-session","name":"Contre-examen","plan":"# Verdict\nConfirmé."}}'
read reply
case "$reply" in
  *'"id":"plan-1"'*'"result"'*) ;;
  *) exit 41 ;;
esac
echo '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn"}}'
while read request; do :; done
"##;
    let mut transport = AcpTransport::spawn(AcpOptions {
        command: "sh".to_string(),
        args: vec!["-c".to_string(), script.to_string()],
        queue_capacity: 2,
        permissions: "allow".to_string(),
        notify_timeout_secs: 2,
        provider_observation: None,
    })
    .unwrap();
    transport.deliver(&message("plan-message")).unwrap();
    for _ in 0..200 {
        thread::sleep(Duration::from_millis(10));
        for event in transport.drain_events() {
            if let AcpEvent::TurnFinished { response, .. } = event {
                assert_eq!(response, "Introduction.\n\n# Verdict\nConfirmé.");
                transport.shutdown();
                return;
            }
        }
    }
    panic!("le tour avec plan Cursor n'a pas abouti");
}

#[test]
fn incident620_session_new_workspace_trust_is_a_closed_error() {
    for raw in [
        r#"{"code":-32600,"message":"Invalid request","data":"Workspace Trust Required:"}"#,
        r#"{"code":-32602,"message":"Invalid request: Workspace Trust Required: test"}"#,
        "timeout ACP pour session/new",
    ] {
        assert!(matches!(
            classify_session_open_error(TransportError::DeliveryFailed(raw.into()), false),
            TransportError::DeliveryFailed(reason) if reason == raw
        ));
    }
    let script = r#"
read initialize
echo '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}'
read session
echo '{"jsonrpc":"2.0","id":2,"error":{"code":-32600,"data":{"workspacePath":"/private/test620"},"message":"Invalid request: Workspace Trust Required: /private/test620 is not trusted. Run agent with --trust"} }'
while read remaining; do :; done
"#;
    let err = AcpTransport::spawn_with_session_config(
        AcpOptions {
            command: "sh".into(),
            args: vec!["-c".into(), script.into()],
            queue_capacity: 2,
            permissions: "deny".into(),
            notify_timeout_secs: 2,
            provider_observation: None,
        },
        false,
        &[],
        Vec::new(),
        AcpSessionConfig::default(),
    )
    .err()
    .expect("le fournisseur a refusé le dossier");
    assert!(
        matches!(err, TransportError::DeliveryFailed(ref reason) if reason == "workspace_trust_required")
    );
}

#[test]
fn resume339_acp_charge_seulement_si_annonce_et_identite_compatible() {
    for (capable, result, ok) in [
        (true, "{}", true),
        (true, r#"{"sessionId":"autre"}"#, false),
        (false, "{}", false),
    ] {
        let trace = std::env::temp_dir().join(format!("bridget-acp339-{}", uuid::Uuid::new_v4()));
        let script=r#"
read initialize
echo '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentCapabilities":{"loadSession":CAPABLE}}}'
if read session; then
 printf '%s' "$session" > "$1"
 echo '{"jsonrpc":"2.0","id":2,"result":RESPONSE}'
fi
while read remaining; do :; done
"#.replace("CAPABLE",&capable.to_string()).replace("RESPONSE",result);
        let transport = AcpTransport::spawn_with_session_config(
            AcpOptions {
                command: "sh".into(),
                args: vec![
                    "-c".into(),
                    script,
                    "fake".into(),
                    trace.to_string_lossy().into_owned(),
                ],
                queue_capacity: 2,
                permissions: "allow".into(),
                notify_timeout_secs: 2,
                provider_observation: None,
            },
            false,
            &[],
            Vec::new(),
            AcpSessionConfig {
                resume_session_id: Some("ancien".into()),
                ..Default::default()
            },
        );
        assert_eq!(transport.is_ok(), ok);
        if let Ok(transport) = transport {
            assert_eq!(transport.durable_session_id().as_deref(), Some("ancien"));
            transport.shutdown();
        }
        if capable {
            let frame: Value = serde_json::from_slice(&std::fs::read(&trace).unwrap()).unwrap();
            assert_eq!(frame["method"], "session/load");
            assert_eq!(frame["params"]["sessionId"], "ancien");
            std::fs::remove_file(trace).unwrap();
        } else {
            assert!(!trace.exists());
        }
    }
}

#[test]
fn revision339_acp_echeance_commune() {
    let path = std::env::temp_dir().join(format!("acp339-{}", uuid::Uuid::new_v4()));
    let options = AcpOptions {
        command: "python3".into(),
        args: vec![
            "-c".into(),
            r#"
import os,sys,time,json
with open(sys.argv[1],"w") as f: print(os.getpid(),os.getpgrp(),file=f)
for line in sys.stdin:
    q=json.loads(line)
    time.sleep(.25)
    result={"protocolVersion":1,"agentCapabilities":{"loadSession":True}} if q["id"]==1 else {}
    print(json.dumps({"jsonrpc":"2.0","id":q["id"],"result":result}),flush=True)
"#
            .into(),
            path.to_string_lossy().into_owned(),
        ],
        queue_capacity: 2,
        permissions: "allow".into(),
        notify_timeout_secs: 2,
        provider_observation: None,
    };
    let budget = crate::managed_session::StartupBudget::new(Duration::from_millis(420), None);
    let result = budget.run(|| {
        AcpTransport::spawn_with_session_config(
            options,
            false,
            &[],
            vec![],
            AcpSessionConfig {
                resume_session_id: Some("fil".into()),
                ..Default::default()
            },
        )
    });
    assert!(matches!(result, Err(TransportError::DeliveryFailed(_))));
    assert!(path.exists());
    std::fs::remove_file(path).unwrap();
}

#[test]
fn coordination_direct_preserves_private_instructions_and_tracked_messages() {
    let mut m = BridgetMessage::new(
        "00000000-0000-4000-8000-000000000001",
        "ba987654-1234-4567-8765-123456789abc",
        "  action\n",
    );
    m.id = "mcp-13-6b3653a1-1".into();
    let rendered = super::prompt_for_with_private_instructions(&m, Some("individuel"));
    assert!(
        rendered.contains("individuel")
            && rendered.contains("[Agent Bridget @A")
            && rendered.ends_with(&m.body)
    );
    m.reply = true;
    let tracked = super::prompt_for_with_private_instructions(&m, None);
    assert!(tracked.contains(&m.id) && tracked.contains("automatiquement"));
}
