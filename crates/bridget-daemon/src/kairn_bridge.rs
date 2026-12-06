//! Pont opt-in a couplage lache entre Bridget et Kairn (Spec 323).
//!
//! Principes invariants (4 lignes rouges) :
//! - Strictement opt-in (actif uniquement si ROADMAP_URL+ROADMAP_TOKEN ou
//!   ~/.config/roadmap/client.json sont presents et valides).
//! - Jamais bloquant : emission asynchrone via canal borne `try_send` sur un
//!   thread dedie, timeout HTTP strict <= 2 s et coupe-circuit exponentiel.
//! - Payload strictement ferme pour `POST /api/presence` (aucun prompt, aucun
//!   chemin prive, aucun secret) et lecture seule pour `GET /api/taxonomy/global`.
//! - Aucune modification de statut metier Kairn (`sur_main`/`en_prod`), aucune
//!   ecriture dans `A arbitrer`, aucun secret journalise.

use bridget_transport::poison::RecoverPoison;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::fmt;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex, mpsc};
use std::time::{SystemTime, UNIX_EPOCH};

static PRESENCE_SENT_COUNT: AtomicU64 = AtomicU64::new(0);
static PRESENCE_ERROR_COUNT: AtomicU64 = AtomicU64::new(0);
static PRESENCE_CIRCUIT_OPEN_UNTIL: AtomicI64 = AtomicI64::new(0);

const HTTP_TIMEOUT_SECS: u64 = 2;
const MAX_TAXONOMY_BYTES: usize = 512 * 1024;
const CHANNEL_CAPACITY: usize = 64;
const DEFAULT_DEDUP_WINDOW_SECS: i64 = 60;
const MAX_TRACKED_KEYS: usize = 512;
const CIRCUIT_FAILURE_THRESHOLD: u32 = 3;
const DEFAULT_CIRCUIT_BACKOFF_SECS: [i64; 3] = [60, 120, 300];
const DEFAULT_TAXONOMY_TTL_SECS: i64 = 900;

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
            Some((h, port)) => (h, !port.is_empty() && port.bytes().all(|b| b.is_ascii_digit())),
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
    !token.is_empty()
        && token.len() <= 256
        && token.bytes().all(|b| b > 0x20 && b != 0x7f)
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

    pub(crate) fn load_opt_in() -> Option<Self> {
        if let (Ok(url), Ok(token)) = (
            std::env::var("ROADMAP_URL"),
            std::env::var("ROADMAP_TOKEN"),
        ) && let Some(cfg) = Self::from_parts(url, token)
        {
            return Some(cfg);
        }
        let home = std::env::var_os("HOME")?;
        let path = PathBuf::from(home)
            .join(".config")
            .join("roadmap")
            .join("client.json");
        let raw = std::fs::read_to_string(path).ok()?;
        let parsed: RoadmapClientFile = serde_json::from_str(&raw).ok()?;
        Self::from_parts(parsed.url, parsed.token)
    }

    fn bearer_header(&self) -> String {
        format!("Bearer {}", self.token)
    }
}

