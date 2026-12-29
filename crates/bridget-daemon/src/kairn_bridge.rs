//! Pont opt-in a couplage lache entre Bridget et Kairn (Spec 323 / Spec 324 / v1.1).
//!
//! Principes invariants (4 lignes rouges) :
//! - Strictement opt-in (actif uniquement si configure via le panneau Parametres
//!   `<namespace>/kairn-bridge.json` en 0600, ou ROADMAP_URL+ROADMAP_TOKEN, ou
//!   ~/.config/roadmap/client.json).
//! - Jamais bloquant : emission asynchrone via canal borne `try_send` sur un
//!   thread dedie, timeout HTTP strict <= 2 s et coupe-circuit exponentiel.
//! - Payload strictement ferme pour `POST /api/presence` (aucun prompt, aucun
//!   chemin prive, aucun secret) et lecture seule pour `GET /api/taxonomy/global`.
//! - Aucune modification de statut metier Kairn (`sur_main`/`en_prod`), aucune
//!   ecriture dans `A arbitrer`, aucun secret journalise ni expose par l'API.

use bridget_transport::poison::RecoverPoison;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::collections::hash_map::DefaultHasher;
use std::fmt;
use std::fs::{self, OpenOptions};
use std::hash::{Hash, Hasher};
use std::io::Write;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex, mpsc};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

static PRESENCE_SENT_COUNT: AtomicU64 = AtomicU64::new(0);
static PRESENCE_ERROR_COUNT: AtomicU64 = AtomicU64::new(0);
static PRESENCE_CIRCUIT_OPEN_UNTIL: AtomicI64 = AtomicI64::new(0);
static PRESENCE_LAST_SENT_AT: AtomicI64 = AtomicI64::new(0);
static PRESENCE_LAST_ERROR: LazyLock<Mutex<Option<(i64, String)>>> =
    LazyLock::new(|| Mutex::new(None));

const HTTP_TIMEOUT_SECS: u64 = 2;
const TEST_HTTP_TIMEOUT_SECS: u64 = 4;
const MAX_TAXONOMY_BYTES: usize = 512 * 1024;
const MAX_PRESENCE_BODY_BYTES: usize = 32 * 1024;
const MAX_GRAPH_STEPS: usize = 256;
const MAX_GRAPH_LABEL_CHARS: usize = 120;
const CHANNEL_CAPACITY: usize = 64;
const DEFAULT_DEDUP_WINDOW_SECS: i64 = 60;
const MAX_TRACKED_KEYS: usize = 512;
const CIRCUIT_FAILURE_THRESHOLD: u32 = 3;
const DEFAULT_CIRCUIT_BACKOFF_SECS: [i64; 3] = [60, 120, 300];
const DEFAULT_TAXONOMY_TTL_SECS: i64 = 900;
const SAVED_CONFIG_FILENAME: &str = "kairn-bridge.json";

fn now_unix() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn is_valid_http_authority(url: &str, allow_query_fragment: bool, max_len: usize) -> bool {
    if url.is_empty() || url.len() > max_len || !url.bytes().all(|b| b > 0x20 && b != 0x7f) {
        return false;
    }
    if !allow_query_fragment && (url.contains('?') || url.contains('#')) {
        return false;
    }
    let (is_https, after_scheme) = if let Some(rest) = url.strip_prefix("https://") {
        (true, rest)
    } else if let Some(rest) = url.strip_prefix("http://") {
        (false, rest)
    } else {
        return false;
    };
    let authority_end = after_scheme
        .find(['/', '?', '#'])
        .unwrap_or(after_scheme.len());
    let authority = &after_scheme[..authority_end];
    if authority.is_empty() || authority.contains('@') || authority.contains('\\') {
        return false;
    }
    if !is_https {
        let (host, port_ok) = match authority.split_once(':') {
            Some((h, port)) => (
                h,
                !port.is_empty() && port.bytes().all(|b| b.is_ascii_digit()),
            ),
            None => (authority, true),
        };
        if !port_ok || !matches!(host, "127.0.0.1" | "localhost") {
            return false;
        }
    }
    true
}

fn is_allowed_kairn_base_url(url: &str) -> bool {
    is_valid_http_authority(url, false, 256)
}

fn is_valid_token(token: &str) -> bool {
    !token.is_empty() && token.len() <= 256 && token.bytes().all(|b| b > 0x20 && b != 0x7f)
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
    let mut out = String::new();
    for ch in s.chars().take(max_chars) {
        out.push(ch);
    }
    out
}

fn contains_sensitive_or_private_fragment(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    lower.contains("/users/")
        || lower.contains("/home/")
        || lower.contains("/volumes/")
        || lower.contains("/private/")
        || lower.contains("~/")
        || lower.contains("rdm_")
        || lower.contains("sk-")
        || lower.contains("ghp_")
        || lower.contains("bearer ")
        || text.contains("eyJ")
        || text.contains(":\\")
}

/// Nettoie un titre ou libelle court pour `kairn-bridge-v1.1` :
/// 0 controle, 0 chemin prive, 0 secret, <= 120 caracteres.
pub(crate) fn sanitize_kairn_label(raw: &str, fallback: &str) -> String {
    let collapsed: String = raw
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    if collapsed.is_empty() || contains_sensitive_or_private_fragment(&collapsed) {
        let fb = fallback
            .chars()
            .map(|c| if c.is_control() { ' ' } else { c })
            .collect::<String>()
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        return truncate_chars(
            if fb.is_empty() { "Etape Bridget" } else { &fb },
            MAX_GRAPH_LABEL_CHARS,
        );
    }
    truncate_chars(&collapsed, MAX_GRAPH_LABEL_CHARS)
}

/// Origine de la configuration active du pont Kairn.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum KairnConfigSource {
    SavedConfig,
    Env,
    ClientJson,
    Unlinked,
    None,
}

impl KairnConfigSource {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::SavedConfig => "saved_config",
            Self::Env => "env",
            Self::ClientJson => "client_json",
            Self::Unlinked => "unlinked",
            Self::None => "none",
        }
    }
}

/// Configuration opt-in du pont Kairn. Le jeton est masque en Debug.
#[derive(Clone, PartialEq, Eq)]
pub(crate) struct KairnClientConfig {
    pub base_url: String,
    token: String,
}

impl fmt::Debug for KairnClientConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("KairnClientConfig")
            .field("base_url", &self.base_url)
            .field("token", &"[REDACTED]")
            .finish()
    }
}

#[derive(Deserialize)]
struct RoadmapClientFile {
    #[serde(default)]
    url: String,
    #[serde(default)]
    token: String,
}

#[derive(Serialize, Deserialize)]
struct KairnBridgeSavedFile {
    #[serde(default)]
    disabled: bool,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    url: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    token: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    updated_at: Option<i64>,
}

