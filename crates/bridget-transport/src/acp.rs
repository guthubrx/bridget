//! Transport ACP synchrone : un lecteur stdout, un writer sérialisé et un
//! worker FIFO. Le lecteur est l'unique propriétaire du flux de l'adaptateur.

use crate::journal::{JournalLiveFeed, JournalWriter, with_turn_failed_kind};
use crate::managed_session::{
    ManagedEvent, ManagedEventKind, ManagedEventSource, ManagedProviderIdentity, ManagedSession,
    ManagedSessionDescriptor, ManagedTerminal,
};
use crate::poison::RecoverPoison;
use crate::protocol::{PresenceMode, ProviderObservation};
use crate::transport::{Transport, TransportError};
use bridget_core::{BridgetMessage, MessageIntent, MessageOrigin};
use serde_json::{Value, json};
use std::collections::{HashMap, VecDeque};
use std::ffi::OsString;
use std::io::Write;
use std::path::Path;
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, mpsc};
use std::thread;
use std::time::{Duration, SystemTime};

const REQUEST_TIMEOUT: Duration = Duration::from_secs(60);
/// Marqueur fermé : le programme a répondu par une erreur au choix du modèle.
pub const MODEL_NOT_ACCEPTED: &str = "acp_model_not_accepted";
/// Refus explicite du dossier à l'ouverture, sans chemin ni options du fournisseur.
pub const WORKSPACE_TRUST_REQUIRED: &str = "workspace_trust_required";
/// Bandeau de vérification du compte reçu à la place du résultat du tour.
pub const VERIFICATION_REQUIRED: &str = "acp_verification_required";
/// Bandeau 404 reçu à la place du résultat du tour.
pub const PROVIDER_NOT_FOUND: &str = "acp_provider_not_found";
/// Le fournisseur ne reconnaît pas la clé du modèle pendant le tour.
pub const PROVIDER_MODEL_NOT_FOUND: &str = "acp_provider_model_not_found";
/// Le programme du fournisseur s'est arrêté seul en plein tour.
pub const PROVIDER_EXITED_REASON: &str = "acp_provider_exited : le programme du fournisseur a fermé sa sortie en plein tour (EOF ACP), sans transmettre de cause. Relancer la mission ou laisser Bridget choisir un autre moteur ; vérifier ce programme s'il récidive.";
#[cfg(test)]
const CANCEL_GRACE: Duration = Duration::from_millis(250);
#[cfg(not(test))]
const CANCEL_GRACE: Duration = Duration::from_secs(3);
const CANCEL_POLL: Duration = Duration::from_millis(20);

/// Résout un identifiant de modèle demandé (ex. `auto` ou `composer-2.5` issus
/// du catalogue CLI) vers la valeur exacte attendue par l'option ACP `model`
/// (ex. `default[]` de nom `Auto`, ou `composer-2.5[fast=true]` sur Cursor ACP).
/// Aucune substitution vers un autre modèle : si aucune correspondance exacte et
/// univoque n'existe, renvoie le modèle demandé tel quel pour laisser le
/// fournisseur répondre honnêtement.
fn resolve_acp_model_option_value<'a>(model_option: &'a Value, requested: &'a str) -> &'a str {
    let Some(options) = model_option.get("options").and_then(Value::as_array) else {
        return requested;
    };
    let mut by_name: Option<&str> = None;
    let mut by_name_ambiguous = false;
    let mut by_prefix: Option<&str> = None;
    let mut by_prefix_ambiguous = false;

    for opt in options {
        let Some(value) = opt.get("value").and_then(Value::as_str) else {
            continue;
        };
        if value == requested {
            return value;
        }
        if opt
            .get("name")
            .and_then(Value::as_str)
            .is_some_and(|name| name.eq_ignore_ascii_case(requested))
        {
            if by_name.is_some() {
                by_name_ambiguous = true;
            } else {
                by_name = Some(value);
            }
        }
        if value
            .split('[')
            .next()
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case(requested))
        {
            if by_prefix.is_some() {
                by_prefix_ambiguous = true;
            } else {
                by_prefix = Some(value);
            }
        }
    }
    if let Some(value) = by_name
        && !by_name_ambiguous
    {
        return value;
    }
    if let Some(value) = by_prefix
        && !by_prefix_ambiguous
    {
        return value;
    }
    requested
}

#[derive(Debug, Clone)]
pub struct AcpOptions {
    pub command: String,
    pub args: Vec<String>,
    pub queue_capacity: usize,
    pub permissions: String,
    pub notify_timeout_secs: u64,
    /// Baseline relevée avant lancement, absente pour un registre historique.
    pub provider_observation: Option<ProviderObservation>,
}

/// Options de session ACP avancées (clientInfo, authentification explicite,
/// mode, modèle et niveau de réflexion), rétrocompatibles via `Default`.
#[derive(Debug, Clone, Default)]
pub struct AcpSessionConfig {
    /// Le superviseur a déjà isolé le wrapper et mémorisé son groupe.
    pub inherit_wrapper_group: bool,
    pub resume_session_id: Option<String>,
    pub client_info: Option<(String, String)>,
    pub auth_method_id: Option<String>,
    pub session_mode: Option<String>,
    pub model: Option<String>,
    pub effort: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TurnState {
    Idle,
    InProgress {
        message_id: String,
        since: SystemTime,
    },
}

#[derive(Debug, Clone)]
pub enum AcpEvent {
    TurnStarted {
        message_id: String,
    },
    /// La frame `session/prompt` a été écrite puis flushée vers l'adaptateur.
    /// Ce n'est pas encore une fin de tour ni un accusé de résultat ACP.
    PromptDispatched {
        message_id: String,
    },
    TurnFinished {
        message: Box<BridgetMessage>,
        response: String,
        stop_reason: String,
    },
    DeliveryRejected {
        message_id: String,
        reason: String,
    },
    Update {
        detail: String,
    },
    Error {
        detail: String,
    },
    UsageObserved {
        input_tokens: u64,
        output_tokens: u64,
        cache_creation_input_tokens: u64,
        cache_read_input_tokens: u64,
    },
    /// L'écriture append-only est devenue non fiable : le wrapper doit arrêter
    /// le transport afin de ne jamais continuer avec un journal incomplet.
    JournalFailed {
        detail: String,
    },
}

/// File des événements ACP conservant leur provenance jusqu'à la frontière
/// commune. Les insertions historiques gardent `push_back` et sont donc
/// explicitement internes ; seul le lecteur stdout peut inscrire une ligne
/// source via `push_source`.
#[derive(Default)]
pub struct AcpEventQueue(VecDeque<QueuedAcpEvent>);

struct QueuedAcpEvent {
    event: AcpEvent,
    raw_source_line: Option<Vec<u8>>,
}

impl AcpEventQueue {
    pub(crate) fn push_back(&mut self, event: AcpEvent) {
        self.0.push_back(QueuedAcpEvent {
            event,
            raw_source_line: None,
        });
    }

    fn push_source(&mut self, event: AcpEvent, raw_source_line: Vec<u8>) {
        self.0.push_back(QueuedAcpEvent {
            event,
            raw_source_line: Some(raw_source_line),
        });
    }

    #[cfg(test)]
    fn pop_front(&mut self) -> Option<AcpEvent> {
        self.0.pop_front().map(|queued| queued.event)
    }

    fn drain_acp(&mut self) -> Vec<AcpEvent> {
        self.0.drain(..).map(|queued| queued.event).collect()
    }

    fn drain_managed(&mut self) -> Vec<ManagedEvent> {
        self.0
            .drain(..)
            .map(|queued| match queued.raw_source_line {
                Some(raw) => ManagedEvent::source_line(
                    ManagedEventSource::Acp,
                    raw,
                    managed_kind(queued.event),
                ),
                None => ManagedEvent::internal(
                    ManagedEventSource::Acp,
                    acp_event_bytes(&queued.event),
                    managed_kind(queued.event),
                ),
            })
            .collect()
    }

    #[cfg(test)]
    pub(crate) fn iter(&self) -> impl Iterator<Item = &AcpEvent> {
        self.0.iter().map(|queued| &queued.event)
    }
}

type Waiters = Arc<Mutex<HashMap<String, mpsc::Sender<Result<Value, String>>>>>;
type Writer = Arc<Mutex<Option<ChildStdin>>>;
type Completions = Arc<Mutex<HashMap<String, mpsc::Sender<()>>>>;
type Journal = Arc<Mutex<Option<JournalWriter>>>;
type Clock = Arc<dyn Fn() -> SystemTime + Send + Sync>;

struct SpawnContext<'a> {
    inherit_stderr: bool,
    environment: &'a [(OsString, OsString)],
    mcp_servers: Vec<Value>,
    session_config: AcpSessionConfig,
}

struct ActiveTurn {
    message_id: String,
    cancellation: mpsc::Sender<String>,
    cancelled: Arc<AtomicBool>,
    frame_observed: Arc<AtomicBool>,
}

struct QueueState {
    messages: VecDeque<BridgetMessage>,
    active: Option<ActiveTurn>,
    closed: bool,
    /// Le programme du fournisseur a fermé sa sortie (EOF) : cause réelle à
    /// conserver si l'arrêt de la mission annule ensuite le tour actif.
    provider_eof: bool,
}

struct TurnWorker {
    queue: Arc<(Mutex<QueueState>, Condvar)>,
    writer: Writer,
    waiters: Waiters,
    completions: Completions,
    next_id: Arc<AtomicU64>,
    alive: Arc<AtomicBool>,
    state: Arc<Mutex<TurnState>>,
    events: Arc<Mutex<AcpEventQueue>>,
    response: Arc<Mutex<String>>,
    denied_permissions: Arc<Mutex<Vec<String>>>,
    permissions: String,
    /// Accumulé depuis `agent_thought_chunk` ; vidé en début de tour.
    /// Une seule ligne journal `event=reasoning` est émise en fin de tour
    /// (alignement C3 avec L3 Codex — pas de DTO ManagedEvent).
    reasoning_raw: Arc<Mutex<String>>,
    session_id: String,
    notify_timeout: Duration,
    cancel_grace: Duration,
    poll_interval: Duration,
    child: Arc<Mutex<Child>>,
    journal: Journal,
    private_instructions: Arc<Mutex<crate::managed_session::PrivateInstructions>>,
    clock: Clock,
    test_observer: Option<mpsc::Sender<AcpEvent>>,
}

pub struct AcpTransport {
    load_session: bool,
    connection_id: String,
    alive: Arc<AtomicBool>,
    shutdown_started: Arc<AtomicBool>,
    state: Arc<Mutex<TurnState>>,
    events: Arc<Mutex<AcpEventQueue>>,
    queue: Arc<(Mutex<QueueState>, Condvar)>,
    provider_observation: Option<ProviderObservation>,
    queue_capacity: usize,
    writer: Writer,
    session_id: String,
    child: Arc<Mutex<Child>>,
    reader_handle: Mutex<Option<thread::JoinHandle<()>>>,
    worker_handle: Mutex<Option<thread::JoinHandle<()>>>,
    journal: Journal,
    private_instructions: Arc<Mutex<crate::managed_session::PrivateInstructions>>,
    clock: Clock,
    context_published: AtomicBool,
}

impl AcpTransport {
    /// PID de l'adaptateur ACP, utilisé pour un marqueur local de filiation.
    pub fn process_id(&self) -> u32 {
        self.child.lock().recover_poison().id()
    }

    pub fn spawn(options: AcpOptions) -> Result<Self, TransportError> {
        Self::spawn_with_clock(options, Arc::new(SystemTime::now))
    }

    /// Variante avec environnement explicite pour les processus enfants.
    pub fn spawn_with_environment(
        options: AcpOptions,
        environment: &[(OsString, OsString)],
    ) -> Result<Self, TransportError> {
        Self::spawn_with_environment_and_mcp(options, environment, Vec::new())
    }

    /// Variante avec environnement et serveurs MCP propres à cette session.
    pub fn spawn_with_environment_and_mcp(
        options: AcpOptions,
        environment: &[(OsString, OsString)],
        mcp_servers: Vec<Value>,
    ) -> Result<Self, TransportError> {
        Self::spawn_with_clock_and_cancel_grace_inner(
            options,
            Arc::new(SystemTime::now),
            CANCEL_GRACE,
            CANCEL_POLL,
            None,
            SpawnContext {
                inherit_stderr: false,
                environment,
                mcp_servers,
                session_config: AcpSessionConfig::default(),
            },
        )
    }

    /// Variante complète avec configuration de session ACP (authentification,
    /// identité client, mode, modèle et effort).
    pub fn spawn_with_session_config(
        options: AcpOptions,
        inherit_stderr: bool,
        environment: &[(OsString, OsString)],
        mcp_servers: Vec<Value>,
        session_config: AcpSessionConfig,
    ) -> Result<Self, TransportError> {
        Self::spawn_with_clock_and_cancel_grace_inner(
            options,
            Arc::new(SystemTime::now),
            CANCEL_GRACE,
            CANCEL_POLL,
            None,
            SpawnContext {
                inherit_stderr,
                environment,
                mcp_servers,
                session_config,
            },
        )
    }

    /// Variante supervisée : l'adaptateur conserve le stderr hérité du wrapper.
    pub fn spawn_inheriting_stderr(options: AcpOptions) -> Result<Self, TransportError> {
        Self::spawn_inheriting_stderr_with_environment(options, &[])
    }

    /// Variante supervisée avec environnement explicite du processus enfant.
    pub fn spawn_inheriting_stderr_with_environment(
        options: AcpOptions,
        environment: &[(OsString, OsString)],
    ) -> Result<Self, TransportError> {
        Self::spawn_inheriting_stderr_with_environment_and_mcp(options, environment, Vec::new())
    }

