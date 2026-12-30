//! Observation et projection unifiée des quotas restants par abonnement (`bridget usage`).
//!
//! Principes :
//! - Aucun jeton LLM consommé :
//!   - **Codex (OpenAI)** : sonde JSON-RPC officielle `codex app-server` → `account/rateLimits/read`
//!     (~0,6 s, 0 jeton, incluant `accountId`, fenêtres 5h/7j et `rateLimitResetCredits`).
//!   - **Antigravity (Google)** : sonde CLI officielle `agy -p /usage --output-format json`
//!     (~1,7 s, `num_turns: 0`, `total_tokens: 0`, pools `Gemini Models` et `Claude and GPT models`
//!     sur 5h et 7j).
//!   - **Claude (Anthropic)** : capture passive via StatusLine officiel (`bridget hook claude-statusline`,
//!     y compris sur sessions interactives) et `rate_limit_event` (`stream-json`).
//!   - **Cursor** : sonde légère (0 jeton) via l'API `DashboardService/GetCurrentPeriodUsage`
//!     avec le jeton local (`~/.config/cursor/auth.json` ou trousseau macOS), repli auth CLI.
//!   - **GLM (gclaude / Z.ai)** : sonde légère (0 jeton) via `/api/monitor/usage/quota/limit`
//!     avec `ZAI_API_KEY` (env, `~/.config/bridget/zai.key` ou trousseau macOS), repli présence profil.
//! - Déduplication automatique des comptes partagés entre serveurs (par `accountId` Codex et
//!   empreinte de pools Antigravity), cache privé `usage-quotas.json` (`0600`, TTL 5 min),
//!   historique léger `usage-history.jsonl` (`0600`, borné 7j / 16 384 points) pour les courbes et projections,
//!   agrégation de capacité par fournisseur (style CPAMC) et alertes seuil bas (<= 15 %).

use crate::accounts_connect::{ConnectionTarget, load_fleet_connections_with_machines};
use crate::cli_table::table_println as println;
use bridget_transport::protocol::{
    CommunicationDirectoryScope, DaemonToWrapper, RateLimitFact, RateLimitSource,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub(crate) const USAGE_CACHE_TTL_SECS: u64 = 300;
const ROUTING_POSITIVE_CACHE_MAX_AGE_SECS: i64 = 1800;
const ROUTING_UNKNOWN_EXHAUSTION_TTL_SECS: i64 = 300;
const ROUTING_UNATTRIBUTED_EXHAUSTION_MAX_AGE_SECS: i64 = 1800;
const CODEX_PROBE_TIMEOUT_SECS: u64 = 6;
const AGY_PROBE_TIMEOUT_SECS: u64 = 12;
const CLAUDE_AUTH_PROBE_TIMEOUT_SECS: u64 = 5;
const CURSOR_PROBE_TIMEOUT_SECS: u64 = 6;
const PASSIVE_FLUSH_MIN_INTERVAL_SECS: i64 = 10;
const HISTORY_MIN_INTERVAL_SECS: i64 = 900;
const HISTORY_MAX_AGE_SECS: i64 = 90 * 24 * 3600;
const HISTORY_MAX_LINES: usize = 131_072;
const TRAJECTORY_MAX_POINTS: usize = 96;
const LOW_QUOTA_ALERT_THRESHOLD_PCT: u8 = 15;

static CACHE_LOCK: Mutex<i64> = Mutex::new(0);
static BG_REFRESH_IN_FLIGHT: AtomicBool = AtomicBool::new(false);
static BG_REFRESH_LAST_SECS: AtomicI64 = AtomicI64::new(0);

#[derive(Clone)]
struct RoutingCacheSnapshot {
    path: PathBuf,
    mtime: Option<SystemTime>,
    len: u64,
    cache: UsageCacheFile,
}

static ROUTING_CACHE_SNAPSHOT: OnceLock<Mutex<Option<RoutingCacheSnapshot>>> = OnceLock::new();

fn load_routing_cache_cached(path: &Path) -> Option<UsageCacheFile> {
    let meta = fs::metadata(path).ok()?;
    let mtime = meta.modified().ok();
    let len = meta.len();
    let slot = ROUTING_CACHE_SNAPSHOT.get_or_init(|| Mutex::new(None));
    if let Ok(guard) = slot.lock()
        && let Some(snap) = guard.as_ref()
        && snap.path == path
        && snap.mtime == mtime
        && snap.len == len
    {
        return Some(snap.cache.clone());
    }
    let cache = load_cache_from(path);
    if let Ok(mut guard) = slot.lock() {
        *guard = Some(RoutingCacheSnapshot {
            path: path.to_path_buf(),
            mtime,
            len,
            cache: cache.clone(),
        });
    }
    Some(cache)
}

fn entry_credits_usable(entry: &CachedQuotaEntry) -> bool {
    entry.credits_unlimited
        || entry
            .credits_balance
            .as_deref()
            .and_then(|raw| raw.trim().parse::<f64>().ok())
            .is_some_and(|val| val > 0.0)
}

fn normalized_profile_key(profile_dir: Option<&str>) -> Option<&str> {
    profile_dir
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "default")
}

/// Détermine si une fenêtre correspond au sous-quota Claude Fable (plafonné à 50 % du 7j).
pub(crate) fn is_claude_fable_window_key(window_key: &str, window_pool: Option<&str>) -> bool {
    let key_lower = window_key.to_ascii_lowercase();
    let pool_lower = window_pool.unwrap_or("").to_ascii_lowercase();
    key_lower == "seven_day_fable"
        || key_lower == "seven_day_overage_included"
        || key_lower.contains("fable")
        || pool_lower == "fable"
}

/// Détermine si une fenêtre Claude est un sous-plafond spécifique à un modèle (Fable, Opus ou Sonnet)
/// qui ne doit jamais bloquer les autres modèles du même abonnement.
fn is_claude_scoped_model_window(window_key: &str, window_pool: Option<&str>) -> bool {
    if is_claude_fable_window_key(window_key, window_pool) {
        return true;
    }
    let key_lower = window_key.to_ascii_lowercase();
    let pool_lower = window_pool.unwrap_or("").to_ascii_lowercase();
    matches!(key_lower.as_str(), "seven_day_opus" | "seven_day_sonnet")
        || matches!(pool_lower.as_str(), "opus" | "sonnet")
}

/// Détermine si une fenêtre de quota du cache correspond au pool demandé pour un moteur donné.
/// - Sur Antigravity, les pools `gemini` et `3p` (Claude/GPT) sont indépendants.
/// - Sur Claude, le sous-compteur Fable (`seven_day_fable` / `seven_day_overage_included`,
///   plafonné à 50 % de l'abonnement hebdomadaire) s'applique uniquement au pool `fable`
///   en plus des fenêtres globales (`five_hour`, `seven_day`). Un épuisement de Fable
///   ne bloque jamais Opus, Sonnet ni Haiku (`default`).
fn window_matches_routing_pool(
    engine: &str,
    window_key: &str,
    window_pool: Option<&str>,
    target_pool: &str,
) -> bool {
    let key_lower = window_key.to_ascii_lowercase();
    let pool_lower = window_pool.unwrap_or("").to_ascii_lowercase();
    if engine == "claude" {
        return match target_pool {
            "fable" => {
                !matches!(key_lower.as_str(), "seven_day_opus" | "seven_day_sonnet")
                    && !matches!(pool_lower.as_str(), "opus" | "sonnet")
            }
            _ => !is_claude_scoped_model_window(window_key, window_pool),
        };
    }
    if engine != "antigravity" || target_pool == "default" {
        return true;
    }
    match target_pool {
        "gemini" => key_lower.starts_with("gemini") || pool_lower.contains("gemini"),
        "3p" => {
            key_lower.starts_with("3p")
                || pool_lower.contains("claude")
                || pool_lower.contains("gpt")
                || pool_lower.contains("3p")
        }
        _ => true,
    }
}

/// Projette le cache 0-jeton `usage-quotas.json` vers un fait `Quota` exploitable
/// par le routage (`observe_routing_candidates_for_project`) :
/// - bloque immédiatement toute connexion dont une fenêtre active du pool demandé est à 100 % /
///   `rejected` / `rate_limit_reached` (sans crédits Codex utilisables), y compris pour les profils
///   frères partageant le même `account_id` attesté ;
/// - fournit le `used_percent` réel (si observé depuis <= 30 min) afin que les connexions saines
///   reçoivent leur véritable score `quota_remaining`.
fn is_corrupted_unknown_allowed(wkey: &str, win: &CachedWindow) -> bool {
    wkey == "unknown"
        && !matches!(win.status.as_str(), "rejected" | "rate_limit_reached")
        && win.used_percent.is_some_and(|p| p >= 100)
}

pub(crate) fn routing_quota_from_cache_at(
    path: &Path,
    connection_id: &str,
    engine: &str,
    machine_id: &str,
    profile_dir: Option<&str>,
    now: i64,
) -> Option<crate::provider_limits::Quota> {
    routing_quota_from_cache_for_model_at(
        path,
        connection_id,
        engine,
        machine_id,
        profile_dir,
        None,
        now,
    )
}

/// Adresse du compte et part de quota restante déjà mesurées, sans aucune sonde.
/// `Err` : connexion constatée déconnectée. Un quota jamais mesuré rend `None`.
pub(crate) fn measured_account(
    path: &Path,
    target: &ConnectionTarget,
    model: &str,
    now: i64,
) -> Result<(Option<String>, Option<u8>), ()> {
    let engine = if is_glm_target(target) {
        "glm"
    } else {
        target.engine.as_str()
    };
    let Some(cache) = load_routing_cache_cached(path) else {
        return Ok((None, None));
    };
    let entries = collect_identity_safe_entries(
        &cache,
        engine,
        &target.connection_id,
        &target.machine_id,
        target.profile_dir.as_deref(),
    );
    let profile = normalized_profile_key(target.profile_dir.as_deref());
    let own: Vec<_> = entries
        .iter()
        .filter(|entry| {
            entry.connection_id.as_deref() == Some(&target.connection_id)
                || (entry.machine_id == target.machine_id
                    && normalized_profile_key(entry.profile_dir.as_deref()) == profile)
        })
        .collect();
    if !own.is_empty() && own.iter().all(|entry| entry.logged_in == Some(false)) {
        return Err(());
    }
    let pool = crate::account_yield::pool_for_model(engine, Some(model));
    // Un même compte est relevé sur plusieurs machines : le relevé le plus récent vaut.
    let mut latest: BTreeMap<&str, &CachedWindow> = BTreeMap::new();
    for (key, window) in entries.iter().flat_map(|entry| &entry.windows) {
        // Quota d'outils, sans rapport avec les réponses.
        if key == "mcp_monthly"
            || is_cached_window_expired(window, now)
            || !window_matches_routing_pool(engine, key, window.pool.as_deref(), pool)
        {
            continue;
        }
        let known = latest.entry(key).or_insert(window);
        if window.observed_at > known.observed_at {
            *known = window;
        }
    }
    let used = latest
        .values()
        .filter_map(|window| match window.status.as_str() {
            "rejected" | "rate_limit_reached" => Some(100),
            _ => window.used_percent,
        })
        .max();
    let used = used.filter(|used| *used < 100 || !entries.iter().any(|e| entry_credits_usable(e)));
    let email = entries.iter().find_map(|entry| entry.account_email.clone());
    Ok((email, used.map(|used| 100 - used.min(100))))
}

fn is_weekly_window_key(wkey: &str) -> bool {
    wkey.starts_with("seven_day")
        || wkey == "weekly"
        || wkey == "secondary"
        || wkey.ends_with("-weekly")
}

fn normalized_entry_account_id(entry: &CachedQuotaEntry) -> Option<&str> {
    entry
        .account_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn normalized_entry_account_email(entry: &CachedQuotaEntry) -> Option<String> {
    entry
        .account_email
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_ascii_lowercase)
}

fn entries_have_conflicting_identity(a: &CachedQuotaEntry, b: &CachedQuotaEntry) -> bool {
    let same_email = match (
        normalized_entry_account_email(a),
        normalized_entry_account_email(b),
    ) {
        (Some(a), Some(b)) if a != b => return true,
        (Some(_), Some(_)) => true,
        _ => false,
    };
    let (Some(id_a), Some(id_b)) = (
        normalized_entry_account_id(a),
        normalized_entry_account_id(b),
    ) else {
        return false;
    };
    // Antigravity calcule ces empreintes d’après les dates de recharge.
    // Deux relevés du même compte peuvent avoir des dates différentes.
    let same_antigravity_account = same_email
        && a.engine == "antigravity"
        && b.engine == "antigravity"
        && id_a.starts_with("agy:")
        && id_b.starts_with("agy:");
    id_a != id_b && !same_antigravity_account
}

/// Extrait le prefixe commun d'un compte isole multi-machines (ex. `account-antigravity-gmail-monordinateur`
/// sur `monordinateur` -> `account-antigravity-gmail`) afin que la sonde fraiche d'une machine (ex. `cartae`)
/// protege immediatement les autres machines partageant exactement le meme compte isole.
fn isolated_account_slot_key(connection_id: &str, machine_id: &str) -> Option<String> {
    let cid = connection_id.trim().to_ascii_lowercase();
    if !cid.starts_with("account-") {
        return None;
    }
    let mach = machine_id.trim().to_ascii_lowercase();
    if mach.is_empty() {
        return None;
    }
    let suffix = format!("-{mach}");
    let prefix = cid.strip_suffix(&suffix)?;
    (!prefix.is_empty()).then(|| prefix.to_string())
}

/// Collecte les entrees de cache appartenant reellement a une connexion sans jamais melanger
/// deux comptes attestes distincts (meme s'ils portent le meme prefixe de slot entre machines).
fn collect_identity_safe_entries<'a>(
    cache: &'a UsageCacheFile,
    target_engine: &str,
    connection_id: &str,
    machine_id: &str,
    profile_dir: Option<&str>,
) -> Vec<&'a CachedQuotaEntry> {
    let target_profile = normalized_profile_key(profile_dir);
    let mut matched: Vec<&CachedQuotaEntry> = cache
        .entries
        .values()
        .filter(|entry| {
            if entry.engine.to_ascii_lowercase() != target_engine {
                return false;
            }
            if entry.connection_id.as_deref() == Some(connection_id) {
                return true;
            }
            entry.machine_id == machine_id
                && normalized_profile_key(entry.profile_dir.as_deref()) == target_profile
        })
        .collect();

    // Si l'entree directe n'a aucune identite attestee (`account_id` ni `account_email`),
    // retomber sur le meme prefixe de slot isole (`account-antigravity-gmail-*`), uniquement
    // lorsque les entrees attestees de ce slot ne se contredisent pas entre elles.
    let direct_has_identity = matched.iter().any(|e| {
        normalized_entry_account_id(e).is_some() || normalized_entry_account_email(e).is_some()
    });
    if !direct_has_identity
        && let Some(slot_key) = isolated_account_slot_key(connection_id, machine_id)
    {
        let slot_entries: Vec<&CachedQuotaEntry> = cache
            .entries
            .values()
            .filter(|entry| {
                entry.engine.to_ascii_lowercase() == target_engine
                    && entry
                        .connection_id
                        .as_deref()
                        .and_then(|cid| isolated_account_slot_key(cid, &entry.machine_id))
                        .as_deref()
                        == Some(slot_key.as_str())
            })
            .collect();
        let slot_has_identity_conflict = slot_entries.iter().enumerate().any(|(i, a)| {
            slot_entries[i + 1..]
                .iter()
                .any(|b| entries_have_conflicting_identity(a, b))
        });
        if !slot_has_identity_conflict {
            for entry in slot_entries {
                if !matched
                    .iter()
                    .any(|existing| std::ptr::eq(*existing, entry))
                {
                    matched.push(entry);
                }
            }
        }
    }

    if matched.is_empty() {
        return matched;
    }

    // Si une entree retenue porte un `account_id` ou un `account_email` atteste, inclure
    // uniquement les entrees du meme fournisseur partageant exactement cette identite
    // (et sans conflit entre `account_id` et `account_email`). Ainsi un slot `invitee`
    // connecte a `compte-a@example.com` sur une machine herite du quota reel de
    // `compte-a@example.com` et ne contamine jamais `compte-d@example.com` ailleurs.
    let account_ids: BTreeSet<&str> = matched
        .iter()
        .filter_map(|e| normalized_entry_account_id(e))
        .collect();
    let account_emails: BTreeSet<String> = matched
        .iter()
        .filter_map(|e| normalized_entry_account_email(e))
        .collect();
    if !account_ids.is_empty() || !account_emails.is_empty() {
        for entry in cache.entries.values() {
            if entry.engine.to_ascii_lowercase() != target_engine {
                continue;
            }
            let conflicts = matched
                .iter()
                .any(|existing| entries_have_conflicting_identity(existing, entry));
            if conflicts {
                continue;
            }
            let same_id = !account_ids.is_empty()
                && normalized_entry_account_id(entry).is_some_and(|acc| account_ids.contains(acc));
            let same_email = !account_emails.is_empty()
                && normalized_entry_account_email(entry)
                    .is_some_and(|em| account_emails.contains(&em));
            if (same_id || same_email)
                && !matched
                    .iter()
                    .any(|existing| std::ptr::eq(*existing, entry))
            {
                matched.push(entry);
            }
        }
    }
    matched
}

pub(crate) fn routing_quota_from_cache_for_model_at(
    path: &Path,
    connection_id: &str,
    engine: &str,
    machine_id: &str,
    profile_dir: Option<&str>,
    model: Option<&str>,
    now: i64,
) -> Option<crate::provider_limits::Quota> {
    let cache = load_routing_cache_cached(path)?;
    let target_engine = engine.to_ascii_lowercase();
    let target_pool = model.map(|m| crate::account_yield::pool_for_model(&target_engine, Some(m)));

    let matched = collect_identity_safe_entries(
        &cache,
        &target_engine,
        connection_id,
        machine_id,
        profile_dir,
    );
    if matched.is_empty() {
        return None;
    }

    // Le quota se partage entre machines d'un même compte, mais la connexion est propre
    // à chaque profil : un profil constaté déconnecté bloque même si le compte est
    // connecté ailleurs (cartae, 10/12/2026 : profil Codex vide, compte actif sur
    // ksstore et le Mac, missions envoyées sur cartae et refusées en 401).
    let direct_logged_out = {
        let target_profile = normalized_profile_key(profile_dir);
        let direct: Vec<&CachedQuotaEntry> = matched
            .iter()
            .copied()
            .filter(|entry| {
                entry.connection_id.as_deref() == Some(connection_id)
                    || (entry.machine_id == machine_id
                        && normalized_profile_key(entry.profile_dir.as_deref()) == target_profile)
            })
            .collect();
        !direct.is_empty() && direct.iter().all(|entry| entry.logged_in == Some(false))
    };

    if direct_logged_out || matched.iter().all(|entry| entry.logged_in == Some(false)) {
        // Compte constaté déconnecté : bloquer le lancement plutôt que rendre un
        // quota inconnu, que le routage traitait comme disponible (cartae, 10/12/2026 :
        // missions Codex envoyées vers un profil sans auth.json, échec 401).
        let observed_at = matched
            .iter()
            .map(|entry| entry.auth_checked_at.unwrap_or(entry.observed_at))
            .max()
            .unwrap_or(0);
        return Some(crate::provider_limits::Quota {
            windows: Vec::new(),
            exhausted: false,
            launch_blocked: true,
            credits: None,
            limit_reached: false,
            resets_at: None,
            observed_at,
        });
    }

    // Pour chaque fenêtre du pool ciblé, conserver l'observation la plus récente non expirée.
    let mut best_windows: BTreeMap<&str, (&CachedWindow, &CachedQuotaEntry)> = BTreeMap::new();
    for entry in &matched {
        for (wkey, win) in &entry.windows {
            if let Some(pool) = target_pool {
                if !window_matches_routing_pool(&target_engine, wkey, win.pool.as_deref(), pool) {
                    continue;
                }
            } else if target_engine == "claude"
                && is_claude_scoped_model_window(wkey, win.pool.as_deref())
            {
                // Sans modèle explicite, un sous-plafond propre à Fable ne doit pas bloquer
                // toute la connexion Claude (Opus, Sonnet et Haiku restent utilisables).
                continue;
            }
            if win.observed_at <= 0 || win.observed_at > now + 60 {
                continue;
            }
            if win.resets_at.is_some_and(|at| at <= now) {
                continue;
            }
            match best_windows.get(wkey.as_str()) {
                Some((prev, _)) if prev.observed_at >= win.observed_at => {}
                _ => {
                    best_windows.insert(wkey.as_str(), (win, entry));
                }
            }
        }
    }
    if best_windows.is_empty() {
        return None;
    }

    // Une observation hebdomadaire fraîche non épuisée (ou un tour Claude réussi `unknown=allowed`)
    // qui est strictement plus récente qu'un rejet global (`unknown` ou `seven_day`) prouve la reprise
    // du pool global. En revanche, un `seven_day` sain (ex. 74 % utilisé) ne lève jamais un blocage
    // spécifique à Fable (`seven_day_fable` / `seven_day_overage_included`, plafonné à 50 % du 7j) :
    // seule une sonde fraîche de Fable (< 100 %) ou le reset hebdomadaire lève le blocage Fable.
    let newest_fable_recovery_at = best_windows
        .iter()
        .filter_map(|(wkey, (win, _))| {
            if !is_claude_fable_window_key(wkey, win.pool.as_deref()) {
                return None;
            }
            let is_ex = matches!(win.status.as_str(), "rejected" | "rate_limit_reached")
                || win.used_percent.is_some_and(|p| p >= 100);
            if is_ex || now.saturating_sub(win.observed_at) > ROUTING_POSITIVE_CACHE_MAX_AGE_SECS {
                return None;
            }
            Some(win.observed_at)
        })
        .max();
    let newest_weekly_recovery_at = best_windows
        .iter()
        .filter_map(|(wkey, (win, _))| {
            let is_ex = matches!(win.status.as_str(), "rejected" | "rate_limit_reached")
                || (win.used_percent.is_some_and(|p| p >= 100)
                    && !is_corrupted_unknown_allowed(wkey, win));
            if is_ex || now.saturating_sub(win.observed_at) > ROUTING_POSITIVE_CACHE_MAX_AGE_SECS {
                return None;
            }
            let proves_weekly_recovery = *wkey == "seven_day"
                || *wkey == "weekly"
                || *wkey == "secondary"
                || wkey.ends_with("-weekly")
                || (target_engine == "claude" && *wkey == "unknown" && win.status == "allowed");
            proves_weekly_recovery.then_some(win.observed_at)
        })
        .max();

    let mut windows = Vec::new();
    let mut exhausted = false;
    let mut launch_blocked = false;
    let mut limit_reached = false;
    let mut resets_at: Option<i64> = None;
    let mut observed_at: Option<i64> = None;
    let mut codex_credits: Option<bridget_transport::protocol::CodexCredits> = None;

    for (wkey, (win, entry)) in &best_windows {
        let effective_used_percent = if is_corrupted_unknown_allowed(wkey, win) {
            None
        } else {
            win.used_percent
        };
        let is_exhausted = matches!(win.status.as_str(), "rejected" | "rate_limit_reached")
            || effective_used_percent.is_some_and(|p| p >= 100);
        let is_fable_win = is_claude_fable_window_key(wkey, win.pool.as_deref());
        if is_exhausted && is_fable_win {
            if newest_fable_recovery_at.is_some_and(|rec_at| rec_at > win.observed_at) {
                continue;
            }
        } else if is_exhausted
            && (*wkey == "unknown" || is_weekly_window_key(wkey))
            && newest_weekly_recovery_at.is_some_and(|rec_at| rec_at > win.observed_at)
        {
            continue;
        }
        let has_attested_account = normalized_entry_account_id(entry).is_some()
            // Un épuisement Fable daté (resets_at) d'un compte Claude connu reste valable
            // quelle que soit la dernière source de l'entrée : la source bascule entre sonde
            // OAuth et flux stream-json, et l'ancienne règle laissait admettre Fable sur un
            // compte épuisé (inc. 13/12/2026, mission aa7301c5 arrêtée en 1 s).
            || (target_engine == "claude"
                && is_fable_win
                && entry.logged_in != Some(false)
                && normalized_entry_account_email(entry).is_some());
        let fresh_enough = if is_exhausted {
            let not_expired = win.resets_at.map_or_else(
                || now.saturating_sub(win.observed_at) <= ROUTING_UNKNOWN_EXHAUSTION_TTL_SECS,
                |at| at > now,
            );
            // Une observation passive sans compte attesté (ex. machine distante non sondable
            // en SSH retour après un changement de compte) ne doit jamais verrouiller la cible
            // pendant 7 jours complets.
            not_expired
                && (has_attested_account
                    || now.saturating_sub(win.observed_at)
                        <= ROUTING_UNATTRIBUTED_EXHAUSTION_MAX_AGE_SECS)
        } else {
            now.saturating_sub(win.observed_at) <= ROUTING_POSITIVE_CACHE_MAX_AGE_SECS
        };
        if !fresh_enough {
            continue;
        }
        let credits_usable = target_engine == "codex" && entry_credits_usable(entry);
        if target_engine == "codex" && (entry.credits_unlimited || entry.credits_balance.is_some())
        {
            codex_credits = Some(bridget_transport::protocol::CodexCredits {
                has_credits: Some(credits_usable),
                unlimited: Some(entry.credits_unlimited),
                spend_control_reached: false,
            });
        }
        exhausted |= is_exhausted;
        launch_blocked |= is_exhausted && !credits_usable;
        limit_reached |= is_exhausted;
        if is_exhausted {
            resets_at = resets_at.max(win.resets_at);
        } else if resets_at.is_none() {
            resets_at = win.resets_at;
        }
        observed_at = observed_at.max(Some(win.observed_at));
        windows.push(serde_json::json!({
            "window": win.window,
            "used_percent": effective_used_percent,
            "resets_at": win.resets_at,
            "exhausted": is_exhausted,
            "observed_at": win.observed_at,
        }));
    }

    let observed_at = observed_at?;
    Some(crate::provider_limits::Quota {
        windows,
        exhausted,
        launch_blocked,
        credits: codex_credits,
        limit_reached,
        resets_at,
        observed_at,
    })
}

/// Construit les entrées `AccountYieldInput` pour les connexions candidates d'un même `engine`
/// depuis le cache 0-jeton `usage-quotas.json` (groupées par compte réel).
pub(crate) fn yield_inputs_for_connections(
    path: &Path,
    engine: &str,
    candidate_connections: &[(String, String, Option<String>)],
    now: i64,
) -> Vec<crate::account_yield::AccountYieldInput> {
    let Some(cache) = load_routing_cache_cached(path) else {
        return Vec::new();
    };
    let target_engine = engine.to_ascii_lowercase();
    struct YieldAccountAcc<'a> {
        account_key: String,
        account_label: String,
        account_email: Option<String>,
        connection_ids: Vec<String>,
        machines: Vec<String>,
        entries: Vec<&'a CachedQuotaEntry>,
    }

    let mut grouped: BTreeMap<String, YieldAccountAcc<'_>> = BTreeMap::new();

    for (cid, machine_id, profile_dir) in candidate_connections {
        let slot_key = isolated_account_slot_key(cid, machine_id);
        let mut matched_entries = collect_identity_safe_entries(
            &cache,
            &target_engine,
            cid,
            machine_id,
            profile_dir.as_deref(),
        );
        // Prioriser les sondes fraiches et attestees (`account_email` / `account_id`).
        matched_entries.sort_by(|a, b| {
            let a_att = a.account_email.is_some() || a.account_id.is_some();
            let b_att = b.account_email.is_some() || b.account_id.is_some();
            b_att
                .cmp(&a_att)
                .then_with(|| b.observed_at.cmp(&a.observed_at))
        });

        let account_email = matched_entries.iter().find_map(|e| {
            e.account_email
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
        });
        let account_id = matched_entries.iter().find_map(|e| {
            e.account_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
        });
        let account_key = account_email
            .as_deref()
            .or(account_id.as_deref())
            .map(str::to_ascii_lowercase)
            .or_else(|| slot_key.clone())
            .unwrap_or_else(|| cid.clone());

        let acc = grouped
            .entry(account_key.clone())
            .or_insert_with(|| YieldAccountAcc {
                account_key: account_key.clone(),
                account_label: account_email
                    .clone()
                    .unwrap_or_else(|| slot_key.clone().unwrap_or_else(|| cid.clone())),
                account_email: account_email.clone(),
                connection_ids: Vec::new(),
                machines: Vec::new(),
                entries: Vec::new(),
            });
        if acc.account_email.is_none() && account_email.is_some() {
            acc.account_email = account_email.clone();
            if let Some(em) = account_email {
                acc.account_label = em;
            }
        }
        if !acc.connection_ids.contains(cid) {
            acc.connection_ids.push(cid.clone());
        }
        if !acc.machines.contains(machine_id) {
            acc.machines.push(machine_id.clone());
        }
        acc.entries.extend(matched_entries);
    }

    grouped
        .into_values()
        .map(|mut acc| {
            acc.entries.sort_by(|a, b| {
                let a_att = a.account_email.is_some() || a.account_id.is_some();
                let b_att = b.account_email.is_some() || b.account_id.is_some();
                b_att
                    .cmp(&a_att)
                    .then_with(|| b.observed_at.cmp(&a.observed_at))
            });
            let mut best_wins: BTreeMap<&str, &CachedWindow> = BTreeMap::new();
            for e in &acc.entries {
                for (wkey, win) in &e.windows {
                    if win.observed_at <= 0
                        || win.observed_at > now + 60
                        || is_cached_window_expired(win, now)
                        || is_corrupted_unknown_allowed(wkey, win)
                    {
                        continue;
                    }
                    match best_wins.get(wkey.as_str()) {
                        Some(prev) if prev.observed_at >= win.observed_at => {}
                        _ => {
                            best_wins.insert(wkey.as_str(), win);
                        }
                    }
                }
            }
            let newest_authoritative_at = best_wins
                .iter()
                .filter(|(k, _)| **k != "unknown")
                .map(|(_, w)| w.observed_at)
                .max();
            let mut windows = Vec::new();
            for (wkey, win) in best_wins {
                if wkey == "unknown"
                    && newest_authoritative_at.is_some_and(|ts| ts > win.observed_at)
                {
                    continue;
                }
                let rem = win
                    .used_percent
                    .map(|u| 100u8.saturating_sub(u.min(100)))
                    .unwrap_or_else(|| {
                        if matches!(win.status.as_str(), "rejected" | "rate_limit_reached") {
                            0
                        } else {
                            100
                        }
                    });
                windows.push(crate::account_yield::YieldWindowSample {
                    window: win.window.clone(),
                    pool: win.pool.clone(),
                    remaining_percent: rem,
                    resets_at: win.resets_at,
                    status: win.status.clone(),
                });
            }
            let logged_in = if acc.entries.is_empty() {
                true
            } else {
                !acc.entries.iter().all(|e| e.logged_in == Some(false))
            };
            let freshest_resets_entry = acc
                .entries
                .iter()
                .find(|e| e.manual_resets_available.is_some());
            let manual_resets_available = freshest_resets_entry
                .and_then(|e| e.manual_resets_available)
                .unwrap_or(0);
            let manual_reset_expirations = freshest_resets_entry
                .map(|e| e.manual_reset_expirations.clone())
                .unwrap_or_default();
            crate::account_yield::AccountYieldInput {
                ends_at: None,
                account_key: acc.account_key,
                account_label: acc.account_label,
                account_email: acc.account_email,
                connection_ids: acc.connection_ids,
                machines: acc.machines,
                logged_in,
                enabled: true,
                plan_type: acc.entries.iter().find_map(|e| e.plan_type.clone()),
                monthly_price: None,
                credits_unlimited: acc.entries.iter().any(|e| e.credits_unlimited),
                manual_resets_available,
                manual_reset_expirations,
                windows,
            }
        })
        .collect()
}

/// Rafraîchit `usage-quotas.json` en arrière-plan (0 jeton LLM, cadence `USAGE_CACHE_TTL_SECS`)
/// afin que le maître dispose en continu des quotas réels de la flotte pour le routage.
pub(crate) fn maybe_spawn_background_refresh(registry_path: PathBuf) {
    if cfg!(test)
        || std::env::var("BRIDGET_DISABLE_USAGE_BG_PROBE")
            .is_ok_and(|v| matches!(v.trim(), "1" | "true" | "TRUE"))
    {
        return;
    }
    let now = now_secs();
    let last = BG_REFRESH_LAST_SECS.load(Ordering::Relaxed);
    if last > 0 && now.saturating_sub(last) < USAGE_CACHE_TTL_SECS as i64 {
        return;
    }
    if BG_REFRESH_IN_FLIGHT
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Relaxed)
        .is_err()
    {
        return;
    }
    BG_REFRESH_LAST_SECS.store(now, Ordering::Relaxed);
    if std::thread::Builder::new()
        .name("bridget-usage-probe".into())
        .spawn(move || {
            let _ = collect_usage(None, false, Some(&registry_path));
            BG_REFRESH_LAST_SECS.store(now_secs(), Ordering::Relaxed);
            BG_REFRESH_IN_FLIGHT.store(false, Ordering::Release);
        })
        .is_err()
    {
        BG_REFRESH_IN_FLIGHT.store(false, Ordering::Release);
    }
}

/// Lance un fil d'arriere-plan dans un worker distant (hors maitre) qui sonde
/// uniquement ses propres comptes locaux a 0 jeton toutes les 5 minutes et pousse les
/// quotas frais vers le maitre via `bridget.sock` (ou `bridget usage --merge-stdin`).
/// Cela permet au routeur du maitre de connaitre en continu les pools des workers derriere NAT.
pub(crate) fn spawn_worker_local_usage_reporter(machine_id: String, registry_path: PathBuf) {
    if cfg!(test)
        || crate::accounts_connect::is_local_federation_master(&machine_id)
        || std::env::var("BRIDGET_DISABLE_USAGE_BG_PROBE")
            .is_ok_and(|v| matches!(v.trim(), "1" | "true" | "TRUE"))
    {
        return;
    }
    let _ = std::thread::Builder::new()
        .name(format!("bridget-worker-usage-{machine_id}"))
        .spawn(move || {
            std::thread::sleep(Duration::from_secs(10));
            loop {
                let _ = collect_usage_targeted_inner(
                    None,
                    None,
                    false,
                    Some(&registry_path),
                    true,
                    Some(&machine_id),
                    false,
                );
                std::thread::sleep(Duration::from_secs(USAGE_CACHE_TTL_SECS));
            }
        });
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub(crate) struct QuotaWindow {
    pub window: String,
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pool: Option<String>,
    pub used_percent: Option<u8>,
    pub remaining_percent: Option<u8>,
    pub resets_at: Option<i64>,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delta_1h: Option<i16>,
    /// Compteur propre du sous-plafond chez le fournisseur, s'il diffère de l'usage effectif.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub own_used_percent: Option<u8>,
    /// Horodatage d'observation propre à cette fenêtre (évite qu'un rafraîchissement
    /// d'entrée masque une fenêtre périmée lors d'une fusion multi-machines).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub observed_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct SubscriptionQuota {
    pub id: String,
    pub engine: String,
    pub provider_label: String,
    pub account_label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_email: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub logged_in: Option<bool>,
    pub machine_id: String,
    #[serde(default)]
    pub machines: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account_id: Option<String>,
    pub connection_ids: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub plan_type: Option<String>,
    pub source_state: String,
    pub source_label: String,
    pub windows: Vec<QuotaWindow>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub credits_balance: Option<String>,
    #[serde(default)]
    pub credits_unlimited: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub manual_resets_available: Option<u32>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub manual_reset_expirations: Vec<i64>,
    pub observed_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct MachineCell {
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub extra: Option<String>,
    pub tone: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub connection_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct MachineAccountRow {
    pub machine_id: String,
    pub online: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub codex: Option<MachineCell>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub claude: Option<MachineCell>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub antigravity: Option<MachineCell>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cursor: Option<MachineCell>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct ProviderSegment {
    pub label: String,
    pub remaining_percent: Option<u8>,
    pub tone: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct ProviderTotal {
    pub key: String,
    pub engine: String,
    pub label: String,
    pub credentials_count: usize,
    pub window_label: String,
    pub remaining_sum: u32,
    pub capacity_max: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_reset_at: Option<i64>,
    pub segments: Vec<ProviderSegment>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct QuotaAlert {
    pub subscription_id: String,
    pub account_label: String,
    pub engine: String,
    pub window_label: String,
    pub remaining_percent: u8,
    pub resets_at: Option<i64>,
    pub severity: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct UsageSummary {
    pub total_subscriptions: usize,
    pub with_live_quota: usize,
    pub not_exposed: usize,
    pub exhausted: usize,
    #[serde(default)]
    pub low_quota_alerts: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct HeadroomOpportunity {
    pub subscription_id: String,
    pub engine: String,
    pub account_label: String,
    pub window_label: String,
    pub remaining_percent: u8,
    pub expected_remaining_percent: u8,
    pub lag_points: i16,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resets_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resets_in_secs: Option<i64>,
    pub urgent_expiring_soon: bool,
    pub banked_resets: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct HeadroomPolicy {
    pub batch_allowed: bool,
    pub steer_on_deplete: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_verdict: Option<String>,
    #[serde(default)]
    pub updated_at: i64,
}

impl Default for HeadroomPolicy {
    fn default() -> Self {
        Self {
            batch_allowed: true,
            steer_on_deplete: true,
            last_verdict: None,
            updated_at: 0,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct HeadroomVerdict {
    /// "go" | "caution" | "slow_down" | "unknown"
    pub verdict: String,
    pub can_run_heavy_batch: bool,
    pub batch_allowed: bool,
    pub steer_on_deplete: bool,
    pub summary_fr: String,
    pub summary_en: String,
    #[serde(default)]
    pub opportunities: Vec<HeadroomOpportunity>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct UsageReport {
    pub generated_at: i64,
    pub cache_ttl_secs: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider_filter: Option<String>,
    #[serde(default)]
    pub provider_totals: Vec<ProviderTotal>,
    #[serde(default)]
    pub alerts: Vec<QuotaAlert>,
    pub subscriptions: Vec<SubscriptionQuota>,
    #[serde(default)]
    pub machines: Vec<MachineAccountRow>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub arbitrage: Vec<crate::account_yield::EngineArbitrageRecommendation>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub headroom: Option<HeadroomVerdict>,
    pub summary: UsageSummary,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct CachedQuotaEntry {
    engine: String,
    machine_id: String,
    #[serde(default)]
    agent_type: String,
    #[serde(default)]
    connection_id: Option<String>,
    #[serde(default)]
    profile_dir: Option<String>,
    #[serde(default)]
    account_id: Option<String>,
    #[serde(default)]
    account_email: Option<String>,
    #[serde(default)]
    logged_in: Option<bool>,
    #[serde(default)]
    plan_type: Option<String>,
    #[serde(default)]
    source: String,
    #[serde(default)]
    windows: BTreeMap<String, CachedWindow>,
    #[serde(default)]
    credits_balance: Option<String>,
    #[serde(default)]
    credits_unlimited: bool,
    #[serde(default)]
    manual_resets_available: Option<u32>,
    #[serde(default)]
    manual_reset_expirations: Vec<i64>,
    #[serde(default)]
    auth_checked_at: Option<i64>,
    observed_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct CachedWindow {
    window: String,
    #[serde(default)]
    pool: Option<String>,
    used_percent: Option<u8>,
    resets_at: Option<i64>,
    status: String,
    observed_at: i64,
    /// Compteur propre du fournisseur pour un sous-plafond (ex. Fable), quand
    /// `used_percent` est l'usage effectif borné par le pool hebdomadaire global.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    own_used_percent: Option<u8>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct UsageCacheFile {
    version: u32,
    #[serde(default)]
    entries: BTreeMap<String, CachedQuotaEntry>,
    /// Dernier relevé connu par compte distinct `(engine, email)` afin de conserver
    /// la visibilité des dates de réinitialisation quand toutes les machines basculent
    /// sur un autre compte. Jamais lu par le routage actif (`routing_quota_from_cache_at`).
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    remembered_accounts: BTreeMap<String, CachedQuotaEntry>,
}

const REMEMBERED_ACCOUNT_TTL_SECS: i64 = 14 * 86_400;

#[derive(Debug, Clone, Serialize, Deserialize)]
struct HistoryPoint {
    ts: i64,
    sub_id: String,
    window: String,
    remaining_percent: u8,
}

struct CodexProbeResult {
    account_id: Option<String>,
    account_email: Option<String>,
    plan_type: Option<String>,
    windows: Vec<CachedWindow>,
    credits_balance: Option<String>,
    credits_unlimited: bool,
    manual_resets_available: Option<u32>,
    manual_reset_expirations: Vec<i64>,
}

struct AgyProbeResult {
    account_fingerprint: Option<String>,
    account_email: Option<String>,
    windows: Vec<CachedWindow>,
    /// Refus du compte par Google (machine joignable, compte bloqué) : jamais de cache conservé.
    account_error: Option<String>,
    /// Profil isolé joignable mais sans session connectée (aucun jeton ni email détecté).
    not_logged_in: bool,
}

struct ClaudeAuthProbeResult {
    logged_in: bool,
    account_email: Option<String>,
    plan_type: Option<String>,
}

struct ClaudeOAuthUsageResult {
    windows: Vec<CachedWindow>,
    manual_resets_available: Option<u32>,
    manual_reset_expirations: Vec<i64>,
}

fn now_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64
}

fn state_root_dir() -> Result<PathBuf, String> {
    if let Ok(home) = std::env::var("BRIDGET_HOME")
        && !home.trim().is_empty()
    {
        return Ok(PathBuf::from(home));
    }
    let home = std::env::var("HOME").map_err(|_| "variable HOME absente".to_string())?;
    Ok(PathBuf::from(home).join(".cache").join("bridget-core"))
}

pub(crate) fn cache_path() -> Result<PathBuf, String> {
    Ok(state_root_dir()?.join("usage-quotas.json"))
}

fn history_path() -> Result<PathBuf, String> {
    Ok(state_root_dir()?.join("usage-history.jsonl"))
}

fn headroom_policy_path() -> Result<PathBuf, String> {
    Ok(state_root_dir()?.join("headroom-policy.json"))
}

pub(crate) fn load_headroom_policy() -> HeadroomPolicy {
    let Ok(path) = headroom_policy_path() else {
        return HeadroomPolicy::default();
    };
    fs::read_to_string(&path)
        .ok()
        .and_then(|raw| serde_json::from_str::<HeadroomPolicy>(&raw).ok())
        .unwrap_or_default()
}

pub(crate) fn save_headroom_policy(policy: &HeadroomPolicy) -> Result<(), String> {
    let path = headroom_policy_path()?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("création dossier politique marge : {e}"))?;
    }
    let body =
        serde_json::to_vec_pretty(policy).map_err(|e| format!("encodage politique marge : {e}"))?;
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, body).map_err(|e| format!("écriture politique marge : {e}"))?;
    fs::rename(&tmp, &path).map_err(|e| format!("validation politique marge : {e}"))?;
    Ok(())
}

fn estimate_window_duration_secs(window: &str, label: &str) -> i64 {
    let w = format!("{window} {label}").to_ascii_lowercase();
    if w.contains("5h") || w.contains("5_hour") || w.contains("five") || w.contains("session") {
        5 * 3600
    } else if w.contains("day") || w.contains("24h") || w.contains("daily") {
        24 * 3600
    } else if w.contains("month") || w.contains("30d") {
        30 * 86400
    } else {
        // Default weekly window (7 days)
        7 * 86400
    }
}

pub(crate) fn compute_headroom_verdict(
    subscriptions: &[SubscriptionQuota],
    policy: &HeadroomPolicy,
    now: i64,
) -> HeadroomVerdict {
    let mut opportunities: Vec<HeadroomOpportunity> = Vec::new();
    let mut overconsumed_count = 0usize;
    let mut live_weekly_count = 0usize;

    for sub in subscriptions {
        // Un compte déconnecté garde son dernier relevé, mais n'offre rien.
        if sub.logged_in == Some(false) {
            continue;
        }
        if !matches!(
            sub.source_state.as_str(),
            "live_probe" | "observed" | "stale_reset" | "inactive_cached"
        ) {
            continue;
        }
        let banked = sub.manual_resets_available.unwrap_or(0);
        for win in &sub.windows {
            let dur = estimate_window_duration_secs(&win.window, &win.label);
            if dur < 24 * 3600 {
                // Skip 5h burst windows for multi-day surplus decisions
                continue;
            }
            let Some(rem) = win.remaining_percent else {
                continue;
            };
            let used = win
                .used_percent
                .unwrap_or_else(|| 100u8.saturating_sub(rem));
            live_weekly_count += 1;
            let resets_in = win.resets_at.map(|ts| (ts - now).max(0));
            let expected_rem: u8 = match resets_in {
                Some(secs_left) => {
                    let frac = (secs_left as f64 / dur as f64).clamp(0.0, 1.0);
                    (frac * 100.0).round() as u8
                }
                None => 50,
            };
            let expected_used = 100u8.saturating_sub(expected_rem);
            // lag_points > 0 means under-consumed (surplus available)
            let lag_points = (expected_used as i16) - (used as i16);
            let urgent = rem >= 10 && resets_in.is_some_and(|s| s > 0 && s <= 24 * 3600);

            if lag_points < -8 {
                overconsumed_count += 1;
            }
            if urgent || lag_points >= 8 || (banked > 0 && rem >= 40) {
                opportunities.push(HeadroomOpportunity {
                    subscription_id: sub.id.clone(),
                    engine: sub.engine.clone(),
                    account_label: sub.account_label.clone(),
                    window_label: win.label.clone(),
                    remaining_percent: rem,
                    expected_remaining_percent: expected_rem,
                    lag_points,
                    resets_at: win.resets_at,
                    resets_in_secs: resets_in,
                    urgent_expiring_soon: urgent,
                    banked_resets: banked,
                });
            }
        }
    }

    opportunities.sort_by(|a, b| {
        b.urgent_expiring_soon
            .cmp(&a.urgent_expiring_soon)
            .then_with(|| b.lag_points.cmp(&a.lag_points))
            .then_with(|| b.remaining_percent.cmp(&a.remaining_percent))
    });

    let has_urgent = opportunities.iter().any(|o| o.urgent_expiring_soon);
    let has_surplus = !opportunities.is_empty();

    let (verdict, summary_fr, summary_en) = if live_weekly_count == 0 {
        (
            "unknown".to_string(),
            "Aucune mesure de quota sur au moins une journée.".to_string(),
            "No quota reading covering at least one day.".to_string(),
        )
    } else if has_urgent {
        let top = &opportunities[0];
        let hrs = top.resets_in_secs.unwrap_or(0) / 3600;
        (
            "go".to_string(),
            format!(
                "Feu vert : {} % disponibles sur {} · {} (remise à zéro dans {} h).",
                top.remaining_percent,
                provider_display_name(&top.engine),
                top.account_label,
                hrs.max(1)
            ),
            format!(
                "GO: {}% left on {} · {} (resets in {}h).",
                top.remaining_percent,
                provider_display_name(&top.engine),
                top.account_label,
                hrs.max(1)
            ),
        )
    } else if has_surplus {
        let top = &opportunities[0];
        (
            "go".to_string(),
            format!(
                "Feu vert : marge disponible ({} % restants sur {} · {}, +{} pts de retard de consommation).",
                top.remaining_percent,
                provider_display_name(&top.engine),
                top.account_label,
                top.lag_points.max(0)
            ),
            format!(
                "GO: headroom available ({}% left on {} · {}, +{} pts under pace).",
                top.remaining_percent,
                provider_display_name(&top.engine),
                top.account_label,
                top.lag_points.max(0)
            ),
        )
    } else if live_weekly_count > 0 && overconsumed_count * 2 >= live_weekly_count {
        (
            "slow_down".to_string(),
            "Freiner : consommation en avance sur le rythme hebdomadaire.".to_string(),
            "Slow down: consumption is ahead of weekly pace.".to_string(),
        )
    } else {
        (
            "caution".to_string(),
            "Rythme équilibré : pas de surplus urgent à écouler.".to_string(),
            "Balanced pace: no urgent surplus to consume.".to_string(),
        )
    };

    let can_run_heavy_batch = verdict == "go" && policy.batch_allowed;
    HeadroomVerdict {
        verdict,
        can_run_heavy_batch,
        batch_allowed: policy.batch_allowed,
        steer_on_deplete: policy.steer_on_deplete,
        summary_fr,
        summary_en,
        opportunities,
    }
}

/// Normalise un alias fournisseur vers l'identifiant canonique (`claude`, `codex`,
/// `antigravity`, `cursor`, `glm`), ou `Ok(None)` pour « tous ».
pub(crate) fn normalize_provider_alias(raw: &str) -> Result<Option<&'static str>, String> {
    let trimmed = raw.trim().to_ascii_lowercase();
    if trimmed.is_empty() || matches!(trimmed.as_str(), "all" | "tous" | "global" | "fleet") {
        return Ok(None);
    }
    match trimmed.as_str() {
        "claude" | "anthropic" | "claude-code" => Ok(Some("claude")),
        "glm" | "gclaude" => Ok(Some("glm")),
        "codex" | "openai" | "chatgpt" | "codex-pro" => Ok(Some("codex")),
        "antigravity" | "agy" | "google" | "gemini" => Ok(Some("antigravity")),
        "cursor" | "cursor-agent" => Ok(Some("cursor")),
        _ => Err(format!(
            "fournisseur inconnu '{}' (attendus : claude/anthropic, codex/openai, antigravity/agy/google, cursor, glm/gclaude, ou all)",
            raw.trim()
        )),
    }
}

pub(crate) fn provider_display_name(engine: &str) -> &'static str {
    match engine {
        "claude" => "Claude",
        "codex" => "Codex",
        "antigravity" => "Antigravity",
        "cursor" => "Cursor",
        "glm" => "GLM (gclaude)",
        _ => "Fournisseur",
    }
}

fn is_glm_target(target: &ConnectionTarget) -> bool {
    let cid = target.connection_id.to_ascii_lowercase();
    let atype = target.agent_type.to_ascii_lowercase();
    let cmd_base = Path::new(&target.command)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(&target.command)
        .to_ascii_lowercase();
    let prof = target
        .profile_dir
        .as_deref()
        .unwrap_or("")
        .to_ascii_lowercase();
    cid.contains("glm")
        || atype.contains("glm")
        || cmd_base == "gclaude"
        || prof.contains("claude-glm")
}

fn format_plan_type(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    match trimmed.to_ascii_lowercase().as_str() {
        "pro" => "Pro".to_string(),
        "plus" => "Plus".to_string(),
        "team" => "Team".to_string(),
        "enterprise" => "Enterprise".to_string(),
        "max" => "Max".to_string(),
        "max_5x" | "max5x" => "Max 5x".to_string(),
        // Anthropic a renommé Max 20x en « Ultra » (page claude.ai/settings/usage).
        "max_20x" | "max20x" => "Ultra".to_string(),
        other => other
            .split(['_', '-'])
            .filter(|p| !p.is_empty())
            .enumerate()
            .map(|(idx, part)| {
                if idx == 0 {
                    let mut ch = part.chars();
                    match ch.next() {
                        Some(first) => first.to_uppercase().collect::<String>() + ch.as_str(),
                        None => String::new(),
                    }
                } else {
                    part.to_string()
                }
            })
            .collect::<Vec<_>>()
            .join(" "),
    }
}

/// Formate un epoch Unix UTC en date courte française (`30 nov.`, `12 déc.`).
fn format_short_date_fr(epoch_secs: i64) -> String {
    let days = epoch_secs.div_euclid(86_400);
    // Howard Hinnant civil_from_days (UTC exact).
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = mp + if mp < 10 { 3 } else { -9 };
    let m_label = match month {
        1 => "janv.",
        2 => "févr.",
        3 => "mars",
        4 => "avr.",
        5 => "mai",
        6 => "juin",
        7 => "juil.",
        8 => "août",
        9 => "sept.",
        10 => "oct.",
        11 => "nov.",
        12 => "déc.",
        _ => "",
    };
    format!("{day} {m_label}")
}

pub(crate) fn format_window_label(window: &str) -> String {
    let lower = window.to_ascii_lowercase();
    if lower == "gemini-5h" {
        return "Gemini · 5h".to_string();
    }
    if lower == "gemini-weekly" {
        return "Gemini · 7j".to_string();
    }
    if lower == "3p-5h" {
        return "Claude/GPT · 5h".to_string();
    }
    if lower == "3p-weekly" {
        return "Claude/GPT · 7j".to_string();
    }
    if lower == "five_hour"
        || lower.contains("five_hour")
        || lower == "primary/300m"
        || lower == "secondary/300m"
    {
        return "5h".to_string();
    }
    if lower == "seven_day_fable" || lower == "seven_day_overage_included" {
        return "Fable · 7j (50 %)".to_string();
    }
    if lower == "seven_day_opus" {
        return "Opus · 7j".to_string();
    }
    if lower == "seven_day_sonnet" {
        return "Sonnet · 7j".to_string();
    }
    if lower == "seven_day"
        || lower.contains("seven_day")
        || lower == "weekly"
        || lower == "primary/10080m"
        || lower == "secondary/10080m"
    {
        return "7j".to_string();
    }
    if lower == "monthly" || lower == "billing_cycle" {
        return "30j".to_string();
    }
    if lower == "mcp_monthly" {
        return "MCP · 30j".to_string();
    }
    if let Some(tail) = window.rsplit('/').next()
        && let Some(mins_str) = tail.strip_suffix('m').or_else(|| tail.strip_suffix('M'))
        && let Ok(mins) = mins_str.parse::<i64>()
    {
        if mins % (24 * 60) == 0 {
            return format!("{}j", mins / (24 * 60));
        }
        if mins % 60 == 0 {
            return format!("{}h", mins / 60);
        }
        return format!("{mins}m");
    }
    window.to_string()
}

/// Convertit un horodatage RFC3339/ISO-8601 UTC (`2026-11-30T20:03:03Z`, `+00:00` ou avec fractions)
/// en epoch Unix (secondes). Pur Rust, sans dépendance externe.
pub(crate) fn parse_iso8601_utc(raw: &str) -> Option<i64> {
    let s = raw.trim();
    let core = s
        .strip_suffix('Z')
        .or_else(|| s.strip_suffix('z'))
        .or_else(|| s.strip_suffix("+00:00"))
        .or_else(|| s.strip_suffix("-00:00"))?;
    let (date_part, time_part_full) = core.split_once('T')?;
    let time_part = time_part_full.split('.').next()?;
    let mut d_it = date_part.split('-');
    let year: i64 = d_it.next()?.parse().ok()?;
    let month: i64 = d_it.next()?.parse().ok()?;
    let day: i64 = d_it.next()?.parse().ok()?;
    if d_it.next().is_some() || !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    let mut t_it = time_part.split(':');
    let hour: i64 = t_it.next()?.parse().ok()?;
    let min: i64 = t_it.next()?.parse().ok()?;
    let sec: i64 = t_it.next()?.parse().ok()?;
    if t_it.next().is_some() || hour > 23 || min > 59 || sec > 60 {
        return None;
    }
    // Algorithme civil-from-days / days-from-civil de Howard Hinnant (UTC exact).
    let y = year - if month <= 2 { 1 } else { 0 };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let m_adj = month + if month > 2 { -3 } else { 9 };
    let doy = (153 * m_adj + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    Some(days * 86_400 + hour * 3600 + min * 60 + sec)
}

const USAGE_CACHE_LOCK_TIMEOUT: Duration = Duration::from_secs(2);
const USAGE_CACHE_LOCK_POLL: Duration = Duration::from_millis(10);

fn load_cache_from(path: &Path) -> UsageCacheFile {
    let raw = match fs::read_to_string(path) {
        Ok(raw) => raw,
        Err(err) => {
            if err.kind() != std::io::ErrorKind::NotFound {
                log::warn!(
                    "lecture usage-quotas impossible ({}) : {err}",
                    path.display()
                );
            }
            return UsageCacheFile {
                version: 1,
                ..Default::default()
            };
        }
    };
    match serde_json::from_str::<UsageCacheFile>(&raw) {
        Ok(cache) => cache,
        Err(err) => {
            log::warn!(
                "cache usage-quotas corrompu en lecture seule ({}) : {err}",
                path.display()
            );
            UsageCacheFile {
                version: 1,
                ..Default::default()
            }
        }
    }
}

/// Charge `usage-quotas.json` sous verrou exclusif avant une écriture :
/// - `NotFound` : initialise un cache vide (version 1).
/// - Erreur E/S : échoue en mode fail-closed pour ne jamais écraser un fichier illisible.
/// - JSON invalide : met le fichier en quarantaine (`*.corrupt-<ts>`) avant de repartir
///   sur un cache vide afin de préserver `remembered_accounts` pour diagnostic/récupération.
fn load_cache_under_lock(path: &Path) -> Result<UsageCacheFile, String> {
    let raw = match fs::read_to_string(path) {
        Ok(raw) => raw,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Ok(UsageCacheFile {
                version: 1,
                ..Default::default()
            });
        }
        Err(err) => {
            return Err(format!(
                "lecture usage-quotas impossible ({}) : {err}",
                path.display()
            ));
        }
    };
    match serde_json::from_str::<UsageCacheFile>(&raw) {
        Ok(cache) => Ok(cache),
        Err(parse_err) => {
            let ts = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_secs() as i64)
                .unwrap_or(0);
            let base_name = path
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("usage-quotas.json");
            let corrupt_path = path.with_file_name(format!("{base_name}.corrupt-{ts}"));
            fs::rename(path, &corrupt_path).map_err(|rename_err| {
                format!(
                    "usage-quotas corrompu ({parse_err}) et mise en quarantaine impossible vers {} : {rename_err}",
                    corrupt_path.display()
                )
            })?;
            log::warn!(
                "cache usage-quotas corrompu ({}) mis en quarantaine vers {} avant réécriture : {parse_err}",
                path.display(),
                corrupt_path.display()
            );
            Ok(UsageCacheFile {
                version: 1,
                ..Default::default()
            })
        }
    }
}

fn acquire_usage_cache_lock_with_timeout(path: &Path, timeout: Duration) -> Result<File, String> {
    let parent = path
        .parent()
        .ok_or_else(|| "dossier parent usage-quotas manquant".to_string())?;
    crate::environment::ensure_private_directory(parent)?;
    let lock_path = parent.join(".usage-quotas.lock");
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(&lock_path)
        .map_err(|e| format!("ouverture verrou usage-quotas impossible : {e}"))?;
    use std::os::unix::io::AsRawFd;
    let deadline = std::time::Instant::now() + timeout;
    loop {
        // SAFETY: `file` est un descripteur ouvert et vivant pendant toute la durée
        // de l'appel ; `LOCK_EX | LOCK_NB` n'accède à aucun pointeur mémoire et ne
        // bloque jamais indéfiniment.
        let rc = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
        if rc == 0 {
            return Ok(file);
        }
        let err = std::io::Error::last_os_error();
        let errno = err.raw_os_error().unwrap_or(0);
        if errno == libc::EINTR {
            continue;
        }
        if errno == libc::EWOULDBLOCK || errno == libc::EAGAIN {
            if std::time::Instant::now() >= deadline {
                return Err(format!(
                    "verrou usage-quotas occupé au-delà de {} ms ({})",
                    timeout.as_millis(),
                    lock_path.display()
                ));
            }
            std::thread::sleep(USAGE_CACHE_LOCK_POLL);
            continue;
        }
        return Err(format!("échec flock usage-quotas : {err}"));
    }
}

fn acquire_usage_cache_lock(path: &Path) -> Result<File, String> {
    acquire_usage_cache_lock_with_timeout(path, USAGE_CACHE_LOCK_TIMEOUT)
}

fn entry_switched_account(dst: &CachedQuotaEntry, src: &CachedQuotaEntry) -> bool {
    if src.engine == "claude"
        && dst.engine == "claude"
        && src.auth_checked_at > dst.auth_checked_at
        && let Some(previous) = normalized_entry_account_email(dst)
        && normalized_entry_account_email(src).as_deref() != Some(previous.as_str())
    {
        return true;
    }
    if src.observed_at <= dst.observed_at {
        return false;
    }
    if let (Some(a), Some(b)) = (
        dst.account_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty()),
        src.account_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty()),
    ) && a != b
    {
        return true;
    }
    if let (Some(a), Some(b)) = (
        dst.account_email
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty()),
        src.account_email
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty()),
    ) && !a.eq_ignore_ascii_case(b)
    {
        return true;
    }
    false
}

/// Fusionne une entree entrante dans une entree existante fenetre par fenetre selon
/// `observed_at`, tout en remplaçant integralement l'entree si le compte actif de cette
/// machine a change (ex. bascule Trousseau macOS).
fn merge_cached_entry(dst: &mut CachedQuotaEntry, src: &CachedQuotaEntry) -> bool {
    let is_undated_zombie = |w: &CachedWindow, ref_now: i64| -> bool {
        ref_now > 0
            && w.resets_at.filter(|&at| at > 0).is_none()
            && is_cached_window_expired(w, ref_now)
    };
    if entry_switched_account(dst, src) {
        *dst = src.clone();
        let ref_now = dst.observed_at;
        dst.windows.retain(|_, w| !is_undated_zombie(w, ref_now));
        return true;
    }
    // Relevé plus ancien d'un autre compte (disque ou autre machine) : ses
    // fenêtres épuisées bloqueraient le compte actuel jusqu'à leur retour.
    if entries_have_conflicting_identity(dst, src) {
        return false;
    }
    let merge_ref_now = dst.observed_at.max(src.observed_at);
    let mut changed = false;
    for (wkey, sw) in &src.windows {
        if is_undated_zombie(sw, merge_ref_now) {
            continue;
        }
        let take = match dst.windows.get(wkey) {
            None => true,
            Some(dw) => {
                sw.observed_at > dw.observed_at
                    || (sw.observed_at == dw.observed_at
                        && ((dw.pool.is_none() && sw.pool.is_some())
                            || (dw.used_percent.is_none() && sw.used_percent.is_some())))
            }
        };
        if take {
            dst.windows.insert(wkey.clone(), sw.clone());
            changed = true;
        }
    }
    // Purger les fenêtres zombies sans `resets_at` dont l'observation dépasse déjà
    // la durée naturelle de la fenêtre (ex. vieux `rate_limit_reached` de plusieurs jours).
    if merge_ref_now > 0 {
        let before_len = dst.windows.len();
        dst.windows
            .retain(|_, w| !is_undated_zombie(w, merge_ref_now));
        if dst.windows.len() != before_len {
            changed = true;
        }
    }
    if dst.engine == "claude" {
        if let Some(fable_obs) = dst.windows.get("seven_day_fable").map(|w| w.observed_at)
            && dst
                .windows
                .get("seven_day_overage_included")
                .is_some_and(|w| w.observed_at <= fable_obs)
        {
            dst.windows.remove("seven_day_overage_included");
            changed = true;
        }
        if let Some(w7_obs) = dst
            .windows
            .get("seven_day")
            .filter(|w| w.used_percent.is_some_and(|p| p < 100))
            .map(|w| w.observed_at)
            && dst
                .windows
                .get("five_hour")
                .is_none_or(|w| w.used_percent.is_none_or(|p| p < 100))
            && dst
                .windows
                .get("unknown")
                .is_some_and(|w| w.observed_at <= w7_obs)
        {
            dst.windows.remove("unknown");
            changed = true;
        }
    }
    let src_newer = src.observed_at > dst.observed_at;
    // L'identité du compte suit la vérification de connexion la plus récente,
    // indépendamment de l'âge des fenêtres de quota.
    let auth_newer = src.auth_checked_at > dst.auth_checked_at;
    if (src_newer
        || dst
            .account_id
            .as_deref()
            .is_none_or(|s| s.trim().is_empty()))
        && src
            .account_id
            .as_deref()
            .is_some_and(|s| !s.trim().is_empty())
        && dst.account_id != src.account_id
    {
        dst.account_id = src.account_id.clone();
        changed = true;
    }
    if (src_newer
        || auth_newer
        || dst
            .account_email
            .as_deref()
            .is_none_or(|s| s.trim().is_empty()))
        && src
            .account_email
            .as_deref()
            .is_some_and(|s| !s.trim().is_empty())
        && dst.account_email != src.account_email
    {
        dst.account_email = src.account_email.clone();
        changed = true;
    }
    if (src_newer || auth_newer || dst.logged_in.is_none())
        && src.logged_in.is_some()
        && dst.logged_in != src.logged_in
    {
        dst.logged_in = src.logged_in;
        changed = true;
    }
    if (src_newer || dst.plan_type.is_none())
        && src.plan_type.is_some()
        && dst.plan_type != src.plan_type
    {
        dst.plan_type = src.plan_type.clone();
        changed = true;
    }
    if (src_newer || dst.connection_id.is_none())
        && src.connection_id.is_some()
        && dst.connection_id != src.connection_id
    {
        dst.connection_id = src.connection_id.clone();
        changed = true;
    }
    if src_newer {
        if src.credits_balance.is_some() {
            dst.credits_balance = src.credits_balance.clone();
        }
        if src.credits_unlimited {
            dst.credits_unlimited = true;
        }
        if src.manual_resets_available.is_some() {
            dst.manual_resets_available = src.manual_resets_available;
            dst.manual_reset_expirations = src.manual_reset_expirations.clone();
        }
        if !src.source.is_empty() {
            dst.source = src.source.clone();
        }
        if src.auth_checked_at.is_some() {
            dst.auth_checked_at = src.auth_checked_at;
        }
        dst.observed_at = src.observed_at;
        changed = true;
    } else if auth_newer {
        dst.auth_checked_at = src.auth_checked_at;
        changed = true;
    }
    changed
}

/// Fusionne dans `usage-quotas.json` les entrees sondees localement sur un hote distant
/// (sans jamais ecraser les entrees locales de la machine courante).
fn merge_remote_entries_into_cache_file(
    path: &Path,
    incoming: &UsageCacheFile,
    local_machine: &str,
) -> Result<usize, String> {
    let _lock = acquire_usage_cache_lock(path)?;
    let mut current = load_cache_under_lock(path)?;
    current.version = 1;
    let mut merged = 0usize;
    for (k, entry) in &incoming.entries {
        let mid = entry.machine_id.trim();
        if mid.is_empty() || mid == local_machine {
            continue;
        }
        match current.entries.get_mut(k) {
            None => {
                current.entries.insert(k.clone(), entry.clone());
                merged += 1;
            }
            Some(existing) => {
                if merge_cached_entry(existing, entry) {
                    merged += 1;
                }
            }
        }
    }
    for (k, rem) in &incoming.remembered_accounts {
        let replace = current
            .remembered_accounts
            .get(k)
            .is_none_or(|cur| cur.observed_at < rem.observed_at);
        if replace {
            current.remembered_accounts.insert(k.clone(), rem.clone());
            merged += 1;
        }
    }
    if merged > 0 {
        save_cache_to(path, &current)?;
    }
    Ok(merged)
}

pub(crate) fn merge_remote_entries_from_json(
    path: &Path,
    payload_json: &str,
    local_machine: &str,
) -> Result<usize, String> {
    const MAX_MERGE_BYTES: usize = 2 * 1024 * 1024;
    if payload_json.len() > MAX_MERGE_BYTES {
        return Err("charge usage-quotas trop volumineuse (> 2 Mio)".to_string());
    }
    let incoming: UsageCacheFile = serde_json::from_str(payload_json)
        .map_err(|e| format!("JSON usage-quotas invalide : {e}"))?;
    merge_remote_entries_into_cache_file(path, &incoming, local_machine)
}

/// Sauvegarde `cache` en fusionnant d'abord toute mise a jour concurrente plus recente
/// deja ecrite sur disque (ex. push recu d'un worker Mac pendant une sonde sur le maitre).
fn save_cache_merging_disk(path: &Path, cache: &mut UsageCacheFile) -> Result<(), String> {
    let _lock = acquire_usage_cache_lock(path)?;
    let disk = load_cache_under_lock(path)?;
    for (k, disk_entry) in disk.entries {
        match cache.entries.get_mut(&k) {
            None => {
                cache.entries.insert(k, disk_entry);
            }
            Some(cur) => {
                let _ = merge_cached_entry(cur, &disk_entry);
            }
        }
    }
    for (k, disk_rem) in disk.remembered_accounts {
        let replace = cache
            .remembered_accounts
            .get(&k)
            .is_none_or(|cur| cur.observed_at < disk_rem.observed_at);
        if replace {
            cache.remembered_accounts.insert(k, disk_rem);
        }
    }
    cache.version = 1;
    save_cache_to(path, cache)
}

fn save_cache_to(path: &Path, cache: &UsageCacheFile) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| "dossier parent usage-quotas manquant".to_string())?;
    crate::environment::ensure_private_directory(parent)?;
    let tmp = parent.join(format!(
        ".usage-quotas-{}.tmp",
        uuid::Uuid::new_v4().simple()
    ));
    let mut bytes = serde_json::to_vec_pretty(cache)
        .map_err(|e| format!("sérialisation usage-quotas impossible : {e}"))?;
    bytes.push(b'\n');
    let mut f = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(&tmp)
        .map_err(|e| format!("écriture temporaire usage-quotas impossible : {e}"))?;
    f.write_all(&bytes)
        .and_then(|_| f.sync_all())
        .map_err(|e| format!("synchronisation usage-quotas impossible : {e}"))?;
    drop(f);
    fs::rename(&tmp, path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("remplacement atomique usage-quotas impossible : {e}")
    })?;
    if let Ok(dir) = File::open(parent) {
        let _ = dir.sync_all();
    }
    Ok(())
}

fn load_history(path: &Path, now: i64) -> Vec<HistoryPoint> {
    let Ok(raw) = fs::read_to_string(path) else {
        return Vec::new();
    };
    let cutoff = now.saturating_sub(HISTORY_MAX_AGE_SECS);
    raw.lines()
        .filter_map(|line| serde_json::from_str::<HistoryPoint>(line).ok())
        .filter(|pt| pt.ts >= cutoff && pt.ts <= now + 60)
        .collect()
}

fn persist_quota_history_sqlite(history_path: &Path, new_pts: &[HistoryPoint], now: i64) {
    if new_pts.is_empty() {
        return;
    }
    let Some(db_path) = history_path.parent().map(|p| p.join("bridget.db")) else {
        return;
    };
    if !db_path.exists() {
        return;
    }
    let conn = match rusqlite::Connection::open(&db_path) {
        Ok(c) => c,
        Err(e) => {
            log::warn!("usage_quota_history: ouverture SQLite impossible : {e}");
            return;
        }
    };
    let _ = conn.busy_timeout(Duration::from_millis(500));
    static LAST_PRUNE_AT: AtomicI64 = AtomicI64::new(0);
    if let Err(e) = conn.execute_batch("BEGIN IMMEDIATE;") {
        log::warn!("usage_quota_history: transaction impossible (verrou occupe ?) : {e}");
        return;
    }
    let write_res: Result<(), rusqlite::Error> = (|| {
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS usage_quota_history (
                sub_id TEXT NOT NULL,
                window TEXT NOT NULL,
                ts INTEGER NOT NULL,
                remaining_percent INTEGER NOT NULL,
                PRIMARY KEY (sub_id, window, ts)
            );
            CREATE INDEX IF NOT EXISTS idx_usage_quota_history_ts
                ON usage_quota_history(ts);",
        )?;
        {
            let mut stmt = conn.prepare_cached(
                "INSERT OR REPLACE INTO usage_quota_history (sub_id, window, ts, remaining_percent)
                 VALUES (?1, ?2, ?3, ?4)",
            )?;
            for pt in new_pts {
                stmt.execute(rusqlite::params![
                    pt.sub_id,
                    pt.window,
                    pt.ts,
                    i64::from(pt.remaining_percent)
                ])?;
            }
        }
        let prev_prune = LAST_PRUNE_AT.load(Ordering::Relaxed);
        if now.saturating_sub(prev_prune) >= 3600 {
            let cutoff = now.saturating_sub(HISTORY_MAX_AGE_SECS);
            conn.execute(
                "DELETE FROM usage_quota_history WHERE ts < ?1",
                rusqlite::params![cutoff],
            )?;
            LAST_PRUNE_AT.store(now, Ordering::Relaxed);
        }
        Ok(())
    })();
    match write_res {
        Ok(()) => {
            if let Err(e) = conn.execute_batch("COMMIT;") {
                log::warn!("usage_quota_history: commit impossible : {e}");
                let _ = conn.execute_batch("ROLLBACK;");
            }
        }
        Err(e) => {
            log::warn!("usage_quota_history: ecriture echouee : {e}");
            let _ = conn.execute_batch("ROLLBACK;");
        }
    }
}

fn update_history(path: &Path, subs: &[SubscriptionQuota], now: i64) -> Vec<HistoryPoint> {
    let mut pts = load_history(path, now);
    let mut changed = false;
    let mut added: Vec<HistoryPoint> = Vec::new();
    for sub in subs {
        if !matches!(sub.source_state.as_str(), "live_probe" | "observed") {
            continue;
        }
        for w in &sub.windows {
            let Some(rem) = w.remaining_percent else {
                continue;
            };
            let latest = pts
                .iter()
                .rev()
                .find(|p| p.sub_id == sub.id && p.window == w.window);
            let should_record = match latest {
                None => true,
                Some(prev) => {
                    prev.remaining_percent != rem
                        || now.saturating_sub(prev.ts) >= HISTORY_MIN_INTERVAL_SECS
                }
            };
            if should_record {
                let pt = HistoryPoint {
                    ts: now,
                    sub_id: sub.id.clone(),
                    window: w.window.clone(),
                    remaining_percent: rem,
                };
                added.push(pt.clone());
                pts.push(pt);
                changed = true;
            }
        }
    }
    if !added.is_empty() {
        persist_quota_history_sqlite(path, &added, now);
    }
    if pts.len() > HISTORY_MAX_LINES {
        let drop_n = pts.len() - HISTORY_MAX_LINES;
        pts.drain(0..drop_n);
        changed = true;
    }
    if changed
        && let Some(parent) = path.parent()
        && crate::environment::ensure_private_directory(parent).is_ok()
    {
        let tmp = parent.join(format!(
            ".usage-history-{}.tmp",
            uuid::Uuid::new_v4().simple()
        ));
        let mut buf = Vec::new();
        for p in &pts {
            if let Ok(line) = serde_json::to_string(p) {
                buf.extend_from_slice(line.as_bytes());
                buf.push(b'\n');
            }
        }
        if let Ok(mut f) = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
            .open(&tmp)
            && f.write_all(&buf).is_ok()
            && f.sync_all().is_ok()
        {
            drop(f);
            if fs::rename(&tmp, path).is_err() {
                let _ = fs::remove_file(&tmp);
            }
        } else {
            let _ = fs::remove_file(&tmp);
        }
    }
    pts
}

fn compute_delta_1h(
    pts: &[HistoryPoint],
    sub_id: &str,
    window: &str,
    cur_rem: u8,
    now: i64,
) -> Option<i16> {
    let target_ts = now.saturating_sub(3600);
    let baseline = pts
        .iter()
        .filter(|p| p.sub_id == sub_id && p.window == window && p.ts <= now.saturating_sub(300))
        .min_by_key(|p| (p.ts - target_ts).abs())?;
    let delta = cur_rem as i16 - baseline.remaining_percent as i16;
    if delta == 0 { None } else { Some(delta) }
}

/// Série historique et projection de trajectoire pour un abonnement / fenêtre (console web).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct SubscriptionTrajectory {
    pub key: String,
    pub subscription_id: String,
    pub engine: String,
    pub account_label: String,
    pub window: String,
    pub window_label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pool: Option<String>,
    pub used_percent: u8,
    pub remaining_percent: u8,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resets_at: Option<i64>,
    pub window_duration_secs: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cycle_start_at: Option<i64>,
    /// Couples `[epoch_secs, used_percent]` ordonnés chronologiquement (au plus 96 points).
    pub points: Vec<(i64, u8)>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rate_recent_pct_per_h: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rate_avg_pct_per_h: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sustainable_rate_pct_per_h: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub accel_ratio: Option<f64>,
    /// "hit" | "risk" | "warn" | "safe"
    pub wall_status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub wall_eta_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub wall_before_reset_secs: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub projected_at_reset_pct: Option<u8>,
    /// 12 créneaux de 2 h (`%/h`) sur les dernières 24 h (`None` si aucun échantillon sur le créneau).
    pub vel_24h: Vec<Option<f64>>,
}

fn round2(v: f64) -> f64 {
    (v * 100.0).round() / 100.0
}

fn is_five_hour_window_key(window: &str, label: &str) -> bool {
    let key = format!("{window} {label}").to_ascii_lowercase();
    key.contains("5h") || key.contains("five") || key.contains("300m")
}

fn inferred_window_duration_secs(window: &str, label: &str) -> i64 {
    let key = format!("{window} {label}").to_ascii_lowercase();
    if key.contains("5h") || key.contains("five") || key.contains("300m") {
        5 * 3600
    } else if key.contains("monthly")
        || key.contains("30j")
        || key.contains("30d")
        || key.contains("mensuel")
        || key.contains("billing_cycle")
    {
        30 * 86_400
    } else {
        // Fenêtres hebdomadaires (`7j`, `7d`, `week`, `10080m`) et valeur par défaut.
        7 * 86_400
    }
}

fn downsample_trajectory_points(raw: &[(i64, u8)], max_points: usize) -> Vec<(i64, u8)> {
    if raw.len() <= max_points || max_points < 2 {
        return raw.to_vec();
    }
    let mut keep = vec![false; raw.len()];
    keep[0] = true;
    keep[raw.len() - 1] = true;
    let mut last_kept_val = raw[0].1;
    let mut kept_count = 2usize;
    for i in 1..(raw.len() - 1) {
        let v = raw[i].1;
        if v.abs_diff(last_kept_val) >= 2 {
            keep[i] = true;
            last_kept_val = v;
            kept_count += 1;
        }
    }
    if kept_count > max_points {
        // Repli échantillonnage uniforme en gardant premier et dernier point.
        let mut out = Vec::with_capacity(max_points);
        let span = (raw.len() - 1) as f64;
        for step in 0..max_points {
            let idx = ((step as f64 / (max_points - 1) as f64) * span).round() as usize;
            let pt = raw[idx.min(raw.len() - 1)];
            if out.last().copied() != Some(pt) {
                out.push(pt);
            }
        }
        return out;
    }
    // Compléter avec des ancres régulières si on est bien sous le plafond.
    let target = max_points.min(raw.len());
    if kept_count < target {
        let stride = ((raw.len() - 1) as f64 / (target - 1) as f64).max(1.0);
        for step in 1..(target - 1) {
            let idx = ((step as f64) * stride).round() as usize;
            if idx < raw.len() && !keep[idx] {
                keep[idx] = true;
                kept_count += 1;
                if kept_count >= target {
                    break;
                }
            }
        }
    }
    raw.iter()
        .enumerate()
        .filter_map(|(i, pt)| keep[i].then_some(*pt))
        .collect()
}

fn build_trajectories(
    subs: &[SubscriptionQuota],
    pts: &[HistoryPoint],
    now: i64,
) -> Vec<SubscriptionTrajectory> {
    let mut out = Vec::new();
    for sub in subs {
        if !matches!(
            sub.source_state.as_str(),
            "live_probe" | "observed" | "stale_reset" | "inactive_cached"
        ) {
            continue;
        }
        let primary_candidates: Vec<&QuotaWindow> = sub
            .windows
            .iter()
            .filter(|w| !w.window.contains("mcp") && w.remaining_percent.is_some())
            .collect();
        let weekly_windows: Vec<&QuotaWindow> = primary_candidates
            .iter()
            .copied()
            .filter(|w| !is_five_hour_window_key(&w.window, &w.label))
            .collect();
        let selected: Vec<&QuotaWindow> = if !weekly_windows.is_empty() {
            weekly_windows
        } else if !primary_candidates.is_empty() {
            primary_candidates.into_iter().take(1).collect()
        } else {
            sub.windows
                .iter()
                .filter(|w| w.remaining_percent.is_some())
                .take(1)
                .collect()
        };

        for w in selected {
            let Some(cur_rem) = w.remaining_percent else {
                continue;
            };
            let cur_rem = cur_rem.min(100);
            let cur_used = 100u8.saturating_sub(cur_rem);
            let dur_secs = inferred_window_duration_secs(&w.window, &w.label);

            let mut series: Vec<(i64, u8)> = pts
                .iter()
                .filter(|p| p.sub_id == sub.id && p.window == w.window && p.ts <= now + 60)
                .map(|p| (p.ts, 100u8.saturating_sub(p.remaining_percent.min(100))))
                .collect();
            series.sort_by_key(|(ts, _)| *ts);
            series.dedup_by_key(|(ts, _)| *ts);
            if series.last().is_none_or(|(ts, _)| now > *ts) {
                series.push((now, cur_used));
            } else if let Some(last) = series.last_mut() {
                last.1 = cur_used;
            }

            // Filtrage des oscillations transitoires de sonde (ex. 68 % -> 99 % -> 68 % sur <= 30 min) :
            // une vraie consommation 7j ne redescend pas de 20 pts sans vraie réinitialisation vers <= 15 %.
            let mut cleaned_series: Vec<(i64, u8)> = Vec::with_capacity(series.len());
            let mut i = 0usize;
            while i < series.len() {
                if let Some(&prev) = cleaned_series.last()
                    && series[i].1 >= prev.1.saturating_add(20)
                {
                    // Chercher un retour au niveau de prev (ou proche) dans les 30 minutes suivant le pic.
                    let mut j = i + 1;
                    let mut returned = false;
                    while j < series.len() && series[j].0.saturating_sub(series[i].0) <= 1800 {
                        if series[j].1 <= prev.1.saturating_add(8) {
                            returned = true;
                            break;
                        }
                        j += 1;
                    }
                    if returned {
                        i = j;
                        continue;
                    }
                }
                cleaned_series.push(series[i]);
                i += 1;
            }
            let series = cleaned_series;

            // Détection d'une vraie réinitialisation : chute >= 15 pts qui retombe dans la zone basse (<= 15 % utilisé).
            let mut detected_reset_ts: Option<i64> = None;
            for pair in series.windows(2) {
                if pair[0].1 >= pair[1].1.saturating_add(15) && pair[1].1 <= 15 {
                    detected_reset_ts = Some(pair[1].0);
                }
            }
            let nominal_cycle_start = w
                .resets_at
                .filter(|r| *r > now && dur_secs > 0)
                .map(|r| r - dur_secs);
            let cycle_start_at = match (nominal_cycle_start, detected_reset_ts) {
                (Some(a), Some(b)) => Some(a.max(b)),
                (Some(a), None) => Some(a),
                (None, Some(b)) => Some(b),
                (None, None) => series.first().map(|(ts, _)| *ts),
            };
            // On ne trace que le cycle en cours (après le dernier reset) pour éviter les falaises verticales 100 % -> 0 %.
            let cycle_pts: Vec<(i64, u8)> = series
                .iter()
                .copied()
                .filter(|(ts, _)| cycle_start_at.is_none_or(|cs| *ts >= cs))
                .collect();

            let hours_to_reset = w
                .resets_at
                .filter(|r| *r > now)
                .map(|r| (r - now) as f64 / 3600.0);
            let sustainable_rate = hours_to_reset
                .filter(|h| *h > 0.05)
                .map(|h| round2(cur_rem as f64 / h));

            // Rythme moyen sur le cycle courant.
            let rate_avg = if let Some(cs) = nominal_cycle_start.filter(|cs| now - *cs >= 1800) {
                let elapsed_h = (now - cs) as f64 / 3600.0;
                Some(round2(cur_used as f64 / elapsed_h))
            } else if let (Some(first), Some(last)) = (cycle_pts.first(), cycle_pts.last()) {
                let span_secs = last.0.saturating_sub(first.0);
                if span_secs >= 1800 {
                    let du = (last.1 as f64 - first.1 as f64).max(0.0);
                    Some(round2(du / (span_secs as f64 / 3600.0)))
                } else {
                    None
                }
            } else {
                None
            };

            // Rythme récent sur 2 h à 6 h dans le cycle courant (au moins 30 min de recul si disponible, sinon 15 min).
            let target_recent_ts = now.saturating_sub(2 * 3600);
            let min_recent_ts = now.saturating_sub(6 * 3600);
            let ref_pt = cycle_pts
                .iter()
                .copied()
                .filter(|(ts, _)| *ts <= now.saturating_sub(1800) && *ts >= min_recent_ts)
                .min_by_key(|(ts, _)| (*ts - target_recent_ts).abs())
                .or_else(|| {
                    cycle_pts
                        .iter()
                        .copied()
                        .filter(|(ts, _)| *ts <= now.saturating_sub(900) && *ts >= min_recent_ts)
                        .min_by_key(|(ts, _)| (*ts - target_recent_ts).abs())
                });
            let rate_recent = ref_pt.map(|(ts, u)| {
                let dt_h = (now - ts) as f64 / 3600.0;
                let du = (cur_used as f64 - u as f64).max(0.0);
                round2(du / dt_h)
            });

            // Ratio d'accélération uniquement si le compte a une consommation significative (>= 5 % et moyenne >= 0,15 %/h).
            let accel_ratio = match (rate_recent, rate_avg) {
                (Some(rec), Some(avg)) if cur_used >= 5 && avg >= 0.15 => Some(round2(rec / avg)),
                _ => None,
            };

            // Projection de collision au mur 100 % au rythme récent (ou moyen si pas assez de points récents).
            let proj_rate = rate_recent.or(rate_avg).unwrap_or(0.0);
            let mut wall_status = "safe".to_string();
            let mut wall_eta_at: Option<i64> = None;
            let mut wall_before_reset_secs: Option<i64> = None;
            let mut projected_at_reset_pct: Option<u8> = None;

            if cur_rem == 0 || w.status == "rejected" {
                wall_status = "hit".to_string();
                projected_at_reset_pct = Some(100);
            } else {
                if proj_rate > 0.01 {
                    let hrs_to_wall = cur_rem as f64 / proj_rate;
                    if hrs_to_wall <= 30.0 * 24.0 {
                        let eta = now + (hrs_to_wall * 3600.0).round() as i64;
                        wall_eta_at = Some(eta);
                        if let Some(rst) = w.resets_at.filter(|r| *r > now)
                            && eta < rst
                        {
                            let before = rst - eta;
                            wall_before_reset_secs = Some(before);
                            wall_status = if before >= 3600 {
                                "risk".to_string()
                            } else {
                                "warn".to_string()
                            };
                        }
                    }
                }
                if let Some(hrs) = hours_to_reset {
                    let avg_for_reset = rate_avg.or(rate_recent).unwrap_or(0.0);
                    let est = (cur_used as f64 + avg_for_reset * hrs)
                        .round()
                        .clamp(cur_used as f64, 100.0) as u8;
                    projected_at_reset_pct = Some(est);
                }
            }

            // Vitesse horaire sur 12 créneaux de 2 h sur les dernières 24 h.
            let mut vel_24h = Vec::with_capacity(12);
            let slot_secs = 2 * 3600;
            let earliest_ts = series.first().map(|(ts, _)| *ts).unwrap_or(now);
            for slot in 0..12 {
                let s_end = now - (11 - slot) * slot_secs;
                let s_start = s_end - slot_secs;
                if s_end < earliest_ts {
                    vel_24h.push(None);
                    continue;
                }
                let start_val = series
                    .iter()
                    .rev()
                    .find(|(ts, _)| *ts <= s_start)
                    .or_else(|| series.iter().find(|(ts, _)| *ts >= s_start && *ts <= s_end));
                let in_slot: Vec<(i64, u8)> = series
                    .iter()
                    .copied()
                    .filter(|(ts, _)| *ts > s_start && *ts <= s_end)
                    .collect();
                let Some(mut prev) = start_val.copied() else {
                    vel_24h.push(None);
                    continue;
                };
                if in_slot.is_empty() && prev.0 < s_start && s_start < earliest_ts {
                    vel_24h.push(None);
                    continue;
                }
                let mut pos_delta = 0.0f64;
                for pt in in_slot {
                    if pt.1 > prev.1 {
                        pos_delta += (pt.1 - prev.1) as f64;
                    }
                    prev = pt;
                }
                vel_24h.push(Some(round2(pos_delta / 2.0)));
            }

            let points = downsample_trajectory_points(&cycle_pts, TRAJECTORY_MAX_POINTS);
            out.push(SubscriptionTrajectory {
                key: format!("{}|{}", sub.id, w.window),
                subscription_id: sub.id.clone(),
                engine: sub.engine.clone(),
                account_label: sub.account_label.clone(),
                window: w.window.clone(),
                window_label: w.label.clone(),
                pool: w.pool.clone(),
                used_percent: cur_used,
                remaining_percent: cur_rem,
                resets_at: w.resets_at,
                window_duration_secs: dur_secs,
                cycle_start_at,
                points,
                rate_recent_pct_per_h: rate_recent,
                rate_avg_pct_per_h: rate_avg,
                sustainable_rate_pct_per_h: sustainable_rate,
                accel_ratio,
                wall_status,
                wall_eta_at,
                wall_before_reset_secs,
                projected_at_reset_pct,
                vel_24h,
            });
        }
    }
    out
}

/// Enregistre passivement un fait `RateLimitFact` reçu par le daemon ou StatusLine dans
/// le cache privé `usage-quotas.json` (0 jeton, throttlé).
fn resolve_passive_used_percent(
    fact: &RateLimitFact,
    prev: Option<&CachedWindow>,
    now: i64,
) -> Option<u8> {
    let fact_is_rejected = matches!(fact.status.as_str(), "rejected" | "rate_limit_reached");
    fact.used_percent.or_else(|| {
        if !fact_is_rejected && fact.window == "unknown" && fact.resets_at.is_none() {
            return None;
        }
        prev.and_then(|p| {
            let prev_exhausted = matches!(p.status.as_str(), "rejected" | "rate_limit_reached")
                || p.used_percent.is_some_and(|u| u >= 100);
            if !fact_is_rejected && prev_exhausted {
                return None;
            }
            if p.resets_at == fact.resets_at && p.resets_at.is_none_or(|at| at > now) {
                p.used_percent
            } else {
                None
            }
        })
    })
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn record_passive_observation(
    engine: &str,
    machine_id: &str,
    agent_type: &str,
    connection_id: Option<&str>,
    profile_dir: Option<&str>,
    fact: &RateLimitFact,
    source: RateLimitSource,
    now: i64,
) {
    if fact.window == "account/credits" && fact.credits.is_none() {
        return;
    }
    let Ok(path) = cache_path() else {
        return;
    };
    let Ok(mut last_flush) = CACHE_LOCK.lock() else {
        return;
    };
    let _ = record_passive_observation_at(
        &path,
        &mut last_flush,
        engine,
        machine_id,
        agent_type,
        connection_id,
        profile_dir,
        source,
        fact,
        now,
    );
}

#[allow(clippy::too_many_arguments)]
fn record_passive_observation_at(
    path: &Path,
    last_flush: &mut i64,
    engine: &str,
    machine_id: &str,
    agent_type: &str,
    connection_id: Option<&str>,
    profile_dir: Option<&str>,
    source: RateLimitSource,
    fact: &RateLimitFact,
    now: i64,
) -> Result<bool, String> {
    let _flock = acquire_usage_cache_lock(path)?;
    let mut cache = load_cache_under_lock(path)?;
    let key = cache_entry_key(engine, machine_id, profile_dir, connection_id, agent_type);
    let entry = cache
        .entries
        .entry(key)
        .or_insert_with(|| CachedQuotaEntry {
            engine: engine.to_string(),
            machine_id: machine_id.to_string(),
            agent_type: agent_type.to_string(),
            connection_id: connection_id.map(str::to_string),
            profile_dir: profile_dir.map(str::to_string),
            account_id: None,
            account_email: None,
            logged_in: None,
            plan_type: None,
            source: format!("{source}"),
            windows: BTreeMap::new(),
            credits_balance: None,
            credits_unlimited: false,
            manual_resets_available: None,
            manual_reset_expirations: Vec::new(),
            auth_checked_at: None,
            observed_at: now,
        });
    entry.observed_at = entry.observed_at.max(now);
    entry.source = format!("{source}");
    if let Some(conn) = connection_id {
        entry.connection_id = Some(conn.to_string());
    }
    if let Some(credits) = &fact.credits {
        entry.credits_unlimited = credits.unlimited.unwrap_or(false);
    }
    let mut meaningful_change = false;
    if fact.window != "account/credits" {
        let prev = entry.windows.get(&fact.window);
        // Ne pas écraser un pourcentage connu récent par un `None` issu d'un stream-json sans %,
        // sauf si le fait courant confirme un état sain (`allowed`/`available`/`idle`) face à un
        // ancien blocage (>= 100 % ou rejeté), ou sur une fenêtre `unknown` sans `resets_at`.
        let effective_used = resolve_passive_used_percent(fact, prev, now);
        let is_exhausted_now = matches!(fact.status.as_str(), "rejected" | "rate_limit_reached")
            || effective_used.is_some_and(|p| p >= 100);
        if prev.is_none_or(|p| {
            p.used_percent != effective_used
                || p.status != fact.status
                || p.resets_at != fact.resets_at
                || (is_exhausted_now && now.saturating_sub(p.observed_at) >= 60)
        }) {
            meaningful_change = true;
        }
        let passive_pool = if engine.eq_ignore_ascii_case("claude") {
            if is_claude_fable_window_key(&fact.window, None) {
                Some("fable".to_string())
            } else if fact.window.eq_ignore_ascii_case("seven_day_opus") {
                Some("opus".to_string())
            } else if fact.window.eq_ignore_ascii_case("seven_day_sonnet") {
                Some("sonnet".to_string())
            } else {
                None
            }
        } else {
            None
        };
        entry.windows.insert(
            fact.window.clone(),
            CachedWindow {
                window: fact.window.clone(),
                pool: passive_pool,
                used_percent: effective_used,
                resets_at: fact.resets_at,
                status: fact.status.clone(),
                observed_at: now,
                own_used_percent: None,
            },
        );
        // Si une observation fraîche non épuisée arrive sur la fenêtre hebdomadaire globale (ou un tour
        // Claude réussi `unknown=allowed`), purger les anciens rejets globaux (`unknown` ou `seven_day`),
        // mais jamais un sous-plafond modèle spécifique (`seven_day_fable` / `seven_day_overage_included`)
        // qui reste actif jusqu'au reset ou à une sonde OAuth confirmant la reprise de Fable.
        let is_healthy_weekly_recovery =
            !matches!(fact.status.as_str(), "rejected" | "rate_limit_reached")
                && effective_used.is_none_or(|p| p < 100)
                && (fact.window == "seven_day"
                    || (engine.eq_ignore_ascii_case("claude")
                        && fact.window == "unknown"
                        && fact.status == "allowed"));
        if is_healthy_weekly_recovery {
            let before_len = entry.windows.len();
            entry.windows.retain(|k, w| {
                if k == &fact.window {
                    return true;
                }
                if is_claude_scoped_model_window(k, w.pool.as_deref()) {
                    return true;
                }
                let stale_rejected = (k == "unknown" || k == "seven_day")
                    && matches!(w.status.as_str(), "rejected" | "rate_limit_reached")
                    && w.observed_at <= now;
                !stale_rejected
            });
            if entry.windows.len() != before_len {
                meaningful_change = true;
            }
        }
    }
    if meaningful_change || now.saturating_sub(*last_flush) >= PASSIVE_FLUSH_MIN_INTERVAL_SECS {
        cache.version = 1;
        save_cache_to(path, &cache)?;
        *last_flush = now;
        return Ok(true);
    }
    Ok(false)
}

fn cache_entry_key(
    engine: &str,
    machine_id: &str,
    profile_dir: Option<&str>,
    connection_id: Option<&str>,
    agent_type: &str,
) -> String {
    let profile = profile_dir
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("default");
    if profile != "default" {
        return format!("{engine}:{machine_id}:profile:{profile}");
    }
    if let Some(conn) = connection_id.filter(|s| !s.is_empty())
        && engine == "claude"
    {
        return format!("{engine}:{machine_id}:default:{conn}");
    }
    if matches!(engine, "codex" | "antigravity") {
        return format!("{engine}:{machine_id}:default");
    }
    format!("{engine}:{machine_id}:{agent_type}")
}

fn infer_engine_from_agent_type(agent_type: &str) -> &'static str {
    let lower = agent_type.to_ascii_lowercase();
    if lower.contains("codex") {
        "codex"
    } else if lower.contains("cursor") {
        "cursor"
    } else if lower.contains("antigravity") || lower.contains("agy") || lower.contains("gemini") {
        "antigravity"
    } else {
        "claude"
    }
}

fn parse_timestamp_value(v: &Value) -> Option<i64> {
    if let Some(n) = v.as_i64() {
        if n > 1_000_000_000_000 {
            return Some(n / 1000);
        }
        return Some(n);
    }
    if let Some(s) = v.as_str() {
        if let Ok(n) = s.trim().parse::<i64>() {
            return Some(if n > 1_000_000_000_000 { n / 1000 } else { n });
        }
        return parse_iso8601_utc(s);
    }
    None
}

fn parse_codex_reset_credit_expirations(result: &Value) -> Vec<i64> {
    let Some(credits) = result
        .get("rateLimitResetCredits")
        .and_then(|c| c.get("credits"))
        .and_then(Value::as_array)
    else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for item in credits {
        let ts = item
            .get("expiresAt")
            .or_else(|| item.get("expires_at"))
            .or_else(|| item.get("expiration"))
            .or_else(|| item.get("validUntil"))
            .or_else(|| item.get("valid_until"))
            .and_then(parse_timestamp_value);
        if let Some(t) = ts {
            out.push(t);
        }
    }
    out.sort_unstable();
    out
}

/// Parse la réponse JSON-RPC `account/read` de `codex app-server`.
fn parse_codex_account_read_response(value: &Value) -> (Option<String>, Option<String>) {
    let Some(acc) = value.get("result").and_then(|r| r.get("account")) else {
        return (None, None);
    };
    let email = acc
        .get("email")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let plan = acc
        .get("planType")
        .and_then(Value::as_str)
        .map(format_plan_type)
        .filter(|s| !s.is_empty());
    (email, plan)
}

/// Parse la réponse JSON-RPC `account/rateLimits/read` de `codex app-server`.
fn parse_codex_rate_limits_response(value: &Value, now: i64) -> Option<CodexProbeResult> {
    let result = value.get("result")?;
    let account_id = result
        .get("accountId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let manual_resets_available = result
        .get("rateLimitResetCredits")
        .and_then(|c| c.get("availableCount"))
        .and_then(Value::as_u64)
        .map(|n| n as u32);
    let manual_reset_expirations = parse_codex_reset_credit_expirations(result);
    let rl = result.get("rateLimits").or_else(|| {
        result
            .get("rateLimitsByLimitId")
            .and_then(|m| m.get("codex"))
    })?;
    let plan_type = rl
        .get("planType")
        .and_then(Value::as_str)
        .map(format_plan_type)
        .filter(|s| !s.is_empty());
    let credits = rl.get("credits");
    let credits_balance = credits
        .and_then(|c| c.get("balance"))
        .and_then(Value::as_str)
        .map(str::to_string);
    let credits_unlimited = credits
        .and_then(|c| c.get("unlimited"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let spend_control = rl
        .get("spendControlReached")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let mut windows = Vec::new();
    for (slot, name) in [("primary", "primary"), ("secondary", "secondary")] {
        let Some(obj) = rl.get(slot).filter(|v| v.is_object()) else {
            continue;
        };
        let used = obj
            .get("usedPercent")
            .and_then(Value::as_u64)
            .map(|u| u.min(100) as u8);
        let mins = obj
            .get("windowDurationMins")
            .and_then(Value::as_i64)
            .unwrap_or(0);
        let resets_at = obj.get("resetsAt").and_then(Value::as_i64);
        let win_name = if mins > 0 {
            format!("{name}/{mins}m")
        } else {
            name.to_string()
        };
        let status = if spend_control || used.is_some_and(|p| p >= 100) {
            "rejected".to_string()
        } else {
            "available".to_string()
        };
        windows.push(CachedWindow {
            window: win_name,
            pool: None,
            used_percent: used,
            resets_at,
            status,
            observed_at: now,
            own_used_percent: None,
        });
    }
    Some(CodexProbeResult {
        account_id,
        account_email: None,
        plan_type,
        windows,
        credits_balance,
        credits_unlimited,
        manual_resets_available,
        manual_reset_expirations,
    })
}

/// Parse la sortie officielle `agy -p /usage --output-format json` (`num_turns: 0`, `total_tokens: 0`).
fn parse_antigravity_usage_response(value: &Value, now: i64) -> Option<AgyProbeResult> {
    let groups = value
        .get("command")
        .and_then(|c| c.get("data"))
        .and_then(|d| d.get("groups"))
        .and_then(Value::as_array)?;
    let mut windows = Vec::new();
    let mut fp_parts: Vec<String> = Vec::new();

    for group in groups {
        let group_name = group
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("Antigravity")
            .trim();
        let short_pool = if group_name.to_ascii_lowercase().contains("gemini") {
            "Gemini".to_string()
        } else if group_name.to_ascii_lowercase().contains("claude")
            || group_name.to_ascii_lowercase().contains("gpt")
        {
            "Claude/GPT".to_string()
        } else {
            group_name.to_string()
        };
        let Some(buckets) = group.get("buckets").and_then(Value::as_array) else {
            continue;
        };
        for bucket in buckets {
            let id = bucket
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .trim();
            if id.is_empty() {
                continue;
            }
            let frac = bucket.get("remaining_fraction").and_then(Value::as_f64);
            let rem_pct = frac.map(|f| (f * 100.0).round().clamp(0.0, 100.0) as u8);
            let used_pct = rem_pct.map(|r| 100u8.saturating_sub(r));
            let resets_at = bucket
                .get("reset_time")
                .and_then(Value::as_str)
                .and_then(parse_iso8601_utc);
            let status = if rem_pct == Some(0) {
                "rejected".to_string()
            } else {
                "available".to_string()
            };
            if id.contains("weekly")
                && let Some(rst) = resets_at
            {
                fp_parts.push(format!("{id}:{rst}"));
            }
            windows.push(CachedWindow {
                window: id.to_string(),
                pool: Some(short_pool.clone()),
                used_percent: used_pct,
                resets_at,
                status,
                observed_at: now,
                own_used_percent: None,
            });
        }
    }
    if windows.is_empty() {
        return None;
    }
    fp_parts.sort();
    let account_fingerprint = if fp_parts.is_empty() {
        None
    } else {
        Some(format!("agy:{}", fp_parts.join("|")))
    };
    Some(AgyProbeResult {
        account_fingerprint,
        account_email: None,
        windows,
        account_error: None,
        not_logged_in: false,
    })
}

/// Message lisible d'une réponse `agy -p /usage` dont le `status` n'est pas `SUCCESS`.
fn antigravity_error_message(value: &Value) -> String {
    let mut parts: Vec<String> = Vec::new();
    for key in ["error", "message", "response"] {
        match value.get(key) {
            Some(Value::String(s)) if !s.trim().is_empty() => parts.push(s.trim().to_string()),
            Some(Value::Object(o)) => {
                if let Some(m) = o.get("message").and_then(Value::as_str) {
                    parts.push(m.trim().to_string());
                }
            }
            _ => {}
        }
    }
    parts.dedup();
    let msg = parts.join(" · ");
    if msg.is_empty() {
        let status = value.get("status").and_then(Value::as_str).unwrap_or("?");
        format!("statut {status} sans message")
    } else {
        msg.chars().take(400).collect()
    }
}

/// Vrai si le texte décrit un refus du compte Google (et non une panne réseau ou machine).
fn is_antigravity_account_refusal(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    [
        "verify your account",
        "not eligible",
        "eligibility check failed",
        "permission_denied",
        "unauthenticated",
        "not logged in",
        "login required",
        "sign in",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
}

/// Analyse la sortie du script de sonde : JSON `/usage`, puis bloc email, code retour et erreur standard.
fn parse_antigravity_probe_output(raw: &str, now: i64) -> Result<AgyProbeResult, String> {
    const ACC_START: &str = "__BRIDGET_AGY_ACC_START__";
    const ACC_END: &str = "__BRIDGET_AGY_ACC_END__";
    const RC: &str = "__BRIDGET_AGY_RC__";
    let Some(acc_at) = raw.find(ACC_START) else {
        return Err(
            "sonde interrompue avant sa fin (SSH refusé, machine hors ligne ou délai dépassé)"
                .to_string(),
        );
    };
    let body = raw[..acc_at].trim();
    let after = &raw[acc_at + ACC_START.len()..];
    let (email_block, tail) = after.split_once(ACC_END).unwrap_or((after, ""));
    let email = email_block
        .trim()
        .lines()
        .next()
        .map(str::trim)
        .filter(|e| e.contains('@') && !e.contains(' ') && e.len() <= 160)
        .map(str::to_string);
    let (rc, stderr) = match tail.split_once(RC) {
        Some((_, rest)) => {
            let rest = rest.trim_start();
            let digits: String = rest.chars().take_while(char::is_ascii_digit).collect();
            (
                digits.parse::<i32>().ok(),
                rest[digits.len()..].trim().to_string(),
            )
        }
        None => (None, String::new()),
    };
    let account_label = email
        .clone()
        .unwrap_or_else(|| "le compte actif".to_string());
    let refusal = |msg: String| AgyProbeResult {
        account_fingerprint: None,
        account_email: email.clone(),
        windows: Vec::new(),
        account_error: Some(format!(
            "Google refuse {account_label} : {msg}. Action : ouvrez agy une fois sur un poste avec navigateur pour vérifier ce compte, ou connectez un autre compte (bouton Changer dans Comptes)."
        )),
        not_logged_in: false,
    };
    let json_val = body
        .find('{')
        .and_then(|idx| serde_json::from_str::<Value>(&body[idx..]).ok());
    let Some(val) = json_val else {
        if is_antigravity_account_refusal(&stderr) || is_antigravity_account_refusal(body) {
            let msg: String = format!("{body} {stderr}")
                .trim()
                .chars()
                .take(300)
                .collect();
            return Ok(refusal(msg));
        }
        let rc_txt = rc.map_or_else(|| "?".to_string(), |c| c.to_string());
        let detail: String = if stderr.is_empty() {
            body
        } else {
            stderr.as_str()
        }
        .chars()
        .take(300)
        .collect();
        return Err(if detail.is_empty() {
            format!(
                "agy /usage n'a rien renvoyé (code {rc_txt}) ; machine joignable, cause non lue"
            )
        } else {
            format!("agy /usage illisible (code {rc_txt}) : {detail}")
        });
    };
    let status = val
        .get("status")
        .and_then(Value::as_str)
        .unwrap_or("SUCCESS");
    if status.eq_ignore_ascii_case("ISOLATED_KEYCHAIN_ONLY") {
        if email.is_some() {
            return Ok(AgyProbeResult {
                account_fingerprint: None,
                account_email: email,
                windows: Vec::new(),
                account_error: None,
                not_logged_in: false,
            });
        }
        return Ok(AgyProbeResult {
            account_fingerprint: None,
            account_email: None,
            windows: Vec::new(),
            account_error: None,
            not_logged_in: true,
        });
    }
    if !status.eq_ignore_ascii_case("SUCCESS") {
        let msg = antigravity_error_message(&val);
        if is_antigravity_account_refusal(&msg) || is_antigravity_account_refusal(&stderr) {
            return Ok(refusal(msg));
        }
        return Err(format!("agy /usage en erreur ({status}) : {msg}"));
    }
    let mut parsed = parse_antigravity_usage_response(&val, now)
        .ok_or_else(|| "réponse agy /usage sans groupes de quota".to_string())?;
    parsed.account_email = email;
    Ok(parsed)
}

fn build_antigravity_probe_cmd(command: &str, profile: &str) -> String {
    let cmd_q = shell_single_quote(command);
    let headless_env = crate::accounts_connect::antigravity_headless_env_prefix();
    if profile.is_empty() {
        // Sur un poste Linux de bureau (ex. KDE/Wayland), une sonde locale lancée
        // par un service utilisateur systemd n'a pas `SSH_CLIENT` mais hérite de
        // `DISPLAY` / `WAYLAND_DISPLAY` / `DBUS_SESSION_BUS_ADDRESS` / `XDG_RUNTIME_DIR`.
        // Sans garde, `agy` ignore son jeton fichier unifié (`antigravity-oauth-token-unified`),
        // échoue sur le trousseau bureau vide et déclenche `xdg-open` dans le navigateur.
        format!(
            "_ssh_env=''; if [ \"$(uname -s)\" = \"Linux\" ] && [ -z \"${{SSH_CLIENT:-}}\" ] && [ -z \"${{SSH_CONNECTION:-}}\" ] && {{ {{ [ -f \"$HOME/.gemini/antigravity-cli/antigravity-oauth-token-unified\" ] && [ -s \"$HOME/.gemini/antigravity-cli/antigravity-oauth-token-unified\" ] && [ -r \"$HOME/.gemini/antigravity-cli/antigravity-oauth-token-unified\" ]; }} || {{ [ -f \"$HOME/.gemini/antigravity-cli/antigravity-oauth-token\" ] && [ -s \"$HOME/.gemini/antigravity-cli/antigravity-oauth-token\" ] && [ -r \"$HOME/.gemini/antigravity-cli/antigravity-oauth-token\" ]; }}; }}; then _ssh_env='SSH_CLIENT=1'; fi; \
             {headless_env} $_ssh_env {cmd_q} -p /usage --output-format json </dev/null 2>\"$_err\"; _rc=$?"
        )
    } else {
        let p_q = shell_single_quote(profile);
        // Sur macOS (Darwin), `agy` accede toujours a `$HOME/Library/Keychains/login.keychain-db`
        // via Security.framework : ne JAMAIS le lancer avec un `HOME` temporaire vide, sinon
        // macOS affiche la boite de dialogue modale « Keychain Not Found ».
        format!(
            "if [ \"$(uname -s)\" = \"Darwin\" ]; then \
               printf '{{\"status\":\"ISOLATED_KEYCHAIN_ONLY\"}}'; _rc=0; \
             else \
               _td=''; for _cand in {p_q}/antigravity-bridget {p_q}/antigravity-cli {p_q}; do \
                if {{ [ -f \"$_cand/antigravity-oauth-token-unified\" ] && [ -s \"$_cand/antigravity-oauth-token-unified\" ] && [ -r \"$_cand/antigravity-oauth-token-unified\" ]; }} || {{ [ -f \"$_cand/antigravity-oauth-token\" ] && [ -s \"$_cand/antigravity-oauth-token\" ] && [ -r \"$_cand/antigravity-oauth-token\" ]; }}; then _td=\"$_cand\"; break; fi; done; \
               if [ -n \"$_td\" ]; then \
                 _th=$(mktemp -d 2>/dev/null || echo \"/tmp/bridget-agy-home.$$\"); \
                 mkdir -p \"$_th/.gemini\" && ln -s \"$_td\" \"$_th/.gemini/antigravity-cli\"; \
                 {headless_env} HOME=\"$_th\" SSH_CLIENT=1 {cmd_q} -p /usage --output-format json </dev/null 2>\"$_err\"; _rc=$?; \
                 rm -rf \"$_th\"; \
               else \
                 printf '{{\"status\":\"ISOLATED_KEYCHAIN_ONLY\"}}'; _rc=0; \
               fi; \
             fi"
        )
    }
}

fn probe_antigravity_usage(
    command: &str,
    profile_dir: Option<&str>,
    is_local: bool,
    machine_id: &str,
    now: i64,
) -> Result<AgyProbeResult, String> {
    let profile = profile_dir.filter(|s| !s.trim().is_empty()).unwrap_or("");
    // `agy -p /usage` ignore `ANTIGRAVITY_HOME` et lit toujours `$HOME/.gemini/antigravity-cli`.
    // Pour un profil isolé (`provider-accounts/<slot>/antigravity`) :
    // - Sur Linux, le jeton OAuth est dans `<profile>/antigravity-bridget/antigravity-oauth-token` :
    //   un `HOME` temporaire avec lien symbolique `.gemini/antigravity-cli` sonde le VRAI quota (0 jeton).
    // - Sur macOS (trousseau sans isolation disque), on ne lance JAMAIS `agy` sous un faux `HOME`
    //   (cela déclenche le popup système « Keychain Not Found ») ; on renvoie immédiatement
    //   `ISOLATED_KEYCHAIN_ONLY` + l'email réel du profil afin que l'agrégation flotte le fusionne
    //   avec la sonde Linux du même compte Google.
    let probe_cmd = build_antigravity_probe_cmd(command, profile);
    // Un seul script local ou distant : la même lecture de l'email réel partout
    // (jeton Linux ou journaux log/*.log sur macOS), jamais le fichier de Gemini CLI.
    let unlock = if is_local {
        ""
    } else {
        crate::keychain_unlock::PRELUDE
    };
    let script = format!(
        "{unlock}PATH=\"$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH\"; _err=$(mktemp 2>/dev/null || echo \"/tmp/bridget-agy-err.$$\"); {probe_cmd}; {}; printf '\\n__BRIDGET_AGY_ACC_START__\\n%s\\n__BRIDGET_AGY_ACC_END__\\n__BRIDGET_AGY_RC__%s\\n' \"$_age\" \"$_rc\"; tail -c 600 \"$_err\" 2>/dev/null | tr '\\r\\n' '  '; rm -f \"$_err\"",
        crate::accounts_connect::antigravity_email_shell(profile),
    );
    let mut child = if is_local {
        Command::new("/bin/sh")
            .args(["-c", &script])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("lancement agy /usage local impossible : {e}"))?
    } else {
        Command::new("ssh")
            .args([
                "-o",
                "BatchMode=yes",
                "-o",
                "ConnectTimeout=4",
                "-o",
                "StrictHostKeyChecking=accept-new",
                machine_id,
                &script,
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("sonde SSH agy sur {machine_id} impossible : {e}"))?
    };

    let Some(stdout) = child.stdout.take() else {
        let _ = child.kill();
        let _ = child.wait();
        return Err("stdout agy indisponible".to_string());
    };
    let (tx, rx) = std::sync::mpsc::channel::<Result<String, String>>();
    std::thread::spawn(move || {
        let mut reader = BufReader::new(stdout);
        let mut out = String::new();
        match std::io::Read::read_to_string(&mut reader, &mut out) {
            Ok(_) => {
                let _ = tx.send(Ok(out));
            }
            Err(e) => {
                let _ = tx.send(Err(format!("lecture agy /usage : {e}")));
            }
        }
    });
    let raw = match rx.recv_timeout(Duration::from_secs(AGY_PROBE_TIMEOUT_SECS)) {
        Ok(Ok(text)) => text,
        Ok(Err(e)) => {
            let _ = child.kill();
            let _ = child.wait();
            return Err(e);
        }
        Err(_) => {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!(
                "délai sonde agy dépassé ({AGY_PROBE_TIMEOUT_SECS}s)"
            ));
        }
    };
    let _ = child.wait();
    if raw.trim().is_empty() && !is_local {
        return Err("machine hors ligne ou SSH refusé (aucune réponse)".to_string());
    }
    parse_antigravity_probe_output(&raw, now)
}

fn probe_codex_app_server(
    command: &str,
    profile_dir: Option<&str>,
    is_local: bool,
    machine_id: &str,
    now: i64,
) -> Result<CodexProbeResult, String> {
    let init = r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"clientInfo":{"name":"bridget","version":"0.8.53"},"capabilities":{"experimentalApi":true}}}"#;
    let inited = r#"{"jsonrpc":"2.0","method":"initialized"}"#;
    let read_req = r#"{"jsonrpc":"2.0","id":2,"method":"account/rateLimits/read","params":{}}"#;
    let acc_req =
        r#"{"jsonrpc":"2.0","id":3,"method":"account/read","params":{"refreshToken":false}}"#;

    let mut child = if is_local {
        let mut cmd = Command::new(command);
        cmd.arg("app-server")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        if let Some(dir) = profile_dir.filter(|s| !s.trim().is_empty()) {
            cmd.env("CODEX_HOME", dir);
        }
        cmd.spawn()
            .map_err(|e| format!("lancement codex app-server local impossible : {e}"))?
    } else {
        let env_prefix = match profile_dir.filter(|s| !s.trim().is_empty()) {
            Some(dir) => format!("CODEX_HOME={} ", shell_single_quote(dir)),
            None => String::new(),
        };
        let remote_cmd = format!(
            "PATH=\"$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH\" {env_prefix}{} app-server",
            shell_single_quote(command)
        );
        Command::new("ssh")
            .args([
                "-o",
                "BatchMode=yes",
                "-o",
                "ConnectTimeout=4",
                "-o",
                "StrictHostKeyChecking=accept-new",
                machine_id,
                &remote_cmd,
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("sonde SSH codex sur {machine_id} impossible : {e}"))?
    };

    let Some(mut stdin) = child.stdin.take() else {
        let _ = child.kill();
        let _ = child.wait();
        return Err("flux stdin codex indisponible".to_string());
    };
    let Some(stdout) = child.stdout.take() else {
        let _ = child.kill();
        let _ = child.wait();
        return Err("flux stdout codex indisponible".to_string());
    };

    let (tx, rx) = std::sync::mpsc::channel::<Result<(Value, Option<Value>), String>>();
    std::thread::spawn(move || {
        let write_ok = writeln!(stdin, "{init}")
            .and_then(|_| stdin.flush())
            .and_then(|_| writeln!(stdin, "{inited}"))
            .and_then(|_| writeln!(stdin, "{read_req}"))
            .and_then(|_| writeln!(stdin, "{acc_req}"))
            .and_then(|_| stdin.flush());
        if let Err(e) = write_ok {
            let _ = tx.send(Err(format!("écriture JSON-RPC codex : {e}")));
            return;
        }
        let mut reader = BufReader::new(stdout);
        let mut line = String::new();
        let mut rl_val: Option<Value> = None;
        let mut acc_val: Option<Value> = None;
        for _ in 0..64 {
            line.clear();
            match reader.read_line(&mut line) {
                Ok(0) => break,
                Ok(_) => {
                    let trimmed = line.trim();
                    if trimmed.is_empty() {
                        continue;
                    }
                    if let Ok(val) = serde_json::from_str::<Value>(trimmed) {
                        match val.get("id").and_then(Value::as_i64) {
                            Some(2) => rl_val = Some(val),
                            Some(3) => acc_val = Some(val),
                            _ => {}
                        }
                        if rl_val.is_some() && acc_val.is_some() {
                            break;
                        }
                    }
                }
                Err(e) => {
                    if let Some(rl) = rl_val {
                        let _ = tx.send(Ok((rl, acc_val)));
                    } else {
                        let _ = tx.send(Err(format!("lecture JSON-RPC codex : {e}")));
                    }
                    return;
                }
            }
        }
        if let Some(rl) = rl_val {
            let _ = tx.send(Ok((rl, acc_val)));
        } else {
            let _ = tx.send(Err("machine hors ligne ou sonde indisponible".to_string()));
        }
    });

    let outcome = rx
        .recv_timeout(Duration::from_secs(CODEX_PROBE_TIMEOUT_SECS))
        .map_err(|_| format!("délai sonde codex dépassé ({CODEX_PROBE_TIMEOUT_SECS}s)"))?;
    let _ = child.kill();
    let _ = child.wait();
    let (val, acc_val) = outcome?;
    if let Some(err) = val.get("error") {
        let msg = err
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("erreur fournisseur");
        return Err(format!("codex account/rateLimits/read refusé : {msg}"));
    }
    let mut parsed = parse_codex_rate_limits_response(&val, now)
        .ok_or_else(|| "réponse codex sans bloc rateLimits".to_string())?;
    if let Some(av) = acc_val {
        let (email, plan) = parse_codex_account_read_response(&av);
        if email.is_some() {
            parsed.account_email = email;
        }
        if parsed.plan_type.is_none() {
            parsed.plan_type = plan;
        }
    }
    Ok(parsed)
}

fn update_claude_auth(entry: &mut CachedQuotaEntry, auth: &ClaudeAuthProbeResult, now: i64) {
    let email = auth.account_email.as_deref().filter(|_| auth.logged_in);
    let switched = normalized_entry_account_email(entry)
        .is_some_and(|previous| email.is_none_or(|email| !previous.eq_ignore_ascii_case(email)));
    if switched || !auth.logged_in {
        // Les fenêtres appartiennent au compte observé avant le changement.
        entry.windows.clear();
        entry.account_id = None;
        entry.manual_resets_available = None;
        entry.manual_reset_expirations.clear();
        entry.source = "claude_auth_probe".to_string();
        entry.observed_at = now;
    }
    entry.logged_in = Some(auth.logged_in);
    entry.account_email = email.map(str::to_owned);
    entry.plan_type = if auth.logged_in {
        auth.plan_type.clone()
    } else {
        None
    };
    entry.auth_checked_at = Some(now);
}

fn parse_claude_auth_status_response(val: &Value) -> Option<ClaudeAuthProbeResult> {
    let logged_in = val.get("loggedIn").and_then(Value::as_bool)?;
    let account_email = val
        .get("email")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let plan_type = val
        .get("planTier")
        .and_then(Value::as_str)
        .or_else(|| val.get("subscriptionType").and_then(Value::as_str))
        .map(format_plan_type)
        .filter(|s| !s.is_empty());
    Some(ClaudeAuthProbeResult {
        logged_in,
        account_email,
        plan_type,
    })
}

fn run_command_with_timeout(
    mut child: std::process::Child,
    timeout_secs: u64,
) -> Result<String, String> {
    let Some(stdout) = child.stdout.take() else {
        let _ = child.kill();
        let _ = child.wait();
        return Err("stdout indisponible".to_string());
    };
    let (tx, rx) = std::sync::mpsc::channel::<Result<String, String>>();
    std::thread::spawn(move || {
        let mut reader = BufReader::new(stdout);
        let mut out = String::new();
        match std::io::Read::read_to_string(&mut reader, &mut out) {
            Ok(_) => {
                let _ = tx.send(Ok(out));
            }
            Err(e) => {
                let _ = tx.send(Err(format!("lecture sortie : {e}")));
            }
        }
    });
    let raw = match rx.recv_timeout(Duration::from_secs(timeout_secs)) {
        Ok(Ok(text)) => text,
        Ok(Err(e)) => {
            let _ = child.kill();
            let _ = child.wait();
            return Err(e);
        }
        Err(_) => {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!("délai dépassé ({timeout_secs}s)"));
        }
    };
    let _ = child.wait();
    Ok(raw)
}

fn probe_claude_auth(
    command: &str,
    profile_dir: Option<&str>,
    is_local: bool,
    machine_id: &str,
) -> Result<ClaudeAuthProbeResult, String> {
    let child = if is_local {
        let mut cmd = Command::new(command);
        cmd.args(["auth", "status"])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        if let Some(dir) = profile_dir.filter(|s| !s.trim().is_empty()) {
            cmd.env("CLAUDE_CONFIG_DIR", dir);
        }
        cmd.spawn()
            .map_err(|e| format!("claude auth status local impossible : {e}"))?
    } else {
        let env_prefix = match profile_dir.filter(|s| !s.trim().is_empty()) {
            Some(dir) => format!("CLAUDE_CONFIG_DIR={} ", shell_single_quote(dir)),
            None => String::new(),
        };
        // En SSH, le trousseau macOS est souvent inaccessible : `auth status` dirait
        // « non connecté » à tort. Signaler l'état inconnu au lieu d'une déconnexion.
        let unlock = crate::keychain_unlock::PRELUDE;
        let remote_cmd = format!(
            "{unlock}_o=$(PATH=\"$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH\" {env_prefix}{} auth status 2>/dev/null || true); if [ \"$(uname -s)\" = Darwin ] && printf '%s' \"$_o\" | grep -qE '\"loggedIn\"[[:space:]]*:[[:space:]]*false' && ! security show-keychain-info \"$HOME/Library/Keychains/login.keychain-db\" >/dev/null 2>&1; then echo BRIDGET_KEYCHAIN_LOCKED; else printf '%s' \"$_o\"; fi",
            shell_single_quote(command)
        );
        Command::new("ssh")
            .args([
                "-o",
                "BatchMode=yes",
                "-o",
                "ConnectTimeout=4",
                "-o",
                "StrictHostKeyChecking=accept-new",
                machine_id,
                &remote_cmd,
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("sonde SSH claude sur {machine_id} impossible : {e}"))?
    };
    let raw = run_command_with_timeout(child, CLAUDE_AUTH_PROBE_TIMEOUT_SECS)?;
    let trimmed = raw.trim();
    if trimmed.contains("BRIDGET_KEYCHAIN_LOCKED") {
        return Err(format!(
            "trousseau macOS verrouillé en SSH sur {machine_id} : état de connexion Claude inconnu (dernier état conservé)"
        ));
    }
    if trimmed.is_empty() {
        return Err("machine hors ligne ou claude auth status vide".to_string());
    }
    let json_slice = trimmed
        .find('{')
        .map(|idx| &trimmed[idx..])
        .unwrap_or(trimmed);
    let val: Value = serde_json::from_str(json_slice)
        .map_err(|_| "sortie claude auth status non JSON".to_string())?;
    parse_claude_auth_status_response(&val)
        .ok_or_else(|| "réponse claude auth status sans champ loggedIn".to_string())
}

/// Parse la réponse officielle OAuth Anthropic `/api/oauth/usage?cedar_ember=1&skip_spend=1`
/// (0 jeton LLM : fenêtres `five_hour`, `seven_day`, sous-plafonds par modèle tels que
/// `seven_day_fable` plafonné à 50 % du 7j via `limits[]` / `weekly_scoped_shares[]`,
/// et crédits de reset `cedar_ember.grants`).
fn parse_claude_oauth_usage_response(val: &Value, now: i64) -> Option<ClaudeOAuthUsageResult> {
    let mut windows = Vec::new();

    let parse_win = |obj: &Value, name: &str, pool: Option<&str>| -> Option<CachedWindow> {
        let util = obj
            .get("utilization")
            .and_then(Value::as_f64)
            .or_else(|| obj.get("percent_precise").and_then(Value::as_f64))
            .or_else(|| obj.get("percent").and_then(Value::as_f64))?;
        let used = util.round().clamp(0.0, 100.0) as u8;
        let resets_at = obj
            .get("resets_at")
            .and_then(Value::as_str)
            .and_then(parse_iso8601_utc);
        let status = if used >= 100 {
            "rejected".to_string()
        } else {
            "available".to_string()
        };
        Some(CachedWindow {
            window: name.to_string(),
            pool: pool.map(str::to_string),
            used_percent: Some(used),
            resets_at,
            status,
            observed_at: now,
            own_used_percent: None,
        })
    };

    let seven_day = val
        .get("seven_day")
        .filter(|v| v.is_object())
        .and_then(|v| parse_win(v, "seven_day", None))
        .or_else(|| {
            val.get("limits")
                .and_then(Value::as_array)
                .and_then(|arr| {
                    arr.iter()
                        .find(|l| l.get("kind").and_then(Value::as_str) == Some("weekly_all"))
                })
                .and_then(|v| parse_win(v, "seven_day", None))
        });

    let five_hour = val
        .get("five_hour")
        .filter(|v| v.is_object())
        .and_then(|v| parse_win(v, "five_hour", None));

    let global_seven_day_used = seven_day.as_ref().and_then(|w| w.used_percent);
    let global_seven_day_reset = seven_day.as_ref().and_then(|w| w.resets_at);

    if let Some(w5) = five_hour {
        windows.push(w5);
    } else if seven_day.is_some() {
        // Fenêtre 5h non démarrée (0 % utilisé / 100 % disponible).
        windows.push(CachedWindow {
            window: "five_hour".to_string(),
            pool: None,
            used_percent: Some(0),
            resets_at: None,
            status: "idle".to_string(),
            observed_at: now,
            own_used_percent: None,
        });
    }
    if let Some(w7) = seven_day {
        windows.push(w7);
    }

    // Sous-compteurs hebdomadaires par modèle (`limits[kind="weekly_scoped"]` + `weekly_scoped_shares`).
    // Règle Anthropic Claude Fable (Max / Ultra / Team Premium) : sous-plafond inclus jusqu'à 50 %
    // de l'abonnement hebdomadaire (part incluse, non additive : bornée à la fois par le plafond Fable
    // et par la marge restante du pool global `seven_day`).
    let mut saw_fable = false;
    let mut saw_opus = false;
    let mut saw_sonnet = false;
    let shares = val.get("weekly_scoped_shares").and_then(Value::as_array);
    if let Some(limits) = val.get("limits").and_then(Value::as_array) {
        for (idx, lim) in limits.iter().enumerate() {
            if lim.get("kind").and_then(Value::as_str) != Some("weekly_scoped") {
                continue;
            }
            let model_name = lim
                .get("scope")
                .and_then(|s| s.get("model"))
                .and_then(|m| {
                    m.get("display_name")
                        .and_then(Value::as_str)
                        .or_else(|| m.get("id").and_then(Value::as_str))
                })
                .unwrap_or("")
                .to_ascii_lowercase();
            let (win_key, pool_key, default_share_pct) = if model_name.contains("fable") {
                saw_fable = true;
                ("seven_day_fable", "fable", 50.0_f64)
            } else if model_name.contains("opus") {
                saw_opus = true;
                ("seven_day_opus", "opus", 100.0_f64)
            } else if model_name.contains("sonnet") {
                saw_sonnet = true;
                ("seven_day_sonnet", "sonnet", 100.0_f64)
            } else {
                continue;
            };
            let share_entry = shares.and_then(|arr| {
                arr.iter()
                    .find(|s| s.get("limit_index").and_then(Value::as_u64) == Some(idx as u64))
            });
            let allowance_of_weekly = share_entry
                .and_then(|s| s.get("allowance_percent_of_weekly").and_then(Value::as_f64))
                .filter(|v| *v > 0.0 && *v <= 100.0)
                .unwrap_or(default_share_pct);
            let raw_used_f64 = lim
                .get("percent_precise")
                .and_then(Value::as_f64)
                .or_else(|| lim.get("percent").and_then(Value::as_f64))
                .or_else(|| lim.get("utilization").and_then(Value::as_f64))
                .or_else(|| {
                    share_entry
                        .and_then(|s| s.get("used_percent_of_weekly").and_then(Value::as_f64))
                        .map(|u| (u / allowance_of_weekly) * 100.0)
                });
            let Some(raw_used) = raw_used_f64 else {
                continue;
            };
            let raw_used = raw_used.clamp(0.0, 100.0);
            // Contrainte imbriquée : Fable ne peut jamais dépasser ce qui reste dans `seven_day`.
            let effective_used = if let Some(g_used) = global_seven_day_used {
                let global_rem_weekly = (100.0 - f64::from(g_used)).max(0.0);
                let scoped_rem_weekly = ((100.0 - raw_used) * allowance_of_weekly / 100.0).max(0.0);
                let usable_weekly = scoped_rem_weekly.min(global_rem_weekly);
                let eff_rem_pct = ((usable_weekly / allowance_of_weekly) * 100.0).clamp(0.0, 100.0);
                (100.0 - eff_rem_pct).round().clamp(0.0, 100.0) as u8
            } else {
                raw_used.round().clamp(0.0, 100.0) as u8
            };
            let resets_at = lim
                .get("resets_at")
                .and_then(Value::as_str)
                .and_then(parse_iso8601_utc)
                .or(global_seven_day_reset);
            let status = if effective_used >= 100 {
                "rejected".to_string()
            } else {
                "available".to_string()
            };
            windows.push(CachedWindow {
                window: win_key.to_string(),
                pool: Some(pool_key.to_string()),
                used_percent: Some(effective_used),
                resets_at,
                status,
                observed_at: now,
                // Le compteur propre (page fournisseur) reste lisible à côté de l'usage
                // effectif borné par le 7j global (inc. 11/12/2026 : Fable 98 % vs 0 %).
                own_used_percent: Some(raw_used.round().clamp(0.0, 100.0) as u8),
            });
        }
    }
    if !saw_opus
        && let Some(w) = val
            .get("seven_day_opus")
            .filter(|v| v.is_object())
            .and_then(|v| parse_win(v, "seven_day_opus", Some("opus")))
    {
        windows.push(w);
    }
    if !saw_sonnet
        && let Some(w) = val
            .get("seven_day_sonnet")
            .filter(|v| v.is_object())
            .and_then(|v| parse_win(v, "seven_day_sonnet", Some("sonnet")))
    {
        windows.push(w);
    }
    if !saw_fable
        && val
            .get("cedar_ember")
            .and_then(|ce| ce.get("exhausted"))
            .and_then(Value::as_array)
            .is_some_and(|arr| {
                arr.iter()
                    .any(|v| v.as_str() == Some("seven_day_overage_included"))
            })
    {
        let resets_at = val
            .get("cedar_ember")
            .and_then(|ce| ce.get("weekly_resets_at"))
            .and_then(Value::as_str)
            .and_then(parse_iso8601_utc)
            .or(global_seven_day_reset);
        windows.push(CachedWindow {
            window: "seven_day_fable".to_string(),
            pool: Some("fable".to_string()),
            used_percent: Some(100),
            resets_at,
            status: "rejected".to_string(),
            observed_at: now,
            own_used_percent: None,
        });
    }

    let mut manual_resets_available: Option<u32> = None;
    let mut manual_reset_expirations: Vec<i64> = Vec::new();
    if let Some(grants) = val
        .get("cedar_ember")
        .and_then(|ce| ce.get("grants"))
        .and_then(Value::as_array)
    {
        let mut total_left = 0u32;
        for g in grants {
            let paused = g.get("paused").and_then(Value::as_bool).unwrap_or(false);
            if paused {
                continue;
            }
            let left = g.get("resets_left").and_then(Value::as_u64).unwrap_or(0) as u32;
            if left > 0 {
                total_left = total_left.saturating_add(left);
                if let Some(exp) = g
                    .get("ends_at")
                    .and_then(Value::as_str)
                    .and_then(parse_iso8601_utc)
                {
                    manual_reset_expirations.push(exp);
                }
            }
        }
        manual_reset_expirations.sort_unstable();
        manual_resets_available = Some(total_left);
    }

    if windows.is_empty() && manual_resets_available.is_none() {
        return None;
    }
    Some(ClaudeOAuthUsageResult {
        windows,
        manual_resets_available,
        manual_reset_expirations,
    })
}

fn parse_claude_oauth_token(raw: &[u8]) -> Option<String> {
    let value: Value = serde_json::from_slice(raw).ok()?;
    value
        .get("claudeAiOauth")?
        .get("accessToken")?
        .as_str()
        .map(str::trim)
        .filter(|token| !token.is_empty())
        .map(str::to_string)
}

fn read_claude_oauth_file(dir: &Path) -> Option<String> {
    let raw = fs::read(dir.join(".credentials.json")).ok()?;
    parse_claude_oauth_token(&raw)
}

fn read_claude_oauth_token(
    profile_dir: Option<&Path>,
    default_dir: Option<&Path>,
    read_default_keychain: impl FnOnce() -> Option<String>,
) -> Option<String> {
    if let Some(dir) = profile_dir
        && Some(dir) != default_dir
    {
        // Les identifiants par défaut ne prouvent pas le compte d'un profil séparé.
        return read_claude_oauth_file(dir);
    }
    default_dir
        .and_then(read_claude_oauth_file)
        .or_else(read_default_keychain)
}

fn local_default_claude_dir() -> Option<PathBuf> {
    std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".claude"))
}

fn read_default_claude_keychain() -> Option<String> {
    #[cfg(target_os = "macos")]
    {
        let out = Command::new("security")
            .args([
                "find-generic-password",
                "-s",
                "Claude Code-credentials",
                "-w",
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .output()
            .ok()?;
        if !out.status.success() {
            return None;
        }
        parse_claude_oauth_token(&out.stdout)
    }
    #[cfg(not(target_os = "macos"))]
    None
}

fn probe_claude_oauth_usage(
    profile_dir: Option<&str>,
    is_local: bool,
    machine_id: &str,
    now: i64,
) -> Result<ClaudeOAuthUsageResult, String> {
    let body = if is_local {
        let default_dir = local_default_claude_dir();
        let profile_dir = profile_dir
            .filter(|dir| !dir.trim().is_empty())
            .map(Path::new);
        let token = read_claude_oauth_token(
            profile_dir,
            default_dir.as_deref(),
            read_default_claude_keychain,
        )
        .ok_or_else(|| "identifiants de sonde Claude indisponibles pour ce profil".to_string())?;
        let resp =
            minreq::get("https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1")
                .with_header("Authorization", format!("Bearer {token}"))
                .with_header("anthropic-beta", "oauth-2025-04-20")
                .with_header("User-Agent", "claude-cli/2.1.332 (external, cli)")
                .with_header("Content-Type", "application/json")
                .with_timeout(8)
                .send()
                .map_err(|e| format!("requête OAuth usage Claude impossible : {e}"))?;
        if resp.status_code != 200 {
            return Err(format!("OAuth usage Claude HTTP {}", resp.status_code));
        }
        resp.as_str()
            .map(str::to_string)
            .map_err(|e| format!("lecture réponse OAuth usage Claude : {e}"))?
    } else {
        let dir_expr = match profile_dir.filter(|s| !s.trim().is_empty()) {
            Some(dir) => format!("Path({})", serde_json::to_string(dir).unwrap_or_default()),
            None => "Path.home() / '.claude'".to_string(),
        };
        let py = format!(
            "import json,urllib.request,urllib.error\n\
from pathlib import Path\n\
p={dir_expr}/'.credentials.json'\n\
tok=json.loads(p.read_text()).get('claudeAiOauth',{{}}).get('accessToken')\n\
assert tok\n\
req=urllib.request.Request('https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1',headers={{'Authorization':'Bearer '+tok,'anthropic-beta':'oauth-2025-04-20','User-Agent':'claude-cli/2.1.332 (external, cli)','Content-Type':'application/json'}})\n\
with urllib.request.urlopen(req,timeout=8) as r: print(r.read().decode())\n"
        );
        let remote_cmd = format!("python3 -c {}", shell_single_quote(&py));
        let child = Command::new("ssh")
            .args([
                "-o",
                "BatchMode=yes",
                "-o",
                "ConnectTimeout=4",
                "-o",
                "StrictHostKeyChecking=accept-new",
                machine_id,
                &remote_cmd,
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| {
                format!("sonde SSH OAuth usage Claude sur {machine_id} impossible : {e}")
            })?;
        run_command_with_timeout(child, 10)?
    };
    let trimmed = body.trim();
    if trimmed.is_empty() {
        return Err("réponse OAuth usage Claude vide".to_string());
    }
    let val: Value = serde_json::from_str(trimmed)
        .map_err(|_| "réponse OAuth usage Claude non JSON".to_string())?;
    parse_claude_oauth_usage_response(&val, now)
        .ok_or_else(|| "réponse OAuth usage Claude sans fenêtre ni reset".to_string())
}

fn codex_probe_error_means_logged_out(error: &str) -> bool {
    let lower = error.to_ascii_lowercase();
    lower.contains("authentication required")
        || lower.contains("not logged in")
        || lower.contains("401 unauthorized")
}

fn parse_cursor_list_models_logged_in(output: &str) -> bool {
    let lower = output.to_ascii_lowercase();
    if lower.contains("authentication required")
        || lower.contains("not logged in")
        || lower.contains("agent login")
        || lower.contains("please log in")
    {
        return false;
    }
    output.lines().any(|line| {
        let t = line.trim();
        t == "auto"
            || (t.contains('-')
                && t.bytes()
                    .next()
                    .is_some_and(|b| b.is_ascii_lowercase() || b.is_ascii_digit()))
    })
}

fn probe_cursor_auth(
    command: &str,
    profile_dir: Option<&str>,
    is_local: bool,
    machine_id: &str,
) -> Result<bool, String> {
    #[cfg(target_os = "macos")]
    if is_local {
        let has_keychain = std::env::var_os("HOME").is_some_and(|h| {
            Path::new(&h)
                .join("Library/Keychains/login.keychain-db")
                .is_file()
        });
        if !has_keychain {
            return Ok(false);
        }
    }
    let child = if is_local {
        let mut cmd = Command::new(command);
        cmd.arg("--list-models")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if let Some(dir) = profile_dir.filter(|s| !s.trim().is_empty()) {
            cmd.env("CURSOR_CONFIG_DIR", dir);
        }
        cmd.spawn()
            .map_err(|e| format!("cursor-agent local impossible : {e}"))?
    } else {
        let env_prefix = match profile_dir.filter(|s| !s.trim().is_empty()) {
            Some(dir) => format!("CURSOR_CONFIG_DIR={} ", shell_single_quote(dir)),
            None => String::new(),
        };
        let unlock = crate::keychain_unlock::PRELUDE;
        let remote_cmd = format!(
            "{unlock}if [ \"$(uname -s)\" = \"Darwin\" ] && [ ! -f \"$HOME/Library/Keychains/login.keychain-db\" ]; then printf 'unauthenticated\\n'; exit 0; fi; PATH=\"$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH\" {env_prefix}{} --list-models 2>&1 || true",
            shell_single_quote(command)
        );
        Command::new("ssh")
            .args([
                "-o",
                "BatchMode=yes",
                "-o",
                "ConnectTimeout=4",
                "-o",
                "StrictHostKeyChecking=accept-new",
                machine_id,
                &remote_cmd,
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("sonde SSH cursor sur {machine_id} impossible : {e}"))?
    };
    let raw = run_command_with_timeout(child, CURSOR_PROBE_TIMEOUT_SECS)?;
    if !is_local && raw.trim().is_empty() {
        return Err("machine hors ligne ou cursor-agent vide".to_string());
    }
    Ok(parse_cursor_list_models_logged_in(&raw))
}

fn probe_glm_auth(
    profile_dir: Option<&str>,
    is_local: bool,
    machine_id: &str,
) -> Result<bool, String> {
    if is_local {
        if let Some(dir) = profile_dir.filter(|s| !s.trim().is_empty()) {
            return Ok(Path::new(dir).exists());
        }
        if let Ok(home) = std::env::var("HOME") {
            return Ok(PathBuf::from(home).join(".claude-glm").exists());
        }
        return Ok(false);
    }
    let dir_check = match profile_dir.filter(|s| !s.trim().is_empty()) {
        Some(dir) => format!("[ -d {} ] && echo OK || echo NO", shell_single_quote(dir)),
        None => "[ -d \"$HOME/.claude-glm\" ] && echo OK || echo NO".to_string(),
    };
    let child = Command::new("ssh")
        .args([
            "-o",
            "BatchMode=yes",
            "-o",
            "ConnectTimeout=4",
            "-o",
            "StrictHostKeyChecking=accept-new",
            machine_id,
            &dir_check,
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("sonde SSH glm sur {machine_id} impossible : {e}"))?;
    let raw = run_command_with_timeout(child, CLAUDE_AUTH_PROBE_TIMEOUT_SECS)?;
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("machine hors ligne".to_string());
    }
    Ok(trimmed == "OK")
}

#[derive(Debug, Clone, Default)]
struct CursorProbeResult {
    logged_in: bool,
    account_email: Option<String>,
    plan_type: Option<String>,
    windows: Vec<CachedWindow>,
}

#[derive(Debug, Clone, Default)]
struct GlmProbeResult {
    logged_in: bool,
    plan_type: Option<String>,
    windows: Vec<CachedWindow>,
}

fn parse_epoch_ms_value(val: Option<&Value>) -> Option<i64> {
    let raw = match val? {
        Value::Number(n) => n.as_i64(),
        Value::String(s) => s.trim().parse::<i64>().ok(),
        _ => None,
    }?;
    if raw <= 0 {
        return None;
    }
    Some(if raw > 100_000_000_000 {
        raw / 1000
    } else {
        raw
    })
}

fn parse_cursor_usage_response(val: &Value, now: i64) -> Option<CursorProbeResult> {
    let plan = val.get("planUsage").and_then(Value::as_object)?;
    let used_f = plan
        .get("totalPercentUsed")
        .and_then(Value::as_f64)
        .or_else(|| {
            let lim = plan.get("limit").and_then(Value::as_f64)?;
            let rem = plan.get("remaining").and_then(Value::as_f64)?;
            if lim > 0.0 {
                Some(((lim - rem) / lim) * 100.0)
            } else {
                None
            }
        })?;
    let used = used_f.round().clamp(0.0, 100.0) as u8;
    let resets_at = parse_epoch_ms_value(val.get("billingCycleEnd"));
    let status = if used >= 100 { "rejected" } else { "allowed" }.to_string();
    let window = CachedWindow {
        window: "monthly".to_string(),
        pool: None,
        used_percent: Some(used),
        resets_at,
        status,
        observed_at: now,
        own_used_percent: None,
    };
    Some(CursorProbeResult {
        logged_in: true,
        account_email: None,
        plan_type: None,
        windows: vec![window],
    })
}

fn read_local_cursor_access_token(profile_dir: Option<&str>) -> Option<String> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(dir) = profile_dir.filter(|s| !s.trim().is_empty()) {
        candidates.push(PathBuf::from(dir).join("auth.json"));
    }
    if let Ok(home) = std::env::var("HOME") {
        candidates.push(PathBuf::from(&home).join(".config/cursor/auth.json"));
        candidates.push(PathBuf::from(&home).join(".cursor/auth.json"));
    }
    for path in candidates {
        if let Ok(raw) = std::fs::read_to_string(&path)
            && let Ok(val) = serde_json::from_str::<Value>(&raw)
            && let Some(tok) = val
                .get("accessToken")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
        {
            return Some(tok.to_string());
        }
    }
    #[cfg(target_os = "macos")]
    {
        if let Ok(out) = Command::new("security")
            .args(["find-generic-password", "-s", "cursor-access-token", "-w"])
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
            && out.status.success()
        {
            let tok = String::from_utf8_lossy(&out.stdout).trim().to_string();
            if !tok.is_empty() {
                return Some(tok);
            }
        }
    }
    None
}

fn probe_cursor_quota(
    command: &str,
    profile_dir: Option<&str>,
    is_local: bool,
    machine_id: &str,
    now: i64,
) -> Result<CursorProbeResult, String> {
    let api_json: Option<String> = if is_local {
        read_local_cursor_access_token(profile_dir).and_then(|token| {
            let resp = minreq::post(
                "https://api2.cursor.sh/aiserver.v1.DashboardService/GetCurrentPeriodUsage",
            )
            .with_header("Authorization", format!("Bearer {token}"))
            .with_header("Content-Type", "application/json")
            .with_header("Connect-Protocol-Version", "1")
            .with_header("User-Agent", "bridget-usage/1.0")
            .with_body("{}")
            .with_timeout(8)
            .send()
            .ok()?;
            if resp.status_code != 200 {
                return None;
            }
            resp.as_str().ok().map(str::to_string)
        })
    } else {
        let dir_lit = profile_dir
            .filter(|s| !s.trim().is_empty())
            .and_then(|d| serde_json::to_string(d).ok())
            .unwrap_or_else(|| "None".to_string());
        let py = format!(
            "import json,subprocess,urllib.request\n\
from pathlib import Path\n\
cands=[]\n\
d={dir_lit}\n\
if d: cands.append(Path(d)/'auth.json')\n\
cands+=[Path.home()/'.config/cursor/auth.json',Path.home()/'.cursor/auth.json']\n\
tok=''\n\
for p in cands:\n\
  if p.is_file():\n\
    try:\n\
      tok=(json.loads(p.read_text()).get('accessToken') or '').strip()\n\
      if tok: break\n\
    except Exception: pass\n\
if not tok:\n\
  try:\n\
    tok=subprocess.check_output(['security','find-generic-password','-s','cursor-access-token','-w'],stderr=subprocess.DEVNULL,text=True).strip()\n\
  except Exception: pass\n\
if tok:\n\
  req=urllib.request.Request('https://api2.cursor.sh/aiserver.v1.DashboardService/GetCurrentPeriodUsage',data=b'{{}}',headers={{'Authorization':'Bearer '+tok,'Content-Type':'application/json','Connect-Protocol-Version':'1','User-Agent':'bridget-usage/1.0'}},method='POST')\n\
  with urllib.request.urlopen(req,timeout=8) as r: print(r.read().decode())\n"
        );
        let remote_cmd = format!(
            "{}python3 -c {} 2>/dev/null || true",
            crate::keychain_unlock::PRELUDE,
            shell_single_quote(&py)
        );
        Command::new("ssh")
            .args([
                "-o",
                "BatchMode=yes",
                "-o",
                "ConnectTimeout=4",
                "-o",
                "StrictHostKeyChecking=accept-new",
                machine_id,
                &remote_cmd,
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .ok()
            .and_then(|c| run_command_with_timeout(c, CURSOR_PROBE_TIMEOUT_SECS).ok())
            .filter(|s| !s.trim().is_empty())
    };

    if let Some(raw) = api_json
        && let Ok(val) = serde_json::from_str::<Value>(raw.trim())
        && let Some(parsed) = parse_cursor_usage_response(&val, now)
    {
        return Ok(parsed);
    }

    let logged_in = probe_cursor_auth(command, profile_dir, is_local, machine_id)?;
    Ok(CursorProbeResult {
        logged_in,
        ..CursorProbeResult::default()
    })
}

fn parse_glm_usage_response(val: &Value, now: i64) -> Option<GlmProbeResult> {
    let data = val.get("data").and_then(Value::as_object)?;
    let limits = data.get("limits").and_then(Value::as_array)?;
    let mut windows = Vec::new();
    for item in limits {
        let Some(obj) = item.as_object() else {
            continue;
        };
        let ltype = obj.get("type").and_then(Value::as_str).unwrap_or("");
        let unit = obj.get("unit").and_then(Value::as_i64).unwrap_or(0);
        let number = obj.get("number").and_then(Value::as_i64).unwrap_or(0);
        let Some(pct_f) = obj.get("percentage").and_then(Value::as_f64) else {
            continue;
        };
        let used = pct_f.round().clamp(0.0, 100.0) as u8;
        let resets_at = parse_epoch_ms_value(obj.get("nextResetTime"));
        let win_key = match ltype {
            "TOKENS_LIMIT" => {
                if unit == 3 && number == 5 {
                    "five_hour".to_string()
                } else if unit == 6 || number == 7 {
                    "weekly".to_string()
                } else if unit == 3 && number > 0 {
                    format!("primary/{}m", number * 60)
                } else {
                    "tokens".to_string()
                }
            }
            "TIME_LIMIT" => "mcp_monthly".to_string(),
            _ => continue,
        };
        let status = if used >= 100 { "rejected" } else { "allowed" }.to_string();
        windows.push(CachedWindow {
            window: win_key,
            pool: None,
            used_percent: Some(used),
            resets_at,
            status,
            observed_at: now,
            own_used_percent: None,
        });
    }
    if windows.is_empty() {
        return None;
    }
    let plan_type = data
        .get("level")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(format_plan_type);
    Some(GlmProbeResult {
        logged_in: true,
        plan_type,
        windows,
    })
}

fn read_local_zai_api_key() -> Option<String> {
    if let Ok(key) = std::env::var("ZAI_API_KEY") {
        let trimmed = key.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_string());
        }
    }
    if let Ok(home) = std::env::var("HOME") {
        let key_path = PathBuf::from(&home).join(".config/bridget/zai.key");
        if let Ok(raw) = std::fs::read_to_string(key_path) {
            let trimmed = raw.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    #[cfg(target_os = "macos")]
    {
        if let Ok(out) = Command::new("security")
            .args(["find-generic-password", "-s", "ZAI_API_KEY", "-w"])
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
            && out.status.success()
        {
            let key = String::from_utf8_lossy(&out.stdout).trim().to_string();
            if !key.is_empty() {
                return Some(key);
            }
        }
    }
    None
}

fn probe_glm_quota(
    profile_dir: Option<&str>,
    is_local: bool,
    machine_id: &str,
    now: i64,
) -> Result<GlmProbeResult, String> {
    let api_json: Option<String> = if is_local {
        read_local_zai_api_key().and_then(|key| {
            let resp = minreq::get("https://api.z.ai/api/monitor/usage/quota/limit")
                .with_header("Authorization", format!("Bearer {key}"))
                .with_header("Accept", "application/json")
                .with_header("User-Agent", "bridget-usage/1.0")
                .with_timeout(8)
                .send()
                .ok()?;
            if resp.status_code != 200 {
                return None;
            }
            resp.as_str().ok().map(str::to_string)
        })
    } else {
        let py = "import os,subprocess,urllib.request\n\
from pathlib import Path\n\
key=os.environ.get('ZAI_API_KEY','').strip()\n\
p=Path.home()/'.config/bridget/zai.key'\n\
if not key and p.is_file():\n\
  try: key=p.read_text().strip()\n\
  except Exception: pass\n\
if not key:\n\
  try:\n\
    key=subprocess.check_output(['security','find-generic-password','-s','ZAI_API_KEY','-w'],stderr=subprocess.DEVNULL,text=True).strip()\n\
  except Exception: pass\n\
if key:\n\
  req=urllib.request.Request('https://api.z.ai/api/monitor/usage/quota/limit',headers={'Authorization':'Bearer '+key,'Accept':'application/json','User-Agent':'bridget-usage/1.0'})\n\
  with urllib.request.urlopen(req,timeout=8) as r: print(r.read().decode())\n";
        let remote_cmd = format!(
            "{}python3 -c {} 2>/dev/null || true",
            crate::keychain_unlock::PRELUDE,
            shell_single_quote(py)
        );
        Command::new("ssh")
            .args([
                "-o",
                "BatchMode=yes",
                "-o",
                "ConnectTimeout=4",
                "-o",
                "StrictHostKeyChecking=accept-new",
                machine_id,
                &remote_cmd,
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .ok()
            .and_then(|c| run_command_with_timeout(c, CLAUDE_AUTH_PROBE_TIMEOUT_SECS).ok())
            .filter(|s| !s.trim().is_empty())
    };

    if let Some(raw) = api_json
        && let Ok(val) = serde_json::from_str::<Value>(raw.trim())
        && let Some(parsed) = parse_glm_usage_response(&val, now)
    {
        return Ok(parsed);
    }

    let logged_in = probe_glm_auth(profile_dir, is_local, machine_id)?;
    Ok(GlmProbeResult {
        logged_in,
        ..GlmProbeResult::default()
    })
}

fn shell_single_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

fn fetch_remote_cache_if_useful(
    local_machine: &str,
    machines: &[String],
    allow_ssh_fallback: bool,
) -> Option<UsageCacheFile> {
    let master = crate::accounts_connect::resolve_federation_master();
    if master
        .as_ref()
        .is_some_and(|m| m.is_local || m.host == local_machine)
    {
        return None;
    }
    // 1) Voie rapide native via `bridget.sock` (~15 ms, zero SSH).
    if let Ok(ns) = crate::environment::Namespace::from_environment()
        && let Ok(payload) = crate::communication::client::fetch_usage_quota_cache(&ns.socket)
        && let Ok(parsed) = serde_json::from_str::<UsageCacheFile>(&payload)
    {
        return Some(parsed);
    }
    if !allow_ssh_fallback {
        return None;
    }
    let master = master?;
    if !machines.iter().any(|m| m == &master.host) {
        return None;
    }
    let remote_cache = if master.core_dir.is_absolute() {
        shell_single_quote(
            &master
                .core_dir
                .join("usage-quotas.json")
                .display()
                .to_string(),
        )
    } else {
        "~/.cache/bridget-core/usage-quotas.json".to_string()
    };
    let cmd = format!("cat {remote_cache} 2>/dev/null || true");
    let output = Command::new("ssh")
        .args([
            "-o",
            "BatchMode=yes",
            "-o",
            "ConnectTimeout=3",
            &master.host,
            &cmd,
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    if !output.status.success() || output.stdout.is_empty() {
        return None;
    }
    serde_json::from_slice::<UsageCacheFile>(&output.stdout).ok()
}

/// Pousse les entrees locales fraiches de cette machine vers le cache `usage-quotas.json` du maitre.
/// 1) Passe d'abord par le socket natif federe `bridget.sock` (fonctionne sur toutes les
///    machines enrolees, meme sans alias SSH vers le maitre, ~10 ms).
/// 2) En repli best-effort (ex. maitre ancien pendant un rollback), tente SSH vers le maitre resolu.
fn push_local_cache_to_master_if_useful(
    local_machine: &str,
    machines: &[String],
    cache: &UsageCacheFile,
    force_push_to_master: bool,
) {
    let master = crate::accounts_connect::resolve_federation_master();
    if cfg!(test)
        || master
            .as_ref()
            .is_some_and(|m| m.is_local || m.host == local_machine)
        || (!force_push_to_master
            && master
                .as_ref()
                .is_some_and(|m| !machines.iter().any(|h| h == &m.host)))
    {
        return;
    }
    let mut subset = UsageCacheFile {
        version: 1,
        entries: BTreeMap::new(),
        remembered_accounts: BTreeMap::new(),
    };
    for (k, entry) in &cache.entries {
        // Une entrée Claude n'a souvent qu'une vérification de connexion (email, sans
        // fenêtre de quota) : la transmettre aussi, sinon le maître ignore l'email
        // et affiche le nom de la connexion comme un compte distinct.
        if entry.machine_id == local_machine
            && (entry.observed_at > 0 || entry.auth_checked_at.is_some())
        {
            subset.entries.insert(k.clone(), entry.clone());
        }
    }
    if subset.entries.is_empty() {
        return;
    }
    let Ok(payload_str) = serde_json::to_string(&subset) else {
        return;
    };
    if let Ok(ns) = crate::environment::Namespace::from_environment()
        && crate::communication::client::push_usage_quota_cache(&ns.socket, payload_str.clone())
            .is_ok()
    {
        return;
    }
    let Some(master) = master.filter(|m| !m.is_local && m.host != local_machine) else {
        return;
    };
    let payload = payload_str.as_bytes();
    let Ok(mut child) = Command::new("ssh")
        .args([
            "-o",
            "BatchMode=yes",
            "-o",
            "ConnectTimeout=3",
            &master.host,
            "\"$HOME/.local/bin/bridget\" usage --merge-stdin",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
    else {
        return;
    };
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(payload);
    }
    let deadline = std::time::Instant::now() + Duration::from_secs(4);
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) => {
                if std::time::Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    break;
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(_) => break,
        }
    }
}

fn collect_live_daemon_rate_limits(now: i64) -> Vec<(String, String, Vec<CachedWindow>)> {
    let Ok(ns) = crate::environment::Namespace::from_environment() else {
        return Vec::new();
    };
    let Ok(DaemonToWrapper::AgentList { agents }) = crate::communication::client::directory_request(
        None,
        &ns.socket,
        CommunicationDirectoryScope::Global,
        None,
    ) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for agent in agents {
        if agent.rate_limits.is_empty() {
            continue;
        }
        let engine = infer_engine_from_agent_type(&agent.agent_type).to_string();
        let windows = agent
            .rate_limits
            .into_iter()
            .filter(|f| f.window != "account/credits")
            .map(|f| CachedWindow {
                window: f.window,
                pool: None,
                used_percent: f.used_percent,
                resets_at: f.resets_at,
                status: f.status,
                observed_at: now,
                own_used_percent: None,
            })
            .collect::<Vec<_>>();
        if !windows.is_empty() {
            out.push((engine, agent.agent_type, windows));
        }
    }
    out
}

/// Indique si une fenêtre mise en cache est expirée à l'instant `now` :
/// - `resets_at <= now` (remise à zéro dépassée) ;
/// - ou absence de `resets_at` alors que `observed_at` dépasse la durée naturelle
///   de la fenêtre (5 h, 7 j, 30 j ; 24 h pour `unknown`).
fn is_cached_window_expired(w: &CachedWindow, now: i64) -> bool {
    let valid_resets_at = w.resets_at.filter(|&at| at > 0);
    if valid_resets_at.is_some_and(|at| at <= now) {
        return true;
    }
    if valid_resets_at.is_none() && w.observed_at > 0 && now > w.observed_at {
        let age = now.saturating_sub(w.observed_at);
        let max_age = if w.window == "unknown" {
            24 * 3600
        } else {
            inferred_window_duration_secs(&w.window, &format_window_label(&w.window))
        };
        if age >= max_age {
            return true;
        }
    }
    false
}

fn materialize_windows(
    windows: &BTreeMap<String, CachedWindow>,
    now: i64,
) -> (Vec<QuotaWindow>, bool) {
    let mut out = Vec::new();
    let mut any_live = false;
    for w in windows.values() {
        if w.window == "unknown"
            && !matches!(w.status.as_str(), "rejected" | "rate_limit_reached")
            && (w.used_percent.is_none() || w.used_percent.is_some_and(|p| p >= 100))
        {
            continue;
        }
        let expired = is_cached_window_expired(w, now);
        let win_obs = (w.observed_at > 0).then_some(w.observed_at);
        if expired {
            out.push(QuotaWindow {
                window: w.window.clone(),
                label: format_window_label(&w.window),
                pool: w.pool.clone(),
                used_percent: None,
                remaining_percent: None,
                resets_at: w.resets_at,
                status: "reset_elapsed".to_string(),
                delta_1h: None,
                own_used_percent: None,
                observed_at: win_obs,
            });
        } else {
            any_live = true;
            let remaining = w.used_percent.map(|u| 100u8.saturating_sub(u.min(100)));
            out.push(QuotaWindow {
                window: w.window.clone(),
                label: format_window_label(&w.window),
                pool: w.pool.clone(),
                used_percent: w.used_percent,
                remaining_percent: remaining,
                resets_at: w.resets_at,
                status: w.status.clone(),
                delta_1h: None,
                own_used_percent: w
                    .own_used_percent
                    .filter(|own| Some(*own) != w.used_percent),
                observed_at: win_obs,
            });
        }
    }
    out.sort_by(|a, b| a.label.cmp(&b.label).then_with(|| a.window.cmp(&b.window)));
    (out, any_live)
}

fn materialize_remembered_windows(
    windows: &BTreeMap<String, CachedWindow>,
    now: i64,
    engine: &str,
) -> Vec<QuotaWindow> {
    let mut out = Vec::new();
    for w in windows.values() {
        if w.window == "unknown"
            && !matches!(w.status.as_str(), "rejected" | "rate_limit_reached")
            && (w.used_percent.is_none() || w.used_percent.is_some_and(|p| p >= 100))
        {
            continue;
        }
        let expired = is_cached_window_expired(w, now);
        let win_obs = (w.observed_at > 0).then_some(w.observed_at);
        if expired {
            out.push(QuotaWindow {
                window: w.window.clone(),
                label: format_window_label(&w.window),
                pool: w.pool.clone(),
                used_percent: Some(0),
                remaining_percent: Some(100),
                resets_at: w.resets_at,
                status: "reset_elapsed".to_string(),
                delta_1h: None,
                own_used_percent: None,
                observed_at: win_obs,
            });
        } else {
            let remaining = w.used_percent.map(|u| 100u8.saturating_sub(u.min(100)));
            out.push(QuotaWindow {
                window: w.window.clone(),
                label: format_window_label(&w.window),
                pool: w.pool.clone(),
                used_percent: w.used_percent,
                remaining_percent: remaining,
                resets_at: w.resets_at,
                status: w.status.clone(),
                delta_1h: None,
                own_used_percent: w
                    .own_used_percent
                    .filter(|own| Some(*own) != w.used_percent),
                observed_at: win_obs,
            });
        }
    }
    sort_windows_for_engine(engine, &mut out);
    out
}

fn update_remembered_accounts(
    cache: &mut UsageCacheFile,
    subs: &[SubscriptionQuota],
    now: i64,
) -> bool {
    let mut dirty = false;
    for s in subs {
        if !matches!(s.engine.as_str(), "antigravity" | "codex" | "claude") {
            continue;
        }
        if !matches!(s.source_state.as_str(), "live_probe" | "observed") || s.windows.is_empty() {
            continue;
        }
        let Some(email) = s
            .account_email
            .as_deref()
            .map(str::trim)
            .filter(|e| !e.is_empty() && e.contains('@'))
        else {
            continue;
        };
        let key = format!("{}:{}", s.engine, email.to_ascii_lowercase());
        let obs = s.observed_at.unwrap_or(now);
        let mut wmap = BTreeMap::new();
        for w in &s.windows {
            if w.status == "reset_elapsed" && w.resets_at.filter(|&at| at > 0).is_none() {
                continue;
            }
            let used = w.used_percent.or_else(|| {
                w.remaining_percent
                    .map(|r| 100u8.saturating_sub(r.min(100)))
            });
            wmap.insert(
                w.window.clone(),
                CachedWindow {
                    window: w.window.clone(),
                    pool: w.pool.clone(),
                    used_percent: used,
                    resets_at: w.resets_at,
                    status: w.status.clone(),
                    observed_at: w.observed_at.unwrap_or(obs),
                    own_used_percent: None,
                },
            );
        }
        let should_update = cache.remembered_accounts.get(&key).is_none_or(|prev| {
            prev.observed_at < obs
                || prev.account_id != s.account_id
                || prev.windows.len() != wmap.len()
        });
        if should_update {
            cache.remembered_accounts.insert(
                key,
                CachedQuotaEntry {
                    engine: s.engine.clone(),
                    machine_id: s.machine_id.clone(),
                    account_id: s.account_id.clone(),
                    account_email: Some(email.to_string()),
                    // Connexions où ce compte a été vu : relie le relevé mémorisé à sa
                    // ligne quand le profil se déconnecte et perd son email.
                    connection_id: Some(s.connection_ids.join(",")).filter(|c| !c.is_empty()),
                    logged_in: Some(false),
                    plan_type: s.plan_type.clone(),
                    source: "remembered_account".to_string(),
                    windows: wmap,
                    credits_balance: s.credits_balance.clone(),
                    credits_unlimited: s.credits_unlimited,
                    manual_resets_available: s.manual_resets_available,
                    manual_reset_expirations: s.manual_reset_expirations.clone(),
                    observed_at: obs,
                    ..CachedQuotaEntry::default()
                },
            );
            dirty = true;
        }
    }
    let before = cache.remembered_accounts.len();
    cache.remembered_accounts.retain(|_, entry| {
        let has_future_reset = entry
            .windows
            .values()
            .any(|w| w.resets_at.is_some_and(|at| at > now));
        has_future_reset || now.saturating_sub(entry.observed_at) <= REMEMBERED_ACCOUNT_TTL_SECS
    });
    if cache.remembered_accounts.len() != before {
        dirty = true;
    }
    dirty
}

fn append_inactive_remembered_accounts(
    cache: &UsageCacheFile,
    subs: &mut Vec<SubscriptionQuota>,
    filter: Option<&str>,
    engine_connections: &BTreeMap<String, Vec<String>>,
    now: i64,
) {
    let active_emails: BTreeSet<(String, String)> = subs
        .iter()
        .filter_map(|s| {
            s.account_email
                .as_deref()
                .map(|e| (s.engine.clone(), e.trim().to_ascii_lowercase()))
        })
        .collect();
    let active_ids: BTreeSet<(String, String)> = subs
        .iter()
        .filter_map(|s| {
            s.account_id
                .as_deref()
                .filter(|id| !id.is_empty())
                .map(|id| (s.engine.clone(), id.to_string()))
        })
        .collect();

    for (key, entry) in &cache.remembered_accounts {
        if let Some(f) = filter
            && entry.engine != f
        {
            continue;
        }
        let Some(email) = entry
            .account_email
            .as_deref()
            .map(str::trim)
            .filter(|e| !e.is_empty())
        else {
            continue;
        };
        if active_emails.contains(&(entry.engine.clone(), email.to_ascii_lowercase())) {
            continue;
        }
        if entry
            .account_id
            .as_deref()
            .is_some_and(|id| active_ids.contains(&(entry.engine.clone(), id.to_string())))
        {
            continue;
        }
        let windows = materialize_remembered_windows(&entry.windows, now, &entry.engine);
        if windows.is_empty() {
            continue;
        }
        // Ligne existante du même compte, devenue anonyme (profil déconnecté) :
        // y fusionner l'email et le dernier relevé au lieu d'ajouter un doublon.
        let seen: BTreeSet<&str> = entry
            .connection_id
            .as_deref()
            .unwrap_or("")
            .split(',')
            .filter(|c| !c.is_empty())
            .collect();
        let compact: String = email
            .to_ascii_lowercase()
            .chars()
            .filter(char::is_ascii_alphanumeric)
            .collect();
        if let Some(sub) = subs.iter_mut().find(|s| {
            s.engine == entry.engine
                && s.account_email
                    .as_deref()
                    .is_none_or(|e| e.trim().is_empty())
                && s.connection_ids.iter().any(|c| {
                    seen.contains(c.as_str()) || (compact.len() >= 6 && c.contains(&compact))
                })
        }) {
            sub.account_label = email.to_string();
            sub.account_email = Some(email.to_string());
            if sub.windows.is_empty() {
                sub.windows = windows;
                sub.observed_at = Some(entry.observed_at);
            }
            continue;
        }
        let conns = engine_connections
            .get(&entry.engine)
            .cloned()
            .unwrap_or_default();
        subs.push(SubscriptionQuota {
            id: format!("remembered:{key}"),
            engine: entry.engine.clone(),
            provider_label: provider_display_name(&entry.engine).to_string(),
            account_label: email.to_string(),
            account_email: Some(email.to_string()),
            logged_in: Some(false),
            machine_id: "Hors session active".to_string(),
            machines: Vec::new(),
            account_id: entry.account_id.clone(),
            connection_ids: conns,
            plan_type: entry.plan_type.clone(),
            source_state: "inactive_cached".to_string(),
            source_label: "Hors session active (dernier relevé)".to_string(),
            windows,
            credits_balance: entry.credits_balance.clone(),
            credits_unlimited: entry.credits_unlimited,
            manual_resets_available: entry.manual_resets_available,
            manual_reset_expirations: entry.manual_reset_expirations.clone(),
            observed_at: Some(entry.observed_at),
            detail: Some("Compte observé précédemment, actuellement hors session active.".into()),
        });
    }
}

/// Profils isolés d'un même compte (`account-<moteur>-<nom>-<machine>`) encore non
/// connectés : sans email, ils formaient une ligne à part. Les rattacher à la ligne
/// du même nom de profil qui porte l'email. O(S x C), quelques dizaines au plus.
fn merge_anonymous_slot_siblings(subs: &mut Vec<SubscriptionQuota>) {
    let slot_prefixes = |s: &SubscriptionQuota| -> Vec<String> {
        let head = format!("account-{}-", s.engine);
        s.connection_ids
            .iter()
            .filter(|c| c.starts_with(&head))
            .filter_map(|c| {
                s.machines
                    .iter()
                    .find_map(|m| c.strip_suffix(&format!("-{m}")))
                    .map(str::to_string)
            })
            .collect()
    };
    let mut i = 0;
    while i < subs.len() {
        let anonymous = subs[i]
            .account_email
            .as_deref()
            .is_none_or(|e| e.trim().is_empty());
        let prefixes = if anonymous {
            slot_prefixes(&subs[i])
        } else {
            Vec::new()
        };
        let target = (!prefixes.is_empty())
            .then(|| {
                subs.iter().position(|t| {
                    t.engine == subs[i].engine
                        && t.account_email
                            .as_deref()
                            .is_some_and(|e| !e.trim().is_empty())
                        && slot_prefixes(t).iter().any(|p| prefixes.contains(p))
                })
            })
            .flatten();
        let Some(t) = target else {
            i += 1;
            continue;
        };
        let moved = subs.remove(i);
        let t = if t > i { t - 1 } else { t };
        for c in moved.connection_ids {
            if !subs[t].connection_ids.contains(&c) {
                subs[t].connection_ids.push(c);
            }
        }
        for m in moved.machines {
            if !subs[t].machines.contains(&m) {
                subs[t].machines.push(m);
            }
        }
    }
}

fn sort_machines_local_first(machines: &mut [String], local_machine: &str) {
    machines.sort_by(|a, b| {
        let a_loc = a == local_machine;
        let b_loc = b == local_machine;
        b_loc.cmp(&a_loc).then_with(|| a.cmp(b))
    });
}

fn sort_windows_for_engine(engine: &str, windows: &mut [QuotaWindow]) {
    if engine == "antigravity" {
        let rank = |w: &str| match w {
            "gemini-5h" => 0,
            "gemini-weekly" => 1,
            "3p-5h" => 2,
            "3p-weekly" => 3,
            _ => 4,
        };
        windows.sort_by(|a, b| {
            rank(&a.window)
                .cmp(&rank(&b.window))
                .then_with(|| a.label.cmp(&b.label))
        });
    } else if engine == "claude" {
        let rank = |w: &str| match w {
            "five_hour" => 0,
            "seven_day" => 1,
            "seven_day_fable" | "seven_day_overage_included" => 2,
            "seven_day_opus" => 3,
            "seven_day_sonnet" => 4,
            _ => 5,
        };
        windows.sort_by(|a, b| {
            rank(&a.window)
                .cmp(&rank(&b.window))
                .then_with(|| a.window.cmp(&b.window))
        });
    } else {
        let rank = |lbl: &str| match lbl {
            "5h" => 0,
            "7j" => 1,
            _ => 2,
        };
        windows.sort_by(|a, b| {
            rank(&a.label)
                .cmp(&rank(&b.label))
                .then_with(|| a.window.cmp(&b.window))
        });
    }
}

fn canonical_merge_window_key<'a>(engine: &str, window: &'a str) -> &'a str {
    if engine == "claude" && window == "seven_day_overage_included" {
        "seven_day_fable"
    } else {
        window
    }
}

#[cfg(test)]
fn merge_quota_windows(target: &mut Vec<QuotaWindow>, incoming: Vec<QuotaWindow>, engine: &str) {
    merge_quota_windows_with_obs(target, incoming, engine, None, None);
}

/// Fusion commutative des fenetres de quota entre machines :
/// 1) Un cycle de reset clairement posterieur (`resets_at` > +120 s) prime toujours.
/// 2) Si `resets_at` manque d'un cote ou si un releve est nettement plus frais (`> 1800 s`,
///    ex. une machine hors ligne depuis des heures), le releve le plus frais prime.
/// 3) Entre deux releves contemporains du meme cycle, la valeur la plus restrictive
///    (`remaining_percent` minimal) gagne de maniere deterministe et independante de l'ordre.
fn merge_quota_windows_with_obs(
    target: &mut Vec<QuotaWindow>,
    incoming: Vec<QuotaWindow>,
    engine: &str,
    existing_obs: Option<i64>,
    incoming_obs: Option<i64>,
) {
    const STALE_OBS_GAP_SECS: i64 = 1800;
    for w in incoming {
        let w_canon = canonical_merge_window_key(engine, &w.window);
        if let Some(existing) = target.iter_mut().find(|e| {
            canonical_merge_window_key(engine, &e.window) == w_canon
                || (engine != "claude" && e.label == w.label)
        }) {
            // Sur Claude, la sonde OAuth canonique `seven_day_fable` prime toujours sur l'ancien alias passif.
            let existing_is_canonical_fable = engine == "claude"
                && existing.window == "seven_day_fable"
                && w.window == "seven_day_overage_included";
            let incoming_is_canonical_fable = engine == "claude"
                && w.window == "seven_day_fable"
                && existing.window == "seven_day_overage_included";
            let prefer_new = if existing_is_canonical_fable {
                false
            } else if incoming_is_canonical_fable
                || (w.remaining_percent.is_some() && existing.remaining_percent.is_none())
            {
                true
            } else if w.remaining_percent.is_none() && existing.remaining_percent.is_some() {
                false
            } else if w.status != "reset_elapsed" && existing.status == "reset_elapsed" {
                true
            } else if existing.status != "reset_elapsed" && w.status == "reset_elapsed" {
                false
            } else if let (Some(w_rem), Some(e_rem)) =
                (w.remaining_percent, existing.remaining_percent)
            {
                let w_obs = w.observed_at.or(incoming_obs);
                let e_obs = existing.observed_at.or(existing_obs);
                let obs_delta = match (w_obs, e_obs) {
                    (Some(io), Some(eo)) => Some(io.saturating_sub(eo)),
                    _ => None,
                };
                match (w.resets_at, existing.resets_at) {
                    (Some(wr), Some(er)) if wr > er + 120 => true,
                    (Some(wr), Some(er)) if er > wr + 120 => false,
                    // Si un releve est beaucoup plus recent (> 30 min) et que l'autre n'a pas de resets_at
                    // plus recent, on evite qu'une machine hors ligne bloque un quota fraichement renouvele.
                    _ if obs_delta.is_some_and(|d| d > STALE_OBS_GAP_SECS) => true,
                    _ if obs_delta.is_some_and(|d| d < -STALE_OBS_GAP_SECS) => false,
                    // Quand resets_at manque d'un seul cote sur deux releves contemporains,
                    // si l'un est frais apres reset (> 300 s plus recent), la fraicheur departage ;
                    // sinon le plus restrictif gagne de facon commutative.
                    (Some(_), None) | (None, Some(_))
                        if obs_delta.is_some_and(|d| d.saturating_abs() > 300) =>
                    {
                        obs_delta.unwrap_or(0) > 0
                    }
                    _ => {
                        let w_rej = matches!(w.status.as_str(), "rejected" | "rate_limit_reached");
                        let e_rej =
                            matches!(existing.status.as_str(), "rejected" | "rate_limit_reached");
                        if w_rem != e_rem {
                            w_rem < e_rem
                        } else if w_rej != e_rej {
                            w_rej
                        } else if w.resets_at.is_some() != existing.resets_at.is_some() {
                            w.resets_at.is_some()
                        } else {
                            w_obs > e_obs
                        }
                    }
                }
            } else {
                w.resets_at.unwrap_or(0) > existing.resets_at.unwrap_or(0)
            };
            if prefer_new {
                *existing = w;
            }
        } else {
            target.push(w);
        }
    }
    sort_windows_for_engine(engine, target);
}

fn propagate_known_emails_by_account_id(subs: &mut [SubscriptionQuota]) {
    let mut known: BTreeMap<(String, String), String> = BTreeMap::new();
    for s in subs.iter() {
        if let (Some(acc_id), Some(email)) = (
            s.account_id.as_deref().filter(|v| !v.is_empty()),
            s.account_email.as_deref().filter(|v| !v.is_empty()),
        ) {
            known
                .entry((s.engine.clone(), acc_id.to_string()))
                .or_insert_with(|| email.to_string());
        }
    }
    for s in subs.iter_mut() {
        if s.account_email.as_deref().is_none_or(str::is_empty)
            && let Some(acc_id) = s.account_id.as_deref().filter(|v| !v.is_empty())
            && let Some(email) = known.get(&(s.engine.clone(), acc_id.to_string()))
        {
            s.account_email = Some(email.clone());
            s.account_label = email.clone();
        }
    }
}

/// Identifie le nom court `<slug>` d'un profil isolé non connecté (`account-<engine>-<slug>-<machine>`)
/// afin de regrouper ses emplacements sur une même ligne multi-machines avant la première connexion OAuth.
fn managed_disconnected_fleet_slug(sub: &SubscriptionQuota) -> Option<String> {
    if sub.source_state != "disconnected"
        || sub.logged_in != Some(false)
        || sub.account_email.is_some()
        || sub.account_id.is_some()
    {
        return None;
    }
    let prefix = format!("account-{}-", sub.engine);
    let suffix = format!("-{}", sub.machine_id);
    for cid in &sub.connection_ids {
        if let Some(rest) = cid.strip_prefix(&prefix)
            && let Some(slug) = rest.strip_suffix(&suffix)
            && !slug.is_empty()
        {
            return Some(slug.to_string());
        }
    }
    None
}

/// Fusionne les abonnements partageant le même compte réel (Codex par `account_id`/`email`,
/// Antigravity par `empreinte`/`email`, Claude connecté par `email`, GLM et Cursor regroupés,
/// ainsi que les profils isolés multi-machines non connectés partageant le même nom court).
fn deduplicate_shared_accounts(
    subs: Vec<SubscriptionQuota>,
    local_machine: &str,
) -> Vec<SubscriptionQuota> {
    let mut by_account: BTreeMap<(String, String), SubscriptionQuota> = BTreeMap::new();
    let mut passthrough: Vec<SubscriptionQuota> = Vec::new();

    for mut sub in subs {
        sort_windows_for_engine(&sub.engine, &mut sub.windows);
        let dedup_key: Option<String> = match sub.engine.as_str() {
            "codex" => sub
                .account_id
                .clone()
                .filter(|s| !s.is_empty())
                .or_else(|| sub.account_email.clone().filter(|s| !s.is_empty()))
                .or_else(|| {
                    managed_disconnected_fleet_slug(&sub).map(|slug| format!("slot:{slug}"))
                }),
            "antigravity" => sub
                .account_email
                .clone()
                .filter(|s| !s.is_empty())
                .or_else(|| sub.account_id.clone().filter(|s| !s.is_empty()))
                .or_else(|| {
                    managed_disconnected_fleet_slug(&sub).map(|slug| format!("slot:{slug}"))
                }),
            "claude" => {
                if sub.logged_in == Some(true) {
                    sub.account_email.clone().filter(|s| !s.is_empty())
                } else {
                    managed_disconnected_fleet_slug(&sub).map(|slug| format!("slot:{slug}"))
                }
            }
            "glm" => Some("glm".to_string()),
            "cursor" => {
                if sub.source_state != "unavailable" {
                    Some("cursor".to_string())
                } else {
                    None
                }
            }
            _ => None,
        };

        let Some(acc_key) = dedup_key else {
            passthrough.push(sub);
            continue;
        };

        let key = (sub.engine.clone(), acc_key.clone());
        if let Some(existing) = by_account.get_mut(&key) {
            for m in &sub.machines {
                if !existing.machines.contains(m) {
                    existing.machines.push(m.clone());
                }
            }
            sort_machines_local_first(&mut existing.machines, local_machine);
            existing.machine_id = existing.machines.join(", ");
            for c in &sub.connection_ids {
                if !existing.connection_ids.contains(c) {
                    existing.connection_ids.push(c.clone());
                }
            }
            if existing.account_email.is_none() && sub.account_email.is_some() {
                existing.account_email = sub.account_email.clone();
            }
            if existing.account_id.is_none() && sub.account_id.is_some() {
                existing.account_id = sub.account_id.clone();
            }
            if existing.plan_type.is_none() && sub.plan_type.is_some() {
                existing.plan_type = sub.plan_type.clone();
            }
            if sub.logged_in == Some(true) {
                existing.logged_in = Some(true);
            }
            if sub.engine == "claude" {
                merge_quota_windows_with_obs(
                    &mut existing.windows,
                    sub.windows,
                    "claude",
                    existing.observed_at,
                    sub.observed_at,
                );
                existing.observed_at = existing.observed_at.max(sub.observed_at);
                if sub.manual_resets_available.is_some() {
                    existing.manual_resets_available = sub.manual_resets_available;
                }
                if !sub.manual_reset_expirations.is_empty() {
                    existing.manual_reset_expirations = sub.manual_reset_expirations;
                }
                if sub.source_state == "live_probe" || existing.source_state == "live_probe" {
                    existing.source_state = "live_probe".to_string();
                    existing.source_label = "Sonde OAuth Claude (0 jeton)".to_string();
                } else if sub.source_state == "observed" || existing.source_state == "observed" {
                    existing.source_state = "observed".to_string();
                    existing.source_label = "Observé passivement".to_string();
                } else {
                    existing.source_state = "connected_no_quota".to_string();
                    existing.source_label = "Connecté (via StatusLine)".to_string();
                }
            } else if sub.engine == "cursor" {
                merge_quota_windows_with_obs(
                    &mut existing.windows,
                    sub.windows,
                    "cursor",
                    existing.observed_at,
                    sub.observed_at,
                );
                existing.observed_at = existing.observed_at.max(sub.observed_at);
                if sub.source_state == "live_probe" || existing.source_state == "live_probe" {
                    existing.source_state = "live_probe".to_string();
                    existing.source_label = "Sonde Cursor (0 jeton)".to_string();
                } else if existing.logged_in == Some(true) {
                    existing.source_state = "connected_no_quota".to_string();
                    existing.source_label = "Connecté".to_string();
                }
            } else if sub.engine == "glm" {
                merge_quota_windows_with_obs(
                    &mut existing.windows,
                    sub.windows,
                    "glm",
                    existing.observed_at,
                    sub.observed_at,
                );
                existing.observed_at = existing.observed_at.max(sub.observed_at);
                if sub.source_state == "live_probe" || existing.source_state == "live_probe" {
                    existing.source_state = "live_probe".to_string();
                    existing.source_label = "Sonde Z.ai GLM (0 jeton)".to_string();
                } else if existing.logged_in == Some(true) {
                    existing.source_state = "connected_no_quota".to_string();
                    existing.source_label = "Connecté".to_string();
                }
            } else if matches!(sub.engine.as_str(), "antigravity" | "codex") {
                merge_quota_windows_with_obs(
                    &mut existing.windows,
                    sub.windows,
                    &sub.engine,
                    existing.observed_at,
                    sub.observed_at,
                );
                existing.observed_at = existing.observed_at.max(sub.observed_at);
                if sub.source_state == "live_probe" || existing.source_state == "live_probe" {
                    existing.source_state = "live_probe".to_string();
                    if sub.source_state == "live_probe" && !sub.source_label.is_empty() {
                        existing.source_label = sub.source_label;
                    }
                } else if sub.source_state == "observed" || existing.source_state == "observed" {
                    existing.source_state = "observed".to_string();
                }
                if existing.detail.is_none() && sub.detail.is_some() {
                    existing.detail = sub.detail;
                }
                if sub.plan_type.is_some() {
                    existing.plan_type = sub.plan_type;
                }
                if sub.credits_balance.is_some() {
                    existing.credits_balance = sub.credits_balance;
                }
                if sub.manual_resets_available.is_some() {
                    existing.manual_resets_available = sub.manual_resets_available;
                }
                if !sub.manual_reset_expirations.is_empty() {
                    existing.manual_reset_expirations = sub.manual_reset_expirations;
                }
                existing.credits_unlimited |= sub.credits_unlimited;
            } else if (existing.windows.is_empty() && !sub.windows.is_empty())
                || sub.observed_at.unwrap_or(0) >= existing.observed_at.unwrap_or(0)
            {
                existing.observed_at = sub.observed_at.max(existing.observed_at);
                if !sub.windows.is_empty() {
                    existing.windows = sub.windows;
                    existing.source_state = sub.source_state;
                    existing.source_label = sub.source_label;
                    existing.detail = sub.detail;
                }
                if sub.plan_type.is_some() {
                    existing.plan_type = sub.plan_type;
                }
                if sub.credits_balance.is_some() {
                    existing.credits_balance = sub.credits_balance;
                }
                if sub.manual_resets_available.is_some() {
                    existing.manual_resets_available = sub.manual_resets_available;
                }
                if !sub.manual_reset_expirations.is_empty() {
                    existing.manual_reset_expirations = sub.manual_reset_expirations;
                }
                existing.credits_unlimited |= sub.credits_unlimited;
            }
        } else {
            sort_machines_local_first(&mut sub.machines, local_machine);
            sub.machine_id = sub.machines.join(", ");
            sub.id = format!("{}:account:{}", sub.engine, acc_key);
            by_account.insert(key, sub);
        }
    }

    for ((_, acc_key), sub) in &mut by_account {
        sub.account_label = match sub.engine.as_str() {
            "glm" => "GLM (gclaude)".to_string(),
            "cursor" => "Cursor".to_string(),
            _ => sub
                .account_email
                .clone()
                .filter(|s| !s.is_empty())
                .or_else(|| {
                    acc_key
                        .strip_prefix("slot:")
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                })
                .unwrap_or_else(|| match sub.engine.as_str() {
                    "codex" => "Codex".to_string(),
                    "antigravity" => "Compte Google".to_string(),
                    "claude" => "Claude".to_string(),
                    other => other.to_string(),
                }),
        };
        if let Some(plan) = sub.plan_type.as_deref() {
            let formatted = format_plan_type(plan);
            if !formatted.is_empty() {
                sub.plan_type = Some(formatted);
            }
        }
    }

    passthrough.extend(by_account.into_values());
    passthrough
}

/// Une sonde de quota refusée ne dit rien de la machine : avant d'annoncer
/// « hors ligne », lui demander directement. Une question par machine muette,
/// en parallèle.
fn confirm_offline_machines(
    machine_online: &mut BTreeMap<String, bool>,
    answers: impl Fn(&str) -> bool + Sync,
) {
    let answers = &answers;
    std::thread::scope(|scope| {
        let pending: Vec<_> = machine_online
            .iter_mut()
            .filter(|(_, online)| !**online)
            .map(|(machine, online)| scope.spawn(move || *online = answers(machine)))
            .collect();
        for handle in pending {
            let _ = handle.join();
        }
    });
}

fn machine_answers(machine: &str) -> bool {
    Command::new("ssh")
        .args([
            "-o",
            "BatchMode=yes",
            "-o",
            "ConnectTimeout=4",
            "--",
            machine,
            "true",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .and_then(|child| crate::accounts_connect::wait_child_output_bounded(child, None, 8))
        .is_ok_and(|output| output.status.success())
}

fn build_machine_matrix(
    local_machine: &str,
    fleet_machines: &[String],
    raw_subs: &[SubscriptionQuota],
    machine_online: &BTreeMap<String, bool>,
) -> Vec<MachineAccountRow> {
    let mut all_machines: BTreeSet<String> = fleet_machines.iter().cloned().collect();
    for s in raw_subs {
        all_machines.insert(s.machine_id.clone());
    }
    let mut rows = Vec::new();
    for mid in all_machines {
        let online = machine_online
            .get(&mid)
            .copied()
            .unwrap_or(mid == local_machine);
        let for_m = |eng: &str| {
            raw_subs
                .iter()
                .find(|s| s.machine_id == mid && s.engine == eng)
        };

        let codex = for_m("codex").map(|s| {
            let cid = s.connection_ids.first().cloned();
            if s.source_state == "live_probe" {
                let primary = s
                    .windows
                    .iter()
                    .find(|w| w.label == "7j")
                    .or_else(|| s.windows.first());
                let rem = primary.and_then(|w| w.remaining_percent);
                let tone = rem
                    .map(tone_for_remaining)
                    .unwrap_or_else(|| "ok".to_string());
                MachineCell {
                    status: "connected".to_string(),
                    account: s
                        .account_email
                        .clone()
                        .or_else(|| Some(s.account_label.clone())),
                    summary: rem.map(|r| format!("{r} %")),
                    extra: None,
                    tone,
                    connection_id: cid,
                }
            } else if !online || s.source_state == "unavailable" {
                MachineCell {
                    status: "offline".to_string(),
                    account: None,
                    summary: Some("Hors ligne".to_string()),
                    extra: None,
                    tone: "muted".to_string(),
                    connection_id: cid,
                }
            } else {
                MachineCell {
                    status: "disconnected".to_string(),
                    account: None,
                    summary: Some("Non connecté".to_string()),
                    extra: None,
                    tone: "warn".to_string(),
                    connection_id: cid,
                }
            }
        });

        let glm_present = for_m("glm").is_some_and(|g| g.logged_in != Some(false));
        let claude = match for_m("claude") {
            Some(s) => {
                let cid = s.connection_ids.first().cloned();
                let extra = if glm_present {
                    Some("+ GLM".to_string())
                } else {
                    None
                };
                let cell = if s.logged_in == Some(true) {
                    let rem7 = s
                        .windows
                        .iter()
                        .find(|w| w.label == "7j")
                        .or_else(|| s.windows.first())
                        .and_then(|w| w.remaining_percent);
                    let plan_lbl = s
                        .plan_type
                        .clone()
                        .unwrap_or_else(|| "Connecté".to_string());
                    let summary = match rem7 {
                        Some(r) => Some(format!("{plan_lbl} · {r} %")),
                        None => Some(plan_lbl),
                    };
                    let tone = rem7
                        .map(tone_for_remaining)
                        .unwrap_or_else(|| "ok".to_string());
                    MachineCell {
                        status: "connected".to_string(),
                        account: s
                            .account_email
                            .clone()
                            .or_else(|| Some("Claude".to_string())),
                        summary,
                        extra,
                        tone,
                        connection_id: cid,
                    }
                } else if s.logged_in == Some(false) {
                    MachineCell {
                        status: "disconnected".to_string(),
                        account: None,
                        summary: Some("Non connecté".to_string()),
                        extra,
                        tone: "warn".to_string(),
                        connection_id: cid,
                    }
                } else if !online {
                    MachineCell {
                        status: "offline".to_string(),
                        account: None,
                        summary: Some("Hors ligne".to_string()),
                        extra,
                        tone: "muted".to_string(),
                        connection_id: cid,
                    }
                } else {
                    MachineCell {
                        status: "disconnected".to_string(),
                        account: None,
                        summary: Some("En attente".to_string()),
                        extra,
                        tone: "muted".to_string(),
                        connection_id: cid,
                    }
                };
                Some(cell)
            }
            None if glm_present => for_m("glm").map(|g| {
                let primary = g
                    .windows
                    .iter()
                    .find(|w| !w.window.contains("mcp") && w.remaining_percent.is_some())
                    .or_else(|| g.windows.iter().find(|w| w.remaining_percent.is_some()));
                let rem = primary.and_then(|w| w.remaining_percent);
                MachineCell {
                    status: "connected".to_string(),
                    account: Some("GLM (gclaude)".to_string()),
                    summary: Some(
                        rem.map(|r| format!("{r} %"))
                            .unwrap_or_else(|| "Connecté".to_string()),
                    ),
                    extra: None,
                    tone: rem
                        .map(tone_for_remaining)
                        .unwrap_or_else(|| "ok".to_string()),
                    connection_id: g.connection_ids.first().cloned(),
                }
            }),
            None => None,
        };

        let antigravity = for_m("antigravity").map(|s| {
            let cid = s.connection_ids.first().cloned();
            if s.source_state == "live_probe" {
                let gem = s
                    .windows
                    .iter()
                    .find(|w| w.window == "gemini-weekly")
                    .and_then(|w| w.remaining_percent);
                let tp = s
                    .windows
                    .iter()
                    .find(|w| w.window == "3p-weekly")
                    .and_then(|w| w.remaining_percent);
                let summary = match (gem, tp) {
                    (Some(g), Some(t)) => Some(format!("{g} % / {t} %")),
                    (Some(g), None) => Some(format!("{g} %")),
                    (None, Some(t)) => Some(format!("{t} %")),
                    (None, None) => Some("Connecté".to_string()),
                };
                let min_rem = match (gem, tp) {
                    (Some(g), Some(t)) => Some(g.min(t)),
                    (Some(g), None) => Some(g),
                    (None, Some(t)) => Some(t),
                    (None, None) => None,
                };
                let tone = min_rem
                    .map(tone_for_remaining)
                    .unwrap_or_else(|| "ok".to_string());
                MachineCell {
                    status: "connected".to_string(),
                    account: s
                        .account_email
                        .clone()
                        .or_else(|| Some("Compte Google".to_string())),
                    summary,
                    extra: None,
                    tone,
                    connection_id: cid,
                }
            } else if !online {
                MachineCell {
                    status: "offline".to_string(),
                    account: None,
                    summary: Some("Hors ligne".to_string()),
                    extra: None,
                    tone: "muted".to_string(),
                    connection_id: cid,
                }
            } else {
                MachineCell {
                    status: "disconnected".to_string(),
                    account: None,
                    summary: Some("Non connecté".to_string()),
                    extra: None,
                    tone: "warn".to_string(),
                    connection_id: cid,
                }
            }
        });

        let cursor = for_m("cursor").map(|s| {
            let cid = s.connection_ids.first().cloned();
            if s.logged_in == Some(true) || s.source_state == "live_probe" {
                let rem = s
                    .windows
                    .iter()
                    .find(|w| w.remaining_percent.is_some())
                    .and_then(|w| w.remaining_percent);
                MachineCell {
                    status: "connected".to_string(),
                    account: s
                        .account_email
                        .clone()
                        .or_else(|| Some("Cursor".to_string())),
                    summary: Some(
                        rem.map(|r| format!("{r} %"))
                            .unwrap_or_else(|| "Connecté".to_string()),
                    ),
                    extra: None,
                    tone: rem
                        .map(tone_for_remaining)
                        .unwrap_or_else(|| "ok".to_string()),
                    connection_id: cid,
                }
            } else if !online || s.source_state == "unavailable" {
                MachineCell {
                    status: "offline".to_string(),
                    account: None,
                    summary: Some("Hors ligne".to_string()),
                    extra: None,
                    tone: "muted".to_string(),
                    connection_id: cid,
                }
            } else {
                MachineCell {
                    status: "disconnected".to_string(),
                    account: None,
                    summary: Some("Non connecté".to_string()),
                    extra: None,
                    tone: "warn".to_string(),
                    connection_id: cid,
                }
            }
        });

        if codex.is_none() && claude.is_none() && antigravity.is_none() && cursor.is_none() {
            continue;
        }
        rows.push(MachineAccountRow {
            machine_id: mid,
            online,
            codex,
            claude,
            antigravity,
            cursor,
        });
    }

    rows.sort_by(|a, b| {
        let a_loc = a.machine_id == local_machine;
        let b_loc = b.machine_id == local_machine;
        b_loc
            .cmp(&a_loc)
            .then_with(|| b.online.cmp(&a.online))
            .then_with(|| a.machine_id.cmp(&b.machine_id))
    });
    rows
}

fn tone_for_remaining(rem: u8) -> String {
    if rem <= 10 {
        "danger".to_string()
    } else if rem <= 30 {
        "warn".to_string()
    } else {
        "ok".to_string()
    }
}

/// Construit le bandeau de capacité agrégée par fournisseur (façon CPAMC).
fn build_provider_totals(subs: &[SubscriptionQuota]) -> Vec<ProviderTotal> {
    let mut totals = Vec::new();

    // 1. Codex : somme des fenêtres hebdomadaires (ou principales) par compte.
    let codex_live: Vec<_> = subs
        .iter()
        .filter(|s| s.engine == "codex" && s.source_state == "live_probe" && !s.windows.is_empty())
        .collect();
    if !codex_live.is_empty() {
        let mut sum = 0u32;
        let mut next_reset: Option<i64> = None;
        let mut segments = Vec::new();
        for s in &codex_live {
            let primary = s
                .windows
                .iter()
                .find(|w| w.label == "7j")
                .or_else(|| s.windows.first());
            let rem = primary.and_then(|w| w.remaining_percent).unwrap_or(0);
            sum += rem as u32;
            if let Some(rst) = primary.and_then(|w| w.resets_at) {
                next_reset = Some(next_reset.map_or(rst, |cur| cur.min(rst)));
            }
            segments.push(ProviderSegment {
                label: s.account_label.clone(),
                remaining_percent: Some(rem),
                tone: tone_for_remaining(rem),
            });
        }
        totals.push(ProviderTotal {
            key: "codex".to_string(),
            engine: "codex".to_string(),
            label: "Codex".to_string(),
            credentials_count: codex_live.len(),
            window_label: "Limite 7j".to_string(),
            remaining_sum: sum,
            capacity_max: (codex_live.len() as u32) * 100,
            next_reset_at: next_reset,
            segments,
        });
    }

    // 2. Antigravity : deux pools distincts (Gemini et Claude/GPT) en 7j.
    let agy_live: Vec<_> = subs
        .iter()
        .filter(|s| {
            s.engine == "antigravity" && s.source_state == "live_probe" && !s.windows.is_empty()
        })
        .collect();
    if !agy_live.is_empty() {
        for (pool_key, pool_title, win_id) in [
            (
                "antigravity-gemini",
                "Antigravity · Gemini",
                "gemini-weekly",
            ),
            ("antigravity-3p", "Antigravity · Claude/GPT", "3p-weekly"),
        ] {
            let mut sum = 0u32;
            let mut count = 0usize;
            let mut next_reset: Option<i64> = None;
            let mut segments = Vec::new();
            for s in &agy_live {
                if let Some(w) = s.windows.iter().find(|w| w.window == win_id)
                    && let Some(rem) = w.remaining_percent
                {
                    count += 1;
                    sum += rem as u32;
                    if let Some(rst) = w.resets_at {
                        next_reset = Some(next_reset.map_or(rst, |cur| cur.min(rst)));
                    }
                    segments.push(ProviderSegment {
                        label: s.account_label.clone(),
                        remaining_percent: Some(rem),
                        tone: tone_for_remaining(rem),
                    });
                }
            }
            if count > 0 {
                totals.push(ProviderTotal {
                    key: pool_key.to_string(),
                    engine: "antigravity".to_string(),
                    label: pool_title.to_string(),
                    credentials_count: count,
                    window_label: "Limite 7j".to_string(),
                    remaining_sum: sum,
                    capacity_max: (count as u32) * 100,
                    next_reset_at: next_reset,
                    segments,
                });
            }
        }
    }

    // 3. Claude : capacité globale 7j (Opus/Sonnet/Haiku) + sous-plafond Fable (50 % du 7j) s'il est exposé.
    let claude_pct: Vec<_> = subs
        .iter()
        .filter(|s| {
            s.engine == "claude"
                && matches!(s.source_state.as_str(), "live_probe" | "observed")
                && s.windows.iter().any(|w| w.remaining_percent.is_some())
        })
        .collect();
    if !claude_pct.is_empty() {
        let mut sum = 0u32;
        let mut next_reset: Option<i64> = None;
        let mut segments = Vec::new();
        for s in &claude_pct {
            let primary = s
                .windows
                .iter()
                .find(|w| w.window == "seven_day" && w.remaining_percent.is_some())
                .or_else(|| {
                    s.windows
                        .iter()
                        .find(|w| w.label == "7j" && w.remaining_percent.is_some())
                })
                .or_else(|| {
                    s.windows.iter().find(|w| {
                        !is_claude_scoped_model_window(&w.window, w.pool.as_deref())
                            && w.remaining_percent.is_some()
                    })
                })
                .or_else(|| s.windows.iter().find(|w| w.remaining_percent.is_some()));
            let rem = primary.and_then(|w| w.remaining_percent).unwrap_or(0);
            sum += rem as u32;
            if let Some(rst) = primary.and_then(|w| w.resets_at) {
                next_reset = Some(next_reset.map_or(rst, |cur| cur.min(rst)));
            }
            segments.push(ProviderSegment {
                label: s.account_label.clone(),
                remaining_percent: Some(rem),
                tone: tone_for_remaining(rem),
            });
        }
        totals.push(ProviderTotal {
            key: "claude".to_string(),
            engine: "claude".to_string(),
            label: "Claude".to_string(),
            credentials_count: claude_pct.len(),
            window_label: "Limite 7j".to_string(),
            remaining_sum: sum,
            capacity_max: (claude_pct.len() as u32) * 100,
            next_reset_at: next_reset,
            segments,
        });

        let mut fable_sum = 0u32;
        let mut fable_count = 0usize;
        let mut fable_reset: Option<i64> = None;
        let mut fable_segments = Vec::new();
        for s in &claude_pct {
            if let Some(w) = s.windows.iter().find(|w| {
                is_claude_fable_window_key(&w.window, w.pool.as_deref())
                    && w.remaining_percent.is_some()
            }) && let Some(rem) = w.remaining_percent
            {
                fable_count += 1;
                fable_sum += rem as u32;
                if let Some(rst) = w.resets_at {
                    fable_reset = Some(fable_reset.map_or(rst, |cur| cur.min(rst)));
                }
                fable_segments.push(ProviderSegment {
                    label: s.account_label.clone(),
                    remaining_percent: Some(rem),
                    tone: tone_for_remaining(rem),
                });
            }
        }
        if fable_count > 0 {
            totals.push(ProviderTotal {
                key: "claude-fable".to_string(),
                engine: "claude".to_string(),
                label: "Claude · Fable".to_string(),
                credentials_count: fable_count,
                window_label: "Plafond 50 % du 7j".to_string(),
                remaining_sum: fable_sum,
                capacity_max: (fable_count as u32) * 100,
                next_reset_at: fable_reset,
                segments: fable_segments,
            });
        }
    }

    // 4. Cursor : fenêtre mensuelle (30j) si sonde active.
    let cursor_live: Vec<_> = subs
        .iter()
        .filter(|s| {
            s.engine == "cursor"
                && s.source_state == "live_probe"
                && s.windows.iter().any(|w| w.remaining_percent.is_some())
        })
        .collect();
    if !cursor_live.is_empty() {
        let mut sum = 0u32;
        let mut next_reset: Option<i64> = None;
        let mut segments = Vec::new();
        for s in &cursor_live {
            let primary = s.windows.iter().find(|w| w.remaining_percent.is_some());
            let rem = primary.and_then(|w| w.remaining_percent).unwrap_or(0);
            sum += rem as u32;
            if let Some(rst) = primary.and_then(|w| w.resets_at) {
                next_reset = Some(next_reset.map_or(rst, |cur| cur.min(rst)));
            }
            segments.push(ProviderSegment {
                label: s.account_label.clone(),
                remaining_percent: Some(rem),
                tone: tone_for_remaining(rem),
            });
        }
        totals.push(ProviderTotal {
            key: "cursor".to_string(),
            engine: "cursor".to_string(),
            label: "Cursor".to_string(),
            credentials_count: cursor_live.len(),
            window_label: "Limite 30j".to_string(),
            remaining_sum: sum,
            capacity_max: (cursor_live.len() as u32) * 100,
            next_reset_at: next_reset,
            segments,
        });
    }

    // 5. GLM (Z.ai) : fenêtre tokens principale (5h ou 7j) si sonde active.
    let glm_live: Vec<_> = subs
        .iter()
        .filter(|s| {
            s.engine == "glm"
                && s.source_state == "live_probe"
                && s.windows.iter().any(|w| w.remaining_percent.is_some())
        })
        .collect();
    if !glm_live.is_empty() {
        let mut sum = 0u32;
        let mut next_reset: Option<i64> = None;
        let mut segments = Vec::new();
        let mut win_lbl = "Limite 5h".to_string();
        for s in &glm_live {
            let primary = s
                .windows
                .iter()
                .find(|w| !w.window.contains("mcp") && w.remaining_percent.is_some())
                .or_else(|| s.windows.iter().find(|w| w.remaining_percent.is_some()));
            if let Some(p) = primary
                && !p.label.is_empty()
            {
                win_lbl = format!("Limite {}", p.label);
            }
            let rem = primary.and_then(|w| w.remaining_percent).unwrap_or(0);
            sum += rem as u32;
            if let Some(rst) = primary.and_then(|w| w.resets_at) {
                next_reset = Some(next_reset.map_or(rst, |cur| cur.min(rst)));
            }
            segments.push(ProviderSegment {
                label: s.account_label.clone(),
                remaining_percent: Some(rem),
                tone: tone_for_remaining(rem),
            });
        }
        totals.push(ProviderTotal {
            key: "glm".to_string(),
            engine: "glm".to_string(),
            label: "GLM (gclaude)".to_string(),
            credentials_count: glm_live.len(),
            window_label: win_lbl,
            remaining_sum: sum,
            capacity_max: (glm_live.len() as u32) * 100,
            next_reset_at: next_reset,
            segments,
        });
    }

    totals
}

fn build_low_quota_alerts(subs: &[SubscriptionQuota]) -> Vec<QuotaAlert> {
    let mut alerts = Vec::new();
    for s in subs {
        if !matches!(s.source_state.as_str(), "live_probe" | "observed") {
            continue;
        }
        for w in &s.windows {
            if let Some(rem) = w.remaining_percent
                && rem <= LOW_QUOTA_ALERT_THRESHOLD_PCT
            {
                alerts.push(QuotaAlert {
                    subscription_id: s.id.clone(),
                    account_label: s.account_label.clone(),
                    engine: s.engine.clone(),
                    window_label: w.label.clone(),
                    remaining_percent: rem,
                    resets_at: w.resets_at,
                    severity: if rem == 0 {
                        "exhausted".to_string()
                    } else {
                        "low".to_string()
                    },
                });
            }
        }
    }
    alerts
}

/// Collecte les quotas restants sur la flotte sans consommer aucun jeton LLM.
pub(crate) fn collect_usage(
    provider_filter_raw: Option<&str>,
    force_refresh: bool,
    registry_override: Option<&Path>,
) -> Result<UsageReport, String> {
    collect_usage_targeted(provider_filter_raw, None, force_refresh, registry_override)
}

pub(crate) fn collect_usage_cached(
    provider_filter_raw: Option<&str>,
    registry_override: Option<&Path>,
) -> Result<UsageReport, String> {
    collect_usage_targeted_inner(
        provider_filter_raw,
        None,
        false,
        registry_override,
        false,
        None,
        true,
    )
}

pub(crate) fn collect_usage_targeted(
    provider_filter_raw: Option<&str>,
    target_subscription_id: Option<&str>,
    force_refresh: bool,
    registry_override: Option<&Path>,
) -> Result<UsageReport, String> {
    collect_usage_targeted_inner(
        provider_filter_raw,
        target_subscription_id,
        force_refresh,
        registry_override,
        false,
        None,
        false,
    )
}

fn collect_usage_targeted_inner(
    provider_filter_raw: Option<&str>,
    target_subscription_id: Option<&str>,
    force_refresh: bool,
    registry_override: Option<&Path>,
    local_only: bool,
    local_machine_override: Option<&str>,
    cache_only: bool,
) -> Result<UsageReport, String> {
    let filter = match provider_filter_raw {
        Some(raw) => normalize_provider_alias(raw)?,
        None => None,
    };
    let now = now_secs();
    let cpath = cache_path().ok();
    let mut cache = cpath
        .as_deref()
        .map(load_cache_from)
        .unwrap_or(UsageCacheFile {
            version: 1,
            entries: BTreeMap::new(),
            remembered_accounts: BTreeMap::new(),
        });

    let (detected_local_machine, mut machines, targets) = if cache_only {
        // Mode --cached : zéro SSH sortant. On n'interroge que le nom local ; les
        // machines et groupes distants proviennent du cache maître récupéré via bridget.sock.
        let local = crate::accounts_connect::local_machine_name();
        (local.clone(), vec![local], Vec::new())
    } else {
        load_fleet_connections_with_machines(registry_override).unwrap_or_else(|_| {
            (
                crate::accounts_connect::local_machine_name(),
                Vec::new(),
                Vec::new(),
            )
        })
    };
    let local_machine = local_machine_override
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or(detected_local_machine);

    if !local_only
        && let Some(remote_cache) =
            fetch_remote_cache_if_useful(&local_machine, &machines, !cache_only)
    {
        for (k, entry) in remote_cache.entries {
            if entry.engine == "codex" && entry.source != "codex_rpc_probe" {
                continue;
            }
            let replace = cache
                .entries
                .get(&k)
                .is_none_or(|cur| cur.observed_at < entry.observed_at);
            if replace {
                cache.entries.insert(k, entry);
            }
        }
        for (k, entry) in remote_cache.remembered_accounts {
            let replace = cache
                .remembered_accounts
                .get(&k)
                .is_none_or(|cur| cur.observed_at < entry.observed_at);
            if replace {
                cache.remembered_accounts.insert(k, entry);
            }
        }
    }
    if cache_only {
        for entry in cache.entries.values() {
            if !entry.machine_id.is_empty() && !machines.iter().any(|m| m == &entry.machine_id) {
                machines.push(entry.machine_id.clone());
            }
        }
    }

    let live_daemon = if cache_only {
        Vec::new()
    } else {
        collect_live_daemon_rate_limits(now)
    };

    #[derive(Clone)]
    struct Group {
        id: String,
        engine: String,
        machine_id: String,
        profile_dir: Option<String>,
        command: String,
        is_local: bool,
        account_label: String,
        connection_ids: Vec<String>,
        agent_types: Vec<String>,
    }

    let mut groups: BTreeMap<String, Group> = BTreeMap::new();
    for target in &targets {
        let is_effective_local = target.is_local || target.machine_id == local_machine;
        if local_only && !is_effective_local {
            continue;
        }
        let effective_engine = if target.engine == "claude" && is_glm_target(target) {
            "glm"
        } else {
            target.engine.as_str()
        };
        if let Some(f) = filter
            && effective_engine != f
        {
            continue;
        }
        let prof = target
            .profile_dir
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let gid = format!(
            "{}:{}:{}",
            effective_engine,
            target.machine_id,
            prof.unwrap_or("default")
        );
        let entry = groups.entry(gid.clone()).or_insert_with(|| Group {
            id: gid,
            engine: effective_engine.to_string(),
            machine_id: target.machine_id.clone(),
            profile_dir: prof.map(str::to_string),
            command: target.command.clone(),
            is_local: is_effective_local,
            account_label: if effective_engine == "glm" {
                "GLM (gclaude)".to_string()
            } else {
                friendly_subscription_label(target)
            },
            connection_ids: Vec::new(),
            agent_types: Vec::new(),
        });
        if !entry.connection_ids.contains(&target.connection_id) {
            entry.connection_ids.push(target.connection_id.clone());
        }
        if !entry.agent_types.contains(&target.agent_type) {
            entry.agent_types.push(target.agent_type.clone());
        }
    }
    if cache_only && groups.is_empty() {
        for cached in cache.entries.values() {
            let effective_engine = cached.engine.as_str();
            if let Some(f) = filter
                && effective_engine != f
            {
                continue;
            }
            let prof = cached
                .profile_dir
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let gid = format!(
                "{}:{}:{}",
                effective_engine,
                cached.machine_id,
                prof.unwrap_or("default")
            );
            let is_effective_local = cached.machine_id == local_machine;
            let entry = groups.entry(gid.clone()).or_insert_with(|| Group {
                id: gid,
                engine: effective_engine.to_string(),
                machine_id: cached.machine_id.clone(),
                profile_dir: prof.map(str::to_string),
                command: String::new(),
                is_local: is_effective_local,
                account_label: cached
                    .account_email
                    .clone()
                    .or_else(|| cached.connection_id.clone())
                    .unwrap_or_else(|| effective_engine.to_string()),
                connection_ids: Vec::new(),
                agent_types: Vec::new(),
            });
            if let Some(ref cid) = cached.connection_id
                && !cid.is_empty()
                && !entry.connection_ids.contains(cid)
            {
                entry.connection_ids.push(cid.clone());
            }
            if !cached.agent_type.is_empty() && !entry.agent_types.contains(&cached.agent_type) {
                entry.agent_types.push(cached.agent_type.clone());
            }
        }
    }

    // Sondes gratuites en parallèle (0 jeton LLM) :
    // Codex (account/rateLimits/read + account/read), Antigravity (agy -p /usage + google_accounts.json),
    // Claude (claude auth status), Cursor (cursor-agent --list-models), GLM (dossier profil).
    let mut cache_dirty = false;
    let mut codex_jobs: Vec<(String, String, Option<String>, bool, String)> = Vec::new();
    let mut agy_jobs: Vec<(String, String, Option<String>, bool, String)> = Vec::new();
    let mut claude_auth_jobs: Vec<(String, String, Option<String>, bool, String)> = Vec::new();
    let mut cursor_jobs: Vec<(String, String, Option<String>, bool, String)> = Vec::new();
    let mut glm_jobs: Vec<(String, Option<String>, bool, String)> = Vec::new();

    for group in groups.values() {
        if cache_only {
            continue;
        }
        let ckey = cache_entry_key(
            &group.engine,
            &group.machine_id,
            group.profile_dir.as_deref(),
            group.connection_ids.first().map(String::as_str),
            group
                .agent_types
                .first()
                .map(String::as_str)
                .unwrap_or(&group.engine),
        );
        let cached_entry = cache.entries.get(&ckey);
        let cached_acc_id = cached_entry.and_then(|e| e.account_id.as_deref());
        let cached_email = cached_entry.and_then(|e| e.account_email.as_deref());
        let targeted = match target_subscription_id {
            None => force_refresh,
            Some(tid) => {
                force_refresh
                    && (tid == group.id
                        || tid == format!("{}:account:{}", group.engine, group.engine)
                        || cached_acc_id
                            .is_some_and(|a| tid == format!("{}:account:{a}", group.engine))
                        || cached_email
                            .is_some_and(|em| tid == format!("{}:account:{em}", group.engine)))
            }
        };

        if group.engine == "codex" {
            let fresh = cached_entry.is_some_and(|e| {
                !targeted
                    && e.source == "codex_rpc_probe"
                    && e.account_id.is_some()
                    && e.account_email.is_some()
                    && e.observed_at > 0
                    && now.saturating_sub(e.observed_at) <= USAGE_CACHE_TTL_SECS as i64
            });
            if !fresh {
                codex_jobs.push((
                    group.id.clone(),
                    group.command.clone(),
                    group.profile_dir.clone(),
                    group.is_local,
                    group.machine_id.clone(),
                ));
            }
        } else if group.engine == "antigravity" {
            let fresh = cached_entry.is_some_and(|e| {
                !targeted
                    && e.source == "antigravity_cli_usage"
                    && !e.windows.is_empty()
                    && e.account_email.is_some()
                    && e.observed_at > 0
                    && now.saturating_sub(e.observed_at) <= USAGE_CACHE_TTL_SECS as i64
            });
            if !fresh {
                agy_jobs.push((
                    group.id.clone(),
                    group.command.clone(),
                    group.profile_dir.clone(),
                    group.is_local,
                    group.machine_id.clone(),
                ));
            }
        } else if group.engine == "claude" {
            let fresh = cached_entry.is_some_and(|e| {
                !targeted
                    && e.logged_in.is_some()
                    && e.auth_checked_at
                        .is_some_and(|ts| now.saturating_sub(ts) <= USAGE_CACHE_TTL_SECS as i64)
            });
            if !fresh {
                claude_auth_jobs.push((
                    group.id.clone(),
                    group.command.clone(),
                    group.profile_dir.clone(),
                    group.is_local,
                    group.machine_id.clone(),
                ));
            }
        } else if group.engine == "cursor" {
            let fresh = cached_entry.is_some_and(|e| {
                !targeted
                    && e.logged_in.is_some()
                    && (!e.windows.is_empty() || e.source == "cursor_quota_probe")
                    && e.auth_checked_at
                        .is_some_and(|ts| now.saturating_sub(ts) <= USAGE_CACHE_TTL_SECS as i64)
            });
            if !fresh {
                cursor_jobs.push((
                    group.id.clone(),
                    group.command.clone(),
                    group.profile_dir.clone(),
                    group.is_local,
                    group.machine_id.clone(),
                ));
            }
        } else if group.engine == "glm" {
            let fresh = cached_entry.is_some_and(|e| {
                !targeted
                    && e.logged_in.is_some()
                    && (!e.windows.is_empty() || e.source == "glm_quota_probe")
                    && e.auth_checked_at
                        .is_some_and(|ts| now.saturating_sub(ts) <= USAGE_CACHE_TTL_SECS as i64)
            });
            if !fresh {
                glm_jobs.push((
                    group.id.clone(),
                    group.profile_dir.clone(),
                    group.is_local,
                    group.machine_id.clone(),
                ));
            }
        }
    }

    let codex_handles: Vec<_> = codex_jobs
        .into_iter()
        .map(|(gid, cmd, prof, is_local, mid)| {
            std::thread::spawn(move || {
                let res = probe_codex_app_server(&cmd, prof.as_deref(), is_local, &mid, now);
                (gid, mid, res)
            })
        })
        .collect();
    let agy_handles: Vec<_> = agy_jobs
        .into_iter()
        .map(|(gid, cmd, prof, is_local, mid)| {
            std::thread::spawn(move || {
                let res = probe_antigravity_usage(&cmd, prof.as_deref(), is_local, &mid, now);
                (gid, mid, res)
            })
        })
        .collect();
    let claude_handles: Vec<_> = claude_auth_jobs
        .into_iter()
        .map(|(gid, cmd, prof, is_local, mid)| {
            std::thread::spawn(move || {
                let res = probe_claude_auth(&cmd, prof.as_deref(), is_local, &mid);
                (gid, mid, res)
            })
        })
        .collect();
    let cursor_handles: Vec<_> = cursor_jobs
        .into_iter()
        .map(|(gid, cmd, prof, is_local, mid)| {
            std::thread::spawn(move || {
                let res = probe_cursor_quota(&cmd, prof.as_deref(), is_local, &mid, now);
                (gid, mid, res)
            })
        })
        .collect();
    let glm_handles: Vec<_> = glm_jobs
        .into_iter()
        .map(|(gid, prof, is_local, mid)| {
            std::thread::spawn(move || {
                let res = probe_glm_quota(prof.as_deref(), is_local, &mid, now);
                (gid, mid, res)
            })
        })
        .collect();

    let mut machine_online: BTreeMap<String, bool> = BTreeMap::new();
    machine_online.insert(local_machine.clone(), true);

    let mut codex_results: BTreeMap<String, Result<CodexProbeResult, String>> = BTreeMap::new();
    for h in codex_handles {
        if let Ok((gid, mid, res)) = h.join() {
            if res.is_ok() {
                machine_online.insert(mid, true);
            } else {
                machine_online.entry(mid).or_insert(false);
            }
            codex_results.insert(gid, res);
        }
    }
    let mut agy_results: BTreeMap<String, Result<AgyProbeResult, String>> = BTreeMap::new();
    for h in agy_handles {
        if let Ok((gid, mid, res)) = h.join() {
            if res.is_ok() {
                machine_online.insert(mid, true);
            } else {
                machine_online.entry(mid).or_insert(false);
            }
            agy_results.insert(gid, res);
        }
    }
    let mut claude_results: BTreeMap<String, Result<ClaudeAuthProbeResult, String>> =
        BTreeMap::new();
    for h in claude_handles {
        if let Ok((gid, mid, res)) = h.join() {
            if res.is_ok() {
                machine_online.insert(mid, true);
            } else {
                machine_online.entry(mid).or_insert(false);
            }
            claude_results.insert(gid, res);
        }
    }

    // Mettre à jour les métadonnées d'authentification Claude avant la sonde OAuth usage
    // (1 seule requête HTTPS /api/oauth/usage par email Claude unique pour éviter tout HTTP 429).
    let mut claude_oauth_jobs: BTreeMap<String, (Option<String>, bool, String)> = BTreeMap::new();
    for group in groups.values().filter(|g| g.engine == "claude") {
        if cache_only {
            continue;
        }
        let ckey = cache_entry_key(
            &group.engine,
            &group.machine_id,
            group.profile_dir.as_deref(),
            group.connection_ids.first().map(String::as_str),
            group
                .agent_types
                .first()
                .map(String::as_str)
                .unwrap_or(&group.engine),
        );
        if let Some(Ok(auth)) = claude_results.get(&group.id) {
            let entry = cache
                .entries
                .entry(ckey.clone())
                .or_insert_with(|| CachedQuotaEntry {
                    engine: "claude".to_string(),
                    machine_id: group.machine_id.clone(),
                    agent_type: group.agent_types.first().cloned().unwrap_or_default(),
                    connection_id: group.connection_ids.first().cloned(),
                    profile_dir: group.profile_dir.clone(),
                    source: "claude_auth_probe".to_string(),
                    observed_at: 0,
                    ..CachedQuotaEntry::default()
                });
            update_claude_auth(entry, auth, now);
            cache_dirty = true;
        }
        let cached_entry = cache.entries.get(&ckey);
        let is_logged = cached_entry.and_then(|e| e.logged_in) == Some(true);
        let email = cached_entry
            .and_then(|e| e.account_email.clone())
            .filter(|s| !s.is_empty());
        if !is_logged {
            continue;
        }
        let acc_key = email.clone().unwrap_or_else(|| group.id.clone());
        let targeted = match target_subscription_id {
            None => force_refresh,
            Some(tid) => {
                force_refresh
                    && (tid == group.id
                        || email
                            .as_deref()
                            .is_some_and(|em| tid == format!("claude:account:{em}")))
            }
        };
        let fresh = cached_entry.is_some_and(|e| {
            !targeted
                && e.source == "claude_oauth_usage"
                && !e.windows.is_empty()
                && e.observed_at > 0
                && now.saturating_sub(e.observed_at) <= USAGE_CACHE_TTL_SECS as i64
        });
        let prefer_slot = match claude_oauth_jobs.get(&acc_key) {
            None => true,
            Some((_, prev_is_local, _)) => group.is_local && !prev_is_local,
        };
        if !fresh && prefer_slot {
            if group.is_local
                && let Some(dir) = group
                    .profile_dir
                    .as_deref()
                    .filter(|dir| !dir.trim().is_empty())
                && Some(Path::new(dir)) != local_default_claude_dir().as_deref()
                && read_claude_oauth_file(Path::new(dir)).is_none()
            {
                // Une autre machine peut mesurer le même compte avec son propre profil.
                continue;
            }
            claude_oauth_jobs.insert(
                acc_key,
                (
                    group.profile_dir.clone(),
                    group.is_local,
                    group.machine_id.clone(),
                ),
            );
        }
    }

    let claude_oauth_handles: Vec<_> = claude_oauth_jobs
        .into_iter()
        .map(|(acc_key, (prof, is_local, mid))| {
            std::thread::spawn(move || {
                let res = probe_claude_oauth_usage(prof.as_deref(), is_local, &mid, now);
                (acc_key, res)
            })
        })
        .collect();
    let mut claude_oauth_results: BTreeMap<String, Result<ClaudeOAuthUsageResult, String>> =
        BTreeMap::new();
    for h in claude_oauth_handles {
        if let Ok((acc_key, res)) = h.join() {
            claude_oauth_results.insert(acc_key, res);
        }
    }
    for group in groups.values().filter(|g| g.engine == "claude") {
        let ckey = cache_entry_key(
            &group.engine,
            &group.machine_id,
            group.profile_dir.as_deref(),
            group.connection_ids.first().map(String::as_str),
            group
                .agent_types
                .first()
                .map(String::as_str)
                .unwrap_or(&group.engine),
        );
        let Some(entry) = cache.entries.get_mut(&ckey) else {
            continue;
        };
        if entry.logged_in != Some(true) {
            continue;
        }
        let acc_key = entry
            .account_email
            .clone()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| group.id.clone());
        if let Some(Ok(usage)) = claude_oauth_results.get(&acc_key) {
            let has_fable_win = usage.windows.iter().any(|w| w.window == "seven_day_fable");
            let global_7d_ok = usage
                .windows
                .iter()
                .find(|w| w.window == "seven_day")
                .is_some_and(|w| w.used_percent.is_some_and(|p| p < 100));
            let global_5h_ok = usage
                .windows
                .iter()
                .find(|w| w.window == "five_hour")
                .is_none_or(|w| w.used_percent.is_none_or(|p| p < 100));
            for w in &usage.windows {
                entry.windows.insert(w.window.clone(), w.clone());
            }
            if has_fable_win {
                // La sonde OAuth expose directement `seven_day_fable` : retirer l'ancien alias passif.
                entry.windows.remove("seven_day_overage_included");
            }
            if global_7d_ok && global_5h_ok {
                // La sonde OAuth fait foi sur les fenêtres globales (5h + 7j) : un ancien rejet
                // non typé `unknown` (souvent provoqué par le sous-plafond Fable) ne doit plus
                // bloquer Opus, Sonnet ni Haiku.
                if entry
                    .windows
                    .get("unknown")
                    .is_some_and(|w| w.observed_at <= now)
                {
                    entry.windows.remove("unknown");
                }
            }
            entry.manual_resets_available = usage.manual_resets_available;
            entry.manual_reset_expirations = usage.manual_reset_expirations.clone();
            entry.source = "claude_oauth_usage".to_string();
            entry.observed_at = now;
            cache_dirty = true;
        }
    }
    let mut cursor_results: BTreeMap<String, Result<CursorProbeResult, String>> = BTreeMap::new();
    for h in cursor_handles {
        if let Ok((gid, mid, res)) = h.join() {
            if res.is_ok() {
                machine_online.insert(mid, true);
            } else {
                machine_online.entry(mid).or_insert(false);
            }
            cursor_results.insert(gid, res);
        }
    }
    let mut glm_results: BTreeMap<String, Result<GlmProbeResult, String>> = BTreeMap::new();
    for h in glm_handles {
        if let Ok((gid, mid, res)) = h.join() {
            if res.is_ok() {
                machine_online.insert(mid, true);
            } else {
                machine_online.entry(mid).or_insert(false);
            }
            glm_results.insert(gid, res);
        }
    }
    confirm_offline_machines(&mut machine_online, machine_answers);

    let mut raw_subscriptions = Vec::new();
    for group in groups.into_values() {
        let ckey = cache_entry_key(
            &group.engine,
            &group.machine_id,
            group.profile_dir.as_deref(),
            group.connection_ids.first().map(String::as_str),
            group
                .agent_types
                .first()
                .map(String::as_str)
                .unwrap_or(&group.engine),
        );

        match group.engine.as_str() {
            "codex" => {
                let mut probe_err: Option<String> = None;
                if let Some(res) = codex_results.remove(&group.id) {
                    match res {
                        Ok(pr) => {
                            let mut map = BTreeMap::new();
                            for w in pr.windows {
                                map.insert(w.window.clone(), w);
                            }
                            let prev_email = cache
                                .entries
                                .get(&ckey)
                                .and_then(|e| e.account_email.clone());
                            cache.entries.insert(
                                ckey.clone(),
                                CachedQuotaEntry {
                                    engine: "codex".to_string(),
                                    machine_id: group.machine_id.clone(),
                                    agent_type: group
                                        .agent_types
                                        .first()
                                        .cloned()
                                        .unwrap_or_default(),
                                    connection_id: group.connection_ids.first().cloned(),
                                    profile_dir: group.profile_dir.clone(),
                                    account_id: pr.account_id,
                                    account_email: pr.account_email.or(prev_email),
                                    logged_in: Some(true),
                                    plan_type: pr.plan_type,
                                    source: "codex_rpc_probe".to_string(),
                                    windows: map,
                                    credits_balance: pr.credits_balance,
                                    credits_unlimited: pr.credits_unlimited,
                                    manual_resets_available: pr.manual_resets_available,
                                    manual_reset_expirations: pr.manual_reset_expirations,
                                    auth_checked_at: Some(now),
                                    observed_at: now,
                                },
                            );
                            cache_dirty = true;
                        }
                        Err(e) => {
                            // « authentication required » : le profil n'a plus d'identifiants.
                            // Le noter, sinon l'ancien « connecté » reste affiché et routé.
                            if codex_probe_error_means_logged_out(&e)
                                && let Some(entry) = cache.entries.get_mut(&ckey)
                                && entry.logged_in != Some(false)
                            {
                                entry.logged_in = Some(false);
                                entry.auth_checked_at = Some(now);
                                cache_dirty = true;
                            }
                            probe_err = Some(e);
                        }
                    }
                }
                let cached = cache.entries.get(&ckey);
                let (windows, any_live) = cached
                    .map(|e| materialize_windows(&e.windows, now))
                    .unwrap_or_else(|| (Vec::new(), false));
                if any_live {
                    machine_online
                        .entry(group.machine_id.clone())
                        .or_insert(true);
                }
                let (source_state, source_label, detail) = if any_live {
                    (
                        "live_probe".to_string(),
                        "Sonde Codex (0 jeton)".to_string(),
                        probe_err.map(|e| format!("Cache conservé ({e})")),
                    )
                } else if !windows.is_empty() {
                    (
                        "stale_reset".to_string(),
                        "Fenêtre réinitialisée".to_string(),
                        probe_err,
                    )
                } else {
                    (
                        "unavailable".to_string(),
                        "Hors ligne ou indisponible".to_string(),
                        Some(probe_err.unwrap_or_else(|| {
                            "Machine hors ligne ou sonde indisponible.".to_string()
                        })),
                    )
                };
                let email = cached.and_then(|e| e.account_email.clone());
                raw_subscriptions.push(SubscriptionQuota {
                    id: group.id,
                    engine: group.engine,
                    provider_label: provider_display_name("codex").to_string(),
                    account_label: email.clone().unwrap_or(group.account_label),
                    account_email: email,
                    logged_in: if any_live {
                        Some(true)
                    } else {
                        cached.and_then(|e| e.logged_in)
                    },
                    machine_id: group.machine_id.clone(),
                    machines: vec![group.machine_id],
                    account_id: cached.and_then(|e| e.account_id.clone()),
                    connection_ids: group.connection_ids,
                    plan_type: cached
                        .and_then(|e| e.plan_type.as_deref())
                        .map(format_plan_type)
                        .filter(|s| !s.is_empty()),
                    source_state,
                    source_label,
                    windows,
                    credits_balance: cached.and_then(|e| e.credits_balance.clone()),
                    credits_unlimited: cached.is_some_and(|e| e.credits_unlimited),
                    manual_resets_available: cached.and_then(|e| e.manual_resets_available),
                    manual_reset_expirations: cached
                        .map(|e| e.manual_reset_expirations.clone())
                        .unwrap_or_default(),
                    observed_at: cached.map(|e| e.observed_at),
                    detail,
                });
            }
            "antigravity" => {
                let mut probe_err: Option<String> = None;
                let mut account_refused = false;
                if let Some(res) = agy_results.remove(&group.id) {
                    match res {
                        Ok(pr) if pr.account_error.is_some() => {
                            // Compte refusé par Google : effacer les fenêtres et l'empreinte
                            // pour ne jamais rattacher cette machine à un ancien compte en cache.
                            account_refused = true;
                            probe_err = pr.account_error.clone();
                            cache.entries.insert(
                                ckey.clone(),
                                CachedQuotaEntry {
                                    engine: "antigravity".to_string(),
                                    machine_id: group.machine_id.clone(),
                                    agent_type: group
                                        .agent_types
                                        .first()
                                        .cloned()
                                        .unwrap_or_default(),
                                    connection_id: group.connection_ids.first().cloned(),
                                    profile_dir: group.profile_dir.clone(),
                                    account_email: pr.account_email,
                                    logged_in: Some(false),
                                    source: "antigravity_account_refused".to_string(),
                                    auth_checked_at: Some(now),
                                    observed_at: now,
                                    ..CachedQuotaEntry::default()
                                },
                            );
                            cache_dirty = true;
                        }
                        Ok(pr) if pr.not_logged_in => {
                            // Profil isolé prêt sur une machine joignable, pas encore connecté en OAuth.
                            machine_online
                                .entry(group.machine_id.clone())
                                .or_insert(true);
                            cache.entries.insert(
                                ckey.clone(),
                                CachedQuotaEntry {
                                    engine: "antigravity".to_string(),
                                    machine_id: group.machine_id.clone(),
                                    agent_type: group
                                        .agent_types
                                        .first()
                                        .cloned()
                                        .unwrap_or_default(),
                                    connection_id: group.connection_ids.first().cloned(),
                                    profile_dir: group.profile_dir.clone(),
                                    account_email: None,
                                    logged_in: Some(false),
                                    source: "antigravity_not_logged_in".to_string(),
                                    auth_checked_at: Some(now),
                                    observed_at: now,
                                    ..CachedQuotaEntry::default()
                                },
                            );
                            cache_dirty = true;
                        }
                        Ok(pr) => {
                            let mut map = BTreeMap::new();
                            for w in pr.windows {
                                map.insert(w.window.clone(), w);
                            }
                            // Ne reprendre l'ancien email que pour le même compte (même empreinte).
                            let prev_email = cache.entries.get(&ckey).and_then(|e| {
                                (e.account_id.is_some() && e.account_id == pr.account_fingerprint)
                                    .then(|| e.account_email.clone())
                                    .flatten()
                            });
                            cache.entries.insert(
                                ckey.clone(),
                                CachedQuotaEntry {
                                    engine: "antigravity".to_string(),
                                    machine_id: group.machine_id.clone(),
                                    agent_type: group
                                        .agent_types
                                        .first()
                                        .cloned()
                                        .unwrap_or_default(),
                                    connection_id: group.connection_ids.first().cloned(),
                                    profile_dir: group.profile_dir.clone(),
                                    account_id: pr.account_fingerprint,
                                    account_email: pr.account_email.or(prev_email),
                                    logged_in: Some(true),
                                    plan_type: None,
                                    source: "antigravity_cli_usage".to_string(),
                                    windows: map,
                                    credits_balance: None,
                                    credits_unlimited: false,
                                    manual_resets_available: None,
                                    manual_reset_expirations: Vec::new(),
                                    auth_checked_at: Some(now),
                                    observed_at: now,
                                },
                            );
                            cache_dirty = true;
                        }
                        Err(e) => probe_err = Some(e),
                    }
                }
                let cached = cache.entries.get(&ckey);
                let (windows, any_live) = cached
                    .map(|e| materialize_windows(&e.windows, now))
                    .unwrap_or_else(|| (Vec::new(), false));
                if any_live {
                    machine_online
                        .entry(group.machine_id.clone())
                        .or_insert(true);
                }
                let email = cached.and_then(|e| e.account_email.clone());
                let (source_state, source_label, detail) = if account_refused {
                    (
                        "unavailable".to_string(),
                        "Compte refusé par Google".to_string(),
                        probe_err,
                    )
                } else if any_live {
                    (
                        "live_probe".to_string(),
                        "Sonde agy /usage (0 jeton)".to_string(),
                        probe_err.map(|e| format!("Cache conservé ({e})")),
                    )
                } else if !windows.is_empty() {
                    (
                        "stale_reset".to_string(),
                        "Fenêtre réinitialisée".to_string(),
                        probe_err,
                    )
                } else if cached.is_some_and(|e| e.logged_in == Some(true)) && email.is_some() {
                    (
                        "connected_no_quota".to_string(),
                        "Connecté (trousseau macOS)".to_string(),
                        None,
                    )
                } else if cached.is_some_and(|e| e.logged_in == Some(false)) {
                    ("disconnected".to_string(), "Non connecté".to_string(), None)
                } else {
                    (
                        "unavailable".to_string(),
                        "Hors ligne ou indisponible".to_string(),
                        Some(probe_err.unwrap_or_else(|| {
                            "Aucune donnée de quota reçue via agy -p /usage.".to_string()
                        })),
                    )
                };
                raw_subscriptions.push(SubscriptionQuota {
                    id: group.id,
                    engine: group.engine,
                    provider_label: provider_display_name("antigravity").to_string(),
                    account_label: email.clone().unwrap_or(group.account_label),
                    account_email: email,
                    logged_in: if any_live {
                        Some(true)
                    } else {
                        cached.and_then(|e| e.logged_in)
                    },
                    machine_id: group.machine_id.clone(),
                    machines: vec![group.machine_id],
                    account_id: cached.and_then(|e| e.account_id.clone()),
                    connection_ids: group.connection_ids,
                    plan_type: None,
                    source_state,
                    source_label,
                    windows,
                    credits_balance: None,
                    credits_unlimited: false,
                    manual_resets_available: None,
                    manual_reset_expirations: Vec::new(),
                    observed_at: cached.map(|e| e.observed_at),
                    detail,
                });
            }
            "claude" => {
                let probe_err: Option<String> =
                    claude_results.remove(&group.id).and_then(|r| r.err());
                let cached_meta = cache.entries.get(&ckey).cloned();
                let logged_in = cached_meta.as_ref().and_then(|e| e.logged_in);
                let account_email = cached_meta.as_ref().and_then(|e| e.account_email.clone());
                let plan_type = cached_meta
                    .as_ref()
                    .and_then(|e| e.plan_type.as_deref())
                    .map(format_plan_type)
                    .filter(|s| !s.is_empty());
                let is_oauth_live = cached_meta
                    .as_ref()
                    .is_some_and(|e| e.source == "claude_oauth_usage");
                let manual_resets_available =
                    cached_meta.as_ref().and_then(|e| e.manual_resets_available);
                let manual_reset_expirations = cached_meta
                    .as_ref()
                    .map(|e| e.manual_reset_expirations.clone())
                    .unwrap_or_default();

                let mut merged_windows: BTreeMap<String, CachedWindow> = BTreeMap::new();
                let mut latest_obs: Option<i64> = None;

                if logged_in != Some(false) {
                    for entry in cache.entries.values() {
                        if entry.engine != "claude" {
                            continue;
                        }
                        let same_machine = entry.machine_id == group.machine_id;
                        let same_conn = entry
                            .connection_id
                            .as_deref()
                            .is_some_and(|cid| group.connection_ids.iter().any(|c| c == cid));
                        let same_type = !entry.agent_type.is_empty()
                            && group.agent_types.iter().any(|t| t == &entry.agent_type);
                        if same_conn
                            || (same_machine
                                && (same_type || entry.profile_dir == group.profile_dir))
                        {
                            if entry.observed_at > 0 {
                                latest_obs = latest_obs.max(Some(entry.observed_at));
                            }
                            for (wk, wv) in &entry.windows {
                                let prefer_new = match merged_windows.get(wk) {
                                    None => true,
                                    Some(cur) => {
                                        (wv.used_percent.is_some() && cur.used_percent.is_none())
                                            || (cur.observed_at < wv.observed_at
                                                && !(cur.used_percent.is_some()
                                                    && wv.used_percent.is_none()
                                                    && cur.resets_at == wv.resets_at))
                                    }
                                };
                                if prefer_new {
                                    merged_windows.insert(wk.clone(), wv.clone());
                                }
                            }
                        }
                    }
                    for (eng, atype, wins) in &live_daemon {
                        if eng == "claude" && group.agent_types.iter().any(|t| t == atype) {
                            for w in wins {
                                latest_obs = latest_obs.max(Some(w.observed_at));
                                if merged_windows
                                    .get(&w.window)
                                    .is_none_or(|cur| cur.observed_at <= w.observed_at)
                                {
                                    merged_windows.insert(w.window.clone(), w.clone());
                                }
                            }
                        }
                    }
                }

                let (windows, any_live) = materialize_windows(&merged_windows, now);
                let (source_state, source_label, detail) = if logged_in == Some(false) {
                    ("disconnected".to_string(), "Non connecté".to_string(), None)
                } else if any_live && is_oauth_live {
                    (
                        "live_probe".to_string(),
                        "Sonde OAuth Claude (0 jeton)".to_string(),
                        None,
                    )
                } else if any_live {
                    (
                        "observed".to_string(),
                        "Observé passivement".to_string(),
                        None,
                    )
                } else if logged_in == Some(true) {
                    (
                        "connected_no_quota".to_string(),
                        "Connecté (via StatusLine)".to_string(),
                        None,
                    )
                } else if !windows.is_empty() {
                    (
                        "stale_reset".to_string(),
                        "Fenêtre réinitialisée".to_string(),
                        probe_err,
                    )
                } else {
                    (
                        "unavailable".to_string(),
                        "Hors ligne ou en attente".to_string(),
                        probe_err,
                    )
                };
                raw_subscriptions.push(SubscriptionQuota {
                    id: group.id,
                    engine: group.engine,
                    provider_label: provider_display_name("claude").to_string(),
                    account_label: account_email.clone().unwrap_or(group.account_label),
                    account_email,
                    logged_in,
                    machine_id: group.machine_id.clone(),
                    machines: vec![group.machine_id],
                    account_id: None,
                    connection_ids: group.connection_ids,
                    plan_type,
                    source_state,
                    source_label,
                    windows,
                    credits_balance: None,
                    credits_unlimited: false,
                    manual_resets_available,
                    manual_reset_expirations,
                    observed_at: latest_obs,
                    detail,
                });
            }
            "glm" => {
                let mut probe_err: Option<String> = None;
                if let Some(res) = glm_results.remove(&group.id) {
                    match res {
                        Ok(pr) => {
                            let entry = cache.entries.entry(ckey.clone()).or_insert_with(|| {
                                CachedQuotaEntry {
                                    engine: "glm".to_string(),
                                    machine_id: group.machine_id.clone(),
                                    agent_type: group
                                        .agent_types
                                        .first()
                                        .cloned()
                                        .unwrap_or_default(),
                                    connection_id: group.connection_ids.first().cloned(),
                                    profile_dir: group.profile_dir.clone(),
                                    source: "glm_quota_probe".to_string(),
                                    observed_at: now,
                                    ..CachedQuotaEntry::default()
                                }
                            });
                            entry.logged_in = Some(pr.logged_in);
                            entry.source = "glm_quota_probe".to_string();
                            if pr.plan_type.is_some() {
                                entry.plan_type = pr.plan_type;
                            }
                            if !pr.windows.is_empty() {
                                let mut map = BTreeMap::new();
                                for w in pr.windows {
                                    map.insert(w.window.clone(), w);
                                }
                                entry.windows = map;
                            }
                            entry.auth_checked_at = Some(now);
                            entry.observed_at = now;
                            cache_dirty = true;
                        }
                        Err(e) => probe_err = Some(e),
                    }
                }
                let cached = cache.entries.get(&ckey);
                let logged_in = cached.and_then(|e| e.logged_in);
                let plan_type = cached.and_then(|e| e.plan_type.clone());
                let (windows, any_live) = cached
                    .map(|e| materialize_windows(&e.windows, now))
                    .unwrap_or_else(|| (Vec::new(), false));
                let (source_state, source_label) = if any_live {
                    (
                        "live_probe".to_string(),
                        "Sonde Z.ai GLM (0 jeton)".to_string(),
                    )
                } else {
                    match logged_in {
                        Some(true) => ("connected_no_quota".to_string(), "Connecté".to_string()),
                        Some(false) => ("disconnected".to_string(), "Non connecté".to_string()),
                        None => ("unavailable".to_string(), "Hors ligne".to_string()),
                    }
                };
                raw_subscriptions.push(SubscriptionQuota {
                    id: group.id,
                    engine: "glm".to_string(),
                    provider_label: provider_display_name("glm").to_string(),
                    account_label: "GLM (gclaude)".to_string(),
                    account_email: None,
                    logged_in: if any_live { Some(true) } else { logged_in },
                    machine_id: group.machine_id.clone(),
                    machines: vec![group.machine_id],
                    account_id: None,
                    connection_ids: group.connection_ids,
                    plan_type,
                    source_state,
                    source_label,
                    windows,
                    credits_balance: None,
                    credits_unlimited: false,
                    manual_resets_available: None,
                    manual_reset_expirations: Vec::new(),
                    observed_at: cached.map(|e| e.observed_at),
                    detail: probe_err,
                });
            }
            "cursor" => {
                let mut probe_err: Option<String> = None;
                if let Some(res) = cursor_results.remove(&group.id) {
                    match res {
                        Ok(pr) => {
                            let entry = cache.entries.entry(ckey.clone()).or_insert_with(|| {
                                CachedQuotaEntry {
                                    engine: "cursor".to_string(),
                                    machine_id: group.machine_id.clone(),
                                    agent_type: group
                                        .agent_types
                                        .first()
                                        .cloned()
                                        .unwrap_or_default(),
                                    connection_id: group.connection_ids.first().cloned(),
                                    profile_dir: group.profile_dir.clone(),
                                    source: "cursor_quota_probe".to_string(),
                                    observed_at: now,
                                    ..CachedQuotaEntry::default()
                                }
                            });
                            entry.logged_in = Some(pr.logged_in);
                            entry.source = "cursor_quota_probe".to_string();
                            if pr.account_email.is_some() {
                                entry.account_email = pr.account_email;
                            }
                            if pr.plan_type.is_some() {
                                entry.plan_type = pr.plan_type;
                            }
                            if !pr.windows.is_empty() {
                                let mut map = BTreeMap::new();
                                for w in pr.windows {
                                    map.insert(w.window.clone(), w);
                                }
                                entry.windows = map;
                            }
                            entry.auth_checked_at = Some(now);
                            entry.observed_at = now;
                            cache_dirty = true;
                        }
                        Err(e) => probe_err = Some(e),
                    }
                }
                let cached = cache.entries.get(&ckey);
                let logged_in = cached.and_then(|e| e.logged_in);
                let account_email = cached.and_then(|e| e.account_email.clone());
                let plan_type = cached.and_then(|e| e.plan_type.clone());
                let (windows, any_live) = cached
                    .map(|e| materialize_windows(&e.windows, now))
                    .unwrap_or_else(|| (Vec::new(), false));
                let (source_state, source_label) = if any_live {
                    (
                        "live_probe".to_string(),
                        "Sonde Cursor (0 jeton)".to_string(),
                    )
                } else {
                    match logged_in {
                        Some(true) => ("connected_no_quota".to_string(), "Connecté".to_string()),
                        Some(false) => (
                            "not_exposed_by_provider".to_string(),
                            "Non connecté".to_string(),
                        ),
                        None => ("unavailable".to_string(), "Hors ligne".to_string()),
                    }
                };
                raw_subscriptions.push(SubscriptionQuota {
                    id: group.id,
                    engine: "cursor".to_string(),
                    provider_label: provider_display_name("cursor").to_string(),
                    account_label: account_email
                        .clone()
                        .unwrap_or_else(|| "Cursor".to_string()),
                    account_email,
                    logged_in: if any_live { Some(true) } else { logged_in },
                    machine_id: group.machine_id.clone(),
                    machines: vec![group.machine_id],
                    account_id: None,
                    connection_ids: group.connection_ids,
                    plan_type,
                    source_state,
                    source_label,
                    windows,
                    credits_balance: None,
                    credits_unlimited: false,
                    manual_resets_available: None,
                    manual_reset_expirations: Vec::new(),
                    observed_at: cached.map(|e| e.observed_at),
                    detail: probe_err,
                });
            }
            _ => {}
        }
    }

    if !cache_only
        && cache_dirty
        && let Some(path) = cpath.as_deref()
    {
        let _ = save_cache_merging_disk(path, &mut cache);
    }
    if !cache_only
        && !crate::accounts_connect::is_local_federation_master(&local_machine)
        && (cache_dirty || local_only)
    {
        push_local_cache_to_master_if_useful(&local_machine, &machines, &cache, local_only);
    }

    propagate_known_emails_by_account_id(&mut raw_subscriptions);

    let machine_rows = if filter.is_none() {
        build_machine_matrix(
            &local_machine,
            &machines,
            &raw_subscriptions,
            &machine_online,
        )
    } else {
        Vec::new()
    };

    let mut engine_connections: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for s in &raw_subscriptions {
        let slot = engine_connections.entry(s.engine.clone()).or_default();
        for cid in &s.connection_ids {
            if !slot.contains(cid) {
                slot.push(cid.clone());
            }
        }
    }

    let mut subscriptions = deduplicate_shared_accounts(raw_subscriptions, &local_machine);

    if !cache_only
        && update_remembered_accounts(&mut cache, &subscriptions, now)
        && let Some(path) = cpath.as_deref()
    {
        let _ = save_cache_merging_disk(path, &mut cache);
    }
    append_inactive_remembered_accounts(
        &cache,
        &mut subscriptions,
        filter,
        &engine_connections,
        now,
    );
    merge_anonymous_slot_siblings(&mut subscriptions);

    // Enregistrer et annoter l'historique léger (tendance sur 1h) à 0 jeton.
    // En mode --cached, lecture seule sans écriture SQLite/JSONL ni fsync.
    if let Ok(hpath) = history_path() {
        let pts = if cache_only {
            load_history(&hpath, now)
        } else {
            update_history(&hpath, &subscriptions, now)
        };
        for s in &mut subscriptions {
            for w in &mut s.windows {
                if let Some(rem) = w.remaining_percent {
                    w.delta_1h = compute_delta_1h(&pts, &s.id, &w.window, rem, now);
                }
            }
        }
    }

    subscriptions.sort_by(|a, b| {
        let eng_rank = |e: &str| match e {
            "codex" => 0,
            "antigravity" => 1,
            "claude" => 2,
            "glm" => 3,
            "cursor" => 4,
            _ => 5,
        };
        let state_rank = |s: &str| match s {
            "live_probe" | "observed" => 0,
            "connected_no_quota" => 1,
            "stale_reset" => 2,
            "inactive_cached" => 3,
            "disconnected" => 4,
            "not_exposed_by_provider" => 5,
            _ => 6,
        };
        let rem_desc = |sub: &SubscriptionQuota| {
            sub.windows
                .iter()
                .find(|w| w.label == "7j")
                .or_else(|| sub.windows.first())
                .and_then(|w| w.remaining_percent)
                .map(|r| 100u8.saturating_sub(r))
                .unwrap_or(101)
        };
        eng_rank(&a.engine)
            .cmp(&eng_rank(&b.engine))
            .then_with(|| state_rank(&a.source_state).cmp(&state_rank(&b.source_state)))
            .then_with(|| rem_desc(a).cmp(&rem_desc(b)))
            .then_with(|| a.account_label.cmp(&b.account_label))
    });

    let provider_totals = build_provider_totals(&subscriptions);
    let alerts = build_low_quota_alerts(&subscriptions);

    let total_subscriptions = subscriptions.len();
    let with_live_quota = subscriptions
        .iter()
        .filter(|s| matches!(s.source_state.as_str(), "live_probe" | "observed"))
        .count();
    let not_exposed = subscriptions
        .iter()
        .filter(|s| s.source_state == "not_exposed_by_provider")
        .count();
    let exhausted = subscriptions
        .iter()
        .filter(|s| {
            s.windows
                .iter()
                .any(|w| w.status == "rejected" || w.used_percent.is_some_and(|p| p >= 100))
        })
        .count();
    let low_quota_alerts = alerts.len();

    let arb_path = registry_override
        .map(crate::account_yield::arbitrage_path_for_registry)
        .unwrap_or_else(crate::account_yield::default_arbitrage_path);
    let arb_file = crate::account_yield::load_arbitrage_file(&arb_path);
    let arbitrage =
        crate::account_yield::recommendations_from_subscriptions(&subscriptions, &arb_file, now);

    let headroom_policy = load_headroom_policy();
    let headroom = compute_headroom_verdict(&subscriptions, &headroom_policy, now);

    Ok(UsageReport {
        generated_at: now,
        cache_ttl_secs: USAGE_CACHE_TTL_SECS,
        provider_filter: filter.map(str::to_string),
        provider_totals,
        alerts,
        subscriptions,
        machines: machine_rows,
        arbitrage,
        headroom: Some(headroom),
        summary: UsageSummary {
            total_subscriptions,
            with_live_quota,
            not_exposed,
            exhausted,
            low_quota_alerts,
        },
    })
}

fn friendly_subscription_label(target: &ConnectionTarget) -> String {
    if let Some(name) = target
        .display_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return name.to_string();
    }
    let base = match target.engine.as_str() {
        "claude" => "Claude",
        "codex" => {
            if target.connection_id.contains("pro") {
                "Codex Pro"
            } else {
                "Codex"
            }
        }
        "antigravity" => "Antigravity",
        "cursor" => "Cursor",
        other => other,
    };
    format!("{base} · {}", target.machine_id)
}

fn format_age_fr(observed_at: Option<i64>, now: i64) -> String {
    let Some(at) = observed_at else {
        return "jamais observé".to_string();
    };
    let delta = now.saturating_sub(at).max(0);
    if delta < 10 {
        "à l'instant".to_string()
    } else if delta < 60 {
        format!("il y a {delta}s")
    } else if delta < 3600 {
        format!("il y a {} min", delta / 60)
    } else {
        format!("il y a {}h", delta / 3600)
    }
}

fn format_reset_short_fr(resets_at: Option<i64>, now: i64, with_prefix: bool) -> String {
    let Some(at) = resets_at else {
        return String::new();
    };
    let diff = at - now;
    if diff <= 0 {
        return "réinitialisé".to_string();
    }
    let hours = diff / 3600;
    let mins = (diff % 3600) / 60;
    let dur = if hours >= 24 {
        format!("{}j {}h", hours / 24, hours % 24)
    } else if hours > 0 {
        format!("{hours}h {mins:02}m")
    } else {
        format!("{mins} min")
    };
    if with_prefix {
        format!("nouveau cycle dans {dur}")
    } else {
        dur
    }
}

fn render_unicode_bar(remaining_pct: u8) -> String {
    let filled = ((remaining_pct as usize * 12) + 50) / 100;
    let filled = filled.min(12);
    format!("{}{}", "█".repeat(filled), "░".repeat(12 - filled))
}

/// Hausse d'un quota, en points sur une heure, à partir de laquelle elle est écrite :
/// la hausse est observée, sa cause n'est pas déduite.
const RECENT_RECHARGE_POINTS: i16 = 20;

fn recent_recharge_fr(delta_1h: Option<i16>) -> Option<String> {
    delta_1h
        .filter(|points| *points >= RECENT_RECHARGE_POINTS)
        .map(|points| format!("remonté de {points} points en 1 h"))
}

/// Date limite d'une recharge en réserve : durée restante quand elle approche.
fn recharge_deadline_fr(expires_at: i64, now: i64) -> String {
    if expires_at > now && expires_at - now < 48 * 3600 {
        format!(
            "expire dans {}",
            format_reset_short_fr(Some(expires_at), now, false)
        )
    } else {
        format!("jusqu’au {}", format_short_date_fr(expires_at))
    }
}

fn format_resets_terminal(sub: &SubscriptionQuota, now: i64) -> String {
    match sub.engine.as_str() {
        "codex" | "claude" => match sub.manual_resets_available {
            Some(0) => " · aucune recharge en réserve".to_string(),
            Some(n) => {
                let plural = if n > 1 { "s" } else { "" };
                let exp = sub
                    .manual_reset_expirations
                    .iter()
                    .copied()
                    .filter(|t| *t > now)
                    .min()
                    .map(|t| format!(" ({})", recharge_deadline_fr(t, now)))
                    .unwrap_or_default();
                format!(" · {n} recharge{plural} en réserve{exp}")
            }
            None => String::new(),
        },
        _ => String::new(),
    }
}

fn vendor_visible_subs<'a>(
    subs: &'a [SubscriptionQuota],
    engine: &str,
) -> Vec<&'a SubscriptionQuota> {
    let all: Vec<_> = subs.iter().filter(|s| s.engine == engine).collect();
    let active: Vec<_> = all
        .iter()
        .copied()
        .filter(|s| {
            matches!(
                s.source_state.as_str(),
                "live_probe"
                    | "observed"
                    | "connected_no_quota"
                    | "stale_reset"
                    | "inactive_cached"
            ) || (s.source_state == "disconnected"
                && s.connection_ids.iter().any(|c| c.starts_with("account-")))
        })
        .collect();
    if !active.is_empty() { active } else { all }
}

/// Rendu terminal compact regroupé par éditeur, comptes réels, banked resets et machines.
pub(crate) fn render_terminal(report: &UsageReport) -> String {
    let mut out = String::new();
    let codex_subs = vendor_visible_subs(&report.subscriptions, "codex");
    let agy_subs = vendor_visible_subs(&report.subscriptions, "antigravity");
    let claude_subs = vendor_visible_subs(&report.subscriptions, "claude");
    let other_subs: Vec<_> = report
        .subscriptions
        .iter()
        .filter(|s| matches!(s.engine.as_str(), "glm" | "cursor"))
        .collect();

    if codex_subs.is_empty()
        && agy_subs.is_empty()
        && claude_subs.is_empty()
        && other_subs.is_empty()
    {
        out.push_str("Aucun abonnement trouvé pour ce filtre.\n");
        return out;
    }

    let render_vendor =
        |out: &mut String, title: &str, meta: String, list: &[&SubscriptionQuota]| {
            if list.is_empty() {
                return;
            }
            if meta.is_empty() {
                out.push_str(&format!("{title}\n"));
            } else {
                out.push_str(&format!("{title}  ({meta})\n"));
            }
            for sub in list {
                let plan = sub
                    .plan_type
                    .as_deref()
                    .map(|p| format!(" [{p}]"))
                    .unwrap_or_default();
                let hosts = if sub.machines.is_empty() {
                    sub.machine_id.clone()
                } else {
                    sub.machines.join(", ")
                };
                let resets = format_resets_terminal(sub, report.generated_at);
                out.push_str(&format!(
                    "  {} {plan} — {hosts}{resets}\n",
                    sub.account_label
                ));
                if sub.windows.is_empty() {
                    let st = if sub.logged_in == Some(true) {
                        "Connecté"
                    } else if sub.logged_in == Some(false) {
                        "Non connecté"
                    } else {
                        sub.source_label.as_str()
                    };
                    out.push_str(&format!("    {st}\n"));
                    continue;
                }
                for w in &sub.windows {
                    if w.status == "reset_elapsed" {
                        out.push_str(&format!(
                            "    {:>15}  [────────────] réinitialisé\n",
                            w.label
                        ));
                    } else if let Some(rem) = w.remaining_percent {
                        let rst = format_reset_short_fr(w.resets_at, report.generated_at, true);
                        let rst_part = if rst.is_empty() {
                            String::new()
                        } else {
                            format!(" · {rst}")
                        };
                        let delta_part = recent_recharge_fr(w.delta_1h)
                            .or_else(|| w.delta_1h.map(|d| format!("{d:+} %/1h")))
                            .map(|text| format!(" ({text})"))
                            .unwrap_or_default();
                        out.push_str(&format!(
                            "    {:>15}  [{}] {:>3} %{delta_part}{rst_part}\n",
                            w.label,
                            render_unicode_bar(rem),
                            rem
                        ));
                    } else if w.status == "rejected" {
                        let rst = format_reset_short_fr(w.resets_at, report.generated_at, true);
                        out.push_str(&format!(
                            "    {:>15}  [░░░░░░░░░░░░] 0 % · {rst}\n",
                            w.label
                        ));
                    } else {
                        let rst = format_reset_short_fr(w.resets_at, report.generated_at, true);
                        let rst_part = if rst.is_empty() {
                            String::new()
                        } else {
                            format!(" · {rst}")
                        };
                        out.push_str(&format!("    {:>15}  Disponible{rst_part}\n", w.label));
                    }
                }
            }
            out.push('\n');
        };

    let codex_meta = report
        .provider_totals
        .iter()
        .find(|t| t.engine == "codex")
        .map(|t| {
            format!(
                "{} % / {} % · {} compte{}",
                t.remaining_sum,
                t.capacity_max,
                t.credentials_count,
                if t.credentials_count > 1 { "s" } else { "" }
            )
        })
        .unwrap_or_else(|| {
            format!(
                "{} compte{}",
                codex_subs.len(),
                if codex_subs.len() > 1 { "s" } else { "" }
            )
        });
    render_vendor(&mut out, "Codex", codex_meta, &codex_subs);
    render_vendor(
        &mut out,
        "Antigravity",
        format!(
            "{} compte{}",
            agy_subs.len(),
            if agy_subs.len() > 1 { "s" } else { "" }
        ),
        &agy_subs,
    );
    render_vendor(
        &mut out,
        "Claude",
        format!(
            "{} compte{}",
            claude_subs.len(),
            if claude_subs.len() > 1 { "s" } else { "" }
        ),
        &claude_subs,
    );
    render_vendor(&mut out, "Autres", String::new(), &other_subs);

    let interesting_arb: Vec<_> = report
        .arbitrage
        .iter()
        .filter(|r| r.accounts_count >= 2 || !r.banked_reset_ready_accounts.is_empty())
        .collect();
    if !interesting_arb.is_empty() {
        out.push_str("Arbitrage multi-comptes\n");
        for r in interesting_arb {
            let winner = r.recommended_label.as_deref().unwrap_or("aucun");
            out.push_str(&format!(
                "  {} ({}) [{}] -> {} : {}\n",
                r.engine,
                r.pool_label,
                r.mode.as_str(),
                winner,
                r.reason
            ));
        }
        out.push('\n');
    }

    if !report.machines.is_empty() {
        out.push_str("Machines\n");
        let cell_txt = |c: Option<&MachineCell>| -> String {
            let Some(c) = c else {
                return "—".to_string();
            };
            let mut parts = Vec::new();
            if let Some(a) = &c.account {
                parts.push(a.clone());
            }
            if let Some(s) = &c.summary {
                parts.push(s.clone());
            }
            if let Some(e) = &c.extra {
                parts.push(e.clone());
            }
            if parts.is_empty() {
                "—".to_string()
            } else {
                parts.join(" · ")
            }
        };
        for m in &report.machines {
            out.push_str(&format!(
                "  {:14} Codex: {} | Claude: {} | Antigravity: {} | Cursor: {}\n",
                m.machine_id,
                cell_txt(m.codex.as_ref()),
                cell_txt(m.claude.as_ref()),
                cell_txt(m.antigravity.as_ref()),
                cell_txt(m.cursor.as_ref()),
            ));
        }
    }
    out
}

fn html_esc(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}

fn render_html_chips(sub: &SubscriptionQuota) -> String {
    let hosts: Vec<&str> = if sub.machines.is_empty() {
        vec![sub.machine_id.as_str()]
    } else {
        sub.machines.iter().map(String::as_str).collect()
    };
    hosts
        .into_iter()
        .map(|m| format!(r#"<span class="chip">{}</span>"#, html_esc(m)))
        .collect::<Vec<_>>()
        .join("")
}

fn render_html_resets(sub: &SubscriptionQuota, now: i64) -> String {
    match sub.engine.as_str() {
        "codex" | "claude" => match sub.manual_resets_available {
            Some(0) => {
                r#"<div class="resets"><div class="muted">Aucune recharge</div></div>"#.to_string()
            }
            Some(n) => {
                let plural = if n > 1 { "s" } else { "" };
                let exp_dates: Vec<String> = sub
                    .manual_reset_expirations
                    .iter()
                    .copied()
                    .filter(|t| *t > now)
                    .take(2)
                    .map(|at| recharge_deadline_fr(at, now))
                    .collect();
                let sub_txt = if exp_dates.is_empty() {
                    "—".to_string()
                } else {
                    exp_dates.join(", ")
                };
                format!(
                    r#"<div class="resets"><div><strong>{n}</strong> recharge{plural} en réserve</div><div class="r-sub">{}</div></div>"#,
                    html_esc(&sub_txt)
                )
            }
            None => r#"<div class="resets"><div class="muted">—</div></div>"#.to_string(),
        },
        _ => r#"<div class="resets"><div class="muted">—</div></div>"#.to_string(),
    }
}

fn render_html_machine_cell(cell: Option<&MachineCell>) -> String {
    let Some(c) = cell else {
        return r#"<td class="muted">—</td>"#.to_string();
    };
    if c.status == "offline" {
        return r#"<td class="muted">Hors ligne</td>"#.to_string();
    }
    let dot_cls = match c.tone.as_str() {
        "ok" => "ok",
        "warn" => "warn",
        "danger" => "danger",
        _ => "muted",
    };
    let line_txt = match &c.account {
        Some(acc) => html_esc(acc),
        None => format!(
            r#"<span class="muted">{}</span>"#,
            html_esc(c.summary.as_deref().unwrap_or("Non connecté"))
        ),
    };
    let sub_html = if c.account.is_some() {
        let mut sub_parts = Vec::new();
        if let Some(s) = &c.summary {
            let colored = if s.ends_with('%') && !s.contains('/') {
                format!(r#"<span class="{dot_cls}">{}</span>"#, html_esc(s))
            } else {
                html_esc(s)
            };
            sub_parts.push(colored);
        }
        if let Some(ex) = &c.extra {
            sub_parts.push(html_esc(ex));
        }
        if sub_parts.is_empty() {
            String::new()
        } else {
            format!(r#"<div class="c-sub">{}</div>"#, sub_parts.join(" · "))
        }
    } else if let Some(ex) = &c.extra {
        format!(r#"<div class="c-sub">{}</div>"#, html_esc(ex))
    } else {
        String::new()
    };
    format!(
        r#"<td><div class="cell"><div class="c-line"><span class="dot {dot_cls}"></span>{line_txt}</div>{sub_html}</div></td>"#
    )
}

/// Rendu HTML autonome v4 regroupé par éditeur, comptes réels, banked resets et matrice machines.
pub(crate) fn render_html(report: &UsageReport) -> String {
    let now = report.generated_at;
    let mut sections = String::new();

    // 1. CODEX
    let codex_subs = vendor_visible_subs(&report.subscriptions, "codex");
    if !codex_subs.is_empty() {
        let meta = report
            .provider_totals
            .iter()
            .find(|t| t.engine == "codex")
            .map(|t| {
                let pct_cls = if t.remaining_sum == 0 {
                    "danger"
                } else if t.capacity_max > 0 && (t.remaining_sum * 100 / t.capacity_max) <= 20 {
                    "warn"
                } else {
                    "ok"
                };
                format!(
                    r#"<span class="{pct_cls}">{} %</span> / {} % · {} compte{}"#,
                    t.remaining_sum,
                    t.capacity_max,
                    t.credentials_count,
                    if t.credentials_count > 1 { "s" } else { "" }
                )
            })
            .unwrap_or_else(|| {
                format!(
                    "{} compte{}",
                    codex_subs.len(),
                    if codex_subs.len() > 1 { "s" } else { "" }
                )
            });

        let mut rows = String::new();
        for sub in &codex_subs {
            let plan = sub
                .plan_type
                .as_deref()
                .map(|p| format!(r#"<span class="plan">{}</span>"#, html_esc(p)))
                .unwrap_or_default();
            let chips = render_html_chips(sub);
            let gauge = if let Some(w) = sub
                .windows
                .iter()
                .find(|w| w.label == "7j")
                .or_else(|| sub.windows.first())
            {
                let rem = w.remaining_percent.unwrap_or(0);
                let tone = if w.status == "rejected" || rem <= 10 {
                    "danger"
                } else if rem <= 30 {
                    "warn"
                } else {
                    "ok"
                };
                let left_sub = if rem == 0 || w.status == "rejected" {
                    "épuisé".to_string()
                } else if let Some(text) = recent_recharge_fr(w.delta_1h) {
                    text
                } else if let Some(d) = w.delta_1h {
                    format!("{d:+} %/1h")
                } else {
                    format_age_fr(sub.observed_at, now)
                };
                let right_sub = format_reset_short_fr(w.resets_at, now, true);
                format!(
                    r#"<div class="gauge"><div class="g-top"><span class="muted">{}</span><span class="{tone} nw">{rem} %</span></div><div class="track"><div class="fill {tone}" style="width:{rem}%"></div></div><div class="g-sub"><span>{}</span><span>{}</span></div></div>"#,
                    html_esc(&w.label),
                    html_esc(&left_sub),
                    html_esc(&right_sub)
                )
            } else {
                format!(
                    r#"<div class="muted">{}</div>"#,
                    html_esc(&sub.source_label)
                )
            };
            rows.push_str(&format!(
                r#"<div class="row"><div class="who"><div><span class="email">{}</span>{plan}</div><div class="chips">{chips}</div></div>{gauge}{}</div>"#,
                html_esc(&sub.account_label),
                render_html_resets(sub, now)
            ));
        }
        sections.push_str(&format!(
            r#"<div class="vendor"><div class="v-head"><span class="v-name">Codex</span><span class="v-meta">{meta}</span></div>{rows}</div>"#
        ));
    }

    // 2. ANTIGRAVITY
    let agy_subs = vendor_visible_subs(&report.subscriptions, "antigravity");
    if !agy_subs.is_empty() {
        let meta = format!(
            "{} compte{}",
            agy_subs.len(),
            if agy_subs.len() > 1 { "s" } else { "" }
        );
        let mut rows = String::new();
        for sub in &agy_subs {
            let chips = render_html_chips(sub);
            let gauges_html = if sub.windows.is_empty() {
                format!(
                    r#"<div class="muted">{}</div>"#,
                    html_esc(&sub.source_label)
                )
            } else {
                let mut g = String::new();
                for w in &sub.windows {
                    let rem = w.remaining_percent.unwrap_or(0);
                    let tone = if w.status == "rejected" || rem <= 10 {
                        "danger"
                    } else if rem <= 30 {
                        "warn"
                    } else {
                        "ok"
                    };
                    let rst = format_reset_short_fr(w.resets_at, now, false);
                    g.push_str(&format!(
                        r#"<div class="gauge"><div class="g-top"><span class="muted">{}</span><span class="{tone} nw">{rem} %</span></div><div class="track"><div class="fill {tone}" style="width:{rem}%"></div></div><div class="g-sub"><span>{}</span></div></div>"#,
                        html_esc(&w.label),
                        html_esc(&rst)
                    ));
                }
                format!(r#"<div class="gauges-2">{g}</div>"#)
            };
            rows.push_str(&format!(
                r#"<div class="row"><div class="who"><div><span class="email">{}</span></div><div class="chips">{chips}</div></div>{gauges_html}{}</div>"#,
                html_esc(&sub.account_label),
                render_html_resets(sub, now)
            ));
        }
        sections.push_str(&format!(
            r#"<div class="vendor"><div class="v-head"><span class="v-name">Antigravity</span><span class="v-meta">{meta}</span></div>{rows}</div>"#
        ));
    }

    // 3. CLAUDE
    let claude_subs = vendor_visible_subs(&report.subscriptions, "claude");
    if !claude_subs.is_empty() {
        let meta = report
            .provider_totals
            .iter()
            .find(|t| t.engine == "claude")
            .map(|t| {
                let pct_cls = if t.remaining_sum == 0 {
                    "danger"
                } else if t.capacity_max > 0 && (t.remaining_sum * 100 / t.capacity_max) <= 20 {
                    "warn"
                } else {
                    "ok"
                };
                format!(
                    r#"<span class="{pct_cls}">{} %</span> / {} % · {} compte{}"#,
                    t.remaining_sum,
                    t.capacity_max,
                    t.credentials_count,
                    if t.credentials_count > 1 { "s" } else { "" }
                )
            })
            .unwrap_or_else(|| {
                format!(
                    "{} compte{}",
                    claude_subs.len(),
                    if claude_subs.len() > 1 { "s" } else { "" }
                )
            });
        let mut rows = String::new();
        for sub in &claude_subs {
            let plan = sub
                .plan_type
                .as_deref()
                .map(|p| format!(r#"<span class="plan">{}</span>"#, html_esc(p)))
                .unwrap_or_default();
            let chips = render_html_chips(sub);
            let win_5h = sub.windows.iter().find(|w| w.label == "5h");
            let win_7j = sub.windows.iter().find(|w| w.label == "7j");
            let render_claude_win = |lbl: &str, opt: Option<&QuotaWindow>| -> String {
                match opt {
                    Some(w) if w.status != "reset_elapsed" => {
                        let rst = format_reset_short_fr(w.resets_at, now, true);
                        let sub_txt = if w.status == "idle" {
                            "inactif".to_string()
                        } else if rst.is_empty() {
                            "via StatusLine".to_string()
                        } else {
                            rst
                        };
                        if let Some(rem) = w.remaining_percent {
                            let tone = if w.status == "rejected" || rem <= 10 {
                                "danger"
                            } else if rem <= 30 {
                                "warn"
                            } else {
                                "ok"
                            };
                            format!(
                                r#"<div class="gauge"><div class="g-top"><span class="muted">{lbl}</span><span class="{tone} nw">{rem} %</span></div><div class="track"><div class="fill {tone}" style="width:{rem}%"></div></div><div class="g-sub"><span>{}</span></div></div>"#,
                                html_esc(&sub_txt)
                            )
                        } else if w.status == "rejected" {
                            format!(
                                r#"<div class="gauge"><div class="g-top"><span class="muted">{lbl}</span><span class="danger nw">0 %</span></div><div class="track"><div class="fill danger" style="width:0%"></div></div><div class="g-sub"><span>{}</span></div></div>"#,
                                html_esc(&sub_txt)
                            )
                        } else {
                            format!(
                                r#"<div class="gauge"><div class="g-top"><span class="muted">{lbl}</span><span class="ok nw">Disponible</span></div><div class="track"><div class="fill neutral" style="width:100%"></div></div><div class="g-sub"><span>{}</span></div></div>"#,
                                html_esc(&sub_txt)
                            )
                        }
                    }
                    _ => format!(
                        r#"<div class="gauge"><div class="g-top"><span class="muted">{lbl}</span><span class="muted nw">—</span></div><div class="track"></div><div class="g-sub"><span>via StatusLine</span></div></div>"#
                    ),
                }
            };
            let gauges_html = format!(
                r#"<div class="gauges-2">{}{}</div>"#,
                render_claude_win("5h", win_5h),
                render_claude_win("7j", win_7j)
            );
            rows.push_str(&format!(
                r#"<div class="row"><div class="who"><div><span class="email">{}</span>{plan}</div><div class="chips">{chips}</div></div>{gauges_html}{}</div>"#,
                html_esc(&sub.account_label),
                render_html_resets(sub, now)
            ));
        }
        sections.push_str(&format!(
            r#"<div class="vendor"><div class="v-head"><span class="v-name">Claude</span><span class="v-meta">{meta}</span></div>{rows}</div>"#
        ));
    }

    // 4. AUTRES (GLM & Cursor)
    let other_subs: Vec<_> = report
        .subscriptions
        .iter()
        .filter(|s| matches!(s.engine.as_str(), "glm" | "cursor"))
        .collect();
    if !other_subs.is_empty() {
        let mut rows = String::new();
        for sub in &other_subs {
            let chips = render_html_chips(sub);
            let (st_cls, st_txt) = if sub.logged_in == Some(true) {
                ("ok", "Connecté")
            } else if sub.logged_in == Some(false) {
                ("warn", "Non connecté")
            } else {
                ("muted", sub.source_label.as_str())
            };
            rows.push_str(&format!(
                r#"<div class="row"><div class="who"><div><span class="email">{}</span></div><div class="chips">{chips}</div></div><div class="{st_cls}">{}</div><div class="resets muted">—</div></div>"#,
                html_esc(&sub.account_label),
                html_esc(st_txt)
            ));
        }
        sections.push_str(&format!(
            r#"<div class="vendor"><div class="v-head"><span class="v-name">Autres</span></div>{rows}</div>"#
        ));
    }

    // 5. MACHINES
    if !report.machines.is_empty() {
        let mut tbody = String::new();
        for m in &report.machines {
            let row_cls = if m.online { "" } else { r#" class="off""# };
            tbody.push_str(&format!(
                r#"<tr{row_cls}><td class="m">{}</td>{}{}{}{}</tr>"#,
                html_esc(&m.machine_id),
                render_html_machine_cell(m.codex.as_ref()),
                render_html_machine_cell(m.claude.as_ref()),
                render_html_machine_cell(m.antigravity.as_ref()),
                render_html_machine_cell(m.cursor.as_ref()),
            ));
        }
        sections.push_str(&format!(
            r#"<div class="vendor"><div class="v-head"><span class="v-name">Machines</span></div><table><thead><tr><th>Machine</th><th>Codex</th><th>Claude</th><th>Antigravity</th><th>Cursor</th></tr></thead><tbody>{tbody}</tbody></table></div>"#
        ));
    }

    if sections.is_empty() {
        sections = r#"<div class="vendor"><div class="muted">Aucun abonnement trouvé pour ce filtre.</div></div>"#.to_string();
    }

    format!(
        r#"<!doctype html>
<html lang="fr">
<head>
<meta charset="utf-8" />
<style>
:root {{ color-scheme: light dark; }}
* {{ box-sizing: border-box; }}
body {{
  margin: 0;
  font-family: var(--font-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
  color: var(--foreground, #e5e7eb);
  font-size: 12.5px;
  line-height: 1.35;
}}
.wrap {{ display: flex; flex-direction: column; gap: 10px; }}
.vendor {{
  background: var(--card, rgba(127,127,127,0.07));
  border: 1px solid var(--border, rgba(127,127,127,0.22));
  border-radius: var(--radius, 10px);
  padding: 10px 14px;
}}
.vendor:first-child .v-head {{ padding-right: 28px; }}
.v-head {{
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  gap: 8px;
  padding-bottom: 7px;
  border-bottom: 1px solid var(--border, rgba(127,127,127,0.18));
}}
.v-name {{ font-size: 13px; font-weight: 600; }}
.v-meta {{ font-size: 11.5px; color: var(--muted-foreground, var(--muted, #9ca3af)); }}
.row {{
  display: grid;
  grid-template-columns: minmax(175px, 1.05fr) minmax(240px, 1.65fr) minmax(95px, 0.55fr);
  gap: 12px;
  align-items: center;
  padding: 8px 0;
  border-bottom: 1px solid var(--border, rgba(127,127,127,0.12));
}}
.row:last-child {{ border-bottom: none; padding-bottom: 2px; }}
@media (max-width: 600px) {{
  .row {{ grid-template-columns: 1fr; gap: 6px; }}
}}
.who {{ display: flex; flex-direction: column; gap: 3px; min-width: 0; }}
.email {{ font-weight: 600; font-size: 12.5px; word-break: break-word; }}
.plan {{
  font-size: 10px;
  font-weight: 600;
  text-transform: uppercase;
  padding: 0 5px;
  border-radius: 4px;
  background: var(--secondary, rgba(127,127,127,0.2));
  margin-left: 5px;
}}
.chips {{ display: flex; gap: 4px; flex-wrap: wrap; }}
.chip {{
  font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 10px;
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--secondary, rgba(127,127,127,0.15));
  color: var(--muted-foreground, var(--muted, #9ca3af));
}}
.gauges-2 {{ display: grid; grid-template-columns: 1fr 1fr; gap: 8px 12px; }}
.gauge {{ display: flex; flex-direction: column; gap: 4px; }}
.g-top {{ display: flex; justify-content: space-between; align-items: baseline; gap: 6px; font-size: 11.5px; }}
.g-sub {{ display: flex; justify-content: space-between; font-size: 10.5px; color: var(--muted-foreground, var(--muted, #9ca3af)); }}
.track {{ height: 5px; border-radius: 999px; background: var(--secondary, rgba(127,127,127,0.22)); overflow: hidden; }}
.fill {{ height: 100%; border-radius: 999px; }}
.fill.ok {{ background: var(--success, #22c55e); }}
.fill.warn {{ background: var(--warning, #f59e0b); }}
.fill.danger {{ background: var(--destructive, #ef4444); }}
.fill.neutral {{ background: color-mix(in srgb, var(--info, #3b82f6) 55%, transparent); }}
.ok {{ color: var(--success, #22c55e); font-weight: 600; }}
.warn {{ color: var(--warning, #f59e0b); font-weight: 600; }}
.danger {{ color: var(--destructive, #ef4444); font-weight: 600; }}
.muted {{ color: var(--muted-foreground, var(--muted, #9ca3af)); }}
.nw {{ white-space: nowrap; }}
.resets {{ font-size: 11.5px; text-align: right; }}
.resets .r-sub {{ font-size: 10px; color: var(--muted-foreground, var(--muted, #9ca3af)); }}
table {{ width: 100%; border-collapse: collapse; font-size: 11.5px; }}
th {{
  text-align: left;
  font-size: 10.5px;
  font-weight: 600;
  color: var(--muted-foreground, var(--muted, #9ca3af));
  padding: 4px 6px 6px;
  border-bottom: 1px solid var(--border, rgba(127,127,127,0.2));
}}
td {{
  padding: 6px 6px;
  border-bottom: 1px solid var(--border, rgba(127,127,127,0.1));
  vertical-align: top;
}}
tr:last-child td {{ border-bottom: none; }}
.m {{ font-family: var(--font-mono, monospace); font-weight: 600; white-space: nowrap; }}
.cell {{ display: flex; flex-direction: column; gap: 2px; }}
.c-line {{ display: flex; align-items: center; gap: 5px; }}
.dot {{ width: 6px; height: 6px; border-radius: 999px; flex-shrink: 0; }}
.dot.ok {{ background: var(--success, #22c55e); }}
.dot.warn {{ background: var(--warning, #f59e0b); }}
.dot.danger {{ background: var(--destructive, #ef4444); }}
.dot.muted {{ background: var(--muted-foreground, #6b7280); }}
.c-sub {{ padding-left: 11px; font-size: 10.5px; color: var(--muted-foreground, var(--muted, #9ca3af)); }}
.off {{ opacity: 0.55; }}
</style>
</head>
<body>
<div class="wrap">{sections}</div>
</body>
</html>"#
    )
}

/// Point d'entrée CLI `bridget usage [provider|alias] [--refresh] [--json] [--html]`.
pub(crate) fn run_cli(args: &[String]) {
    let mut provider: Option<String> = None;
    let mut refresh = false;
    let mut cached = false;
    let mut as_json = false;
    let mut as_html = false;
    let mut merge_stdin = false;

    for arg in args {
        match arg.as_str() {
            "-h" | "--help" => {
                println!(
                    "bridget usage [fournisseur] [--refresh|--cached] [--json] [--html]\n  fournisseur : claude/anthropic | codex/openai | antigravity/agy/google | cursor | all\n  --refresh   : relance les sondes gratuites (Codex + Antigravity, 0 jeton LLM) sans attendre le TTL de 5 min\n  --cached    : lecture instantanee du cache maitre/local sans sonde synchrone ni SSH\n  --json      : sortie JSON structurée\n  --html      : sortie HTML autonome avec jauges de quotas restants"
                );
                return;
            }
            "--refresh" => refresh = true,
            "--cached" => cached = true,
            "--json" => as_json = true,
            "--html" => as_html = true,
            "--merge-stdin" => merge_stdin = true,
            other if other.starts_with('-') => {
                eprintln!("option inconnue pour bridget usage : {other}");
                crate::cli_table::exit(2);
            }
            other => {
                if provider.is_some() {
                    eprintln!("un seul filtre fournisseur attendu (reçu '{other}')");
                    crate::cli_table::exit(2);
                }
                provider = Some(other.to_string());
            }
        }
    }

    if merge_stdin {
        use std::io::Read as _;
        const MAX_MERGE_BYTES: usize = 2 * 1024 * 1024;
        let mut buf = Vec::new();
        let read_res = std::io::stdin()
            .take((MAX_MERGE_BYTES + 1) as u64)
            .read_to_end(&mut buf);
        if let Err(e) = read_res {
            eprintln!("lecture stdin impossible : {e}");
            crate::cli_table::exit(1);
        }
        if buf.len() > MAX_MERGE_BYTES {
            eprintln!("charge usage-quotas trop volumineuse (> 2 Mio)");
            crate::cli_table::exit(1);
        }
        let incoming: UsageCacheFile = match serde_json::from_slice(&buf) {
            Ok(v) => v,
            Err(e) => {
                eprintln!("JSON usage-quotas invalide : {e}");
                crate::cli_table::exit(1);
            }
        };
        let path = match cache_path() {
            Ok(p) => p,
            Err(e) => {
                eprintln!("chemin cache usage-quotas indisponible : {e}");
                crate::cli_table::exit(1);
            }
        };
        let local = crate::accounts_connect::local_machine_name();
        match merge_remote_entries_into_cache_file(&path, &incoming, &local) {
            Ok(merged) => {
                println!("{}", serde_json::json!({"status": "ok", "merged": merged}));
                return;
            }
            Err(e) => {
                eprintln!("fusion usage-quotas impossible : {e}");
                crate::cli_table::exit(1);
            }
        }
    }

    let report_res = if cached && !refresh {
        collect_usage_cached(provider.as_deref(), None)
    } else {
        collect_usage(provider.as_deref(), refresh, None)
    };
    match report_res {
        Ok(report) => {
            if as_json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&report).unwrap_or_default()
                );
            } else if as_html {
                println!("{}", render_html(&report));
            } else {
                println!("{}", render_terminal(&report));
            }
        }
        Err(e) => {
            eprintln!("erreur bridget usage : {e}");
            crate::cli_table::exit(1);
        }
    }
}

/// Point d'entrée JSON pour la console web (`/api/usage` et `/api/usage/refresh`).
pub(crate) fn usage_api_payload(
    provider: Option<&str>,
    refresh: bool,
    registry_override: Option<&Path>,
) -> Result<Value, String> {
    usage_api_payload_targeted(provider, None, refresh, registry_override)
}

pub(crate) fn usage_api_payload_targeted(
    provider: Option<&str>,
    subscription_id: Option<&str>,
    refresh: bool,
    registry_override: Option<&Path>,
) -> Result<Value, String> {
    let report = collect_usage_targeted(provider, subscription_id, refresh, registry_override)?;
    let pts = history_path()
        .map(|p| load_history(&p, report.generated_at))
        .unwrap_or_default();
    let trajectories = build_trajectories(&report.subscriptions, &pts, report.generated_at);
    let mut val = serde_json::to_value(report).map_err(|e| format!("sérialisation usage : {e}"))?;
    if let Some(obj) = val.as_object_mut() {
        obj.insert(
            "trajectories".to_string(),
            serde_json::to_value(trajectories)
                .map_err(|e| format!("sérialisation trajectories : {e}"))?,
        );
    }
    Ok(val)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn spec484_auth_only_worker_entry_brings_email_and_follows_account_switch() {
        // Maître : faits passifs de sessions, sans email.
        let mut master = CachedQuotaEntry {
            engine: "claude".into(),
            machine_id: "laptop".into(),
            observed_at: 500,
            ..Default::default()
        };
        // Worker : vérification de connexion seule (aucune fenêtre de quota).
        let mut probe = CachedQuotaEntry {
            engine: "claude".into(),
            machine_id: "laptop".into(),
            account_email: Some("a@example.org".into()),
            logged_in: Some(true),
            auth_checked_at: Some(1000),
            observed_at: 0,
            ..Default::default()
        };
        assert!(merge_cached_entry(&mut master, &probe));
        assert_eq!(master.account_email.as_deref(), Some("a@example.org"));
        assert_eq!(
            master.observed_at, 500,
            "les quotas du maître restent intacts"
        );
        assert!(
            !merge_cached_entry(&mut master, &probe),
            "même vérification : aucune réécriture"
        );
        probe.account_email = Some("b@example.org".into());
        probe.auth_checked_at = Some(2000);
        assert!(merge_cached_entry(&mut master, &probe));
        assert_eq!(master.account_email.as_deref(), Some("b@example.org"));
    }

    #[test]
    fn older_reading_of_another_account_never_blocks_the_current_one() {
        // 23/12 : compte rechargé, refusé avec la date de retour du précédent.
        let entry = |email: &str, id: &str, window: &str, used: u8, at: i64| CachedQuotaEntry {
            engine: "codex".into(),
            machine_id: "laptop".into(),
            account_email: Some(email.into()),
            account_id: Some(id.into()),
            logged_in: Some(true),
            observed_at: at,
            windows: BTreeMap::from([(
                window.to_string(),
                CachedWindow {
                    window: window.into(),
                    pool: None,
                    used_percent: Some(used),
                    resets_at: Some(900_000),
                    status: if used == 100 { "rejected" } else { "available" }.into(),
                    observed_at: at,
                    own_used_percent: None,
                },
            )]),
            ..Default::default()
        };
        let old = entry("a@example.org", "id-a", "primary/10080m", 100, 1_000);
        let mut current = entry("b@example.org", "id-b", "secondary/10080m", 0, 2_000);
        assert!(!merge_cached_entry(&mut current, &old));
        assert_eq!(
            current.windows.keys().collect::<Vec<_>>(),
            ["secondary/10080m"]
        );
        // Même compte : un relevé plus ancien complète toujours les fenêtres.
        let same = entry("b@example.org", "id-b", "primary/300m", 10, 1_500);
        assert!(merge_cached_entry(&mut current, &same));
        assert_eq!(current.windows.len(), 2);
        // Le changement de compte dans l'autre sens remplace tout.
        let mut previous = old.clone();
        assert!(merge_cached_entry(&mut previous, &current));
        assert_eq!(previous.account_email.as_deref(), Some("b@example.org"));
        assert!(!previous.windows.contains_key("primary/10080m"));
    }

    #[test]
    fn only_a_silent_machine_is_announced_offline() {
        let mut online = BTreeMap::from([
            ("probed".to_string(), true),
            ("refused-probe".to_string(), false),
            ("silent".to_string(), false),
        ]);
        confirm_offline_machines(&mut online, |machine| {
            assert_ne!(machine, "probed", "déjà prouvée : aucune question de plus");
            machine == "refused-probe"
        });
        assert!(online["probed"] && online["refused-probe"] && !online["silent"]);
    }

    #[test]
    fn spec342_provider_aliases_normalize_cleanly() {
        assert_eq!(
            normalize_provider_alias("anthropic").unwrap(),
            Some("claude")
        );
        assert_eq!(normalize_provider_alias("Claude").unwrap(), Some("claude"));
        assert_eq!(normalize_provider_alias("openai").unwrap(), Some("codex"));
        assert_eq!(normalize_provider_alias("CODEX").unwrap(), Some("codex"));
        assert_eq!(
            normalize_provider_alias("agy").unwrap(),
            Some("antigravity")
        );
        assert_eq!(
            normalize_provider_alias("google").unwrap(),
            Some("antigravity")
        );
        assert_eq!(
            normalize_provider_alias("cursor-agent").unwrap(),
            Some("cursor")
        );
        assert_eq!(normalize_provider_alias("all").unwrap(), None);
        assert!(normalize_provider_alias("inexistant").is_err());
    }

    #[test]
    fn antigravity_probe_refusal_success_and_offline() {
        let refused = parse_antigravity_probe_output(
            "{\"status\":\"ERROR\",\"response\":\"Eligibility check failed: Verify your account to continue.\"}\n__BRIDGET_AGY_ACC_START__\ncompte-b@example.com\n__BRIDGET_AGY_ACC_END__\n__BRIDGET_AGY_RC__1\n",
            100,
        )
        .unwrap();
        assert!(refused.windows.is_empty());
        assert!(refused.account_fingerprint.is_none());
        assert_eq!(
            refused.account_email.as_deref(),
            Some("compte-b@example.com")
        );
        assert!(
            refused
                .account_error
                .unwrap()
                .contains("Verify your account")
        );

        let ok = parse_antigravity_probe_output(
            "{\"status\":\"SUCCESS\",\"command\":{\"data\":{\"groups\":[{\"name\":\"Gemini Models\",\"buckets\":[{\"id\":\"gemini-weekly\",\"remaining_fraction\":0.98,\"reset_time\":\"2026-12-05T19:00:58Z\"}]}]}}}\n__BRIDGET_AGY_ACC_START__\ncompte-b@example.com\n__BRIDGET_AGY_ACC_END__\n__BRIDGET_AGY_RC__0\n",
            100,
        )
        .unwrap();
        assert_eq!(ok.windows.len(), 1);
        assert!(ok.account_error.is_none());
        assert_eq!(ok.account_email.as_deref(), Some("compte-b@example.com"));

        let empty = parse_antigravity_probe_output(
            "\n__BRIDGET_AGY_ACC_START__\n\n__BRIDGET_AGY_ACC_END__\n__BRIDGET_AGY_RC__127\nagy: not found",
            100,
        )
        .err()
        .unwrap();
        assert!(empty.contains("127") && empty.contains("not found"));
        assert!(parse_antigravity_probe_output("", 100).is_err());
    }

    #[test]
    fn spec345_parse_antigravity_usage_json_and_iso8601_utc() {
        let now = parse_iso8601_utc("2026-11-24T14:48:25Z").unwrap();
        assert_eq!(parse_iso8601_utc("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(
            parse_iso8601_utc("2026-11-30T20:03:03Z"),
            Some(1_796_068_983)
        );

        let payload = json!({
            "status": "SUCCESS",
            "num_turns": 0,
            "usage": { "total_tokens": 0 },
            "command": {
                "name": "usage",
                "data": {
                    "groups": [
                        {
                            "name": "Gemini Models",
                            "buckets": [
                                {"id": "gemini-weekly", "window": "weekly", "remaining_fraction": 0.8434, "reset_time": "2026-11-30T20:03:03Z"},
                                {"id": "gemini-5h", "window": "5h", "remaining_fraction": 0.8302, "reset_time": "2026-11-24T16:03:03Z"}
                            ]
                        },
                        {
                            "name": "Claude and GPT models",
                            "buckets": [
                                {"id": "3p-weekly", "window": "weekly", "remaining_fraction": 0.4555, "reset_time": "2026-11-28T13:39:43Z"},
                                {"id": "3p-5h", "window": "5h", "remaining_fraction": 1.0, "reset_time": "2026-11-24T19:48:25Z"}
                            ]
                        }
                    ]
                }
            }
        });
        let parsed = parse_antigravity_usage_response(&payload, now).unwrap();
        assert!(parsed.account_fingerprint.is_some());
        assert_eq!(parsed.windows.len(), 4);

        let mut map = BTreeMap::new();
        for w in parsed.windows {
            map.insert(w.window.clone(), w);
        }
        let (mat, any_live) = materialize_windows(&map, now);
        assert!(any_live);
        assert_eq!(mat.len(), 4);
        let gem_w = mat.iter().find(|w| w.window == "gemini-weekly").unwrap();
        assert_eq!(gem_w.remaining_percent, Some(84));
        assert_eq!(gem_w.label, "Gemini · 7j");
        let tp_w = mat.iter().find(|w| w.window == "3p-weekly").unwrap();
        assert_eq!(tp_w.remaining_percent, Some(46));
        assert_eq!(tp_w.label, "Claude/GPT · 7j");
    }

    #[test]
    fn spec342_parse_codex_rate_limits_dedup_by_account_and_render_compact_html() {
        let now = 1_795_500_000;
        let payload = json!({
            "id": 2,
            "result": {
                "accountId": "82ae4828-611c-4a88-9020-dac5ee4a001c",
                "rateLimitResetCredits": {
                    "availableCount": 2,
                    "credits": [
                        { "expiresAt": "2026-11-30T20:03:03Z" },
                        { "expiresAt": 1_796_500_000 }
                    ]
                },
                "rateLimits": {
                    "planType": "pro",
                    "primary": {
                        "usedPercent": 44,
                        "windowDurationMins": 10080,
                        "resetsAt": now + 3600 * 48
                    },
                    "secondary": {
                        "usedPercent": 15,
                        "windowDurationMins": 300,
                        "resetsAt": now + 7200
                    },
                    "credits": {
                        "hasCredits": false,
                        "unlimited": false,
                        "balance": "0"
                    },
                    "spendControlReached": false
                }
            }
        });
        let acc_payload = json!({
            "id": 3,
            "result": {
                "account": {
                    "type": "chatgpt",
                    "email": "compte-e@example.com",
                    "planType": "pro"
                }
            }
        });
        let (acc_email, acc_plan) = parse_codex_account_read_response(&acc_payload);
        assert_eq!(acc_email.as_deref(), Some("compte-e@example.com"));
        assert_eq!(acc_plan.as_deref(), Some("Pro"));

        let pr = parse_codex_rate_limits_response(&payload, now).unwrap();
        assert_eq!(
            pr.account_id.as_deref(),
            Some("82ae4828-611c-4a88-9020-dac5ee4a001c")
        );
        assert_eq!(pr.manual_resets_available, Some(2));
        assert_eq!(pr.manual_reset_expirations.len(), 2);
        assert_eq!(pr.plan_type.as_deref(), Some("Pro"));
        assert_eq!(pr.windows.len(), 2);

        let mut map = BTreeMap::new();
        for w in pr.windows {
            map.insert(w.window.clone(), w);
        }
        let (mat, any_live) = materialize_windows(&map, now);
        assert!(any_live);

        let raw_subs = vec![
            SubscriptionQuota {
                id: "codex:cartae:default".into(),
                engine: "codex".into(),
                provider_label: provider_display_name("codex").into(),
                account_label: "compte-e@example.com".into(),
                account_email: acc_email.clone(),
                logged_in: Some(true),
                machine_id: "cartae".into(),
                machines: vec!["cartae".into()],
                account_id: pr.account_id.clone(),
                connection_ids: vec!["codex-cartae-normal".into()],
                plan_type: pr.plan_type.clone(),
                source_state: "live_probe".into(),
                source_label: "Sonde Codex (0 jeton)".into(),
                windows: mat.clone(),
                credits_balance: pr.credits_balance.clone(),
                credits_unlimited: pr.credits_unlimited,
                manual_resets_available: pr.manual_resets_available,
                manual_reset_expirations: pr.manual_reset_expirations.clone(),
                observed_at: Some(now - 20),
                detail: None,
            },
            SubscriptionQuota {
                id: "codex:monordinateur:default".into(),
                engine: "codex".into(),
                provider_label: provider_display_name("codex").into(),
                account_label: "compte-e@example.com".into(),
                account_email: acc_email,
                logged_in: Some(true),
                machine_id: "monordinateur".into(),
                machines: vec!["monordinateur".into()],
                account_id: pr.account_id,
                connection_ids: vec!["codex-mac-normal".into()],
                plan_type: pr.plan_type,
                source_state: "live_probe".into(),
                source_label: "Sonde Codex (0 jeton)".into(),
                windows: mat,
                credits_balance: pr.credits_balance,
                credits_unlimited: pr.credits_unlimited,
                manual_resets_available: pr.manual_resets_available,
                manual_reset_expirations: pr.manual_reset_expirations,
                observed_at: Some(now - 5),
                detail: None,
            },
        ];

        let mut online = BTreeMap::new();
        online.insert("monordinateur".to_string(), true);
        online.insert("cartae".to_string(), true);
        let machine_rows = build_machine_matrix(
            "monordinateur",
            &["monordinateur".into(), "cartae".into()],
            &raw_subs,
            &online,
        );
        assert_eq!(machine_rows.len(), 2);
        assert_eq!(machine_rows[0].machine_id, "monordinateur");

        let deduped = deduplicate_shared_accounts(raw_subs, "monordinateur");
        assert_eq!(deduped.len(), 1);
        assert_eq!(deduped[0].account_label, "compte-e@example.com");
        assert_eq!(deduped[0].machines, vec!["monordinateur", "cartae"]);

        let totals = build_provider_totals(&deduped);
        assert_eq!(totals.len(), 1);
        assert_eq!(totals[0].remaining_sum, 56);
        assert_eq!(totals[0].capacity_max, 100);

        let report = UsageReport {
            generated_at: now,
            cache_ttl_secs: USAGE_CACHE_TTL_SECS,
            provider_filter: None,
            provider_totals: totals,
            alerts: build_low_quota_alerts(&deduped),
            subscriptions: deduped,
            machines: machine_rows,
            arbitrage: vec![],
            headroom: None,
            summary: UsageSummary {
                total_subscriptions: 1,
                with_live_quota: 1,
                not_exposed: 0,
                exhausted: 0,
                low_quota_alerts: 0,
            },
        };
        let html = render_html(&report);
        assert!(html.contains("compte-e@example.com"));
        assert!(html.contains("<strong>2</strong> recharges en réserve"));
        assert!(html.contains("jusqu’au 30 nov.") || html.contains("expire dans"));
        assert!(html.contains("56 %"));
        assert!(html.contains("padding-right: 28px"));
        assert!(html.contains("Machines"));
        assert!(!html.contains("0 jeton LLM"));
    }

    #[test]
    fn spec349_claude_auth_dedup_glm_separation_and_agy_email() {
        let auth_ok = parse_claude_auth_status_response(&json!({
            "loggedIn": true,
            "email": "compte-b@example.com",
            "planTier": "max_20x",
            "subscriptionType": "max"
        }))
        .unwrap();
        assert!(auth_ok.logged_in);
        assert_eq!(
            auth_ok.account_email.as_deref(),
            Some("compte-b@example.com")
        );
        assert_eq!(auth_ok.plan_type.as_deref(), Some("Ultra"));

        let auth_no = parse_claude_auth_status_response(&json!({ "loggedIn": false })).unwrap();
        assert!(!auth_no.logged_in);
        assert!(parse_cursor_list_models_logged_in(
            "auto\nclaude-4-sonnet\n"
        ));
        assert!(!parse_cursor_list_models_logged_in(
            "Authentication required. Please run agent login."
        ));

        let now = 1_795_500_000;
        let raw = vec![
            SubscriptionQuota {
                id: "claude:cartae:default".into(),
                engine: "claude".into(),
                provider_label: "Claude".into(),
                account_label: "compte-b@example.com".into(),
                account_email: Some("compte-b@example.com".into()),
                logged_in: Some(true),
                machine_id: "cartae".into(),
                machines: vec!["cartae".into()],
                account_id: None,
                connection_ids: vec!["claude-cartae".into()],
                plan_type: Some("Max 20x".into()),
                source_state: "observed".into(),
                source_label: "Observé passivement".into(),
                windows: vec![QuotaWindow {
                    window: "seven_day".into(),
                    label: "7j".into(),
                    pool: None,
                    used_percent: None,
                    remaining_percent: None,
                    resets_at: Some(now + 3600 * 100),
                    status: "allowed".into(),
                    delta_1h: None,
                    own_used_percent: None,
                    observed_at: Some(now - 60),
                }],
                credits_balance: None,
                credits_unlimited: false,
                manual_resets_available: None,
                manual_reset_expirations: Vec::new(),
                observed_at: Some(now - 60),
                detail: None,
            },
            SubscriptionQuota {
                id: "claude:ksstore:default".into(),
                engine: "claude".into(),
                provider_label: "Claude".into(),
                account_label: "compte-b@example.com".into(),
                account_email: Some("compte-b@example.com".into()),
                logged_in: Some(true),
                machine_id: "ksstore".into(),
                machines: vec!["ksstore".into()],
                account_id: None,
                connection_ids: vec!["claude-ksstore".into()],
                plan_type: Some("Max 20x".into()),
                source_state: "connected_no_quota".into(),
                source_label: "Connecté".into(),
                windows: vec![],
                credits_balance: None,
                credits_unlimited: false,
                manual_resets_available: None,
                manual_reset_expirations: Vec::new(),
                observed_at: None,
                detail: None,
            },
            SubscriptionQuota {
                id: "claude:monordinateur:default".into(),
                engine: "claude".into(),
                provider_label: "Claude".into(),
                account_label: "Claude · monordinateur".into(),
                account_email: None,
                logged_in: Some(false),
                machine_id: "monordinateur".into(),
                machines: vec!["monordinateur".into()],
                account_id: None,
                connection_ids: vec!["claude-mac".into()],
                plan_type: None,
                source_state: "disconnected".into(),
                source_label: "Non connecté".into(),
                windows: vec![],
                credits_balance: None,
                credits_unlimited: false,
                manual_resets_available: None,
                manual_reset_expirations: Vec::new(),
                observed_at: None,
                detail: None,
            },
            SubscriptionQuota {
                id: "glm:monordinateur:~/.claude-glm".into(),
                engine: "glm".into(),
                provider_label: "GLM (gclaude)".into(),
                account_label: "GLM (gclaude)".into(),
                account_email: None,
                logged_in: Some(true),
                machine_id: "monordinateur".into(),
                machines: vec!["monordinateur".into()],
                account_id: None,
                connection_ids: vec!["glm-mac".into()],
                plan_type: None,
                source_state: "connected_no_quota".into(),
                source_label: "Connecté".into(),
                windows: vec![],
                credits_balance: None,
                credits_unlimited: false,
                manual_resets_available: None,
                manual_reset_expirations: Vec::new(),
                observed_at: Some(now),
                detail: None,
            },
        ];
        let mut online = BTreeMap::new();
        online.insert("monordinateur".to_string(), true);
        online.insert("cartae".to_string(), true);
        online.insert("ksstore".to_string(), true);
        let matrix = build_machine_matrix("monordinateur", &[], &raw, &online);
        let mac_row = matrix
            .iter()
            .find(|r| r.machine_id == "monordinateur")
            .unwrap();
        let mac_claude = mac_row.claude.as_ref().unwrap();
        assert_eq!(mac_claude.status, "disconnected");
        assert_eq!(mac_claude.extra.as_deref(), Some("+ GLM"));

        let deduped = deduplicate_shared_accounts(raw, "monordinateur");
        let active_claude = vendor_visible_subs(&deduped, "claude");
        assert_eq!(active_claude.len(), 1);
        assert_eq!(active_claude[0].account_label, "compte-b@example.com");
        assert_eq!(active_claude[0].machines, vec!["cartae", "ksstore"]);
        assert_eq!(active_claude[0].windows.len(), 1);

        // Antigravity : propagation de l'email connu via l'empreinte hebdomadaire commune
        // même si certains serveurs n'ont pas ~/.gemini/google_accounts.json.
        let mut agy_raw = vec![
            SubscriptionQuota {
                id: "antigravity:monordinateur:default".into(),
                engine: "antigravity".into(),
                provider_label: "Antigravity".into(),
                account_label: "compte-a@example.com".into(),
                account_email: Some("compte-a@example.com".into()),
                logged_in: Some(true),
                machine_id: "monordinateur".into(),
                machines: vec!["monordinateur".into()],
                account_id: Some("agy:3p-weekly:100|gemini-weekly:200".into()),
                connection_ids: vec!["agy-mac".into()],
                plan_type: None,
                source_state: "live_probe".into(),
                source_label: "Sonde agy /usage".into(),
                windows: vec![],
                credits_balance: None,
                credits_unlimited: false,
                manual_resets_available: None,
                manual_reset_expirations: Vec::new(),
                observed_at: Some(now),
                detail: None,
            },
            SubscriptionQuota {
                id: "antigravity:ksstore:default".into(),
                engine: "antigravity".into(),
                provider_label: "Antigravity".into(),
                account_label: "Antigravity · ksstore".into(),
                account_email: None,
                logged_in: Some(true),
                machine_id: "ksstore".into(),
                machines: vec!["ksstore".into()],
                account_id: Some("agy:3p-weekly:100|gemini-weekly:200".into()),
                connection_ids: vec!["agy-ksstore".into()],
                plan_type: None,
                source_state: "live_probe".into(),
                source_label: "Sonde agy /usage".into(),
                windows: vec![],
                credits_balance: None,
                credits_unlimited: false,
                manual_resets_available: None,
                manual_reset_expirations: Vec::new(),
                observed_at: Some(now),
                detail: None,
            },
        ];
        propagate_known_emails_by_account_id(&mut agy_raw);
        let agy_matrix = build_machine_matrix("monordinateur", &[], &agy_raw, &online);
        let ks_agy = agy_matrix
            .iter()
            .find(|r| r.machine_id == "ksstore")
            .unwrap()
            .antigravity
            .as_ref()
            .unwrap();
        assert_eq!(ks_agy.account.as_deref(), Some("compte-a@example.com"));
        let agy_dedup = deduplicate_shared_accounts(agy_raw, "monordinateur");
        assert_eq!(agy_dedup.len(), 1);
        assert_eq!(agy_dedup[0].account_label, "compte-a@example.com");
        assert_eq!(agy_dedup[0].machines, vec!["monordinateur", "ksstore"]);
    }

    #[test]
    fn spec342_expired_window_is_marked_reset_elapsed_never_stale_percent() {
        let now = 1_795_500_000;
        let mut map = BTreeMap::new();
        map.insert(
            "five_hour".to_string(),
            CachedWindow {
                window: "five_hour".to_string(),
                pool: None,
                used_percent: Some(92),
                resets_at: Some(now - 60),
                status: "allowed".to_string(),
                observed_at: now - 3600,
                own_used_percent: None,
            },
        );
        let (mat, any_live) = materialize_windows(&map, now);
        assert!(!any_live);
        assert_eq!(mat.len(), 1);
        assert_eq!(mat[0].status, "reset_elapsed");
        assert_eq!(mat[0].remaining_percent, None);
    }

    #[test]
    fn spec344_allowed_without_percent_never_fakes_100_percent_and_drops_unknown() {
        let now = 1_795_500_000;
        let mut map = BTreeMap::new();
        map.insert(
            "seven_day".to_string(),
            CachedWindow {
                window: "seven_day".to_string(),
                pool: None,
                used_percent: None,
                resets_at: Some(now + 3600 * 24),
                status: "allowed".to_string(),
                observed_at: now - 120,
                own_used_percent: None,
            },
        );
        map.insert(
            "unknown".to_string(),
            CachedWindow {
                window: "unknown".to_string(),
                pool: None,
                used_percent: None,
                resets_at: None,
                status: "allowed".to_string(),
                observed_at: now - 120,
                own_used_percent: None,
            },
        );
        let (mat, any_live) = materialize_windows(&map, now);
        assert!(any_live);
        assert_eq!(mat.len(), 1);
        assert_eq!(mat[0].label, "7j");
        assert_eq!(mat[0].remaining_percent, None);

        let report = UsageReport {
            generated_at: now,
            cache_ttl_secs: USAGE_CACHE_TTL_SECS,
            provider_filter: None,
            provider_totals: vec![],
            alerts: vec![],
            subscriptions: vec![SubscriptionQuota {
                id: "claude:cartae:default".into(),
                engine: "claude".into(),
                provider_label: provider_display_name("claude").into(),
                account_label: "compte-b@example.com".into(),
                account_email: Some("compte-b@example.com".into()),
                logged_in: Some(true),
                machine_id: "cartae".into(),
                machines: vec!["cartae".into()],
                account_id: None,
                connection_ids: vec!["claude-cartae".into()],
                plan_type: Some("Max 20x".into()),
                source_state: "observed".into(),
                source_label: "Observé passivement".into(),
                windows: mat,
                credits_balance: None,
                credits_unlimited: false,
                manual_resets_available: None,
                manual_reset_expirations: Vec::new(),
                observed_at: Some(now - 120),
                detail: None,
            }],
            machines: vec![],
            arbitrage: vec![],
            headroom: None,
            summary: UsageSummary {
                total_subscriptions: 1,
                with_live_quota: 1,
                not_exposed: 0,
                exhausted: 0,
                low_quota_alerts: 0,
            },
        };
        let html = render_html(&report);
        assert!(html.contains("Disponible"));
        assert!(!html.contains("100 %</span>"));
        assert!(!html.contains("unknown"));
    }

    #[test]
    fn claude_oauth_profile_never_borrows_default_credentials() {
        let root = std::env::temp_dir().join(format!(
            "bridget-claude-oauth-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let scoped = root.join("compte-separe");
        let primary = root.join("compte-principal");
        fs::create_dir_all(&scoped).unwrap();
        fs::create_dir_all(&primary).unwrap();
        fs::write(
            primary.join(".credentials.json"),
            r#"{"claudeAiOauth":{"accessToken":"essai-principal"}}"#,
        )
        .unwrap();

        let unreachable_keychain = || panic!("le trousseau principal ne doit pas être lu");
        assert_eq!(
            read_claude_oauth_token(Some(&scoped), Some(&primary), unreachable_keychain),
            None
        );
        fs::write(scoped.join(".credentials.json"), r#"{"claudeAiOauth":{}}"#).unwrap();
        assert_eq!(
            read_claude_oauth_token(Some(&scoped), Some(&primary), unreachable_keychain),
            None
        );
        fs::write(
            scoped.join(".credentials.json"),
            r#"{"claudeAiOauth":{"accessToken":"essai-separe"}}"#,
        )
        .unwrap();
        assert_eq!(
            read_claude_oauth_token(Some(&scoped), Some(&primary), unreachable_keychain).as_deref(),
            Some("essai-separe")
        );
        assert_eq!(
            read_claude_oauth_token(None, Some(&primary), unreachable_keychain).as_deref(),
            Some("essai-principal")
        );
        assert_eq!(
            read_claude_oauth_token(Some(&primary), None, unreachable_keychain).as_deref(),
            Some("essai-principal")
        );
        assert_eq!(
            read_claude_oauth_token(None, None, || Some("essai-trousseau".into())).as_deref(),
            Some("essai-trousseau")
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn spec351_parse_claude_oauth_usage_and_cedar_ember_resets() {
        let now = parse_iso8601_utc("2026-11-25T07:14:00+00:00").unwrap();
        let payload = json!({
            "five_hour": null,
            "seven_day": {
                "utilization": 4.0,
                "resets_at": "2026-11-30T05:59:59.787228+00:00"
            },
            "cedar_ember": {
                "eligible": true,
                "grants": [
                    {
                        "id": "full-reset-2611",
                        "resets_total": 1,
                        "resets_left": 0,
                        "ends_at": "2026-12-10T22:00:00+00:00",
                        "paused": false
                    },
                    {
                        "id": "launch-2610-fable-6mo",
                        "resets_total": 1,
                        "resets_left": 1,
                        "ends_at": "2027-03-09T07:59:00+00:00",
                        "paused": false
                    }
                ]
            }
        });
        let parsed = parse_claude_oauth_usage_response(&payload, now).unwrap();
        assert_eq!(parsed.manual_resets_available, Some(1));
        assert_eq!(parsed.manual_reset_expirations.len(), 1);
        assert_eq!(
            format_short_date_fr(parsed.manual_reset_expirations[0]),
            "9 mars"
        );

        let mut map = BTreeMap::new();
        for w in parsed.windows {
            map.insert(w.window.clone(), w);
        }
        let (mat, any_live) = materialize_windows(&map, now);
        assert!(any_live);
        let w5 = mat.iter().find(|w| w.label == "5h").unwrap();
        assert_eq!(w5.remaining_percent, Some(100));
        assert_eq!(w5.status, "idle");
        let w7 = mat.iter().find(|w| w.label == "7j").unwrap();
        assert_eq!(w7.remaining_percent, Some(96));

        let subs = vec![SubscriptionQuota {
            id: "claude:account:compte-b@example.com".into(),
            engine: "claude".into(),
            provider_label: "Claude".into(),
            account_label: "compte-b@example.com".into(),
            account_email: Some("compte-b@example.com".into()),
            logged_in: Some(true),
            machine_id: "cartae, ksstore, sysle2".into(),
            machines: vec!["cartae".into(), "ksstore".into(), "sysle2".into()],
            account_id: None,
            connection_ids: vec!["claude-cartae".into()],
            plan_type: Some("Max 20x".into()),
            source_state: "live_probe".into(),
            source_label: "Sonde OAuth Claude (0 jeton)".into(),
            windows: mat,
            credits_balance: None,
            credits_unlimited: false,
            manual_resets_available: parsed.manual_resets_available,
            manual_reset_expirations: parsed.manual_reset_expirations,
            observed_at: Some(now),
            detail: None,
        }];
        let totals = build_provider_totals(&subs);
        assert_eq!(totals.len(), 1);
        assert_eq!(totals[0].remaining_sum, 96);
        assert_eq!(totals[0].capacity_max, 100);

        let report = UsageReport {
            generated_at: now,
            cache_ttl_secs: USAGE_CACHE_TTL_SECS,
            provider_filter: None,
            provider_totals: totals,
            alerts: vec![],
            subscriptions: subs,
            machines: vec![],
            arbitrage: vec![],
            headroom: None,
            summary: UsageSummary {
                total_subscriptions: 1,
                with_live_quota: 1,
                not_exposed: 0,
                exhausted: 0,
                low_quota_alerts: 0,
            },
        };
        let html = render_html(&report);
        assert!(html.contains("96 %"));
        assert!(html.contains("100 %"));
        assert!(html.contains("inactif"));
        assert!(html.contains("<strong>1</strong> recharge en réserve"));
        assert!(html.contains("jusqu’au 9 mars"));
        assert!(!html.contains("non exposé"));
    }

    /// Question de François du 24/12/2026 : recharge utilisée mais invisible, et le mot
    /// « reset » servait à la fois à la réserve et au retour automatique à 100 %.
    #[test]
    fn recharge_en_reserve_et_retour_automatique_ne_se_confondent_pas() {
        let now = 1_798_134_738;
        assert_eq!(
            recharge_deadline_fr(1_798_185_540, now),
            "expire dans 14h 06m"
        );
        assert!(recharge_deadline_fr(1_804_579_140, now).starts_with("jusqu’au 9 mars"));
        assert_eq!(
            format_reset_short_fr(Some(now + 2 * 3600), now, true),
            "nouveau cycle dans 2h 00m"
        );
        assert_eq!(
            recent_recharge_fr(Some(98)).as_deref(),
            Some("remonté de 98 points en 1 h")
        );
        for quiet in [None, Some(-5), Some(0), Some(19)] {
            assert_eq!(recent_recharge_fr(quiet), None);
        }
    }

    #[test]
    fn profil_deconnecte_bloque_meme_si_le_compte_est_connecte_ailleurs() {
        let dir = std::env::temp_dir().join(format!(
            "bridget-usage-logout-{}",
            uuid::Uuid::new_v4().simple()
        ));
        crate::environment::ensure_private_directory(&dir).unwrap();
        let path = dir.join("usage-quotas.json");
        let now = 1_796_890_000_i64;
        let window = |used| {
            BTreeMap::from([(
                "primary/10080m".to_string(),
                CachedWindow {
                    window: "primary/10080m".into(),
                    pool: None,
                    used_percent: Some(used),
                    resets_at: Some(now + 400_000),
                    status: "available".into(),
                    observed_at: now - 60,
                    own_used_percent: None,
                },
            )])
        };
        let mut cache = UsageCacheFile {
            version: 1,
            ..Default::default()
        };
        for (key, machine, conn, logged, windows) in [
            (
                "codex:cartae:default",
                "cartae",
                "codex-cartae-normal",
                false,
                window(100),
            ),
            (
                "codex:ksstore:default",
                "ksstore",
                "codex-ksstore",
                true,
                window(12),
            ),
        ] {
            cache.entries.insert(
                key.into(),
                CachedQuotaEntry {
                    engine: "codex".into(),
                    machine_id: machine.into(),
                    agent_type: "codex".into(),
                    connection_id: Some(conn.into()),
                    account_email: Some("compte@exemple.test".into()),
                    logged_in: Some(logged),
                    observed_at: now - 60,
                    auth_checked_at: Some(now - 30),
                    windows,
                    ..Default::default()
                },
            );
        }
        save_cache_to(&path, &cache).unwrap();
        let cartae =
            routing_quota_from_cache_at(&path, "codex-cartae-normal", "codex", "cartae", None, now)
                .expect("profil cartae connu");
        assert!(
            cartae.launch_blocked,
            "profil sans identifiants : jamais routé"
        );
        let ksstore =
            routing_quota_from_cache_at(&path, "codex-ksstore", "codex", "ksstore", None, now)
                .expect("profil ksstore connu");
        assert!(
            !ksstore.launch_blocked,
            "le même compte reste utilisable ailleurs"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn incident_routing_quota_from_cache_blocks_exhausted_account_and_scores_healthy() {
        let dir = std::env::temp_dir().join(format!(
            "bridget-usage-routing-{}",
            uuid::Uuid::new_v4().simple()
        ));
        crate::environment::ensure_private_directory(&dir).unwrap();
        let path = dir.join("usage-quotas.json");
        let now = 1_795_769_900_i64;
        let mut cache = UsageCacheFile {
            version: 1,
            ..Default::default()
        };
        cache.entries.insert(
            "codex:monordinateur:default".into(),
            CachedQuotaEntry {
                engine: "codex".into(),
                machine_id: "monordinateur".into(),
                agent_type: "codex-mac-normal".into(),
                connection_id: Some("codex-mac-normal".into()),
                profile_dir: None,
                account_id: Some("82ae4828-611c-4a88-9020-dac5ee4a001c".into()),
                logged_in: Some(true),
                credits_balance: Some("0".into()),
                credits_unlimited: false,
                observed_at: now - 120,
                windows: BTreeMap::from([(
                    "primary/10080m".into(),
                    CachedWindow {
                        window: "primary/10080m".into(),
                        pool: None,
                        used_percent: Some(100),
                        resets_at: Some(now + 180_000),
                        status: "rejected".into(),
                        observed_at: now - 120,
                        own_used_percent: None,
                    },
                )]),
                ..Default::default()
            },
        );
        // Profil frère partageant le même account_id sur monordinateur (codex-mac-pro).
        cache.entries.insert(
            "codex:monordinateur:/Volumes/8TB2/01-workflow/cx-pro".into(),
            CachedQuotaEntry {
                engine: "codex".into(),
                machine_id: "monordinateur".into(),
                agent_type: "codex-pro".into(),
                connection_id: Some("codex-mac-pro".into()),
                profile_dir: Some("/Volumes/8TB2/01-workflow/cx-pro".into()),
                account_id: Some("82ae4828-611c-4a88-9020-dac5ee4a001c".into()),
                logged_in: Some(true),
                credits_balance: Some("0".into()),
                credits_unlimited: false,
                observed_at: now - 200,
                windows: BTreeMap::new(),
                ..Default::default()
            },
        );
        // Compte Codex distinct sur cartae (19 % restants -> 81 % utilisés).
        cache.entries.insert(
            "codex:cartae:default".into(),
            CachedQuotaEntry {
                engine: "codex".into(),
                machine_id: "cartae".into(),
                agent_type: "codex".into(),
                connection_id: Some("codex-cartae-normal".into()),
                profile_dir: None,
                account_id: Some("bfdfeb93-1d22-482e-9230-34e239451d25".into()),
                logged_in: Some(true),
                credits_balance: Some("0".into()),
                credits_unlimited: false,
                observed_at: now - 60,
                windows: BTreeMap::from([(
                    "primary/10080m".into(),
                    CachedWindow {
                        window: "primary/10080m".into(),
                        pool: None,
                        used_percent: Some(81),
                        resets_at: Some(now + 400_000),
                        status: "available".into(),
                        observed_at: now - 60,
                        own_used_percent: None,
                    },
                )]),
                ..Default::default()
            },
        );
        // Claude sain (21 % utilisés -> 79 % restants).
        cache.entries.insert(
            "claude:monordinateur:default:claude-mac".into(),
            CachedQuotaEntry {
                engine: "claude".into(),
                machine_id: "monordinateur".into(),
                agent_type: "claude-mac".into(),
                connection_id: Some("claude-mac".into()),
                logged_in: Some(true),
                observed_at: now - 30,
                windows: BTreeMap::from([(
                    "seven_day".into(),
                    CachedWindow {
                        window: "seven_day".into(),
                        pool: None,
                        used_percent: Some(21),
                        resets_at: Some(now + 240_000),
                        status: "available".into(),
                        observed_at: now - 30,
                        own_used_percent: None,
                    },
                )]),
                ..Default::default()
            },
        );
        save_cache_to(&path, &cache).unwrap();

        let mac_normal = routing_quota_from_cache_at(
            &path,
            "codex-mac-normal",
            "codex",
            "monordinateur",
            None,
            now,
        )
        .expect("codex-mac-normal observé");
        assert!(mac_normal.exhausted && mac_normal.launch_blocked);

        let mac_pro = routing_quota_from_cache_at(
            &path,
            "codex-mac-pro",
            "codex",
            "monordinateur",
            Some("/Volumes/8TB2/01-workflow/cx-pro"),
            now,
        )
        .expect("codex-mac-pro partage le même account_id");
        assert!(mac_pro.launch_blocked);

        let cartae_codex =
            routing_quota_from_cache_at(&path, "codex-cartae-normal", "codex", "cartae", None, now)
                .expect("codex-cartae-normal distinct");
        assert!(!cartae_codex.launch_blocked);
        assert_eq!(cartae_codex.windows[0]["used_percent"], 81);

        let claude =
            routing_quota_from_cache_at(&path, "claude-mac", "claude", "monordinateur", None, now)
                .expect("claude-mac sain");
        assert!(!claude.launch_blocked);
        assert_eq!(claude.windows[0]["used_percent"], 21);

        // Après resets_at, le blocage expire automatiquement.
        assert!(
            routing_quota_from_cache_at(
                &path,
                "codex-mac-normal",
                "codex",
                "monordinateur",
                None,
                now + 180_001,
            )
            .is_none()
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn spec382_unattributed_stale_exhaustion_does_not_lock_machine_for_7_days() {
        let dir = std::env::temp_dir().join(format!(
            "bridget-quota-unattr-{}",
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&dir).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).unwrap();
        }
        let path = dir.join("usage-quotas.json");
        let now = 1_795_938_000_i64;
        let mut cache = UsageCacheFile {
            version: 1,
            ..Default::default()
        };
        // Observation passive ancienne (> 30 min) sans account_id, avec resets_at dans 7 jours :
        // ne doit plus verrouiller codex-mac-normal.
        cache.entries.insert(
            "codex:monordinateur:default".into(),
            CachedQuotaEntry {
                engine: "codex".into(),
                machine_id: "monordinateur".into(),
                agent_type: "codex".into(),
                connection_id: Some("codex-mac-normal".into()),
                account_id: None,
                observed_at: now - 3600,
                windows: BTreeMap::from([(
                    "primary/10080m".into(),
                    CachedWindow {
                        window: "primary/10080m".into(),
                        pool: None,
                        used_percent: Some(100),
                        resets_at: Some(now + 400_000),
                        status: "rate_limit_reached".into(),
                        observed_at: now - 3600,
                        own_used_percent: None,
                    },
                )]),
                ..Default::default()
            },
        );
        save_cache_to(&path, &cache).unwrap();
        assert!(
            routing_quota_from_cache_at(
                &path,
                "codex-mac-normal",
                "codex",
                "monordinateur",
                None,
                now,
            )
            .is_none(),
            "une saturation passive ancienne sans account_id ne doit pas bloquer pendant 7 jours"
        );
        // Mais une observation passive récente (< 30 min) continue bien de protéger contre le spam.
        assert!(
            routing_quota_from_cache_at(
                &path,
                "codex-mac-normal",
                "codex",
                "monordinateur",
                None,
                now - 3500,
            )
            .is_some_and(|q| q.launch_blocked)
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn antigravity_routing_quota_isole_pools_gemini_et_3p() {
        let now = 1_796_502_000_i64;
        let dir =
            std::env::temp_dir().join(format!("bridget-agy-pool-routing-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).unwrap();
        }
        let path = dir.join("usage-quotas.json");
        let mut cache = UsageCacheFile {
            version: 1,
            entries: BTreeMap::new(),
            remembered_accounts: BTreeMap::new(),
        };
        // Compte runbox : 3p disponible (41 % utilisé -> 59 % restant), Gemini épuisé (100 %).
        cache.entries.insert(
            "antigravity:cartae:default".into(),
            CachedQuotaEntry {
                engine: "antigravity".into(),
                machine_id: "cartae".into(),
                agent_type: "antigravity".into(),
                connection_id: Some("antigravity-cartae".into()),
                account_id: Some("agy:3p-weekly:1796566194|gemini-weekly:1796709998".into()),
                account_email: Some("compte-b@example.com".into()),
                logged_in: Some(true),
                observed_at: now - 60,
                windows: BTreeMap::from([
                    (
                        "3p-weekly".into(),
                        CachedWindow {
                            window: "3p-weekly".into(),
                            pool: Some("Claude/GPT".into()),
                            used_percent: Some(41),
                            resets_at: Some(now + 64_000),
                            status: "available".into(),
                            observed_at: now - 60,
                            own_used_percent: None,
                        },
                    ),
                    (
                        "gemini-weekly".into(),
                        CachedWindow {
                            window: "gemini-weekly".into(),
                            pool: Some("Gemini".into()),
                            used_percent: Some(100),
                            resets_at: Some(now + 200_000),
                            status: "rejected".into(),
                            observed_at: now - 60,
                            own_used_percent: None,
                        },
                    ),
                ]),
                ..Default::default()
            },
        );
        // Compte gmail : Gemini disponible (64 % utilisé -> 36 % restant), 3p épuisé (100 %).
        cache.entries.insert(
            "antigravity:cartae:profile:/home/moi/gmail".into(),
            CachedQuotaEntry {
                engine: "antigravity".into(),
                machine_id: "cartae".into(),
                agent_type: "account-antigravity-gmail-cartae".into(),
                connection_id: Some("account-antigravity-gmail-cartae".into()),
                profile_dir: Some("/home/moi/gmail".into()),
                account_id: Some("agy:3p-weekly:1797029380|gemini-weekly:1796793410".into()),
                account_email: Some("compte-a@example.com".into()),
                logged_in: Some(true),
                observed_at: now - 60,
                windows: BTreeMap::from([
                    (
                        "3p-weekly".into(),
                        CachedWindow {
                            window: "3p-weekly".into(),
                            pool: Some("Claude/GPT".into()),
                            used_percent: Some(100),
                            resets_at: Some(now + 500_000),
                            status: "rejected".into(),
                            observed_at: now - 60,
                            own_used_percent: None,
                        },
                    ),
                    (
                        "gemini-weekly".into(),
                        CachedWindow {
                            window: "gemini-weekly".into(),
                            pool: Some("Gemini".into()),
                            used_percent: Some(64),
                            resets_at: Some(now + 290_000),
                            status: "available".into(),
                            observed_at: now - 60,
                            own_used_percent: None,
                        },
                    ),
                ]),
                ..Default::default()
            },
        );
        save_cache_to(&path, &cache).unwrap();

        // 1. Demande Claude Sonnet (pool 3p) : runbox OUVERT (41 %), gmail BLOQUE (100 %).
        let runbox_3p = routing_quota_from_cache_for_model_at(
            &path,
            "antigravity-cartae",
            "antigravity",
            "cartae",
            None,
            Some("claude-sonnet-5-5-medium"),
            now,
        )
        .expect("quota 3p runbox attendu");
        assert!(
            !runbox_3p.launch_blocked,
            "runbox doit rester ouvert sur Claude/GPT"
        );
        assert_eq!(runbox_3p.windows.len(), 1);
        assert_eq!(runbox_3p.windows[0]["used_percent"], 41);

        // 1b. Incident 2026-12-06 : compte isole gmail sur monordinateur (sans sonde locale)
        // doit heriter de l'epuisement 3p de account-antigravity-gmail-cartae et rester ouvert sur Gemini.
        let mon_gmail_3p = routing_quota_from_cache_for_model_at(
            &path,
            "account-antigravity-gmail-monordinateur",
            "antigravity",
            "monordinateur",
            Some("/Users/moi/.cache/bridget-core/provider-accounts/antigravity-gmail-monordinateur/antigravity"),
            Some("claude-sonnet-5-5-high"),
            now,
        )
        .expect("heritage cross-machine 3p attendu");
        assert!(
            mon_gmail_3p.launch_blocked,
            "3p epuise sur gmail-cartae doit bloquer gmail-monordinateur"
        );
        let mon_gmail_gem = routing_quota_from_cache_for_model_at(
            &path,
            "account-antigravity-gmail-monordinateur",
            "antigravity",
            "monordinateur",
            Some("/Users/moi/.cache/bridget-core/provider-accounts/antigravity-gmail-monordinateur/antigravity"),
            Some("gemini-4-neon-high"),
            now,
        )
        .expect("heritage cross-machine gemini attendu");
        assert!(
            !mon_gmail_gem.launch_blocked,
            "Gemini disponible sur gmail-cartae doit rester ouvert sur gmail-monordinateur"
        );

        // 1 ter. Cas reel observe sur cartae : une vieille entree passive `unknown` (100 %)
        // sur `account-antigravity-gmail-monordinateur` ne doit PAS bloquer Gemini quand la
        // sonde fraiche de `account-antigravity-gmail-cartae` confirme Gemini a 64 % et 3p a 100 %.
        cache.entries.insert(
            "antigravity:monordinateur:default".into(),
            CachedQuotaEntry {
                engine: "antigravity".into(),
                machine_id: "monordinateur".into(),
                agent_type: "account-antigravity-gmail-monordinateur".into(),
                connection_id: Some("account-antigravity-gmail-monordinateur".into()),
                profile_dir: None,
                account_id: None,
                account_email: None,
                logged_in: None,
                plan_type: None,
                source: "claude-stream-json".into(),
                windows: BTreeMap::from([(
                    "unknown".into(),
                    CachedWindow {
                        window: "unknown".into(),
                        pool: None,
                        used_percent: Some(100),
                        resets_at: None,
                        status: "rate_limit_reached".into(),
                        observed_at: now - 300,
                        own_used_percent: None,
                    },
                )]),
                credits_balance: None,
                credits_unlimited: false,
                manual_resets_available: None,
                manual_reset_expirations: Vec::new(),
                auth_checked_at: None,
                observed_at: now - 300,
            },
        );
        save_cache_to(&path, &cache).unwrap();
        let mon_gmail_gem_after_stale = routing_quota_from_cache_for_model_at(
            &path,
            "account-antigravity-gmail-monordinateur",
            "antigravity",
            "monordinateur",
            Some("/Users/moi/.cache/bridget-core/provider-accounts/antigravity-gmail-monordinateur/antigravity"),
            Some("gemini-4-neon-high"),
            now,
        )
        .expect("sonde fraiche gmail-cartae doit debloquer Gemini sur gmail-monordinateur");
        assert!(
            !mon_gmail_gem_after_stale.launch_blocked,
            "une vieille entree unknown ne doit pas masquer la sonde fraiche Gemini (64 %)"
        );
        let mon_gmail_3p_after_stale = routing_quota_from_cache_for_model_at(
            &path,
            "account-antigravity-gmail-monordinateur",
            "antigravity",
            "monordinateur",
            Some("/Users/moi/.cache/bridget-core/provider-accounts/antigravity-gmail-monordinateur/antigravity"),
            Some("claude-sonnet-5-5-high"),
            now,
        )
        .expect("3p doit rester bloque");
        assert!(mon_gmail_3p_after_stale.launch_blocked);

        // 1 quater. yield_inputs_for_connections (arbitre Zero gachis) doit aussi fusionner
        // account-antigravity-gmail-monordinateur + account-antigravity-gmail-cartae sous
        // compte-a@example.com et propager le pool reel (zero faux "Quota non expose" sur 3p).
        let y_inputs = yield_inputs_for_connections(
            &path,
            "antigravity",
            &[
                (
                    "account-antigravity-gmail-monordinateur".into(),
                    "monordinateur".into(),
                    Some("/Users/moi/.cache/bridget-core/provider-accounts/antigravity-gmail-monordinateur/antigravity".into()),
                ),
                (
                    "account-antigravity-gmail-cartae".into(),
                    "cartae".into(),
                    Some("/home/moi/gmail".into()),
                ),
            ],
            now,
        );
        assert_eq!(
            y_inputs.len(),
            1,
            "les deux machines du meme compte isole doivent fusionner en 1 seul compte Zero gachis : {y_inputs:?}"
        );
        assert_eq!(y_inputs[0].account_key, "compte-a@example.com");
        assert_eq!(y_inputs[0].connection_ids.len(), 2);
        let pol = crate::account_yield::EngineArbitragePolicy::default();
        let rec_3p = crate::account_yield::score_account_snapshots(
            "antigravity",
            "3p",
            &y_inputs,
            &pol,
            None,
            now,
        );
        assert!(
            !rec_3p.ranking[0].eligible && rec_3p.ranking[0].score == 0,
            "3p epuise doit etre inEligible (score 0) pour les deux machines : {:?}",
            rec_3p.ranking
        );
        let rec_gem = crate::account_yield::score_account_snapshots(
            "antigravity",
            "gemini",
            &y_inputs,
            &pol,
            None,
            now,
        );
        assert!(
            rec_gem.ranking[0].eligible && rec_gem.ranking[0].score > 0,
            "gemini ouvert doit etre eligible (score > 0) pour les deux machines : {:?}",
            rec_gem.ranking
        );

        let gmail_3p = routing_quota_from_cache_for_model_at(
            &path,
            "account-antigravity-gmail-cartae",
            "antigravity",
            "cartae",
            Some("/home/moi/gmail"),
            Some("claude-sonnet-5-5-medium"),
            now,
        )
        .expect("quota 3p gmail attendu");
        assert!(
            gmail_3p.launch_blocked,
            "gmail doit etre bloque sur Claude/GPT"
        );

        // 2. Demande Gemini (pool gemini) : gmail OUVERT (64 %), runbox BLOQUE (100 %).
        let gmail_gemini = routing_quota_from_cache_for_model_at(
            &path,
            "account-antigravity-gmail-cartae",
            "antigravity",
            "cartae",
            Some("/home/moi/gmail"),
            Some("gemini-4-neon-high"),
            now,
        )
        .expect("quota gemini gmail attendu");
        assert!(
            !gmail_gemini.launch_blocked,
            "gmail doit rester ouvert sur Gemini"
        );
        assert_eq!(gmail_gemini.windows.len(), 1);
        assert_eq!(gmail_gemini.windows[0]["used_percent"], 64);

        let runbox_gemini = routing_quota_from_cache_for_model_at(
            &path,
            "antigravity-cartae",
            "antigravity",
            "cartae",
            None,
            Some("gemini-4-neon-high"),
            now,
        )
        .expect("quota gemini runbox attendu");
        assert!(
            runbox_gemini.launch_blocked,
            "runbox doit etre bloque sur Gemini"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn claude_fable_routing_keeps_account_bound_refusal_until_the_observed_reset() {
        let now = 1_797_104_527;
        let reset = 1_798_761_600;
        let dir =
            std::env::temp_dir().join(format!("bridget-fable-quota-{}", uuid::Uuid::new_v4()));
        crate::environment::ensure_private_directory(&dir).unwrap();
        let local = CachedQuotaEntry {
            engine: "claude".into(),
            machine_id: "cartae".into(),
            connection_id: Some("claude-cartae".into()),
            logged_in: Some(true),
            account_email: Some("compte@example.test".into()),
            auth_checked_at: Some(now - 300),
            source: "claude_oauth_usage".into(),
            observed_at: now - 300,
            windows: BTreeMap::from([(
                "seven_day".into(),
                CachedWindow {
                    window: "seven_day".into(),
                    pool: None,
                    used_percent: Some(32),
                    resets_at: Some(now + 6000),
                    status: "available".into(),
                    observed_at: now - 300,
                    own_used_percent: None,
                },
            )]),
            ..Default::default()
        };
        let mut sibling = local.clone();
        sibling.machine_id = "ksstore".into();
        sibling.connection_id = Some("claude-ksstore".into());
        sibling.windows.insert(
            "seven_day_fable".into(),
            CachedWindow {
                window: "seven_day_fable".into(),
                pool: Some("fable".into()),
                used_percent: Some(100),
                resets_at: Some(reset),
                status: "rate_limit_reached".into(),
                observed_at: now - 200_000,
                own_used_percent: None,
            },
        );
        let cache = UsageCacheFile {
            version: 1,
            entries: BTreeMap::from([("local".into(), local), ("sibling".into(), sibling.clone())]),
            remembered_accounts: BTreeMap::new(),
        };
        let path = dir.join("usage-quotas.json");
        save_cache_to(&path, &cache).unwrap();
        let inspect = |path: &std::path::Path, model, at| {
            routing_quota_from_cache_for_model_at(
                path,
                "claude-cartae",
                "claude",
                "cartae",
                None,
                Some(model),
                at,
            )
        };
        let quota = inspect(&path, "claude-fable-5-2", now).unwrap();
        assert!(quota.launch_blocked);
        assert_eq!(quota.resets_at, Some(reset));
        assert!(
            !inspect(&path, "claude-sonnet-5-5", now)
                .unwrap()
                .launch_blocked
        );
        assert!(inspect(&path, "claude-fable-5-2", reset).is_none());

        let auth = ClaudeAuthProbeResult {
            logged_in: true,
            account_email: Some("autre@example.test".into()),
            plan_type: None,
        };
        let mut replaced = sibling.clone();
        update_claude_auth(&mut replaced, &auth, now);
        assert!(replaced.windows.is_empty());
        assert!(merge_cached_entry(&mut sibling, &replaced));
        assert!(sibling.windows.is_empty());
        assert_eq!(sibling.account_email, auth.account_email);
        let mut changed = cache;
        changed.entries.insert("sibling".into(), sibling);
        let changed_path = dir.join("switched.json");
        save_cache_to(&changed_path, &changed).unwrap();
        assert!(
            !inspect(&changed_path, "claude-fable-5-2", now)
                .unwrap()
                .launch_blocked
        );
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn antigravity_routing_quota_uses_verified_account_across_reset_fingerprints() {
        let now = 1_797_065_836_i64;
        let dir = std::env::temp_dir().join(format!(
            "bridget-agy-reset-fingerprints-{}",
            uuid::Uuid::new_v4()
        ));
        fs::create_dir(&dir).unwrap();
        fs::set_permissions(&dir, std::os::unix::fs::PermissionsExt::from_mode(0o700)).unwrap();
        let path = dir.join("usage-quotas.json");
        let probe = CachedQuotaEntry {
            engine: "antigravity".into(),
            machine_id: "cartae".into(),
            connection_id: Some("antigravity-cartae".into()),
            account_id: Some("agy:gemini-weekly:1797202128".into()),
            account_email: Some("compte@example.test".into()),
            logged_in: Some(true),
            observed_at: now - 45,
            windows: BTreeMap::from([(
                "gemini-weekly".into(),
                CachedWindow {
                    window: "gemini-weekly".into(),
                    pool: Some("Gemini".into()),
                    used_percent: Some(100),
                    resets_at: Some(1_797_202_128),
                    status: "rejected".into(),
                    observed_at: now - 45,
                    own_used_percent: None,
                },
            )]),
            ..Default::default()
        };
        let profile = CachedQuotaEntry {
            engine: "antigravity".into(),
            machine_id: "monordinateur".into(),
            connection_id: Some("isolated-mac".into()),
            profile_dir: Some("/mac/antigravity".into()),
            account_id: Some("agy:gemini-weekly:1797112468".into()),
            account_email: Some("COMPTE@example.test".into()),
            logged_in: Some(true),
            observed_at: now - 20,
            ..Default::default()
        };
        let mut cache = UsageCacheFile {
            version: 1,
            entries: BTreeMap::from([("sonde".into(), probe), ("profil".into(), profile)]),
            remembered_accounts: BTreeMap::new(),
        };
        save_cache_to(&path, &cache).unwrap();
        let quota = |model, at| {
            routing_quota_from_cache_for_model_at(
                &path,
                "isolated-mac",
                "antigravity",
                "monordinateur",
                Some("/mac/antigravity"),
                Some(model),
                at,
            )
        };
        let exhausted = quota("gemini-4-carbon-high", now).expect("quota Gemini du compte connu");
        assert!(exhausted.launch_blocked);
        assert_eq!(exhausted.resets_at, Some(1_797_202_128));
        assert!(quota("gemini-4-carbon-high", 1_797_202_128).is_none());
        assert!(quota("claude-sonnet-5-5-medium", now).is_none());

        // Même empreinte synthétique, mais comptes différents : aucune propagation.
        let profile = cache.entries.get_mut("profil").unwrap();
        profile.account_id = Some("agy:gemini-weekly:1797202128".into());
        profile.account_email = Some("autre@example.test".into());
        let other_path = dir.join("autre.json");
        save_cache_to(&other_path, &cache).unwrap();
        assert!(
            routing_quota_from_cache_for_model_at(
                &other_path,
                "isolated-mac",
                "antigravity",
                "monordinateur",
                Some("/mac/antigravity"),
                Some("gemini-4-carbon-high"),
                now,
            )
            .is_none()
        );

        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn lot504_isolated_slot_never_mixes_distinct_attested_accounts() {
        let now = 1_796_801_813_i64;
        let dir = std::env::temp_dir().join(format!(
            "bridget-lot504-slot-isolation-{}",
            uuid::Uuid::new_v4()
        ));
        fs::create_dir_all(&dir).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).unwrap();
        }
        let path = dir.join("usage-quotas.json");
        let mut cache = UsageCacheFile {
            version: 1,
            entries: BTreeMap::new(),
            remembered_accounts: BTreeMap::new(),
        };
        // Slot invitee sur cartae : connecte a compte-d@example.com (52 % utilise -> 48 % libre).
        cache.entries.insert(
            "antigravity:cartae:profile:/home/moi/invitee".into(),
            CachedQuotaEntry {
                engine: "antigravity".into(),
                machine_id: "cartae".into(),
                agent_type: "account-antigravity-invitee-cartae".into(),
                connection_id: Some("account-antigravity-invitee-cartae".into()),
                profile_dir: Some("/home/moi/invitee".into()),
                account_id: Some("agy:3p-weekly:1797172300|gemini-weekly:1797112287".into()),
                account_email: Some("compte-d@example.com".into()),
                logged_in: Some(true),
                observed_at: now - 200,
                windows: BTreeMap::from([(
                    "gemini-weekly".into(),
                    CachedWindow {
                        window: "gemini-weekly".into(),
                        pool: Some("Gemini".into()),
                        used_percent: Some(52),
                        resets_at: Some(now + 310_000),
                        status: "available".into(),
                        observed_at: now - 200,
                        own_used_percent: None,
                    },
                )]),
                ..Default::default()
            },
        );
        // Slot gmail sur cartae : connecte a compte-a@example.com (100 % epuise sur Gemini).
        cache.entries.insert(
            "antigravity:cartae:profile:/home/moi/gmail".into(),
            CachedQuotaEntry {
                engine: "antigravity".into(),
                machine_id: "cartae".into(),
                agent_type: "account-antigravity-gmail-cartae".into(),
                connection_id: Some("account-antigravity-gmail-cartae".into()),
                profile_dir: Some("/home/moi/gmail".into()),
                account_id: Some("agy:3p-weekly:1797029380|gemini-weekly:1797112468".into()),
                account_email: Some("compte-a@example.com".into()),
                logged_in: Some(true),
                observed_at: now - 200,
                windows: BTreeMap::from([(
                    "gemini-weekly".into(),
                    CachedWindow {
                        window: "gemini-weekly".into(),
                        pool: Some("Gemini".into()),
                        used_percent: Some(100),
                        resets_at: Some(now + 310_000),
                        status: "rejected".into(),
                        observed_at: now - 200,
                        own_used_percent: None,
                    },
                )]),
                ..Default::default()
            },
        );
        // Slot invitee sur macbook-m1 : connecte par erreur a compte-a@example.com (pas encore de fenetre locale).
        cache.entries.insert(
            "antigravity:macbook-m1:profile:/Users/moi/invitee".into(),
            CachedQuotaEntry {
                engine: "antigravity".into(),
                machine_id: "macbook-m1".into(),
                agent_type: "account-antigravity-invitee-macbook-m1".into(),
                connection_id: Some("account-antigravity-invitee-macbook-m1".into()),
                profile_dir: Some("/Users/moi/invitee".into()),
                account_id: None,
                account_email: Some("compte-a@example.com".into()),
                logged_in: Some(true),
                observed_at: now - 150,
                windows: BTreeMap::new(),
                ..Default::default()
            },
        );
        save_cache_to(&path, &cache).unwrap();

        // 1. Avant tout echec : macbook-m1 (compte-a@example.com) doit heriter du 100 % epuise de
        //    compte-a@example.com, JAMAIS du 52 % de compte-d@example.com !
        let m1_before = routing_quota_from_cache_for_model_at(
            &path,
            "account-antigravity-invitee-macbook-m1",
            "antigravity",
            "macbook-m1",
            Some("/Users/moi/invitee"),
            Some("gemini-4-carbon-high"),
            now,
        )
        .expect("quota compte-a@example.com attendu pour macbook-m1");
        assert!(
            m1_before.launch_blocked,
            "macbook-m1 connecte a compte-a@example.com doit etre bloque d'entree (pas 52 % de invitee)"
        );

        // 2. Apres un rejet usage_limit plus recent sur macbook-m1 (compte-a@example.com),
        //    invitee-cartae (compte-d@example.com) ne doit JAMAIS etre empoisonne !
        cache
            .entries
            .get_mut("antigravity:macbook-m1:profile:/Users/moi/invitee")
            .unwrap()
            .windows
            .insert(
                "gemini-weekly".into(),
                CachedWindow {
                    window: "gemini-weekly".into(),
                    pool: None,
                    used_percent: Some(100),
                    resets_at: None,
                    status: "rate_limit_reached".into(),
                    observed_at: now - 10,
                    own_used_percent: None,
                },
            );
        save_cache_to(&path, &cache).unwrap();

        let cartae_after = routing_quota_from_cache_for_model_at(
            &path,
            "account-antigravity-invitee-cartae",
            "antigravity",
            "cartae",
            Some("/home/moi/invitee"),
            Some("gemini-4-carbon-high"),
            now,
        )
        .expect("quota invitee-cartae attendu");
        assert!(
            !cartae_after.launch_blocked,
            "un usage_limit sur compte-a@example.com ne doit pas bloquer compte-d@example.com"
        );
        assert_eq!(cartae_after.windows[0]["used_percent"], 52);

        // 3. L'arbitrage Zero gachis doit separer les deux comptes reels et ne jamais ranger
        //    account-antigravity-invitee-cartae sous compte-a@example.com.
        let y_inputs = yield_inputs_for_connections(
            &path,
            "antigravity",
            &[
                (
                    "account-antigravity-invitee-macbook-m1".into(),
                    "macbook-m1".into(),
                    Some("/Users/moi/invitee".into()),
                ),
                (
                    "account-antigravity-invitee-cartae".into(),
                    "cartae".into(),
                    Some("/home/moi/invitee".into()),
                ),
                (
                    "account-antigravity-gmail-cartae".into(),
                    "cartae".into(),
                    Some("/home/moi/gmail".into()),
                ),
            ],
            now,
        );
        assert_eq!(
            y_inputs.len(),
            2,
            "deux comptes reels distincts attendus : {y_inputs:?}"
        );
        let marg = y_inputs
            .iter()
            .find(|i| i.account_key == "compte-d@example.com")
            .expect("compte compte-d@example.com attendu");
        assert_eq!(
            marg.connection_ids,
            vec!["account-antigravity-invitee-cartae"]
        );
        assert_eq!(marg.windows[0].remaining_percent, 48);
        let gmail = y_inputs
            .iter()
            .find(|i| i.account_key == "compte-a@example.com")
            .expect("compte compte-a@example.com attendu");
        assert!(
            gmail
                .connection_ids
                .contains(&"account-antigravity-invitee-macbook-m1".into())
        );
        assert!(
            gmail
                .connection_ids
                .contains(&"account-antigravity-gmail-cartae".into())
        );
        assert!(
            !gmail
                .connection_ids
                .contains(&"account-antigravity-invitee-cartae".into())
        );
        assert_eq!(gmail.windows[0].remaining_percent, 0);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn spec492_unconnected_profiles_of_same_account_join_its_line() {
        let mk = |label: &str, email: Option<&str>, machines: &[&str]| SubscriptionQuota {
            id: label.into(),
            engine: "claude".into(),
            provider_label: "Claude".into(),
            account_label: label.into(),
            account_email: email.map(str::to_string),
            logged_in: Some(false),
            machine_id: machines[0].into(),
            machines: machines.iter().map(|m| m.to_string()).collect(),
            account_id: None,
            connection_ids: machines
                .iter()
                .map(|m| format!("account-claude-compteeexamplecom-{m}"))
                .collect(),
            plan_type: None,
            source_state: "disconnected".into(),
            source_label: String::new(),
            windows: Vec::new(),
            credits_balance: None,
            credits_unlimited: false,
            manual_resets_available: None,
            manual_reset_expirations: Vec::new(),
            observed_at: None,
            detail: None,
        };
        let mut subs = vec![
            mk(
                "compteeexamplecom",
                None,
                &["ksstore", "macbook-m1", "monordinateur"],
            ),
            mk(
                "compte-e@example.com",
                Some("compte-e@example.com"),
                &["cartae"],
            ),
            mk("autre", None, &["ines"]),
        ];
        subs[2].connection_ids = vec!["conn-claude-ines".into()];
        merge_anonymous_slot_siblings(&mut subs);
        assert_eq!(subs.len(), 2);
        let line = subs
            .iter()
            .find(|s| s.account_label == "compte-e@example.com")
            .unwrap();
        assert_eq!(line.machines.len(), 4);
        assert_eq!(line.connection_ids.len(), 4);
    }

    #[test]
    fn spec488_remembered_account_fills_its_disconnected_profile_instead_of_duplicating() {
        let now = 1_795_954_000_i64;
        let mut cache = UsageCacheFile {
            version: 1,
            ..Default::default()
        };
        let window = CachedWindow {
            window: "seven_day".into(),
            pool: None,
            used_percent: Some(25),
            resets_at: Some(now + 400_000),
            status: "available".into(),
            observed_at: now - 600,
            own_used_percent: None,
        };
        // Relevé ancien, sans connexions mémorisées : rapprochement par le nom du profil.
        cache.remembered_accounts.insert(
            "claude:compte-e@example.com".into(),
            CachedQuotaEntry {
                engine: "claude".into(),
                machine_id: "cartae".into(),
                account_email: Some("compte-e@example.com".into()),
                windows: BTreeMap::from([("seven_day".into(), window)]),
                observed_at: now - 600,
                ..Default::default()
            },
        );
        let mut subs = vec![SubscriptionQuota {
            id: "claude:cartae:slot".into(),
            engine: "claude".into(),
            provider_label: "Claude".into(),
            account_label: "compteeexamplecom".into(),
            account_email: None,
            logged_in: Some(false),
            machine_id: "cartae".into(),
            machines: vec!["cartae".into()],
            account_id: None,
            connection_ids: vec!["account-claude-compteeexamplecom-cartae".into()],
            plan_type: None,
            source_state: "disconnected".into(),
            source_label: String::new(),
            windows: Vec::new(),
            credits_balance: None,
            credits_unlimited: false,
            manual_resets_available: None,
            manual_reset_expirations: Vec::new(),
            observed_at: None,
            detail: None,
        }];
        let conns = BTreeMap::from([(
            "claude".into(),
            vec!["account-claude-compteeexamplecom-cartae".into()],
        )]);
        append_inactive_remembered_accounts(&cache, &mut subs, Some("claude"), &conns, now);
        assert_eq!(subs.len(), 1, "un seul compte, pas de doublon");
        assert_eq!(subs[0].account_label, "compte-e@example.com");
        assert_eq!(subs[0].machines, vec!["cartae".to_string()]);
        assert!(!subs[0].windows.is_empty(), "dernier relevé conservé");
    }

    #[test]
    fn remembered_accounts_survive_account_switch_and_never_affect_routing() {
        let now = 1_795_954_000_i64;
        let mut cache = UsageCacheFile {
            version: 1,
            ..Default::default()
        };
        let mk_sub =
            |email: &str, rem_5h: u8, rem_7d: u8, reset_7d: i64, reset_5h: i64| SubscriptionQuota {
                id: format!("antigravity:{email}"),
                engine: "antigravity".into(),
                provider_label: "Antigravity".into(),
                account_label: email.into(),
                account_email: Some(email.into()),
                logged_in: Some(true),
                machine_id: "monordinateur".into(),
                machines: vec!["monordinateur".into()],
                account_id: Some(format!("agy:gemini-weekly:{reset_7d}")),
                connection_ids: vec!["antigravity-mac".into()],
                plan_type: None,
                source_state: "live_probe".into(),
                source_label: "Sonde agy /usage (0 jeton)".into(),
                windows: vec![
                    QuotaWindow {
                        window: "gemini-5h".into(),
                        label: "Gemini · 5h".into(),
                        pool: Some("Gemini".into()),
                        used_percent: Some(100 - rem_5h),
                        remaining_percent: Some(rem_5h),
                        resets_at: Some(reset_5h),
                        status: if rem_5h == 0 { "rejected" } else { "available" }.into(),
                        delta_1h: None,
                        own_used_percent: None,
                        observed_at: Some(now - 300),
                    },
                    QuotaWindow {
                        window: "gemini-weekly".into(),
                        label: "Gemini · 7j".into(),
                        pool: Some("Gemini".into()),
                        used_percent: Some(100 - rem_7d),
                        remaining_percent: Some(rem_7d),
                        resets_at: Some(reset_7d),
                        status: "available".into(),
                        delta_1h: None,
                        own_used_percent: None,
                        observed_at: Some(now - 300),
                    },
                ],
                credits_balance: None,
                credits_unlimited: false,
                manual_resets_available: None,
                manual_reset_expirations: Vec::new(),
                observed_at: Some(now - 300),
                detail: None,
            };

        // 1) Compte 1 actif et mémorisé.
        let sub1 = mk_sub("compte-a@example.com", 0, 12, now + 300_000, now - 60);
        assert!(update_remembered_accounts(&mut cache, &[sub1], now));
        assert!(
            cache
                .remembered_accounts
                .contains_key("antigravity:compte-a@example.com")
        );

        // 2) Bascule complète sur Compte 2 : Compte 1 réapparaît en `inactive_cached`,
        // avec sa fenêtre 5h expirée passée automatiquement à 100 % / reset_elapsed,
        // et sa fenêtre 7j conservée à 12 % avec son reset futur.
        let mut active_subs = vec![mk_sub(
            "compte-b@example.com",
            80,
            64,
            now + 500_000,
            now + 10_000,
        )];
        let conns = BTreeMap::from([("antigravity".into(), vec!["antigravity-mac".into()])]);
        assert!(update_remembered_accounts(&mut cache, &active_subs, now));
        append_inactive_remembered_accounts(
            &cache,
            &mut active_subs,
            Some("antigravity"),
            &conns,
            now,
        );

        assert_eq!(active_subs.len(), 2);
        let gmail = active_subs
            .iter()
            .find(|s| s.account_email.as_deref() == Some("compte-a@example.com"))
            .expect("compte gmail mémorisé visible");
        assert_eq!(gmail.source_state, "inactive_cached");
        assert_eq!(gmail.logged_in, Some(false));
        let w5 = gmail
            .windows
            .iter()
            .find(|w| w.window == "gemini-5h")
            .unwrap();
        assert_eq!(w5.remaining_percent, Some(100));
        assert_eq!(w5.status, "reset_elapsed");
        let w7 = gmail
            .windows
            .iter()
            .find(|w| w.window == "gemini-weekly")
            .unwrap();
        assert_eq!(w7.remaining_percent, Some(12));
        assert_eq!(w7.resets_at, Some(now + 300_000));

        // 3) Ne doit jamais déclencher d'alerte ni bloquer le routage actif.
        assert!(build_low_quota_alerts(&active_subs).is_empty());
        assert_eq!(vendor_visible_subs(&active_subs, "antigravity").len(), 2);
    }

    #[test]
    fn spec405_antigravity_isolated_profile_merges_by_email_without_polluting_default() {
        let now = 1_796_190_000;
        let raw = r#"{"status":"ISOLATED_KEYCHAIN_ONLY"}
__BRIDGET_AGY_ACC_START__
compte-a@example.com
__BRIDGET_AGY_ACC_END__
__BRIDGET_AGY_RC__0
"#;
        let parsed = parse_antigravity_probe_output(raw, now).unwrap();
        assert_eq!(
            parsed.account_email.as_deref(),
            Some("compte-a@example.com")
        );
        assert!(parsed.account_fingerprint.is_none());
        assert!(parsed.windows.is_empty());
        assert!(parsed.account_error.is_none());

        let subs = vec![
            SubscriptionQuota {
                id: "antigravity:monordinateur:profile:/p/gmail".into(),
                engine: "antigravity".into(),
                provider_label: "Antigravity".into(),
                account_label: "compte-a@example.com".into(),
                account_email: Some("compte-a@example.com".into()),
                logged_in: Some(true),
                machine_id: "monordinateur".into(),
                machines: vec!["monordinateur".into()],
                account_id: None,
                connection_ids: vec!["account-antigravity-gmail-monordinateur".into()],
                plan_type: None,
                source_state: "connected_no_quota".into(),
                source_label: "Connecté (trousseau macOS)".into(),
                windows: vec![],
                credits_balance: None,
                credits_unlimited: false,
                manual_resets_available: None,
                manual_reset_expirations: Vec::new(),
                observed_at: Some(now + 5),
                detail: None,
            },
            SubscriptionQuota {
                id: "antigravity:cartae:profile:/p/gmail".into(),
                engine: "antigravity".into(),
                provider_label: "Antigravity".into(),
                account_label: "compte-a@example.com".into(),
                account_email: Some("compte-a@example.com".into()),
                logged_in: Some(true),
                machine_id: "cartae".into(),
                machines: vec!["cartae".into()],
                account_id: Some("agy:3p-weekly:1796337759|gemini-weekly:1796793410".into()),
                connection_ids: vec!["account-antigravity-gmail-cartae".into()],
                plan_type: None,
                source_state: "live_probe".into(),
                source_label: "Sonde agy /usage (0 jeton)".into(),
                windows: vec![
                    QuotaWindow {
                        window: "gemini-weekly".into(),
                        label: "Gemini · 7j".into(),
                        pool: Some("Gemini".into()),
                        used_percent: Some(0),
                        remaining_percent: Some(100),
                        resets_at: Some(now + 600_000),
                        status: "available".into(),
                        delta_1h: None,
                        own_used_percent: None,
                        observed_at: Some(now),
                    },
                    QuotaWindow {
                        window: "3p-weekly".into(),
                        label: "Claude/GPT · 7j".into(),
                        pool: Some("Claude/GPT".into()),
                        used_percent: Some(82),
                        remaining_percent: Some(18),
                        resets_at: Some(now + 147_000),
                        status: "available".into(),
                        delta_1h: None,
                        own_used_percent: None,
                        observed_at: Some(now),
                    },
                ],
                credits_balance: None,
                credits_unlimited: false,
                manual_resets_available: None,
                manual_reset_expirations: Vec::new(),
                observed_at: Some(now),
                detail: None,
            },
            SubscriptionQuota {
                id: "antigravity:cartae:default".into(),
                engine: "antigravity".into(),
                provider_label: "Antigravity".into(),
                account_label: "compte-b@example.com".into(),
                account_email: Some("compte-b@example.com".into()),
                logged_in: Some(true),
                machine_id: "cartae".into(),
                machines: vec!["cartae".into()],
                account_id: Some("agy:3p-weekly:1796566194|gemini-weekly:1796709998".into()),
                connection_ids: vec!["antigravity-cartae".into()],
                plan_type: None,
                source_state: "live_probe".into(),
                source_label: "Sonde agy /usage (0 jeton)".into(),
                windows: vec![QuotaWindow {
                    window: "gemini-weekly".into(),
                    label: "Gemini · 7j".into(),
                    pool: Some("Gemini".into()),
                    used_percent: Some(19),
                    remaining_percent: Some(81),
                    resets_at: Some(now + 520_000),
                    status: "available".into(),
                    delta_1h: None,
                    own_used_percent: None,
                    observed_at: Some(now),
                }],
                credits_balance: None,
                credits_unlimited: false,
                manual_resets_available: None,
                manual_reset_expirations: Vec::new(),
                observed_at: Some(now),
                detail: None,
            },
        ];

        let deduped = deduplicate_shared_accounts(subs, "monordinateur");
        assert_eq!(deduped.len(), 2);
        let gmail = deduped
            .iter()
            .find(|s| s.account_email.as_deref() == Some("compte-a@example.com"))
            .unwrap();
        assert_eq!(gmail.machines, vec!["monordinateur", "cartae"]);
        assert_eq!(gmail.source_state, "live_probe");
        assert_eq!(gmail.windows.len(), 2);
        let runbox = deduped
            .iter()
            .find(|s| s.account_email.as_deref() == Some("compte-b@example.com"))
            .unwrap();
        assert_eq!(runbox.windows[0].remaining_percent, Some(81));
    }

    #[test]
    fn spec419_isolated_disconnected_fleet_slots_are_grouped_visible_and_excluded_from_arbitrage() {
        let now = 1_796_504_400;
        let raw_unauthed = r#"{"status":"ISOLATED_KEYCHAIN_ONLY"}
__BRIDGET_AGY_ACC_START__

__BRIDGET_AGY_ACC_END__
__BRIDGET_AGY_RC__0
"#;
        let parsed = parse_antigravity_probe_output(raw_unauthed, now).unwrap();
        assert!(parsed.not_logged_in);
        assert!(parsed.account_email.is_none());
        assert!(parsed.account_error.is_none());
        assert!(parsed.windows.is_empty());

        let mk_disconnected = |machine: &str| SubscriptionQuota {
            id: format!("antigravity:{machine}:profile:/p/invitee"),
            engine: "antigravity".into(),
            provider_label: "Antigravity".into(),
            account_label: format!("antigravity-invitee-{machine}"),
            account_email: None,
            logged_in: Some(false),
            machine_id: machine.into(),
            machines: vec![machine.into()],
            account_id: None,
            connection_ids: vec![format!("account-antigravity-invitee-{machine}")],
            plan_type: None,
            source_state: "disconnected".into(),
            source_label: "Non connecté".into(),
            windows: vec![],
            credits_balance: None,
            credits_unlimited: false,
            manual_resets_available: None,
            manual_reset_expirations: Vec::new(),
            observed_at: Some(now),
            detail: None,
        };
        let live_gmail = SubscriptionQuota {
            id: "antigravity:cartae:profile:/p/gmail".into(),
            engine: "antigravity".into(),
            provider_label: "Antigravity".into(),
            account_label: "compte-a@example.com".into(),
            account_email: Some("compte-a@example.com".into()),
            logged_in: Some(true),
            machine_id: "cartae".into(),
            machines: vec!["cartae".into()],
            account_id: Some("agy:gemini-weekly:1796793410".into()),
            connection_ids: vec!["account-antigravity-gmail-cartae".into()],
            plan_type: None,
            source_state: "live_probe".into(),
            source_label: "Sonde agy /usage (0 jeton)".into(),
            windows: vec![QuotaWindow {
                window: "gemini-weekly".into(),
                label: "Gemini · 7j".into(),
                pool: Some("Gemini".into()),
                used_percent: Some(68),
                remaining_percent: Some(32),
                resets_at: Some(now + 288_000),
                status: "available".into(),
                delta_1h: None,
                own_used_percent: None,
                observed_at: Some(now),
            }],
            credits_balance: None,
            credits_unlimited: false,
            manual_resets_available: None,
            manual_reset_expirations: Vec::new(),
            observed_at: Some(now),
            detail: None,
        };
        let offline_unmanaged = SubscriptionQuota {
            id: "antigravity:ines:default".into(),
            engine: "antigravity".into(),
            provider_label: "Antigravity".into(),
            account_label: "ines".into(),
            account_email: None,
            logged_in: None,
            machine_id: "ines".into(),
            machines: vec!["ines".into()],
            account_id: None,
            connection_ids: vec!["antigravity-ines".into()],
            plan_type: None,
            source_state: "unavailable".into(),
            source_label: "Hors ligne ou indisponible".into(),
            windows: vec![],
            credits_balance: None,
            credits_unlimited: false,
            manual_resets_available: None,
            manual_reset_expirations: Vec::new(),
            observed_at: None,
            detail: Some("SSH refusé".into()),
        };

        let deduped = deduplicate_shared_accounts(
            vec![
                live_gmail,
                mk_disconnected("cartae"),
                mk_disconnected("macbook-m1"),
                mk_disconnected("monordinateur"),
                offline_unmanaged,
            ],
            "monordinateur",
        );
        // 3 slots invitee regroupés en 1 ligne + gmail + ines (unavailable).
        assert_eq!(deduped.len(), 3);
        let marg = deduped
            .iter()
            .find(|s| s.account_label == "invitee")
            .expect("profil isolé invitee regroupé");
        assert_eq!(marg.machines, vec!["monordinateur", "cartae", "macbook-m1"]);
        assert_eq!(marg.connection_ids.len(), 3);
        assert_eq!(marg.logged_in, Some(false));
        assert_eq!(marg.source_state, "disconnected");

        // Visible dans la vue éditeur, mais ines (unavailable) reste masquée.
        let visible = vendor_visible_subs(&deduped, "antigravity");
        assert_eq!(visible.len(), 2);
        assert!(
            visible
                .iter()
                .any(|s| s.account_label == "compte-a@example.com")
        );
        assert!(visible.iter().any(|s| s.account_label == "invitee"));

        // Arbitrage : invitee est marquée hors session et non éligible (score 0).
        let arb = crate::account_yield::recommendations_from_subscriptions(
            &deduped,
            &crate::account_yield::AccountArbitrageFile::default(),
            now,
        );
        let gem = arb.iter().find(|r| r.pool == "gemini").unwrap();
        let row = gem
            .ranking
            .iter()
            .find(|r| r.account_label == "invitee")
            .expect("ligne invitee dans arbitrage");
        assert!(!row.logged_in);
        assert!(!row.eligible);
        assert_eq!(row.score, 0);
    }

    #[test]
    fn inc20261205_claude_stale_overage_rejection_cleared_by_newer_recovery_never_by_5h() {
        let now = 1_796_506_400;
        let tmp = std::env::temp_dir().join(format!(
            "bridget-claude-overage-recovery-{}.json",
            std::process::id()
        ));

        // 1) Rejet `seven_day_overage_included` à t1 suivi d'un `seven_day=allowed` à t2 > t1
        // sur la même entrée `claude-mac` : le blocage est levé.
        let mut cache = UsageCacheFile {
            version: 1,
            entries: BTreeMap::new(),
            remembered_accounts: BTreeMap::new(),
        };
        cache.entries.insert(
            "claude:monordinateur:default:claude-mac".into(),
            CachedQuotaEntry {
                engine: "claude".into(),
                machine_id: "monordinateur".into(),
                agent_type: "claude-mac".into(),
                connection_id: Some("claude-mac".into()),
                profile_dir: None,
                account_id: None,
                account_email: Some("compte-b@example.com".into()),
                logged_in: Some(true),
                plan_type: Some("Max 20x".into()),
                source: "claude-stream-json".into(),
                windows: BTreeMap::from([
                    (
                        "seven_day_overage_included".into(),
                        CachedWindow {
                            window: "seven_day_overage_included".into(),
                            pool: None,
                            used_percent: None,
                            resets_at: Some(now + 100_000),
                            status: "rejected".into(),
                            observed_at: now - 2_500,
                            own_used_percent: None,
                        },
                    ),
                    (
                        "seven_day".into(),
                        CachedWindow {
                            window: "seven_day".into(),
                            pool: None,
                            used_percent: Some(50),
                            resets_at: Some(now + 100_000),
                            status: "allowed".into(),
                            observed_at: now - 60,
                            own_used_percent: None,
                        },
                    ),
                ]),
                observed_at: now - 60,
                ..CachedQuotaEntry::default()
            },
        );
        save_cache_to(&tmp, &cache).unwrap();
        let q = routing_quota_from_cache_for_model_at(
            &tmp,
            "claude-mac",
            "claude",
            "monordinateur",
            None,
            Some("claude-opus-5-5"),
            now,
        )
        .expect("quota lu");
        assert!(
            !q.launch_blocked,
            "un rejet seven_day_overage_included plus ancien qu'un seven_day allowed ne doit plus bloquer"
        );

        // 2) Même compte Claude partagé par `account_email` : une sonde OAuth fraîche sur cartae
        // débloque claude-mac sur monordinateur sans attendre un tour réussi sur le Mac.
        cache
            .entries
            .get_mut("claude:monordinateur:default:claude-mac")
            .unwrap()
            .windows
            .remove("seven_day");
        cache.entries.insert(
            "claude:cartae:default:claude-cartae".into(),
            CachedQuotaEntry {
                engine: "claude".into(),
                machine_id: "cartae".into(),
                agent_type: "claude".into(),
                connection_id: Some("claude-cartae".into()),
                account_email: Some("compte-b@example.com".into()),
                logged_in: Some(true),
                source: "claude_oauth_usage".into(),
                windows: BTreeMap::from([(
                    "seven_day".into(),
                    CachedWindow {
                        window: "seven_day".into(),
                        pool: None,
                        used_percent: Some(51),
                        resets_at: Some(now + 100_000),
                        status: "allowed".into(),
                        observed_at: now - 30,
                        own_used_percent: None,
                    },
                )]),
                observed_at: now - 30,
                ..CachedQuotaEntry::default()
            },
        );
        save_cache_to(&tmp, &cache).unwrap();
        let q_shared = routing_quota_from_cache_for_model_at(
            &tmp,
            "claude-mac",
            "claude",
            "monordinateur",
            None,
            Some("claude-opus-5-5"),
            now,
        )
        .expect("quota partagé lu");
        assert!(
            !q_shared.launch_blocked,
            "une sonde OAuth fraîche sur le même account_email doit débloquer le Mac"
        );

        // 3) Anti-régression : une fenêtre five_hour non épuisée plus récente NE DOIT JAMAIS
        // lever un rejet hebdomadaire `seven_day`.
        cache.entries.clear();
        cache.entries.insert(
            "claude:monordinateur:default:claude-mac".into(),
            CachedQuotaEntry {
                engine: "claude".into(),
                machine_id: "monordinateur".into(),
                agent_type: "claude-mac".into(),
                connection_id: Some("claude-mac".into()),
                account_id: Some("claude-acc-1".into()),
                logged_in: Some(true),
                source: "claude_oauth_usage".into(),
                windows: BTreeMap::from([
                    (
                        "seven_day".into(),
                        CachedWindow {
                            window: "seven_day".into(),
                            pool: None,
                            used_percent: Some(100),
                            resets_at: Some(now + 100_000),
                            status: "rejected".into(),
                            observed_at: now - 600,
                            own_used_percent: None,
                        },
                    ),
                    (
                        "five_hour".into(),
                        CachedWindow {
                            window: "five_hour".into(),
                            pool: None,
                            used_percent: Some(0),
                            resets_at: Some(now + 18_000),
                            status: "idle".into(),
                            observed_at: now - 30,
                            own_used_percent: None,
                        },
                    ),
                ]),
                observed_at: now - 30,
                ..CachedQuotaEntry::default()
            },
        );
        save_cache_to(&tmp, &cache).unwrap();
        let q_5h = routing_quota_from_cache_for_model_at(
            &tmp,
            "claude-mac",
            "claude",
            "monordinateur",
            None,
            Some("claude-opus-5-5"),
            now,
        )
        .expect("quota 5h/7d lu");
        assert!(
            q_5h.launch_blocked,
            "une fenêtre five_hour fraîche ne doit jamais lever un blocage seven_day"
        );

        let _ = std::fs::remove_file(&tmp);
    }

    #[test]
    fn trajectories_compute_acceleration_wall_eta_and_ignore_pre_reset_drop() {
        let now = 1_796_532_000i64;
        let reset_at = now + 26 * 3600; // reset dans 26 h
        let cycle_start = reset_at - 7 * 86_400;
        let sub_claude = SubscriptionQuota {
            id: "claude:account:test".into(),
            engine: "claude".into(),
            provider_label: "Claude".into(),
            account_label: "test@example.com".into(),
            account_email: Some("test@example.com".into()),
            logged_in: Some(true),
            machine_id: "monordinateur".into(),
            machines: vec!["monordinateur".into()],
            account_id: None,
            connection_ids: vec![],
            plan_type: Some("Max".into()),
            source_state: "observed".into(),
            source_label: "StatusLine".into(),
            windows: vec![
                QuotaWindow {
                    window: "five_hour".into(),
                    label: "5h".into(),
                    pool: None,
                    used_percent: Some(0),
                    remaining_percent: Some(100),
                    resets_at: Some(now + 18_000),
                    status: "idle".into(),
                    delta_1h: None,
                    own_used_percent: None,
                    observed_at: Some(now),
                },
                QuotaWindow {
                    window: "seven_day".into(),
                    label: "7j".into(),
                    pool: None,
                    used_percent: Some(68),
                    remaining_percent: Some(32),
                    resets_at: Some(reset_at),
                    status: "active".into(),
                    delta_1h: Some(-4),
                    own_used_percent: None,
                    observed_at: Some(now),
                },
            ],
            credits_balance: None,
            credits_unlimited: false,
            manual_resets_available: None,
            manual_reset_expirations: vec![],
            observed_at: Some(now),
            detail: None,
        };
        let sub_safe = SubscriptionQuota {
            id: "codex:account:safe".into(),
            engine: "codex".into(),
            provider_label: "Codex".into(),
            account_label: "safe@example.com".into(),
            account_email: Some("safe@example.com".into()),
            logged_in: Some(true),
            machine_id: "monordinateur".into(),
            machines: vec!["monordinateur".into()],
            account_id: None,
            connection_ids: vec![],
            plan_type: Some("Plus".into()),
            source_state: "live_probe".into(),
            source_label: "app-server".into(),
            windows: vec![QuotaWindow {
                window: "secondary/10080m".into(),
                label: "7j".into(),
                pool: None,
                used_percent: Some(20),
                remaining_percent: Some(80),
                resets_at: Some(now + 100 * 3600),
                status: "active".into(),
                delta_1h: None,
                own_used_percent: None,
                observed_at: Some(now),
            }],
            credits_balance: None,
            credits_unlimited: false,
            manual_resets_available: None,
            manual_reset_expirations: vec![],
            observed_at: Some(now),
            detail: None,
        };
        let pts = vec![
            // Point avant reset sur claude (ne doit pas casser la pente)
            HistoryPoint {
                ts: cycle_start - 3600,
                sub_id: "claude:account:test".into(),
                window: "seven_day".into(),
                remaining_percent: 5,
            },
            HistoryPoint {
                ts: now - 4 * 3600,
                sub_id: "claude:account:test".into(),
                window: "seven_day".into(),
                remaining_percent: 44,
            },
            // Oscillation transitoire de sonde (56 % -> 99 % -> 99 % -> 60 %) : doit etre ignoree
            HistoryPoint {
                ts: now - 3 * 3600,
                sub_id: "claude:account:test".into(),
                window: "seven_day".into(),
                remaining_percent: 1,
            },
            HistoryPoint {
                ts: now - 3 * 3600 + 120,
                sub_id: "claude:account:test".into(),
                window: "seven_day".into(),
                remaining_percent: 1,
            },
            HistoryPoint {
                ts: now - 3 * 3600 + 240,
                sub_id: "claude:account:test".into(),
                window: "seven_day".into(),
                remaining_percent: 42,
            },
            HistoryPoint {
                ts: now - 2 * 3600,
                sub_id: "claude:account:test".into(),
                window: "seven_day".into(),
                remaining_percent: 40,
            },
            HistoryPoint {
                ts: now - 2 * 3600,
                sub_id: "codex:account:safe".into(),
                window: "secondary/10080m".into(),
                remaining_percent: 81,
            },
        ];

        let trajs = build_trajectories(&[sub_claude, sub_safe], &pts, now);
        assert_eq!(trajs.len(), 2);

        let t_claude = trajs.iter().find(|t| t.engine == "claude").unwrap();
        assert_eq!(t_claude.wall_status, "risk");
        assert!(t_claude.rate_recent_pct_per_h.unwrap() >= 3.5);
        assert!(t_claude.accel_ratio.unwrap() >= 3.0);
        assert!(t_claude.wall_eta_at.unwrap() < reset_at);
        assert!(t_claude.wall_before_reset_secs.unwrap() >= 15 * 3600);
        assert_eq!(t_claude.vel_24h.len(), 12);
        // Aucun point anterieur au dernier reset ni pic transitoire 99 % ne doit figurer dans la courbe.
        assert!(t_claude.points.iter().all(|(ts, _)| *ts >= cycle_start));
        assert!(t_claude.points.iter().all(|(_, u)| *u < 90));

        let t_safe = trajs.iter().find(|t| t.engine == "codex").unwrap();
        assert_eq!(t_safe.wall_status, "safe");
        assert!(t_safe.projected_at_reset_pct.unwrap() < 90);
    }

    #[test]
    fn history_keeps_seven_day_points() {
        let tmp = std::env::temp_dir().join(format!(
            "bridget-hist-7d-{}.jsonl",
            uuid::Uuid::new_v4().simple()
        ));
        let now = 1_796_532_000i64;
        let old_6d = HistoryPoint {
            ts: now - 6 * 86_400,
            sub_id: "claude:test".into(),
            window: "seven_day".into(),
            remaining_percent: 90,
        };
        // La retention est de 90 jours (e3990584) : un point de 8 jours reste, un point de 91 jours part.
        let kept_8d = HistoryPoint {
            ts: now - 8 * 86_400,
            sub_id: "claude:test".into(),
            window: "seven_day".into(),
            remaining_percent: 100,
        };
        let expired_91d = HistoryPoint {
            ts: now - 91 * 86_400,
            sub_id: "claude:test".into(),
            window: "seven_day".into(),
            remaining_percent: 100,
        };
        let body = format!(
            "{}\n{}\n{}\n",
            serde_json::to_string(&expired_91d).unwrap(),
            serde_json::to_string(&kept_8d).unwrap(),
            serde_json::to_string(&old_6d).unwrap()
        );
        std::fs::write(&tmp, body).unwrap();
        let loaded = load_history(&tmp, now);
        assert_eq!(loaded.len(), 2);
        assert_eq!(loaded[0].ts, kept_8d.ts);
        assert_eq!(loaded[1].ts, old_6d.ts);
        let _ = std::fs::remove_file(&tmp);
    }

    #[test]
    fn parse_cursor_and_glm_live_quotas() {
        let now = 1_796_537_000i64;
        let cursor_json: Value = serde_json::json!({
            "billingCycleStart": "1796047813000",
            "billingCycleEnd": "1798639813000",
            "planUsage": {
                "remaining": 1500,
                "limit": 2000,
                "autoPercentUsed": 10,
                "apiPercentUsed": 15,
                "totalPercentUsed": 25
            }
        });
        let cur = parse_cursor_usage_response(&cursor_json, now).expect("cursor parsed");
        assert!(cur.logged_in);
        assert_eq!(cur.windows.len(), 1);
        assert_eq!(cur.windows[0].window, "monthly");
        assert_eq!(cur.windows[0].used_percent, Some(25));
        assert_eq!(cur.windows[0].resets_at, Some(1_798_639_813));

        let glm_json: Value = serde_json::json!({
            "code": 200,
            "data": {
                "level": "max",
                "limits": [
                    {
                        "type": "TIME_LIMIT",
                        "unit": 5,
                        "number": 1,
                        "percentage": 1,
                        "nextResetTime": 1798183276984i64
                    },
                    {
                        "type": "TOKENS_LIMIT",
                        "unit": 3,
                        "number": 5,
                        "percentage": 12,
                        "nextResetTime": 1796555165416i64
                    }
                ]
            },
            "success": true
        });
        let glm = parse_glm_usage_response(&glm_json, now).expect("glm parsed");
        assert!(glm.logged_in);
        assert_eq!(glm.plan_type.as_deref(), Some("Max"));
        assert_eq!(glm.windows.len(), 2);
        let tok_win = glm
            .windows
            .iter()
            .find(|w| w.window == "five_hour")
            .unwrap();
        assert_eq!(tok_win.used_percent, Some(12));
        assert_eq!(tok_win.resets_at, Some(1_796_555_165));
        let mcp_win = glm
            .windows
            .iter()
            .find(|w| w.window == "mcp_monthly")
            .unwrap();
        assert_eq!(mcp_win.used_percent, Some(1));

        // Vérifier que build_trajectories choisit la fenêtre tokens (five_hour) et non mcp_monthly pour GLM.
        let (mat_wins, _) = materialize_windows(
            &glm.windows
                .into_iter()
                .map(|w| (w.window.clone(), w))
                .collect(),
            now,
        );
        let glm_sub = SubscriptionQuota {
            id: "glm:account:glm".into(),
            engine: "glm".into(),
            provider_label: "GLM (gclaude)".into(),
            account_label: "GLM (gclaude)".into(),
            account_email: None,
            logged_in: Some(true),
            machine_id: "cartae".into(),
            machines: vec!["cartae".into()],
            account_id: None,
            connection_ids: vec![],
            plan_type: Some("Max".into()),
            source_state: "live_probe".into(),
            source_label: "Sonde Z.ai GLM (0 jeton)".into(),
            windows: mat_wins,
            credits_balance: None,
            credits_unlimited: false,
            manual_resets_available: None,
            manual_reset_expirations: vec![],
            observed_at: Some(now),
            detail: None,
        };
        let trajs = build_trajectories(&[glm_sub], &[], now);
        assert_eq!(trajs.len(), 1);
        assert_eq!(trajs[0].window, "five_hour");
        assert_eq!(trajs[0].used_percent, 12);
    }

    #[test]
    fn inc_20261206_claude_unknown_allowed_never_inherits_or_blocks_100_percent() {
        let now = 1_796_590_280;
        let dir = std::env::temp_dir().join(format!(
            "bridget-claude-unknown-allowed-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        crate::environment::ensure_private_directory(&dir).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        }
        let path = dir.join("usage-quotas.json");

        // 1) Cas deja present sur disque (cartae) : seven_day 81 % allowed_warning +
        //    unknown 100 % status=allowed -> NE DOIT JAMAIS bloquer le lancement ni afficher unknown 0 %.
        let mut cache = UsageCacheFile {
            version: 1,
            entries: BTreeMap::new(),
            remembered_accounts: BTreeMap::new(),
        };
        let mut wins = BTreeMap::new();
        wins.insert(
            "seven_day".into(),
            CachedWindow {
                window: "seven_day".into(),
                pool: None,
                used_percent: Some(81),
                resets_at: Some(now + 32_000),
                status: "allowed_warning".into(),
                observed_at: now - 120,
                own_used_percent: None,
            },
        );
        wins.insert(
            "unknown".into(),
            CachedWindow {
                window: "unknown".into(),
                pool: None,
                used_percent: Some(100),
                resets_at: None,
                status: "allowed".into(),
                observed_at: now - 40,
                own_used_percent: None,
            },
        );
        cache.entries.insert(
            "claude:monordinateur:default:claude-mac".into(),
            CachedQuotaEntry {
                engine: "claude".into(),
                machine_id: "monordinateur".into(),
                agent_type: "claude-mac".into(),
                connection_id: Some("claude-mac".into()),
                profile_dir: None,
                account_id: None,
                account_email: None,
                logged_in: None,
                plan_type: None,
                source: "claude-stream-json".into(),
                windows: wins.clone(),
                credits_balance: None,
                credits_unlimited: false,
                manual_resets_available: None,
                manual_reset_expirations: Vec::new(),
                auth_checked_at: None,
                observed_at: now - 40,
            },
        );
        save_cache_to(&path, &cache).unwrap();

        let q = routing_quota_from_cache_for_model_at(
            &path,
            "claude-mac",
            "claude",
            "monordinateur",
            None,
            Some("claude-opus-5-5"),
            now,
        )
        .expect("quota claude-mac attendu");
        assert!(
            !q.launch_blocked && !q.exhausted,
            "unknown status=allowed avec used_percent=100 ne doit jamais bloquer claude-mac : {q:?}"
        );

        let (mat, _) = materialize_windows(&wins, now);
        assert!(
            mat.iter().all(|w| w.window != "unknown"),
            "unknown corrompu (allowed + 100 %) doit etre masque dans bridget_usage : {mat:?}"
        );

        // 2) A l'ecriture : un fait sain `unknown=allowed` (used_percent: None) apres un
        //    rejet `unknown=rate_limit_reached` (used_percent: 100) ne doit jamais heriter 100 %.
        let prev = CachedWindow {
            window: "unknown".into(),
            pool: None,
            used_percent: Some(100),
            resets_at: None,
            status: "rate_limit_reached".into(),
            observed_at: now - 600,
            own_used_percent: None,
        };
        let fact_allowed = RateLimitFact {
            window: "unknown".into(),
            used_percent: None,
            resets_at: None,
            status: "allowed".into(),
            credits: None,
        };
        assert_eq!(
            resolve_passive_used_percent(&fact_allowed, Some(&prev), now),
            None
        );

        // Et un seven_day sain (81 %) reste bien conserve quand un stream-json allowed sans % arrive.
        let prev_7d = CachedWindow {
            window: "seven_day".into(),
            pool: None,
            used_percent: Some(81),
            resets_at: Some(now + 32_000),
            status: "allowed_warning".into(),
            observed_at: now - 120,
            own_used_percent: None,
        };
        let fact_7d = RateLimitFact {
            window: "seven_day".into(),
            used_percent: None,
            resets_at: Some(now + 32_000),
            status: "allowed".into(),
            credits: None,
        };
        assert_eq!(
            resolve_passive_used_percent(&fact_7d, Some(&prev_7d), now),
            Some(81)
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn incident_remote_mac_usage_merge_blocks_exhausted_3p_and_keeps_gemini_open() {
        let dir = std::env::temp_dir().join(format!(
            "bridget-usage-remote-merge-{}",
            uuid::Uuid::new_v4().simple()
        ));
        crate::environment::ensure_private_directory(&dir).unwrap();
        let path = dir.join("usage-quotas.json");
        let now = 1_796_716_710i64;

        // 1. Etat initial sur le maitre cartae : entree monordinateur sans email ni 3p-weekly
        //    frais (vieille erreur unknown expiree), et entree locale cartae saine.
        let mut master = UsageCacheFile {
            version: 1,
            entries: BTreeMap::new(),
            remembered_accounts: BTreeMap::new(),
        };
        master.entries.insert(
            "antigravity:cartae:default".into(),
            CachedQuotaEntry {
                engine: "antigravity".into(),
                machine_id: "cartae".into(),
                agent_type: "antigravity-cartae".into(),
                connection_id: Some("antigravity-cartae".into()),
                account_email: Some("compte-b@example.com".into()),
                logged_in: Some(true),
                source: "antigravity_cli_usage".into(),
                observed_at: now - 10,
                windows: BTreeMap::from([(
                    "3p-weekly".into(),
                    CachedWindow {
                        window: "3p-weekly".into(),
                        pool: Some("Claude/GPT".into()),
                        used_percent: Some(23),
                        resets_at: Some(now + 400_000),
                        status: "available".into(),
                        observed_at: now - 10,
                        own_used_percent: None,
                    },
                )]),
                ..Default::default()
            },
        );
        master.entries.insert(
            "antigravity:monordinateur:default".into(),
            CachedQuotaEntry {
                engine: "antigravity".into(),
                machine_id: "monordinateur".into(),
                agent_type: "antigravity-mac".into(),
                connection_id: Some("antigravity-mac".into()),
                source: "daemon_runtime_event".into(),
                observed_at: now - 128_000,
                windows: BTreeMap::from([(
                    "unknown".into(),
                    CachedWindow {
                        window: "unknown".into(),
                        pool: None,
                        used_percent: Some(100),
                        resets_at: None,
                        status: "rate_limit_reached".into(),
                        observed_at: now - 128_000,
                        own_used_percent: None,
                    },
                )]),
                ..Default::default()
            },
        );
        save_cache_to(&path, &master).unwrap();

        // 2. Push montant de la sonde 0-jeton de monordinateur (et tentative ignoree de toucher cartae).
        let mut incoming = UsageCacheFile {
            version: 1,
            entries: BTreeMap::new(),
            remembered_accounts: BTreeMap::new(),
        };
        incoming.entries.insert(
            "antigravity:monordinateur:default".into(),
            CachedQuotaEntry {
                engine: "antigravity".into(),
                machine_id: "monordinateur".into(),
                agent_type: "antigravity-mac".into(),
                connection_id: Some("antigravity-mac".into()),
                account_id: Some("agy:3p-weekly:1797029380|gemini-weekly:1797112468".into()),
                account_email: Some("compte-a@example.com".into()),
                logged_in: Some(true),
                source: "antigravity_cli_usage".into(),
                observed_at: now - 149,
                windows: BTreeMap::from([
                    (
                        "3p-weekly".into(),
                        CachedWindow {
                            window: "3p-weekly".into(),
                            pool: Some("Claude/GPT".into()),
                            used_percent: Some(100),
                            resets_at: Some(now + 312_000),
                            status: "rejected".into(),
                            observed_at: now - 149,
                            own_used_percent: None,
                        },
                    ),
                    (
                        "gemini-weekly".into(),
                        CachedWindow {
                            window: "gemini-weekly".into(),
                            pool: Some("Gemini".into()),
                            used_percent: Some(65),
                            resets_at: Some(now + 395_000),
                            status: "available".into(),
                            observed_at: now - 149,
                            own_used_percent: None,
                        },
                    ),
                ]),
                ..Default::default()
            },
        );
        // Une entree visant `cartae` venant d'un distant ne doit jamais ecraser le maitre.
        incoming.entries.insert(
            "antigravity:cartae:default".into(),
            CachedQuotaEntry {
                engine: "antigravity".into(),
                machine_id: "cartae".into(),
                account_email: Some("spoof@example.com".into()),
                observed_at: now + 5,
                ..Default::default()
            },
        );

        let merged = merge_remote_entries_into_cache_file(&path, &incoming, "cartae").unwrap();
        assert_eq!(merged, 1);

        let after = load_cache_from(&path);
        assert_eq!(
            after.entries["antigravity:cartae:default"]
                .account_email
                .as_deref(),
            Some("compte-b@example.com"),
            "le push distant ne doit jamais ecraser une entree du maitre"
        );

        // 3. Le routeur sur cartae bloque immediatement Claude/GPT (pool 3p) sur antigravity-mac
        //    mais garde Gemini ouvert (65 % utilise = 35 % restant).
        let q_claude = routing_quota_from_cache_for_model_at(
            &path,
            "antigravity-mac",
            "antigravity",
            "monordinateur",
            None,
            Some("claude-sonnet-5-5-high"),
            now,
        )
        .expect("quota 3p attendu");
        assert!(
            q_claude.launch_blocked && q_claude.exhausted,
            "claude-sonnet sur antigravity-mac doit etre bloque des la fusion du push Mac : {q_claude:?}"
        );

        let q_gemini = routing_quota_from_cache_for_model_at(
            &path,
            "antigravity-mac",
            "antigravity",
            "monordinateur",
            None,
            Some("gemini-4-carbon-high"),
            now,
        )
        .expect("quota gemini attendu");
        assert!(
            !q_gemini.launch_blocked && !q_gemini.exhausted,
            "gemini sur antigravity-mac doit rester disponible : {q_gemini:?}"
        );

        // 4. Si monordinateur bascule de compte (ex. coffre Trousseau vers invitee),
        //    les vieilles fenetres 3p-weekly=100% de l'ancien compte sont remplacees proprement.
        let mut switched = UsageCacheFile {
            version: 1,
            entries: BTreeMap::new(),
            remembered_accounts: BTreeMap::new(),
        };
        switched.entries.insert(
            "antigravity:monordinateur:default".into(),
            CachedQuotaEntry {
                engine: "antigravity".into(),
                machine_id: "monordinateur".into(),
                agent_type: "antigravity-mac".into(),
                connection_id: Some("antigravity-mac".into()),
                account_id: Some("agy:3p-weekly:1797172300|gemini-weekly:1797112287".into()),
                account_email: Some("compte-d@example.com".into()),
                logged_in: Some(true),
                source: "antigravity_cli_usage".into(),
                observed_at: now + 30,
                windows: BTreeMap::from([(
                    "3p-weekly".into(),
                    CachedWindow {
                        window: "3p-weekly".into(),
                        pool: Some("Claude/GPT".into()),
                        used_percent: Some(17),
                        resets_at: Some(now + 455_000),
                        status: "available".into(),
                        observed_at: now + 30,
                        own_used_percent: None,
                    },
                )]),
                ..Default::default()
            },
        );
        merge_remote_entries_into_cache_file(&path, &switched, "cartae").unwrap();
        let q_claude_after_switch = routing_quota_from_cache_for_model_at(
            &path,
            "antigravity-mac",
            "antigravity",
            "monordinateur",
            None,
            Some("claude-sonnet-5-5-high"),
            now + 35,
        )
        .expect("quota 3p attendu apres bascule de compte");
        assert!(
            !q_claude_after_switch.launch_blocked && !q_claude_after_switch.exhausted,
            "apres bascule de compte sur monordinateur, le pool 3p du nouveau compte doit etre ouvert"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn incident_macos_isolated_antigravity_probe_never_uses_fake_home() {
        let default_cmd = build_antigravity_probe_cmd("/Users/moi/.local/bin/agy", "");
        assert!(!default_cmd.contains("HOME="));
        assert!(default_cmd.contains("-p /usage --output-format json"));
        assert!(default_cmd.contains("NO_BROWSER=true"));
        assert!(default_cmd.contains("BROWSER=/bin/false"));
        assert!(default_cmd.contains("-u DISPLAY"));
        assert!(default_cmd.contains("-u WAYLAND_DISPLAY"));
        assert!(default_cmd.contains("-u DBUS_SESSION_BUS_ADDRESS"));
        assert!(default_cmd.contains("antigravity-oauth-token-unified"));

        let isolated_cmd = build_antigravity_probe_cmd(
            "/Users/moi/.local/bin/agy",
            "/Users/moi/.cache/bridget-core/provider-accounts/antigravity-gmail-monordinateur/antigravity",
        );
        let darwin_pos = isolated_cmd
            .find("if [ \"$(uname -s)\" = \"Darwin\" ]; then")
            .expect("garde Darwin obligatoire avant tout HOME temporaire");
        let fake_home_pos = isolated_cmd
            .find("HOME=\"$_th\"")
            .expect("branche Linux avec HOME temporaire attendue");
        assert!(
            darwin_pos < fake_home_pos,
            "sur macOS (Darwin), la branche ISOLATED_KEYCHAIN_ONLY doit court-circuiter avant HOME=\"$_th\""
        );
        assert!(isolated_cmd.contains("NO_BROWSER=true"));
        assert!(isolated_cmd.contains("BROWSER=/bin/false"));
        assert!(isolated_cmd.contains("SSH_CLIENT=1"));
        assert!(isolated_cmd.contains("antigravity-oauth-token-unified"));
    }

    #[test]
    fn spec477_claude_fable_50_percent_cap_parsed_isolated_and_nested() {
        let now = 1_796_734_000_i64;
        // 1) Payload réel Anthropic Max 20x : 7j global à 74 % (26 % restant), Fable à 100 % de son plafond 50 %.
        let raw = serde_json::json!({
            "five_hour": null,
            "seven_day": {
                "utilization": 74.0,
                "resets_at": "2026-12-14T06:00:00.472401+00:00"
            },
            "limits": [
                {
                    "group": "weekly",
                    "kind": "weekly_all",
                    "percent": 74,
                    "percent_precise": 74.0,
                    "resets_at": "2026-12-14T06:00:00.472401+00:00",
                    "scope": null
                },
                {
                    "group": "weekly",
                    "kind": "weekly_scoped",
                    "percent": 100,
                    "percent_precise": 100.0,
                    "resets_at": "2026-12-14T06:00:00.472596+00:00",
                    "scope": { "model": { "display_name": "Fable", "id": null } }
                }
            ],
            "weekly_scoped_shares": [
                {
                    "allowance_percent_of_weekly": 50,
                    "limit_index": 1,
                    "used_percent_of_weekly": 50
                }
            ],
            "cedar_ember": {
                "at_limit": true,
                "exhausted": ["seven_day_overage_included"],
                "grants": []
            }
        });
        let parsed = parse_claude_oauth_usage_response(&raw, now).expect("OAuth Claude parsé");
        let w7 = parsed
            .windows
            .iter()
            .find(|w| w.window == "seven_day")
            .expect("fenêtre globale seven_day");
        let wf = parsed
            .windows
            .iter()
            .find(|w| w.window == "seven_day_fable")
            .expect("sous-fenêtre Fable");
        assert_eq!(w7.used_percent, Some(74));
        assert_eq!(w7.status, "available");
        assert_eq!(wf.used_percent, Some(100));
        assert_eq!(wf.status, "rejected");
        assert_eq!(wf.pool.as_deref(), Some("fable"));

        // 2) Contrainte imbriquée (part non additive) : si seven_day est à 90 % (10 % global restant)
        // et Fable à 20 % de son sous-plafond (40 % du 7j encore dans le plafond Fable),
        // Fable ne peut dépenser que min(40, 10) = 10 % du 7j, soit 20 % de son sous-plafond (80 % utilisé).
        let nested_raw = serde_json::json!({
            "seven_day": { "utilization": 90.0, "resets_at": "2026-12-14T06:00:00+00:00" },
            "limits": [
                { "kind": "weekly_all", "percent": 90, "resets_at": "2026-12-14T06:00:00+00:00" },
                { "kind": "weekly_scoped", "percent": 20, "resets_at": "2026-12-14T06:00:00+00:00",
                  "scope": { "model": { "display_name": "Fable" } } }
            ],
            "weekly_scoped_shares": [
                { "allowance_percent_of_weekly": 50, "limit_index": 1, "used_percent_of_weekly": 10 }
            ]
        });
        let nested = parse_claude_oauth_usage_response(&nested_raw, now).expect("nested parsé");
        let wf_nested = nested
            .windows
            .iter()
            .find(|w| w.window == "seven_day_fable")
            .expect("Fable imbriqué");
        assert_eq!(
            wf_nested.used_percent,
            Some(80),
            "Fable doit être borné par la marge restante du pool global seven_day"
        );
        // Le compteur propre du fournisseur reste exposé à côté de l'usage effectif.
        assert_eq!(wf_nested.own_used_percent, Some(20));

        // 3) Routage : Fable épuisé ne bloque PAS Opus, Sonnet ni Haiku ; mais bloque claude-fable-5-2.
        let dir = std::env::temp_dir().join(format!("bridget-spec477-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        crate::environment::ensure_private_directory(&dir).unwrap();
        let path = dir.join("usage-quotas.json");
        let mut cache = UsageCacheFile {
            version: 1,
            entries: BTreeMap::new(),
            remembered_accounts: BTreeMap::new(),
        };
        cache.entries.insert(
            "claude:cartae:default:claude-cartae".into(),
            CachedQuotaEntry {
                engine: "claude".into(),
                machine_id: "cartae".into(),
                agent_type: "claude".into(),
                connection_id: Some("claude-cartae".into()),
                account_email: Some("compte-b@example.com".into()),
                logged_in: Some(true),
                plan_type: Some("Max 20x".into()),
                source: "claude_oauth_usage".into(),
                windows: parsed
                    .windows
                    .iter()
                    .map(|w| (w.window.clone(), w.clone()))
                    .collect(),
                observed_at: now,
                ..Default::default()
            },
        );
        save_cache_to(&path, &cache).unwrap();

        let q_fable = routing_quota_from_cache_for_model_at(
            &path,
            "claude-cartae",
            "claude",
            "cartae",
            None,
            Some("claude-fable-5-2"),
            now,
        )
        .expect("quota Fable");
        assert!(
            q_fable.launch_blocked && q_fable.exhausted,
            "claude-fable-5-2 doit être bloqué"
        );

        for m in ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"] {
            let q_std = routing_quota_from_cache_for_model_at(
                &path,
                "claude-cartae",
                "claude",
                "cartae",
                None,
                Some(m),
                now,
            )
            .expect("quota standard");
            assert!(
                !q_std.launch_blocked && !q_std.exhausted,
                "{m} ne doit PAS être bloqué quand seul le sous-plafond Fable est atteint"
            );
        }

        // 4) Fusion de fenêtres multi-machines : `seven_day_overage_included` ne doit jamais écraser `seven_day`.
        let mut merged_wins = vec![QuotaWindow {
            window: "seven_day".into(),
            label: format_window_label("seven_day"),
            pool: None,
            used_percent: Some(74),
            remaining_percent: Some(26),
            resets_at: Some(now + 400_000),
            status: "available".into(),
            delta_1h: None,
            own_used_percent: None,
            observed_at: Some(now),
        }];
        merge_quota_windows(
            &mut merged_wins,
            vec![QuotaWindow {
                window: "seven_day_overage_included".into(),
                label: format_window_label("seven_day_overage_included"),
                pool: Some("fable".into()),
                used_percent: Some(100),
                remaining_percent: Some(0),
                resets_at: Some(now + 400_000),
                status: "rejected".into(),
                delta_1h: None,
                own_used_percent: None,
                observed_at: Some(now),
            }],
            "claude",
        );
        assert_eq!(merged_wins.len(), 2);
        assert_eq!(merged_wins[0].window, "seven_day");
        assert_eq!(merged_wins[0].remaining_percent, Some(26));
        assert_eq!(merged_wins[1].window, "seven_day_overage_included");
        assert_eq!(merged_wins[1].remaining_percent, Some(0));

        // 5) Provider totals : carte Claude globale (26 %) + carte dédiée Claude · Fable (0 %).
        let sub = SubscriptionQuota {
            id: "claude:account:compte-b@example.com".into(),
            engine: "claude".into(),
            provider_label: "Claude".into(),
            account_label: "compte-b@example.com".into(),
            account_email: Some("compte-b@example.com".into()),
            logged_in: Some(true),
            machine_id: "cartae".into(),
            machines: vec!["cartae".into()],
            account_id: None,
            connection_ids: vec!["claude-cartae".into()],
            plan_type: Some("Max 20x".into()),
            source_state: "live_probe".into(),
            source_label: "Sonde OAuth Claude (0 jeton)".into(),
            windows: merged_wins,
            credits_balance: None,
            credits_unlimited: false,
            manual_resets_available: Some(0),
            manual_reset_expirations: vec![],
            observed_at: Some(now),
            detail: None,
        };
        let totals = build_provider_totals(&[sub]);
        let t_global = totals
            .iter()
            .find(|t| t.key == "claude")
            .expect("total Claude");
        let t_fable = totals
            .iter()
            .find(|t| t.key == "claude-fable")
            .expect("total Claude Fable");
        assert_eq!(t_global.remaining_sum, 26);
        assert_eq!(t_fable.remaining_sum, 0);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn lot1_passive_observation_merges_under_lock_and_corrupt_cache_quarantines() {
        let dir = std::env::temp_dir().join(format!(
            "bridget-lot1-usage-lock-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        }
        let path = dir.join("usage-quotas.json");
        let now = 1_796_810_000_i64;

        // 1) Une entree existante sur disque (ex. autre machine/processus) doit etre preservee
        // lors d'un `record_passive_observation_at`.
        let mut seed = UsageCacheFile {
            version: 1,
            ..Default::default()
        };
        seed.entries.insert(
            "codex::cartae::codex-cartae".into(),
            CachedQuotaEntry {
                engine: "codex".into(),
                machine_id: "cartae".into(),
                agent_type: "codex".into(),
                connection_id: Some("codex-cartae".into()),
                profile_dir: None,
                account_id: Some("acct-cartae".into()),
                account_email: Some("compte-e@example.com".into()),
                logged_in: Some(true),
                plan_type: Some("pro".into()),
                source: "probe".into(),
                windows: BTreeMap::new(),
                credits_balance: None,
                credits_unlimited: false,
                manual_resets_available: None,
                manual_reset_expirations: Vec::new(),
                auth_checked_at: Some(now),
                observed_at: now,
            },
        );
        save_cache_to(&path, &seed).unwrap();

        let fact = RateLimitFact {
            window: "seven_day".into(),
            used_percent: Some(42),
            resets_at: Some(now + 86_400),
            status: "allowed".into(),
            credits: None,
        };
        let mut last_flush = 0_i64;
        let written = record_passive_observation_at(
            &path,
            &mut last_flush,
            "claude",
            "monordinateur",
            "claude",
            Some("claude-monordinateur"),
            None,
            RateLimitSource::ClaudeStreamJson,
            &fact,
            now + 5,
        )
        .unwrap();
        assert!(written);
        let reloaded = load_cache_from(&path);
        assert!(
            reloaded.entries.contains_key("codex::cartae::codex-cartae"),
            "l'entree concurrente sur disque ne doit pas etre ecrasee"
        );
        assert!(
            reloaded
                .entries
                .values()
                .any(|e| e.engine == "claude" && e.machine_id == "monordinateur")
        );

        // 2) Un cache JSON corrompu doit etre mis en quarantaine (*.corrupt-*) au lieu d'etre efface silencieusement.
        std::fs::write(&path, "{corrupt json").unwrap();
        let recovered = load_cache_under_lock(&path).unwrap();
        assert!(recovered.entries.is_empty());
        let has_quarantine = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(Result::ok)
            .any(|e| e.file_name().to_string_lossy().contains(".corrupt-"));
        assert!(
            has_quarantine,
            "le fichier corrompu devait etre mis en quarantaine"
        );

        // 3) Si le verrou est detenu par un autre descripteur, acquire_usage_cache_lock_with_timeout echoue (fail-closed).
        let held =
            acquire_usage_cache_lock_with_timeout(&path, Duration::from_millis(200)).unwrap();
        let busy = acquire_usage_cache_lock_with_timeout(&path, Duration::from_millis(60));
        assert!(
            busy.is_err(),
            "le verrou occupe doit echouer proprement en fail-closed"
        );
        drop(held);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn antigravity_multimachine_merge_is_commutative_and_never_oscillates() {
        let mk_sub = |machine: &str, rem: u8, status: &str, obs: i64| SubscriptionQuota {
            id: format!("antigravity:{machine}:gmail"),
            engine: "antigravity".into(),
            provider_label: "Antigravity".into(),
            machine_id: machine.into(),
            machines: vec![machine.into()],
            connection_ids: vec![format!("account-antigravity-gmail-{machine}")],
            account_id: Some("agy:gmail".into()),
            account_email: Some("compte-a@example.com".into()),
            account_label: "compte-a@example.com".into(),
            plan_type: None,
            logged_in: Some(true),
            source_state: "live_probe".into(),
            source_label: "Sonde Antigravity".into(),
            observed_at: Some(obs),
            windows: vec![QuotaWindow {
                window: "gemini-weekly".into(),
                label: "Gemini 7j".into(),
                used_percent: Some(100 - rem),
                remaining_percent: Some(rem),
                resets_at: Some(1_797_112_468),
                status: status.into(),
                delta_1h: None,
                pool: None,
                own_used_percent: None,
                observed_at: Some(obs),
            }],
            credits_balance: None,
            credits_unlimited: false,
            manual_resets_available: None,
            manual_reset_expirations: Vec::new(),
            detail: None,
        };

        let s_cartae = mk_sub("cartae", 0, "rejected", 1_796_826_493);
        let s_mac = mk_sub("monordinateur", 32, "available", 1_796_826_545);

        let merged_ab =
            deduplicate_shared_accounts(vec![s_cartae.clone(), s_mac.clone()], "cartae");
        let merged_ba = deduplicate_shared_accounts(vec![s_mac, s_cartae], "cartae");

        assert_eq!(merged_ab.len(), 1);
        assert_eq!(merged_ba.len(), 1);
        assert_eq!(merged_ab[0].windows[0].remaining_percent, Some(0));
        assert_eq!(merged_ba[0].windows[0].remaining_percent, Some(0));
        assert_eq!(merged_ab[0].windows[0].status, "rejected");
        assert_eq!(merged_ba[0].windows[0].status, "rejected");

        // Un releve frais (+1 h) apres reset sans resets_at ou plus recent ne doit pas etre bloque
        // par un vieux releve hors ligne a 0 %.
        let s_stale_offline = mk_sub("ksstore", 0, "rejected", 1_796_820_000);
        let s_fresh_reset = mk_sub("cartae", 100, "available", 1_796_826_000);
        let m1 = deduplicate_shared_accounts(
            vec![s_stale_offline.clone(), s_fresh_reset.clone()],
            "cartae",
        );
        let m2 = deduplicate_shared_accounts(vec![s_fresh_reset, s_stale_offline], "cartae");
        assert_eq!(m1[0].windows[0].remaining_percent, Some(100));
        assert_eq!(m2[0].windows[0].remaining_percent, Some(100));
    }

    #[test]
    fn antigravity_stale_window_under_fresh_entry_never_overrides_fresh_host_probe() {
        let now = 1_797_885_000_i64;
        // Reproduit le cas réel : un poste (macbook-m1) a un `entry.observed_at` frais (86 s)
        // mais sa fenêtre `gemini-weekly` date d'il y a 2 h (ou 10 j) sans `resets_at`.
        let stale_2h_window = SubscriptionQuota {
            id: "antigravity:macbook-m1:profile".into(),
            engine: "antigravity".into(),
            provider_label: "Antigravity".into(),
            machine_id: "macbook-m1".into(),
            machines: vec!["macbook-m1".into()],
            connection_ids: vec!["account-antigravity-invitee-macbook-m1".into()],
            account_id: Some("agy:gmail".into()),
            account_email: Some("compte-a@example.com".into()),
            account_label: "compte-a@example.com".into(),
            plan_type: None,
            logged_in: Some(true),
            source_state: "live_probe".into(),
            source_label: "Sonde Antigravity".into(),
            observed_at: Some(now - 86),
            windows: vec![QuotaWindow {
                window: "gemini-weekly".into(),
                label: "Gemini · 7j".into(),
                pool: Some("Gemini".into()),
                used_percent: Some(100),
                remaining_percent: Some(0),
                resets_at: None,
                status: "rate_limit_reached".into(),
                delta_1h: None,
                own_used_percent: None,
                observed_at: Some(now - 7200),
            }],
            credits_balance: None,
            credits_unlimited: false,
            manual_resets_available: None,
            manual_reset_expirations: Vec::new(),
            detail: None,
        };
        let fresh_ksstore = SubscriptionQuota {
            id: "antigravity:ksstore:profile".into(),
            engine: "antigravity".into(),
            provider_label: "Antigravity".into(),
            machine_id: "ksstore".into(),
            machines: vec!["ksstore".into()],
            connection_ids: vec!["account-antigravity-gmail-ksstore".into()],
            account_id: Some("agy:gmail".into()),
            account_email: Some("compte-a@example.com".into()),
            account_label: "compte-a@example.com".into(),
            plan_type: None,
            logged_in: Some(true),
            source_state: "live_probe".into(),
            source_label: "Sonde Antigravity".into(),
            observed_at: Some(now - 21),
            windows: vec![QuotaWindow {
                window: "gemini-weekly".into(),
                label: "Gemini · 7j".into(),
                pool: Some("Gemini".into()),
                used_percent: Some(37),
                remaining_percent: Some(63),
                resets_at: Some(now + 500_000),
                status: "available".into(),
                delta_1h: None,
                own_used_percent: None,
                observed_at: Some(now - 21),
            }],
            credits_balance: None,
            credits_unlimited: false,
            manual_resets_available: None,
            manual_reset_expirations: Vec::new(),
            detail: None,
        };

        let ab = deduplicate_shared_accounts(
            vec![stale_2h_window.clone(), fresh_ksstore.clone()],
            "cartae",
        );
        let ba = deduplicate_shared_accounts(vec![fresh_ksstore, stale_2h_window], "cartae");
        assert_eq!(ab[0].windows[0].remaining_percent, Some(63));
        assert_eq!(ba[0].windows[0].remaining_percent, Some(63));
        assert_eq!(ab[0].windows[0].status, "available");
        assert_eq!(ba[0].windows[0].status, "available");

        // Une fenêtre sans `resets_at` vieille de 10 jours est expirée dans `materialize_windows`
        // et purgée dans `merge_cached_entry`.
        let mut stale_entry = CachedQuotaEntry {
            engine: "antigravity".into(),
            machine_id: "macbook-m1".into(),
            agent_type: "account-antigravity-invitee-macbook-m1".into(),
            connection_id: Some("account-antigravity-invitee-macbook-m1".into()),
            profile_dir: Some("/tmp/prof-mac".into()),
            account_id: None,
            account_email: Some("compte-a@example.com".into()),
            logged_in: Some(true),
            plan_type: None,
            source: "antigravity_cli_usage".into(),
            windows: BTreeMap::from([(
                "gemini-weekly".to_string(),
                CachedWindow {
                    window: "gemini-weekly".into(),
                    pool: Some("Gemini".into()),
                    used_percent: Some(100),
                    resets_at: None,
                    status: "rate_limit_reached".into(),
                    observed_at: now - 10 * 86_400,
                    own_used_percent: None,
                },
            )]),
            credits_balance: None,
            credits_unlimited: false,
            manual_resets_available: None,
            manual_reset_expirations: Vec::new(),
            auth_checked_at: Some(now - 86),
            observed_at: now - 86,
        };
        let (mat, any_live) = materialize_windows(&stale_entry.windows, now);
        assert!(!any_live);
        assert_eq!(mat[0].status, "reset_elapsed");
        assert_eq!(mat[0].remaining_percent, None);

        let mut incoming_empty = stale_entry.clone();
        incoming_empty.windows.clear();
        incoming_empty.observed_at = now;
        assert!(merge_cached_entry(&mut stale_entry, &incoming_empty));
        assert!(
            !stale_entry.windows.contains_key("gemini-weekly"),
            "la fenêtre zombie sans resets_at de 10 jours doit être purgée lors de la fusion"
        );

        // Idempotence : recevoir une fenêtre zombie entrante sur un `dst` sain ne doit ni l'insérer
        // ni retourner `changed = true`.
        let mut clean_dst = incoming_empty.clone();
        let mut zombie_src = incoming_empty.clone();
        zombie_src.windows.insert(
            "gemini-weekly".to_string(),
            CachedWindow {
                window: "gemini-weekly".into(),
                pool: Some("Gemini".into()),
                used_percent: Some(100),
                resets_at: Some(0),
                status: "rate_limit_reached".into(),
                observed_at: now - 10 * 86_400,
                own_used_percent: None,
            },
        );
        assert!(
            !merge_cached_entry(&mut clean_dst, &zombie_src),
            "un zombie entrant sans resets_at valide ne doit pas déclencher d'écriture disque"
        );
        assert!(clean_dst.windows.is_empty());

        // `is_cached_window_expired` couvre 5h, unknown (24h), 7j, 30j, resets_at=Some(0), futur et <= 0.
        let mk_cw = |win: &str, resets: Option<i64>, obs: i64| CachedWindow {
            window: win.into(),
            pool: None,
            used_percent: Some(100),
            resets_at: resets,
            status: "rate_limit_reached".into(),
            observed_at: obs,
            own_used_percent: None,
        };
        assert!(is_cached_window_expired(
            &mk_cw("five_hour", None, now - 5 * 3600),
            now
        ));
        assert!(!is_cached_window_expired(
            &mk_cw("five_hour", None, now - 4 * 3600),
            now
        ));
        assert!(is_cached_window_expired(
            &mk_cw("unknown", Some(0), now - 24 * 3600),
            now
        ));
        assert!(is_cached_window_expired(
            &mk_cw("seven_day_fable", None, now - 7 * 86_400),
            now
        ));
        assert!(!is_cached_window_expired(
            &mk_cw("monthly", None, now - 10 * 86_400),
            now
        ));
        assert!(is_cached_window_expired(
            &mk_cw("monthly", None, now - 30 * 86_400),
            now
        ));
        assert!(!is_cached_window_expired(
            &mk_cw("gemini-weekly", None, now + 60),
            now
        ));
        assert!(!is_cached_window_expired(
            &mk_cw("gemini-weekly", None, 0),
            now
        ));

        // Commutativité sur 3 machines à `remaining_percent` égal : la plus fraîche sur `observed_at` gagne.
        let mk_eq = |machine: &str, rem: u8, obs: i64| SubscriptionQuota {
            id: format!("antigravity:{machine}:eq"),
            engine: "antigravity".into(),
            provider_label: "Antigravity".into(),
            machine_id: machine.into(),
            machines: vec![machine.into()],
            connection_ids: vec![format!("conn-{machine}")],
            account_id: Some("agy:eq".into()),
            account_email: Some("eq@example.com".into()),
            account_label: "eq@example.com".into(),
            plan_type: None,
            logged_in: Some(true),
            source_state: "live_probe".into(),
            source_label: "Sonde".into(),
            observed_at: Some(obs),
            windows: vec![QuotaWindow {
                window: "gemini-weekly".into(),
                label: "Gemini · 7j".into(),
                pool: Some("Gemini".into()),
                used_percent: Some(100 - rem),
                remaining_percent: Some(rem),
                resets_at: Some(now + 400_000),
                status: "available".into(),
                delta_1h: None,
                own_used_percent: None,
                observed_at: Some(obs),
            }],
            credits_balance: None,
            credits_unlimited: false,
            manual_resets_available: None,
            manual_reset_expirations: Vec::new(),
            detail: None,
        };
        let m1 = mk_eq("m1", 50, now - 2000);
        let m2 = mk_eq("m2", 50, now - 500);
        let m3 = mk_eq("m3", 80, now);
        let ord_123 = deduplicate_shared_accounts(vec![m1.clone(), m2.clone(), m3.clone()], "m1");
        let ord_213 = deduplicate_shared_accounts(vec![m2, m1, m3], "m1");
        assert_eq!(
            ord_123[0].windows[0].remaining_percent,
            ord_213[0].windows[0].remaining_percent
        );
        assert_eq!(ord_123[0].windows[0].remaining_percent, Some(50));

        // `update_remembered_accounts` préserve le `w.observed_at` de chaque fenêtre au lieu de le
        // rajeunir avec `s.observed_at`.
        let mut mem_cache = UsageCacheFile {
            version: 1,
            ..Default::default()
        };
        let sub_with_old_win = SubscriptionQuota {
            id: "antigravity:cartae:rem".into(),
            engine: "antigravity".into(),
            provider_label: "Antigravity".into(),
            machine_id: "cartae".into(),
            machines: vec!["cartae".into()],
            connection_ids: vec!["antigravity-cartae".into()],
            account_id: Some("agy:rem".into()),
            account_email: Some("rem@example.com".into()),
            account_label: "rem@example.com".into(),
            plan_type: None,
            logged_in: Some(true),
            source_state: "live_probe".into(),
            source_label: "Sonde".into(),
            observed_at: Some(now),
            windows: vec![QuotaWindow {
                window: "gemini-weekly".into(),
                label: "Gemini · 7j".into(),
                pool: Some("Gemini".into()),
                used_percent: Some(100),
                remaining_percent: Some(0),
                resets_at: None,
                status: "rate_limit_reached".into(),
                delta_1h: None,
                own_used_percent: None,
                observed_at: Some(now - 6 * 86_400),
            }],
            credits_balance: None,
            credits_unlimited: false,
            manual_resets_available: None,
            manual_reset_expirations: Vec::new(),
            detail: None,
        };
        assert!(update_remembered_accounts(
            &mut mem_cache,
            &[sub_with_old_win],
            now
        ));
        let rem_entry = mem_cache
            .remembered_accounts
            .get("antigravity:rem@example.com")
            .expect("compte mémorisé");
        assert_eq!(
            rem_entry.windows["gemini-weekly"].observed_at,
            now - 6 * 86_400
        );
    }

    #[test]
    fn yield_inputs_merges_windows_across_multiple_connections_of_same_account() {
        let dir = std::env::temp_dir().join(format!(
            "bridget-yield-multi-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        }
        let path = dir.join("usage-quotas.json");
        let now = 1_797_885_000_i64;
        let mut cache = UsageCacheFile {
            version: 1,
            ..Default::default()
        };
        cache.entries.insert(
            "antigravity:monordinateur:profile:/tmp/prof-mon".into(),
            CachedQuotaEntry {
                engine: "antigravity".into(),
                machine_id: "monordinateur".into(),
                agent_type: "account-antigravity-gmail-monordinateur".into(),
                connection_id: Some("account-antigravity-gmail-monordinateur".into()),
                profile_dir: Some("/tmp/prof-mon".into()),
                account_id: None,
                account_email: Some("compte-b@example.com".into()),
                logged_in: Some(true),
                plan_type: None,
                source: "antigravity_cli_usage".into(),
                windows: BTreeMap::from([(
                    "gemini-weekly".to_string(),
                    CachedWindow {
                        window: "gemini-weekly".into(),
                        pool: Some("Gemini".into()),
                        used_percent: Some(100),
                        resets_at: None,
                        status: "rate_limit_reached".into(),
                        observed_at: now - 9 * 86_400,
                        own_used_percent: None,
                    },
                )]),
                credits_balance: None,
                credits_unlimited: false,
                manual_resets_available: None,
                manual_reset_expirations: Vec::new(),
                auth_checked_at: Some(now - 100),
                observed_at: now - 100,
            },
        );
        cache.entries.insert(
            "antigravity:ksstore:default".into(),
            CachedQuotaEntry {
                engine: "antigravity".into(),
                machine_id: "ksstore".into(),
                agent_type: "antigravity".into(),
                connection_id: Some("antigravity-ksstore".into()),
                profile_dir: None,
                account_id: None,
                account_email: Some("compte-b@example.com".into()),
                logged_in: Some(true),
                plan_type: None,
                source: "antigravity_cli_usage".into(),
                windows: BTreeMap::from([(
                    "gemini-weekly".to_string(),
                    CachedWindow {
                        window: "gemini-weekly".into(),
                        pool: Some("Gemini".into()),
                        used_percent: Some(37),
                        resets_at: Some(now + 500_000),
                        status: "available".into(),
                        observed_at: now - 20,
                        own_used_percent: None,
                    },
                )]),
                credits_balance: None,
                credits_unlimited: false,
                manual_resets_available: None,
                manual_reset_expirations: Vec::new(),
                auth_checked_at: Some(now - 20),
                observed_at: now - 20,
            },
        );
        save_cache_to(&path, &cache).unwrap();

        // Même quand la connexion périmée apparaît en premier, la fenêtre fraîche de ksstore prime.
        let inputs = yield_inputs_for_connections(
            &path,
            "antigravity",
            &[
                (
                    "account-antigravity-gmail-monordinateur".into(),
                    "monordinateur".into(),
                    Some("/tmp/prof-mon".into()),
                ),
                ("antigravity-ksstore".into(), "ksstore".into(), None),
            ],
            now,
        );
        assert_eq!(inputs.len(), 1);
        let gem = inputs[0]
            .windows
            .iter()
            .find(|w| w.window == "gemini-weekly")
            .expect("fenêtre gemini-weekly fusionnée");
        assert_eq!(gem.remaining_percent, 63);
        assert_eq!(gem.status, "available");

        let _ = std::fs::remove_dir_all(&dir);
    }
}