fn default_saved_config_path() -> Option<PathBuf> {
    if let Ok(ns) = crate::environment::Namespace::from_environment() {
        return Some(ns.root.join(SAVED_CONFIG_FILENAME));
    }
    if let Ok(home) = std::env::var("BRIDGET_HOME")
        && !home.trim().is_empty()
    {
        return Some(PathBuf::from(home).join(SAVED_CONFIG_FILENAME));
    }
    let home = std::env::var_os("HOME")?;
    Some(
        PathBuf::from(home)
            .join(".cache")
            .join("bridget-core")
            .join(SAVED_CONFIG_FILENAME),
    )
}

fn write_private_json_0600(path: &Path, payload: &KairnBridgeSavedFile) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| "dossier parent introuvable pour kairn-bridge.json".to_string())?;
    if !parent.exists() {
        fs::create_dir_all(parent).map_err(|e| format!("creation dossier impossible : {e}"))?;
        let _ = fs::set_permissions(parent, fs::Permissions::from_mode(0o700));
    }
    let bytes = serde_json::to_vec_pretty(payload)
        .map_err(|e| format!("serialisation kairn-bridge.json impossible : {e}"))?;
    let tmp = parent.join(format!(
        ".{}.tmp.{}.{}",
        SAVED_CONFIG_FILENAME,
        std::process::id(),
        now_unix()
    ));
    {
        let mut f = OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .mode(0o600)
            .open(&tmp)
            .map_err(|e| format!("ouverture fichier temporaire 0600 impossible : {e}"))?;
        f.write_all(&bytes)
            .map_err(|e| format!("ecriture kairn-bridge.json impossible : {e}"))?;
        let _ = f.sync_all();
    }
    fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600))
        .map_err(|e| format!("droits 0600 impossibles : {e}"))?;
    fs::rename(&tmp, path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("remplacement atomique kairn-bridge.json impossible : {e}")
    })?;
    Ok(())
}

impl KairnClientConfig {
    pub(crate) fn from_parts(base_url: String, token: String) -> Option<Self> {
        let trimmed_url = base_url.trim().trim_end_matches('/').to_string();
        let trimmed_tok = token.trim().to_string();
        if !is_allowed_kairn_base_url(&trimmed_url) || !is_valid_token(&trimmed_tok) {
            return None;
        }
        Some(Self {
            base_url: trimmed_url,
            token: trimmed_tok,
        })
    }

    pub(crate) fn load_from_paths(
        saved_path: Option<&Path>,
        env_pair: Option<(String, String)>,
        client_json_path: Option<&Path>,
    ) -> (Option<Self>, KairnConfigSource) {
        if let Some(path) = saved_path
            && let Ok(raw) = fs::read_to_string(path)
            && let Ok(parsed) = serde_json::from_str::<KairnBridgeSavedFile>(&raw)
        {
            if parsed.disabled {
                return (None, KairnConfigSource::Unlinked);
            }
            if let Some(cfg) = Self::from_parts(parsed.url, parsed.token) {
                return (Some(cfg), KairnConfigSource::SavedConfig);
            }
        }
        if let Some((url, token)) = env_pair
            && let Some(cfg) = Self::from_parts(url, token)
        {
            return (Some(cfg), KairnConfigSource::Env);
        }
        if let Some(path) = client_json_path
            && let Ok(raw) = fs::read_to_string(path)
            && let Ok(parsed) = serde_json::from_str::<RoadmapClientFile>(&raw)
            && let Some(cfg) = Self::from_parts(parsed.url, parsed.token)
        {
            return (Some(cfg), KairnConfigSource::ClientJson);
        }
        (None, KairnConfigSource::None)
    }

    pub(crate) fn load_opt_in_with_source() -> (Option<Self>, KairnConfigSource) {
        let saved = default_saved_config_path();
        let env_pair = match (std::env::var("ROADMAP_URL"), std::env::var("ROADMAP_TOKEN")) {
            (Ok(u), Ok(t)) => Some((u, t)),
            _ => None,
        };
        let client_json = std::env::var_os("HOME").map(|home| {
            PathBuf::from(home)
                .join(".config")
                .join("roadmap")
                .join("client.json")
        });
        Self::load_from_paths(saved.as_deref(), env_pair, client_json.as_deref())
    }

    fn bearer_header(&self) -> String {
        format!("Bearer {}", self.token)
    }
}

/// Etape compacte du mini-graphe Bridget envoye dans `POST /api/presence` (kairn-bridge-v1.1).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct KairnPresenceGraphStep {
    pub step_id: String,
    pub label: String,
    /// "pending" | "ready" | "running" | "converging" | "completed" | "failed" | "skipped" | "cancelled"
    pub status: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub depends_on: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub phase: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub iteration: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_iterations: Option<u32>,
}

/// Mini-graphe compact d'un graphe Bridget (<= 16 etapes, zero prompt/chemin/secret).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct KairnPresenceGraph {
    pub title: String,
    /// "pending" | "running" | "completed" | "partial_failure" | "failed" | "cancelled"
    pub status: String,
    pub steps: Vec<KairnPresenceGraphStep>,
}

impl KairnPresenceGraph {
    fn sanitized(mut self) -> Self {
        self.title = sanitize_kairn_label(&self.title, "Graphe Bridget");
        if !matches!(
            self.status.as_str(),
            "pending" | "running" | "completed" | "partial_failure" | "failed" | "cancelled"
        ) {
            self.status = "running".into();
        }
        self.steps.truncate(MAX_GRAPH_STEPS);
        for step in &mut self.steps {
            step.step_id = truncate_chars(step.step_id.trim(), 64);
            let fallback_label = step.step_id.replace(['-', '_'], " ");
            step.label = sanitize_kairn_label(&step.label, &fallback_label);
            if !matches!(
                step.status.as_str(),
                "pending"
                    | "ready"
                    | "running"
                    | "converging"
                    | "completed"
                    | "failed"
                    | "skipped"
                    | "cancelled"
            ) {
                step.status = "pending".into();
            }
            step.depends_on.truncate(MAX_GRAPH_STEPS);
            for dep in &mut step.depends_on {
                *dep = truncate_chars(dep.trim(), 64);
            }
            step.depends_on.retain(|d| !d.is_empty());
            if let Some(ref mut p) = step.phase {
                *p = truncate_chars(p.trim(), 64);
            }
        }
        self
    }

    fn digest(&self) -> u64 {
        let mut h = DefaultHasher::new();
        self.status.hash(&mut h);
        self.steps.len().hash(&mut h);
        for s in &self.steps {
            s.step_id.hash(&mut h);
            s.status.hash(&mut h);
            s.phase.hash(&mut h);
            s.iteration.hash(&mut h);
            s.max_iterations.hash(&mut h);
        }
        h.finish()
    }
}