    /// Variante supervisée avec environnement et serveurs MCP éphémères.
    pub fn spawn_inheriting_stderr_with_environment_and_mcp(
        options: AcpOptions,
        environment: &[(OsString, OsString)],
        mcp_servers: Vec<Value>,
    ) -> Result<Self, TransportError> {
        Self::spawn_with_clock_and_cancel_grace_inner(
            options,
            Arc::new(SystemTime::now),
            CANCEL_GRACE,
            CANCEL_POLL,
            None,
            SpawnContext {
                inherit_stderr: true,
                environment,
                mcp_servers,
                session_config: AcpSessionConfig::default(),
            },
        )
    }

    fn spawn_with_clock(options: AcpOptions, clock: Clock) -> Result<Self, TransportError> {
        Self::spawn_with_clock_and_cancel_grace(options, clock, CANCEL_GRACE, CANCEL_POLL, None)
    }

    fn spawn_with_clock_and_cancel_grace(
        options: AcpOptions,
        clock: Clock,
        cancel_grace: Duration,
        poll_interval: Duration,
        test_observer: Option<mpsc::Sender<AcpEvent>>,
    ) -> Result<Self, TransportError> {
        Self::spawn_with_clock_and_cancel_grace_inner(
            options,
            clock,
            cancel_grace,
            poll_interval,
            test_observer,
            SpawnContext {
                inherit_stderr: false,
                environment: &[],
                mcp_servers: Vec::new(),
                session_config: AcpSessionConfig::default(),
            },
        )
    }

    fn spawn_with_clock_and_cancel_grace_inner(
        options: AcpOptions,
        clock: Clock,
        cancel_grace: Duration,
        poll_interval: Duration,
        test_observer: Option<mpsc::Sender<AcpEvent>>,
        context: SpawnContext<'_>,
    ) -> Result<Self, TransportError> {
        if options.queue_capacity == 0 {
            return Err(TransportError::DeliveryFailed(
                "queue ACP de capacité nulle".to_string(),
            ));
        }
        let stderr = if context.inherit_stderr {
            Stdio::inherit()
        } else {
            Stdio::null()
        };
        use std::os::unix::process::CommandExt;
        let mut command = Command::new(&options.command);
        if context.session_config.inherit_wrapper_group {
            // Le marqueur du démon couvre aussi npx et ses descendants.
            // Sous Linux, couvrir de plus la mort brutale du seul wrapper.
            #[cfg(target_os = "linux")]
            {
                let parent = std::process::id() as libc::pid_t;
                // SAFETY: uniquement des appels système sans allocation
                // entre fork et exec. Détecter aussi la mort avant prctl.
                unsafe {
                    command.pre_exec(move || {
                        if libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL, 0, 0, 0) < 0 {
                            return Err(std::io::Error::last_os_error());
                        }
                        if libc::getppid() != parent {
                            return Err(std::io::Error::from_raw_os_error(libc::ESRCH));
                        }
                        Ok(())
                    });
                }
            }
        } else {
            command.process_group(0);
        }
        let mut child = command
            .args(&options.args)
            .envs(context.environment.iter().cloned())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(stderr)
            .spawn()
            .map_err(|err| {
                TransportError::Io(format!("impossible de lancer l'adaptateur ACP: {err}"))
            })?;
        let pid = child.id();
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| TransportError::Io("stdin ACP absent".to_string()))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| TransportError::Io("stdout ACP absent".to_string()))?;
        let alive = Arc::new(AtomicBool::new(true));
        let shutdown_started = Arc::new(AtomicBool::new(false));
        let events = Arc::new(Mutex::new(AcpEventQueue::default()));
        let response = Arc::new(Mutex::new(String::new()));
        let denied_permissions = Arc::new(Mutex::new(Vec::new()));
        let reasoning_raw = Arc::new(Mutex::new(String::new()));
        let writer = Arc::new(Mutex::new(Some(stdin)));
        let waiters: Waiters = Arc::new(Mutex::new(HashMap::new()));
        let completions: Completions = Arc::new(Mutex::new(HashMap::new()));
        let journal: Journal = Arc::new(Mutex::new(None));
        let next_id = Arc::new(AtomicU64::new(1));
        let queue = Arc::new((
            Mutex::new(QueueState {
                messages: VecDeque::new(),
                active: None,
                closed: false,
                provider_eof: false,
            }),
            Condvar::new(),
        ));
        let active_session = Arc::new(Mutex::new(None));
        let reader_handle = spawn_reader(
            stdout,
            writer.clone(),
            waiters.clone(),
            completions.clone(),
            events.clone(),
            response.clone(),
            denied_permissions.clone(),
            reasoning_raw.clone(),
            alive.clone(),
            options.permissions.clone(),
            queue.clone(),
            active_session.clone(),
            journal.clone(),
            test_observer.clone(),
        );

        let setup = (|| -> Result<(String, bool), TransportError> {
            // Un adaptateur qui ne lit plus son entrée ne doit pas bloquer
            // la négociation sur un grand inventaire MCP.
            if crate::managed_session::StartupBudget::active() {
                startup_pipe(&writer, true)?;
            }
            let (client_name, client_version) = match &context.session_config.client_info {
                Some((name, version)) => (name.as_str(), version.as_str()),
                None => ("bridget", env!("CARGO_PKG_VERSION")),
            };
            let initialize = request(
                &writer,
                &waiters,
                &next_id,
                "initialize",
                json!({
                    "protocolVersion": 1,
                    "clientCapabilities": {},
                    "clientInfo": { "name": client_name, "version": client_version }
                }),
            )?;
            ensure_protocol_version(&initialize)?;
            if let Some(method_id) = context.session_config.auth_method_id.as_deref() {
                request(
                    &writer,
                    &waiters,
                    &next_id,
                    "authenticate",
                    json!({ "methodId": method_id }),
                )?;
            }
            let load_session =
                initialize.pointer("/agentCapabilities/loadSession") == Some(&Value::Bool(true));
            let requested = context.session_config.resume_session_id.as_deref();
            let mut params = json!({
                "cwd": std::env::current_dir().map_err(|err| TransportError::Io(err.to_string()))?,
                "mcpServers": context.mcp_servers
            });
            let method = if let Some(id) = requested {
                if !load_session || id.trim().is_empty() {
                    return Err(TransportError::DeliveryFailed(
                        "resume_session_missing".into(),
                    ));
                }
                params["sessionId"] = json!(id);
                "session/load"
            } else {
                "session/new"
            };
            let session = request(&writer, &waiters, &next_id, method, params)
                .map_err(classify_session_open_error)?;
            // La réponse de load peut être vide. Toute identité retournée
            // doit correspondre à la requête acquittée.
            let session_id = if let Some(id) = requested {
                if !session.is_object()
                    || session
                        .get("sessionId")
                        .is_some_and(|actual| actual.as_str() != Some(id))
                {
                    return Err(TransportError::DeliveryFailed(
                        "resume_session_missing".into(),
                    ));
                }
                id.to_owned()
            } else {
                session
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .filter(|id| !id.trim().is_empty())
                    .ok_or_else(|| {
                        TransportError::DeliveryFailed(
                            "session/new ne retourne pas sessionId".into(),
                        )
                    })?
                    .to_owned()
            };
            if let Some(requested_mode) = context.session_config.session_mode.as_deref() {
                let available_modes: Vec<&str> = session
                    .pointer("/modes/availableModes")
                    .and_then(Value::as_array)
                    .map(|items| {
                        items
                            .iter()
                            .filter_map(|item| item.get("id").and_then(Value::as_str))
                            .collect()
                    })
                    .unwrap_or_default();
                let effective_mode = if requested_mode == "yolo"
                    && !available_modes.is_empty()
                    && !available_modes.contains(&"yolo")
                    && available_modes.contains(&"auto")
                {
                    "auto"
                } else {
                    requested_mode
                };
                let _ = request(
                    &writer,
                    &waiters,
                    &next_id,
                    "session/set_mode",
                    json!({ "sessionId": session_id, "modeId": effective_mode }),
                );
            }
            let config_options = session
                .get("configOptions")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            if let Some(model) = context.session_config.model.as_deref() {
                let model_option = config_options
                    .iter()
                    .find(|opt| opt.get("id").and_then(Value::as_str) == Some("model"));
                if let Some(option) = model_option {
                    let effective_model = resolve_acp_model_option_value(option, model);
                    request(
                        &writer,
                        &waiters,
                        &next_id,
                        "session/set_config_option",
                        json!({
                            "sessionId": session_id,
                            "configId": "model",
                            "value": effective_model
                        }),
                    )
                    .map_err(|error| match error {
                        // Une réponse d'erreur du programme, pas une échéance locale.
                        TransportError::DeliveryFailed(detail)
                            if !detail.starts_with("timeout ACP") =>
                        {
                            TransportError::DeliveryFailed(format!(
                                "{MODEL_NOT_ACCEPTED} {model}: {detail}"
                            ))
                        }
                        other => other,
                    })?;
                } else {
                    let _ = request(
                        &writer,
                        &waiters,
                        &next_id,
                        "session/set_model",
                        json!({ "sessionId": session_id, "modelId": model }),
                    );
                }
            }
            if let Some(effort) = context.session_config.effort.as_deref()
                && let Some(thought_id) = config_options.iter().find_map(|opt| {
                    let category = opt.get("category").and_then(Value::as_str);
                    let id = opt.get("id").and_then(Value::as_str)?;
                    if category == Some("thought_level") || id == "thought_level" {
                        Some(id.to_string())
                    } else {
                        None
                    }
                })
            {
                let _ = request(
                    &writer,
                    &waiters,
                    &next_id,
                    "session/set_config_option",
                    json!({
                        "sessionId": session_id,
                        "configId": thought_id,
                        "value": effort
                    }),
                );
            }
            if crate::managed_session::StartupBudget::active() {
                startup_pipe(&writer, false)?;
            }
            crate::managed_session::StartupBudget::check()?;
            Ok((session_id, load_session))
        })();
        let (session_id, load_session) = match setup {
            Ok(session_id) => session_id,
            Err(error) => {
                if let Ok(mut writer) = writer.try_lock() {
                    writer.take();
                }
                if context.session_config.resume_session_id.is_none() {
                    if let Err(stop) = crate::managed_session::terminate_adapter(&mut child) {
                        log::warn!("Arrêt après erreur de négociation ACP : {stop}");
                    }
                    crate::managed_session::finish_thread(reader_handle);
                    return Err(error);
                }
                let mut owner = crate::transport::RetainedStart::new(child, reader_handle);
                if owner
                    .stop(crate::managed_session::StartupBudget::cleanup())
                    .is_err()
                {
                    return Err(TransportError::StartUnconfirmed {
                        reason: error.to_string(),
                        owner: Box::new(owner),
                    });
                }
                return Err(error);
            }
        };
        let child = Arc::new(Mutex::new(child));
        *active_session.lock().recover_poison() = Some(session_id.clone());

        let state = Arc::new(Mutex::new(TurnState::Idle));
        let private_instructions = Arc::new(Mutex::new(Default::default()));
        let worker_handle = spawn_worker(TurnWorker {
            queue: queue.clone(),
            writer: writer.clone(),
            waiters,
            completions,
            next_id: next_id.clone(),
            alive: alive.clone(),
            state: state.clone(),
            events: events.clone(),
            response,
            denied_permissions,
            permissions: options.permissions.clone(),
            reasoning_raw,
            session_id: session_id.clone(),
            notify_timeout: Duration::from_secs(options.notify_timeout_secs),
            cancel_grace,
            poll_interval,
            child: child.clone(),
            journal: journal.clone(),
            private_instructions: private_instructions.clone(),
            clock: clock.clone(),
            test_observer,
        });
        Ok(Self {
            load_session,
            connection_id: format!("acp-{pid}"),
            alive,
            provider_observation: options.provider_observation,
            shutdown_started,
            state,
            events,
            queue,
            queue_capacity: options.queue_capacity,
            writer,
            session_id,
            child,
            reader_handle: Mutex::new(Some(reader_handle)),
            worker_handle: Mutex::new(Some(worker_handle)),
            journal,
            private_instructions,
            clock,
            context_published: AtomicBool::new(false),
        })
    }

    pub fn state(&self) -> TurnState {
        self.state.lock().recover_poison().clone()
    }

    pub fn enable_journal(&self, root: impl AsRef<Path>, agent: &str) -> std::io::Result<()> {
        self.enable_journal_with_live_feed(root, agent, None)
    }

    pub fn enable_journal_with_live_feed(
        &self,
        root: impl AsRef<Path>,
        agent: &str,
        live_feed: Option<JournalLiveFeed>,
    ) -> std::io::Result<()> {
        *self.journal.lock().recover_poison() = Some(JournalWriter::start_with_live_feed(
            root,
            agent,
            &self.session_id,
            self.events.clone(),
            live_feed,
        )?);
        Ok(())
    }

    pub fn drain_events(&self) -> Vec<AcpEvent> {
        self.events.lock().recover_poison().drain_acp()
    }

    /// Retire atomiquement un message en attente, ou signale au worker que le
    /// tour actif doit appliquer le protocole cancel+grâce.
    pub fn cancel_delivery(&self, message_id: &str, reason: &str) -> bool {
        let message = {
            let (queue, wakeup) = &*self.queue;
            let mut queue = queue.lock().recover_poison();
            if let Some(active) = queue
                .active
                .as_ref()
                .filter(|active| active.message_id == message_id)
            {
                active.cancelled.store(true, Ordering::SeqCst);
                let reason = if queue.provider_eof {
                    PROVIDER_EXITED_REASON.to_string()
                } else {
                    reason.to_string()
                };
                let _ = active.cancellation.send(reason);
                return true;
            }
            let Some(index) = queue
                .messages
                .iter()
                .position(|message| message.id == message_id)
            else {
                return false;
            };
            let message = queue.messages.remove(index).expect("message ACP présent");
            wakeup.notify_one();
            message
        };
        self.events
            .lock()
            .recover_poison()
            .push_back(AcpEvent::DeliveryRejected {
                message_id: message.id,
                reason: reason.to_string(),
            });
        true
    }

    /// Arrêt propre : le client demande l'annulation du tour courant et ferme
    /// sa file, sans bloquer le thread qui détruit le transport.
    pub fn shutdown(&self) {
        if self.shutdown_started.swap(true, Ordering::SeqCst) {
            return;
        }
        self.alive.store(false, Ordering::SeqCst);
        let (queue, wakeup) = &*self.queue;
        let mut queue = queue.lock().recover_poison();
        queue.closed = true;
        drain_queue(&mut queue, &self.events, "équipier arrêté");
        wakeup.notify_all();
        drop(queue);
        // Un fournisseur peut avoir cessé de lire son entrée. Ne jamais
        // attendre un rédacteur bloqué ni remplir un tube pendant l'arrêt.
        if let Ok(mut writer) = self.writer.try_lock()
            && let Some(mut pipe) = writer.take()
            && set_nonblocking(&pipe, true).is_ok()
        {
            let _ = writeln!(
                pipe,
                "{}",
                json!({"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId": self.session_id}})
            );
        }
        let mut child = self.child.lock().recover_poison();
        if let Err(error) = crate::managed_session::terminate_adapter(&mut child) {
            log::warn!("Arrêt ACP : {error}");
        }
        drop(child);
        if let Some(handle) = self.reader_handle.lock().recover_poison().take() {
            crate::managed_session::finish_thread(handle);
        }
        if let Some(handle) = self.worker_handle.lock().recover_poison().take() {
            crate::managed_session::finish_thread(handle);
        }
        if let Some(journal) = self.journal.lock().recover_poison().take() {
            journal.stop();
        }
    }
}

