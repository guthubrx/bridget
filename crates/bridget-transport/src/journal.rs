//! Journal JSONL versionné des sessions ACP.

use crate::acp::{AcpEvent, AcpEventQueue};
use crate::fsutil::create_private_dir;
use crate::poison::RecoverPoison;
use crate::protocol::AttachWindow;
use serde::Serialize;
use serde_json::Value;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, mpsc};
use std::thread;
#[cfg(any(test, feature = "test-support"))]
use std::time::{Duration, Instant};
use std::time::{SystemTime, UNIX_EPOCH};

#[cfg(feature = "test-support")]
use std::collections::HashMap;
#[cfg(feature = "test-support")]
use std::sync::{OnceLock, Weak};

#[cfg(feature = "test-support")]
type AppendSamples = Arc<Mutex<Vec<AppendLatencySample>>>;
#[cfg(feature = "test-support")]
type AppendProbeRegistry = Mutex<HashMap<PathBuf, AppendProbeRegistration>>;
#[cfg(feature = "test-support")]
struct AppendProbeRegistration {
    samples: Weak<Mutex<Vec<AppendLatencySample>>>,
    all_events: bool,
}

/// Signal minimal vers un adaptateur lorsque le journal append-only devient
/// non fiable. Le journal reste indépendant du protocole fournisseur.
pub type JournalFailureSink = Arc<dyn Fn(String) + Send + Sync>;

/// Observation post-flush limitée aux bancs d'intégration. `completed_at` est
/// pris immédiatement après l'écriture complète de la ligne JSONL.
#[cfg(feature = "test-support")]
#[derive(Debug, Clone, Copy)]
pub struct AppendLatencySample {
    pub seq: u64,
    pub completed_at: Instant,
    pub elapsed: Duration,
}

const WRITER_QUEUE_CAPACITY: usize = 256;
const MAX_INCREMENTAL_LINE_BYTES: usize = 4 * 1024 * 1024;
const LIVE_FEED_CAPACITY_BYTES: usize = 4 * 1024 * 1024;
pub(crate) const TURN_FAILED_KIND: &str = "turn_failed";

/// Marque une erreur comme borne de fin sans déduire sa nature de `reason`.
///
/// Le détail reste libre ; seul ce code fermé est consommable par les outils
/// de pilotage pour décider qu'un tour s'est terminé en échec. Un payload
/// contraire au schéma objet reste volontairement non marqué : le lecteur le
/// classera indéterminé au lieu de faire confiance à une borne mal formée.
pub(crate) fn with_turn_failed_kind(mut payload: Value) -> Value {
    if let Some(object) = payload.as_object_mut() {
        object.insert(
            "terminal_kind".to_string(),
            Value::String(TURN_FAILED_KIND.to_string()),
        );
    }
    payload
}

#[derive(Debug, Serialize)]
pub struct JournalEntry {
    v: u8,
    seq: u64,
    ts: String,
    session_id: String,
    event: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    message_id: Option<String>,
    payload: Value,
}

impl JournalEntry {
    fn new(
        sequence: u64,
        timestamp: &str,
        session_id: &str,
        event: &str,
        message_id: Option<&str>,
        payload: Value,
    ) -> Self {
        Self {
            v: 1,
            seq: sequence,
            ts: timestamp.to_string(),
            session_id: session_id.to_string(),
            event: event.to_string(),
            message_id: message_id.map(str::to_owned),
            payload,
        }
    }
}