/// Payload strictement ferme emis vers `POST /api/presence` de Kairn (`kairn-bridge-v1` / `v1.1`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct KairnPresenceEvent {
    pub project_id: String,
    pub item_id: String,
    /// Valeurs fermees : "starting" | "running" | "converging" | "idle" | "finished"
    pub state: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub phase: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub iteration: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_iterations: Option<u32>,
    pub agent_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub graph_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub console_url: Option<String>,
    pub observed_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub graph: Option<KairnPresenceGraph>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct DedupEntry {
    state: String,
    phase: Option<String>,
    iteration: Option<u32>,
    graph_digest: Option<u64>,
    sent_at: i64,
}

/// Emetteur asynchrone borne pour `POST /api/presence`.
pub(crate) struct KairnPresenceDispatcher {
    tx: mpsc::SyncSender<KairnPresenceEvent>,
}

impl KairnPresenceDispatcher {
    pub(crate) fn spawn(
        cfg: KairnClientConfig,
        dedup_window_secs: i64,
        backoff_secs: [i64; 3],
        timeout_secs: u64,
    ) -> Self {
        let (tx, rx) = mpsc::sync_channel::<KairnPresenceEvent>(CHANNEL_CAPACITY);
        let _ = std::thread::Builder::new()
            .name("bridget-kairn-presence".into())
            .spawn(move || {
                presence_worker_loop(cfg, rx, dedup_window_secs, backoff_secs, timeout_secs);
            });
        Self { tx }
    }

    /// Enfile un evenement sans jamais bloquer l'appelant.
    pub(crate) fn try_emit(&self, event: KairnPresenceEvent) {
        let _ = self.tx.try_send(event);
    }
}

fn sanitize_http_error(err: &minreq::Error) -> String {
    let raw = err.to_string();
    let lower = raw.to_ascii_lowercase();
    if lower.contains("timed out") || lower.contains("timeout") {
        return "delai reseau depasse".into();
    }
    if lower.contains("connection refused") {
        return "connexion refusee".into();
    }
    if lower.contains("dns") || lower.contains("failed to lookup") {
        return "nom d'hote introuvable".into();
    }
    if lower.contains("tls") || lower.contains("certificate") || lower.contains("ssl") {
        return "erreur certificat TLS".into();
    }
    "erreur reseau vers Kairn".into()
}

fn presence_worker_loop(
    cfg: KairnClientConfig,
    rx: mpsc::Receiver<KairnPresenceEvent>,
    dedup_window_secs: i64,
    backoff_secs: [i64; 3],
    timeout_secs: u64,
) {
    let endpoint = format!("{}/api/presence", cfg.base_url);
    let auth = cfg.bearer_header();
    let mut last_sent: HashMap<(String, String), DedupEntry> = HashMap::new();
    let mut consecutive_failures: u32 = 0;
    let mut circuit_open_until: i64 = 0;

    while let Ok(mut event) = rx.recv() {
        let now = now_unix();
        if now < circuit_open_until {
            continue;
        }
        // Controle strict du contrat ferme avant emission reseau.
        if !matches!(
            event.state.as_str(),
            "starting" | "running" | "converging" | "idle" | "finished"
        ) || event.project_id.is_empty()
            || event.project_id.len() > 64
            || event.item_id.is_empty()
            || event.item_id.len() > 128
        {
            continue;
        }
        if let Some(ref mut p) = event.phase {
            *p = truncate_chars(p, 64);
        }
        event.agent_id = truncate_chars(&event.agent_id, 128);
        if let Some(ref mut g) = event.graph_id {
            *g = truncate_chars(g, 128);
        }
        if let Some(ref mut t) = event.task_id {
            *t = truncate_chars(t, 128);
        }
        if let Some(ref u) = event.console_url
            && !is_valid_http_authority(u, true, 512)
        {
            event.console_url = None;
        }
        event.graph = event.graph.map(KairnPresenceGraph::sanitized);
        let graph_digest = event.graph.as_ref().map(KairnPresenceGraph::digest);

        let key = (event.project_id.clone(), event.item_id.clone());
        if let Some(prev) = last_sent.get(&key) {
            if prev.state == "finished" && event.state == "finished" {
                continue;
            }
            let same_shape = prev.state == event.state
                && prev.phase == event.phase
                && prev.iteration == event.iteration
                && prev.graph_digest == graph_digest;
            if same_shape && now.saturating_sub(prev.sent_at) < dedup_window_secs {
                continue;
            }
        }
        let Ok(mut body) = serde_json::to_vec(&event) else {
            continue;
        };
        if body.len() > MAX_PRESENCE_BODY_BYTES {
            event.graph = None;
            let Ok(fallback_body) = serde_json::to_vec(&event) else {
                continue;
            };
            body = fallback_body;
        }
        let resp = minreq::post(&endpoint)
            .with_header("Authorization", &auth)
            .with_header("Content-Type", "application/json")
            .with_timeout(timeout_secs)
            .with_max_redirects(0)
            .with_body(body)
            .send();
        let err_label = match resp {
            Ok(r) if (200..=299).contains(&r.status_code) => None,
            Ok(r) => Some(format!("HTTP {}", r.status_code)),
            Err(e) => Some(sanitize_http_error(&e)),
        };
        if err_label.is_none() {
            consecutive_failures = 0;
            circuit_open_until = 0;
            PRESENCE_SENT_COUNT.fetch_add(1, Ordering::Relaxed);
            PRESENCE_LAST_SENT_AT.store(now, Ordering::Relaxed);
            PRESENCE_CIRCUIT_OPEN_UNTIL.store(0, Ordering::Relaxed);
            *PRESENCE_LAST_ERROR.lock().recover_poison() = None;
            if last_sent.len() >= MAX_TRACKED_KEYS && !last_sent.contains_key(&key) {
                last_sent.clear();
            }
            last_sent.insert(
                key,
                DedupEntry {
                    state: event.state,
                    phase: event.phase,
                    iteration: event.iteration,
                    graph_digest,
                    sent_at: now,
                },
            );
        } else {
            consecutive_failures = consecutive_failures.saturating_add(1);
            PRESENCE_ERROR_COUNT.fetch_add(1, Ordering::Relaxed);
            if let Some(msg) = err_label {
                *PRESENCE_LAST_ERROR.lock().recover_poison() = Some((now, msg));
            }
            if consecutive_failures >= CIRCUIT_FAILURE_THRESHOLD {
                let step = (consecutive_failures - CIRCUIT_FAILURE_THRESHOLD) as usize;
                let pause = backoff_secs[step.min(backoff_secs.len() - 1)];
                circuit_open_until = now.saturating_add(pause);
                PRESENCE_CIRCUIT_OPEN_UNTIL.store(circuit_open_until, Ordering::Relaxed);
            }
        }
    }
}

struct RuntimePresenceState {
    config: Option<KairnClientConfig>,
    source: KairnConfigSource,
    dispatcher: Option<KairnPresenceDispatcher>,
}