impl Drop for AcpTransport {
    fn drop(&mut self) {
        self.shutdown();
    }
}

impl Transport for AcpTransport {
    fn deliver(&mut self, msg: &BridgetMessage) -> Result<(), TransportError> {
        if !self.is_alive() {
            return Err(TransportError::AgentDead);
        }
        if message_expired_at(msg, (self.clock)()) {
            self.events
                .lock()
                .recover_poison()
                .push_back(AcpEvent::DeliveryRejected {
                    message_id: msg.id.clone(),
                    reason: "échéance de livraison dépassée".to_string(),
                });
            return Ok(());
        }
        let steer_or_queue = msg.intent == Some(MessageIntent::SteerCurrent)
            && msg
                .references
                .iter()
                .any(|reference| reference == "steer-or-queue");
        if msg.intent == Some(MessageIntent::SteerCurrent) && !steer_or_queue {
            self.events
                .lock()
                .recover_poison()
                .push_back(AcpEvent::DeliveryRejected {
                    message_id: msg.id.clone(),
                    reason: "pilotage ACP indisponible".to_string(),
                });
            return Ok(());
        }
        let mut ordinary = msg.clone();
        if steer_or_queue {
            ordinary.intent = None;
        }
        let active_message_id = if !steer_or_queue
            && (msg.intent == Some(MessageIntent::InterruptAndStart)
                || msg.origin == Some(MessageOrigin::Human))
        {
            enqueue_and_capture_active_message_id(&self.queue, self.queue_capacity, ordinary)
        } else if enqueue(&self.queue, self.queue_capacity, ordinary) {
            Some(None)
        } else {
            None
        };
        let Some(active_message_id) = active_message_id else {
            self.events
                .lock()
                .recover_poison()
                .push_back(AcpEvent::DeliveryRejected {
                    message_id: msg.id.clone(),
                    reason: "file ACP pleine".to_string(),
                });
            return Ok(());
        };
        // InterruptAndStart reste FIFO, et vise seulement le tour capturé.
        if let Some(active_message_id) = active_message_id {
            let _ = self.cancel_delivery(&active_message_id, "interruption explicite");
        }
        Ok(())
    }

    fn is_alive(&self) -> bool {
        self.alive.load(Ordering::SeqCst)
    }
    fn connection_id(&self) -> &str {
        &self.connection_id
    }
}

impl ManagedSession for AcpTransport {
    fn set_private_profile_instructions(
        &mut self,
        instructions: &str,
    ) -> Result<(), TransportError> {
        self.private_instructions.lock().recover_poison().profile = Some(instructions.to_string());
        Ok(())
    }

    fn set_resume_fallback(
        &mut self,
        mission: &str,
        context: String,
    ) -> Result<(), TransportError> {
        self.private_instructions.lock().recover_poison().fallback =
            Some((mission.into(), context));
        Ok(())
    }

    fn descriptor(&self) -> ManagedSessionDescriptor {
        ManagedSessionDescriptor {
            transport: "acp".to_string(),
            mode: PresenceMode::Acp,
            location: None,
        }
    }

    fn durable_session_id(&self) -> Option<String> {
        self.load_session.then(|| self.session_id.clone())
    }

    fn provider_identity(&self) -> Option<ManagedProviderIdentity> {
        Some(ManagedProviderIdentity {
            provider_kind: "acp".to_string(),
            provider_session_id: Some(self.session_id.clone()),
            provider_thread_id: None,
            active_turn_id: None,
            provider_item_id: None,
            capabilities_revision: self
                .provider_observation
                .as_ref()
                .map(|observation| observation.contract_version.clone()),
            provider_observation: self.provider_observation.clone(),
        })
    }
    fn process_id(&self) -> u32 {
        AcpTransport::process_id(self)
    }

    fn activate_journal(
        &self,
        root: &Path,
        agent: &str,
        live_feed: Option<JournalLiveFeed>,
    ) -> std::io::Result<()> {
        AcpTransport::enable_journal_with_live_feed(self, root, agent, live_feed)
    }

    fn drain_events(&self) -> Vec<ManagedEvent> {
        let mut events = self.events.lock().recover_poison().drain_managed();
        if !self.context_published.swap(true, Ordering::SeqCst) {
            events.insert(
                0,
                ManagedEvent::internal(
                    ManagedEventSource::Acp,
                    Vec::new(),
                    ManagedEventKind::ProviderContextObserved {
                        identity: self
                            .provider_identity()
                            .expect("identité ACP disponible après session/new"),
                    },
                ),
            );
        }
        events
    }
    /// O(n), borné par queue_capacity. Le passage au tour actif et le retrait
    /// utilisent le même verrou ; aucune annulation active n'est envoyée ici.
    fn cancel_queued(&self, message_id: &str, reason: &str) -> bool {
        let message = {
            let (queue, wakeup) = &*self.queue;
            let mut queue = queue.lock().recover_poison();
            if queue
                .active
                .as_ref()
                .is_some_and(|active| active.message_id == message_id)
            {
                return false;
            }
            let Some(index) = queue
                .messages
                .iter()
                .position(|message| message.id == message_id)
            else {
                return false;
            };
            let message = queue.messages.remove(index).expect("message ACP présent");
            wakeup.notify_one();
            message
        };
        self.events
            .lock()
            .recover_poison()
            .push_back(AcpEvent::DeliveryRejected {
                message_id: message.id,
                reason: reason.to_string(),
            });
        true
    }

    fn cancel_delivery(&self, message_id: &str, reason: &str) -> bool {
        AcpTransport::cancel_delivery(self, message_id, reason)
    }

    fn stop(&self) {
        AcpTransport::shutdown(self);
    }

    fn is_busy(&self) -> bool {
        matches!(self.state(), TurnState::InProgress { .. })
    }
}

fn managed_kind(event: AcpEvent) -> ManagedEventKind {
    match event {
        AcpEvent::TurnStarted { message_id } => ManagedEventKind::TurnStarted { message_id },
        AcpEvent::PromptDispatched { message_id } => {
            ManagedEventKind::PromptDispatched { message_id }
        }
        AcpEvent::TurnFinished {
            message,
            response,
            stop_reason,
        } => ManagedEventKind::TurnFinished {
            message: *message,
            response,
            terminal: terminal_from_acp_stop_reason(&stop_reason),
        },
        AcpEvent::DeliveryRejected { message_id, reason } => {
            ManagedEventKind::DeliveryRejected { message_id, reason }
        }
        AcpEvent::Update { detail } => ManagedEventKind::Update { detail },
        AcpEvent::Error { detail } => ManagedEventKind::Error { detail },
        AcpEvent::UsageObserved {
            input_tokens,
            output_tokens,
            cache_creation_input_tokens,
            cache_read_input_tokens,
        } => ManagedEventKind::UsageObserved {
            input_tokens,
            output_tokens,
            cache_creation_input_tokens,
            cache_read_input_tokens,
        },
        AcpEvent::JournalFailed { detail } => ManagedEventKind::JournalFailed { detail },
    }
}

fn terminal_from_acp_stop_reason(stop_reason: &str) -> ManagedTerminal {
    match stop_reason {
        "end_turn" | "completed" | "complete" => ManagedTerminal::Completed,
        "cancelled" | "canceled" => ManagedTerminal::Cancelled,
        other => ManagedTerminal::Failed {
            detail: format!("terminal ACP: {other}"),
        },
    }
}

/// ACP produit la représentation canonique de son propre événement avant la
/// frontière du wrapper. Ces bytes restent attachés à leur source plutôt que
/// réduits à un enum de métier du daemon.
fn acp_event_bytes(event: &AcpEvent) -> Vec<u8> {
    let value = match event {
        AcpEvent::TurnStarted { message_id } => json!({
            "kind": "turn_started",
            "message_id": message_id,
        }),
        AcpEvent::PromptDispatched { message_id } => json!({
            "kind": "prompt_dispatched",
            "message_id": message_id,
        }),
        AcpEvent::TurnFinished {
            message,
            response,
            stop_reason,
        } => json!({
            "kind": "turn_finished",
            "message": message,
            "response": response,
            "stop_reason": stop_reason,
        }),
        AcpEvent::DeliveryRejected { message_id, reason } => json!({
            "kind": "delivery_rejected",
            "message_id": message_id,
            "reason": reason,
        }),
        AcpEvent::Update { detail } => json!({ "kind": "update", "detail": detail }),
        AcpEvent::Error { detail } => json!({ "kind": "error", "detail": detail }),
        AcpEvent::UsageObserved {
            input_tokens,
            output_tokens,
            cache_creation_input_tokens,
            cache_read_input_tokens,
        } => json!({
            "kind": "usage_observed",
            "input_tokens": input_tokens,
            "output_tokens": output_tokens,
            "cache_creation_input_tokens": cache_creation_input_tokens,
            "cache_read_input_tokens": cache_read_input_tokens,
        }),
        AcpEvent::JournalFailed { detail } => {
            json!({ "kind": "journal_failed", "detail": detail })
        }
    };
    serde_json::to_vec(&value).expect("canon interne ACP sérialisable")
}

#[cfg(test)]
fn message_expired(message: &BridgetMessage) -> bool {
    message_expired_at(message, SystemTime::now())
}

fn message_expired_at(message: &BridgetMessage, now: SystemTime) -> bool {
    let Some(deadline_at) = message.deadline_at else {
        return false;
    };
    now.duration_since(SystemTime::UNIX_EPOCH)
        .map(|now| now.as_secs() >= deadline_at)
        .unwrap_or(false)
}

