//! Portées déclarées des outils ; aucune autorité de contrôle humain.
use serde_json::{Map, Value};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Scope {
    Reads,
    WritesOwnState,
    Sends,
    WritesThreads,
    Delegates,
    Publishes,
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct ToolScope {
    pub tool: &'static str,
    pub base: Scope,
    pub read_actions: &'static [&'static str],
    pub own_state_actions: &'static [&'static str],
}

pub(crate) const TOOL_SCOPES: &[ToolScope] = &[
    ToolScope {
        tool: "bridget_specialists",
        base: Scope::Delegates,
        read_actions: &[
            "profiles",
            "profile_versions",
            "list",
            "search",
            "get",
            "memory_recall",
            "memory_versions",
            "export",
            "request_status",
        ],
        own_state_actions: &[
            "request_approval",
            "capture_history",
            "attach_profile",
            "declare_roles",
            "propose_profile",
            "propose_revision",
            "memory_write",
            "memory_correct",
            "memory_forget",
        ],
    },
    ToolScope {
        tool: "bridget_refresh_models",
        base: Scope::WritesOwnState,
        read_actions: &[],
        own_state_actions: &[],
    },
    ToolScope {
        tool: "bridget_read_commit_file",
        base: Scope::WritesOwnState,
        read_actions: &[],
        own_state_actions: &[],
    },
    ToolScope {
        tool: "bridget_ask_user",
        base: Scope::WritesOwnState,
        read_actions: &["status", "wait"],
        own_state_actions: &["create", "cancel", "acknowledge"],
    },
    ToolScope {
        tool: "bridget_cancel",
        base: Scope::Sends,
        read_actions: &[],
        own_state_actions: &[],
    },
    ToolScope {
        tool: "bridget_capabilities",
        base: Scope::Reads,
        read_actions: &[],
        own_state_actions: &[],
    },
    ToolScope {
        tool: "bridget_control_status",
        base: Scope::Reads,
        read_actions: &[],
        own_state_actions: &[],
    },
    ToolScope {
        tool: "bridget_auto_delegate",
        base: Scope::Delegates,
        read_actions: &[],
        own_state_actions: &[],
    },
    ToolScope {
        tool: "bridget_delegate_graph",
        base: Scope::Delegates,
        read_actions: &[],
        own_state_actions: &[],
    },
    ToolScope {
        tool: "bridget_graph_status",
        base: Scope::Reads,
        read_actions: &[],
        own_state_actions: &[],
    },
    ToolScope {
        tool: "bridget_graph_cancel",
        base: Scope::Delegates,
        read_actions: &[],
        own_state_actions: &[],
    },
    ToolScope {
        tool: "bridget_delegate",
        base: Scope::Delegates,
        read_actions: &[],
        own_state_actions: &[],
    },
    ToolScope {
        tool: "bridget_dnd",
        base: Scope::WritesOwnState,
        read_actions: &[],
        own_state_actions: &[],
    },
    ToolScope {
        tool: "bridget_domain",
        base: Scope::WritesOwnState,
        read_actions: &[],
        own_state_actions: &[],
    },
    ToolScope {
        tool: "bridget_attach_project",
        base: Scope::WritesOwnState,
        read_actions: &[],
        own_state_actions: &[],
    },
    ToolScope {
        tool: "bridget_events",
        base: Scope::WritesOwnState,
        read_actions: &["types", "list", "missed"],
        own_state_actions: &["sub", "unsub"],
    },
    ToolScope {
        tool: "bridget_handoff",
        base: Scope::Sends,
        read_actions: &["preview"],
        own_state_actions: &[],
    },
    ToolScope {
        tool: "bridget_journal",
        base: Scope::Sends,
        read_actions: &[],
        own_state_actions: &[],
    },
    ToolScope {
        tool: "bridget_ledger",
        base: Scope::Reads,
        read_actions: &[],
        own_state_actions: &[],
    },
    ToolScope {
        tool: "bridget_publish_artifact",
        base: Scope::Publishes,
        read_actions: &[],
        own_state_actions: &[],
    },
    ToolScope {
        tool: "bridget_queue",
        base: Scope::Sends,
        read_actions: &["list"],
        own_state_actions: &[],
    },
    ToolScope {
        tool: "bridget_read_artifact",
        base: Scope::Reads,
        read_actions: &[],
        own_state_actions: &[],
    },
    ToolScope {
        tool: "bridget_rename",
        base: Scope::WritesOwnState,
        read_actions: &[],
        own_state_actions: &[],
    },
    ToolScope {
        tool: "bridget_request_wait",
        base: Scope::Reads,
        read_actions: &[],
        own_state_actions: &[],
    },
    ToolScope {
        tool: "bridget_runtime",
        base: Scope::WritesOwnState,
        read_actions: &[],
        own_state_actions: &[],
    },
    ToolScope {
        tool: "bridget_send",
        base: Scope::Sends,
        read_actions: &[],
        own_state_actions: &[],
    },
    ToolScope {
        tool: "bridget_status",
        base: Scope::Reads,
        read_actions: &[],
        own_state_actions: &[],
    },
    // Même la lecture utilise une autorisation de pilotage et avance le numéro du geste.
    ToolScope {
        tool: "bridget_navigateur",
        base: Scope::Sends,
        read_actions: &[],
        own_state_actions: &[],
    },
    ToolScope {
        tool: "bridget_usage",
        base: Scope::Reads,
        read_actions: &[],
        own_state_actions: &[],
    },
    ToolScope {
        tool: "bridget_tool_schema",
        base: Scope::Reads,
        read_actions: &[],
        own_state_actions: &[],
    },
    ToolScope {
        tool: "bridget_task_ack",
        base: Scope::WritesOwnState,
        read_actions: &[],
        own_state_actions: &[],
    },
    ToolScope {
        tool: "bridget_task_cancel",
        base: Scope::Delegates,
        read_actions: &[],
        own_state_actions: &[],
    },
    ToolScope {
        tool: "bridget_task_repair_workspace",
        base: Scope::Delegates,
        read_actions: &[],
        own_state_actions: &[],
    },
    ToolScope {
        tool: "bridget_task_continue",
        base: Scope::Delegates,
        read_actions: &[],
        own_state_actions: &[],
    },
    ToolScope {
        tool: "bridget_task_respond",
        base: Scope::Sends,
        read_actions: &[],
        own_state_actions: &[],
    },
    ToolScope {
        tool: "bridget_task_status",
        base: Scope::Reads,
        read_actions: &[],
        own_state_actions: &[],
    },
    ToolScope {
        tool: "bridget_task_wait",
        base: Scope::Reads,
        read_actions: &[],
        own_state_actions: &[],
    },
    ToolScope {
        tool: "bridget_thread",
        base: Scope::WritesThreads,
        read_actions: &["list", "show", "history"],
        own_state_actions: &["read", "ack", "catch_up"],
    },
    ToolScope {
        tool: "bridget_wake",
        base: Scope::Sends,
        read_actions: &[],
        own_state_actions: &["list", "cancel"],
    },
    ToolScope {
        tool: "bridget_who",
        base: Scope::Reads,
        read_actions: &[],
        own_state_actions: &[],
    },
    ToolScope {
        tool: "guichet_delegate",
        base: Scope::Delegates,
        read_actions: &[],
        own_state_actions: &[],
    },
    ToolScope {
        tool: "guichet_objective_close",
        base: Scope::Delegates,
        read_actions: &[],
        own_state_actions: &[],
    },
    ToolScope {
        tool: "guichet_registre_add",
        base: Scope::Delegates,
        read_actions: &[],
        own_state_actions: &[],
    },
    ToolScope {
        tool: "guichet_request_status",
        base: Scope::Reads,
        read_actions: &[],
        own_state_actions: &[],
    },
];