enum WriterCommand {
    Entry(JournalEntry),
    SelectSession(String),
    Stop(mpsc::Sender<()>),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JournalLiveEvent {
    pub seq: u64,
    pub bytes: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JournalLiveBatch {
    pub gap: Option<(u64, u64)>,
    pub events: Vec<JournalLiveEvent>,
}

/// Tampon borné des entrées confirmées après leur flush. Le journal reste la
/// source du rejeu ; ce flux évite seulement de relire son fichier en régime
/// live. Une perte par saturation reste observable comme une plage `gap`.
#[derive(Clone)]
pub struct JournalLiveFeed {
    observation_sender: mpsc::SyncSender<crate::protocol::WrapperToDaemon>,
    observation_receiver: Arc<Mutex<mpsc::Receiver<crate::protocol::WrapperToDaemon>>>,
    observation_dropped: Arc<AtomicU64>,
    sender: mpsc::SyncSender<JournalLiveEvent>,
    receiver: Arc<Mutex<mpsc::Receiver<JournalLiveEvent>>>,
    queued_bytes: Arc<AtomicUsize>,
    dropped_through: Arc<AtomicU64>,
    latest_seq: Arc<AtomicU64>,
    sequence_index: JournalSequenceIndex,
    capacity_bytes: usize,
}

impl Default for JournalLiveFeed {
    fn default() -> Self {
        Self::new(LIVE_FEED_CAPACITY_BYTES)
    }
}

impl JournalLiveFeed {
    pub fn new(capacity_bytes: usize) -> Self {
        assert!(
            capacity_bytes > 0,
            "le relais live doit avoir une capacité non nulle"
        );
        let (sender, receiver) = mpsc::sync_channel(WRITER_QUEUE_CAPACITY);
        let (observation_sender, observation_receiver) = mpsc::sync_channel(WRITER_QUEUE_CAPACITY);
        Self {
            observation_sender,
            observation_receiver: Arc::new(Mutex::new(observation_receiver)),
            observation_dropped: Arc::new(AtomicU64::new(0)),
            sender,
            receiver: Arc::new(Mutex::new(receiver)),
            queued_bytes: Arc::new(AtomicUsize::new(0)),
            dropped_through: Arc::new(AtomicU64::new(0)),
            latest_seq: Arc::new(AtomicU64::new(0)),
            sequence_index: JournalSequenceIndex::default(),
            capacity_bytes,
        }
    }

    fn publish(&self, event: JournalLiveEvent) {
        self.latest_seq.fetch_max(event.seq, Ordering::SeqCst);
        let length = event.bytes.len();
        let reserved = self
            .queued_bytes
            .fetch_update(Ordering::SeqCst, Ordering::SeqCst, |queued| {
                queued
                    .checked_add(length)
                    .filter(|total| *total <= self.capacity_bytes)
            })
            .is_ok();
        if !reserved {
            self.dropped_through.fetch_max(event.seq, Ordering::SeqCst);
            return;
        }
        if self.sender.try_send(event).is_err() {
            self.queued_bytes.fetch_sub(length, Ordering::SeqCst);
            self.dropped_through
                .fetch_max(self.latest_seq.load(Ordering::SeqCst), Ordering::SeqCst);
        }
    }

    pub fn sequence_index(&self) -> JournalSequenceIndex {
        self.sequence_index.clone()
    }

    pub fn latest_seq(&self) -> Option<u64> {
        let latest = self.latest_seq.load(Ordering::SeqCst);
        (latest > 0).then_some(latest)
    }

    /// Flux indépendant d'attach : seuls les petits faits structurés y passent.
    /// O(n), n<=256 ; la source n'attend jamais un consommateur.
    pub fn take_observations(&self) -> (Vec<crate::protocol::WrapperToDaemon>, u64) {
        let receiver = self.observation_receiver.lock().recover_poison();
        (
            receiver.try_iter().take(WRITER_QUEUE_CAPACITY).collect(),
            self.observation_dropped.swap(0, Ordering::Relaxed),
        )
    }

    pub fn after(&self, cursor: Option<u64>) -> JournalLiveBatch {
        let receiver = self.receiver.lock().recover_poison();
        let expected = cursor.map_or(1, |seq| seq.saturating_add(1));
        let dropped = self.dropped_through.load(Ordering::SeqCst);
        let gap = (dropped >= expected).then_some((expected, dropped));
        let mut events = Vec::new();
        while let Ok(event) = receiver.try_recv() {
            self.queued_bytes
                .fetch_sub(event.bytes.len(), Ordering::SeqCst);
            if cursor.is_none_or(|seq| event.seq > seq) {
                events.push(event);
            }
        }
        JournalLiveBatch { gap, events }
    }
}

/// Propriétaire unique des E/S du journal. Les threads ACP n'y déposent que
/// des événements, afin qu'un disque lent ne bloque jamais stdout ou un tour.
#[derive(Clone)]
pub struct JournalWriter {
    sender: mpsc::SyncSender<WriterCommand>,
    failure: Arc<Mutex<Option<String>>>,
    handle: Arc<Mutex<Option<thread::JoinHandle<()>>>>,
    #[cfg(test)]
    append_latencies: Arc<Mutex<Vec<Duration>>>,
}

#[cfg(feature = "test-support")]
fn append_probes() -> &'static AppendProbeRegistry {
    static PROBES: OnceLock<AppendProbeRegistry> = OnceLock::new();
    PROBES.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Sonde de test ciblée par racine de journal. Elle n'existe pas dans les
/// builds de production et n'intercepte donc aucun autre journal concurrent.
#[cfg(feature = "test-support")]
pub struct AppendLatencyProbe {
    root: PathBuf,
    samples: AppendSamples,
}

#[cfg(feature = "test-support")]
impl AppendLatencyProbe {
    pub fn install(root: impl AsRef<Path>) -> Self {
        Self::install_with_scope(root, false)
    }

    /// Recette 089 : chaque fragment complet a sa borne post-append, sans
    /// modifier l'échantillonnage historique turn_start/turn_end de SC-005.
    pub fn install_all_events(root: impl AsRef<Path>) -> Self {
        Self::install_with_scope(root, true)
    }

    fn install_with_scope(root: impl AsRef<Path>, all_events: bool) -> Self {
        let root = root.as_ref().to_path_buf();
        let samples = Arc::new(Mutex::new(Vec::new()));
        append_probes().lock().recover_poison().insert(
            root.clone(),
            AppendProbeRegistration {
                samples: Arc::downgrade(&samples),
                all_events,
            },
        );
        Self { root, samples }
    }

    pub fn sample_count(&self) -> usize {
        self.samples.lock().recover_poison().len()
    }

    pub fn take(&self) -> Vec<Duration> {
        std::mem::take(&mut *self.samples.lock().recover_poison())
            .into_iter()
            .map(|sample| sample.elapsed)
            .collect()
    }

    /// Prélève les observations complètes, dont la borne temporelle après le
    /// flush, pour corréler append et rendu dans les bancs attach.
    pub fn take_samples(&self) -> Vec<AppendLatencySample> {
        std::mem::take(&mut *self.samples.lock().recover_poison())
    }
}

#[cfg(feature = "test-support")]
impl Drop for AppendLatencyProbe {
    fn drop(&mut self) {
        let mut probes = append_probes().lock().recover_poison();
        if probes
            .get(&self.root)
            .and_then(|registration| registration.samples.upgrade())
            .is_some_and(|samples| Arc::ptr_eq(&samples, &self.samples))
        {
            probes.remove(&self.root);
        }
    }
}

impl JournalWriter {
    pub fn start(
        root: impl AsRef<Path>,
        agent: &str,
        session_id: &str,
        events: Arc<Mutex<AcpEventQueue>>,
    ) -> std::io::Result<Self> {
        Self::start_with_live_feed(root, agent, session_id, events, None)
    }

    pub fn start_with_live_feed(
        root: impl AsRef<Path>,
        agent: &str,
        session_id: &str,
        events: Arc<Mutex<AcpEventQueue>>,
        live_feed: Option<JournalLiveFeed>,
    ) -> std::io::Result<Self> {
        let failure_events = events.clone();
        Self::start_with_live_feed_and_failure(
            root,
            agent,
            session_id,
            Arc::new(move |detail| {
                failure_events
                    .lock()
                    .recover_poison()
                    .push_back(AcpEvent::JournalFailed { detail });
            }),
            live_feed,
        )
    }

    /// Variante neutre pour les pilotes gérés qui ne parlent pas ACP.
    pub fn start_with_live_feed_and_failure(
        root: impl AsRef<Path>,
        agent: &str,
        session_id: &str,
        on_failure: JournalFailureSink,
        live_feed: Option<JournalLiveFeed>,
    ) -> std::io::Result<Self> {
        let root = root.as_ref();
        let mut journal = SessionJournal::with_index(
            root,
            agent,
            session_id,
            live_feed.as_ref().map(JournalLiveFeed::sequence_index),
        )?;
        let (sender, receiver) = mpsc::sync_channel(WRITER_QUEUE_CAPACITY);
        let failure = Arc::new(Mutex::new(None));
        let thread_failure = failure.clone();
        #[cfg(test)]
        let append_latencies = Arc::new(Mutex::new(Vec::new()));
        #[cfg(test)]
        let thread_append_latencies = append_latencies.clone();
        #[cfg(feature = "test-support")]
        let thread_probe =
            append_probes()
                .lock()
                .recover_poison()
                .get(root)
                .and_then(|registration| {
                    registration
                        .samples
                        .upgrade()
                        .map(|samples| (samples, registration.all_events))
                });
        let handle = thread::spawn(move || {
            while let Ok(command) = receiver.recv() {
                match command {
                    WriterCommand::SelectSession(id) => journal.session_id = id,
                    WriterCommand::Entry(entry) => {
                        let observation = observation_metadata(&entry);
                        #[cfg(any(test, feature = "test-support"))]
                        let started = Instant::now();
                        #[cfg(feature = "test-support")]
                        let is_turn_boundary =
                            matches!(entry.event.as_str(), "turn_start" | "turn_end");
                        let live_event = match journal.append_entry(entry) {
                            Ok(event) => event,
                            Err(error) => {
                                let detail = format!("écriture du journal ACP impossible: {error}");
                                *thread_failure.lock().recover_poison() = Some(detail.clone());
                                on_failure(detail);
                                break;
                            }
                        };
                        #[cfg(any(test, feature = "test-support"))]
                        let append_elapsed = started.elapsed();
                        #[cfg(feature = "test-support")]
                        let completed_at = Instant::now();
                        #[cfg(feature = "test-support")]
                        let sequence = live_event.seq;
                        if let Some(feed) = &live_feed {
                            if let Some((event, file)) = observation
                                && feed
                                    .observation_sender
                                    .try_send(crate::protocol::WrapperToDaemon::ObservedActivity {
                                        seq: live_event.seq,
                                        event,
                                        file,
                                    })
                                    .is_err()
                            {
                                feed.observation_dropped.fetch_add(1, Ordering::Relaxed);
                            }
                            feed.publish(live_event);
                        }
                        #[cfg(test)]
                        thread_append_latencies
                            .lock()
                            .recover_poison()
                            .push(append_elapsed);
                        #[cfg(feature = "test-support")]
                        if let Some((samples, all_events)) = &thread_probe
                            && (is_turn_boundary || *all_events)
                        {
                            samples.lock().recover_poison().push(AppendLatencySample {
                                seq: sequence,
                                completed_at,
                                elapsed: append_elapsed,
                            });
                        }
                    }
                    WriterCommand::Stop(done) => {
                        let _ = done.send(());
                        break;
                    }
                }
            }
        });
        Ok(Self {
            sender,
            failure,
            handle: Arc::new(Mutex::new(Some(handle))),
            #[cfg(test)]
            append_latencies,
        })
    }

    pub fn enqueue(
        &self,
        event: &str,
        message_id: Option<&str>,
        payload: Value,
    ) -> Result<(), String> {
        // Contrat d'écriture : un kind d'update hors vocabulaire est refusé ici,
        // point unique traversé par ACP, Claude et Codex — jamais silencieux.
        crate::act_kind::validate_journal_write(event, &payload)?;
        if let Some(error) = self.failure.lock().recover_poison().clone() {
            return Err(error);
        }
        let (_, timestamp) = now_date_and_timestamp();
        let entry = JournalEntry::new(0, &timestamp, "", event, message_id, payload);
        self.send_command(WriterCommand::Entry(entry))
    }

    // Même file que les entrées : les événements déjà reçus gardent leur
    // fil, sans rouvrir le fichier ni réinitialiser la séquence de l'agent.
    pub(crate) fn select_session(&self, id: &str) -> Result<(), String> {
        self.send_command(WriterCommand::SelectSession(id.to_owned()))
    }

    fn send_command(&self, command: WriterCommand) -> Result<(), String> {
        self.sender.try_send(command).map_err(|error| match error {
            mpsc::TrySendError::Full(_) => "journal ACP saturé".to_string(),
            mpsc::TrySendError::Disconnected(_) => self
                .failure
                .lock()
                .recover_poison()
                .clone()
                .unwrap_or_else(|| "journal ACP arrêté".to_string()),
        })
    }

    pub fn stop(&self) {
        let Some(handle) = self.handle.lock().recover_poison().take() else {
            return;
        };
        let (done_sender, done_receiver) = mpsc::channel();
        if self.sender.send(WriterCommand::Stop(done_sender)).is_ok() {
            let _ = done_receiver.recv();
        }
        let _ = handle.join();
    }

    #[cfg(test)]
    pub(crate) fn saturated_for_test() -> Self {
        let (sender, receiver) = mpsc::sync_channel(0);
        // Le récepteur reste volontairement vivant mais ne lit jamais :
        // try_send doit donc échouer immédiatement avec Full.
        std::mem::forget(receiver);
        Self {
            sender,
            failure: Arc::new(Mutex::new(None)),
            handle: Arc::new(Mutex::new(None)),
            append_latencies: Arc::new(Mutex::new(Vec::new())),
        }
    }

    #[cfg(test)]
    pub(crate) fn take_append_latencies(&self) -> Vec<Duration> {
        std::mem::take(&mut *self.append_latencies.lock().recover_poison())
    }
}

fn observation_metadata(
    entry: &JournalEntry,
) -> Option<(crate::protocol::ObservationKind, Option<String>)> {
    use crate::protocol::ObservationKind;
    // Les tours provoqués par nos notifications ne créent pas d'autres
    // observations. La corrélation réutilise l'id du message, pas son texte.
    if entry
        .message_id
        .as_deref()
        .is_some_and(|id| id.starts_with("bridget-observation:"))
    {
        return None;
    }
    // Les adaptateurs natifs/T3 sans corrélation avec le message déclencheur
    // n'exposent pas cette observation : leur simple état idle est ambigu.
    if entry.event == "turn_end" && entry.payload.get("stop_reason").is_some() {
        return Some((ObservationKind::TurnEnded, None));
    }
    if entry.event == "permission"
        || (entry.event == "update"
            && entry.payload.get("kind").and_then(Value::as_str) == Some("approval"))
    {
        return Some((ObservationKind::PermissionRequired, None));
    }
    if entry.event == "update"
        && entry
            .payload
            .get("write_confirmed")
            .and_then(Value::as_bool)
            == Some(true)
        && entry.payload.get("kind").and_then(Value::as_str) == Some("file")
    {
        let path = entry.payload.get("text")?.as_str()?;
        if Path::new(path).is_absolute()
            && path.len() <= 4096
            && !path.chars().any(char::is_control)
        {
            return Some((ObservationKind::FileWritten, Some(path.into())));
        }
    }
    None
}

/// Métadonnée commune à Claude, Codex et ACP, uniquement après succès outil.
/// O(longueur chemin), sans lecture du fichier ni exposition de son contenu.
pub fn confirmed_write_payload(path: &str, cwd: &Path) -> Option<Value> {
    if path.is_empty() || path.len() > 4096 || path.chars().any(char::is_control) {
        return None;
    }
    let absolute = if Path::new(path).is_absolute() {
        PathBuf::from(path)
    } else {
        cwd.join(path)
    };
    let absolute = absolute.to_str()?;
    if !Path::new(absolute).is_absolute() || absolute.len() > 4096 {
        return None;
    }
    Some(serde_json::json!({"kind":"file","text":absolute,"write_confirmed":true}))
}

/// Ne reconnaît que des outils écrivains connus ; jamais de parsing shell.
pub fn tool_write_path<'a>(name: &str, input: &'a Value) -> Option<&'a str> {
    if !matches!(
        name,
        "Write" | "Edit" | "MultiEdit" | "NotebookEdit" | "write_file" | "replace"
    ) {
        return None;
    }
    input
        .get("file_path")
        .or_else(|| input.get("path"))
        .or_else(|| input.get("notebook_path"))?
        .as_str()
        .filter(|p| !p.is_empty() && p.len() <= 4096 && !p.chars().any(char::is_control))
}