/// Convertit l'échéance absolue portée par le daemon en durée restante pour le
/// prompt déjà actif. L'absence d'échéance conserve le comportement historique.
fn spawn_worker(worker: TurnWorker) -> thread::JoinHandle<()> {
    thread::spawn(move || {
        loop {
            let (message, cancellation, cancelled, frame_observed) = {
                let (queue, wakeup) = &*worker.queue;
                let mut queue = queue.lock().recover_poison();
                while queue.messages.is_empty() && !queue.closed {
                    queue = wakeup.wait(queue).recover_poison();
                }
                if queue.closed {
                    break;
                }
                let message = queue.messages.pop_front().expect("file ACP non vide");
                let (cancellation, cancellation_receiver) = mpsc::channel();
                let cancelled = Arc::new(AtomicBool::new(false));
                let frame_observed = Arc::new(AtomicBool::new(false));
                queue.active = Some(ActiveTurn {
                    message_id: message.id.clone(),
                    cancellation,
                    cancelled: cancelled.clone(),
                    frame_observed: frame_observed.clone(),
                });
                (message, cancellation_receiver, cancelled, frame_observed)
            };
            if !worker.alive.load(Ordering::SeqCst) {
                worker
                    .events
                    .lock()
                    .recover_poison()
                    .push_back(AcpEvent::DeliveryRejected {
                        message_id: message.id,
                        reason: "équipier arrêté".to_string(),
                    });
                clear_active_turn(&worker.queue);
                continue;
            }
            if message_expired_at(&message, (worker.clock)()) {
                worker
                    .events
                    .lock()
                    .recover_poison()
                    .push_back(AcpEvent::DeliveryRejected {
                        message_id: message.id.clone(),
                        reason: "échéance de livraison dépassée".to_string(),
                    });
                clear_active_turn(&worker.queue);
                continue;
            }
            *worker.state.lock().recover_poison() = TurnState::InProgress {
                message_id: message.id.clone(),
                since: SystemTime::now(),
            };
            worker
                .events
                .lock()
                .recover_poison()
                .push_back(AcpEvent::TurnStarted {
                    message_id: message.id.clone(),
                });
            worker.reasoning_raw.lock().recover_poison().clear();
            record_or_terminal(
                &worker.journal,
                &worker.events,
                "turn_start",
                Some(&message.id),
                json!({
                    "from": &message.from,
                    "reply": message.reply,
                    "body": &message.body,
                }),
            );
            worker.response.lock().recover_poison().clear();
            worker.denied_permissions.lock().recover_poison().clear();
            let instructions = worker
                .private_instructions
                .lock()
                .recover_poison()
                .for_message(&message.id);
            let result = prompt_request(PromptRequestArgs {
writer: &worker.writer,
waiters: &worker.waiters,
completions: &worker.completions,
next_id: &worker.next_id,
method: "session/prompt",
params: json!({
                    "sessionId": &worker.session_id,
                    "prompt": [{ "type": "text", "text": prompt_for_acp_turn(&message, instructions.as_deref(), &worker.permissions) }]
                }),
timeout: // L'échéance absolue vient du daemon (relue à chaque livraison).
                // Sans elle, repli sur la valeur figée au spawn — qui ne suit
                // PAS un changement de agents.json tant que l'agent vit.
                message
                    .deadline_at
                    .is_none()
                    .then_some(worker.notify_timeout),
deadline_at: message.deadline_at,
clock: &worker.clock,
cancellation: &cancellation,
cancelled: &cancelled,
frame_observed: &frame_observed,
session_id: &worker.session_id,
child: &worker.child,
queue: &worker.queue,
events: &worker.events,
test_observer: &worker.test_observer,
prompt_message_id: &message.id,
alive: &worker.alive,
cancel_grace: worker.cancel_grace,
poll_interval: worker.poll_interval,
});
            let collected = worker.response.lock().recover_poison().clone();
            let partial_response_bytes = collected.len();
            let active_frames_observed = frame_observed.load(Ordering::SeqCst);
            let denied = std::mem::take(&mut *worker.denied_permissions.lock().recover_poison());
            *worker.state.lock().recover_poison() = TurnState::Idle;
            clear_active_turn(&worker.queue);
            let event = finish_turn(message, collected, denied, result);
            match &event {
                AcpEvent::TurnFinished {
                    message,
                    stop_reason,
                    ..
                } => {
                    // Ligne terminale C3 — y compris available:false (Gemini).
                    let reasoning = take_reasoning_journal_payload(&worker.reasoning_raw);
                    record_or_terminal(
                        &worker.journal,
                        &worker.events,
                        "reasoning",
                        Some(&message.id),
                        reasoning,
                    );
                    let mut payload = json!({ "stop_reason": stop_reason });
                    if message.reply {
                        payload["routed_to"] = json!(&message.from);
                    }
                    record_or_terminal(
                        &worker.journal,
                        &worker.events,
                        "turn_end",
                        Some(&message.id),
                        payload,
                    );
                }
                AcpEvent::DeliveryRejected { message_id, reason } => {
                    let reasoning = take_reasoning_journal_payload(&worker.reasoning_raw);
                    record_or_terminal(
                        &worker.journal,
                        &worker.events,
                        "reasoning",
                        Some(message_id),
                        reasoning,
                    );
                    let mut payload = json!({
                        "reason": reason,
                        "active_frames_observed": active_frames_observed,
                    });
                    if partial_response_bytes > 0 {
                        payload["partial_response_bytes"] = json!(partial_response_bytes);
                    }
                    record_or_terminal(
                        &worker.journal,
                        &worker.events,
                        "error",
                        Some(message_id),
                        with_turn_failed_kind(payload),
                    );
                }
                _ => {}
            }
            if let Some(observer) = &worker.test_observer {
                let _ = observer.send(event.clone());
            }
            worker.events.lock().recover_poison().push_back(event);
        }
    })
}

fn clear_active_turn(queue: &Arc<(Mutex<QueueState>, Condvar)>) {
    queue.0.lock().recover_poison().active = None;
}

fn record_journal(
    journal: &Journal,
    event: &str,
    message_id: Option<&str>,
    payload: Value,
) -> Result<(), String> {
    let writer = journal.lock().recover_poison().clone();
    writer.map_or(Ok(()), |writer| writer.enqueue(event, message_id, payload))
}

fn record_or_terminal(
    journal: &Journal,
    events: &Arc<Mutex<AcpEventQueue>>,
    event: &str,
    message_id: Option<&str>,
    payload: Value,
) {
    if let Err(detail) = record_journal(journal, event, message_id, payload) {
        events
            .lock()
            .recover_poison()
            .push_back(AcpEvent::JournalFailed { detail });
    }
}

fn active_message_id(queue: &Arc<(Mutex<QueueState>, Condvar)>) -> Option<String> {
    queue
        .0
        .lock()
        .recover_poison()
        .active
        .as_ref()
        .map(|turn| turn.message_id.clone())
}

fn enqueue(
    queue: &Arc<(Mutex<QueueState>, Condvar)>,
    capacity: usize,
    message: BridgetMessage,
) -> bool {
    let (queue, wakeup) = &**queue;
    let mut queue = queue.lock().recover_poison();
    if queue.messages.len() >= capacity || queue.closed {
        return false;
    }
    queue.messages.push_back(message);
    wakeup.notify_one();
    true
}

fn enqueue_and_capture_active_message_id(
    queue: &Arc<(Mutex<QueueState>, Condvar)>,
    capacity: usize,
    message: BridgetMessage,
) -> Option<Option<String>> {
    let (queue, wakeup) = &**queue;
    let mut queue = queue.lock().recover_poison();
    if queue.messages.len() >= capacity || queue.closed {
        return None;
    }
    let active_message_id = queue.active.as_ref().map(|turn| turn.message_id.clone());
    queue.messages.push_back(message);
    wakeup.notify_one();
    Some(active_message_id)
}

/// Detecte un bandeau texte court de quota fournisseur epuise renvoye par un adaptateur ACP
/// (ex. Antigravity `⚠ Third-party quota reached. Please switch to Gemini models... Resets in 122h50m.`)
/// qui termine le tour en `stopReason="end_turn"` au lieu d'une erreur JSON-RPC.
/// Calibre strictement (court, debut de message, hors bloc de code) pour eviter tout faux positif
/// sur une reponse technique qui cite ces mots.
fn is_acp_quota_exhausted_banner(response: &str) -> bool {
    let trimmed = response.trim();
    if trimmed.is_empty() || trimmed.len() > 360 || trimmed.contains("```") {
        return false;
    }
    let non_empty_lines = trimmed.lines().filter(|l| !l.trim().is_empty()).count();
    if non_empty_lines > 3 {
        return false;
    }
    let normalized = trimmed
        .trim_start_matches(|c: char| {
            matches!(c, '⚠' | '\u{fe0f}' | '!' | '*' | '-') || c.is_whitespace()
        })
        .to_ascii_lowercase();
    let normalized = normalized
        .strip_prefix("error:")
        .or_else(|| normalized.strip_prefix("warning:"))
        .map(str::trim_start)
        .unwrap_or(&normalized);
    normalized.starts_with("third-party quota reached")
        || normalized.starts_with("third party quota reached")
        || normalized.starts_with("model quota reached")
        || normalized.starts_with("individual quota reached")
        || normalized.starts_with("quota reached")
        || normalized.starts_with("usage limit reached")
        || normalized.starts_with("rate limit reached")
        || (normalized.starts_with("you have reached your ")
            && (normalized.contains("quota")
                || normalized.contains("usage limit")
                || normalized.contains("rate limit")))
}

/// Detecte un bandeau terminal d'erreur reseau/interne rejouable emis dans le flux texte
/// par un adaptateur ACP (ex. Cursor : `Error: RetriableError: [internal] read EADDRNOTAVAIL`)
/// qui termine ensuite le tour en `stopReason="end_turn"` au lieu d'une erreur JSON-RPC.
/// Calibre strictement sur la derniere ligne non vide, courte et hors bloc de code, pour
/// eviter tout faux positif sur un compte rendu technique qui cite ces termes.
fn acp_trailing_retriable_error_banner(response: &str) -> Option<String> {
    let trimmed = response.trim();
    if trimmed.is_empty() {
        return None;
    }
    let fence_count = trimmed
        .lines()
        .filter(|l| l.trim_start().starts_with("```"))
        .count();
    if fence_count % 2 == 1 {
        return None;
    }
    let last = trimmed.lines().rev().find(|l| !l.trim().is_empty())?.trim();
    if last.is_empty()
        || last.len() > 240
        || last.ends_with('`')
        || last.ends_with('"')
        || last.ends_with('\'')
        || last.ends_with('»')
    {
        return None;
    }
    let is_retriable = last.starts_with("Error: RetriableError:")
        || last.starts_with("Error: ConnectError: [internal]")
        || last.starts_with("Error: ConnectError: [unavailable]")
        || last.starts_with("Error: ConnectError: [deadline_exceeded]")
        || last.starts_with("Error: ConnectError: [aborted]");
    if !is_retriable {
        return None;
    }
    Some(last.to_string())
}

fn finish_turn(
    message: BridgetMessage,
    response: String,
    denied_permissions: Vec<String>,
    result: Result<Value, TransportError>,
) -> AcpEvent {
    match result {
        Ok(value) => {
            let stop_reason = value
                .get("stopReason")
                .and_then(Value::as_str)
                .unwrap_or("inconnu")
                .to_string();
            if matches!(stop_reason.as_str(), "end_turn" | "completed" | "complete")
                && let Some(reason) = acp_terminal_banner_failure(&response)
            {
                return AcpEvent::DeliveryRejected {
                    message_id: message.id,
                    reason: reason.to_string(),
                };
            }
            if is_acp_quota_exhausted_banner(&response) {
                return AcpEvent::DeliveryRejected {
                    message_id: message.id,
                    reason: "usage_limit".to_string(),
                };
            }
            if let Some(banner) = acp_trailing_retriable_error_banner(&response) {
                return AcpEvent::DeliveryRejected {
                    message_id: message.id,
                    reason: format!("acp_retriable_error : {banner}"),
                };
            }
            if response.trim().is_empty() {
                if !denied_permissions.is_empty() {
                    return AcpEvent::DeliveryRejected {
                        message_id: message.id,
                        reason: format!(
                            "acp_permission_denied : réponse vide après refus de permission ACP ({}) ; un refus de permission interrompt immédiatement le tour sur cet adaptateur. En posture discovery, lire uniquement les fichiers du dossier de travail ou inclure le contenu externe dans la consigne, sans commande shell.",
                            denied_permissions.join(" ; ")
                        ),
                    };
                }
                if stop_reason != "end_turn" {
                    return AcpEvent::DeliveryRejected {
                        message_id: message.id,
                        reason: format!(
                            "acp_empty_response : réponse vide (stop_reason={stop_reason})"
                        ),
                    };
                }
            }
            AcpEvent::TurnFinished {
                message: Box::new(message),
                response,
                stop_reason,
            }
        }
        Err(error) => AcpEvent::DeliveryRejected {
            message_id: message.id,
            reason: error.to_string(),
        },
    }
}

/// Reconnaît un bandeau isolé, sans classer une réponse qui le cite.
fn acp_terminal_banner_failure(response: &str) -> Option<&'static str> {
    let text = response.trim().strip_prefix('⚠')?;
    match text.strip_prefix('\u{fe0f}').unwrap_or(text) {
        " Verification Required" => Some(VERIFICATION_REQUIRED),
        " NOT_FOUND (code 404): Requested entity was not found." => Some(PROVIDER_NOT_FOUND),
        text => {
            let key = text
                .strip_prefix(
                    " agent executor error: generating and executing: unknown model key ",
                )?
                .strip_suffix(": model not found")?;
            (!key.is_empty()
                && key.len() <= 128
                && key
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-' | b'.')))
            .then_some(PROVIDER_MODEL_NOT_FOUND)
        }
    }
}

