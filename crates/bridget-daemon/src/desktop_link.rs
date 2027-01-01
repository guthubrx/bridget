//! Liaison facultative du bureau. L'identité et sa preuve restent dans ce processus.
//! Un seul projet par processus. La fermeture ne donne aucun ordre aux missions.
use crate::communication::client::ClientError;
use crate::environment::{Namespace, ensure_private_directory, validate_state_file};
use crate::wrapper::{
    self, ConnectAndRegisterWithDomainAtArgs, IdempotentDeliveryTracker, unix_now_secs,
};
use bridget_core::BridgetMessage;
use bridget_transport::jsonl::{LineDeadline, read_unix_line};
use bridget_transport::protocol::{DaemonToWrapper, PresenceMode, WrapperToDaemon, encode};
use rusqlite::{Connection, OptionalExtension, params};
use serde::Deserialize;
use serde_json::{Value, json};
use std::io::{BufRead, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::time::{Duration, Instant};
use uuid::Uuid;

const INPUT_LIMIT: u64 = 384 * 1024;
// Un message direct, consignes et extrait compris. Les requêtes de
// contrôle et les missions gardent leur format d'origine.
const MESSAGE_FRAME_LIMIT: u64 = 1024 * 1024;
// L'enveloppe persistée (1 Mio) inclut aussi le routage et les identifiants.
const MESSAGE_BODY_LIMIT: usize = 960 * 1024;
type Failure = Box<dyn std::error::Error + Send + Sync>;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Call {
    id: u64,
    action: String,
    args: Value,
}

enum Event {
    Frame(Box<DaemonToWrapper>),
    Delivery { id: String, stored: bool },
    Admission { id: u64, key: String, value: Value },
    Lookup { id: u64, key: String },
    Closed,
    Lost,
}

// Un dossier n'emprunte jamais l'identité d'une autre présence. Cette instance
// est propre au bureau et ne peut avoir qu'un propriétaire simultané.
fn acquire(file: &Path) -> Result<std::fs::File, Failure> {
    let path = file.with_extension("lock");
    validate_state_file(&path, false)?;
    let lease = bridget_transport::fsutil::open_private_file(&path)?;
    lease
        .try_lock()
        .map_err(|_| "Une autre fenêtre du bureau utilise déjà cette identité.")?;
    Ok(lease)
}

fn identity(db: &Connection, create: bool) -> Result<(String, String), Failure> {
    if create {
        let tx = db.unchecked_transaction()?;
        tx.execute_batch("CREATE TABLE owner(id TEXT PRIMARY KEY,instance TEXT NOT NULL)")?;
        tx.execute(
            "INSERT INTO owner(id,instance) VALUES(?1,?2)",
            [Uuid::new_v4().to_string(), Uuid::new_v4().to_string()],
        )?;
        tx.commit()?;
    }
    let (id, instance): (String, String) = db.query_row(
        "SELECT id,instance FROM owner WHERE (SELECT COUNT(*) FROM owner)=1",
        [],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    bridget_core::router::validate_agent_id(&id)?;
    if Uuid::parse_str(&instance)?.get_version_num() != 4 || instance == id {
        return Err("Identité du bureau invalide.".into());
    }
    Ok((id, instance))
}

// Le premier démarrage peut s'arrêter entre la création du fichier et la
// transaction qui crée owner. Une boîte utilisée ne doit jamais changer de nom.
fn restore_identity(db: &Connection, expected: bool) -> Result<(String, String), Failure> {
    let owner: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE name='owner')",
        [],
        |row| row.get(0),
    )?;
    if !owner {
        let used: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM inbox) OR EXISTS(SELECT 1 FROM admissions)",
            [],
            |row| row.get(0),
        )?;
        if expected || used {
            return Err("Identité du bureau absente. Rétablissez le profil du projet.".into());
        }
    }
    identity(db, !owner)
}

// Une fermeture du processus graphique peut survenir entre l'admission et
// l'écriture du reçu dans son historique. Garder la référence, jamais le texte.
fn remember(db: &Connection, key: &str, value: &Value) -> Result<(), Failure> {
    let Some(task) = value["task_id"].as_str() else {
        return Ok(());
    };
    Uuid::parse_str(key)?;
    Uuid::parse_str(task)?;
    let round = value["round"].as_u64().unwrap_or(1);
    let count = db.execute(
        "INSERT INTO admissions(request,task,round) VALUES(?1,?2,?3)
        ON CONFLICT(request) DO UPDATE SET task=excluded.task
        WHERE task=excluded.task AND round=excluded.round",
        params![key, task, round],
    )?;
    if count != 1 {
        return Err("Reçu de mission contradictoire.".into());
    }
    Ok(())
}

fn receipt(db: &Connection, key: &str) -> Result<Value, Failure> {
    Uuid::parse_str(key)?;
    Ok(db
        .query_row(
            "SELECT task,round FROM admissions WHERE request=?1",
            [key],
            |row| {
                let task: String = row.get(0)?;
                let round: u64 = row.get(1)?;
                Ok(json!({"task_id":task,"round":round}))
            },
        )
        .optional()?
        .unwrap_or(Value::Null))
}