pub struct SessionJournal {
    directory: PathBuf,
    session_id: String,
    next_seq: u64,
    open_file: Option<(String, File)>,
    sequence_index: Option<JournalSequenceIndex>,
}

impl SessionJournal {
    pub fn new(root: impl AsRef<Path>, agent: &str, session_id: &str) -> std::io::Result<Self> {
        Self::with_index(root.as_ref(), agent, session_id, None)
    }

    fn with_index(
        root: &Path,
        agent: &str,
        session_id: &str,
        sequence_index: Option<JournalSequenceIndex>,
    ) -> std::io::Result<Self> {
        create_private_dir(root)?;
        let directory = root.join(agent);
        create_private_dir(&directory)?;
        Ok(Self {
            next_seq: last_sequence(&directory, sequence_index.as_ref()).saturating_add(1),
            sequence_index,
            directory,
            session_id: session_id.to_string(),
            open_file: None,
        })
    }

    pub fn append(
        &mut self,
        event: &str,
        message_id: Option<&str>,
        payload: Value,
    ) -> std::io::Result<u64> {
        let (date, timestamp) = now_date_and_timestamp();
        self.append_at(&date, &timestamp, event, message_id, payload)
    }

    pub fn append_at(
        &mut self,
        date: &str,
        timestamp: &str,
        event: &str,
        message_id: Option<&str>,
        payload: Value,
    ) -> std::io::Result<u64> {
        crate::act_kind::validate_journal_write(event, &payload)
            .map_err(|detail| std::io::Error::new(std::io::ErrorKind::InvalidInput, detail))?;
        let sequence = self.next_seq;
        let entry = JournalEntry::new(
            sequence,
            timestamp,
            &self.session_id,
            event,
            message_id,
            payload,
        );
        self.append_entry_at(date, entry)?;
        self.next_seq = sequence.saturating_add(1);
        Ok(sequence)
    }