/// O(1) : table statique et listes d'actions fixes, sans donnée utilisateur.
/// Un outil inconnu ne reçoit aucune portée implicite.
pub(crate) fn scope_of(tool: &str, arguments: &Map<String, Value>) -> Option<Scope> {
    let entry = TOOL_SCOPES.iter().find(|entry| entry.tool == tool)?;
    if tool == "bridget_queue" && !arguments.contains_key("action") {
        return Some(Scope::Reads);
    }
    if tool == "bridget_wake"
        && arguments.get("action").and_then(Value::as_str) == Some("schedule")
        && arguments
            .get("target")
            .and_then(Value::as_object)
            .is_some_and(|target| {
                target.len() == 1 && target.get("kind").and_then(Value::as_str) == Some("self")
            })
    {
        return Some(Scope::WritesOwnState);
    }
    if tool == "bridget_journal" && arguments.get("to").is_none_or(Value::is_null) {
        return Some(Scope::Reads);
    }
    if let Some(action) = arguments.get("action").and_then(Value::as_str) {
        if entry.read_actions.contains(&action) {
            return Some(Scope::Reads);
        }
        if entry.own_state_actions.contains(&action) {
            return Some(Scope::WritesOwnState);
        }
    }
    Some(entry.base)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeSet;

    // Trois usages réels : couverture, cohérence des annotations, outil factice.
    fn inventory_matches(tools: &[Value]) -> bool {
        let published: BTreeSet<_> = tools
            .iter()
            .filter_map(|tool| tool["name"].as_str())
            .collect();
        let declared: BTreeSet<_> = TOOL_SCOPES.iter().map(|entry| entry.tool).collect();
        published.len() == tools.len()
            && declared.len() == TOOL_SCOPES.len()
            && published == declared
    }

    #[test]
    fn mcp158_scopes_couvrent_tous_les_outils() {
        let tools = crate::mcp::tools();
        assert!(
            inventory_matches(&tools),
            "chaque outil doit avoir une portée, et réciproquement"
        );
        for tool in tools {
            assert!(scope_of(tool["name"].as_str().unwrap(), &Map::new()).is_some());
        }
        assert_eq!(
            scope_of("bridget_auto_delegate", &Map::new()),
            Some(Scope::Delegates)
        );
        assert_eq!(scope_of("bridget_queue", &Map::new()), Some(Scope::Reads));
        assert_eq!(
            scope_of(
                "bridget_queue",
                serde_json::json!({"action":"list"}).as_object().unwrap()
            ),
            Some(Scope::Reads)
        );
        for action in ["cancel", "reorder", "promote"] {
            assert_eq!(
                scope_of(
                    "bridget_queue",
                    serde_json::json!({"action":action}).as_object().unwrap()
                ),
                Some(Scope::Sends)
            );
        }
        assert_eq!(
            scope_of(
                "bridget_wake",
                serde_json::json!({"action":"schedule","target":{"kind":"self"}})
                    .as_object()
                    .unwrap()
            ),
            Some(Scope::WritesOwnState)
        );
        assert_eq!(scope_of("bridget_wake", serde_json::json!({"action":"schedule","target":{"kind":"agent","id":"15800000-0000-4000-8000-000000000001"}}).as_object().unwrap()), Some(Scope::Sends));
        assert_eq!(
            scope_of(
                "bridget_wake",
                serde_json::json!({"action":"list"}).as_object().unwrap()
            ),
            Some(Scope::WritesOwnState)
        );
        assert_eq!(
            scope_of(
                "bridget_wake",
                serde_json::json!({"action":"cancel"}).as_object().unwrap()
            ),
            Some(Scope::WritesOwnState)
        );
        assert_eq!(
            scope_of(
                "bridget_events",
                serde_json::json!({"action":"missed"}).as_object().unwrap()
            ),
            Some(Scope::Reads)
        );
    }

    #[test]
    fn mcp158_outil_sans_portee_echoue() {
        let mut tools = crate::mcp::tools();
        tools.push(serde_json::json!({"name":"outil_factice158"}));
        assert!(!inventory_matches(&tools));
        assert_eq!(scope_of("outil_factice158", &Map::new()), None);
    }

    #[test]
    fn mcp158_read_only_hint_correspond_a_la_base() {
        let tools = crate::mcp::tools();
        assert!(inventory_matches(&tools));
        for tool in tools {
            let name = tool["name"].as_str().unwrap();
            let entry = TOOL_SCOPES.iter().find(|entry| entry.tool == name).unwrap();
            assert_eq!(
                tool["annotations"]["readOnlyHint"].as_bool(),
                Some(entry.base == Scope::Reads),
                "{name}"
            );
        }
    }

    #[test]
    fn mcp158_journal_read_only_hint_faux() {
        let tool = crate::mcp::tools()
            .into_iter()
            .find(|tool| tool["name"] == "bridget_journal")
            .unwrap();
        assert_eq!(tool["annotations"]["readOnlyHint"], false);
        assert_eq!(scope_of("bridget_journal", &Map::new()), Some(Scope::Reads));
    }

    #[test]
    fn spec306_mcp_tool_schemas_have_unique_names_descriptions_and_objects() {
        let tools = crate::mcp::tools();
        assert!(inventory_matches(&tools));
        let mut seen = std::collections::HashSet::new();
        for tool in &tools {
            let name = tool["name"].as_str().expect("nom outil MCP requis");
            assert!(seen.insert(name), "doublon outil MCP: {name}");
            let desc = tool["description"].as_str().unwrap_or("");
            assert!(!desc.trim().is_empty(), "description vide pour {name}");
            assert_eq!(
                tool["inputSchema"]["type"].as_str(),
                Some("object"),
                "inputSchema doit être un object pour {name}"
            );
        }
    }
}
