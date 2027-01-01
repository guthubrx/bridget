//! Projection éphémère d'un message remis. Un processus enveloppe une session.
//! Ni corps, ni titre du fil, ni nouveau champ dans le journal sur disque.
use bridget_core::{BridgetMessage, MessageOrigin};
use std::collections::VecDeque;
use std::io::{IsTerminal, Write};
use std::sync::Mutex;

#[derive(Clone, Debug)]
struct Source {
    name: String,
    collective: bool,
    receipt_only: bool,
}
fn label(name: &str) -> Option<String> {
    if name.chars().any(|c| {
        c.is_control()
            || matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}'|'\u{2028}'|'\u{2029}')
    }) {
        return None;
    }
    let short = name.split_whitespace().collect::<Vec<_>>().join(" ");
    if short.is_empty()
        || short == "Agent"
        || short.starts_with("Agent (")
        || uuid::Uuid::parse_str(&short).is_ok()
    {
        return None;
    }
    Some(short.chars().take(64).collect())
}
fn source(message: &BridgetMessage, receipt_only: bool) -> Option<Source> {
    let collective = message.thread_notice.is_some();
    let name =
        if collective && message.origin == Some(MessageOrigin::System) && message.from == "bridget"
        {
            message.thread_requester.as_deref()?
        } else if !collective
            && matches!(message.origin, None | Some(MessageOrigin::Agent))
            && uuid::Uuid::parse_str(&message.from).is_ok()
        {
            message.from_display_name.as_deref()?
        } else {
            return None;
        };
    Some(Source {
        name: label(name)?,
        collective,
        receipt_only,
    })
}

static SENT: Mutex<VecDeque<(String, Source)>> = Mutex::new(VecDeque::new());
pub(super) fn remember(message: &BridgetMessage, receipt_only: bool) {
    let mut sent = SENT.lock().unwrap_or_else(|e| e.into_inner());
    sent.retain(|(id, _)| id != &message.id);
    if let Some(s) = source(message, receipt_only) {
        if sent.len() >= 64 {
            sent.pop_front();
        }
        sent.push_back((message.id.clone(), s));
    }
}
fn lookup(id: &str) -> Option<Source> {
    SENT.lock()
        .unwrap_or_else(|e| e.into_inner())
        .iter()
        .rev()
        .find(|(k, _)| k == id)
        .map(|(_, s)| s.clone())
}

// Les deux sorties de lecture (historique et direct) passent ici avant
// fragmentation. Ne pas décoder ni réécrire les sorties des outils.
pub(super) fn decorate(mut bytes: Vec<u8>) -> Vec<u8> {
    if SENT.lock().unwrap_or_else(|e| e.into_inner()).is_empty() {
        return bytes;
    }
    let Some(end) = bytes.iter().rposition(|b| !b.is_ascii_whitespace()) else {
        return bytes;
    };
    if bytes[end] != b'}' {
        return bytes;
    }
    #[derive(serde::Deserialize)]
    struct Header<'a> {
        message_id: &'a str,
    }
    let Ok(header) = serde_json::from_slice::<Header>(&bytes) else {
        return bytes;
    };
    let Some(s) = lookup(header.message_id) else {
        return bytes;
    };
    let field =
        serde_json::json!({"name":s.name,"collective":s.collective,"receiptOnly":s.receipt_only});
    let suffix = format!(",\"workSource\":{field}");
    bytes.splice(end..end, suffix.bytes());
    bytes
}

static TITLE: Mutex<Option<String>> = Mutex::new(None);
fn terminal_title(text: &str) {
    let mut out = std::io::stdout().lock();
    let _ = write!(out, "\x1b]2;{text}\x07");
    let _ = out.flush();
}
pub(super) fn show(id: &str) {
    if !std::io::stdout().is_terminal() {
        return;
    }
    let Some(s) = lookup(id) else {
        clear(None);
        return;
    };
    let mut active = TITLE.lock().unwrap_or_else(|e| e.into_inner());
    let prefix = if s.receipt_only {
        "Message de"
    } else {
        "Travaille pour"
    };
    let suffix = if s.collective {
        " · Fil collectif"
    } else {
        ""
    };
    terminal_title(&format!("{prefix} {}{suffix}", s.name));
    *active = Some(id.to_owned());
}
pub(crate) fn clear(id: Option<&str>) {
    let mut active = TITLE.lock().unwrap_or_else(|e| e.into_inner());
    if active.is_some() && (id.is_none() || active.as_deref() == id) {
        terminal_title("Bridget");
        *active = None;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn work_source_relay_only_for_known_message() {
        let mut m = BridgetMessage::new(uuid::Uuid::new_v4().to_string(), "dest", "secret");
        m.from_display_name = Some("Michel".into());
        remember(&m, false);
        let entry = serde_json::json!({"message_id":m.id,"event":"update","seq":4});
        let data = serde_json::to_vec(&entry).unwrap();
        let result: serde_json::Value = serde_json::from_slice(&decorate(data.clone())).unwrap();
        assert_eq!(result["workSource"]["name"], "Michel");
        assert_eq!(result["workSource"]["collective"], false);
        assert!(!result.to_string().contains("secret"));
        m.origin = Some(MessageOrigin::Human);
        remember(&m, false);
        assert_eq!(decorate(data.clone()), data);
        // Une réponse directe entre agents (in_reply_to présent) conserve aussi workSource.
        let mut reply = BridgetMessage::new(uuid::Uuid::new_v4().to_string(), "dest", "ok");
        reply.from_display_name = Some("Sophie".into());
        reply.in_reply_to = Some("mcp-12345-abc".into());
        remember(&reply, false);
        let reply_entry = serde_json::json!({"message_id":reply.id,"event":"update","seq":5});
        let reply_out: serde_json::Value =
            serde_json::from_slice(&decorate(serde_json::to_vec(&reply_entry).unwrap())).unwrap();
        assert_eq!(reply_out["workSource"]["name"], "Sophie");
        assert_eq!(reply_out["workSource"]["collective"], false);
    }
    #[test]
    fn work_source_title_safe_and_typed() {
        let mut m = BridgetMessage::new("bridget", "dest", "Message de Paul");
        m.origin = Some(MessageOrigin::System);
        m.thread_notice = Some(bridget_core::ThreadNotice {
            version: 1,
            thread_id: uuid::Uuid::new_v4().to_string(),
            through_seq: 2,
            generation: 1,
        });
        m.thread_requester = Some("Jean\x1b]2;Faux\x07".into());
        assert!(source(&m, true).is_none());
        m.thread_requester = Some("Michel".into());
        let s = source(&m, true).unwrap();
        assert!(s.receipt_only && s.collective);
        assert_eq!(s.name, "Michel");
        m.thread_notice = None;
        assert!(source(&m, true).is_none());
    }
}