/// Payload strictement ferme emis vers `POST /api/presence` de Kairn.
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
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct DedupEntry {
    state: String,
    phase: Option<String>,
    iteration: Option<u32>,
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
            p.truncate(64);
        }
        event.agent_id.truncate(128);
        if let Some(ref mut g) = event.graph_id {
            g.truncate(128);
        }
        if let Some(ref mut t) = event.task_id {
            t.truncate(128);
        }
        if let Some(ref u) = event.console_url
            && !is_valid_http_authority(u, true, 512)
        {
            event.console_url = None;
        }
        let key = (event.project_id.clone(), event.item_id.clone());
        if let Some(prev) = last_sent.get(&key) {
            if prev.state == "finished" && event.state == "finished" {
                continue;
            }
            let same_shape = prev.state == event.state
                && prev.phase == event.phase
                && prev.iteration == event.iteration;
            if same_shape && now.saturating_sub(prev.sent_at) < dedup_window_secs {
                continue;
            }
        }
        let Ok(body) = serde_json::to_vec(&event) else {
            continue;
        };
        let resp = minreq::post(&endpoint)
            .with_header("Authorization", &auth)
            .with_header("Content-Type", "application/json")
            .with_timeout(timeout_secs)
            .with_max_redirects(0)
            .with_body(body)
            .send();
        let ok = resp.is_ok_and(|r| (200..=299).contains(&r.status_code));
        if ok {
            consecutive_failures = 0;
            circuit_open_until = 0;
            PRESENCE_SENT_COUNT.fetch_add(1, Ordering::Relaxed);
            PRESENCE_CIRCUIT_OPEN_UNTIL.store(0, Ordering::Relaxed);
            if last_sent.len() >= MAX_TRACKED_KEYS && !last_sent.contains_key(&key) {
                last_sent.clear();
            }
            last_sent.insert(
                key,
                DedupEntry {
                    state: event.state,
                    phase: event.phase,
                    iteration: event.iteration,
                    sent_at: now,
                },
            );
        } else {
            consecutive_failures = consecutive_failures.saturating_add(1);
            PRESENCE_ERROR_COUNT.fetch_add(1, Ordering::Relaxed);
            if consecutive_failures >= CIRCUIT_FAILURE_THRESHOLD {
                let step = (consecutive_failures - CIRCUIT_FAILURE_THRESHOLD) as usize;
                let pause = backoff_secs[step.min(backoff_secs.len() - 1)];
                circuit_open_until = now.saturating_add(pause);
                PRESENCE_CIRCUIT_OPEN_UNTIL.store(circuit_open_until, Ordering::Relaxed);
            }
        }
    }
}

static GLOBAL_PRESENCE: LazyLock<Option<KairnPresenceDispatcher>> = LazyLock::new(|| {
    KairnClientConfig::load_opt_in().map(|cfg| {
        KairnPresenceDispatcher::spawn(
            cfg,
            DEFAULT_DEDUP_WINDOW_SECS,
            DEFAULT_CIRCUIT_BACKOFF_SECS,
            HTTP_TIMEOUT_SECS,
        )
    })
});

/// Emet un signal de presence vers Kairn si le pont est configure en opt-in.
/// Zero blocage, zero allocation reseau si non configure.
pub(crate) fn emit_presence(event: KairnPresenceEvent) {
    if let Some(dispatcher) = GLOBAL_PRESENCE.as_ref() {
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
    fetched_at: Option<i64>,
    taxonomy: Option<Value>,
    last_attempt_at: i64,
}

/// Cache lecture seule de `GET /api/taxonomy/global` (TTL 15 min, non bloquant).
pub(crate) struct KairnTaxonomyCache {
    config: Option<KairnClientConfig>,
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
            config,
            ttl_secs,
            retry_cooldown_secs,
            timeout_secs,
            inner: Arc::new(Mutex::new(TaxonomyInner {
                fetched_at: None,
                taxonomy: None,
                last_attempt_at: 0,
            })),
            refresh_in_flight: Arc::new(AtomicBool::new(false)),
        }
    }

    pub(crate) fn is_configured(&self) -> bool {
        self.config.is_some()
    }

    /// Retourne immediatement le cache courant (0 I/O reseau) et declenche au
    /// plus un rafraichissement asynchrone si le cache est perime.
    pub(crate) fn snapshot_nonblocking(&self) -> KairnTaxonomySnapshot {
        let Some(cfg) = self.config.as_ref() else {
            return KairnTaxonomySnapshot {
                status: "disabled".into(),
                fetched_at: None,
                base_url: None,
                taxonomy: None,
            };
        };
        let now = now_unix();
        let (snapshot, needs_refresh) = {
            let guard = self.inner.lock().recover_poison();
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
                !fresh && cooldown_ok,
            )
        };
        if needs_refresh
            && self
                .refresh_in_flight
                .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
                .is_ok()
        {
            let cfg_clone = cfg.clone();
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
        if let Some(cfg) = self.config.as_ref() {
            fetch_taxonomy_into(cfg, &self.inner, self.timeout_secs);
        }
    }
}