static GLOBAL_PRESENCE: LazyLock<Mutex<RuntimePresenceState>> = LazyLock::new(|| {
    let (cfg, source) = KairnClientConfig::load_opt_in_with_source();
    let dispatcher = cfg.clone().map(|c| {
        KairnPresenceDispatcher::spawn(
            c,
            DEFAULT_DEDUP_WINDOW_SECS,
            DEFAULT_CIRCUIT_BACKOFF_SECS,
            HTTP_TIMEOUT_SECS,
        )
    });
    Mutex::new(RuntimePresenceState {
        config: cfg,
        source,
        dispatcher,
    })
});

/// Emet un signal de presence vers Kairn si le pont est configure en opt-in.
/// Zero blocage, zero allocation reseau si non configure.
pub(crate) fn emit_presence(event: KairnPresenceEvent) {
    let guard = GLOBAL_PRESENCE.lock().recover_poison();
    if let Some(dispatcher) = guard.dispatcher.as_ref() {
        dispatcher.try_emit(event);
    }
}

/// Instantane lecture seule de la taxonomie canonique Kairn (Lot V2).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct KairnTaxonomySnapshot {
    /// "ready" | "stale" | "unavailable" | "disabled"
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fetched_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub taxonomy: Option<Value>,
}

struct TaxonomyInner {
    config: Option<KairnClientConfig>,
    fetched_at: Option<i64>,
    taxonomy: Option<Value>,
    last_attempt_at: i64,
}

/// Cache lecture seule de `GET /api/taxonomy/global` (TTL 15 min, non bloquant).
pub(crate) struct KairnTaxonomyCache {
    ttl_secs: i64,
    retry_cooldown_secs: i64,
    timeout_secs: u64,
    inner: Arc<Mutex<TaxonomyInner>>,
    refresh_in_flight: Arc<AtomicBool>,
}

impl KairnTaxonomyCache {
    pub(crate) fn new(
        config: Option<KairnClientConfig>,
        ttl_secs: i64,
        retry_cooldown_secs: i64,
        timeout_secs: u64,
    ) -> Self {
        Self {
            ttl_secs,
            retry_cooldown_secs,
            timeout_secs,
            inner: Arc::new(Mutex::new(TaxonomyInner {
                config,
                fetched_at: None,
                taxonomy: None,
                last_attempt_at: 0,
            })),
            refresh_in_flight: Arc::new(AtomicBool::new(false)),
        }
    }

    pub(crate) fn reconfigure(&self, new_config: Option<KairnClientConfig>) {
        let mut guard = self.inner.lock().recover_poison();
        let url_changed = guard.config.as_ref().map(|c| c.base_url.as_str())
            != new_config.as_ref().map(|c| c.base_url.as_str());
        guard.config = new_config;
        if guard.config.is_none() || url_changed {
            guard.fetched_at = None;
            guard.taxonomy = None;
        }
        guard.last_attempt_at = 0;
    }

    #[cfg(test)]
    pub(crate) fn is_configured(&self) -> bool {
        self.inner.lock().recover_poison().config.is_some()
    }

    /// Retourne immediatement le cache courant (0 I/O reseau) et declenche au
    /// plus un rafraichissement asynchrone si le cache est perime.
    pub(crate) fn snapshot_nonblocking(&self) -> KairnTaxonomySnapshot {
        let now = now_unix();
        let (snapshot, refresh_cfg) = {
            let guard = self.inner.lock().recover_poison();
            let Some(cfg) = guard.config.as_ref() else {
                return KairnTaxonomySnapshot {
                    status: "disabled".into(),
                    fetched_at: None,
                    base_url: None,
                    taxonomy: None,
                };
            };
            let fresh = guard
                .fetched_at
                .is_some_and(|ts| now.saturating_sub(ts) < self.ttl_secs);
            let status = if fresh && guard.taxonomy.is_some() {
                "ready"
            } else if guard.taxonomy.is_some() {
                "stale"
            } else {
                "unavailable"
            };
            let cooldown_ok = now.saturating_sub(guard.last_attempt_at) >= self.retry_cooldown_secs;
            (
                KairnTaxonomySnapshot {
                    status: status.into(),
                    fetched_at: guard.fetched_at,
                    base_url: Some(cfg.base_url.clone()),
                    taxonomy: guard.taxonomy.clone(),
                },
                (!fresh && cooldown_ok).then(|| cfg.clone()),
            )
        };
        if let Some(cfg_clone) = refresh_cfg
            && self
                .refresh_in_flight
                .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
                .is_ok()
        {
            let inner = Arc::clone(&self.inner);
            let in_flight = Arc::clone(&self.refresh_in_flight);
            let in_flight_fallback = Arc::clone(&self.refresh_in_flight);
            let timeout = self.timeout_secs;
            if std::thread::Builder::new()
                .name("bridget-kairn-taxonomy".into())
                .spawn(move || {
                    struct ResetOnDrop(Arc<AtomicBool>);
                    impl Drop for ResetOnDrop {
                        fn drop(&mut self) {
                            self.0.store(false, Ordering::Release);
                        }
                    }
                    let _guard = ResetOnDrop(in_flight);
                    fetch_taxonomy_into(&cfg_clone, &inner, timeout);
                })
                .is_err()
            {
                in_flight_fallback.store(false, Ordering::Release);
            }
        }
        snapshot
    }

    /// Rafraichissement synchrone dedie aux tests deterministes.
    #[cfg(test)]
    pub(crate) fn refresh_sync_for_test(&self) {
        let cfg = self.inner.lock().recover_poison().config.clone();
        if let Some(cfg) = cfg {
            fetch_taxonomy_into(&cfg, &self.inner, self.timeout_secs);
        }
    }
}

fn fetch_taxonomy_into(cfg: &KairnClientConfig, inner: &Mutex<TaxonomyInner>, timeout_secs: u64) {
    let now = now_unix();
    {
        let mut guard = inner.lock().recover_poison();
        guard.last_attempt_at = now;
    }
    let endpoint = format!("{}/api/taxonomy/global", cfg.base_url);
    let auth = cfg.bearer_header();
    let resp = minreq::get(&endpoint)
        .with_header("Authorization", &auth)
        .with_timeout(timeout_secs)
        .with_max_redirects(0)
        .send();
    if let Ok(r) = resp
        && (200..=299).contains(&r.status_code)
        && r.as_bytes().len() <= MAX_TAXONOMY_BYTES
        && let Ok(parsed) = serde_json::from_slice::<Value>(r.as_bytes())
        && parsed.is_object()
    {
        let mut guard = inner.lock().recover_poison();
        if guard.config.as_ref().map(|c| c.base_url.as_str()) == Some(cfg.base_url.as_str()) {
            guard.fetched_at = Some(now_unix());
            guard.taxonomy = Some(parsed);
        }
    }
}

static GLOBAL_TAXONOMY: LazyLock<KairnTaxonomyCache> = LazyLock::new(|| {
    let cfg = GLOBAL_PRESENCE.lock().recover_poison().config.clone();
    KairnTaxonomyCache::new(cfg, DEFAULT_TAXONOMY_TTL_SECS, 30, HTTP_TIMEOUT_SECS)
});