fn acp_usage_event(result: &Value) -> Option<AcpEvent> {
    let usage = result
        .get("usage")
        .or_else(|| result.pointer("/_meta/usage"))
        .or_else(|| result.get("usageMetadata"))?;
    let raw_input = usage
        .get("inputTokens")
        .or_else(|| usage.get("input_tokens"))
        .or_else(|| usage.get("promptTokenCount"))
        .and_then(Value::as_u64)?;
    let output_tokens = usage
        .get("outputTokens")
        .or_else(|| usage.get("output_tokens"))
        .or_else(|| usage.get("candidatesTokenCount"))
        .and_then(Value::as_u64)?;
    let cache_read_input_tokens = usage
        .get("cachedReadTokens")
        .or_else(|| usage.get("cache_read_input_tokens"))
        .or_else(|| usage.get("cachedContentTokenCount"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let cache_creation_input_tokens = usage
        .get("cachedWriteTokens")
        .or_else(|| usage.get("cache_creation_input_tokens"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let input_tokens = raw_input.saturating_sub(cache_read_input_tokens);
    Some(AcpEvent::UsageObserved {
        input_tokens,
        output_tokens,
        cache_creation_input_tokens,
        cache_read_input_tokens,
    })
}

fn record_denied_permission(denied: &Arc<Mutex<Vec<String>>>, payload: &Value) {
    let raw_tool = payload
        .get("tool")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("inconnu");
    let tool = if raw_tool.chars().count() > 140 {
        let prefix: String = raw_tool.chars().take(140).collect();
        format!("{prefix}…")
    } else {
        raw_tool.to_string()
    };
    let mut list = denied.lock().recover_poison();
    if list.len() < 3 && !list.iter().any(|existing| existing == &tool) {
        list.push(tool);
    }
}

// Les huit ressources sont les extrémités explicites du pipeline stdio ; les
// regrouper masquerait l'unique propriétaire de stdout imposé par D-204.
#[allow(clippy::too_many_arguments)]
// 15 paramètres : regroupement différé (programme 260, lot 9).
fn spawn_reader(
    stdout: ChildStdout,
    writer: Writer,
    waiters: Waiters,
    completions: Completions,
    events: Arc<Mutex<AcpEventQueue>>,
    response: Arc<Mutex<String>>,
    denied_permissions: Arc<Mutex<Vec<String>>>,
    reasoning_raw: Arc<Mutex<String>>,
    alive: Arc<AtomicBool>,
    permissions: String,
    queue: Arc<(Mutex<QueueState>, Condvar)>,
    active_session: Arc<Mutex<Option<String>>>,
    journal: Journal,
    test_observer: Option<mpsc::Sender<AcpEvent>>,
) -> thread::JoinHandle<()> {
    thread::spawn(move || {
        // Le lecteur stdout est l'unique propriétaire de cette corrélation :
        // un `tool_call_update` ACP enrichit souvent titre/rawInput après coup
        // (mesuré Cursor : Read File → Read /path + rawInput ; MCP: tool →
        // permission qui porte le vrai nom). Chaque ligne du journal reste
        // autonome pour les consommateurs de replay.
        let mut tool_memory = HashMap::<String, ToolCallMemory>::new();
        let mut tool_memory_message = None;
        for line in crate::bounded_lines::BoundedLines::new(stdout) {
            let Ok(line) = line else {
                break;
            };
            let raw_line = line.as_bytes().to_vec();
            let Ok(value) = serde_json::from_str::<Value>(&line) else {
                let message_id = active_message_id(&queue);
                record_or_terminal(
                    &journal,
                    &events,
                    "error",
                    message_id.as_deref(),
                    json!({ "reason": "ligne ACP invalide" }),
                );
                events.lock().recover_poison().push_source(
                    AcpEvent::Error {
                        detail: "ligne ACP invalide".to_string(),
                    },
                    raw_line,
                );
                continue;
            };
            let current_message = active_message_id(&queue);
            if current_message != tool_memory_message {
                tool_memory.clear();
                tool_memory_message = current_message;
            }
            let rpc_result = rpc_response(&value);
            let waiter = rpc_result
                .as_ref()
                .and_then(|(id, _)| waiters.lock().recover_poison().remove(id));
            if let (Some((id, result)), Some(waiter)) = (rpc_result.as_ref(), waiter) {
                if let Ok(result_value) = result
                    && let Some(usage_event) = acp_usage_event(result_value)
                {
                    events
                        .lock()
                        .recover_poison()
                        .push_source(usage_event, raw_line.clone());
                }
                complete_request(&completions, id);
                let _ = waiter.send(result.clone());
                continue;
            }
            if let Some((id, _)) = rpc_result.as_ref()
                && complete_request(&completions, id)
            {
                continue;
            }
            match value.get("method").and_then(Value::as_str) {
                Some("session/update") => {
                    let session_id = active_session.lock().recover_poison().clone();
                    // session/load rejoue l'historique avant sa réponse. Ces
                    // fragments ne sont ni un nouveau tour ni une réponse.
                    if session_id.is_none() {
                        continue;
                    }
                    if let (Some(observer), Some(text)) =
                        (&test_observer, update_text(&value, session_id.as_deref()))
                    {
                        let _ = observer.send(AcpEvent::Update {
                            detail: text.to_string(),
                        });
                    }
                    if update_has_foreign_session(&value, session_id.as_deref()) {
                        let message_id = active_message_id(&queue);
                        record_or_terminal(
                            &journal,
                            &events,
                            "error",
                            message_id.as_deref(),
                            json!({ "reason": "update ACP ignorée pour une session étrangère" }),
                        );
                        events.lock().recover_poison().push_source(
                            AcpEvent::Error {
                                detail: "update ACP ignorée pour une session étrangère".to_string(),
                            },
                            raw_line.clone(),
                        );
                    } else if active_turn_is_cancelled(&queue) {
                        let message_id = active_message_id(&queue);
                        record_or_terminal(
                            &journal,
                            &events,
                            "error",
                            message_id.as_deref(),
                            json!({ "reason": "update ACP ignorée après annulation du tour" }),
                        );
                        events.lock().recover_poison().push_source(
                            AcpEvent::Error {
                                detail: "update ACP ignorée après annulation du tour".to_string(),
                            },
                            raw_line.clone(),
                        );
                    } else if let Some(text) = update_text(&value, session_id.as_deref()) {
                        mark_active_turn_frame_observed(&queue);
                        let message_id = active_message_id(&queue);
                        record_or_terminal(
                            &journal,
                            &events,
                            "update",
                            message_id.as_deref(),
                            json!({ "kind": "text", "content": text }),
                        );
                        response.lock().recover_poison().push_str(text);
                        let event = AcpEvent::Update {
                            detail: text.to_string(),
                        };
                        events
                            .lock()
                            .recover_poison()
                            .push_source(event, raw_line.clone());
                    } else if let Some(thought) = update_thought_text(&value, session_id.as_deref())
                    {
                        mark_active_turn_frame_observed(&queue);
                        // Variante standard SessionUpdate (effect-acp) : on
                        // accumule pour la ligne terminale event=reasoning.
                        // Pas de journal par chunk — alignement C3 / L3.
                        reasoning_raw.lock().recover_poison().push_str(thought);
                        events.lock().recover_poison().push_source(
                            AcpEvent::Update {
                                detail: format!("reasoning:{thought}"),
                            },
                            raw_line.clone(),
                        );
                    } else if matches!(
                        value
                            .pointer("/params/update/sessionUpdate")
                            .and_then(Value::as_str),
                        Some("tool_call") | Some("tool_call_update")
                    ) {
                        mark_active_turn_frame_observed(&queue);
                        let message_id = active_message_id(&queue);
                        let payload = tool_call_journal_payload(&value, &mut tool_memory);
                        if let Some(path) =
                            payload.get("write_completed_path").and_then(Value::as_str)
                            && let Ok(cwd) = std::env::current_dir()
                            && let Some(file) = crate::journal::confirmed_write_payload(path, &cwd)
                        {
                            record_or_terminal(
                                &journal,
                                &events,
                                "update",
                                message_id.as_deref(),
                                file,
                            );
                        }
                        record_or_terminal(
                            &journal,
                            &events,
                            "update",
                            message_id.as_deref(),
                            payload,
                        );
                    } else {
                        mark_active_turn_frame_observed(&queue);
                    }
                }
                Some("session/request_permission") => {
                    mark_active_turn_frame_observed(&queue);
                    let cancelled = active_turn_is_cancelled(&queue);
                    let session_cwd = std::env::current_dir().ok();
                    if let Some((reply, payload)) = permission_response_in_cwd(
                        &value,
                        &permissions,
                        cancelled,
                        session_cwd.as_deref(),
                    ) {
                        let message_id = active_message_id(&queue);
                        if !cancelled && permission_was_denied(&payload) {
                            record_denied_permission(&denied_permissions, &payload);
                        }
                        // Mesure Cursor MCP : le vrai nom arrive ici
                        // (`bridget-bridget_ledger: bridget_ledger`) alors que
                        // tool_call ne porte que `MCP: tool` + rawInput vide.
                        if let Some(tool_payload) =
                            permission_tool_journal_payload(&value, &mut tool_memory)
                        {
                            record_or_terminal(
                                &journal,
                                &events,
                                "update",
                                message_id.as_deref(),
                                tool_payload,
                            );
                        }
                        record_or_terminal(
                            &journal,
                            &events,
                            "permission",
                            message_id.as_deref(),
                            payload,
                        );
                        let _ = write_json(&writer, reply);
                    }
                }
                Some("cursor/create_plan") if value.get("id").is_some() => {
                    // Cursor rédige souvent sa réponse finale dans un plan (mesuré le
                    // 10/12/2026 : contre-examen entier dans `createPlan`, tour clos
                    // juste après). Le plan fait partie de la réponse du tour.
                    mark_active_turn_frame_observed(&queue);
                    let message_id = active_message_id(&queue);
                    if let Some(plan) = cursor_plan_text(&value) {
                        {
                            let mut text = response.lock().recover_poison();
                            if !text.is_empty() && !text.ends_with('\n') {
                                text.push('\n');
                            }
                            text.push('\n');
                            text.push_str(&plan);
                        }
                        record_or_terminal(
                            &journal,
                            &events,
                            "update",
                            message_id.as_deref(),
                            json!({ "kind": "text", "content": plan }),
                        );
                    }
                    if let Some(id) = value.get("id") {
                        let _ = write_json(
                            &writer,
                            json!({ "jsonrpc": "2.0", "id": id, "result": {} }),
                        );
                    }
                }
                Some(method) if value.get("id").is_some() => {
                    if let Some(reply) = method_not_found_response(&value, method) {
                        let _ = write_json(&writer, reply);
                    }
                    let message_id = active_message_id(&queue);
                    record_or_terminal(
                        &journal,
                        &events,
                        "error",
                        message_id.as_deref(),
                        json!({ "reason": format!("méthode ACP inconnue: {method}") }),
                    );
                    events.lock().recover_poison().push_source(
                        AcpEvent::Error {
                            detail: format!("méthode ACP inconnue: {method}"),
                        },
                        raw_line.clone(),
                    );
                }
                Some(method) => {
                    let message_id = active_message_id(&queue);
                    record_or_terminal(
                        &journal,
                        &events,
                        "error",
                        message_id.as_deref(),
                        json!({ "reason": format!("notification ACP inconnue: {method}") }),
                    );
                    events.lock().recover_poison().push_source(
                        AcpEvent::Error {
                            detail: format!("notification ACP inconnue: {method}"),
                        },
                        raw_line.clone(),
                    );
                }
                None => {
                    let message_id = active_message_id(&queue);
                    record_or_terminal(
                        &journal,
                        &events,
                        "error",
                        message_id.as_deref(),
                        json!({ "reason": "message ACP inattendu" }),
                    );
                    events.lock().recover_poison().push_source(
                        AcpEvent::Error {
                            detail: "message ACP inattendu".to_string(),
                        },
                        raw_line,
                    );
                }
            }
        }
        let unexpected_eof = alive.swap(false, Ordering::SeqCst);
        let (queue_state, wakeup) = &*queue;
        let mut queue_state = queue_state.lock().recover_poison();
        queue_state.closed = true;
        queue_state.provider_eof = unexpected_eof;
        drain_queue(&mut queue_state, &events, "EOF ACP");
        wakeup.notify_all();
        fail_waiters(&waiters, "EOF ACP");
        // Après un arrêt demandé, le worker porte déjà le motif terminal
        // du tour. La fermeture du groupe ne constitue pas un second échec.
        if !unexpected_eof {
            return;
        }
        let message_id = queue_state
            .active
            .as_ref()
            .map(|turn| turn.message_id.clone());
        drop(queue_state);
        record_or_terminal(
            &journal,
            &events,
            "error",
            message_id.as_deref(),
            json!({ "reason": "EOF ACP" }),
        );
        events.lock().recover_poison().push_back(AcpEvent::Error {
            detail: "EOF ACP".to_string(),
        });
    })
}

fn drain_queue(queue: &mut QueueState, events: &Arc<Mutex<AcpEventQueue>>, reason: &str) {
    for message in queue.messages.drain(..) {
        events
            .lock()
            .recover_poison()
            .push_back(AcpEvent::DeliveryRejected {
                message_id: message.id,
                reason: reason.to_string(),
            });
    }
}

// Les ressources du tour sont distinctes par conception (lecteur unique,
// writer sérialisé, worker et arrêt forcé) ; les regrouper brouillerait D-204.
#[allow(clippy::too_many_arguments)]
struct PromptRequestArgs<'a> {
    pub writer: &'a Writer,
    pub waiters: &'a Waiters,
    pub completions: &'a Completions,
    pub next_id: &'a AtomicU64,
    pub method: &'a str,
    pub params: Value,
    pub timeout: Option<Duration>,
    pub deadline_at: Option<u64>,
    pub clock: &'a Clock,
    pub cancellation: &'a mpsc::Receiver<String>,
    pub cancelled: &'a AtomicBool,
    pub frame_observed: &'a AtomicBool,
    pub session_id: &'a str,
    pub child: &'a Arc<Mutex<Child>>,
    pub queue: &'a Arc<(Mutex<QueueState>, Condvar)>,
    pub events: &'a Arc<Mutex<AcpEventQueue>>,
    pub test_observer: &'a Option<mpsc::Sender<AcpEvent>>,
    pub prompt_message_id: &'a str,
    pub alive: &'a AtomicBool,
    pub cancel_grace: Duration,
    pub poll_interval: Duration,
}

/// Calcule le délai d'attente avant le prochain contrôle d'annulation/échéance.
/// Retourne `None` dès que l'échéance absolue (`deadline_at`) ou relative (`timeout`)
/// est atteinte ; sinon retourne toujours une durée bornée par `poll_interval` sans
/// jamais soustraire `elapsed` une seconde fois à `deadline_at`, ni tomber à zéro.
fn prompt_poll_wait(
    deadline_at: Option<u64>,
    timeout: Option<Duration>,
    now_since_epoch: Duration,
    elapsed: Duration,
    poll_interval: Duration,
) -> Option<Duration> {
    let remaining_deadline = match deadline_at {
        Some(deadline) => {
            let deadline_dur = Duration::from_secs(deadline);
            if now_since_epoch >= deadline_dur {
                return None;
            }
            Some(deadline_dur.saturating_sub(now_since_epoch))
        }
        None => None,
    };
    let remaining_timeout = match timeout {
        Some(limit) => {
            if elapsed >= limit {
                return None;
            }
            Some(limit.saturating_sub(elapsed))
        }
        None => None,
    };
    let remaining = match (remaining_deadline, remaining_timeout) {
        (Some(a), Some(b)) => a.min(b),
        (Some(a), None) => a,
        (None, Some(b)) => b,
        (None, None) => CANCEL_POLL,
    };
    let min_sleep = Duration::from_millis(1).min(poll_interval);
    Some(remaining.min(poll_interval).max(min_sleep))
}

fn prompt_request(args: PromptRequestArgs<'_>) -> Result<Value, TransportError> {
    let PromptRequestArgs {
        writer,
        waiters,
        completions,
        next_id,
        method,
        params,
        timeout,
        deadline_at,
        clock,
        cancellation,
        cancelled,
        frame_observed,
        session_id,
        child,
        queue,
        events,
        test_observer,
        prompt_message_id,
        alive,
        cancel_grace,
        poll_interval,
    } = args;
    let id = next_id.fetch_add(1, Ordering::SeqCst);
    let (sender, receiver) = mpsc::channel();
    let (completion_sender, completion_receiver) = mpsc::channel();
    let key = id.to_string();
    waiters.lock().recover_poison().insert(key.clone(), sender);
    completions
        .lock()
        .recover_poison()
        .insert(key.clone(), completion_sender);
    if let Err(error) = write_json(
        writer,
        json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }),
    ) {
        waiters.lock().recover_poison().remove(&key);
        completions.lock().recover_poison().remove(&key);
        return Err(error);
    }
    // Cette frontière est volontairement immédiatement après write+flush :
    // un échec de pipe ou de flush ne produit jamais PromptDispatched.
    let dispatched = AcpEvent::PromptDispatched {
        message_id: prompt_message_id.to_string(),
    };
    if let Some(observer) = test_observer {
        let _ = observer.send(dispatched.clone());
    }
    events.lock().recover_poison().push_back(dispatched);
    let started = std::time::Instant::now();
    loop {
        let now_since_epoch = (clock)()
            .duration_since(SystemTime::UNIX_EPOCH)
            .unwrap_or_default();
        let next_poll = prompt_poll_wait(
            deadline_at,
            timeout,
            now_since_epoch,
            started.elapsed(),
            poll_interval,
        );
        let timed_out = next_poll.is_none();
        let cancellation_reason = cancellation.try_recv().ok().or_else(|| {
            timed_out.then(|| {
                if frame_observed.load(Ordering::SeqCst) {
                    format!("timeout ACP pour {method}")
                } else {
                    format!("timeout ACP pour {method}:provider_output_unobserved")
                }
            })
        });
        if let Some(reason) = cancellation_reason {
            cancelled.store(true, Ordering::SeqCst);
            waiters.lock().recover_poison().remove(&key);
            let _ = write_json(
                writer,
                json!({ "jsonrpc": "2.0", "method": "session/cancel", "params": { "sessionId": session_id } }),
            );
            if completion_receiver.recv_timeout(cancel_grace).is_err() {
                force_stop_transport(
                    writer,
                    child,
                    queue,
                    events,
                    waiters,
                    completions,
                    alive,
                    &reason,
                );
            }
            return Err(TransportError::DeliveryFailed(reason));
        }
        let poll = next_poll.expect("échéance déjà traitée");
        match receiver.recv_timeout(poll) {
            Ok(result) => {
                completions.lock().recover_poison().remove(&key);
                return result.map_err(TransportError::DeliveryFailed);
            }
            Err(mpsc::RecvTimeoutError::Timeout) => continue,
            Err(mpsc::RecvTimeoutError::Disconnected) => return Err(TransportError::AgentDead),
        }
    }
}

fn complete_request(completions: &Completions, id: &str) -> bool {
    completions
        .lock()
        .recover_poison()
        .remove(id)
        .is_some_and(|completion| completion.send(()).is_ok())
}

fn active_turn_is_cancelled(queue: &Arc<(Mutex<QueueState>, Condvar)>) -> bool {
    queue
        .0
        .lock()
        .recover_poison()
        .active
        .as_ref()
        .is_some_and(|active| active.cancelled.load(Ordering::SeqCst))
}

fn mark_active_turn_frame_observed(queue: &Arc<(Mutex<QueueState>, Condvar)>) {
    if let Some(active) = queue.0.lock().recover_poison().active.as_ref() {
        active.frame_observed.store(true, Ordering::SeqCst);
    }
}

// L'arrêt forcé touche explicitement chaque propriétaire de ressource afin de
// fermer stdin, récolter l'enfant et drainer la file sans fuite.
#[allow(clippy::too_many_arguments)]
fn force_stop_transport(
    writer: &Writer,
    child: &Arc<Mutex<Child>>,
    queue: &Arc<(Mutex<QueueState>, Condvar)>,
    events: &Arc<Mutex<AcpEventQueue>>,
    waiters: &Waiters,
    completions: &Completions,
    alive: &AtomicBool,
    reason: &str,
) {
    alive.store(false, Ordering::SeqCst);
    let (queue_state, wakeup) = &**queue;
    let mut queue_state = queue_state.lock().recover_poison();
    queue_state.closed = true;
    drain_queue(&mut queue_state, events, reason);
    wakeup.notify_all();
    drop(queue_state);
    if let Ok(mut writer) = writer.try_lock() {
        writer.take();
    }
    let mut child = child.lock().recover_poison();
    if let Err(error) = crate::managed_session::terminate_adapter(&mut child) {
        log::warn!("Arrêt ACP : {error}");
    }
    fail_waiters(waiters, reason);
    completions.lock().recover_poison().clear();
}

fn classify_session_open_error(error: TransportError) -> TransportError {
    if let TransportError::DeliveryFailed(raw) = &error
        && let Ok(response) = serde_json::from_str::<Value>(raw)
        && response["code"].as_i64() == Some(-32600)
        && response["message"].as_str().is_some_and(|message| {
            message.starts_with("Invalid request: Workspace Trust Required:")
                || message.starts_with("Workspace Trust Required:")
        })
    {
        return TransportError::DeliveryFailed(WORKSPACE_TRUST_REQUIRED.into());
    }
    error
}

fn startup_pipe(writer: &Writer, nonblocking: bool) -> Result<(), TransportError> {
    let writer = writer.lock().recover_poison();
    set_nonblocking(
        writer.as_ref().ok_or(TransportError::AgentDead)?,
        nonblocking,
    )
}

fn set_nonblocking(pipe: &ChildStdin, nonblocking: bool) -> Result<(), TransportError> {
    use std::os::fd::AsRawFd;
    let fd = pipe.as_raw_fd();
    // SAFETY: descripteur conservé sous verrou, arguments entiers.
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
    let updated = if nonblocking {
        flags | libc::O_NONBLOCK
    } else {
        flags & !libc::O_NONBLOCK
    };
    // SAFETY: même descripteur, aucun pointeur.
    if flags < 0 || unsafe { libc::fcntl(fd, libc::F_SETFL, updated) } < 0 {
        return Err(TransportError::Io(
            std::io::Error::last_os_error().to_string(),
        ));
    }
    Ok(())
}

fn request(
    writer: &Writer,
    waiters: &Waiters,
    next_id: &AtomicU64,
    method: &str,
    params: Value,
) -> Result<Value, TransportError> {
    crate::managed_session::StartupBudget::check()?;
    let id = next_id.fetch_add(1, Ordering::SeqCst);
    let (sender, receiver) = mpsc::channel();
    let key = id.to_string();
    waiters.lock().recover_poison().insert(key.clone(), sender);
    if let Err(error) = write_json(
        writer,
        json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }),
    ) {
        waiters.lock().recover_poison().remove(&key);
        return Err(error);
    }
    let result = crate::managed_session::StartupBudget::recv(&receiver, REQUEST_TIMEOUT)
        .map_err(|_| TransportError::DeliveryFailed(format!("timeout ACP pour {method}")));
    if result.is_err() {
        waiters.lock().recover_poison().remove(&key);
    }
    result?.map_err(TransportError::DeliveryFailed)
}

