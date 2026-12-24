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
    let (id, instance): (String, String) =
        db.query_row("SELECT id,instance FROM owner", [], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })?;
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
            "resume_fallback_context",
            "expected_base_commit",
            "posture",
            "workspace",
            "quota_fallback_authorized",
            "resume_on_limit",
            "reply_timeout",
            "child_requests",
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
        && a.get("resume_fallback_context").is_none_or(|v| {
            a.get("resume_task_id").is_some()
                && text_input(v)
                && v.as_str()
                    .zip(a["task"].as_str())
                    .is_some_and(|(context, task)| {
                        context.len().saturating_add(task.len()) <= 65536
                    })
        })
        && a["cwd"]
            .as_str()
            .is_some_and(|s| std::env::current_dir().is_ok_and(|p| p == Path::new(s)))
        && matches!(a["posture"].as_str(), Some("discovery" | "development"))
        && fields(&a["workspace"], &["strategy"])
        && (a["workspace"]["strategy"] == "shared"
            || a["workspace"]["strategy"] == "worktree" && a["expected_base_commit"].is_string())
        && a["child_requests"] == "forward"
        && a["quota_fallback_authorized"] == false
        && a["resume_on_limit"].is_boolean()
        && a["reply_timeout"] == 3600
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
                ],
            ) && a["to"]
                .as_str()
                .is_some_and(|s| bridget_core::router::validate_agent_id(s).is_ok())
                && reference(&a["id"])
                && text_input(&a["body"])
                && a["issued_at"].is_u64()
                && a.get("intent")
                    .is_none_or(|v| v == "steer" && a["reply"] == false)
                && a.get("reply_timeout")
                    .is_none_or(|v| v == 3600 && a["reply"] == true)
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
        "bridget_ledger" => {
            fields(a, &["view", "limit"])
                && a["view"] == "messages"
                && a["limit"].as_u64().is_some_and(|n| (1..=200).contains(&n))
        }
        "bridget_task_status" | "bridget_task_cancel" => {
            fields(a, &["task_id"]) && reference(&a["task_id"])
        }
        "bridget_task_continue" => {
            fields(a, &["task_id", "request_id", "task"])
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

fn commands(
    agent: &str,
    instance: &str,
    socket: &Path,
    tx: &mpsc::SyncSender<Event>,
) -> Result<(), Failure> {
    let mut input = std::io::stdin().lock();
    loop {
        let mut line = String::new();
        if input.by_ref().take(INPUT_LIMIT).read_line(&mut line)? == 0 {
            return Ok(());
        }
        if !line.ends_with('\n') {
            return Err("Requête trop longue ou interrompue.".into());
        }
        let Call { id, action, args } = serde_json::from_str(&line)?;
        if matches!(action.as_str(), "consumed" | "deferred") {
            let item = args["id"].as_str().ok_or("Réception sans référence.")?;
            tx.send(Event::Delivery {
                id: item.to_owned(),
                stored: action == "consumed",
            })?;
            continue;
        }
        if action == "admission_receipt" {
            let key = args["request_id"]
                .as_str()
                .ok_or("Clé manquante.")?
                .to_owned();
            tx.send(Event::Lookup { id, key })?;
            continue;
        }
        let result = if allowed(&action, &args) {
            crate::mcp::execute_tool_at_with_scope(
                agent,
                instance,
                &action,
                args.as_object().ok_or("Format invalide.")?,
                socket,
            )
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
                continue;
            }
            Ok(value) => json!({"id":id,"data":value}),
            Err(ClientError::InvalidParams(message)) => {
                json!({"id":id,"error":message,"code":"invalid_arguments"})
            }
            Err(ClientError::Technical { code, message }) => {
                json!({"id":id,"error":message,"code":code})
            }
        })?;
    }
}

fn open_inbox(path: &Path) -> Result<Connection, Failure> {
    validate_state_file(path, false)?;
    if !path.exists() {
        use std::os::unix::fs::OpenOptionsExt;
        std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(path)?;
    }
    let db = Connection::open(path)?;
    db.execute_batch(
        "PRAGMA synchronous=FULL;
        CREATE TABLE IF NOT EXISTS inbox(id TEXT PRIMARY KEY, message TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS admissions(request TEXT PRIMARY KEY, task TEXT NOT NULL, round INTEGER NOT NULL);",
    )?;
    Ok(db)
}

fn persist(db: &Connection, msg: &BridgetMessage) -> Result<(), Failure> {
    db.execute(
        "INSERT OR IGNORE INTO inbox(id,message) VALUES (?1,?2)",
        params![msg.id, serde_json::to_string(msg)?],
    )?;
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
    reply(&json!({"ready":agent}))?;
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