pub(crate) fn is_kairn_configured() -> bool {
    GLOBAL_PRESENCE.lock().recover_poison().config.is_some()
}

pub(crate) fn taxonomy_snapshot_nonblocking() -> KairnTaxonomySnapshot {
    GLOBAL_TAXONOMY.snapshot_nonblocking()
}

fn reload_global_bridge(new_cfg: Option<KairnClientConfig>, source: KairnConfigSource) {
    {
        let mut guard = GLOBAL_PRESENCE.lock().recover_poison();
        guard.config = new_cfg.clone();
        guard.source = source;
        guard.dispatcher = new_cfg.clone().map(|c| {
            KairnPresenceDispatcher::spawn(
                c,
                DEFAULT_DEDUP_WINDOW_SECS,
                DEFAULT_CIRCUIT_BACKOFF_SECS,
                HTTP_TIMEOUT_SECS,
            )
        });
    }
    PRESENCE_CIRCUIT_OPEN_UNTIL.store(0, Ordering::Relaxed);
    PRESENCE_ERROR_COUNT.store(0, Ordering::Relaxed);
    *PRESENCE_LAST_ERROR.lock().recover_poison() = None;
    if new_cfg.is_none() {
        PRESENCE_LAST_SENT_AT.store(0, Ordering::Relaxed);
    }
    GLOBAL_TAXONOMY.reconfigure(new_cfg);
    // Declenche un chargement asynchrone immediat de la taxonomie si relie.
    let _ = GLOBAL_TAXONOMY.snapshot_nonblocking();
}

/// Persiste la liaison Kairn en 0600 et recharge le pont a chaud dans le daemon.
/// Si `token` est omis/vide et qu'un jeton est deja actif, conserve le jeton existant.
pub(crate) fn save_and_reload(
    base_url: String,
    token: Option<String>,
) -> Result<KairnBridgeStatus, String> {
    let path = default_saved_config_path()
        .ok_or_else(|| "impossible de determiner le chemin de configuration Bridget".to_string())?;
    let effective_token = match token
        .map(|t| t.trim().to_string())
        .filter(|t| !t.is_empty())
    {
        Some(t) => t,
        None => {
            let guard = GLOBAL_PRESENCE.lock().recover_poison();
            guard
                .config
                .as_ref()
                .map(|c| c.token.clone())
                .ok_or_else(|| {
                    "Un jeton API Kairn (rdm_...) est requis pour etablir la liaison.".to_string()
                })?
        }
    };
    let cfg = save_config_to_path(&path, base_url, effective_token)?;
    reload_global_bridge(Some(cfg), KairnConfigSource::SavedConfig);
    Ok(bridge_status_nonblocking())
}

pub(crate) fn save_config_to_path(
    path: &Path,
    base_url: String,
    token: String,
) -> Result<KairnClientConfig, String> {
    let trimmed_url = base_url.trim().trim_end_matches('/').to_string();
    let trimmed_tok = token.trim().to_string();
    if !is_allowed_kairn_base_url(&trimmed_url) {
        return Err(
            "Adresse Kairn invalide : utilisez https://... (ou http://127.0.0.1 / http://localhost en local), sans parametre ni identifiant."
                .to_string(),
        );
    }
    if !is_valid_token(&trimmed_tok) {
        return Err(
            "Jeton API Kairn invalide : renseignez un jeton sans espace (ex. rdm_...).".to_string(),
        );
    }
    let cfg = KairnClientConfig::from_parts(trimmed_url.clone(), trimmed_tok.clone())
        .ok_or_else(|| "Configuration Kairn invalide.".to_string())?;
    write_private_json_0600(
        path,
        &KairnBridgeSavedFile {
            disabled: false,
            url: cfg.base_url.clone(),
            token: trimmed_tok,
            updated_at: Some(now_unix()),
        },
    )?;
    Ok(cfg)
}

/// Delie Kairn (ecrit `disabled: true` en 0600 sans aucun jeton) et recharge a chaud.
pub(crate) fn unlink_and_reload() -> Result<KairnBridgeStatus, String> {
    let path = default_saved_config_path()
        .ok_or_else(|| "impossible de determiner le chemin de configuration Bridget".to_string())?;
    unlink_config_at_path(&path)?;
    reload_global_bridge(None, KairnConfigSource::Unlinked);
    Ok(bridge_status_nonblocking())
}

pub(crate) fn unlink_config_at_path(path: &Path) -> Result<(), String> {
    write_private_json_0600(
        path,
        &KairnBridgeSavedFile {
            disabled: true,
            url: String::new(),
            token: String::new(),
            updated_at: Some(now_unix()),
        },
    )
}

/// Resultat de test de connexion Kairn (zero secret).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct KairnConnectionTestResult {
    pub ok: bool,
    pub base_url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub http_status: Option<u16>,
    pub latency_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_count: Option<usize>,
    pub message: String,
}

pub(crate) fn test_connection_with_config(
    cfg: &KairnClientConfig,
    timeout_secs: u64,
) -> KairnConnectionTestResult {
    let endpoint = format!("{}/api/presence", cfg.base_url);
    let auth = cfg.bearer_header();
    let started = Instant::now();
    let resp = minreq::get(&endpoint)
        .with_header("Authorization", &auth)
        .with_timeout(timeout_secs)
        .with_max_redirects(0)
        .send();
    let latency_ms = started.elapsed().as_millis() as u64;
    match resp {
        Ok(r) if (200..=299).contains(&r.status_code) => {
            let active_count = serde_json::from_slice::<Value>(r.as_bytes())
                .ok()
                .and_then(|v| {
                    v.get("items")
                        .and_then(Value::as_array)
                        .or_else(|| v.get("active").and_then(Value::as_array))
                        .map(Vec::len)
                        .or_else(|| v.get("active").and_then(Value::as_u64).map(|n| n as usize))
                });
            KairnConnectionTestResult {
                ok: true,
                base_url: cfg.base_url.clone(),
                http_status: Some(r.status_code),
                latency_ms,
                active_count,
                message: format!("Connexion Kairn validee ({} ms).", latency_ms),
            }
        }
        Ok(r) if matches!(r.status_code, 401 | 403) => KairnConnectionTestResult {
            ok: false,
            base_url: cfg.base_url.clone(),
            http_status: Some(r.status_code),
            latency_ms,
            active_count: None,
            message: format!(
                "Jeton refuse ou droits insuffisants (HTTP {}). Verifiez le jeton API dans Kairn.",
                r.status_code
            ),
        },
        Ok(r) if r.status_code == 404 => KairnConnectionTestResult {
            ok: false,
            base_url: cfg.base_url.clone(),
            http_status: Some(r.status_code),
            latency_ms,
            active_count: None,
            message: "Route /api/presence absente (HTTP 404). Verifiez l'adresse du serveur Kairn."
                .into(),
        },
        Ok(r) => KairnConnectionTestResult {
            ok: false,
            base_url: cfg.base_url.clone(),
            http_status: Some(r.status_code),
            latency_ms,
            active_count: None,
            message: format!("Reponse inattendue de Kairn (HTTP {}).", r.status_code),
        },
        Err(e) => KairnConnectionTestResult {
            ok: false,
            base_url: cfg.base_url.clone(),
            http_status: None,
            latency_ms,
            active_count: None,
            message: format!("Serveur Kairn injoignable : {}.", sanitize_http_error(&e)),
        },
    }
}