fn rpc_id_key(value: &Value) -> Option<String> {
    match value {
        Value::Number(_) | Value::String(_) => serde_json::to_string(value).ok(),
        _ => None,
    }
}

fn ensure_protocol_version(initialize: &Value) -> Result<(), TransportError> {
    if initialize.get("protocolVersion").and_then(Value::as_i64) == Some(1) {
        Ok(())
    } else {
        Err(TransportError::DeliveryFailed(
            "version ACP incompatible".to_string(),
        ))
    }
}

fn rpc_response(value: &Value) -> Option<(String, Result<Value, String>)> {
    let id = value.get("id").and_then(rpc_id_key)?;
    if value.get("result").is_none() && value.get("error").is_none() {
        return None;
    }
    let result = value
        .get("error")
        .cloned()
        .map(|error| Err(error.to_string()))
        .unwrap_or_else(|| Ok(value.get("result").cloned().unwrap_or(Value::Null)));
    Some((id, result))
}

fn update_has_foreign_session(value: &Value, session_id: Option<&str>) -> bool {
    value
        .pointer("/params/sessionId")
        .and_then(Value::as_str)
        .zip(session_id)
        .is_some_and(|(received, expected)| received != expected)
}

/// Texte d'un `session/update` ACP dont `sessionUpdate` vaut `expected`
/// et dont le contenu est un bloc texte — forme documentée par le schéma
/// Agent Client Protocol (réf. MIT `effect-acp` / `SessionUpdate`).
fn update_chunk_text<'a>(
    value: &'a Value,
    session_id: Option<&str>,
    expected: &str,
) -> Option<&'a str> {
    if update_has_foreign_session(value, session_id) {
        return None;
    }
    if value
        .pointer("/params/update/sessionUpdate")
        .and_then(Value::as_str)
        != Some(expected)
        || value
            .pointer("/params/update/content/type")
            .and_then(Value::as_str)
            != Some("text")
    {
        return None;
    }
    value
        .pointer("/params/update/content/text")
        .and_then(Value::as_str)
}

fn update_text<'a>(value: &'a Value, session_id: Option<&str>) -> Option<&'a str> {
    update_chunk_text(value, session_id, "agent_message_chunk")
}

/// Variante standard `SessionUpdate` : pensée / raisonnement en flux.
/// Avant L4, `update_text` la rejetait avec tout ce qui n'était pas
/// `agent_message_chunk` — d'où zéro occurrence dans le code.
fn update_thought_text<'a>(value: &'a Value, session_id: Option<&str>) -> Option<&'a str> {
    update_chunk_text(value, session_id, "agent_thought_chunk")
}

/// Payload de la ligne journal terminale `event=reasoning` (contrat C3).
fn reasoning_journal_payload_from_raw(raw: &str) -> Value {
    if raw.is_empty() {
        // Absent ≠ vide : pas de summary/raw qui se liraient « pas réfléchi ».
        json!({ "available": false })
    } else {
        json!({
            "available": true,
            "summary": raw,
            "raw": raw,
        })
    }
}

fn take_reasoning_journal_payload(reasoning_raw: &Arc<Mutex<String>>) -> Value {
    let mut raw = reasoning_raw.lock().recover_poison();
    let payload = reasoning_journal_payload_from_raw(&raw);
    raw.clear();
    payload
}

/// Mémoire locale au lecteur stdout : titre et arguments se complètent au fil
/// des `tool_call` / `tool_call_update` / `request_permission` (mesuré Cursor).
#[derive(Debug, Default, Clone)]
struct ToolCallMemory {
    title: Option<String>,
    detail: String,
    write_path: Option<String>,
    edit_kind: bool,
    write_reported: bool,
}

fn remember_write_path(memory: &mut ToolCallMemory, kind: Option<&str>, input: Option<&Value>) {
    if let Some(kind) = kind {
        memory.edit_kind = kind == "edit";
    }
    let Some(input) = input else { return };
    let named = crate::journal::tool_write_path(memory.title.as_deref().unwrap_or(""), input);
    let typed = memory
        .edit_kind
        .then(|| {
            input
                .get("path")
                .or_else(|| input.get("file_path"))
                .and_then(Value::as_str)
        })
        .flatten();
    if let Some(path) = named.or(typed).filter(|p| !p.is_empty() && p.len() <= 4096) {
        memory.write_path = Some(path.into());
    }
}

/// Plafond du champ `detail` (rawInput sérialisé), miroir Claude.
const ACP_TOOL_INPUT_DETAIL_MAX: usize = 512;

fn compact_acp_raw_input(input: &Value) -> String {
    let raw = match input {
        Value::Null => return String::new(),
        Value::Object(map) if map.is_empty() => return String::new(),
        other => crate::managed_session::journal_tool_input(other),
    };
    if raw.chars().count() <= ACP_TOOL_INPUT_DETAIL_MAX {
        return raw;
    }
    let truncated: String = raw.chars().take(ACP_TOOL_INPUT_DETAIL_MAX).collect();
    format!("{truncated}…")
}