    /// Chemin test-only qui pose une entrée **sans** passer par `enqueue` /
    /// `append_at` — simule un futur `WriterCommand::Entry` rendu accessible.
    #[cfg(test)]
    pub(crate) fn append_entry_bypassing_public_guards_for_test(
        &mut self,
        event: &str,
        message_id: Option<&str>,
        payload: Value,
    ) -> std::io::Result<JournalLiveEvent> {
        let (_, timestamp) = now_date_and_timestamp();
        let entry = JournalEntry::new(0, &timestamp, "", event, message_id, payload);
        self.append_entry(entry)
    }

    fn append_entry(&mut self, mut entry: JournalEntry) -> std::io::Result<JournalLiveEvent> {
        // Dette 1 — défense en profondeur : le thread writer n'a que ce point
        // avant le disque. enqueue filtre déjà, mais WriterCommand::Entry est
        // aujourd'hui privé ; un lot qui l'exposerait ouvrirait le trou sans
        // qu'aucun test enqueue ne bronche (motif
        // validation-sur-le-chemin-officiel-ne-protege-rien).
        crate::act_kind::validate_journal_write(&entry.event, &entry.payload)
            .map_err(|detail| std::io::Error::new(std::io::ErrorKind::InvalidInput, detail))?;
        let (date, timestamp) = now_date_and_timestamp();
        entry.seq = self.next_seq;
        entry.ts = timestamp;
        entry.session_id.clone_from(&self.session_id);
        let seq = entry.seq;
        let bytes = self.append_entry_at(&date, entry)?;
        self.next_seq = self.next_seq.saturating_add(1);
        Ok(JournalLiveEvent { seq, bytes })
    }