/// Teste la connexion Kairn a partir des champs fournis (ou de la liaison active si omis).
pub(crate) fn test_connection(
    base_url: Option<String>,
    token: Option<String>,
) -> Result<KairnConnectionTestResult, String> {
    let active = GLOBAL_PRESENCE.lock().recover_poison().config.clone();
    let eff_url = base_url
        .map(|u| u.trim().trim_end_matches('/').to_string())
        .filter(|u| !u.is_empty())
        .or_else(|| active.as_ref().map(|c| c.base_url.clone()))
        .ok_or_else(|| "Renseignez l'adresse du serveur Kairn avant de tester.".to_string())?;
    let eff_tok = token
        .map(|t| t.trim().to_string())
        .filter(|t| !t.is_empty())
        .or_else(|| active.as_ref().map(|c| c.token.clone()))
        .ok_or_else(|| "Renseignez un jeton API Kairn (rdm_...) avant de tester.".to_string())?;
    let cfg = KairnClientConfig::from_parts(eff_url, eff_tok).ok_or_else(|| {
        "Adresse Kairn ou jeton invalide (https://... requis, jeton sans espace).".to_string()
    })?;
    Ok(test_connection_with_config(&cfg, TEST_HTTP_TIMEOUT_SECS))
}

/// Etat lecture seule du pont Kairn expose dans la console (Spec 324, zero secret).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct KairnBridgeStatus {
    pub configured: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_url: Option<String>,
    /// "saved_config" | "env" | "client_json" | "unlinked" | "none"
    pub config_source: String,
    pub has_saved_token: bool,
    /// "disabled" | "active" | "circuit_open"
    pub presence_state: String,
    pub presence_sent_count: u64,
    pub presence_error_count: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub presence_last_sent_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub presence_last_error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub presence_last_error_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub circuit_open_until: Option<i64>,
    pub taxonomy_status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub taxonomy_fetched_at: Option<i64>,
    pub taxonomy_families_count: usize,
}

