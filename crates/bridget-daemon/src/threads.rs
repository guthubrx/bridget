//! Session 102 — règles métier des fils inter-agents.
//!
//! Le daemon est l'autorité : identité attestée en amont, appartenance et
//! rejeu décidés ici et dans `store::threads` sous transaction. Trois faits
//! distincts et jamais confondus : `posted` (contribution durable),
//! `dispatched` (alerte injectée chez un membre visé) et `acknowledged`
//! (page confirmée par un membre). Aucune lecture du corps pour y chercher des
//! mentions : seules les cibles structurées comptent.

use crate::store::threads::{
    AckOutcome, AddMembers, CatchUpOutcome, CloseThread, CreateThread, HistoryOutcome, NotifySpec,
    PostEntry, ReadOutcome, ReadRequest, ThreadLimits, ThreadRefusal, ThreadTxOutcome, WakeRow,
};
use crate::store::{Store, StoreError};
use bridget_transport::protocol::{
    ProjectWarning, THREAD_CONTRACT_VERSION, ThreadAction, ThreadEntryKind, ThreadNotify,
    ThreadRequest, ThreadResult,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

// Bornes V1 (contracts/thread-api.md). Constantes partagées, pas d'options.
pub(crate) const MIN_MEMBERS: usize = 2;
pub(crate) const MAX_MEMBERS: usize = 256;
pub(crate) const TITLE_MAX_CHARS: usize = 160;
pub(crate) const BODY_MAX_BYTES: usize = 16 * 1024;
pub(crate) const ACTION_MAX_BYTES: usize = 2048;
pub(crate) const PAGE_DEFAULT: u32 = 50;
pub(crate) const PAGE_MAX: u32 = 200;
/// JSON complet d'une page, reçu et métadonnées compris.
pub(crate) const PAGE_MAX_BYTES: usize = 60 * 1024;
/// Réserve pour les métadonnées bornées de page ; le reste va aux entrées.
pub(crate) const PAGE_METADATA_RESERVE_BYTES: usize = 12 * 1024;
/// Une entrée sérialisée doit tenir seule dans une page.
pub(crate) const ENTRY_MAX_JSON_BYTES: usize = PAGE_MAX_BYTES - PAGE_METADATA_RESERVE_BYTES;
pub(crate) const RECEIPT_TTL_SECS: i64 = 10 * 60;
pub(crate) const LIST_DEFAULT: u32 = 20;
pub(crate) const LIST_MAX: u32 = 100;
pub(crate) const LIMITS: ThreadLimits = ThreadLimits {
    max_threads: 256,
    max_open_per_creator: 32,
    max_entries_per_thread: 10_000,
    max_body_bytes_per_thread: 16 * 1024 * 1024,
    max_body_bytes_total: 128 * 1024 * 1024,
};
/// Sollicitations : départs par seconde, lot par tick, délai d'injection.
pub(crate) const WAKE_DEPARTURES_PER_SEC: u32 = 5;
pub(crate) const WAKE_BATCH: u32 = 16;
pub(crate) const WAKE_INJECTION_DEADLINE_SECS: i64 = 120;
pub(crate) const THREAD_NOTICE_VERSION: u16 = 1;

/// Faits d'annuaire fournis par le daemon pour `show` ; jamais des curseurs.
#[derive(Debug, Clone, Copy, Default)]
pub(crate) struct MemberFacts {
    pub dormant: bool,
    pub connected: Option<bool>,
    pub thread_notice_version: Option<u16>,
}

/// Regard du daemon sur l'annuaire durable, injecté pour rester testable.
pub(crate) trait Directory {
    fn known_agent(&self, agent_id: &str) -> bool;
    fn member_facts(&self, agent_id: &str) -> MemberFacts;
    fn communication_scope(
        &self,
        actor: &str,
        members: &[String],
        reason: Option<&str>,
    ) -> Result<Vec<ProjectWarning>, Value> {
        let mut warnings = Vec::new();
        for member in members.iter().filter(|member| member.as_str() != actor) {
            warnings.extend(
                crate::communication::project_scope(None, None, member, reason)
                    .map_err(|detail| error("invalid_cross_project_reason", detail, false))?,
            );
        }
        Ok(warnings)
    }
}

pub(crate) fn error(code: &str, detail: impl Into<String>, retryable: bool) -> Value {
    json!({
        "status": "error",
        "code": code,
        "detail": detail.into(),
        "retryable": retryable,
    })
}

fn result(value: Value) -> ThreadResult {
    ThreadResult {
        version: THREAD_CONTRACT_VERSION,
        result: value,
    }
}

/// O(log T + P log E + M), P ≤200, M ≤16. Aucun reçu ni écriture.
pub(crate) fn human_view(
    store: &Store,
    actor: &str,
    action: &bridget_transport::protocol::HumanThreadViewAction,
) -> bridget_transport::protocol::HumanThreadViewResult {
    use bridget_transport::protocol::{
        HUMAN_THREAD_VIEW_MAX_BYTES, HUMAN_THREAD_VIEW_VERSION, HumanRecentThreadSummary,
        HumanThreadEntry, HumanThreadMember, HumanThreadState as S, HumanThreadSummary,
        HumanThreadViewAction as A, HumanThreadViewError as E, HumanThreadViewOutcome as O,
        HumanThreadViewResult as R,
    };
    const MAX_SEQ: u64 = 9_007_199_254_740_991;
    let outcome = (|| -> Result<R, E> {
        let invalid = || E::InvalidRequest;
        let limit = |value, default, max| page_limit(value, default, max).map_err(|_| invalid());
        let uuid = |value: &str| canonical_uuid(value).ok_or_else(invalid);
        let result = match action {
            A::ListRecent {
                limit: requested,
                after,
            } => {
                let limit = limit(*requested, LIST_DEFAULT, LIST_MAX)?;
                let cursor = after
                    .as_deref()
                    .map(parse_recent_cursor)
                    .transpose()
                    .map_err(|_| invalid())?;
                let (threads, next_after) = store
                    .thread_list_recent(
                        actor,
                        limit,
                        cursor.as_ref().map(|(date, id)| (*date, id.as_str())),
                    )
                    .map_err(|_| E::StorageUnavailable)?;
                let ids = threads
                    .iter()
                    .map(|t| t.summary.thread_id.clone())
                    .collect::<Vec<_>>();
                let mut members = store
                    .thread_members_with_names(actor, &ids)
                    .map_err(|_| E::StorageUnavailable)?;
                let threads = threads
                    .into_iter()
                    .map(|t| {
                        if t.last_activity_at < 0 || t.last_activity_at as u64 > MAX_SEQ {
                            return Err(E::StorageUnavailable);
                        }
                        Ok(HumanRecentThreadSummary {
                            members: members.remove(&t.summary.thread_id).unwrap_or_default(),
                            thread_id: t.summary.thread_id,
                            title: t.summary.title,
                            creator_id: t.summary.creator_id,
                            state: if t.summary.closed { S::Closed } else { S::Open },
                            last_seq: t.summary.last_seq,
                            last_activity_at: t.last_activity_at,
                        })
                    })
                    .collect::<Result<Vec<_>, _>>()?;
                O::ListedRecent {
                    threads,
                    next_after,
                }
            }
            A::List {
                limit: requested,
                after_thread_id,
            } => {
                let limit = limit(*requested, LIST_DEFAULT, LIST_MAX)?;
                let after = after_thread_id.as_deref().map(uuid).transpose()?;
                let (threads, next_after) = store
                    .thread_list(actor, limit, after.as_deref())
                    .map_err(|_| E::StorageUnavailable)?;
                let ids = threads
                    .iter()
                    .map(|t| t.thread_id.clone())
                    .collect::<Vec<_>>();
                let mut members = store
                    .thread_members_with_names(actor, &ids)
                    .map_err(|_| E::StorageUnavailable)?;
                O::Listed {
                    threads: threads
                        .into_iter()
                        .map(|t| HumanThreadSummary {
                            members: members.remove(&t.thread_id).unwrap_or_default(),
                            thread_id: t.thread_id,
                            title: t.title,
                            creator_id: t.creator_id,
                            state: if t.closed { S::Closed } else { S::Open },
                            last_seq: t.last_seq,
                        })
                        .collect(),
                    next_after,
                }
            }
            A::Show { thread_id } => {
                let thread_id = uuid(thread_id)?;
                let view = store
                    .thread_show(actor, &thread_id)
                    .map_err(|_| E::StorageUnavailable)?
                    .map_err(|_| E::ThreadUnavailable)?;
                let mut grouped = store
                    .thread_members_with_names(actor, std::slice::from_ref(&thread_id))
                    .map_err(|_| E::StorageUnavailable)?;
                O::Shown {
                    thread_id,
                    title: view.thread.title,
                    creator_id: view.thread.creator_id,
                    state: if view.thread.closed_at.is_some() {
                        S::Closed
                    } else {
                        S::Open
                    },
                    created_at: view.thread.created_at,
                    closed_at: view.thread.closed_at,
                    last_seq: view.thread.last_seq,
                    members: grouped.remove(&view.thread.thread_id).unwrap_or_default(),
                }
            }
            A::History {
                thread_id,
                limit: requested,
                ..
            }
            | A::HistoryRecent {
                thread_id,
                limit: requested,
                ..
            } => {
                let thread_id = uuid(thread_id)?;
                let limit = limit(*requested, PAGE_DEFAULT, PAGE_MAX)?;
                let (from, page) = match action {
                    A::History {
                        from_seq, to_seq, ..
                    } => {
                        let from = from_seq.unwrap_or(1);
                        if from == 0
                            || from > MAX_SEQ
                            || to_seq.is_some_and(|to| to > MAX_SEQ || to.saturating_add(1) < from)
                        {
                            return Err(invalid());
                        }
                        (
                            from,
                            store.thread_history(
                                actor,
                                &thread_id,
                                from,
                                *to_seq,
                                limit,
                                PAGE_MAX_BYTES - PAGE_METADATA_RESERVE_BYTES,
                            ),
                        )
                    }
                    A::HistoryRecent {
                        before_seq, to_seq, ..
                    } => {
                        if before_seq.is_some_and(|n| n > MAX_SEQ)
                            || to_seq.is_some_and(|n| n > MAX_SEQ)
                        {
                            return Err(invalid());
                        }
                        (
                            0,
                            store.thread_history_recent(
                                actor,
                                &thread_id,
                                *before_seq,
                                *to_seq,
                                limit,
                                PAGE_MAX_BYTES - PAGE_METADATA_RESERVE_BYTES,
                            ),
                        )
                    }
                    _ => unreachable!("variante historique"),
                };
                let page = match page.map_err(|_| E::StorageUnavailable)? {
                    HistoryOutcome::Page(page) => page,
                    HistoryOutcome::Refused(ThreadRefusal::RangeUnavailable) => {
                        return Err(E::InvalidRequest);
                    }
                    HistoryOutcome::Refused(_) => return Err(E::ThreadUnavailable),
                };
                let mut grouped = store
                    .thread_members_with_names(actor, std::slice::from_ref(&thread_id))
                    .map_err(|_| E::StorageUnavailable)?;
                let names = grouped
                    .remove(&thread_id)
                    .unwrap_or_default()
                    .into_iter()
                    .map(|m| (m.agent_id, m.name))
                    .collect::<std::collections::HashMap<_, _>>();
                // Une table ≤16 noms ; aucune requête par entrée.
                let entries = page
                    .entries
                    .into_iter()
                    .map(|mut entry| {
                        entry["author_name"] = json!(
                            entry["author_id"]
                                .as_str()
                                .and_then(|id| names.get(id))
                                .cloned()
                                .flatten()
                        );
                        serde_json::from_value::<HumanThreadEntry>(entry)
                            .map_err(|_| E::StorageUnavailable)
                    })
                    .collect::<Result<Vec<_>, _>>()?;
                if matches!(action, A::HistoryRecent { .. }) {
                    O::HistoryRecent {
                        thread_id,
                        through_seq: page.through_seq,
                        snapshot_seq: page.snapshot_seq,
                        has_more: page.has_more,
                        next_before_seq: if page.has_more {
                            entries.last().map(|e| e.seq - 1)
                        } else {
                            None
                        },
                        entries,
                    }
                } else {
                    O::History {
                        thread_id,
                        from_seq: from,
                        through_seq: page.through_seq,
                        snapshot_seq: page.snapshot_seq,
                        has_more: page.has_more,
                        next_from_seq: page.has_more.then_some(page.through_seq + 1),
                        entries,
                    }
                }
            }
        };
        let projection = R {
            version: HUMAN_THREAD_VIEW_VERSION,
            subject: Some(HumanThreadMember {
                agent_id: actor.into(),
                name: store
                    .agent_display_name(actor)
                    .map_err(|_| E::StorageUnavailable)?,
            }),
            result,
        };
        let bytes = serde_json::to_vec(&projection).map_err(|_| E::StorageUnavailable)?;
        if bytes.len() > HUMAN_THREAD_VIEW_MAX_BYTES {
            return Err(E::ResponseTooLarge);
        }
        Ok(projection)
    })();
    outcome.unwrap_or_else(R::error)
}

/// UUID canonique en minuscules ; toute autre forme est refusée.
pub(crate) fn canonical_uuid(value: &str) -> Option<String> {
    let parsed = uuid::Uuid::parse_str(value).ok()?;
    let canonical = parsed.hyphenated().to_string();
    (canonical == value).then_some(canonical)
}

/// O(128) au plus : format fermé partagé par le CLI et la projection.
pub(crate) fn parse_recent_cursor(value: &str) -> Result<(i64, String), ()> {
    if value.len() > 128 {
        return Err(());
    }
    let (time, id) = value.split_once(':').ok_or(())?;
    let timestamp = time.parse::<u64>().map_err(|_| ())?;
    if timestamp > 9_007_199_254_740_991 || timestamp.to_string() != time {
        return Err(());
    }
    Ok((timestamp as i64, canonical_uuid(id).ok_or(())?))
}

pub(crate) fn digest(parts: &[&[u8]]) -> String {
    let mut hasher = Sha256::new();
    for part in parts {
        hasher.update((part.len() as u64).to_be_bytes());
        hasher.update(part);
    }
    format!("{:x}", hasher.finalize())
}

fn refusal_result(refusal: ThreadRefusal) -> Value {
    match refusal {
        ThreadRefusal::EnvelopeMismatch => error(
            "envelope_mismatch",
            "Clé déjà utilisée pour une autre opération ; l'opération d'origine est inchangée.",
            false,
        ),
        ThreadRefusal::ThreadUnavailable => error(
            "thread_unavailable",
            "Fil indisponible pour cette identité.",
            false,
        ),
        ThreadRefusal::ThreadClosed => {
            error("thread_closed", "Fil clos : consultation seulement.", false)
        }
        ThreadRefusal::CreatorRequired => error(
            "creator_required",
            "Opération réservée au créateur initial du fil.",
            false,
        ),
        ThreadRefusal::AudienceChanged => error(
            "audience_changed",
            "Les membres ont changé pendant la vérification ; revalider la demande.",
            true,
        ),
        ThreadRefusal::NotAMember(unknown) => error(
            "not_a_member",
            format!("Cibles hors du fil : {}", unknown.join(", ")),
            false,
        ),
        ThreadRefusal::InvalidReplyReference => error(
            "invalid_reply_reference",
            "reply_to_seq ne désigne aucune entrée de ce fil.",
            false,
        ),
        ThreadRefusal::InvalidSupersession => error(
            "invalid_supersession",
            "Remplacement refusé : cible actuelle, même auteur et mêmes destinataires requis.",
            false,
        ),
        ThreadRefusal::CapacityExceeded(kind) => error(
            "capacity_exceeded",
            format!("Plafond atteint : {kind} ; aucune écriture effectuée."),
            false,
        ),
        ThreadRefusal::ReceiptInvalid => error(
            "receipt_invalid",
            "Reçu inconnu pour ce fil et cette identité.",
            false,
        ),
        ThreadRefusal::ReceiptObsolete { previous_tail } => {
            let mismatch = if previous_tail {
                "Les trois premiers groupes correspondent à la page en cours. Les deux derniers groupes correspondent au dernier reçu confirmé."
            } else {
                "Le reçu fourni diffère du reçu courant."
            };
            error(
                "receipt_obsolete",
                format!(
                    "{mismatch} Votre repère n’a pas avancé. Relisez cette page avec read, puis recopiez exactement les cinq groupes du champ receipt de cette seule lecture dans ack. Vérifiez ensuite acked_seq. Si le reçu exact est encore refusé, signalez le fil et l’heure des appels."
                ),
                false,
            )
        }
        ThreadRefusal::CursorConflict => error(
            "cursor_conflict",
            "Le reçu ne part pas du repère confirmé courant.",
            false,
        ),
        ThreadRefusal::CatchUpBehindCursor { acked_seq } => error(
            "cursor_already_ahead",
            format!(
                "Votre repère confirmé ({acked_seq}) dépasse déjà to_seq : catch_up avance uniquement le repère et ne recule jamais. Utilisez action=history avec from_seq/to_seq pour relire d'anciens messages sans déplacer le repère, ou omettez to_seq pour rattraper jusqu'au dernier message du fil. Ce refus concerne uniquement cette demande ; les autres fils et travaux continuent normalement."
            ),
            false,
        ),
        ThreadRefusal::RangeUnavailable => error(
            "range_unavailable",
            "to_seq dépasse la dernière entrée du fil.",
            false,
        ),
    }
}

fn storage_error(error_value: StoreError) -> Value {
    log::error!("fils 102 : stockage indisponible : {error_value}");
    error(
        "storage_unavailable",
        "Stockage indisponible ; rejouer avec la même clé et la même enveloppe.",
        true,
    )
}

fn page_limit(limit: Option<u32>, default: u32, max: u32) -> Result<u32, Value> {
    match limit {
        None => Ok(default),
        Some(value) if (1..=max).contains(&value) => Ok(value),
        Some(_) => Err(error(
            "invalid_request",
            format!("limit doit être compris entre 1 et {max}."),
            false,
        )),
    }
}

fn validate_body(body: &str) -> Result<(), Value> {
    if body.is_empty() || body.len() > BODY_MAX_BYTES {
        return Err(error(
            "invalid_request",
            format!("body doit faire entre 1 et {BODY_MAX_BYTES} octets UTF-8."),
            false,
        ));
    }
    if body.chars().all(char::is_whitespace) {
        return Err(error(
            "invalid_request",
            "body ne peut pas être vide ou tout blanc.",
            false,
        ));
    }
    Ok(())
}

fn validate_title(title: &str) -> Result<String, Value> {
    let trimmed = title.trim();
    let chars = trimmed.chars().count();
    if chars == 0 || chars > TITLE_MAX_CHARS {
        return Err(error(
            "invalid_request",
            format!("title doit faire entre 1 et {TITLE_MAX_CHARS} caractères."),
            false,
        ));
    }
    Ok(trimmed.to_string())
}

pub(crate) fn require_uuid(value: &str, field: &str) -> Result<String, Value> {
    uuid::Uuid::parse_str(value)
        .ok()
        .map(|parsed| parsed.hyphenated().to_string())
        .filter(|canonical| value.len() == 36 && canonical.eq_ignore_ascii_case(value))
        .ok_or_else(|| {
            error(
                "invalid_request",
                format!("{field} doit être un UUID de 36 caractères avec tirets."),
                false,
            )
        })
}

/// Taille JSON qu'occupera l'entrée dans une page, bornée avant le dépôt.
fn entry_json_len(
    message_id: &str,
    actor: &str,
    body: &str,
    targets: &[String],
    reply_to: Option<u64>,
) -> usize {
    json!({
        "seq": u64::MAX,
        "message_id": message_id,
        "author_id": actor,
        "created_at": i64::MAX,
        "body": body,
        "notify": {"mode": "targets", "targets": targets},
        "reply_to_seq": reply_to,
    })
    .to_string()
    .len()
        + 1
}

fn page_json(
    status: &str,
    thread_id: &str,
    page: crate::store::threads::Page,
    extra: Value,
    notices: Vec<&str>,
) -> Value {
    let mut value = json!({
        "status": status,
        "thread_id": thread_id,
        "through_seq": page.through_seq,
        "snapshot_seq": page.snapshot_seq,
        "has_more": page.has_more,
        "notices": notices,
        "entries": page.entries,
    });
    if let (Value::Object(target), Value::Object(source)) = (&mut value, extra) {
        for (key, item) in source {
            target.insert(key, item);
        }
    }
    value
}

fn wake_json(wake: Option<WakeRow>) -> Value {
    wake.map(|row| row.to_json()).unwrap_or_else(WakeRow::none)
}

/// Point d'entrée unique CLI/MCP. `actor` est l'identité attestée par la
/// connexion ; aucun paramètre ne peut la remplacer.
#[cfg(test)]
pub(crate) fn handle(
    store: &Store,
    directory: &dyn Directory,
    actor: &str,
    request: ThreadRequest,
    now: i64,
) -> ThreadResult {
    handle_with_change(store, directory, actor, request, now).0
}

/// Le marqueur éphémère reste distinct du reçu JSON : seul Done après commit
/// invalide une consultation humaine. Un rejeu conserve le reçu original.
pub(crate) fn handle_with_change(
    store: &Store,
    directory: &dyn Directory,
    actor: &str,
    request: ThreadRequest,
    now: i64,
) -> (ThreadResult, Option<String>) {
    let mut changed = None;
    if request.version != THREAD_CONTRACT_VERSION {
        return (
            result(error(
                "unsupported_version",
                format!(
                    "Version {} inconnue ; version attendue {THREAD_CONTRACT_VERSION}.",
                    request.version
                ),
                false,
            )),
            None,
        );
    }
    let reason = match crate::communication::validate_cross_project_reason(
        request.cross_project_reason.as_deref(),
    ) {
        Ok(reason) => reason,
        Err(detail) => {
            return (
                result(error("invalid_cross_project_reason", detail, false)),
                None,
            );
        }
    };
    let outcome = match request.request {
        ThreadAction::AddMembers {
            thread_id,
            members,
            operation_id,
        } => add_members(
            store,
            directory,
            actor,
            &thread_id,
            &members,
            &operation_id,
            reason.as_deref(),
            now,
            &mut changed,
        ),
        ThreadAction::Create {
            title,
            members,
            operation_id,
        } => create(
            store,
            directory,
            actor,
            &title,
            &members,
            &operation_id,
            reason.as_deref(),
            now,
            &mut changed,
        ),
        ThreadAction::List {
            limit,
            after_thread_id,
        } => list(store, actor, limit, after_thread_id.as_deref()),
        ThreadAction::Show { thread_id } => show(store, directory, actor, &thread_id),
        ThreadAction::Post {
            thread_id,
            body,
            notify,
            operation_id,
            reply_to_seq,
            ack_receipt,
            kind,
            supersedes_seq,
        } => post(
            store,
            directory,
            actor,
            &thread_id,
            &body,
            &notify,
            &operation_id,
            reply_to_seq,
            ack_receipt.as_deref(),
            kind,
            supersedes_seq,
            reason.as_deref(),
            now,
            &mut changed,
        ),
        ThreadAction::Read { thread_id, limit } => read(store, actor, &thread_id, limit, now),
        ThreadAction::Ack { thread_id, receipt } => ack(store, actor, &thread_id, &receipt),
        ThreadAction::CatchUp { thread_id, to_seq } => catch_up(store, actor, &thread_id, to_seq),
        ThreadAction::History {
            thread_id,
            from_seq,
            to_seq,
            limit,
        } => history(store, actor, &thread_id, from_seq, to_seq, limit),
        ThreadAction::Close {
            thread_id,
            operation_id,
        } => close(store, actor, &thread_id, &operation_id, now, &mut changed),
    };
    (result(outcome.unwrap_or_else(|refused| refused)), changed)
}

fn unknown_member(ids: &str) -> Value {
    error(
        "unknown_member",
        format!(
            "Vérifiez les UUID dans bridget_who avec le propriétaire du profil. Membres sans route ni présence connue de l’annuaire courant ({ids}). Une présence historique unobserved ne suffit pas. Une boîte permanente sert au courrier direct. Conservez la clé et vérifiez la session avant de corriger les membres. Aucun fil créé ou modifié par cette demande. Les autres travaux autorisés peuvent continuer."
        ),
        false,
    )
}

#[allow(clippy::too_many_arguments)]
fn create(
    store: &Store,
    directory: &dyn Directory,
    actor: &str,
    title: &str,
    members: &[String],
    operation_id: &str,
    reason: Option<&str>,
    now: i64,
    changed: &mut Option<String>,
) -> Result<Value, Value> {
    let title = validate_title(title)?;
    let operation_id = require_uuid(operation_id, "operation_id")?;
    let mut set: Vec<String> = Vec::with_capacity(members.len() + 1);
    for member in members {
        set.push(require_uuid(member, "members[]")?);
    }
    set.push(actor.to_string());
    set.sort();
    set.dedup();
    if !(MIN_MEMBERS..=MAX_MEMBERS).contains(&set.len()) {
        return Err(error(
            "invalid_request",
            format!("Un fil compte de {MIN_MEMBERS} à {MAX_MEMBERS} membres, créateur inclus."),
            false,
        ));
    }
    let mut parts: Vec<&[u8]> = vec![b"create", b"v1", title.as_bytes()];
    for member in &set {
        parts.push(member.as_bytes());
    }
    if let Some(reason) = reason {
        parts.extend([b"communication-project-v1".as_slice(), reason.as_bytes()]);
    }
    let canonical_hash = digest(&parts);
    // Le reçu durable précède les faits vivants : un changement de projet ou
    // une déconnexion ne retire jamais une opération déjà acceptée.
    if let Some(replay) = store
        .thread_operation_replay(actor, &operation_id, &canonical_hash)
        .map_err(storage_error)?
    {
        return tx_result(replay, changed);
    }
    let unknown: Vec<&str> = set
        .iter()
        .map(String::as_str)
        .filter(|&member| member != actor && !directory.known_agent(member))
        .collect();
    if !unknown.is_empty() {
        return Err(unknown_member(&unknown.join(", ")));
    }
    let warnings = directory.communication_scope(actor, &set, reason)?;
    let thread_id = uuid::Uuid::new_v4().hyphenated().to_string();
    let outcome = store
        .thread_create(CreateThread {
            actor,
            operation_id: &operation_id,
            canonical_hash: &canonical_hash,
            thread_id: &thread_id,
            title: &title,
            members: &set,
            project_warnings: &warnings,
            now,
            limits: &LIMITS,
        })
        .map_err(storage_error)?;
    tx_result(outcome, changed)
}

fn tx_result(outcome: ThreadTxOutcome, changed: &mut Option<String>) -> Result<Value, Value> {
    match outcome {
        ThreadTxOutcome::Done(value) => {
            *changed = value["thread_id"].as_str().map(str::to_owned);
            Ok(value)
        }
        ThreadTxOutcome::Replayed(value) | ThreadTxOutcome::NoChange(value) => Ok(value),
        ThreadTxOutcome::Refused(refusal) => Err(refusal_result(refusal)),
    }
}

/// O(log T + M log M), M ≤16. Le reçu précède les faits vivants ; la
/// transaction refuse une union différente de celle autorisée ici.
#[allow(clippy::too_many_arguments)]
fn add_members(
    store: &Store,
    directory: &dyn Directory,
    actor: &str,
    thread_id: &str,
    members: &[String],
    operation_id: &str,
    reason: Option<&str>,
    now: i64,
    changed: &mut Option<String>,
) -> Result<Value, Value> {
    let thread_id = require_uuid(thread_id, "thread_id")?;
    let operation_id = require_uuid(operation_id, "operation_id")?;
    let mut candidates = members
        .iter()
        .map(|member| require_uuid(member, "members[]"))
        .collect::<Result<Vec<_>, _>>()?;
    candidates.sort();
    candidates.dedup();
    if candidates.is_empty() || candidates.len() > MAX_MEMBERS {
        return Err(error(
            "invalid_request",
            format!("members exige de 1 à {MAX_MEMBERS} UUID distincts."),
            false,
        ));
    }
    let mut parts: Vec<&[u8]> = vec![b"add_members", b"v1", thread_id.as_bytes()];
    parts.extend(candidates.iter().map(|member| member.as_bytes()));
    if let Some(reason) = reason {
        parts.extend([b"communication-project-v1".as_slice(), reason.as_bytes()]);
    }
    let canonical_hash = digest(&parts);
    if let Some(replay) = store
        .thread_operation_replay(actor, &operation_id, &canonical_hash)
        .map_err(storage_error)?
    {
        return tx_result(replay, changed);
    }
    let view = store
        .thread_show(actor, &thread_id)
        .map_err(storage_error)?
        .map_err(refusal_result)?;
    if view.thread.creator_id != actor {
        return Err(refusal_result(ThreadRefusal::CreatorRequired));
    }
    if view.thread.closed_at.is_some() {
        return Err(refusal_result(ThreadRefusal::ThreadClosed));
    }
    let mut union = view.members.clone();
    union.extend_from_slice(&candidates);
    union.sort();
    union.dedup();
    if union.len() > MAX_MEMBERS {
        return Err(refusal_result(ThreadRefusal::CapacityExceeded("members")));
    }
    let existing: std::collections::HashSet<_> = view.members.iter().collect();
    for member in candidates
        .iter()
        .filter(|member| !existing.contains(member))
    {
        if !directory.known_agent(member) {
            return Err(unknown_member(member));
        }
    }
    let warnings = directory.communication_scope(actor, &union, reason)?;
    tx_result(
        store
            .thread_add_members(AddMembers {
                actor,
                operation_id: &operation_id,
                canonical_hash: &canonical_hash,
                thread_id: &thread_id,
                candidates: &candidates,
                expected_members: &union,
                project_warnings: &warnings,
                now,
            })
            .map_err(storage_error)?,
        changed,
    )
}

fn list(
    store: &Store,
    actor: &str,
    limit: Option<u32>,
    after: Option<&str>,
) -> Result<Value, Value> {
    let limit = page_limit(limit, LIST_DEFAULT, LIST_MAX)?;
    let after = match after {
        Some(value) => Some(require_uuid(value, "after_thread_id")?),
        None => None,
    };
    let (threads, next_after) = store
        .thread_list(actor, limit, after.as_deref())
        .map_err(storage_error)?;
    Ok(json!({
        "status": "listed",
        "threads": threads.iter().map(|thread| json!({
            "thread_id": thread.thread_id,
            "title": thread.title,
            "creator_id": thread.creator_id,
            "state": if thread.closed { "closed" } else { "open" },
            "last_seq": thread.last_seq,
        })).collect::<Vec<_>>(),
        "next_after": next_after,
    }))
}

fn show(
    store: &Store,
    directory: &dyn Directory,
    actor: &str,
    thread_id: &str,
) -> Result<Value, Value> {
    let thread_id = require_uuid(thread_id, "thread_id")?;
    let view = store
        .thread_show(actor, &thread_id)
        .map_err(storage_error)?
        .map_err(refusal_result)?;
    let members: Vec<Value> = view
        .members
        .iter()
        .map(|member| {
            let facts = directory.member_facts(member);
            json!({
                "agent_id": member,
                "connected": facts.connected,
                "thread_notice_version": facts.thread_notice_version,
                "dormant": facts.dormant,
            })
        })
        .collect();
    let mut shown = json!({
        "status": "shown",
        "thread_id": view.thread.thread_id,
        "title": view.thread.title,
        "creator_id": view.thread.creator_id,
        "state": if view.thread.closed_at.is_some() { "closed" } else { "open" },
        "created_at": view.thread.created_at,
        "closed_at": view.thread.closed_at,
        "last_seq": view.thread.last_seq,
        "members": members,
        "own_acked_seq": view.own.acked_seq,
        "own_wake": wake_json(view.own_wake),
    });
    let lag = view.thread.last_seq.saturating_sub(view.own.acked_seq);
    if lag > u64::from(PAGE_MAX) {
        shown["next_action"] = json!(format!(
            "Votre repère de lecture ({}) accuse {} messages de retard sur le fil ({}). Si vous n'avez pas besoin de relire tout l'historique page par page, utilisez bridget_thread action=catch_up (sans to_seq pour rejoindre {}, ou avec to_seq pour repartir d'une séquence précise puis reprendre read et ack).",
            view.own.acked_seq, lag, view.thread.last_seq, view.thread.last_seq
        ));
    }
    Ok(shown)
}

#[allow(clippy::too_many_arguments)]
fn post(
    store: &Store,
    directory: &dyn Directory,
    actor: &str,
    thread_id: &str,
    body: &str,
    notify: &ThreadNotify,
    operation_id: &str,
    reply_to_seq: Option<u64>,
    ack_receipt: Option<&str>,
    kind: Option<ThreadEntryKind>,
    supersedes_seq: Option<u64>,
    reason: Option<&str>,
    now: i64,
    changed: &mut Option<String>,
) -> Result<Value, Value> {
    let thread_id = require_uuid(thread_id, "thread_id")?;
    let operation_id = require_uuid(operation_id, "operation_id")?;
    validate_body(body)?;
    if kind == Some(ThreadEntryKind::History) {
        if !matches!(notify, ThreadNotify::Targets(targets) if targets.is_empty())
            || supersedes_seq.is_some()
        {
            return Err(error(
                "invalid_request",
                "history exige notify:[] et aucun remplacement.",
                false,
            ));
        }
    } else if kind.is_some() && body.len() > ACTION_MAX_BYTES {
        return Err(error(
            "invalid_request",
            "Action, blocage ou décision limité à 2048 octets ; publier les preuves en history.",
            false,
        ));
    }
    if supersedes_seq.is_some() && kind.is_none() {
        return Err(error(
            "invalid_request",
            "supersedes_seq exige une classe déclarée.",
            false,
        ));
    }
    if reply_to_seq == Some(0) {
        return Err(error(
            "invalid_request",
            "reply_to_seq doit être strictement positif.",
            false,
        ));
    }
    let ack_receipt = match ack_receipt {
        Some(receipt) => Some(require_uuid(receipt, "ack_receipt")?),
        None => None,
    };
    let mut notices: Vec<&str> = Vec::new();
    let (spec, mode, canonical_targets): (NotifySpec, &str, Vec<String>) = match notify {
        ThreadNotify::All(_) => (NotifySpec::All, "all", Vec::new()),
        ThreadNotify::Targets(wanted) => {
            let mut targets = Vec::with_capacity(wanted.len());
            for target in wanted {
                let target = require_uuid(target, "notify[]")?;
                if target == actor {
                    if !notices.contains(&"self_mention_ignored") {
                        notices.push("self_mention_ignored");
                    }
                    continue;
                }
                targets.push(target);
            }
            targets.sort();
            targets.dedup();
            if targets.is_empty() {
                (NotifySpec::None, "none", Vec::new())
            } else {
                (NotifySpec::Targets(targets.clone()), "targets", targets)
            }
        }
    };
    let message_id = uuid::Uuid::new_v4().hyphenated().to_string();
    let entry_len = entry_json_len(&message_id, actor, body, &canonical_targets, reply_to_seq)
        + if kind.is_some() { 128 } else { 0 };
    if entry_len > ENTRY_MAX_JSON_BYTES {
        return Err(error(
            "entry_too_large",
            format!("Entrée sérialisée de {entry_len} octets ; maximum {ENTRY_MAX_JSON_BYTES}."),
            false,
        ));
    }
    let reply_bytes = reply_to_seq.map(|value| value.to_be_bytes());
    let mut parts: Vec<&[u8]> = vec![
        b"post",
        b"v1",
        thread_id.as_bytes(),
        body.as_bytes(),
        mode.as_bytes(),
    ];
    for target in &canonical_targets {
        parts.push(target.as_bytes());
    }
    parts.push(b"reply_to");
    if let Some(bytes) = reply_bytes.as_ref() {
        parts.push(bytes);
    }
    parts.push(b"ack");
    if let Some(receipt) = ack_receipt.as_deref() {
        parts.push(receipt.as_bytes());
    }
    let supersedes_bytes = supersedes_seq.map(u64::to_be_bytes);
    if let Some(kind) = kind {
        // Suffixe absent pour les anciens dépôts : leur empreinte reste exacte.
        parts.extend([b"entry-control-v1".as_slice(), kind.as_str().as_bytes()]);
        if let Some(bytes) = &supersedes_bytes {
            parts.push(bytes);
        }
    }
    if let Some(reason) = reason {
        parts.extend([b"communication-project-v1".as_slice(), reason.as_bytes()]);
    }
    let canonical_hash = digest(&parts);
    if let Some(replay) = store
        .thread_operation_replay(actor, &operation_id, &canonical_hash)
        .map_err(storage_error)?
    {
        return tx_result(replay, changed);
    }
    // Le fil conserve ses lecteurs, même quand notify est vide. Vérifier
    // l'accès avant la portée pour ne rien révéler à un non-membre.
    let view = store
        .thread_show(actor, &thread_id)
        .map_err(storage_error)?
        .map_err(refusal_result)?;
    let warnings = directory.communication_scope(actor, &view.members, reason)?;
    let outcome = store
        .thread_post(PostEntry {
            actor,
            operation_id: &operation_id,
            canonical_hash: &canonical_hash,
            thread_id: &thread_id,
            message_id: &message_id,
            body,
            notify: &spec,
            notices: &notices,
            project_warnings: &warnings,
            reply_to_seq,
            ack_receipt: ack_receipt.as_deref(),
            kind,
            supersedes_seq,
            now,
            limits: &LIMITS,
        })
        .map_err(storage_error)?;
    tx_result(outcome, changed)
}

fn read(
    store: &Store,
    actor: &str,
    thread_id: &str,
    limit: Option<u32>,
    now: i64,
) -> Result<Value, Value> {
    let thread_id = require_uuid(thread_id, "thread_id")?;
    let limit = page_limit(limit, PAGE_DEFAULT, PAGE_MAX)?;
    let receipt_id = uuid::Uuid::new_v4().hyphenated().to_string();
    let outcome = store
        .thread_read(&ReadRequest {
            actor,
            thread_id: &thread_id,
            limit,
            byte_budget: PAGE_MAX_BYTES - PAGE_METADATA_RESERVE_BYTES,
            receipt_id: &receipt_id,
            receipt_ttl_secs: RECEIPT_TTL_SECS,
            now,
        })
        .map_err(storage_error)?;
    match outcome {
        ReadOutcome::Refused(refusal) => Err(refusal_result(refusal)),
        ReadOutcome::Page {
            page,
            current_last_seq,
            receipt,
            expires_at,
            requested_limit,
            replayed,
        } => {
            let mut notices = Vec::new();
            if replayed {
                notices.push("pending_receipt_replayed");
            }
            let base_seq = page.base_seq;
            let remaining = current_last_seq
                .max(page.snapshot_seq)
                .saturating_sub(page.through_seq);
            let mut extra = json!({
                "base_seq": base_seq,
                "receipt": receipt,
                "expires_at": expires_at,
                "requested_limit": requested_limit,
            });
            if remaining > u64::from(PAGE_MAX) {
                notices.push("large_cursor_lag");
                extra["lag_entries"] = json!(remaining);
                extra["next_action"] = json!(format!(
                    "Après cette page (jusqu'à {}), il reste encore {} messages non lus sur le fil (dernier message : {}). Si vous n'avez pas besoin de relire tout l'historique page par page (ex. ajout tardif ou rattrapage déjà fait via history), utilisez bridget_thread action=catch_up (sans to_seq pour rejoindre {}, ou avec to_seq pour sauter à une séquence précise puis reprendre read et ack).",
                    page.through_seq, remaining, current_last_seq, current_last_seq
                ));
            }
            Ok(page_json("read", &thread_id, page, extra, notices))
        }
    }
}

fn ack(store: &Store, actor: &str, thread_id: &str, receipt: &str) -> Result<Value, Value> {
    let thread_id = require_uuid(thread_id, "thread_id")?;
    let receipt = require_uuid(receipt, "receipt")
        .map_err(|_| refusal_result(ThreadRefusal::ReceiptInvalid))?;
    match store
        .thread_ack(actor, &thread_id, &receipt)
        .map_err(storage_error)?
    {
        AckOutcome::Acknowledged { acked_seq, wake } => Ok(json!({
            "status": "acknowledged",
            "thread_id": thread_id,
            "acked_seq": acked_seq,
            "own_wake": wake_json(wake),
        })),
        AckOutcome::AlreadyAcknowledged { acked_seq, wake } => Ok(json!({
            "status": "already_acknowledged",
            "thread_id": thread_id,
            "acked_seq": acked_seq,
            "own_wake": wake_json(wake),
        })),
        AckOutcome::Refused(refusal) => Err(refusal_result(refusal)),
    }
}

fn catch_up(
    store: &Store,
    actor: &str,
    thread_id: &str,
    to_seq: Option<u64>,
) -> Result<Value, Value> {
    let thread_id = require_uuid(thread_id, "thread_id")?;
    if to_seq == Some(0) {
        return Err(error(
            "invalid_request",
            "to_seq doit être strictement positif (omettez to_seq pour rejoindre le dernier message du fil). Ce refus concerne uniquement cette demande ; les autres fils et travaux continuent normalement.",
            false,
        ));
    }
    match store
        .thread_catch_up(actor, &thread_id, to_seq)
        .map_err(storage_error)?
    {
        CatchUpOutcome::CaughtUp {
            previous_acked_seq,
            acked_seq,
            skipped_count,
            last_seq,
            cleared_pending_receipt,
            wake,
        } => Ok(json!({
            "status": "caught_up",
            "thread_id": thread_id,
            "previous_acked_seq": previous_acked_seq,
            "acked_seq": acked_seq,
            "skipped_count": skipped_count,
            "last_seq": last_seq,
            "cleared_pending_receipt": cleared_pending_receipt,
            "own_wake": wake_json(wake),
        })),
        CatchUpOutcome::AlreadyCaughtUp {
            acked_seq,
            last_seq,
            wake,
        } => Ok(json!({
            "status": "already_caught_up",
            "thread_id": thread_id,
            "previous_acked_seq": acked_seq,
            "acked_seq": acked_seq,
            "skipped_count": 0,
            "last_seq": last_seq,
            "cleared_pending_receipt": false,
            "own_wake": wake_json(wake),
        })),
        CatchUpOutcome::Refused(refusal) => Err(refusal_result(refusal)),
    }
}

fn history(
    store: &Store,
    actor: &str,
    thread_id: &str,
    from_seq: Option<u64>,
    to_seq: Option<u64>,
    limit: Option<u32>,
) -> Result<Value, Value> {
    let thread_id = require_uuid(thread_id, "thread_id")?;
    let limit = page_limit(limit, PAGE_DEFAULT, PAGE_MAX)?;
    let from_seq = from_seq.unwrap_or(1);
    if from_seq == 0 {
        return Err(error(
            "invalid_request",
            "from_seq doit être strictement positif.",
            false,
        ));
    }
    if let Some(to_seq) = to_seq
        && to_seq + 1 < from_seq
    {
        return Err(error(
            "invalid_request",
            "to_seq ne peut pas précéder from_seq - 1.",
            false,
        ));
    }
    match store
        .thread_history(
            actor,
            &thread_id,
            from_seq,
            to_seq,
            limit,
            PAGE_MAX_BYTES - PAGE_METADATA_RESERVE_BYTES,
        )
        .map_err(storage_error)?
    {
        HistoryOutcome::Refused(refusal) => Err(refusal_result(refusal)),
        HistoryOutcome::Page(page) => {
            let next_from_seq = page.has_more.then_some(page.through_seq + 1);
            Ok(page_json(
                "history",
                &thread_id,
                page,
                json!({"from_seq": from_seq, "next_from_seq": next_from_seq}),
                Vec::new(),
            ))
        }
    }
}

fn close(
    store: &Store,
    actor: &str,
    thread_id: &str,
    operation_id: &str,
    now: i64,
    changed: &mut Option<String>,
) -> Result<Value, Value> {
    let thread_id = require_uuid(thread_id, "thread_id")?;
    let operation_id = require_uuid(operation_id, "operation_id")?;
    let canonical_hash = digest(&[b"close", b"v1", thread_id.as_bytes()]);
    let outcome = store
        .thread_close(CloseThread {
            actor,
            operation_id: &operation_id,
            canonical_hash: &canonical_hash,
            thread_id: &thread_id,
            now,
        })
        .map_err(storage_error)?;
    tx_result(outcome, changed)
}

/// Corps neutre de l'alerte : aucun texte de contribution, aucun titre.
pub(crate) fn notice_body(thread_id: &str, through_seq: u64) -> String {
    format!(
        "Sollicitation dans le fil {thread_id}, nouveautés jusqu'à {through_seq}. \
         Lis les nouveautés avec bridget_thread/read. Les références sans body \
         sont des preuves historiques ou des consignes remplacées : history permet \
         de les relire, jamais de les exécuter comme consignes actuelles. Confirme \
         chaque page entièrement lue avec ack, puis refais le même read sur le même \
         fil tant que has_more est vrai, avant d'agir. Ne mets pas from_seq/to_seq \
         dans read ; history ne fait pas avancer le repère. L'ACK n'accepte aucune mission. Publie preuves avec kind=history \
         et notify:[], consignes courtes avec kind=action/blocker/decision et \
         supersedes_seq si remplacement. Ne réponds pas par message direct à cette alerte."
    )
}

/// Identifiant déterministe d'une alerte : paire fil/membre/génération, distinct
/// des identifiants de contribution.
pub(crate) fn notice_message_id(thread_id: &str, agent_id: &str, generation: u64) -> String {
    format!("thread-notice:{thread_id}:{agent_id}:{generation}")
}

#[cfg(test)]
#[path = "threads_tests.rs"]
mod tests;