    fn append_entry_at(&mut self, date: &str, entry: JournalEntry) -> std::io::Result<Vec<u8>> {
        let bytes = serde_json::to_vec(&entry)?;
        let mut opened_version = None;
        if self
            .open_file
            .as_ref()
            .is_none_or(|(open_date, _)| open_date != date)
        {
            let path = self.directory.join(format!("{date}.jsonl"));
            isolate_partial_tail(&path)?;
            let file = OpenOptions::new()
                .create(true)
                .append(true)
                .mode(0o600)
                .custom_flags(libc::O_NOFOLLOW)
                .open(&path)?;
            opened_version = self
                .sequence_index
                .as_ref()
                .and_then(|_| file.metadata().ok());
            file.set_permissions(fs::Permissions::from_mode(0o600))?;
            self.open_file = Some((date.to_string(), file));
        }
        let file = &mut self.open_file.as_mut().expect("fichier journal ouvert").1;
        let before = opened_version.or_else(|| {
            self.sequence_index
                .as_ref()
                .and_then(|_| file.metadata().ok())
        });
        file.write_all(&bytes)?;
        file.write_all(b"\n")?;
        file.flush()?;
        if let (Some(index), Some(before)) = (&self.sequence_index, before)
            && let Ok(after) = file.metadata()
        {
            index.appended(
                &self.directory.join(format!("{date}.jsonl")),
                JournalVersion::new(&before),
                JournalVersion::new(&after),
                entry.seq,
                bytes.len(),
            );
        }
        Ok(bytes)
    }
}

pub fn valid_events(path: &Path) -> Vec<Value> {
    fs::read_to_string(path)
        .ok()
        .into_iter()
        .flat_map(|content| content.lines().map(str::to_owned).collect::<Vec<_>>())
        .filter_map(|line| serde_json::from_str::<Value>(&line).ok())
        .filter(|value| value.get("v").and_then(Value::as_u64) == Some(1))
        .collect()
}

/// Une ligne v1 lisible, accompagnée de sa position dans le fichier source.
#[derive(Debug, Clone, PartialEq)]
pub struct JournalReadEvent {
    pub seq: u64,
    pub offset: u64,
    pub line: u64,
    pub bytes: Vec<u8>,
}

/// Diagnostic non bloquant d'une ligne qui ne peut pas participer au flux.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JournalUnreadableLine {
    pub line: u64,
    pub offset: u64,
}

#[derive(Debug, Clone, PartialEq)]
pub enum JournalReadItem {
    Event(JournalReadEvent),
    Unreadable(JournalUnreadableLine),
    Oversized {
        seq: Option<u64>,
        offset: u64,
        line: u64,
    },
}

/// Identité du fichier réellement ouvert pour une tranche de lecture.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct JournalSourceIdentity {
    pub dev: u64,
    pub ino: u64,
    pub len: u64,
}

impl JournalSourceIdentity {
    pub fn same_file(self, other: Self) -> bool {
        self.dev == other.dev && self.ino == other.ino
    }
}

// Repères privés au relais, sans contenu. Chaque saut ne couvre que des lignes
// v1 complètes, contiguës et ordonnées, strictement antérieures à la demande.
#[derive(Clone, Default)]
pub struct JournalSequenceIndex {
    files: Arc<Mutex<std::collections::BTreeMap<PathBuf, IndexedJournal>>>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct JournalVersion {
    dev: u64,
    ino: u64,
    len: u64,
    modified: (i64, i64),
    changed: (i64, i64),
}

impl JournalVersion {
    fn new(meta: &fs::Metadata) -> Self {
        Self {
            dev: meta.dev(),
            ino: meta.ino(),
            len: meta.len(),
            modified: (meta.mtime(), meta.mtime_nsec()),
            changed: (meta.ctime(), meta.ctime_nsec()),
        }
    }
}

#[derive(Clone, Copy, Default)]
struct SequencePosition {
    seq: u64,
    end: u64,
    lines: u64,
}

struct IndexedJournal {
    version: JournalVersion,
    samples: std::collections::VecDeque<SequencePosition>,
    last: SequencePosition,
}

impl IndexedJournal {
    fn new(version: JournalVersion) -> Self {
        Self {
            version,
            samples: Default::default(),
            last: Default::default(),
        }
    }

    fn extend(&mut self, seq: u64, offset: u64, bytes: usize) {
        if offset != self.last.end || seq <= self.last.seq || bytes > MAX_INCREMENTAL_LINE_BYTES {
            return;
        }
        let end = offset.saturating_add(bytes as u64).saturating_add(1);
        if end > self.version.len {
            return;
        }
        self.last = SequencePosition {
            seq,
            end,
            lines: self.last.lines + 1,
        };
        if end - self.samples.back().map_or(0, |p| p.end) >= 64 * 1024 {
            if self.samples.len() >= 512 {
                self.samples.pop_front();
            }
            self.samples.push_back(self.last);
        }
    }

    fn before(&self, seq: u64) -> Option<SequencePosition> {
        if self.last.seq < seq {
            return Some(self.last);
        }
        let count = self.samples.partition_point(|p| p.seq < seq);
        self.samples.get(count.checked_sub(1)?).copied()
    }
}

impl JournalSequenceIndex {
    fn install(
        files: &mut std::collections::BTreeMap<PathBuf, IndexedJournal>,
        path: &Path,
        file: IndexedJournal,
    ) {
        if files.len() >= 64 && !files.contains_key(path) {
            files.pop_first();
        }
        files.insert(path.to_owned(), file);
    }

    // L'écrivain ne dépend jamais du lecteur. Sur contention ou modification
    // externe, la version devenue obsolète sera ignorée au prochain rejeu.
    fn appended(
        &self,
        path: &Path,
        before: JournalVersion,
        after: JournalVersion,
        seq: u64,
        bytes: usize,
    ) {
        if before.len.checked_add(bytes as u64 + 1) != Some(after.len)
            || before.dev != after.dev
            || before.ino != after.ino
        {
            return;
        }
        let Ok(mut files) = self.files.try_lock() else {
            return;
        };
        if before.len == 0 {
            Self::install(&mut files, path, IndexedJournal::new(before));
        }
        if let Some(file) = files.get_mut(path)
            && file.version == before
        {
            file.version = after;
            file.extend(seq, before.len, bytes);
        }
    }
}

/// Lecteur incrémental : sa mémoire est bornée par une tranche plus la seule
/// ligne finale incomplète. Celle-ci n'est jamais interprétée avant son newline.
pub struct IncrementalJournalReader {
    path: PathBuf,
    next_offset: u64,
    next_line: u64,
    pending_offset: u64,
    pending: Vec<u8>,
    indexed_version: Option<JournalVersion>,
    discarding: Option<(u64, u64, Option<u64>)>,
}

impl IncrementalJournalReader {
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self::from_offset(path, 0)
    }