// Seuls les paramètres construits par le bureau franchissent la liaison.
// Le contrôle du projet, de la propriété de la mission et des droits reste
// celui du service. Le client ne sait pas changer de périmètre ni interrompre.
fn fields(value: &Value, names: &[&str]) -> bool {
    value
        .as_object()
        .is_some_and(|o| o.keys().all(|k| names.contains(&k.as_str())))
}

fn reference(v: &Value) -> bool {
    v.as_str().is_some_and(|s| Uuid::parse_str(s).is_ok())
}

fn text_input(v: &Value) -> bool {
    v.as_str()
        .is_some_and(|s| !s.trim().is_empty() && s.len() <= 65536)
}

fn allowed_delegation(a: &Value) -> bool {
    fields(
        a,
        &[
            "cwd",
            "request_id",
            "task",
            "resume_task_id",
            "desktop_work",
            "expected_base_commit",
            "posture",
            "workspace",
            "quota_fallback_authorized",
            "resume_on_limit",
            "reply_timeout",
            "keep_alive_secs",
            "machine_id",
            "connection_id",
            "model",
            "engine",
            "effort",
            "service_tier",
            "pin",
            "roadmap_ref",
        ],
    ) && reference(&a["request_id"])
        && text_input(&a["task"])
        && a.get("resume_task_id").is_none_or(reference)
        && a.get("desktop_work").is_none_or(|v| {
            a["reply_timeout"] == 0
                && fields(
                    v,
                    &[
                        "level",
                        "profile",
                        "generation",
                        "address",
                        "revision",
                        "work",
                    ],
                )
                && v["level"] == "profile"
                && reference(&v["profile"])
                && reference(&v["address"])
                && reference(&v["work"])
                && v["generation"].as_i64().is_some_and(|n| n >= 0)
                && v["revision"].as_i64().is_some_and(|n| n > 0)
        })
        && a["cwd"]
            .as_str()
            .is_some_and(|s| std::env::current_dir().is_ok_and(|p| p == Path::new(s)))
        && matches!(a["posture"].as_str(), Some("discovery" | "development"))
        && fields(&a["workspace"], &["strategy"])
        && (a["workspace"]["strategy"] == "shared"
            || a["workspace"]["strategy"] == "worktree" && a["expected_base_commit"].is_string())
        && a["quota_fallback_authorized"] == false
        && a["resume_on_limit"].is_boolean()
        && (a["reply_timeout"] == 3600 || a["reply_timeout"] == 0)
        && a.get("keep_alive_secs").is_none_or(|v| v == 1800)
        && a.get("roadmap_ref").is_none_or(|r| {
            fields(r, &["project_id", "item_id"])
                && text_input(&r["project_id"])
                && text_input(&r["item_id"])
        })
        && a.get("pin").map_or_else(
            || a.get("machine_id").is_none(),
            |pin| {
                fields(pin, &["model", "machine_id", "reason", "strict"])
                    && pin["strict"] == true
                    && pin["reason"]
                        .as_str()
                        .is_some_and(|r| (12..=240).contains(&r.trim().chars().count()))
                    && (pin["model"].is_string() || pin["machine_id"].is_string())
                    && pin.get("machine_id") == a.get("machine_id")
                    && pin.get("model") == a.get("model")
            },
        )
}

