//! Contrat t3code — seul point de dépendance de Bridget à l'API HTTP locale
//! de t3code et à sa commande `t3` (session 098, contrat vérifié sur
//! T3 Code 0.0.40 le 2026-09-14). Tout ce qui est lu est validé champ par
//! champ ; une forme inattendue est un refus nommé, jamais un état inventé.
//! Bridget n'écrit dans t3code que par `dispatch` ; la base d'authentification
//! n'est touchée que par la commande officielle `t3`.

use crate::t3code_contract_v2 as v2;
use serde_json::Value;
use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::fmt;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;
use std::time::Instant;

/// Fichier d'état publié par le serveur t3code (`<base>/userdata/`).
pub const RUNTIME_FILE: &str = "server-runtime.json";
const HTTP_TIMEOUT: Duration = Duration::from_secs(10);
const SNAPSHOT_HTTP_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_RESPONSE_BYTES: u64 = 16 * 1024 * 1024;
// La fenêtre officielle peut conserver un tour volumineux, même lorsque
// payloadBudgetExceeded=true. Budget réservé aux routes de détail de fil.
const MAX_BOUNDED_THREAD_RESPONSE_BYTES: u64 = 64 * 1024 * 1024;
// L'instantané global (`/api/orchestration/shell` ou `/snapshot`) croît avec
// l'historique des fils et des projections natives T3 (>16 Mio observés à
// ~5 470 fils). Budget dédié, distinct du plafond général de 16 Mio.
const MAX_SNAPSHOT_RESPONSE_BYTES: u64 = 128 * 1024 * 1024;

fn read_response_body(response: impl Read, limit: u64) -> Result<String, ContractError> {
    let mut bytes = Vec::new();
    Read::take(response, limit + 1)
        .read_to_end(&mut bytes)
        .map_err(http_read_error)?;
    if bytes.len() as u64 > limit {
        return Err(shape(
            "HTTP T3",
            &format!("response limit (> {} MiB)", limit / (1024 * 1024)),
        ));
    }
    String::from_utf8(bytes).map_err(|_| shape("HTTP T3", "UTF-8"))
}
fn http_read_error(error: std::io::Error) -> ContractError {
    let code = match error.kind() {
        std::io::ErrorKind::TimedOut | std::io::ErrorKind::WouldBlock => "http_timeout",
        _ => "http_response_interrupted",
    };
    ContractError::Transport(code.into())
}

fn http_request_error(error: minreq::Error) -> ContractError {
    match error {
        minreq::Error::IoError(error)
            if matches!(
                error.kind(),
                std::io::ErrorKind::TimedOut | std::io::ErrorKind::WouldBlock
            ) =>
        {
            http_read_error(error)
        }
        _ => ContractError::Transport("http_request_unavailable".into()),
    }
}

/// Sujet de toutes les sessions Bridget ; le libellé porte l'installation.
pub const TOKEN_SUBJECT: &str = "bridget";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ContractError {
    /// t3code n'est pas démarré : fichier d'état absent.
    NotRunning(PathBuf),
    /// Forme inattendue : route ou fichier, puis champ.
    InvalidShape {
        source: &'static str,
        field: String,
    },
    /// Le serveur annonce une adresse hors de la boucle locale.
    NotLoopback(String),
    /// Le PID publié ne vit plus : fichier périmé.
    StaleRuntime(u32),
    Unauthorized,
    Http {
        status: u16,
        body: String,
    },
    Transport(String),
    /// Preuve RPC typée d'un refus enregistré pour CETTE commande de classement.
    CommandRejected {
        command_id: String,
    },
    /// La commande `t3` est absente ou a échoué.
    Cli(String),
}

impl fmt::Display for ContractError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NotRunning(path) => write!(f, "t3code non démarré : {} absent", path.display()),
            Self::InvalidShape { source, field } => {
                write!(f, "forme t3code inattendue ({source}) : champ {field}")
            }
            Self::NotLoopback(host) => write!(f, "t3code hors boucle locale refusé : {host}"),
            Self::StaleRuntime(pid) => write!(f, "fichier d'état t3code périmé : PID {pid} absent"),
            Self::Unauthorized => write!(f, "t3code : jeton refusé (401)"),
            Self::Http { status, body } => write!(f, "t3code HTTP {status} : {body}"),
            Self::Transport(detail) => write!(f, "t3code injoignable : {detail}"),
            Self::CommandRejected { command_id } => write!(
                f,
                "t3code a confirmé le refus de la commande de classement {command_id} ; son motif détaillé n'est pas exposé par ce reçu"
            ),
            Self::Cli(detail) => write!(f, "commande t3 : {detail}"),
        }
    }
}

impl std::error::Error for ContractError {}

fn shape(source: &'static str, field: &str) -> ContractError {
    ContractError::InvalidShape {
        source,
        field: field.to_string(),
    }
}

