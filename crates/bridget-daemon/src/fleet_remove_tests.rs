use super::*;

fn registry() -> Value {
    json!({
        "agents": {
            "antigravity": {"command": "/bin/agy"},
            "codex-far": {"command": "/bin/codex"},
            "codex-main": {"command": "/bin/codex"}
        },
        "machines": {
            "main": {"allowed_agent_types": ["antigravity", "codex-main"]},
            "far": {"display_name": "Serveur lointain", "allowed_agent_types": ["antigravity", "codex-far"]}
        },
        "routing_policy": {
            "revision": 7,
            "connections": [
                {"connection_id": "codex-main", "machine_id": "main", "agent_type": "codex-main"},
                {"connection_id": "codex-far", "machine_id": "far", "agent_type": "codex-far"},
                {"connection_id": "antigravity-far", "machine_id": "far", "agent_type": "antigravity"}
            ],
            "model_catalog": {"codex-main": [], "codex-far": [], "antigravity-far": []},
            "machine_policies": {"main": {}, "far": {}}
        }
    })
}

#[test]
fn spec320_retire_le_serveur_ses_connexions_et_ses_agents_exclusifs() {
    let (next, summary) = plan_registry_removal(&registry(), "far").unwrap();
    assert!(next["machines"].get("far").is_none());
    assert!(next["machines"].get("main").is_some());
    let ids: Vec<_> = next["routing_policy"]["connections"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| c["connection_id"].as_str().unwrap())
        .collect();
    assert_eq!(ids, ["codex-main"]);
    assert!(
        next["routing_policy"]["model_catalog"]
            .get("codex-far")
            .is_none()
    );
    assert!(
        next["routing_policy"]["model_catalog"]
            .get("antigravity-far")
            .is_none()
    );
    assert!(
        next["routing_policy"]["model_catalog"]
            .get("codex-main")
            .is_some()
    );
    assert!(
        next["routing_policy"]["machine_policies"]
            .get("far")
            .is_none()
    );
    assert_eq!(next["routing_policy"]["revision"], 8);
    // antigravity reste : le serveur « main » l'autorise encore.
    assert!(next["agents"].get("antigravity").is_some());
    assert!(next["agents"].get("codex-far").is_none());
    assert_eq!(summary["agent_types_removed"], json!(["codex-far"]));
    assert_eq!(summary["agent_types_kept_shared"], json!(["antigravity"]));
    assert_eq!(
        summary["connections"],
        json!(["antigravity-far", "codex-far"])
    );
}

#[test]
fn spec320_refuse_une_machine_absente_et_une_connexion_encore_citee() {
    let error = plan_registry_removal(&registry(), "absent").unwrap_err();
    assert!(error.starts_with("machine_not_in_federation"), "{error}");
    let mut cited = registry();
    cited["routing_policy"]["machine_policies"]["main"] =
        json!({"lightweight_decision": {"connection_id": "codex-far"}});
    let error = plan_registry_removal(&cited, "far").unwrap_err();
    assert!(error.starts_with("connection_still_referenced"), "{error}");
    assert!(
        error.contains("/routing_policy/machine_policies/main/lightweight_decision/connection_id"),
        "{error}"
    );
}
