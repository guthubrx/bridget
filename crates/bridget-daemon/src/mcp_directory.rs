//! Pages de l'annuaire MCP. Filtrage de présentation seulement : l'annuaire
//! natif authentifié continue de fixer le périmètre visible avant pagination.
use super::*;
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use bridget_transport::protocol::{CommunicationDirectoryScope, ScopedAgentInfo};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
pub(super) const MAX_PAGE: usize = 24 * 1024;
pub(super) const MIN_LIMIT: u64 = 1;
pub(super) const MAX_LIMIT: u64 = 100;
pub(super) const DEFAULT_LIMIT: u64 = 20;

#[derive(Debug)]
pub(super) enum InvalidOption {
    Limit,
    Other(&'static str),
}

#[derive(Debug)]
pub(super) struct Options {
    limit: usize,
    stopped: bool,
    name: Option<String>,
    cursor: Option<String>,
    view: &'static str,
}
fn invalid(s: &str) -> ToolError {
    ToolError::InvalidParams(s.into())
}
impl Options {
    pub(super) fn parse(a: &serde_json::Map<String, Value>) -> Result<Self, InvalidOption> {
        let limit = match a.get("limit") {
            None => DEFAULT_LIMIT,
            Some(v) => v
                .as_u64()
                .filter(|v| (MIN_LIMIT..=MAX_LIMIT).contains(v))
                .ok_or(InvalidOption::Limit)?,
        } as usize;
        let stopped = match a.get("include_stopped") {
            None => false,
            Some(Value::Bool(v)) => *v,
            _ => return Err(InvalidOption::Other("include_stopped doit être un booléen")),
        };
        let cursor = match a.get("cursor") {
            None => None,
            Some(Value::String(s)) if !s.is_empty() && s.len() <= 1024 => Some(s.clone()),
            _ => {
                return Err(InvalidOption::Other(
                    "cursor doit être le next_cursor reçu, au plus 1024 octets",
                ));
            }
        };
        if let Some(Value::String(s)) = a.get("domain")
            && (s.len() > 256 || s.chars().any(char::is_control))
        {
            return Err(InvalidOption::Other(
                "domain doit rester borné à 256 octets sans contrôle",
            ));
        }
        let name = match a.get("name") {
            Some(Value::String(s))
                if !s.trim().is_empty()
                    && s.chars().count() <= 180
                    && !s.chars().any(char::is_control) =>
            {
                Some(s.trim().to_lowercase())
            }
            Some(_) => {
                return Err(InvalidOption::Other(
                    "Indiquez un nom de profil de 1 à 180 caractères.",
                ));
            }
            None => None,
        };
        let view = match a.get("view") {
            None if name.is_some() => "compact",
            None => "full",
            Some(Value::String(v))
                if v == "self"
                    && name.is_none()
                    && cursor.is_none()
                    && !a.contains_key("domain") =>
            {
                "self"
            }
            Some(Value::String(v)) if v == "compact" => "compact",
            Some(Value::String(v)) if v == "full" => "full",
            _ => {
                return Err(InvalidOption::Other(
                    "view attend compact, full ou self seul, sans name, domain ni cursor.",
                ));
            }
        };
        Ok(Self {
            view,
            name,
            limit,
            stopped,
            cursor,
        })
    }
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Cursor {
    version: u8,
    query: String,
    after: String,
}
fn encode(after: &str, query: &str) -> String {
    URL_SAFE_NO_PAD.encode(
        serde_json::to_vec(&Cursor {
            version: 1,
            query: query.into(),
            after: after.into(),
        })
        .unwrap(),
    )
}
pub(super) fn page(
    mut agents: Vec<ScopedAgentInfo>,
    o: &Options,
    domain: Option<&str>,
    scope: CommunicationDirectoryScope,
    mut base: Value,
) -> Result<Value, ToolError> {
    if o.view == "self" {
        if let Some(fields) = base.as_object_mut() {
            fields.remove("mailboxes");
        }
        base["live"] = json!(true);
        return Ok(base);
    }
    let query = format!(
        "{:x}",
        Sha256::digest(serde_json::to_vec(&(scope, domain, o.stopped, &o.name)).unwrap())
    );
    let after = match &o.cursor {
        None => None,
        Some(text) => {
            let bytes = URL_SAFE_NO_PAD
                .decode(text)
                .map_err(|_| invalid("who_cursor_invalid : recopier next_cursor"))?;
            let c: Cursor = serde_json::from_slice(&bytes)
                .map_err(|_| invalid("who_cursor_invalid : recopier next_cursor"))?;
            if c.version != 1
                || c.query != query
                || c.after.is_empty()
                || c.after.len() > 256
                || c.after.chars().any(char::is_control)
            {
                return Err(invalid(
                    "who_cursor_invalid : conserver name, scope, domain et include_stopped de la page précédente",
                ));
            }
            Some(c.after)
        }
    };
    agents.retain(|a| {
        (o.stopped || a.agent.state != "stopped")
            && domain.is_none_or(|d| a.agent.domain.as_deref() == Some(d))
    });
    let matches = |name: &str| {
        o.name
            .as_ref()
            .is_none_or(|n| name.to_lowercase().contains(n))
    };
    let mut entries = Vec::new();
    if let Some(Value::Array(mailboxes)) = base.as_object_mut().and_then(|b| b.remove("mailboxes"))
        && domain.is_none()
    {
        for mailbox in mailboxes {
            if matches(mailbox["display_name"].as_str().unwrap_or_default()) {
                // Préfixes distincts pour paginer les deux listes avec un seul curseur.
                entries.push((
                    format!("0:{}", mailbox["address"].as_str().unwrap_or_default()),
                    true,
                    mailbox,
                ));
            }
        }
    }
    for a in agents
        .into_iter()
        .filter(|a| matches(&a.agent.display_name))
    {
        let id = format!("1:{}", a.agent.agent_id);
        let entry = if o.view == "compact" {
            json!({"agent_id":a.agent.agent_id,"display_name":a.agent.display_name,"state":a.agent.state,
                "domain":a.agent.domain,"host":a.agent.host,"agent_type":a.agent.agent_type,
                "communication_project":a.communication_project,"project_relation":a.project_relation})
        } else {
            serde_json::to_value(a).map_err(|_| invalid("who_entry_unavailable"))?
        };
        entries.push((id, false, entry));
    }
    entries.sort_by(|a, b| a.0.cmp(&b.0));
    base["total_matching"] = json!(entries.len());
    base["live"] = json!(true);
    let mut selected = Vec::new();
    let mut contacts = Vec::new();
    let mut last = None;
    let mut more = false;
    for (id, mail, entry) in entries {
        if after.as_ref().is_some_and(|prev| &id <= prev) {
            continue;
        }
        if selected.len() + contacts.len() >= o.limit {
            more = true;
            break;
        }
        if mail {
            contacts.push(entry)
        } else {
            selected.push(entry)
        }
        base["agents"] = json!(selected);
        base["mailboxes"] = json!(contacts);
        // Réserver dès maintenant le plus grand en-tête de continuation.
        base["has_more"] = json!(true);
        base["next_cursor"] = json!(encode(&id, &query));
        if serde_json::to_vec(&base)
            .map_err(|_| invalid("who_page_unavailable"))?
            .len()
            > MAX_PAGE
        {
            if mail {
                contacts.pop();
            } else {
                selected.pop();
            }
            if selected.is_empty() && contacts.is_empty() {
                return Err(invalid(
                    "who_entry_too_large : une présence dépasse le budget de 24 Kio. Transmettre ce refus au responsable Bridget ; aucun élément n’a été tronqué.",
                ));
            }
            more = true;
            break;
        }
        last = Some(id);
    }
    base["mailboxes"] = json!(contacts);
    base["agents"] = json!(selected);
    base["has_more"] = json!(more);
    base["next_cursor"] = if more {
        json!(encode(last.as_deref().unwrap(), &query))
    } else {
        Value::Null
    };
    if serde_json::to_vec(&base)
        .map_err(|_| invalid("who_page_unavailable"))?
        .len()
        > MAX_PAGE
    {
        return Err(invalid(
            "who_page_too_large : métadonnées de l’annuaire hors budget, transmettre au responsable Bridget",
        ));
    }
    Ok(base)
}
#[cfg(test)]
mod tests {
    use super::*;
    use bridget_transport::protocol::ProjectRelation;
    fn agents(n: usize, state: &str, size: usize) -> Vec<ScopedAgentInfo> {
        (0..n)
            .map(|i| ScopedAgentInfo {
                tracking: None,
                agent: serde_json::from_value(json!({"agent_id":format!("{state}-{i:06}"),
                "display_name":"x".repeat(size),"agent_type":"codex","connection_id":"conn",
                "host":"fixture","transport":"codex_app_server","state":state,
                "last_seen_secs":0,"reconnect_count":0,"domain":"fixture","persistent":false}))
                .unwrap(),
                communication_project: None,
                project_relation: ProjectRelation::Unknown,
            })
            .collect()
    }
    fn base() -> Value {
        json!({"scope":"global","project":null,"project_warnings":[]})
    }
    #[test]
    fn coordination_identity_and_lookup_preserve_ambiguity() {
        let read = |args: Value| {
            page(
                agents(2, "connected", 4),
                &Options::parse(args.as_object().unwrap()).unwrap(),
                None,
                CommunicationDirectoryScope::Global,
                json!({"parent":{"agent_id":"p"},"mailboxes":[]}),
            )
            .unwrap()
        };
        let own = read(json!({"view":"self"}));
        assert_eq!(own["parent"]["agent_id"], "p");
        assert!(own.get("agents").is_none() && own.get("mailboxes").is_none());
        let brief = read(json!({"name":"xxx"}));
        let full = read(json!({"name":"xxx","view":"full"}));
        assert_eq!(brief["total_matching"], 2);
        assert_eq!(
            brief["agents"][1]["agent_id"],
            full["agents"][1]["agent_id"]
        );
        assert!(brief.to_string().len() < full.to_string().len());
        assert!(Options::parse(json!({"view":"self","name":"x"}).as_object().unwrap()).is_err());
    }
    #[test]
    fn spec211_who_permanent_profiles_keep_distinct_addresses() {
        let mut args = json!({"name":"jAcK","limit":1});
        let p = |args: &Value| {
            let o = Options::parse(args.as_object().unwrap()).unwrap();
            page(
                agents(1, "connected", 2),
                &o,
                None,
                CommunicationDirectoryScope::Global,
                json!({"mailboxes":[
                {"display_name":"Jack","address":"b"},{"display_name":"Jack","address":"a"},{"display_name":"Joe","address":"c"}]}),
            )
        };
        let first = p(&args).unwrap();
        assert_eq!(first["total_matching"], 2);
        assert_eq!(first["mailboxes"][0]["address"], "a");
        args["cursor"] = first["next_cursor"].clone();
        assert_eq!(p(&args).unwrap()["mailboxes"][0]["address"], "b");
        args["name"] = json!("Joe");
        assert!(p(&args).is_err());
    }
    #[test]
    fn spec211_who_filters_history_and_pages_without_loss() {
        let mut data = agents(1200, "stopped", 100);
        data.extend(agents(51, "connected", 100));
        let mut args = json!({"limit":20});
        let mut ids = Vec::new();
        loop {
            let o = Options::parse(args.as_object().unwrap()).unwrap();
            let p = page(
                data.clone(),
                &o,
                None,
                CommunicationDirectoryScope::Global,
                base(),
            )
            .unwrap();
            assert!(serde_json::to_vec(&p).unwrap().len() <= MAX_PAGE);
            assert_eq!(p["total_matching"], 51);
            for a in p["agents"].as_array().unwrap() {
                ids.push(a["agent_id"].as_str().unwrap().to_string());
            }
            if p["has_more"] == false {
                break;
            }
            args["cursor"] = p["next_cursor"].clone();
        }
        assert_eq!(ids.len(), 51);
        ids.sort();
        ids.dedup();
        assert_eq!(ids.len(), 51);
        let o = Options::parse(json!({"include_stopped":true}).as_object().unwrap()).unwrap();
        assert_eq!(
            page(data, &o, None, CommunicationDirectoryScope::Global, base()).unwrap()["total_matching"],
            1251
        );
    }
    #[test]
    fn spec211_who_cursor_filters_and_byte_budget_are_checked() {
        let o = Options::parse(json!({"limit":100}).as_object().unwrap()).unwrap();
        let p = page(
            agents(100, "connected", 1000),
            &o,
            None,
            CommunicationDirectoryScope::Global,
            base(),
        )
        .unwrap();
        assert_eq!(p["has_more"], true);
        assert!(p["agents"].as_array().unwrap().len() < 100);
        assert!(serde_json::to_vec(&p).unwrap().len() <= MAX_PAGE);
        let q = Options::parse(json!({"cursor":p["next_cursor"]}).as_object().unwrap()).unwrap();
        assert!(
            page(
                agents(100, "connected", 1000),
                &q,
                Some("other"),
                CommunicationDirectoryScope::Global,
                base()
            )
            .is_err()
        );
        assert!(
            page(
                agents(1, "connected", MAX_PAGE),
                &o,
                None,
                CommunicationDirectoryScope::Global,
                base()
            )
            .is_err()
        );
        for a in [
            json!({"limit":0}),
            json!({"limit":101}),
            json!({"include_stopped":null}),
            json!({"cursor":""}),
        ] {
            assert!(Options::parse(a.as_object().unwrap()).is_err());
        }
    }
}