fn remember_tool_title(memory: &mut ToolCallMemory, incoming: Option<&str>) {
    let Some(new) = incoming.map(str::trim).filter(|value| !value.is_empty()) else {
        return;
    };
    match memory.title.as_deref() {
        None => memory.title = Some(new.to_string()),
        // Ne jamais écraser un vrai nom par le libellé générique Cursor MCP.
        Some(_) if new == "MCP: tool" => {}
        Some("MCP: tool") | Some("inconnu") => memory.title = Some(new.to_string()),
        // Mesure Read : tool_call « Read File » puis update « Read /path ».
        Some(_) => memory.title = Some(new.to_string()),
    }
}

fn remember_tool_detail(memory: &mut ToolCallMemory, raw_input: Option<&Value>) {
    let Some(detail) = raw_input
        .map(compact_acp_raw_input)
        .filter(|detail| !detail.is_empty())
    else {
        return;
    };
    memory.detail = detail;
}

fn tool_call_journal_payload(
    value: &Value,
    tool_memory: &mut HashMap<String, ToolCallMemory>,
) -> Value {
    let update = value.pointer("/params/update").unwrap_or(&Value::Null);
    let content = update.get("content").unwrap_or(&Value::Null);
    let field = |name: &str| {
        update
            .get(name)
            .or_else(|| content.get(name))
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
    };
    let title = field("title");
    let name = field("name");
    let tool_kind = field("kind");
    let mut tool_call_id = field("toolCallId").filter(|id| id.len() <= 256);
    let raw_input = update.get("rawInput").or_else(|| content.get("rawInput"));
    let summary_text = update
        .get("text")
        .or_else(|| content.get("text"))
        .and_then(Value::as_str)
        .unwrap_or("");

    if tool_memory.len() >= 256 && tool_call_id.is_some_and(|id| !tool_memory.contains_key(id)) {
        // Conserver les tombstones : une saturation ne réarme pas un outil
        // déjà signalé. Les nouveaux outils restent visibles au journal.
        log::warn!("observation_gap: cache de corrélation ACP saturé");
        tool_call_id = None;
    }
    let memory = match tool_call_id {
        Some(tool_call_id) => tool_memory.entry(tool_call_id.to_string()).or_default(),
        None => {
            // Sans id : état jetable pour cette seule trame.
            let mut ephemeral = ToolCallMemory::default();
            remember_tool_title(&mut ephemeral, title.or(name).or(tool_kind));
            remember_tool_detail(&mut ephemeral, raw_input);
            let detail = if !ephemeral.detail.is_empty() {
                ephemeral.detail.clone()
            } else {
                summary_text.to_string()
            };
            return build_tool_journal_payload(
                ephemeral.title.as_deref().unwrap_or("inconnu"),
                &detail,
                None,
                title,
                name,
                tool_kind,
            );
        }
    };
    remember_tool_title(memory, title.or(name).or(tool_kind));
    remember_tool_detail(memory, raw_input);
    remember_write_path(memory, tool_kind, raw_input);
    // rawInput (arguments) est sticky ; le text/content de la trame reste
    // local — un tool_call_update peut dire « terminé » sans écraser les args.
    let detail = if !memory.detail.is_empty() {
        memory.detail.clone()
    } else {
        summary_text.to_string()
    };
    let tool = memory
        .title
        .clone()
        .unwrap_or_else(|| "inconnu".to_string());
    let mut payload =
        build_tool_journal_payload(&tool, &detail, tool_call_id, title, name, tool_kind);
    if field("status") == Some("failed") {
        memory.write_reported = true;
    }
    if field("status") == Some("completed")
        && !memory.write_reported
        && let Some(path) = memory.write_path.as_ref()
    {
        payload["write_completed_path"] = Value::String(path.clone());
        memory.write_reported = true;
    }
    payload
}

/// Enrichit le fil quand la permission porte le vrai nom (MCP Cursor).
fn permission_tool_journal_payload(
    value: &Value,
    tool_memory: &mut HashMap<String, ToolCallMemory>,
) -> Option<Value> {
    let tool_call = value.pointer("/params/toolCall")?;
    let tool_call_id = tool_call
        .get("toolCallId")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty() && value.len() <= 256)?;
    let title = tool_call
        .get("title")
        .or_else(|| tool_call.get("name"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())?;
    if title == "MCP: tool" {
        return None;
    }
    let raw_input = tool_call.get("rawInput");
    if tool_memory.len() >= 256 && !tool_memory.contains_key(tool_call_id) {
        log::warn!("observation_gap: cache de corrélation ACP saturé");
        return None;
    }
    let memory = tool_memory.entry(tool_call_id.to_string()).or_default();
    let before = memory.clone();
    remember_tool_title(memory, Some(title));
    remember_tool_detail(memory, raw_input);
    remember_write_path(
        memory,
        tool_call.get("kind").and_then(Value::as_str),
        raw_input,
    );
    // N'émettre que si on gagne un vrai nom ou des arguments.
    let gained_title = before.title.as_deref() != memory.title.as_deref()
        && memory
            .title
            .as_deref()
            .is_some_and(|title| title != "MCP: tool");
    let gained_detail = before.detail != memory.detail && !memory.detail.is_empty();
    if !gained_title && !gained_detail {
        return None;
    }
    let tool = memory.title.clone().unwrap_or_else(|| title.to_string());
    Some(build_tool_journal_payload(
        &tool,
        &memory.detail,
        Some(tool_call_id),
        Some(title),
        tool_call.get("name").and_then(Value::as_str),
        tool_call.get("kind").and_then(Value::as_str),
    ))
}

fn build_tool_journal_payload(
    tool: &str,
    detail: &str,
    tool_call_id: Option<&str>,
    title: Option<&str>,
    name: Option<&str>,
    tool_kind: Option<&str>,
) -> Value {
    // C3 : kind fermé `tool` (JournalUpdateKind::Tool). Champs legacy conservés pour
    // corrélation toolCallId / attach tant que ce dernier n'est pas porté.
    // Ne pas réécrire `tool_call` ici — c'est l'héritage borné (ToolCallLegacy).
    let mut payload = serde_json::Map::from_iter([
        ("kind".to_string(), Value::String("tool".to_string())),
        ("text".to_string(), Value::String(tool.to_string())),
        ("tool".to_string(), Value::String(tool.to_string())),
        ("summary".to_string(), Value::String(detail.to_string())),
    ]);
    if !detail.is_empty() {
        payload.insert("detail".to_string(), Value::String(detail.to_string()));
    }
    for (key, value) in [
        ("tool_call_id", tool_call_id),
        ("title", title.or(Some(tool))),
        ("name", name),
        ("tool_kind", tool_kind),
    ] {
        if let Some(value) = value.filter(|value| !value.is_empty()) {
            payload.insert(key.to_string(), Value::String(value.to_string()));
        }
    }
    Value::Object(payload)
}

fn fail_waiters(waiters: &Waiters, reason: &str) {
    let pending = std::mem::take(&mut *waiters.lock().recover_poison());
    for (_, waiter) in pending {
        let _ = waiter.send(Err(reason.to_string()));
    }
}

fn write_json(writer: &Writer, value: Value) -> Result<(), TransportError> {
    let mut writer = writer
        .lock()
        .map_err(|err| TransportError::Io(err.to_string()))?;
    let writer = writer.as_mut().ok_or(TransportError::AgentDead)?;
    writeln!(writer, "{value}").map_err(|err| TransportError::Io(err.to_string()))?;
    writer
        .flush()
        .map_err(|err| TransportError::Io(err.to_string()))
}

// Outils MCP Bridget strictement en lecture seule autorisés même en posture
// `discovery` (`permissions != "allow"`), alignés sur les exemptions déjà
// accordées aux adaptateurs Codex et Claude (notamment `bridget_read_commit_file`
// pour lire les fichiers omis d'une vue `commit_view`). Le serveur MCP Bridget
// conserve son contrôle de portée `CallerScope` en défense en profondeur.
const ACP_DISCOVERY_ALLOWED_BRIDGET_MCP_TOOLS: &[&str] = &[
    "bridget_read_commit_file",
    "bridget_read_artifact",
    "bridget_status",
    "bridget_who",
    "bridget_journal",
    "bridget_ledger",
    "bridget_capabilities",
    "bridget_usage",
    "bridget_graph_status",
    "bridget_task_status",
];

fn canonical_discovery_bridget_mcp_tool(raw: &str) -> Option<&'static str> {
    let trimmed = raw.trim();
    let matches_tool = |candidate: &str, tool: &str| {
        candidate == tool
            || candidate.strip_prefix("mcp_bridget_") == Some(tool)
            || candidate.strip_prefix("mcp__bridget__") == Some(tool)
    };
    ACP_DISCOVERY_ALLOWED_BRIDGET_MCP_TOOLS
        .iter()
        .copied()
        .find(|tool| {
            matches_tool(trimmed, tool)
                || trimmed.strip_prefix("Run ").is_some_and(|rest| {
                    rest.strip_prefix("mcp_bridget_") == Some(*tool)
                        || rest.strip_prefix("mcp__bridget__") == Some(*tool)
                })
                || trimmed
                    .strip_prefix("MCP: ")
                    .or_else(|| trimmed.strip_prefix("MCP Tool "))
                    .or_else(|| trimmed.strip_prefix("MCP Tool: "))
                    .is_some_and(|rest| matches_tool(rest.trim(), tool))
                || trimmed
                    .strip_prefix("bridget-")
                    .and_then(|rest| rest.strip_prefix(*tool))
                    .and_then(|rest| rest.strip_prefix(": "))
                    == Some(*tool)
        })
}

fn is_discovery_allowed_bridget_mcp_tool(value: &Value) -> bool {
    let kind = value
        .pointer("/params/toolCall/kind")
        .and_then(Value::as_str);
    if matches!(kind, Some("edit" | "delete" | "write")) {
        return false;
    }
    let title = value
        .pointer("/params/toolCall/title")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty());
    let name = value
        .pointer("/params/toolCall/name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty());
    let effective = match title {
        Some("MCP: tool") => name.or(title),
        Some(other) => Some(other),
        None => name,
    };
    effective
        .and_then(canonical_discovery_bridget_mcp_tool)
        .is_some()
}

fn permission_was_denied(payload: &Value) -> bool {
    let Some(outcome) = payload.pointer("/decision/outcome").and_then(Value::as_str) else {
        return true;
    };
    if outcome != "selected" {
        return true;
    }
    let Some(option_id) = payload
        .pointer("/decision/option_id")
        .and_then(Value::as_str)
    else {
        return true;
    };
    let Some(options) = payload.get("options").and_then(Value::as_array) else {
        return true;
    };
    !options.iter().any(|option| {
        option.get("optionId").and_then(Value::as_str) == Some(option_id)
            && matches!(
                option.get("kind").and_then(Value::as_str),
                Some("allow_once" | "allow_always")
            )
    })
}

fn normalize_lexical_path(path: &Path) -> std::path::PathBuf {
    use std::path::{Component, PathBuf};
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                if matches!(out.components().next_back(), Some(Component::Normal(_))) {
                    out.pop();
                } else if !out.has_root() {
                    out.push(comp);
                }
            }
            other => out.push(other),
        }
    }
    out
}

fn path_is_strictly_inside_cwd(raw_path: &str, session_cwd: &Path) -> bool {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return false;
    }
    let Ok(cwd_canon) = std::fs::canonicalize(session_cwd) else {
        return false;
    };
    let cwd_lex = normalize_lexical_path(session_cwd);
    let candidate = if Path::new(trimmed).is_absolute() {
        std::path::PathBuf::from(trimmed)
    } else {
        session_cwd.join(trimmed)
    };
    if candidate.symlink_metadata().is_ok() {
        return std::fs::canonicalize(&candidate).is_ok_and(|canon| canon.starts_with(&cwd_canon));
    }
    let cand_lex = normalize_lexical_path(&candidate);
    if !cand_lex.starts_with(&cwd_lex) && !cand_lex.starts_with(&cwd_canon) {
        return false;
    }
    let mut ancestor = cand_lex.as_path();
    while let Some(parent) = ancestor.parent() {
        if parent.symlink_metadata().is_ok() {
            return std::fs::canonicalize(parent).is_ok_and(|canon| canon.starts_with(&cwd_canon));
        }
        ancestor = parent;
    }
    false
}

fn is_commit_view_digest(segment: &str) -> bool {
    segment.len() == 64 && segment.bytes().all(|b| b.is_ascii_hexdigit())
}

/// Si `session_cwd` se trouve dans `.bridget-commit-views/<64-hex>[/...]`,
/// retourne `(chemin_racine_bridget_commit_views, view_key)`.
fn commit_view_root_and_key(session_cwd: &Path) -> Option<(std::path::PathBuf, String)> {
    let cwd_lex = normalize_lexical_path(session_cwd);
    let mut prefix = std::path::PathBuf::new();
    let mut iter = cwd_lex.components();
    while let Some(comp) = iter.next() {
        prefix.push(comp.as_os_str());
        if comp.as_os_str() == ".bridget-commit-views" {
            let next = iter.next()?;
            let view_key = next.as_os_str().to_str()?;
            if is_commit_view_digest(view_key) {
                return Some((prefix, view_key.to_string()));
            }
            return None;
        }
    }
    None
}

fn looks_like_commit_view_key_typo(candidate: &str, actual_key: &str) -> bool {
    if candidate == actual_key
        || candidate.len() < 16
        || !candidate.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return false;
    }
    let common_prefix = candidate
        .bytes()
        .zip(actual_key.bytes())
        .take_while(|(a, b)| a.eq_ignore_ascii_case(b))
        .count();
    let common_suffix = candidate
        .bytes()
        .rev()
        .zip(actual_key.bytes().rev())
        .take_while(|(a, b)| a.eq_ignore_ascii_case(b))
        .count();
    let min_match = if candidate.len() == 64 { 8 } else { 6 };
    common_prefix >= min_match || common_suffix >= min_match
}