fn str_field<'a>(
    value: &'a Value,
    source: &'static str,
    field: &str,
) -> Result<&'a str, ContractError> {
    // `field` est le libellé du refus (chemin lisible) ; la clé JSON lue est
    // son dernier segment (`projects[].id` → `id`).
    let key = field.rsplit('.').next().unwrap_or(field);
    value
        .get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| shape(source, field))
}

fn opt_str(value: &Value, field: &str) -> Option<String> {
    value
        .get(field)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

/// Répertoire de base de t3code : `T3CODE_HOME` sinon `~/.t3`.
pub fn base_dir() -> Result<PathBuf, ContractError> {
    if let Some(home) = std::env::var_os("T3CODE_HOME").filter(|v| !v.is_empty()) {
        return Ok(PathBuf::from(home));
    }
    std::env::var_os("HOME")
        .map(|home| PathBuf::from(home).join(".t3"))
        .ok_or_else(|| ContractError::Cli("HOME absent".into()))
}

pub fn runtime_file(base: &Path) -> PathBuf {
    base.join("userdata").join(RUNTIME_FILE)
}

/// Serveur t3code local attesté : port publié et PID vivant.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServerRuntime {
    pub port: u16,
    pub pid: u32,
}

impl ServerRuntime {
    /// Adresse reconstruite : jamais l'`origin` publié, toujours la boucle locale.
    pub fn base_url(&self) -> String {
        format!("http://127.0.0.1:{}", self.port)
    }
}

/// Lit et valide le fichier d'état. `alive` dit si un PID vit (injecté pour les tests).
pub fn parse_runtime(
    text: &str,
    alive: impl Fn(u32) -> bool,
) -> Result<ServerRuntime, ContractError> {
    const SRC: &str = "server-runtime.json";
    let value: Value = serde_json::from_str(text).map_err(|_| shape(SRC, "json"))?;
    // L'application publie `host` ; `t3 --mode web` ne publie que `origin`.
    // Les deux sont acceptés, aucun des deux n'est une adresse de confiance :
    // l'hôte lu ne sert qu'à refuser une écoute non locale.
    let host = match value.get("host").and_then(Value::as_str) {
        Some(host) => host.to_string(),
        None => origin_host(&value).ok_or_else(|| shape(SRC, "host"))?,
    };
    if !matches!(host.as_str(), "127.0.0.1" | "localhost" | "::1") {
        return Err(ContractError::NotLoopback(host));
    }
    let port = value
        .get("port")
        .and_then(Value::as_u64)
        .filter(|p| (1..=65535).contains(p))
        .ok_or_else(|| shape(SRC, "port"))? as u16;
    let pid = value
        .get("pid")
        .and_then(Value::as_u64)
        .filter(|p| *p > 0 && *p <= u32::MAX as u64)
        .ok_or_else(|| shape(SRC, "pid"))? as u32;
    if !alive(pid) {
        return Err(ContractError::StaleRuntime(pid));
    }
    Ok(ServerRuntime { port, pid })
}

/// Hôte d'une origine `http://<hôte>:<port>` publiée par le serveur web.
fn origin_host(value: &Value) -> Option<String> {
    let origin = value.get("origin").and_then(Value::as_str)?;
    let rest = origin
        .strip_prefix("http://")
        .or_else(|| origin.strip_prefix("https://"))?;
    let authority = rest.split('/').next()?;
    let host = match authority.rsplit_once(':') {
        Some((host, port)) if port.chars().all(|c| c.is_ascii_digit()) => host,
        _ => authority,
    };
    (!host.is_empty()).then(|| host.trim_matches(['[', ']']).to_string())
}