fn allowed(name: &str, a: &Value) -> bool {
    match name {
        "bridget_send" => {
            fields(
                a,
                &[
                    "to",
                    "id",
                    "body",
                    "issued_at",
                    "reply",
                    "reply_timeout",
                    "in_reply_to",
                    "intent",
                    "cross_project_reason",
                    "desktop_thread",
                ],
            ) && a["to"]
                .as_str()
                .is_some_and(|s| bridget_core::router::validate_agent_id(s).is_ok())
                && reference(&a["id"])
                && (text_input(&a["body"])
                    || a["reply_timeout"] == 0
                        && a["body"].as_str().is_some_and(|s| {
                            !s.trim().is_empty()
                                && s.len() <= MESSAGE_BODY_LIMIT
                                && serde_json::to_vec(s)
                                    .is_ok_and(|bytes| bytes.len() <= MESSAGE_BODY_LIMIT + 2)
                        }))
                && a["issued_at"].is_u64()
                && a.get("intent")
                    .is_none_or(|v| v == "steer" && a["reply"] == false)
                && a.get("reply_timeout")
                    .is_none_or(|v| (v == 3600 || v == 0) && a["reply"] == true)
                && a.get("in_reply_to").is_none_or(text_input)
                && a.get("cross_project_reason").is_none_or(|v| {
                    a.get("intent").is_none()
                        && v.as_str().is_some_and(|s| {
                            crate::communication::validate_cross_project_reason(Some(s)).is_ok()
                        })
                })
        }
        "bridget_auto_delegate" => allowed_delegation(a),
        "bridget_capabilities" => a == &json!({"compact":false}),
        "bridget_status" => a == &json!({}),
        "bridget_ledger" if a["action"] == "read" => {
            fields(a, &["action", "id", "target", "digest"])
                && reference(&a["id"])
                && reference(&a["target"])
                && a["digest"].as_str().is_some_and(|s| {
                    s.len() == 64
                        && s.bytes()
                            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
                })
        }
        "bridget_ledger" => {
            fields(a, &["view", "limit"])
                && a["view"] == "messages"
                && a["limit"].as_u64().is_some_and(|n| (1..=200).contains(&n))
        }
        "bridget_task_status" | "bridget_task_cancel" => {
            fields(a, &["task_id"]) && reference(&a["task_id"])
        }
        "bridget_task_continue" => {
            fields(
                a,
                &["task_id", "request_id", "task", "desktop_default_request"],
            ) && a.get("desktop_default_request").is_none_or(reference)
                && reference(&a["task_id"])
                && reference(&a["request_id"])
                && text_input(&a["task"])
        }
        "bridget_task_respond" => {
            fields(a, &["task_id", "request_id", "decision", "answer"])
                && reference(&a["task_id"])
                && text_input(&a["request_id"])
                && matches!(
                    a["decision"].as_str(),
                    Some("accept" | "decline" | "cancel")
                )
                && a.get("answer")
                    .is_none_or(|v| a["decision"] == "accept" && v.is_object())
        }
        _ => false,
    }
}

fn reply(value: &Value) -> Result<(), Failure> {
    let mut out = std::io::stdout().lock();
    serde_json::to_writer(&mut out, value)?;
    out.write_all(b"\n")?;
    out.flush()?;
    Ok(())
}

fn address_request(args: &Value) -> Option<bridget_transport::protocol::DesktopAddressRequest> {
    use bridget_transport::protocol::{DesktopAddressOperation, DesktopAddressRequest};
    let request: DesktopAddressRequest = serde_json::from_value(args.clone()).ok()?;
    if bridget_core::router::validate_agent_id(&request.profile).is_err() || request.generation < 0
    {
        return None;
    }
    if let DesktopAddressOperation::ScheduleWake {
        address, revision, ..
    }
    | DesktopAddressOperation::CancelWake {
        address, revision, ..
    }
    | DesktopAddressOperation::CollectWake {
        address, revision, ..
    }
    | DesktopAddressOperation::ConfirmWake {
        address, revision, ..
    }
    | DesktopAddressOperation::PublishContact {
        address, revision, ..
    }
    | DesktopAddressOperation::Archive { address, revision }
    | DesktopAddressOperation::Restore { address, revision }
    | DesktopAddressOperation::Collect { address, revision }
    | DesktopAddressOperation::Confirm {
        address, revision, ..
    } = &request.operation
        && (*revision < 1 || bridget_core::router::validate_agent_id(address).is_err())
    {
        return None;
    }
    if let DesktopAddressOperation::Confirm { delivery, .. } = &request.operation
        && uuid::Uuid::parse_str(delivery).is_err()
    {
        return None;
    }
    Some(request)
}

fn release_idle(
    agent: &str,
    instance: &str,
    socket: &Path,
    args: &Value,
) -> Result<Value, ClientError> {
    use bridget_transport::protocol::NativeDelegationRequest;
    let invalid = || ClientError::InvalidParams("La session à libérer reste à vérifier.".into());
    if !fields(args, &["task_id", "round", "idle_deadline_at"]) || !reference(&args["task_id"]) {
        return Err(invalid());
    }
    let task_id = args["task_id"].as_str().ok_or_else(invalid)?;
    let round = args["round"]
        .as_u64()
        .and_then(|n| u32::try_from(n).ok())
        .filter(|n| *n > 0)
        .ok_or_else(invalid)?;
    let idle_deadline_at = args["idle_deadline_at"]
        .as_i64()
        .filter(|v| *v > 0)
        .ok_or_else(invalid)?;
    let request = NativeDelegationRequest::ReleaseIdle {
        task_id: task_id.into(),
        round,
        idle_deadline_at,
    };
    let mut connection =
        crate::communication::client::registered_connection(agent, instance, socket)?;
    match connection.send_then_wait(&WrapperToDaemon::NativeDelegation { request })? {
        DaemonToWrapper::NativeDelegationResult { result }
            if result["task_id"] == task_id
                && result["round"] == round
                && result["released"] == true =>
        {
            Ok(result)
        }
        _ => Err(ClientError::Technical {
            code: "idle_release_unconfirmed",
            message: "La fin de la session précédente reste à vérifier. Aucun nouveau départ."
                .into(),
        }),
    }
}