pub(crate) fn bridge_status_nonblocking() -> KairnBridgeStatus {
    let snap = taxonomy_snapshot_nonblocking();
    let (configured, source, base_url_from_cfg) = {
        let guard = GLOBAL_PRESENCE.lock().recover_poison();
        (
            guard.config.is_some(),
            guard.source,
            guard.config.as_ref().map(|c| c.base_url.clone()),
        )
    };
    let now = now_unix();
    let open_until = PRESENCE_CIRCUIT_OPEN_UNTIL.load(Ordering::Relaxed);
    let presence_state = if !configured {
        "disabled"
    } else if open_until > now {
        "circuit_open"
    } else {
        "active"
    };
    let last_sent_raw = PRESENCE_LAST_SENT_AT.load(Ordering::Relaxed);
    let last_err = PRESENCE_LAST_ERROR.lock().recover_poison().clone();
    let taxonomy_families_count = snap
        .taxonomy
        .as_ref()
        .and_then(|v| v.get("familles").or_else(|| v.get("transverses")))
        .and_then(Value::as_array)
        .map(Vec::len)
        .unwrap_or(0);
    KairnBridgeStatus {
        configured,
        base_url: snap.base_url.or(base_url_from_cfg),
        config_source: source.as_str().into(),
        has_saved_token: configured,
        presence_state: presence_state.into(),
        presence_sent_count: PRESENCE_SENT_COUNT.load(Ordering::Relaxed),
        presence_error_count: PRESENCE_ERROR_COUNT.load(Ordering::Relaxed),
        presence_last_sent_at: (last_sent_raw > 0).then_some(last_sent_raw),
        presence_last_error: last_err.as_ref().map(|(_, msg)| msg.clone()),
        presence_last_error_at: last_err.map(|(ts, _)| ts),
        circuit_open_until: (open_until > now).then_some(open_until),
        taxonomy_status: snap.status,
        taxonomy_fetched_at: snap.fetched_at,
        taxonomy_families_count,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::time::Duration;

    fn read_http_request(mut stream: std::net::TcpStream) -> (String, String) {
        let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
        let mut buf = Vec::new();
        let mut tmp = [0u8; 2048];
        let mut header_end = None;
        let mut content_len = 0usize;
        loop {
            match stream.read(&mut tmp) {
                Ok(0) => break,
                Ok(n) => {
                    buf.extend_from_slice(&tmp[..n]);
                    if header_end.is_none()
                        && let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n")
                    {
                        header_end = Some(pos + 4);
                        let head = String::from_utf8_lossy(&buf[..pos]);
                        for line in head.lines() {
                            if let Some((k, v)) = line.split_once(':')
                                && k.eq_ignore_ascii_case("content-length")
                            {
                                content_len = v.trim().parse().unwrap_or(0);
                            }
                        }
                    }
                    if let Some(end) = header_end
                        && buf.len() >= end + content_len
                    {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
        let end = header_end.unwrap_or(buf.len());
        let head = String::from_utf8_lossy(&buf[..end]).to_string();
        let body = String::from_utf8_lossy(&buf[end..]).to_string();
        (head, body)
    }

    #[test]
    fn spec323_config_redacts_token_and_validates_url() {
        assert!(
            KairnClientConfig::from_parts("javascript:alert(1)".into(), "rdm_123".into()).is_none()
        );
        assert!(
            KairnClientConfig::from_parts("http://localhost.evil.com".into(), "rdm_123".into())
                .is_none()
        );
        assert!(
            KairnClientConfig::from_parts("http://127.0.0.1.evil.com".into(), "rdm_123".into())
                .is_none()
        );
        assert!(
            KairnClientConfig::from_parts("http://127.0.0.1:80@evil.com".into(), "rdm_123".into())
                .is_none()
        );
        assert!(
            KairnClientConfig::from_parts(
                "https://user@roadmap.cartae.app".into(),
                "rdm_123".into()
            )
            .is_none()
        );
        assert!(
            KairnClientConfig::from_parts(
                "https://roadmap.cartae.app?x=1".into(),
                "rdm_123".into()
            )
            .is_none()
        );
        assert!(
            KairnClientConfig::from_parts("https://roadmap.cartae.app".into(), "".into()).is_none()
        );
        let cfg = KairnClientConfig::from_parts(
            "https://roadmap.cartae.app/".into(),
            "rdm_super_secret_token".into(),
        )
        .expect("config valide");
        assert_eq!(cfg.base_url, "https://roadmap.cartae.app");
        let dbg = format!("{cfg:?}");
        assert!(dbg.contains("[REDACTED]"));
        assert!(!dbg.contains("rdm_super_secret_token"));
    }

    #[test]
    fn spec323_presence_try_emit_never_blocks_on_slow_server() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let _slow = std::thread::spawn(move || {
            if let Ok((_stream, _)) = listener.accept() {
                std::thread::sleep(Duration::from_secs(3));
            }
        });
        let cfg =
            KairnClientConfig::from_parts(format!("http://{}", addr), "rdm_tok".into()).unwrap();
        let dispatcher = KairnPresenceDispatcher::spawn(cfg, 60, [60, 120, 300], 1);
        let t0 = std::time::Instant::now();
        for i in 0..80 {
            dispatcher.try_emit(KairnPresenceEvent {
                project_id: "bridget".into(),
                item_id: format!("lot-{i}"),
                state: "running".into(),
                phase: None,
                iteration: None,
                max_iterations: None,
                agent_id: "agent-1".into(),
                graph_id: None,
                task_id: Some(format!("t-{i}")),
                console_url: None,
                observed_at: now_unix(),
                graph: None,
            });
        }
        assert!(
            t0.elapsed() < Duration::from_millis(100),
            "try_emit ne doit jamais bloquer meme canal plein sur serveur lent : {:?}",
            t0.elapsed()
        );
    }

    #[test]
    fn spec323_presence_posts_closed_payload_dedups_and_trips_circuit_breaker() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let received = Arc::new(Mutex::new(Vec::<(String, Value)>::new()));
        let rec_clone = Arc::clone(&received);
        let fail_mode = Arc::new(AtomicBool::new(false));
        let fail_clone = Arc::clone(&fail_mode);

        let _srv = std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let mut reply_stream = stream.try_clone().unwrap();
                let (head, body) = read_http_request(stream);
                if let Ok(json) = serde_json::from_str::<Value>(&body) {
                    rec_clone.lock().unwrap().push((head, json));
                }
                let status = if fail_clone.load(Ordering::Acquire) {
                    "HTTP/1.1 500 Internal Server Error\r\nContent-Length: 2\r\n\r\n{}"
                } else {
                    "HTTP/1.1 200 OK\r\nContent-Length: 11\r\n\r\n{\"ok\":true}"
                };
                let _ = reply_stream.write_all(status.as_bytes());
            }
        });

        let cfg = KairnClientConfig::from_parts(
            format!("http://{}", addr),
            "rdm_test_bearer_token".into(),
        )
        .unwrap();
        let dispatcher = KairnPresenceDispatcher::spawn(cfg, 60, [60, 120, 300], 2);

        let ev = |state: &str, item: &str| KairnPresenceEvent {
            project_id: "bridget".into(),
            item_id: item.into(),
            state: state.into(),
            phase: Some("producing".into()),
            iteration: Some(1),
            max_iterations: Some(3),
            agent_id: "agent-1".into(),
            graph_id: Some("graph-1".into()),
            task_id: Some("task-1".into()),
            console_url: Some("http://127.0.0.1:4771/?view=activity&graph=graph-1".into()),
            observed_at: now_unix(),
            graph: None,
        };

        // 1) Premier envoi + doublon dans la fenetre 60 s -> 1 seul POST recu.
        dispatcher.try_emit(ev("running", "lot-1"));
        dispatcher.try_emit(ev("running", "lot-1"));
        // 2) Transition immediate vers finished + doublon finished -> 1 seul POST finished.
        dispatcher.try_emit(ev("finished", "lot-1"));
        dispatcher.try_emit(ev("finished", "lot-1"));

        for _ in 0..30 {
            if received.lock().unwrap().len() >= 2 {
                break;
            }
            std::thread::sleep(Duration::from_millis(30));
        }
        std::thread::sleep(Duration::from_millis(80));
        {
            let items = received.lock().unwrap();
            assert_eq!(items.len(), 2, "attendu 2 requetes (running + finished)");
            assert!(items[0].0.contains("POST /api/presence HTTP/1.1"));
            assert!(
                items[0]
                    .0
                    .to_ascii_lowercase()
                    .contains("authorization: bearer rdm_test_bearer_token")
            );
            assert_eq!(items[0].1["state"], "running");
            assert_eq!(items[1].1["state"], "finished");
            assert!(
                items[0].1.get("graph").is_none(),
                "retrocompatibilite v1 sans champ graph"
            );
            assert!(!items[0].1.to_string().contains("rdm_test_bearer_token"));
        }

        // 3) Coupe-circuit apres 3 erreurs HTTP 500 : le 4e appel ne touche meme pas le serveur.
        fail_mode.store(true, Ordering::Release);
        for i in 0..5 {
            dispatcher.try_emit(ev("running", &format!("lot-fail-{i}")));
        }
        std::thread::sleep(Duration::from_millis(250));
        let total = received.lock().unwrap().len();
        assert_eq!(
            total, 5,
            "coupe-circuit doit ouvrir apres 3 echecs (2 ok + 3 echecs = 5, jamais 7)"
        );
    }

    #[test]
    fn spec323_taxonomy_cache_reads_once_keeps_stale_and_handles_disabled() {
        let disabled = KairnTaxonomyCache::new(None, 900, 30, 2);
        assert_eq!(disabled.snapshot_nonblocking().status, "disabled");
        assert!(!disabled.is_configured());

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let fail_mode = Arc::new(AtomicBool::new(false));
        let fail_clone = Arc::clone(&fail_mode);

        let _srv = std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let mut reply_stream = stream.try_clone().unwrap();
                let (_head, _body) = read_http_request(stream);
                if fail_clone.load(Ordering::Acquire) {
                    let _ = reply_stream.write_all(
                        b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 2\r\n\r\n{}",
                    );
                } else {
                    let payload = r#"{"transverses":[{"famille":"Moteur","sousCategories":["API & Integrations"]}]}"#;
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                        payload.len(),
                        payload
                    );
                    let _ = reply_stream.write_all(resp.as_bytes());
                }
            }
        });

        let cfg = KairnClientConfig::from_parts(format!("http://{}", addr), "rdm_tax_tok".into())
            .unwrap();
        let cache = KairnTaxonomyCache::new(Some(cfg), 900, 0, 2);
        cache.refresh_sync_for_test();
        let snap = cache.snapshot_nonblocking();
        assert_eq!(snap.status, "ready");
        assert_eq!(
            snap.taxonomy.as_ref().unwrap()["transverses"][0]["famille"],
            "Moteur"
        );

        // En cas de panne Kairn, le dernier cache valide est conserve.
        fail_mode.store(true, Ordering::Release);
        cache.refresh_sync_for_test();
        let kept = cache.snapshot_nonblocking();
        assert_eq!(
            kept.taxonomy.as_ref().unwrap()["transverses"][0]["famille"],
            "Moteur"
        );
    }

    #[test]
    fn spec324_lot4_save_0600_and_unlink_blocks_client_json_fallback() {
        let dir = std::env::temp_dir().join(format!(
            "bridget-kairn-save-test-{}-{}",
            std::process::id(),
            now_unix()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let saved = dir.join("kairn-bridge.json");
        let client_json = dir.join("client.json");
        fs::write(
            &client_json,
            r#"{"url":"https://fallback.example","token":"rdm_fallback_tok"}"#,
        )
        .unwrap();

        // 1) Sans fichier sauvegarde, repli sur client.json.
        let (cfg0, src0) =
            KairnClientConfig::load_from_paths(Some(&saved), None, Some(&client_json));
        assert_eq!(src0, KairnConfigSource::ClientJson);
        assert_eq!(cfg0.unwrap().base_url, "https://fallback.example");

        // 2) Sauvegarde en 0600 -> prioritaire sur client.json et env.
        save_config_to_path(
            &saved,
            "https://roadmap.cartae.app/".into(),
            "rdm_secret_saved".into(),
        )
        .expect("sauvegarde valide");
        let mode = fs::metadata(&saved).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "permissions strictes 0600 attendues");
        let (cfg1, src1) = KairnClientConfig::load_from_paths(
            Some(&saved),
            Some(("https://env.example".into(), "rdm_env".into())),
            Some(&client_json),
        );
        assert_eq!(src1, KairnConfigSource::SavedConfig);
        assert_eq!(cfg1.unwrap().base_url, "https://roadmap.cartae.app");

        // 3) Deliaison -> disabled:true sans jeton sur disque, bloque le repli.
        unlink_config_at_path(&saved).expect("unlink valide");
        let raw = fs::read_to_string(&saved).unwrap();
        assert!(
            !raw.contains("rdm_secret_saved"),
            "jeton doit disparaitre du disque"
        );
        let (cfg2, src2) = KairnClientConfig::load_from_paths(
            Some(&saved),
            Some(("https://env.example".into(), "rdm_env".into())),
            Some(&client_json),
        );
        assert_eq!(src2, KairnConfigSource::Unlinked);
        assert!(cfg2.is_none());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn spec324_lot4_test_connection_reports_ok_and_auth_refusal() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let _srv = std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let mut reply_stream = stream.try_clone().unwrap();
                let (head, _body) = read_http_request(stream);
                let resp = if head
                    .to_ascii_lowercase()
                    .contains("authorization: bearer rdm_good")
                {
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 17\r\n\r\n{\"items\":[{},{}]}"
                } else {
                    "HTTP/1.1 401 Unauthorized\r\nContent-Length: 2\r\n\r\n{}"
                };
                let _ = reply_stream.write_all(resp.as_bytes());
            }
        });

        let ok_cfg =
            KairnClientConfig::from_parts(format!("http://{addr}"), "rdm_good".into()).unwrap();
        let ok_res = test_connection_with_config(&ok_cfg, 2);
        assert!(ok_res.ok, "connexion valide attendue : {ok_res:?}");
        assert_eq!(ok_res.http_status, Some(200));
        assert_eq!(ok_res.active_count, Some(2));
        assert!(!ok_res.message.contains("rdm_good"));

        let bad_cfg =
            KairnClientConfig::from_parts(format!("http://{addr}"), "rdm_bad_secret".into())
                .unwrap();
        let bad_res = test_connection_with_config(&bad_cfg, 2);
        assert!(!bad_res.ok);
        assert_eq!(bad_res.http_status, Some(401));
        assert!(!bad_res.message.contains("rdm_bad_secret"));
    }

    #[test]
    fn spec324_lot4_presence_v1_1_graph_sanitizes_and_emits_step_transitions() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let received = Arc::new(Mutex::new(Vec::<Value>::new()));
        let rec_clone = Arc::clone(&received);
        let _srv = std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let mut reply_stream = stream.try_clone().unwrap();
                let (_head, body) = read_http_request(stream);
                if let Ok(json) = serde_json::from_str::<Value>(&body) {
                    rec_clone.lock().unwrap().push(json);
                }
                let _ = reply_stream
                    .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 11\r\n\r\n{\"ok\":true}");
            }
        });

        let cfg =
            KairnClientConfig::from_parts(format!("http://{addr}"), "rdm_v11".into()).unwrap();
        let dispatcher = KairnPresenceDispatcher::spawn(cfg, 60, [60, 120, 300], 2);

        let make_ev = |step1_status: &str| KairnPresenceEvent {
            project_id: "bridget".into(),
            item_id: "RM-30".into(),
            state: "running".into(),
            phase: Some("impl".into()),
            iteration: None,
            max_iterations: None,
            agent_id: "agent-1".into(),
            graph_id: Some("graph-v11".into()),
            task_id: Some("task-1".into()),
            console_url: Some("https://console.cartae.app/?view=activity&graph=graph-v11".into()),
            observed_at: now_unix(),
            graph: Some(KairnPresenceGraph {
                title: "Fuite /Users/moi/secret rdm_abc".into(),
                status: "running".into(),
                steps: (0..260)
                    .map(|i| KairnPresenceGraphStep {
                        step_id: format!("step-{i}"),
                        label: if i == 0 {
                            "Corriger /home/moi/code".into()
                        } else {
                            format!("Etape valide {i}")
                        },
                        status: if i == 0 {
                            step1_status.into()
                        } else {
                            "pending".into()
                        },
                        depends_on: if i == 0 {
                            vec![]
                        } else {
                            vec!["step-0".into()]
                        },
                        phase: Some("producing".into()),
                        iteration: Some(1),
                        max_iterations: Some(3),
                    })
                    .collect(),
            }),
        };

        // Meme state/phase global mais step-0 passe de running a completed -> 2 envois distincts !
        dispatcher.try_emit(make_ev("running"));
        dispatcher.try_emit(make_ev("running")); // doublon identique deduplique
        dispatcher.try_emit(make_ev("completed"));

        for _ in 0..30 {
            if received.lock().unwrap().len() >= 2 {
                break;
            }
            std::thread::sleep(Duration::from_millis(30));
        }
        std::thread::sleep(Duration::from_millis(80));
        let items = received.lock().unwrap();
        assert_eq!(
            items.len(),
            2,
            "transition d'etape doit contourner la dedup 60 s"
        );
        let g = &items[0]["graph"];
        assert_eq!(g["title"], "Graphe Bridget");
        assert_eq!(
            g["steps"].as_array().unwrap().len(),
            256,
            "borne a 256 etapes"
        );
        assert_eq!(
            g["steps"][0]["label"], "step 0",
            "chemin prive remplace par libelle sur"
        );
        assert_eq!(g["steps"][0]["status"], "running");
        assert_eq!(items[1]["graph"]["steps"][0]["status"], "completed");
        assert!(!items[0].to_string().contains("/Users/moi"));
        assert!(!items[0].to_string().contains("/home/moi"));
        assert!(!items[0].to_string().contains("rdm_abc"));
    }
}