    /// Crée un lecteur reprenant à un offset d'octet déjà confirmé.
    /// Si le fichier sur disque est plus court que `offset` (rotation ou troncature),
    /// `read_chunk_with_source` repart automatiquement de 0.
    pub fn from_offset(path: impl Into<PathBuf>, offset: u64) -> Self {
        Self {
            path: path.into(),
            next_offset: offset,
            next_line: 1,
            pending_offset: offset,
            pending: Vec::new(),
            indexed_version: None,
            discarding: None,
        }
    }

    pub fn next_offset(&self) -> u64 {
        self.next_offset
    }
    #[cfg(test)]
    fn buffered_len(&self) -> usize {
        self.pending.len()
    }

    /// Lit au plus `max_bytes` octets nouveaux. Une queue partielle est gardée
    /// pour l'appel suivant et ne produit donc jamais un faux événement.
    pub fn read_chunk(&mut self, max_bytes: usize) -> std::io::Result<Vec<JournalReadItem>> {
        self.read_chunk_with_source(max_bytes)
            .map(|(items, _)| items)
    }

    /// Lit une tranche et expose l'identité du descripteur effectivement lu.
    /// L'appelant peut ainsi rejeter une tranche issue d'un inode remplacé sans
    /// jamais la mettre en file.
    pub fn read_chunk_with_source(
        &mut self,
        max_bytes: usize,
    ) -> std::io::Result<(Vec<JournalReadItem>, Option<JournalSourceIdentity>)> {
        self.read_chunk_impl(max_bytes, None)
    }

    /// Saut inclusif au premier repère sûr précédant la séquence sollicitée.
    /// Les événements éventuellement antérieurs restent filtrés par le relais.
    pub fn read_indexed_chunk(
        &mut self,
        index: &JournalSequenceIndex,
        from_seq: Option<u64>,
        max_bytes: usize,
    ) -> std::io::Result<(Vec<JournalReadItem>, Option<JournalSourceIdentity>)> {
        self.read_chunk_impl(max_bytes, Some((index, from_seq)))
    }

    fn read_chunk_impl(
        &mut self,
        max_bytes: usize,
        indexed: Option<(&JournalSequenceIndex, Option<u64>)>,
    ) -> std::io::Result<(Vec<JournalReadItem>, Option<JournalSourceIdentity>)> {
        assert!(max_bytes > 0, "une tranche de journal doit être non nulle");
        let mut options = OpenOptions::new();
        options.read(true);
        if indexed.is_some() {
            options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
        }
        let mut file = match options.open(&self.path) {
            Ok(file) => file,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return Ok((Vec::new(), None));
            }
            Err(error) => return Err(error),
        };
        let metadata = file.metadata()?;
        let version = JournalVersion::new(&metadata);
        let mut learn = true;
        if let Some((index, from_seq)) = indexed {
            if !metadata.is_file() {
                return Err(std::io::Error::other("source de journal non régulière"));
            }
            // Une ligne en attente appartient au fichier précédent. Ne jamais
            // la compléter sur un autre inode, même avant le contrôle du relais.
            if let Some(old) = self.indexed_version {
                if old.dev != version.dev || old.ino != version.ino {
                    *self = Self::new(self.path.clone());
                    return Ok((
                        Vec::new(),
                        Some(JournalSourceIdentity {
                            dev: version.dev,
                            ino: version.ino,
                            len: version.len,
                        }),
                    ));
                }
                learn = old == version || self.pending.is_empty();
            }
            // Contrôler et lire le même descripteur. Un nouveau fichier, même
            // plus long ou de taille identique, n'hérite jamais d'un repère.
            if self.next_offset == 0 {
                let position = index
                    .files
                    .lock()
                    .recover_poison()
                    .get(&self.path)
                    .filter(|f| f.version == version)
                    .and_then(|f| from_seq.and_then(|seq| f.before(seq)));
                if let Some(position) = position {
                    *self = Self::from_offset(self.path.clone(), position.end);
                    self.next_line = position.lines + 1;
                }
            }
            self.indexed_version = Some(version);
        }
        let source = JournalSourceIdentity {
            dev: metadata.dev(),
            ino: metadata.ino(),
            len: metadata.len(),
        };
        if metadata.len() < self.next_offset {
            self.next_offset = 0;
            self.pending_offset = 0;
            self.next_line = 1;
            self.pending.clear();
            self.discarding = None;
        }
        file.seek(SeekFrom::Start(self.next_offset))?;
        let mut chunk = vec![0; max_bytes];
        let count = file.read(&mut chunk)?;
        let stable = if indexed.is_some() {
            let current = fs::symlink_metadata(&self.path)?;
            if !current.is_file() || current.dev() != source.dev || current.ino() != source.ino {
                return Err(std::io::Error::other("source_replaced"));
            }
            if current.len() < self.next_offset.saturating_add(count as u64) {
                return Err(std::io::Error::other("source_truncated"));
            }
            JournalVersion::new(&current) == version
        } else {
            false
        };
        chunk.truncate(count);
        self.next_offset = self.next_offset.saturating_add(count as u64);
        if let Some((_offset, _line, _seq)) = self.discarding {
            if let Some(end) = chunk.iter().position(|byte| *byte == b'\n') {
                self.pending_offset = self
                    .next_offset
                    .saturating_sub(count as u64)
                    .saturating_add((end + 1) as u64);
                self.next_line = self.next_line.saturating_add(1);
                self.discarding = None;
                self.pending.extend_from_slice(&chunk[end + 1..]);
            } else {
                return Ok((Vec::new(), Some(source)));
            }
        } else {
            self.pending.extend_from_slice(&chunk);
        }