fn looks_like_project_and_view_splice(
    candidate: &str,
    project_dir: &str,
    actual_key: &str,
) -> bool {
    if candidate == project_dir || candidate == actual_key || candidate.len() < 20 {
        return false;
    }
    let common_prefix = candidate
        .bytes()
        .zip(project_dir.bytes())
        .take_while(|(a, b)| a.eq_ignore_ascii_case(b))
        .count();
    let common_suffix = candidate
        .bytes()
        .rev()
        .zip(actual_key.bytes().rev())
        .take_while(|(a, b)| a.eq_ignore_ascii_case(b))
        .count();
    common_prefix >= 8 && common_suffix >= 8
}

/// En posture `discovery` dans une vue `commit_view`, lorsqu'un modèle recopie
/// mal l'empreinte SHA-256 de 64 caractères du dossier courant dans `read_file`
/// (par exemple en bégayant une tranche du hash, ou en collant le préfixe du
/// `project_id` et la fin du hash de vue sans `/.bridget-commit-views/`), le
/// chemin sort lexicalement de `cwd` mais pointe vers un dossier inexistant.
/// Laisser passer cette lecture seule sur un dossier inexistant évite que
/// l'adaptateur ACP n'interrompe brutalement tout le tour sur `reject_once` :
/// l'outil renvoie ENOENT et le modèle corrige son chemin dans le même tour.
/// Invariant sécurité : aucun dossier, fichier ou lien symbolique existant hors
/// `cwd` n'est jamais autorisé (`symlink_metadata().is_err()` obligatoire).
fn path_is_nonexistent_commit_view_hash_typo(raw_path: &str, session_cwd: &Path) -> bool {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return false;
    }
    let Some((views_root_lex, actual_key)) = commit_view_root_and_key(session_cwd) else {
        return false;
    };
    let Ok(views_root_canon) = std::fs::canonicalize(&views_root_lex) else {
        return false;
    };
    let candidate = if Path::new(trimmed).is_absolute() {
        std::path::PathBuf::from(trimmed)
    } else {
        session_cwd.join(trimmed)
    };
    let cand_lex = normalize_lexical_path(&candidate);
    if let Ok(rel) = cand_lex
        .strip_prefix(&views_root_lex)
        .or_else(|_| cand_lex.strip_prefix(&views_root_canon))
    {
        let Some(std::path::Component::Normal(first)) = rel.components().next() else {
            return false;
        };
        let Some(cand_view_dir) = first.to_str() else {
            return false;
        };
        if !looks_like_commit_view_key_typo(cand_view_dir, &actual_key) {
            return false;
        }
        return views_root_canon
            .join(cand_view_dir)
            .symlink_metadata()
            .is_err();
    }

    // Cas réel (Gemini/Carbon sur commit_view) : collage du préfixe `project_id` et du suffixe
    // du hash de vue sous `<projects_root>/<auto-...+hash_suffix>/...` sans `.bridget-commit-views`.
    let Some(project_root_lex) = views_root_lex.parent() else {
        return false;
    };
    let Some(project_dir_name) = project_root_lex.file_name().and_then(|s| s.to_str()) else {
        return false;
    };
    let Some(projects_root_lex) = project_root_lex.parent() else {
        return false;
    };
    let Ok(projects_root_canon) = std::fs::canonicalize(projects_root_lex) else {
        return false;
    };
    let rel_proj = cand_lex
        .strip_prefix(projects_root_lex)
        .or_else(|_| cand_lex.strip_prefix(&projects_root_canon));
    let Ok(rel_proj) = rel_proj else {
        return false;
    };
    let Some(std::path::Component::Normal(first)) = rel_proj.components().next() else {
        return false;
    };
    let Some(cand_proj_dir) = first.to_str() else {
        return false;
    };
    if !looks_like_project_and_view_splice(cand_proj_dir, project_dir_name, &actual_key) {
        return false;
    }
    projects_root_canon
        .join(cand_proj_dir)
        .symlink_metadata()
        .is_err()
}

/// En posture `discovery` (`permissions == "deny"`), autorise une demande de
/// permission ACP strictement en lecture seule dont tous les chemins ciblés
/// restent à l'intérieur du dossier de travail (`cwd` / `commit_view`), y compris
/// lorsque l'adaptateur (ex. Antigravity) exprime le chemin via `../<nom_vue>/...`,
/// ou lorsqu'un modèle recopie mal le hash SHA-256 de sa propre vue `commit_view`
/// vers un dossier inexistant (pour obtenir ENOENT au lieu d'un arrêt brutal du tour).
/// Tout chemin existant hors vue, lien symbolique sortant, écriture ou commande shell reste refusé.
fn is_discovery_allowed_workspace_read(value: &Value, session_cwd: Option<&Path>) -> bool {
    let Some(cwd) = session_cwd else {
        return false;
    };
    let Some(tool_call) = value.pointer("/params/toolCall") else {
        return false;
    };
    let kind = tool_call.get("kind").and_then(Value::as_str);
    let title = tool_call
        .get("title")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    // Liste blanche stricte (Opus D1) : en posture `discovery`, seuls les appels explicitement
    // typés en lecture/recherche (`read` / `search`), ou sans `kind` avec un titre de lecture
    // de fichier non ambigu (`File ...` / `Read ...` / `View ...` / `Search ...` / `List ...`),
    // peuvent être autorisés. Tout autre `kind` (`other`, `fetch`, `execute`, `edit`, etc.)
    // est refusé par défaut (les outils MCP Bridget en lecture seule passent par leur propre
    // liste blanche dédiée `is_discovery_allowed_bridget_mcp_tool`).
    let kind_allowed = match kind {
        Some("read" | "search") => true,
        Some(_) => false,
        None => ["File ", "Read ", "View ", "Search ", "List "]
            .iter()
            .any(|prefix| title.starts_with(prefix)),
    };
    if !kind_allowed {
        return false;
    }
    if [
        "Run ", "Edit ", "Write ", "Delete ", "Remove ", "Bash", "Shell", "Command",
    ]
    .iter()
    .any(|prefix| title.starts_with(prefix))
    {
        return false;
    }
    if let Some(input_obj) = tool_call.get("rawInput").and_then(Value::as_object) {
        const MUTATING_KEYS: &[&str] = &[
            "command",
            "CommandLine",
            "content",
            "CodeContent",
            "ReplacementContent",
            "ReplacementChunks",
            "new_str",
            "new_string",
            "old_str",
            "old_string",
            "old_text",
            "new_text",
            "file_text",
            "text",
            "new_content",
            "body",
            "data",
            "edits",
            "patch",
            "diff",
            "TargetContent",
            "overwrite",
            "append",
            "create",
            "delete",
            "remove",
            "rename",
            "destination",
            "dst",
        ];
        if MUTATING_KEYS.iter().any(|key| input_obj.contains_key(*key)) {
            return false;
        }
    }

    let mut paths: Vec<&str> = Vec::new();
    if let Some(rest) = title.strip_prefix("File ") {
        let p = rest.trim();
        if !p.is_empty() {
            paths.push(p);
        }
    }
    if let Some(locations) = tool_call.get("locations").and_then(Value::as_array) {
        for loc in locations {
            if let Some(p) = loc.get("path").and_then(Value::as_str).map(str::trim)
                && !p.is_empty()
            {
                paths.push(p);
            }
        }
    }
    if matches!(kind, Some("read" | "search"))
        && let Some(input_obj) = tool_call.get("rawInput").and_then(Value::as_object)
    {
        for key in [
            "path",
            "Path",
            "file_path",
            "AbsolutePath",
            "TargetFile",
            "DirectoryPath",
            "SearchPath",
        ] {
            if let Some(p) = input_obj.get(key).and_then(Value::as_str).map(str::trim)
                && !p.is_empty()
            {
                paths.push(p);
            }
        }
    }
    if paths.is_empty() {
        return false;
    }
    paths.into_iter().all(|p| {
        path_is_strictly_inside_cwd(p, cwd) || path_is_nonexistent_commit_view_hash_typo(p, cwd)
    })
}

#[cfg_attr(not(test), allow(dead_code))]
fn permission_response(
    value: &Value,
    permissions: &str,
    cancelled: bool,
) -> Option<(Value, Value)> {
    permission_response_in_cwd(value, permissions, cancelled, None)
}

fn permission_response_in_cwd(
    value: &Value,
    permissions: &str,
    cancelled: bool,
    session_cwd: Option<&Path>,
) -> Option<(Value, Value)> {
    let id = value.get("id")?;
    let options = value.pointer("/params/options")?.as_array()?;
    let offered_options = options
        .iter()
        .filter_map(|option| {
            Some(json!({
                "optionId": option.get("optionId")?.as_str()?,
                "kind": option.get("kind")?.as_str()?,
            }))
        })
        .collect::<Vec<_>>();
    let tool = value
        .pointer("/params/toolCall/title")
        .or_else(|| value.pointer("/params/toolCall/name"))
        .and_then(Value::as_str)
        .unwrap_or("inconnu");
    if cancelled {
        let outcome = json!({ "outcome": "cancelled" });
        return Some((
            json!({ "jsonrpc": "2.0", "id": id, "result": { "outcome": outcome } }),
            json!({ "tool": tool, "options": offered_options, "decision": outcome }),
        ));
    }
    let accepted_kinds = if permissions == "allow"
        || is_discovery_allowed_bridget_mcp_tool(value)
        || is_discovery_allowed_workspace_read(value, session_cwd)
    {
        ["allow_once", "allow_always"]
    } else {
        ["reject_once", "reject_always"]
    };
    let option = options.iter().find(|option| {
        option
            .get("kind")
            .and_then(Value::as_str)
            .is_some_and(|kind| accepted_kinds.contains(&kind))
            && option.get("optionId").and_then(Value::as_str).is_some()
    });
    match option
        .and_then(|option| option.get("optionId"))
        .and_then(Value::as_str)
    {
        Some(option_id) => {
            let outcome = json!({ "outcome": "selected", "optionId": option_id });
            Some((
                json!({ "jsonrpc": "2.0", "id": id, "result": { "outcome": outcome } }),
                json!({ "tool": tool, "options": offered_options, "decision": { "outcome": "selected", "option_id": option_id } }),
            ))
        }
        None => {
            let outcome = json!({ "outcome": "cancelled" });
            Some((
                json!({ "jsonrpc": "2.0", "id": id, "result": { "outcome": outcome } }),
                json!({ "tool": tool, "options": offered_options, "decision": { "outcome": "cancelled" } }),
            ))
        }
    }
}

/// Texte d'un plan Cursor (`cursor/create_plan`) : `plan` en chaîne ou en objet.
fn cursor_plan_text(value: &Value) -> Option<String> {
    let params = value.get("params")?;
    let plan = params
        .get("plan")
        .and_then(|plan| {
            plan.as_str()
                .or_else(|| plan.get("content").and_then(Value::as_str))
                .or_else(|| plan.get("text").and_then(Value::as_str))
        })
        .or_else(|| params.get("content").and_then(Value::as_str))?
        .trim();
    (!plan.is_empty()).then(|| plan.to_string())
}

fn method_not_found_response(value: &Value, method: &str) -> Option<Value> {
    let id = value.get("id")?;
    Some(json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": { "code": -32601, "message": format!("méthode ACP inconnue: {method}") }
    }))
}

pub fn prompt_for(message: &BridgetMessage) -> String {
    prompt_for_with_private_instructions(message, None)
}

fn prompt_for_with_private_instructions(
    message: &BridgetMessage,
    instructions: Option<&str>,
) -> String {
    let response = if message.reply {
        "Le wrapper relaie automatiquement ta réponse finale à l'expéditeur avec in_reply_to=id. Réponds avec le résultat utile ; ne double pas cette réponse par un envoi d'outil."
    } else {
        bridget_core::envelope::no_reply_notice(message)
    };
    let mut metadata = json!({"id": message.id, "from": message.from, "to": message.to,
        "reply": message.reply, "in_reply_to": message.in_reply_to});
    if let Some(origin) = &message.delegated_origin {
        metadata["delegated_origin"] = json!(origin);
        metadata["sender_label"] = json!(message.sender_label());
    }
    let prompt = format!(
        "[message Bridget de {} — réponse attendue : {}]\n[Métadonnées : {}]\n{response}\n\n{}",
        message.sender_label(),
        if message.reply { "oui" } else { "non" },
        metadata,
        message.body
    );
    let Some(instructions) = instructions
        .map(str::trim)
        .filter(|value| !value.is_empty())
    else {
        return prompt;
    };
    format!("[Instructions individuelles Bridget]\n{instructions}\n\n{prompt}")
}

fn prompt_for_acp_turn(
    message: &BridgetMessage,
    instructions: Option<&str>,
    permissions: &str,
) -> String {
    let base = prompt_for_with_private_instructions(message, instructions);
    if permissions == "allow" {
        return base;
    }
    format!(
        "[Contraintes ACP actives : toute demande de permission (commande shell, lecture ou écriture hors dossier courant) est refusée et interrompt immédiatement le tour sans réponse, sauf les outils Bridget en lecture seule (dont bridget_read_commit_file). Utilise uniquement les outils de lecture/recherche intégrés dans le dossier courant (en recopiant exactement le chemin du dossier courant sans altérer son empreinte) et ces outils Bridget en lecture seule, sans commande shell.]\n\n{base}"
    )
}

#[cfg(test)]
#[path = "acp_tests.rs"]
mod tests;