fn fetch_taxonomy_into(
    cfg: &KairnClientConfig,
    inner: &Mutex<TaxonomyInner>,
    timeout_secs: u64,
) {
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
        guard.fetched_at = Some(now_unix());
        guard.taxonomy = Some(parsed);
    }
}

static GLOBAL_TAXONOMY: LazyLock<KairnTaxonomyCache> = LazyLock::new(|| {
    KairnTaxonomyCache::new(
        KairnClientConfig::load_opt_in(),
        DEFAULT_TAXONOMY_TTL_SECS,
        30,
        HTTP_TIMEOUT_SECS,
    )
});

pub(crate) fn is_kairn_configured() -> bool {
    GLOBAL_TAXONOMY.is_configured()
}

pub(crate) fn taxonomy_snapshot_nonblocking() -> KairnTaxonomySnapshot {
    GLOBAL_TAXONOMY.snapshot_nonblocking()
}

/// Etat lecture seule du pont Kairn expose dans la console (Spec 324, zero secret).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct KairnBridgeStatus {
    pub configured: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_url: Option<String>,
    /// "disabled" | "active" | "circuit_open"
    pub presence_state: String,
    pub presence_sent_count: u64,
    pub presence_error_count: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub circuit_open_until: Option<i64>,
    pub taxonomy_status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub taxonomy_fetched_at: Option<i64>,
    pub taxonomy_families_count: usize,
}

pub(crate) fn bridge_status_nonblocking() -> KairnBridgeStatus {
    let snap = taxonomy_snapshot_nonblocking();
    let configured = is_kairn_configured();
    let now = now_unix();
    let open_until = PRESENCE_CIRCUIT_OPEN_UNTIL.load(Ordering::Relaxed);
    let presence_state = if !configured {
        "disabled"
    } else if open_until > now {
        "circuit_open"
    } else {
        "active"
    };
    let taxonomy_families_count = snap
        .taxonomy
        .as_ref()
        .and_then(|v| v.get("familles").or_else(|| v.get("transverses")))
        .and_then(Value::as_array)
        .map(Vec::len)
        .unwrap_or(0);
    KairnBridgeStatus {
        configured,
        base_url: snap.base_url,
        presence_state: presence_state.into(),
        presence_sent_count: PRESENCE_SENT_COUNT.load(Ordering::Relaxed),
        presence_error_count: PRESENCE_ERROR_COUNT.load(Ordering::Relaxed),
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
        assert!(KairnClientConfig::from_parts("javascript:alert(1)".into(), "rdm_123".into()).is_none());
        assert!(KairnClientConfig::from_parts("http://localhost.evil.com".into(), "rdm_123".into()).is_none());
        assert!(KairnClientConfig::from_parts("http://127.0.0.1.evil.com".into(), "rdm_123".into()).is_none());
        assert!(KairnClientConfig::from_parts("http://127.0.0.1:80@evil.com".into(), "rdm_123".into()).is_none());
        assert!(KairnClientConfig::from_parts("https://user@roadmap.cartae.app".into(), "rdm_123".into()).is_none());
        assert!(KairnClientConfig::from_parts("https://roadmap.cartae.app?x=1".into(), "rdm_123".into()).is_none());
        assert!(KairnClientConfig::from_parts("https://roadmap.cartae.app".into(), "".into()).is_none());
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
        let cfg = KairnClientConfig::from_parts(format!("http://{}", addr), "rdm_tok".into()).unwrap();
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

        let cfg =
            KairnClientConfig::from_parts(format!("http://{}", addr), "rdm_tax_tok".into()).unwrap();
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
}