fn desktop_limits(
    agent: &str,
    instance: &str,
    socket: &Path,
    args: &Value,
) -> Result<Value, ClientError> {
    use bridget_transport::protocol::{
        CLIENT_CONTRACT_VERSION, ClientCapability, DesktopLimitsQuery,
    };
    let query: DesktopLimitsQuery = serde_json::from_value(args.clone()).map_err(|_| {
        ClientError::InvalidParams("Vérifiez le réglage demandé et son destinataire.".into())
    })?;
    let capability = ClientCapability::DesktopLimitsReadV1;
    let mut connection =
        crate::communication::client::registered_connection(agent, instance, socket)?;
    let hello = connection.exchange(&WrapperToDaemon::ClientHello {
        contract_version: CLIENT_CONTRACT_VERSION,
        issuer_scope: crate::communication::issuer_scope(instance),
        capabilities: vec![capability],
    });
    if !matches!(hello,Ok(DaemonToWrapper::ClientWelcome{capabilities,..}) if capabilities.contains(&capability))
    {
        return Err(ClientError::Technical{code:"desktop_limits_unconfirmed",message:"La liaison ne confirme pas la lecture des limites. Vérifiez la connexion et les versions du service et du Bureau.".into()});
    }
    match connection.send_then_wait(&WrapperToDaemon::DesktopLimitsRead {
        query: query.clone(),
    })? {
        DaemonToWrapper::DesktopLimitsResult { query: echo, view }
            if echo == query && view["rule"] == query.rule && view["revision"].is_u64() =>
        {
            Ok(view)
        }
        DaemonToWrapper::Nack { id, reason } if id == "desktop-limits" => {
            Err(ClientError::InvalidParams(reason))
        }
        _ => Err(ClientError::Technical {
            code: "desktop_limits_mismatch",
            message:
                "Le service n’a pas confirmé le réglage de cette sélection. Actualisez les limites."
                    .into(),
        }),
    }
}

fn desktop_address(
    agent: &str,
    instance: &str,
    socket: &Path,
    args: &Value,
) -> Result<Value, ClientError> {
    use bridget_transport::protocol::{CLIENT_CONTRACT_VERSION, ClientCapability};
    let request = address_request(args).ok_or_else(|| {
        ClientError::InvalidParams("Profil ou version de l’adresse invalide.".into())
    })?;
    let mut connection =
        crate::communication::client::registered_connection(agent, instance, socket)?;
    let capability = ClientCapability::DesktopAddressV1;
    match connection.exchange(&WrapperToDaemon::ClientHello{
        contract_version:CLIENT_CONTRACT_VERSION,issuer_scope:crate::communication::issuer_scope(instance),
        capabilities:vec![capability],
    })? {
        DaemonToWrapper::ClientWelcome{capabilities,..} if capabilities.contains(&capability)=>{}
        _=>return Err(ClientError::Technical{code:"desktop_address_unsupported",message:"Le service ne prend pas en charge les adresses de profil. Aucune réservation transmise.".into()}),
    }
    let expected = request.clone();
    match connection.send_then_wait(&WrapperToDaemon::DesktopAddress { request })? {
        DaemonToWrapper::HumanThreadViewResult { result }
            if matches!(
                expected.operation,
                bridget_transport::protocol::DesktopAddressOperation::Discussion { .. }
            ) =>
        {
            Ok(json!(result.result))
        }
        DaemonToWrapper::DesktopWakeResult {
            profile,
            generation,
            address,
            revision,
            schedule,
            due,
            status,
            label,
        } => {
            use bridget_transport::protocol::DesktopAddressOperation as Op;
            let (a, r, id, valid) = match &expected.operation {
                Op::ScheduleWake {
                    address,
                    revision,
                    schedule,
                    due: at,
                    ..
                } => (
                    address,
                    revision,
                    schedule,
                    status == "scheduled" && due == *at && label.is_none(),
                ),
                Op::CancelWake {
                    address,
                    revision,
                    schedule,
                    due: at,
                } => (
                    address,
                    revision,
                    schedule,
                    status == "cancelled" && due == *at && label.is_none(),
                ),
                Op::CollectWake {
                    address,
                    revision,
                    schedule,
                } => (
                    address,
                    revision,
                    schedule,
                    (status == "ready"
                        && label
                            .as_ref()
                            .is_some_and(|s| !s.is_empty() && s.len() <= 2048))
                        || (matches!(status.as_str(), "pending" | "confirmed" | "closed")
                            && label.is_none()),
                ),
                Op::ConfirmWake {
                    address,
                    revision,
                    schedule,
                } => (
                    address,
                    revision,
                    schedule,
                    status == "confirmed" && label.is_none(),
                ),
                _ => {
                    return Err(ClientError::InvalidParams(
                        "Reçu de rappel inattendu.".into(),
                    ));
                }
            };
            if !valid
                || profile != expected.profile
                || generation != expected.generation
                || address != *a
                || revision != *r
                || schedule != *id
            {
                return Err(ClientError::InvalidParams(
                    "Le reçu ne correspond pas au rappel de ce profil.".into(),
                ));
            }
            Ok(
                json!({ "profile":profile,"generation":generation,"address":address,"revision":revision,
                "schedule":schedule,"due":due,"status":status,"label":label }),
            )
        }
        DaemonToWrapper::DesktopInboxProfiles { profiles, more }
            if matches!(
                expected.operation,
                bridget_transport::protocol::DesktopAddressOperation::Pending { .. }
            ) && profiles.len() <= 16
                && profiles
                    .iter()
                    .all(|id| bridget_core::router::validate_agent_id(id).is_ok()) =>
        {
            Ok(json!({"profiles":profiles,"more":more}))
        }
        DaemonToWrapper::DesktopAddressResult {
            profile,
            generation,
            address,
            revision,
            archived,
            packet,
            confirmed,
        } if profile == expected.profile
            && generation == expected.generation
            && revision > 0
            && address != agent
            && address != profile
            && bridget_core::router::validate_agent_id(&address).is_ok() =>
        {
            let mut receipt = json!({"profile":profile,"generation":generation,"address":address,"revision":revision,"archived":archived});
            match expected.operation {
                bridget_transport::protocol::DesktopAddressOperation::Collect { .. } => {
                    receipt["packet"] = json!(packet)
                }
                bridget_transport::protocol::DesktopAddressOperation::Confirm { .. } => {
                    receipt["confirmed"] = json!(confirmed)
                }
                _ => {}
            }
            Ok(receipt)
        }
        DaemonToWrapper::Nack { reason, .. } => Err(ClientError::Technical {
            code: "desktop_address_refused",
            message: reason,
        }),
        other => crate::communication::client::unexpected_response(other),
    }
}