pub fn read_runtime(base: &Path) -> Result<ServerRuntime, ContractError> {
    let path = runtime_file(base);
    let text =
        std::fs::read_to_string(&path).map_err(|_| ContractError::NotRunning(path.clone()))?;
    // SAFETY: kill(pid, 0) est l'idiome POSIX de sonde d'existence ; aucun signal n'est envoyé.
    parse_runtime(&text, |pid| unsafe { libc::kill(pid as i32, 0) == 0 })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LatestTurn {
    pub turn_id: String,
    pub state: String,
    pub assistant_message_id: Option<String>,
    /// Même createdAt de la commande que le message utilisateur (projection T3).
    pub requested_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionSummary {
    pub provider_name: String,
    pub provider_instance_id: Option<String>,
    pub status: String,
    pub active_turn_id: Option<String>,
}

/// Une projection native est un fil de présentation, jamais une présence fournisseur.
pub(crate) fn is_native_projection(thread: &Value) -> Result<bool, ContractError> {
    let Some(marker) = thread.get("bridgetTaskRef") else {
        return Ok(false);
    };
    let bad = || shape("snapshot", "threads[].bridgetTaskRef");
    let object = marker.as_object().ok_or_else(bad)?;
    const KEYS: [&str; 7] = [
        "version",
        "taskId",
        "rootThreadId",
        "parentTaskId",
        "generation",
        "seq",
        "status",
    ];
    if object.len() != KEYS.len()
        || KEYS.iter().any(|key| !object.contains_key(*key))
        || marker["version"] != 1
    {
        return Err(bad());
    }
    let uuid = |v: &Value| {
        v.as_str()
            .is_some_and(|s| crate::threads::canonical_uuid(s).as_deref() == Some(s))
    };
    if !uuid(&marker["taskId"])
        || !uuid(&marker["generation"])
        || (!marker["parentTaskId"].is_null() && !uuid(&marker["parentTaskId"]))
        || !marker["rootThreadId"].as_str().is_some_and(|s| {
            !s.is_empty() && s.len() <= 2048 && !s.chars().any(bridget_core::is_disallowed_control)
        })
        || marker["seq"]
            .as_u64()
            .is_none_or(|n| n > bridget_transport::protocol::HUMAN_LINEAGE_MAX_SEQ)
        || !marker["status"].as_str().is_some_and(|s| {
            matches!(
                s,
                "queued"
                    | "starting"
                    | "mission_pending"
                    | "working"
                    | "waiting_for_children"
                    | "cancelling"
                    | "result_available"
                    | "failed"
                    | "cancelled"
            )
        })
    {
        return Err(bad());
    }
    Ok(true)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ThreadSummary {
    pub id: String,
    pub project_id: String,
    /// Racine publiée du projet T3. Distincte du worktree et du domaine.
    pub workspace_root: Option<String>,
    pub title: String,
    /// Présent même sur un fil jamais démarré : c'est la seule source du
    /// fournisseur tant qu'aucune session n'existe.
    pub provider_instance_id: Option<String>,
    /// Nature du lien au parent publiée par T3 V2. Absente sur V1 et sur une
    /// racine : aucune filiation n'est déduite du titre ou de l'identifiant.
    pub relationship_to_parent: Option<String>,
    /// Politique du fil, répétée telle quelle au démarrage d'un tour : le pont
    /// ne décide jamais du niveau d'approbation à la place de l'humain.
    pub runtime_mode: String,
    pub interaction_mode: String,
    pub worktree_path: Option<String>,
    pub archived_at: Option<String>,
    pub deleted_at: Option<String>,
    /// « settled » = conversation rangée par l'humain ou issue d'un import
    /// d'historique. Ce n'est pas un agent joignable.
    pub settled_override: Option<String>,
    pub updated_at: String,
    pub latest_turn: Option<LatestTurn>,
    pub session: Option<SessionSummary>,
    /// T3 atteste que le tour en cours accepte un message sans être coupé.
    /// `None` : T3 ne se prononce pas (version ancienne ou aucun tour actif).
    pub mid_turn_steer: Option<bool>,
    /// Le dernier tour a échoué faute de quota ; retour annoncé, en secondes.
    pub usage_limit_until: Option<i64>,
}

/// Une question ouverte refuse toujours, même si T3 ne se prononce pas : un
/// message arrivé à ce moment peut bloquer le fil. Sinon, seul `true`
/// autorise, avec un tour actif ; une valeur inattendue vaut refus.
fn mid_turn_steer(thread: &Value) -> Option<bool> {
    let set = |key: &str| thread.get(key).is_some_and(|value| !value.is_null());
    if set("pendingRuntimeRequest") {
        return Some(false);
    }
    set("supportsNonInterruptingSteer")
        .then(|| thread["supportsNonInterruptingSteer"] == Value::Bool(true) && set("activeRunId"))
}

impl ThreadSummary {
    /// Un fil archivé, supprimé ou rangé n'est plus un agent joignable.
    /// L'import d'historique de t3code range ses fils : sans ce filtre, des
    /// centaines de conversations passées apparaîtraient dans l'annuaire.
    pub fn is_live(&self) -> bool {
        self.archived_at.is_none()
            && self.deleted_at.is_none()
            && self.settled_override.as_deref() != Some("settled")
    }
    /// Empreinte de changement : t3code 0.0.40 n'expose pas de séquence par fil.
    pub fn change_key(&self) -> String {
        format!(
            "{}|{}|{}",
            self.updated_at,
            self.latest_turn
                .as_ref()
                .map(|t| t.turn_id.as_str())
                .unwrap_or("-"),
            self.latest_turn
                .as_ref()
                .map(|t| t.state.as_str())
                .unwrap_or("-")
        )
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Project {
    pub id: String,
    pub workspace_root: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Snapshot {
    pub snapshot_sequence: u64,
    pub projects: Vec<Project>,
    pub threads: Vec<ThreadSummary>,
}

fn parse_latest_turn(
    value: Option<&Value>,
    source: &'static str,
) -> Result<Option<LatestTurn>, ContractError> {
    let Some(turn) = value.filter(|v| !v.is_null()) else {
        return Ok(None);
    };
    Ok(Some(LatestTurn {
        turn_id: str_field(turn, source, "latestTurn.turnId")?.to_string(),
        state: str_field(turn, source, "latestTurn.state")?.to_string(),
        requested_at: opt_str(turn, "requestedAt"),
        assistant_message_id: opt_str(turn, "assistantMessageId"),
    }))
}

pub fn parse_snapshot(text: &str) -> Result<Snapshot, ContractError> {
    const SRC: &str = "GET /api/orchestration/snapshot";
    let value: Value = serde_json::from_str(text).map_err(|_| shape(SRC, "json"))?;
    let snapshot_sequence = value
        .get("snapshotSequence")
        .and_then(Value::as_u64)
        .ok_or_else(|| shape(SRC, "snapshotSequence"))?;
    let mut projects = Vec::new();
    let mut project_roots: HashMap<String, Option<String>> = HashMap::new();
    for project in value
        .get("projects")
        .and_then(Value::as_array)
        .ok_or_else(|| shape(SRC, "projects"))?
    {
        let project = Project {
            id: str_field(project, SRC, "projects[].id")?.to_string(),
            workspace_root: str_field(project, SRC, "projects[].workspaceRoot")?.to_string(),
        };
        project_roots
            .entry(project.id.clone())
            .and_modify(|root| *root = None)
            .or_insert_with(|| Some(project.workspace_root.clone()));
        projects.push(project);
    }
    let mut threads = Vec::new();
    for thread in value
        .get("threads")
        .and_then(Value::as_array)
        .ok_or_else(|| shape(SRC, "threads"))?
    {
        if is_native_projection(thread)? {
            continue;
        }
        let session = match thread.get("session").filter(|s| !s.is_null()) {
            Some(session) => Some(SessionSummary {
                provider_name: str_field(session, SRC, "threads[].session.providerName")?
                    .to_string(),
                provider_instance_id: opt_str(session, "providerInstanceId"),
                status: str_field(session, SRC, "threads[].session.status")?.to_string(),
                active_turn_id: opt_str(session, "activeTurnId"),
            }),
            None => None,
        };
        let project_id = str_field(thread, SRC, "threads[].projectId")?.to_string();
        // Une référence absente ou ambiguë ne devient pas une preuve depuis
        // le chemin de travail, le titre ou le cwd de l'adaptateur.
        let workspace_root = project_roots.get(&project_id).cloned().flatten();
        threads.push(ThreadSummary {
            id: str_field(thread, SRC, "threads[].id")?.to_string(),
            project_id,
            workspace_root,
            title: opt_str(thread, "title").unwrap_or_default(),
            provider_instance_id: thread
                .get("modelSelection")
                .and_then(|selection| opt_str(selection, "instanceId")),
            relationship_to_parent: thread
                .get("lineage")
                .and_then(|lineage| opt_str(lineage, "relationshipToParent")),
            // Défauts volontairement restrictifs si t3code cessait de les publier.
            runtime_mode: opt_str(thread, "runtimeMode")
                .unwrap_or_else(|| "approval-required".to_string()),
            interaction_mode: opt_str(thread, "interactionMode")
                .unwrap_or_else(|| "default".to_string()),
            worktree_path: opt_str(thread, "worktreePath"),
            archived_at: opt_str(thread, "archivedAt"),
            deleted_at: opt_str(thread, "deletedAt"),
            settled_override: opt_str(thread, "settledOverride"),
            updated_at: str_field(thread, SRC, "threads[].updatedAt")?.to_string(),
            latest_turn: parse_latest_turn(thread.get("latestTurn"), SRC)?,
            session,
            mid_turn_steer: mid_turn_steer(thread),
            usage_limit_until: (thread["status"] == "failed"
                && thread["lastErrorClass"] == "usage_limit")
                .then(|| opt_str(thread, "usageLimitResetAt"))
                .flatten()
                .and_then(|at| crate::usage_quotas::parse_iso8601_utc(&at)),
        });
    }
    Ok(Snapshot {
        snapshot_sequence,
        projects,
        threads,
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Message {
    pub id: String,
    pub role: String,
    pub text: String,
    pub streaming: bool,
    pub turn_id: Option<String>,
    pub created_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Activity {
    pub id: String,
    pub kind: String,
    pub turn_id: Option<String>,
    pub payload: Value,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct ThreadDetail {
    pub messages: Vec<Message>,
    pub latest_turn: Option<LatestTurn>,
    pub activities: Vec<Activity>,
    pub activities_available: bool,
}

pub fn parse_thread_detail(text: &str) -> Result<ThreadDetail, ContractError> {
    const SRC: &str = "GET /api/orchestration/threads/:id";
    let value: Value = serde_json::from_str(text).map_err(|_| shape(SRC, "json"))?;
    let thread = value.get("thread").ok_or_else(|| shape(SRC, "thread"))?;
    let mut messages = Vec::new();
    for message in thread
        .get("messages")
        .and_then(Value::as_array)
        .ok_or_else(|| shape(SRC, "thread.messages"))?
    {
        messages.push(Message {
            id: str_field(message, SRC, "messages[].id")?.to_string(),
            role: str_field(message, SRC, "messages[].role")?.to_string(),
            text: message
                .get("text")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string(),
            streaming: message
                .get("streaming")
                .and_then(Value::as_bool)
                .ok_or_else(|| shape(SRC, "messages[].streaming"))?,
            turn_id: opt_str(message, "turnId"),
            created_at: opt_str(message, "createdAt"),
        });
    }
    let mut activities = Vec::new();
    if let Some(items) = thread.get("activities").and_then(Value::as_array) {
        if items.len() > 4096 {
            return Err(shape(SRC, "activities: limite 4096 dépassée"));
        }
        for item in items {
            activities.push(Activity {
                id: str_field(item, SRC, "activities[].id")?.to_string(),
                kind: str_field(item, SRC, "activities[].kind")?.to_string(),
                turn_id: opt_str(item, "turnId"),
                payload: item.get("payload").cloned().unwrap_or(Value::Null),
            });
        }
    }
    Ok(ThreadDetail {
        messages,
        latest_turn: parse_latest_turn(thread.get("latestTurn"), SRC)?,
        activities,
        activities_available: thread.get("activities").is_some_and(Value::is_array),
    })
}

/// Commande `thread.turn.start` : `commandId` = identifiant de remise (t3code
/// déduplique dessus), `messageId` choisi par le pont pour la corrélation.
pub fn turn_start_command(
    thread_id: &str,
    command_id: &str,
    message_id: &str,
    text: &str,
    runtime_mode: &str,
    interaction_mode: &str,
) -> Value {
    // `runtimeMode` et `interactionMode` sont exigés par la route HTTP (le
    // schéma client n'a pas de valeur par défaut, contrairement au schéma
    // interne) ; ils reprennent ceux du fil pour ne pas changer sa politique.
    serde_json::json!({
        "type": "thread.turn.start",
        "commandId": command_id,
        "threadId": thread_id,
        "message": { "messageId": message_id, "role": "user", "text": text, "attachments": [] },
        "runtimeMode": runtime_mode,
        "interactionMode": interaction_mode,
        "createdAt": iso_now(),
    })
}

pub fn iso_now() -> String {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default();
    let secs = now.as_secs() as i64;
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    // Conversion civile (algorithme de Howard Hinnant), sans dépendance de date.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    format!(
        "{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}.{:03}Z",
        rem / 3600,
        (rem % 3600) / 60,
        rem % 60,
        now.subsec_millis()
    )
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DispatchResult {
    pub sequence: u64,
}

/// Client HTTP loopback minimal, un jeton porteur, délais bornés.
#[derive(Clone)]
pub struct Client {
    base_url: String,
    token: String,
    v2: Cell<Option<bool>>,
    shell_omit_idle_subagents: Cell<bool>,
    shell_omit_older_settled: Cell<bool>,
    providers: RefCell<HashMap<String, String>>,
    providers_at: Cell<Option<Instant>>,
}

fn shell_snapshot_path(omit_idle_subagents: bool, omit_older_settled: bool) -> &'static str {
    match (omit_idle_subagents, omit_older_settled) {
        (true, true) => "/api/orchestration/shell?omitIdleSubagents=1&omitOlderSettled=1",
        (true, false) => "/api/orchestration/shell?omitIdleSubagents=1",
        (false, true) => "/api/orchestration/shell?omitOlderSettled=1",
        (false, false) => "/api/orchestration/shell",
    }
}

impl Client {
    pub fn new(runtime: &ServerRuntime, token: &str) -> Self {
        Self::for_base_url(&runtime.base_url(), token)
    }

    pub fn for_base_url(base_url: &str, token: &str) -> Self {
        Self {
            base_url: base_url.trim_end_matches('/').to_string(),
            token: token.to_string(),
            v2: Cell::new(None),
            shell_omit_idle_subagents: Cell::new(false),
            shell_omit_older_settled: Cell::new(false),
            providers: RefCell::new(HashMap::new()),
            providers_at: Cell::new(None),
        }
    }

    fn request(
        &self,
        method: &str,
        path: &str,
        body: Option<&Value>,
    ) -> Result<String, ContractError> {
        self.request_with_budget(method, path, body, MAX_RESPONSE_BYTES, HTTP_TIMEOUT)
    }

    fn request_with_limit(
        &self,
        method: &str,
        path: &str,
        body: Option<&Value>,
        limit: u64,
    ) -> Result<String, ContractError> {
        self.request_with_budget(method, path, body, limit, HTTP_TIMEOUT)
    }

    fn request_with_budget(
        &self,
        method: &str,
        path: &str,
        body: Option<&Value>,
        limit: u64,
        timeout: Duration,
    ) -> Result<String, ContractError> {
        let url = format!("{}{}", self.base_url, path);
        let mut request = match method {
            "GET" => minreq::get(&url),
            _ => minreq::post(&url),
        }
        .with_header("Authorization", format!("Bearer {}", self.token))
        .with_header("Accept", "application/json")
        .with_header("x-t3-orchestration-protocol", "2")
        .with_max_redirects(0)
        .with_timeout(timeout.as_secs());
        if let Some(body) = body {
            request = request
                .with_header("Content-Type", "application/json")
                .with_body(body.to_string());
        }
        let response = request.send_lazy().map_err(http_request_error)?;
        let status = response.status_code;
        let text = read_response_body(response, limit)?;
        if text.len() as u64 > limit / 2 {
            log::warn!(
                "réponse HTTP T3 volumineuse sur {} : {} Mio / {} Mio",
                path.split('?').next().unwrap_or(path),
                text.len() / (1024 * 1024),
                limit / (1024 * 1024),
            );
        }
        match status {
            200..=299 => Ok(text),
            401 => Err(ContractError::Unauthorized),
            status => Err(ContractError::Http {
                status,
                body: "requête T3 refusée".into(),
            }),
        }
    }

    pub fn snapshot(&self) -> Result<Snapshot, ContractError> {
        self.snapshot_with_options(true, true)
    }

    /// Variante conservant les sous-agents inactifs lorsque le pont analyse
    /// des obligations de drain ou attend la fin d'un sous-agent lié.
    pub fn snapshot_including_idle_subagents(&self) -> Result<Snapshot, ContractError> {
        self.snapshot_with_options(false, true)
    }

    fn snapshot_with_options(
        &self,
        want_omit_idle_subagents: bool,
        want_omit_older_settled: bool,
    ) -> Result<Snapshot, ContractError> {
        let (uses_v2, cap_omit_idle, cap_omit_older) = match self.v2.get() {
            Some(version) => (
                version,
                self.shell_omit_idle_subagents.get(),
                self.shell_omit_older_settled.get(),
            ),
            None => {
                // Les routes inconnues peuvent rendre index.html avec HTTP200.
                // Le descripteur officiel annonce le protocole ; seule la lecture
                // authentifiée qui suit confirme et mémorise ce choix.
                let text = self.request("GET", "/.well-known/t3/environment", None)?;
                let value: Value =
                    serde_json::from_str(&text).map_err(|_| shape("environment", "json"))?;
                str_field(&value, "environment", "environmentId")?;
                str_field(&value, "environment", "serverVersion")?;
                let uses_v2 = match value.get("orchestrationProtocolVersion") {
                    None => false,
                    Some(version) if version.as_u64() == Some(1) => false,
                    Some(version) if version.as_u64() == Some(2) => true,
                    _ => return Err(shape("environment", "orchestrationProtocolVersion")),
                };
                let caps = value.get("capabilities");
                let cap_omit_idle = caps
                    .and_then(|c| c.get("shellThreadFamilies"))
                    .and_then(Value::as_bool)
                    == Some(true);
                let cap_omit_older = caps
                    .and_then(|c| c.get("shellOlderSettled"))
                    .and_then(Value::as_bool)
                    == Some(true);
                (uses_v2, cap_omit_idle, cap_omit_older)
            }
        };
        if !uses_v2 {
            let snapshot = parse_snapshot(&self.request_with_budget(
                "GET",
                "/api/orchestration/snapshot",
                None,
                MAX_SNAPSHOT_RESPONSE_BYTES,
                SNAPSHOT_HTTP_TIMEOUT,
            )?)?;
            self.v2.set(Some(false));
            self.shell_omit_idle_subagents.set(false);
            self.shell_omit_older_settled.set(false);
            return Ok(snapshot);
        }
        let path = shell_snapshot_path(
            want_omit_idle_subagents && cap_omit_idle,
            want_omit_older_settled && cap_omit_older,
        );
        let mut snapshot = v2::parse_snapshot(&self.request_with_budget(
            "GET",
            path,
            None,
            MAX_SNAPSHOT_RESPONSE_BYTES,
            SNAPSHOT_HTTP_TIMEOUT,
        )?)?;
        self.v2.set(Some(true));
        self.shell_omit_idle_subagents.set(cap_omit_idle);
        self.shell_omit_older_settled.set(cap_omit_older);
        // Le nom d'une instance personnalisée n'atteste pas son driver.
        // Catalogue borné partagé par les lectures de ce Client, rafraîchi à30s.
        if self
            .providers_at
            .get()
            .is_none_or(|at| at.elapsed() >= Duration::from_secs(30))
            || snapshot.threads.iter().any(|t| {
                t.provider_instance_id
                    .as_ref()
                    .is_some_and(|id| !self.providers.borrow().contains_key(id))
            })
        {
            let config = v2::rpc(
                &self.base_url,
                &self.token,
                "server.getConfig",
                &serde_json::json!({}),
            )?;
            let mut providers = HashMap::new();
            for provider in config["providers"]
                .as_array()
                .filter(|a| a.len() <= 1024)
                .ok_or_else(|| shape("server.getConfig", "providers"))?
            {
                providers.insert(
                    str_field(provider, "server.getConfig", "instanceId")?.into(),
                    str_field(provider, "server.getConfig", "driver")?.into(),
                );
            }
            *self.providers.borrow_mut() = providers;
            self.providers_at.set(Some(Instant::now()));
        }
        for thread in &mut snapshot.threads {
            if let Some(session) = &mut thread.session {
                session.provider_name = self
                    .providers
                    .borrow()
                    .get(session.provider_instance_id.as_deref().unwrap_or_default())
                    .cloned()
                    .ok_or_else(|| shape("server.getConfig", "thread provider missing"))?;
            }
        }
        Ok(snapshot)
    }

    pub(crate) fn uses_v2(&self) -> bool {
        self.v2.get() == Some(true)
    }

    #[cfg(test)]
    pub(crate) fn set_test_protocol(&self, v2: bool) {
        self.v2.set(Some(v2));
    }

    pub fn thread_detail(
        &self,
        thread_id: &str,
        turn_limit: u32,
    ) -> Result<ThreadDetail, ContractError> {
        if thread_id.is_empty()
            || thread_id.len() > 2048
            || matches!(thread_id, "." | "..")
            || thread_id.chars().any(bridget_core::is_disallowed_control)
        {
            return Err(shape("thread_detail", "threadId"));
        }
        // L'identifiant est opaque : `%3A` reste littéral après le décodage
        // HTTP unique. Encoder chaque octet garantit un seul segment de route.
        let mut segment = String::with_capacity(thread_id.len());
        const HEX: &[u8; 16] = b"0123456789ABCDEF";
        for byte in thread_id.bytes() {
            if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'~') {
                segment.push(byte as char);
            } else {
                segment.push('%');
                segment.push(HEX[(byte >> 4) as usize] as char);
                segment.push(HEX[(byte & 15) as usize] as char);
            }
        }
        if self.v2.get().is_none() {
            self.snapshot()?;
        }
        if self.uses_v2() {
            let suffix = if turn_limit <= 20 {
                "/bounded?compactTurnItems=1"
            } else {
                ""
            };
            let path = format!("/api/orchestration/threads/{segment}{suffix}");
            let text =
                self.request_with_limit("GET", &path, None, MAX_BOUNDED_THREAD_RESPONSE_BYTES)?;
            return v2::parse_detail(&text, thread_id);
        }
        let path = format!("/api/orchestration/threads/{segment}?turnLimit={turn_limit}");
        parse_thread_detail(&self.request("GET", &path, None)?)
    }

    pub(crate) fn tool_detail(
        &self,
        thread: &str,
        id: &str,
        run: &str,
        node: &Value,
    ) -> Result<Value, ContractError> {
        if !self.uses_v2() {
            return Err(shape("tool_detail", "protocol"));
        }
        let value = v2::rpc(
            &self.base_url,
            &self.token,
            "orchestration.getTurnItem",
            &serde_json::json!({"threadId":thread,"itemId":id}),
        )?;
        v2::tool_detail(value, thread, id, run, node)
    }

    pub(crate) fn answer_user_input(
        &self,
        thread: &str,
        request: &str,
        command: &str,
        answers: &Value,
    ) -> Result<(), ContractError> {
        if !self.uses_v2() {
            return Err(shape("user_input", "protocol_unavailable"));
        }
        let result = v2::rpc(
            &self.base_url,
            &self.token,
            "orchestration.dispatchCommand",
            &serde_json::json!({"type":"runtime-request.respond","commandId":command,"threadId":thread,"requestId":request,"answers":answers}),
        )?;
        result["sequence"]
            .as_u64()
            .ok_or_else(|| shape("runtime-request.respond", "sequence"))?;
        Ok(())
    }

    pub(crate) fn organize_thread(
        &self,
        thread: &str,
        operation: &str,
        dormant: bool,
    ) -> Result<u64, ContractError> {
        if !self.uses_v2() {
            return Err(shape("agent_tracking", "protocol_unavailable"));
        }
        let mut command = serde_json::json!({"type":if dormant{"thread.settle"}else{"thread.unsettle"},"commandId":operation,"threadId":thread});
        if !dormant {
            command["reason"] = serde_json::json!("user");
        }
        let value = v2::rpc_agent_tracking(&self.base_url, &self.token, &command)?;
        value["sequence"]
            .as_u64()
            .ok_or_else(|| shape("agent_tracking", "sequence"))
    }

    pub fn dispatch(
        &self,
        command: &Value,
        delivery_intent: Option<&str>,
    ) -> Result<DispatchResult, ContractError> {
        if self.v2.get().is_none() {
            self.snapshot()?;
        }
        if self.uses_v2() {
            let value = v2::rpc(
                &self.base_url,
                &self.token,
                "orchestration.dispatchCommand",
                &v2::dispatch_command(command, delivery_intent)?,
            )?;
            return Ok(DispatchResult {
                sequence: value["sequence"]
                    .as_u64()
                    .ok_or_else(|| shape("orchestration.dispatchCommand", "sequence"))?,
            });
        }
        if let Some(intent) = delivery_intent {
            return Err(ContractError::Transport(if intent == "steer" {
                "steer_unavailable".into()
            } else {
                "interruption indisponible : protocole T3 historique sans deliveryIntent".into()
            }));
        }
        const SRC: &str = "POST /api/orchestration/dispatch";
        let text = self.request("POST", "/api/orchestration/dispatch", Some(command))?;
        let value: Value = serde_json::from_str(&text).map_err(|_| shape(SRC, "json"))?;
        let sequence = value
            .get("sequence")
            .and_then(Value::as_u64)
            .ok_or_else(|| shape(SRC, "sequence"))?;
        Ok(DispatchResult { sequence })
    }
}

/// Session émise par la commande officielle `t3 auth session issue --json`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IssuedSession {
    pub session_id: String,
    pub token: String,
    pub expires_at: String,
    pub label: String,
}

pub fn parse_issued_session(text: &str) -> Result<IssuedSession, ContractError> {
    const SRC: &str = "t3 auth session issue --json";
    let value: Value = serde_json::from_str(text).map_err(|_| shape(SRC, "json"))?;
    let session_id = str_field(&value, SRC, "sessionId")?.to_string();
    let token = str_field(&value, SRC, "token")?.to_string();
    let expires_at = str_field(&value, SRC, "expiresAt")?.to_string();
    let client = value.get("client").ok_or_else(|| shape(SRC, "client"))?;
    Ok(IssuedSession {
        session_id,
        token,
        expires_at,
        label: str_field(client, SRC, "client.label")?.to_string(),
    })
}

/// Sessions listées par `t3 auth session list --json` : identifiant et libellé.
pub fn parse_session_list(text: &str) -> Result<Vec<(String, Option<String>)>, ContractError> {
    const SRC: &str = "t3 auth session list --json";
    let value: Value = serde_json::from_str(text).map_err(|_| shape(SRC, "json"))?;
    let items = value
        .as_array()
        .or_else(|| value.get("sessions").and_then(Value::as_array))
        .ok_or_else(|| shape(SRC, "sessions"))?;
    items
        .iter()
        .map(|item| {
            Ok((
                str_field(item, SRC, "sessionId")?.to_string(),
                item.get("client").and_then(|c| opt_str(c, "label")),
            ))
        })
        .collect()
}

/// Façade sur la commande `t3` ; le binaire est injectable pour les tests.
pub struct T3Cli {
    pub binary: PathBuf,
}

impl T3Cli {
    pub fn from_env() -> Self {
        Self {
            binary: std::env::var_os("BRIDGET_T3_BIN")
                .map(PathBuf::from)
                .unwrap_or_else(|| PathBuf::from("t3")),
        }
    }

    fn run(&self, args: &[&str]) -> Result<String, ContractError> {
        let output = Command::new(&self.binary)
            .args(args)
            .output()
            .map_err(|error| {
                ContractError::Cli(format!(
                    "{} introuvable ({error}) ; installer le CLI t3 (npm i -g t3)",
                    self.binary.display()
                ))
            })?;
        if !output.status.success() {
            return Err(ContractError::Cli(format!(
                "t3 {} : {}",
                args.join(" "),
                String::from_utf8_lossy(&output.stderr)
                    .chars()
                    .take(300)
                    .collect::<String>()
            )));
        }
        Ok(String::from_utf8_lossy(&output.stdout).to_string())
    }

    pub fn issue_session(&self, label: &str, ttl: &str) -> Result<IssuedSession, ContractError> {
        let out = self.run(&[
            "auth",
            "session",
            "issue",
            "--subject",
            TOKEN_SUBJECT,
            "--label",
            label,
            "--ttl",
            ttl,
            "--json",
        ])?;
        parse_issued_session(&out)
    }

    pub fn list_sessions(&self) -> Result<Vec<(String, Option<String>)>, ContractError> {
        parse_session_list(&self.run(&["auth", "session", "list", "--json"])?)
    }

    pub fn revoke_session(&self, session_id: &str) -> Result<(), ContractError> {
        self.run(&["auth", "session", "revoke", session_id])
            .map(|_| ())
    }
}

#[cfg(test)]
#[path = "t3code_contract_tests.rs"]
mod tests;