        let mut items = Vec::new();
        loop {
            let Some(end) = self.pending.iter().position(|byte| *byte == b'\n') else {
                if self.pending.len() > MAX_INCREMENTAL_LINE_BYTES {
                    let offset = self.pending_offset;
                    let line = self.next_line;
                    let seq = sequence_prefix(&self.pending);
                    items.push(JournalReadItem::Oversized { seq, offset, line });
                    self.pending.clear();
                    self.discarding = Some((offset, line, seq));
                }
                break;
            };
            if end > MAX_INCREMENTAL_LINE_BYTES {
                let offset = self.pending_offset;
                let line = self.next_line;
                let seq = sequence_prefix(&self.pending);
                items.push(JournalReadItem::Oversized { seq, offset, line });
                self.pending.drain(..=end);
                self.pending_offset = self.pending_offset.saturating_add((end + 1) as u64);
                self.next_line = self.next_line.saturating_add(1);
                continue;
            }
            let mut line = self.pending.drain(..=end).collect::<Vec<_>>();
            line.pop();
            let offset = self.pending_offset;
            let line_number = self.next_line;
            self.pending_offset = self.pending_offset.saturating_add((end + 1) as u64);
            self.next_line = self.next_line.saturating_add(1);
            match serde_json::from_slice::<Value>(&line) {
                Ok(value) if value.get("v").and_then(Value::as_u64) == Some(1) => {
                    match value.get("seq").and_then(Value::as_u64) {
                        Some(seq) => items.push(JournalReadItem::Event(JournalReadEvent {
                            seq,
                            offset,
                            line: line_number,
                            bytes: line,
                        })),
                        None => items.push(JournalReadItem::Unreadable(JournalUnreadableLine {
                            line: line_number,
                            offset,
                        })),
                    }
                }
                _ => items.push(JournalReadItem::Unreadable(JournalUnreadableLine {
                    line: line_number,
                    offset,
                })),
            }
        }
        if let Some((index, _)) = indexed
            && learn
            && stable
            && !items.is_empty()
        {
            let mut files = index.files.lock().recover_poison();
            if matches!(items.first(), Some(JournalReadItem::Event(e)) if e.offset == 0)
                && files.get(&self.path).is_none_or(|f| f.version != version)
            {
                JournalSequenceIndex::install(&mut files, &self.path, IndexedJournal::new(version));
            }
            if let Some(positions) = files.get_mut(&self.path)
                && positions.version == version
            {
                for item in &items {
                    if let JournalReadItem::Event(event) = item {
                        positions.extend(event.seq, event.offset, event.bytes.len());
                    }
                }
            }
        }
        Ok((items, Some(source)))
    }
}

fn sequence_prefix(bytes: &[u8]) -> Option<u64> {
    let prefix = &bytes[..bytes.len().min(1024)];
    let marker = b"\"seq\":";
    let start = prefix
        .windows(marker.len())
        .position(|window| window == marker)?
        + marker.len();
    let end = prefix[start..]
        .iter()
        .position(|byte| !byte.is_ascii_digit())
        .unwrap_or(prefix.len() - start);
    std::str::from_utf8(&prefix[start..start + end])
        .ok()?
        .parse()
        .ok()
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum JournalWindowError {
    InvalidDate,
    FutureDate,
    DateOutsideRetention,
}

/// Fenêtre résolue par l'hôte du wrapper. `from_seq` est inclusif.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedJournalWindow {
    pub files: Vec<PathBuf>,
    pub from_seq: Option<u64>,
}

/// Résout `Today` et `Date` dans le calendrier de l'hôte du wrapper, passé
/// explicitement par l'appelant afin de ne jamais emprunter le fuseau du client.
pub fn resolve_window(
    directory: &Path,
    window: &AttachWindow,
    host_today: &str,
) -> Result<ResolvedJournalWindow, JournalWindowError> {
    let mut files = fs::read_dir(directory)
        .ok()
        .into_iter()
        .flatten()
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .filter(|path| {
            path.extension()
                .is_some_and(|extension| extension == "jsonl")
        })
        .collect::<Vec<_>>();
    files.sort();
    match window {
        AttachWindow::Seq(seq) => Ok(ResolvedJournalWindow {
            files,
            from_seq: Some(*seq),
        }),
        AttachWindow::Tail(count) => {
            let count = (*count).max(1);
            let last = last_sequence_in_files(&files);
            let from_seq = if last == 0 {
                0
            } else {
                last.saturating_sub(count.saturating_sub(1))
            };
            Ok(ResolvedJournalWindow {
                files,
                from_seq: Some(from_seq),
            })
        }
        AttachWindow::Today => Ok(ResolvedJournalWindow {
            files: files
                .into_iter()
                .filter(|path| file_date(path) == Some(host_today))
                .collect(),
            from_seq: None,
        }),
        AttachWindow::Date(date) => {
            if !is_date(date) {
                return Err(JournalWindowError::InvalidDate);
            }
            if date.as_str() > host_today {
                return Err(JournalWindowError::FutureDate);
            }
            let selected = files
                .into_iter()
                .filter(|path| file_date(path) == Some(date))
                .collect::<Vec<_>>();
            if selected.is_empty() {
                return Err(JournalWindowError::DateOutsideRetention);
            }
            Ok(ResolvedJournalWindow {
                files: selected,
                from_seq: None,
            })
        }
    }
}

fn file_date(path: &Path) -> Option<&str> {
    path.file_stem().and_then(|stem| stem.to_str())
}

fn is_date(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() == 10
        && bytes[4] == b'-'
        && bytes[7] == b'-'
        && bytes
            .iter()
            .enumerate()
            .all(|(index, byte)| matches!(index, 4 | 7) || byte.is_ascii_digit())
        && matches!(
            (
                value[0..4].parse::<i32>(),
                value[5..7].parse::<u8>(),
                value[8..10].parse::<u8>(),
            ),
            (Ok(year), Ok(month), Ok(day)) if day >= 1 && day <= days_in_month(year, month)
        )
}