fn commands(
    agent: &str,
    instance: &str,
    socket: &Path,
    tx: &mpsc::SyncSender<Event>,
) -> Result<(), Failure> {
    route_calls(
        std::io::stdin().lock(),
        |Call {
             id,
             action,
             mut args,
         }| {
            if matches!(action.as_str(), "consumed" | "deferred") {
                let item = args["id"].as_str().ok_or("Réception sans référence.")?;
                tx.send(Event::Delivery {
                    id: item.to_owned(),
                    stored: action == "consumed",
                })?;
                return Ok(());
            }
            if action == "admission_receipt" {
                let key = args["request_id"]
                    .as_str()
                    .ok_or("Clé manquante.")?
                    .to_owned();
                tx.send(Event::Lookup { id, key })?;
                return Ok(());
            }
            let result = if action == "desktop_limits_read" {
                desktop_limits(agent, instance, socket, &args)
            } else if action == "desktop_address" {
                desktop_address(agent, instance, socket, &args)
            } else if action == "desktop_release_idle" {
                release_idle(agent, instance, socket, &args)
            } else if allowed(&action, &args) {
                // Le zéro n'est jamais un délai de réponse sur le réseau.
                // Une mission, elle, est validée par le maître avant conversion.
                if action == "bridget_send" && args["reply_timeout"] == 0 {
                    args["reply_timeout"] = json!(crate::delegation::NO_DEADLINE);
                }
                if action == "bridget_task_continue"
                    && args.get("desktop_default_request").is_some()
                    || action == "bridget_auto_delegate" && args.get("desktop_work").is_some()
                {
                    crate::mcp::execute_desktop_mission(
                        &action,
                        agent,
                        instance,
                        args.as_object().ok_or("Format invalide.")?,
                        socket,
                    )
                } else if action == "bridget_send" && args.get("desktop_thread").is_some() {
                    crate::mcp::execute_desktop_send(
                        agent,
                        instance,
                        args.as_object().ok_or("Format invalide.")?,
                        socket,
                    )
                } else {
                    crate::mcp::execute_tool_at_with_scope(
                        agent,
                        instance,
                        &action,
                        args.as_object().ok_or("Format invalide.")?,
                        socket,
                    )
                }
            } else {
                Err(ClientError::InvalidParams(
                    "Action non autorisée ou cible incomplète.".into(),
                ))
            };
            reply(&match result {
                Ok(value)
                    if matches!(
                        action.as_str(),
                        "bridget_auto_delegate" | "bridget_task_continue"
                    ) =>
                {
                    let key = args["request_id"]
                        .as_str()
                        .ok_or("Clé de mission manquante.")?
                        .to_owned();
                    tx.send(Event::Admission { id, key, value })?;
                    return Ok(());
                }
                Ok(value) => json!({"id":id,"data":value}),
                Err(ClientError::InvalidParams(message)) => {
                    json!({"id":id,"error":message,"code":"invalid_arguments"})
                }
                Err(ClientError::Technical { code, message }) => {
                    json!({"id":id,"error":message,"code":code})
                }
            })?;
            Ok(())
        },
        |id| {
            reply(&json!({"id":id,"code":"desktop_read_busy",
            "error":"Lecture différée. Actualisez le suivi de la demande sans la renvoyer."}))
        },
    )
}

