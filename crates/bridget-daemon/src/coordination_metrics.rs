//! Rejeu local borné de remises confirmées, hors chemin d'envoi.
//! Ne renvoie ni contenu ni identifiant. Le volume UTF-8 est une simulation,
//! pas un relevé de jetons facturés ni une preuve de lecture par le modèle.
use bridget_core::{BridgetMessage, MessageIntent};
use rusqlite::Connection;
use serde::Serialize;
use std::collections::HashSet;

#[derive(Default, Serialize, Debug, Clone)]
pub struct Coordination {
    deliveries: usize,
    recipients: usize,
    threads: usize,
    graphs: usize,
    original_bytes: usize,
    projected_bytes: usize,
    partial: bool,
    filtered: bool,
}

pub(crate) fn report(
    conn: &Connection,
    start: i64,
    now: i64,
    eligible: Option<&HashSet<&str>>,
) -> Option<Coordination> {
    // queue_rank est la clé primaire. Borner aussi le volume des corps, y compris
    // sur les anciens journaux sans index temporel des confirmations.
    let mut stmt = conn
        .prepare(
            "SELECT acked_at, recipient_agent,
        CASE WHEN length(message_bytes)<=65536 THEN message_bytes END
        FROM send_deliveries WHERE queue_rank >= (SELECT coalesce(min(queue_rank),0) FROM
        (SELECT queue_rank FROM send_deliveries ORDER BY queue_rank DESC LIMIT 4096))
        AND phase='acked' AND operation_kind='send' AND acked_at BETWEEN ?1 AND ?2
        ORDER BY queue_rank DESC",
        )
        .ok()?;
    let mut stats = Coordination {
        filtered: eligible.is_some(),
        ..Default::default()
    };
    let mut recipients = HashSet::new();
    let mut rows = stmt.query([start, now]).ok()?;
    let mut total = 0;
    while let Some(row) = rows.next().ok()? {
        let target = row.get_ref(1).ok()?.as_str().ok()?;
        if eligible.is_some_and(|ids| !ids.contains(target)) {
            continue;
        }
        let Ok(raw) = row.get_ref(2).ok()?.as_blob() else {
            stats.partial = true;
            continue;
        };
        total += raw.len();
        if total > 8 * 1024 * 1024 {
            stats.partial = true;
            break;
        }
        let Ok(m) = serde_json::from_slice::<BridgetMessage>(raw) else {
            stats.partial = true;
            continue;
        };
        if m.intent == Some(MessageIntent::StoreOnly) {
            continue;
        }
        recipients.insert(target.to_owned());
        stats.deliveries += 1;
        if let Some(compact) = bridget_core::coordination::notice(&m) {
            if m.thread_notice.is_some() {
                stats.threads += 1;
            } else {
                stats.graphs += 1;
            }
            stats.original_bytes += m.body.len();
            stats.projected_bytes += compact.len();
        }
    }
    stats.recipients = recipients.len();
    Some(stats)
}

#[test]
fn coordination_sample_respects_window_receipt_and_scope() {
    let c = Connection::open_in_memory().unwrap();
    c.execute_batch("CREATE TABLE send_deliveries(queue_rank INTEGER PRIMARY KEY,phase TEXT,operation_kind TEXT,acked_at INTEGER,recipient_agent TEXT,message_bytes BLOB)").unwrap();
    let mut m = BridgetMessage::new(
        "bridget",
        "a",
        bridget_core::coordination::thread_body("t", 4),
    );
    m.thread_notice = Some(bridget_core::ThreadNotice {
        version: 1,
        thread_id: "t".into(),
        through_seq: 4,
        generation: 1,
    });
    m.origin = Some(bridget_core::MessageOrigin::System);
    for (phase, ts, target) in [
        ("acked", 10, "a"),
        ("acked", 11, "b"),
        ("acked", 5, "a"),
        ("indeterminate", 11, "a"),
    ] {
        m.to = target.into();
        c.execute(
            "INSERT INTO send_deliveries VALUES(NULL,?1,'send',?2,?3,?4)",
            rusqlite::params![phase, ts, target, serde_json::to_vec(&m).unwrap()],
        )
        .unwrap();
    }
    let all = report(&c, 9, 12, None).unwrap();
    assert_eq!((all.recipients, all.threads, all.deliveries), (2, 2, 2));
    assert!(all.projected_bytes < all.original_bytes);
    let filtered = report(&c, 9, 12, Some(&HashSet::from(["b"]))).unwrap();
    assert_eq!(filtered.threads, 1);
    assert!(
        !serde_json::to_string(&all)
            .unwrap()
            .contains("bridget_thread")
    );
}