fn days_in_month(year: i32, month: u8) -> u8 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if year % 4 == 0 && (year % 100 != 0 || year % 400 == 0) => 29,
        2 => 28,
        _ => 0,
    }
}

fn last_sequence(directory: &Path, index: Option<&JournalSequenceIndex>) -> u64 {
    let files = fs::read_dir(directory)
        .ok()
        .into_iter()
        .flatten()
        .filter_map(Result::ok)
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_file()))
        .map(|entry| entry.path())
        .collect::<Vec<_>>();
    let Some(index) = index else {
        return last_sequence_in_files(&files);
    };
    // Le démarrage de l'écrivain parcourt déjà toutes les séquences. Relever
    // les positions pendant ce passage, sans seconde lecture ni copie des corps.
    files
        .iter()
        .filter_map(|path| {
            use std::io::BufRead;
            let file = OpenOptions::new()
                .read(true)
                .custom_flags(libc::O_NOFOLLOW)
                .open(path)
                .ok()?;
            let mut input = std::io::BufReader::new(file);
            let mut positions =
                IndexedJournal::new(JournalVersion::new(&input.get_ref().metadata().ok()?));
            let mut last = 0;
            let mut offset = 0;
            let mut line = Vec::new();
            loop {
                line.clear();
                let bytes = input.read_until(b'\n', &mut line).ok()?;
                if bytes == 0 {
                    break;
                }
                if let Ok(value) = serde_json::from_slice::<Value>(&line)
                    && value.get("v").and_then(Value::as_u64) == Some(1)
                    && let Some(seq) = value.get("seq").and_then(Value::as_u64)
                {
                    last = last.max(seq);
                    if line.last() == Some(&b'\n') {
                        positions.extend(seq, offset, bytes - 1);
                    }
                }
                offset += bytes as u64;
            }
            if input
                .get_ref()
                .metadata()
                .is_ok_and(|m| JournalVersion::new(&m) == positions.version)
            {
                JournalSequenceIndex::install(
                    &mut index.files.lock().recover_poison(),
                    path,
                    positions,
                );
            }
            Some(last)
        })
        .max()
        .unwrap_or(0)
}

fn last_sequence_in_files(files: &[PathBuf]) -> u64 {
    files
        .iter()
        .flat_map(|path| valid_events(path))
        .filter_map(|value| value.get("seq").and_then(Value::as_u64))
        .max()
        .unwrap_or(0)
}

/// Empêche qu'un nouvel événement soit concaténé à une queue incomplète issue
/// d'un crash. Le fragment reste lisible comme ligne invalide, sans corrompre
/// l'événement appendé qui le suit.
fn isolate_partial_tail(path: &Path) -> std::io::Result<()> {
    let Ok(mut file) = OpenOptions::new()
        .read(true)
        .write(true)
        .custom_flags(libc::O_NOFOLLOW)
        .open(path)
    else {
        return Ok(());
    };
    let length = file.metadata()?.len();
    if length != 0 {
        file.seek(SeekFrom::End(-1))?;
        let mut last_byte = [0];
        file.read_exact(&mut last_byte)?;
        if last_byte[0] == b'\n' {
            return Ok(());
        }
        file.seek(SeekFrom::End(0))?;
        file.write_all(b"\n")?;
        file.flush()?;
    }
    Ok(())
}

/// Date courante du processus qui possède le journal.
pub fn current_host_date() -> String {
    now_date_and_timestamp().0
}

fn now_date_and_timestamp() -> (String, String) {
    let seconds = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64;
    let (year, month, day, hour, minute, second) = civil_time(seconds);
    (
        format!("{year:04}-{month:02}-{day:02}"),
        format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}Z"),
    )
}

fn civil_time(seconds: i64) -> (i64, u32, u32, i64, i64, i64) {
    let days = seconds.div_euclid(86_400);
    let day_seconds = seconds.rem_euclid(86_400);
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let year = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = mp + if mp < 10 { 3 } else { -9 };
    let year = year + i64::from(month <= 2);
    (
        year,
        month as u32,
        day as u32,
        day_seconds / 3600,
        day_seconds / 60 % 60,
        day_seconds % 60,
    )
}

// Le journal transporte uniquement le libellé public prévu par le client.
// Ni le texte libre du tour, ni les sorties, ni les arguments de commande.
pub fn public_label(value: &Value) -> Option<&str> {
    use bridget_core::secret_filter::{SecretFilterMode, SecretFilterOutcome, filter_secrets};
    let label = value.as_str()?.trim();
    (!label.is_empty()
        && label.len() <= 640
        && label.chars().count() <= 160
        && !label.chars().any(char::is_control)
        && matches!(
            filter_secrets(label, SecretFilterMode::Reject),
            SecretFilterOutcome::Clean
        ))
    .then_some(label)
}

pub fn active_plan_title<'a>(rows: &'a Value, field: &str) -> Option<&'a str> {
    let mut active = rows
        .as_array()?
        .iter()
        .filter(|row| matches!(row["status"].as_str(), Some("in_progress" | "inProgress")));
    let entry = active.next()?;
    if active.next().is_some() {
        return None;
    }
    public_label(&entry[field])
}

pub fn tool_caption(name: &str, input: &Value) -> Option<String> {
    let label = match name {
        "Bash" | "Agent" | "Task" => public_label(&input["description"]),
        "TaskCreate" | "TaskUpdate" => {
            public_label(&input["activeForm"]).or_else(|| public_label(&input["subject"]))
        }
        "TodoWrite" => active_plan_title(&input["todos"], "activeForm")
            .or_else(|| active_plan_title(&input["todos"], "content")),
        "run_command" | "read_file" | "edit_file" | "write_file" | "call_mcp_tool"
        | "invoke_subagent" => public_label(&input["toolSummary"]),
        "update_steps" => active_plan_title(&input["steps"], "title"),
        _ => None,
    };
    label.map(str::to_owned)
}

#[cfg(test)]
#[path = "journal_tests.rs"]
mod tests;