// Les lectures n'écrivent aucune admission et répondent par identifiant.
// Un seul lecteur, quatre consultations en attente au plus. Les écritures et
// les accusés restent ordonnés sur le fil qui lit les commandes du Bureau.
fn route_calls(
    mut input: impl BufRead,
    dispatch: impl Fn(Call) -> Result<(), Failure> + Sync,
    busy: impl Fn(u64) -> Result<(), Failure> + Sync,
) -> Result<(), Failure> {
    std::thread::scope(|scope| {
        let start = |capacity| {
            let (sender, receiver) = mpsc::sync_channel::<(Instant, Call)>(capacity);
            let dispatch = &dispatch;
            let busy = &busy;
            let handle = scope.spawn(move || -> Result<(), Failure> {
                for (queued, call) in receiver {
                    if queued.elapsed() > Duration::from_secs(2) {
                        busy(call.id)?;
                    } else {
                        dispatch(call)?;
                    }
                }
                Ok(())
            });
            (sender, handle)
        };
        let (tx, handle) = start(4);
        // La première réservation ouvre une voie séparée. Une vérification
        // distante du projet ne doit pas retarder une lecture de reçu.
        let mut registry = None;
        let result = (|| -> Result<(), Failure> {
            loop {
                let mut line = String::new();
                if input
                    .by_ref()
                    .take(MESSAGE_FRAME_LIMIT)
                    .read_line(&mut line)?
                    == 0
                {
                    return Ok(());
                }
                if !line.ends_with('\n') {
                    return Err("Requête trop longue ou interrompue.".into());
                }
                let call: Call = serde_json::from_str(&line)?;
                if line.len() as u64 > INPUT_LIMIT
                    && !(call.action == "bridget_send"
                        && call.args["reply_timeout"] == 0
                        && allowed(&call.action, &call.args))
                {
                    return Err("Requête trop longue ou interrompue.".into());
                }
                drop(line);
                let queue = if call.action == "desktop_limits_read" {
                    &tx
                } else if call.action == "desktop_address" && address_request(&call.args).is_some()
                {
                    &registry.get_or_insert_with(|| start(1)).0
                } else if matches!(
                    call.action.as_str(),
                    "bridget_ledger" | "bridget_task_status"
                ) && allowed(&call.action, &call.args)
                {
                    &tx
                } else {
                    dispatch(call)?;
                    continue;
                };
                match queue.try_send((Instant::now(), call)) {
                    Ok(()) => (),
                    Err(mpsc::TrySendError::Full((_, call))) => busy(call.id)?,
                    Err(mpsc::TrySendError::Disconnected(_)) => {
                        return Err("Lecteur fermé.".into());
                    }
                }
            }
        })();
        drop(tx);
        if let Some((sender, thread)) = registry {
            drop(sender);
            thread
                .join()
                .map_err(|_| "Contrôle des adresses interrompu.")??;
        }
        handle.join().map_err(|_| "Lecteur interrompu.")??;
        result
    })
}

fn open_inbox(path: &Path) -> Result<Connection, Failure> {
    let db = crate::delivery_spool::private_connection(path)?;
    db.execute_batch(
        "PRAGMA synchronous=FULL;
        CREATE TABLE IF NOT EXISTS inbox(id TEXT PRIMARY KEY, message TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS admissions(request TEXT PRIMARY KEY, task TEXT NOT NULL, round INTEGER NOT NULL);",
    )?;
    Ok(db)
}

fn persist(db: &Connection, msg: &BridgetMessage) -> Result<(), Failure> {
    let inserted = db.execute(
        "INSERT INTO inbox(id,message) VALUES (?1,?2) ON CONFLICT(id) DO NOTHING",
        params![msg.id, serde_json::to_string(msg)?],
    )?;
    if inserted == 0 {
        let saved: String =
            db.query_row("SELECT message FROM inbox WHERE id=?1", [&msg.id], |r| {
                r.get(0)
            })?;
        let mut original: BridgetMessage = serde_json::from_str(&saved)?;
        crate::delivery_spool::normalize_replay_metadata(&mut original, msg);
        if &original != msg {
            return Err(
                "Un retour différent porte déjà cette référence. Vérifiez la remise.".into(),
            );
        }
    }
    Ok(())
}

// Figer la limite à l'ouverture. Les nouvelles réceptions suivent le chemin
// direct et ne doivent pas être présentées une seconde fois pendant la reprise.
struct Replay {
    cursor: i64,
    through: i64,
    waiting: std::collections::HashSet<String>,
}

impl Replay {
    fn open(db: &Connection) -> Result<Self, Failure> {
        Ok(Self {
            cursor: 0,
            through: db.query_row("SELECT COALESCE(max(rowid),0) FROM inbox", [], |r| r.get(0))?,
            waiting: Default::default(),
        })
    }

    fn pending(&mut self, db: &Connection) -> Result<Vec<Value>, Failure> {
        if self.through == 0 || !self.waiting.is_empty() {
            return Ok(Vec::new());
        }
        let mut select =
            db.prepare("SELECT rowid,id,message FROM inbox WHERE rowid>?1 AND rowid<=?2 ORDER BY rowid LIMIT 64")?;
        let mut rows = select.query([self.cursor, self.through])?;
        let mut messages = Vec::new();
        while let Some(row) = rows.next()? {
            self.cursor = row.get(0)?;
            let id: String = row.get(1)?;
            // Une ligne corrompue est signalée sans corps. Le bureau la diffère
            // et la conserve pour examen sans arrêter la lecture des suivantes.
            let value = row
                .get::<_, String>(2)
                .ok()
                .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
                .filter(|m| m["id"].as_str() == Some(id.as_str()) && m["body"].is_string())
                .unwrap_or_else(|| json!({"id":id}));
            self.waiting.insert(id);
            messages.push(value);
        }
        if messages.is_empty() {
            self.through = 0;
        }
        Ok(messages)
    }

    fn settle(&mut self, db: &Connection, id: &str, stored: bool) -> Result<Vec<Value>, Failure> {
        if stored {
            db.execute("DELETE FROM inbox WHERE id=?1", [id])?;
        }
        if self.waiting.remove(id) && self.waiting.is_empty() {
            return self.pending(db);
        }
        Ok(Vec::new())
    }
}

fn deliver(db: &Connection, msg: &BridgetMessage) -> Result<(), Failure> {
    persist(db, msg)?;
    reply(&json!({"incoming":msg}))
}

fn handle(
    frame: DaemonToWrapper,
    db: &Connection,
    tracker: &mut IdempotentDeliveryTracker,
) -> Result<Vec<WrapperToDaemon>, Failure> {
    match frame {
        DaemonToWrapper::ProjectContextResult { project, .. } => {
            // Le chemin et les références du projet restent dans le relais.
            let scope = project
                .as_ref()
                .and_then(crate::agent_profile::personal::project_scope);
            reply(
                &json!({"projectChecked":project.is_some(),"personalInbox":project.is_some(),"limitScope":scope}),
            )?;
        }
        DaemonToWrapper::DesktopInboxReady => reply(&json!({"personalInbox":true}))?,
        DaemonToWrapper::Deliver { message, .. } => deliver(db, &message)?,
        DaemonToWrapper::DeliveryReceiptQuery {
            delivery_id,
            recipient_instance_id,
            delivery_generation,
        } => {
            return Ok(tracker
                .receipt_report(
                    delivery_id,
                    &recipient_instance_id,
                    delivery_generation,
                    unix_now_secs(),
                )
                .into_iter()
                .collect());
        }
        DaemonToWrapper::DeliverIdempotent {
            delivery_id,
            recipient_instance_id,
            delivery_generation,
            expires_at,
            message,
            ..
        } => {
            return Ok(wrapper::deliver_idempotent_to_interactive(
                tracker,
                delivery_id,
                recipient_instance_id,
                delivery_generation,
                expires_at,
                message,
                unix_now_secs(),
                |msg| deliver(db, msg).map_err(|e| e.to_string()),
            ));
        }
        DaemonToWrapper::Disconnect => return Err("Liaison fermée par Bridget.".into()),
        _ => {}
    }
    Ok(Vec::new())
}

struct InstanceProof(PathBuf);
impl Drop for InstanceProof {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

/// Le parent fournit une clé aléatoire du profil sur l'entrée standard.
fn attention(
    task: &str,
    items: Vec<bridget_transport::protocol::HumanInboxItemFrame>,
    open_count: u32,
) -> Value {
    let truncated = (items.len() as u64) < u64::from(open_count);
    let entries = items
        .into_iter()
        .filter(|item| item.subject.delegation_id.as_deref() == Some(task))
        .map(|item| json!({"id":item.id,"context":item.context,"options":item.options}))
        .collect::<Vec<_>>();
    json!({"items":entries,"truncated":truncated})
}

// Pour une migration, calculer les identités sans ouvrir de boîte ni
// enregistrer une présence. La conversion reste celle de l'adaptateur.
fn history_identities(input: impl Read) -> Result<Value, Failure> {
    let ids: Vec<String> = serde_json::from_reader(input.take(INPUT_LIMIT))?;
    if ids.len() > 4096
        || ids
            .iter()
            .any(|id| id.is_empty() || id.len() > 512 || id.chars().any(char::is_control))
    {
        return Err("Liste de conversations invalide.".into());
    }
    Ok(Value::Array(
        ids.iter()
            .map(|id| Value::String(crate::t3code::stable_uuid(id)))
            .collect(),
    ))
}

pub fn run() -> Result<(), Failure> {
    if std::env::args().nth(1).as_deref() == Some("--history-identities") {
        return reply(&history_identities(std::io::stdin().lock())?);
    }
    if std::env::args().nth(1).as_deref() == Some("--attention") {
        use bridget_transport::protocol::{HUMAN_INBOX_CONTRACT_VERSION, HumanInboxListFilter};
        let task = std::env::args().nth(2).ok_or("Mission manquante.")?;
        Uuid::parse_str(&task)?;
        let result = crate::cli::send_control_request(WrapperToDaemon::HumanInboxList {
            version: HUMAN_INBOX_CONTRACT_VERSION,
            state: HumanInboxListFilter::Open,
            limit: 500,
        })?;
        let DaemonToWrapper::HumanInbox { items, open_count } = result else {
            return Err("Boîte de décisions indisponible.".into());
        };
        return reply(&attention(&task, items, open_count));
    }
    let mut key = String::new();
    std::io::stdin().lock().take(40).read_line(&mut key)?;
    let existing = key.starts_with('!');
    let project = Uuid::parse_str(key.trim().trim_start_matches('!'))?;
    let namespace = Namespace::from_environment()?;
    let dir = namespace.root.join("desktop-inbox");
    ensure_private_directory(&namespace.root)?;
    ensure_private_directory(&dir)?;
    let file = dir.join(format!("{project}.sqlite"));
    let _lease = acquire(&file)?;
    let create = !file.exists();
    if existing && create {
        return Err("Identité du bureau absente. Rétablissez le profil du projet.".into());
    }
    let db = open_inbox(&file)?;
    let (agent, instance) = restore_identity(&db, existing)?;
    ensure_private_directory(&namespace.root.join("state"))?;
    let _proof = InstanceProof(crate::mcp_identity::credential_path(
        &namespace.root,
        &instance,
    ));
    let mut tracker = IdempotentDeliveryTracker::open_at(&namespace.root.join("state"), &instance)?;
    let (mut reader, mut writer, registered) =
        wrapper::connect_and_register_with_domain_at(ConnectAndRegisterWithDomainAtArgs {
            socket: &namespace.socket,
            agent_type: "operator",
            agent_id: Some(&agent),
            host: &wrapper::host_name(),
            protocol: "operator",
            channel: None,
            mode: PresenceMode::Cli,
            location: None,
            os: &wrapper::operating_system(),
            instance_id: &instance,
            turn_in_progress: false,
            turn_attest: false,
        })?;
    if agent != registered {
        return Err("Le projet a reçu une autre identité.".into());
    }
    reply(&json!({"ready":agent,"projectCheck":true,"longMessageV1":true}))?;
    let mut replay = Replay::open(&db)?;
    for message in replay.pending(&db)? {
        reply(&json!({"incoming":message}))?;
    }
    let (tx, rx) = mpsc::sync_channel(64);
    let daemon = tx.clone();
    std::thread::spawn(move || {
        while let Ok(Some(line)) = read_unix_line(
            &mut reader,
            4 * 1024 * 1024,
            LineDeadline::AfterFirstByte(Duration::from_secs(10)),
        ) {
            let Ok(frame) = serde_json::from_slice::<DaemonToWrapper>(&line) else {
                break;
            };
            if daemon.send(Event::Frame(Box::new(frame))).is_err() {
                return;
            }
        }
        let _ = daemon.send(Event::Lost);
    });
    std::thread::spawn(move || {
        let event = if commands(&agent, &instance, &namespace.socket, &tx).is_ok() {
            Event::Closed
        } else {
            Event::Lost
        };
        let _ = tx.send(event);
    });
    let interval = Duration::from_secs(10);
    let mut next = Instant::now() + interval;
    loop {
        let reports = match rx.recv_timeout(next.saturating_duration_since(Instant::now())) {
            Ok(Event::Frame(frame)) => handle(*frame, &db, &mut tracker)?,
            Ok(Event::Delivery { id, stored }) => {
                for message in replay.settle(&db, &id, stored)? {
                    reply(&json!({"incoming":message}))?;
                }
                Vec::new()
            }
            Ok(Event::Admission { id, key, value }) => {
                remember(&db, &key, &value)?;
                reply(&json!({"id":id,"data":value}))?;
                Vec::new()
            }
            Ok(Event::Lookup { id, key }) => {
                reply(&json!({"id":id,"data":receipt(&db,&key)?}))?;
                Vec::new()
            }
            Ok(Event::Closed) => return Ok(()),
            Ok(Event::Lost) | Err(RecvTimeoutError::Disconnected) => {
                return Err("Liaison interrompue. Vérifiez les reçus.".into());
            }
            Err(RecvTimeoutError::Timeout) => Vec::new(),
        };
        for report in reports {
            writeln!(writer, "{}", encode(&report)?)?;
        }
        if Instant::now() >= next {
            writeln!(writer, "{}", encode(&WrapperToDaemon::Heartbeat)?)?;
            next = Instant::now() + interval;
        }
        writer.flush()?;
    }
}

#[cfg(test)]
#[path = "desktop_link_tests.rs"]
mod tests;
