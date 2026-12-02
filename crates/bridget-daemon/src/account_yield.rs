//! Arbitre multi-comptes « Zéro gâchis » (Spec 321).
//!
//! Calcule à 0 jeton, à partir du cache `usage-quotas.json` et de la politique
//! persistée dans `account-arbitrage.json`, quel compte d'un même fournisseur
//! est le plus intéressant à consommer selon :
//! - la disponibilité immédiate (`5h` / `7j`, filtrée par pool sur Antigravity) ;
//! - la pression de péremption (`% restant` vs temps avant `resets_at`) ;
//! - les `banked resets` (`manual_resets_available` et `manual_reset_expirations`) ;
//! - la capacité relative du plan (`Max 20x`, `Pro`, `Max 5x`, `Plus`) ;
//! - une hystérésis anti-ping-pong (`last_chosen`).
//!
//! Complexité : O(C * W) avec C <= 32 comptes et W <= 8 fenêtres.

use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};

pub(crate) const ARBITRAGE_FILE_VERSION: u16 = 1;
pub(crate) const DEFAULT_HYSTERESIS_MARGIN: u16 = 30;
pub(crate) const DEFAULT_MIN_5H_REMAINING_PERCENT: u8 = 10;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ArbitrageMode {
    #[default]
    Auto,
    Relay,
    Manual,
}

impl ArbitrageMode {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Auto => "auto",
            Self::Relay => "relay",
            Self::Manual => "manual",
        }
    }

    pub(crate) fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "auto" | "optimal" | "zero_waste" | "zero-waste" => Some(Self::Auto),
            "relay" | "relais" => Some(Self::Relay),
            "manual" | "manuel" | "pinned" => Some(Self::Manual),
            _ => None,
        }
    }
}

fn default_hysteresis_margin() -> u16 {
    DEFAULT_HYSTERESIS_MARGIN
}

fn default_min_5h_remaining() -> u8 {
    DEFAULT_MIN_5H_REMAINING_PERCENT
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub(crate) struct EngineArbitragePolicy {
    #[serde(default)]
    pub mode: ArbitrageMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pinned_account: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub relay_order: Vec<String>,
    #[serde(default = "default_hysteresis_margin")]
    pub hysteresis_margin: u16,
    #[serde(default = "default_min_5h_remaining")]
    pub min_5h_remaining_percent: u8,
}

impl Default for EngineArbitragePolicy {
    fn default() -> Self {
        Self {
            mode: ArbitrageMode::Auto,
            pinned_account: None,
            relay_order: Vec::new(),
            hysteresis_margin: DEFAULT_HYSTERESIS_MARGIN,
            min_5h_remaining_percent: DEFAULT_MIN_5H_REMAINING_PERCENT,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub(crate) struct LastAccountChoice {
    pub account_key: String,
    pub connection_id: String,
    pub chosen_at: i64,
    pub score: u16,
    pub reason: String,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ModelTier {
    Tier1 = 1,
    Tier2 = 2,
    Tier3 = 3,
}

impl ModelTier {
    pub(crate) fn as_u8(self) -> u8 {
        match self {
            Self::Tier1 => 1,
            Self::Tier2 => 2,
            Self::Tier3 => 3,
        }
    }

    pub(crate) fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "1" | "tier1" | "tier_1" | "elite" | "élite" => Some(Self::Tier1),
            "2" | "tier2" | "tier_2" | "courant" | "standard" => Some(Self::Tier2),
            "3" | "tier3" | "tier_3" | "eco" | "éco" | "batch" => Some(Self::Tier3),
            _ => None,
        }
    }
}

fn default_guard_window_days() -> u32 {
    30
}
fn default_guard_min_samples() -> u32 {
    5
}
fn default_guard_min_first_pass_pct() -> u8 {
    55
}
fn default_guard_max_avg_iters_tenths() -> u16 {
    18
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub(crate) struct EmpiricalGuardConfig {
    #[serde(default = "default_guard_window_days")]
    pub window_days: u32,
    #[serde(default = "default_guard_min_samples")]
    pub min_samples: u32,
    #[serde(default = "default_guard_min_first_pass_pct")]
    pub min_first_pass_rate_pct: u8,
    /// Seuil moyen d'itérations en dixièmes (18 = 1,8 itération/tâche).
    #[serde(default = "default_guard_max_avg_iters_tenths")]
    pub max_avg_iterations_tenths: u16,
}

impl Default for EmpiricalGuardConfig {
    fn default() -> Self {
        Self {
            window_days: default_guard_window_days(),
            min_samples: default_guard_min_samples(),
            min_first_pass_rate_pct: default_guard_min_first_pass_pct(),
            max_avg_iterations_tenths: default_guard_max_avg_iters_tenths(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub(crate) struct ModelEmpiricalStats {
    pub model: String,
    pub engine: String,
    pub tier: ModelTier,
    pub tier_override: bool,
    pub samples: u32,
    pub completed: u32,
    pub first_pass_rate_pct: Option<u8>,
    pub avg_iterations_tenths: Option<u16>,
    pub drain_blocked: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub suggestion: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub(crate) struct AccountArbitrageFile {
    #[serde(default = "default_version")]
    pub version: u16,
    #[serde(default)]
    pub updated_at: i64,
    #[serde(default)]
    pub policies: BTreeMap<String, EngineArbitragePolicy>,
    #[serde(default)]
    pub last_chosen: BTreeMap<String, LastAccountChoice>,
    #[serde(default)]
    pub model_tiers: BTreeMap<String, ModelTier>,
    #[serde(default)]
    pub empirical_guard: EmpiricalGuardConfig,
}

fn default_version() -> u16 {
    ARBITRAGE_FILE_VERSION
}

impl Default for AccountArbitrageFile {
    fn default() -> Self {
        Self {
            version: ARBITRAGE_FILE_VERSION,
            updated_at: 0,
            policies: BTreeMap::new(),
            last_chosen: BTreeMap::new(),
            model_tiers: BTreeMap::new(),
            empirical_guard: EmpiricalGuardConfig::default(),
        }
    }
}

impl AccountArbitrageFile {
    pub(crate) fn policy_for(&self, engine: &str, machine_id: Option<&str>) -> EngineArbitragePolicy {
        let eng = engine.to_ascii_lowercase();
        if let Some(m) = machine_id {
            let scoped = format!("{eng}@{m}");
            if let Some(p) = self.policies.get(&scoped) {
                return p.clone();
            }
        }
        self.policies.get(&eng).cloned().unwrap_or_default()
    }

    pub(crate) fn last_chosen_for(&self, engine: &str, pool: &str) -> Option<&LastAccountChoice> {
        let key = format!("{}:{}", engine.to_ascii_lowercase(), pool);
        self.last_chosen.get(&key)
    }

    pub(crate) fn record_choice(&mut self, engine: &str, pool: &str, choice: LastAccountChoice) {
        let key = format!("{}:{}", engine.to_ascii_lowercase(), pool);
        self.updated_at = choice.chosen_at;
        self.last_chosen.insert(key, choice);
    }

    pub(crate) fn effective_tier(&self, model: &str) -> (ModelTier, bool) {
        if let Some(tier) = self.model_tiers.get(model).copied() {
            return (tier, true);
        }
        let lower = model.to_ascii_lowercase();
        if let Some((_, tier)) = self
            .model_tiers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(model))
        {
            return (*tier, true);
        }
        (default_model_tier(&lower), false)
    }
}

/// Heuristique initiale modifiable en 1 clic dans `account-arbitrage.json`.
pub(crate) fn default_model_tier(model_lower: &str) -> ModelTier {
    if model_lower.contains("opus")
        || model_lower.contains("fable")
        || model_lower.contains("neo")
        || model_lower.contains("gemini-3.1-pro")
        || model_lower.contains("gemini-3-pro")
        || model_lower.contains("astra")
    {
        ModelTier::Tier1
    } else if model_lower.contains("haiku")
        || model_lower.contains("mini")
        || model_lower.contains("flash-lite")
        || model_lower.contains("spark")
    {
        ModelTier::Tier3
    } else {
        ModelTier::Tier2
    }
}

/// Évalue le garde-fou empirique sur un modèle à partir de ses statistiques réelles (30 j).
pub(crate) fn evaluate_model_guard(
    model: &str,
    engine: &str,
    tier: ModelTier,
    tier_override: bool,
    samples: u32,
    completed: u32,
    first_pass_ok: u32,
    total_iterations: u32,
    cfg: &EmpiricalGuardConfig,
) -> ModelEmpiricalStats {
    let first_pass_rate_pct = (samples > 0).then(|| ((first_pass_ok * 100) / samples).min(100) as u8);
    let avg_iterations_tenths =
        (samples > 0).then(|| ((total_iterations * 10) / samples).min(999) as u16);

    let mut drain_blocked = false;
    let mut suggestion = None;
    if samples >= cfg.min_samples {
        let low_fp = first_pass_rate_pct.is_some_and(|p| p < cfg.min_first_pass_rate_pct);
        let high_iter = avg_iterations_tenths.is_some_and(|t| t > cfg.max_avg_iterations_tenths);
        if low_fp || high_iter {
            drain_blocked = true;
            let fp_txt = first_pass_rate_pct
                .map(|p| format!("{p} % au 1er coup"))
                .unwrap_or_default();
            let it_txt = avg_iterations_tenths
                .map(|t| format!("{}.{} it./tâche", t / 10, t % 10))
                .unwrap_or_default();
            let next_tier = match tier {
                ModelTier::Tier1 => "envisager Palier 2",
                ModelTier::Tier2 => "envisager Palier 3",
                ModelTier::Tier3 => "vérifier les prompts/gates",
            };
            suggestion = Some(format!(
                "Vidage de quota suspendu ({fp_txt}, {it_txt} sur {samples} tâches) : {next_tier}"
            ));
        }
    }
    ModelEmpiricalStats {
        model: model.to_string(),
        engine: engine.to_string(),
        tier,
        tier_override,
        samples,
        completed,
        first_pass_rate_pct,
        avg_iterations_tenths,
        drain_blocked,
        suggestion,
    }
}

/// Indique si un modèle est autorisé à absorber du vidage de quota pour une exigence de palier donnée.
pub(crate) fn model_allows_quota_drain(
    tier: ModelTier,
    required_tier: ModelTier,
    drain_blocked: bool,
) -> bool {
    !drain_blocked && tier <= required_tier
}

/// Collecte les statistiques empiriques des N derniers jours depuis `bridget.db` (sans bloquer).
pub(crate) fn collect_model_empirical_stats(
    db_path: &Path,
    arbitrage: &AccountArbitrageFile,
    declared_models: &[(String, String)], // (engine, model)
    now: i64,
) -> Vec<ModelEmpiricalStats> {
    let cutoff = now.saturating_sub(i64::from(arbitrage.empirical_guard.window_days) * 86_400);
    // (samples, completed, first_pass_ok, total_iterations)
    let mut agg: BTreeMap<(String, String), (u32, u32, u32, u32)> = BTreeMap::new();
    for (eng, model) in declared_models {
        agg.entry((eng.to_ascii_lowercase(), model.clone())).or_default();
    }

    if let Ok(conn) = rusqlite::Connection::open_with_flags(
        db_path,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
    ) {
        let _ = conn.busy_timeout(std::time::Duration::from_millis(250));
        // 1. Statistiques de tâches natives terminées dans la fenêtre.
        if let Ok(mut stmt) = conn.prepare(
            "SELECT lower(COALESCE(engine, '')), COALESCE(model, ''), status
             FROM native_tasks
             WHERE updated_at >= ?1
               AND model IS NOT NULL AND model != ''
               AND status IN ('completed', 'failed')",
        ) && let Ok(rows) = stmt.query_map([cutoff], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
            ))
        }) {
            for row in rows.flatten() {
                let (eng, model, status) = row;
                let entry = agg.entry((eng, model)).or_default();
                entry.0 += 1;
                entry.3 += 1;
                if status == "completed" {
                    entry.1 += 1;
                    entry.2 += 1;
                }
            }
        }
        // 2. Affiner avec les étapes de convergence des graphes (vraies itérations avant approve).
        if let Ok(mut stmt) = conn.prepare(
            "SELECT payload FROM native_graphs WHERE updated_at >= ?1",
        ) && let Ok(rows) = stmt.query_map([cutoff], |r| r.get::<_, String>(0))
        {
            for raw in rows.flatten() {
                let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) else {
                    continue;
                };
                let Some(steps) = val.get("steps").and_then(|v| v.as_array()) else {
                    continue;
                };
                for step in steps {
                    let Some(cs) = step.get("convergence_state") else {
                        continue;
                    };
                    let iters = cs
                        .get("iterations")
                        .and_then(|v| v.as_array())
                        .map(Vec::len)
                        .unwrap_or(0) as u32;
                    if iters == 0 {
                        continue;
                    }
                    let model = step
                        .pointer("/delegation/model")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .trim()
                        .to_string();
                    if model.is_empty() {
                        continue;
                    }
                    let eng = step
                        .pointer("/delegation/engine")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_ascii_lowercase();
                    let phase = cs.get("phase").and_then(|v| v.as_str()).unwrap_or("");
                    if !matches!(phase, "approved" | "exhausted" | "failed") {
                        continue;
                    }
                    let entry = agg.entry((eng, model)).or_default();
                    entry.0 += 1;
                    entry.3 += iters;
                    if phase == "approved" {
                        entry.1 += 1;
                        if iters == 1 {
                            entry.2 += 1;
                        }
                    }
                }
            }
        }
    }

    agg.into_iter()
        .map(|((eng, model), (samples, completed, first_pass, total_iters))| {
            let (tier, tier_override) = arbitrage.effective_tier(&model);
            evaluate_model_guard(
                &model,
                &eng,
                tier,
                tier_override,
                samples,
                completed,
                first_pass,
                total_iters,
                &arbitrage.empirical_guard,
            )
        })
        .collect()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct YieldWindowSample {
    pub window: String,
    pub pool: Option<String>,
    pub remaining_percent: u8,
    pub resets_at: Option<i64>,
    pub status: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct AccountYieldInput {
    pub account_key: String,
    pub account_label: String,
    pub account_email: Option<String>,
    pub connection_ids: Vec<String>,
    pub machines: Vec<String>,
    pub logged_in: bool,
    pub enabled: bool,
    pub plan_type: Option<String>,
    pub credits_unlimited: bool,
    pub manual_resets_available: u32,
    pub manual_reset_expirations: Vec<i64>,
    pub windows: Vec<YieldWindowSample>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub(crate) struct AccountYieldScore {
    pub account_key: String,
    pub account_label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account_email: Option<String>,
    pub connection_ids: Vec<String>,
    pub machines: Vec<String>,
    pub eligible: bool,
    pub score: u16,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remaining_7d_percent: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remaining_5h_percent: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_reset_7d_at: Option<i64>,
    pub manual_resets_available: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_banked_expiration_at: Option<i64>,
    pub banked_reset_ready: bool,
    pub hysteresis_applied: bool,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub(crate) struct EngineArbitrageRecommendation {
    pub engine: String,
    pub pool: String,
    pub pool_label: String,
    pub mode: ArbitrageMode,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub recommended_account_key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub recommended_label: Option<String>,
    pub reason: String,
    pub accounts_count: usize,
    pub eligible_count: usize,
    pub banked_reset_ready_accounts: Vec<String>,
    pub ranking: Vec<AccountYieldScore>,
}

pub(crate) fn default_arbitrage_path() -> PathBuf {
    if let Ok(path) = std::env::var("BRIDGET_ARBITRAGE_PATH")
        && !path.trim().is_empty()
    {
        return PathBuf::from(path);
    }
    let home = std::env::var("HOME").unwrap_or_else(|_| "/tmp".to_string());
    PathBuf::from(home)
        .join(".cache")
        .join("bridget-core")
        .join("account-arbitrage.json")
}

pub(crate) fn arbitrage_path_for_registry(registry_path: &Path) -> PathBuf {
    if let Ok(path) = std::env::var("BRIDGET_ARBITRAGE_PATH")
        && !path.trim().is_empty()
    {
        return PathBuf::from(path);
    }
    registry_path
        .parent()
        .map(|p| p.join("account-arbitrage.json"))
        .unwrap_or_else(default_arbitrage_path)
}

pub(crate) fn load_arbitrage_file(path: &Path) -> AccountArbitrageFile {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str::<AccountArbitrageFile>(&raw).ok())
        .unwrap_or_default()
}

pub(crate) fn save_arbitrage_file(path: &Path, file: &AccountArbitrageFile) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("create_dir_all: {e}"))?;
    }
    let bytes = serde_json::to_vec_pretty(file).map_err(|e| format!("serialize: {e}"))?;
    bridget_transport::fsutil::write_private_file_atomic(path, &bytes)
        .map_err(|e| format!("write_private_file_atomic: {e}"))
}

pub(crate) fn pool_for_model(engine: &str, model: Option<&str>) -> &'static str {
    if !engine.eq_ignore_ascii_case("antigravity") {
        return "default";
    }
    let Some(m) = model.map(|s| s.to_ascii_lowercase()) else {
        return "gemini";
    };
    if m.contains("claude")
        || m.contains("sonnet")
        || m.contains("opus")
        || m.contains("haiku")
        || m.contains("gpt")
        || m.contains("o3")
        || m.contains("o4")
    {
        "3p"
    } else {
        "gemini"
    }
}

pub(crate) fn pool_display_label(engine: &str, pool: &str) -> String {
    if engine.eq_ignore_ascii_case("antigravity") {
        match pool {
            "3p" => "Claude/GPT".to_string(),
            _ => "Gemini".to_string(),
        }
    } else {
        match engine.to_ascii_lowercase().as_str() {
            "claude" => "Claude".to_string(),
            "codex" => "Codex".to_string(),
            "cursor" => "Cursor".to_string(),
            other => other.to_string(),
        }
    }
}

fn plan_multiplier(plan_type: Option<&str>) -> f64 {
    let Some(raw) = plan_type else {
        return 1.0;
    };
    let lower = raw.to_ascii_lowercase();
    if lower.contains("20x") || lower.contains("enterprise") {
        1.5
    } else if lower.contains("pro") || lower.contains("team") {
        1.35
    } else if lower.contains("5x") || lower.contains("max") {
        1.2
    } else {
        1.0
    }
}

fn window_matches_pool(engine: &str, pool: &str, win: &YieldWindowSample) -> bool {
    if !engine.eq_ignore_ascii_case("antigravity") {
        return true;
    }
    let w = win.window.to_ascii_lowercase();
    let p = win
        .pool
        .as_deref()
        .unwrap_or("")
        .to_ascii_lowercase();
    match pool {
        "3p" => w.starts_with("3p") || p.contains("claude") || p.contains("gpt"),
        _ => w.starts_with("gemini") || p.contains("gemini"),
    }
}

fn is_short_window(win: &YieldWindowSample) -> bool {
    let w = win.window.to_ascii_lowercase();
    w.contains("5h") || w.contains("five_hour") || w.contains("300m")
}

fn is_long_window(win: &YieldWindowSample) -> bool {
    let w = win.window.to_ascii_lowercase();
    w.contains("7j")
        || w.contains("7d")
        || w.contains("weekly")
        || w.contains("seven_day")
        || w.contains("10080m")
        || w.contains("secondary")
}

fn effective_remaining(win: &YieldWindowSample, now: i64) -> u8 {
    if win.resets_at.is_some_and(|at| at > 0 && at <= now) {
        100
    } else if matches!(win.status.as_str(), "rejected" | "rate_limit_reached") {
        0
    } else {
        win.remaining_percent.min(100)
    }
}

fn matches_account_selector(input: &AccountYieldInput, selector: &str) -> bool {
    let sel = selector.trim();
    if sel.is_empty() {
        return false;
    }
    if input.account_key.eq_ignore_ascii_case(sel)
        || input.account_label.eq_ignore_ascii_case(sel)
        || input
            .account_email
            .as_deref()
            .is_some_and(|e| e.eq_ignore_ascii_case(sel))
    {
        return true;
    }
    input
        .connection_ids
        .iter()
        .any(|cid| cid.eq_ignore_ascii_case(sel))
}

fn format_duration_compact(secs: i64) -> String {
    let s = secs.max(0);
    let hours = s / 3600;
    if hours >= 48 {
        let days = hours / 24;
        let rem_h = hours % 24;
        if rem_h > 0 {
            format!("{days}j {rem_h}h")
        } else {
            format!("{days}j")
        }
    } else if hours >= 1 {
        format!("{hours}h")
    } else {
        format!("{} min", (s / 60).max(1))
    }
}

/// Calcule le classement d'arbitrage « Zéro gâchis » pour un `(engine, pool)`.
pub(crate) fn score_account_snapshots(
    engine: &str,
    pool: &str,
    inputs: &[AccountYieldInput],
    policy: &EngineArbitragePolicy,
    last_chosen: Option<&LastAccountChoice>,
    now: i64,
) -> EngineArbitrageRecommendation {
    let mut raw_rows: Vec<(AccountYieldScore, bool, Option<usize>)> =
        Vec::with_capacity(inputs.len());
    let mut any_healthy_5h = false;

    // 1re passe : extraire les métriques fenêtres + disponibilité 5h/7j.
    struct Extracted<'a> {
        input: &'a AccountYieldInput,
        rem_7d: Option<u8>,
        reset_7d: Option<i64>,
        rem_5h: Option<u8>,
        eligible: bool,
        penalize_5h: bool,
        next_banked_exp: Option<i64>,
        banked_ready: bool,
        relay_idx: Option<usize>,
    }

    let mut extracted = Vec::with_capacity(inputs.len());
    for input in inputs {
        let mut rem_5h: Option<u8> = None;
        let mut rem_7d: Option<u8> = None;
        let mut reset_7d: Option<i64> = None;

        for win in &input.windows {
            if !window_matches_pool(engine, pool, win) {
                continue;
            }
            let rem = effective_remaining(win, now);
            let future_reset = win.resets_at.filter(|at| *at > now);
            if is_short_window(win) {
                rem_5h = Some(rem_5h.map_or(rem, |prev| prev.min(rem)));
            } else if is_long_window(win) || rem_7d.is_none() {
                rem_7d = Some(rem);
                reset_7d = future_reset;
            }
        }

        let exhausted_7d = rem_7d == Some(0) && !input.credits_unlimited;
        let eligible = input.logged_in && !exhausted_7d;
        let penalize_5h = rem_5h.is_some_and(|r| r < policy.min_5h_remaining_percent);
        if eligible && !penalize_5h {
            any_healthy_5h = true;
        }

        let next_banked_exp = input
            .manual_reset_expirations
            .iter()
            .copied()
            .filter(|exp| *exp > now)
            .min();
        let banked_ready = input.manual_resets_available > 0
            && rem_7d.is_some_and(|r| r <= 15);
        let relay_idx = policy
            .relay_order
            .iter()
            .position(|sel| matches_account_selector(input, sel));

        extracted.push(Extracted {
            input,
            rem_7d,
            reset_7d,
            rem_5h,
            eligible,
            penalize_5h,
            next_banked_exp,
            banked_ready,
            relay_idx,
        });
    }

    for ex in extracted {
        let apply_5h_penalty = ex.penalize_5h && any_healthy_5h;
        let is_last = last_chosen
            .is_some_and(|lc| matches_account_selector(ex.input, &lc.account_key));
        let mut hysteresis_applied = false;

        let (score, reason) = if !ex.input.logged_in {
            (0_u16, "Hors session active (non connecté)".to_string())
        } else if !ex.eligible {
            let r = match ex.reset_7d {
                Some(at) => format!("Quota 7j épuisé (reset dans {})", format_duration_compact(at - now)),
                None => "Quota 7j épuisé".to_string(),
            };
            (0_u16, r)
        } else {
            match policy.mode {
                ArbitrageMode::Manual => {
                    let pinned_match = policy
                        .pinned_account
                        .as_deref()
                        .is_some_and(|sel| matches_account_selector(ex.input, sel));
                    if pinned_match {
                        (1000_u16, "Compte épinglé (mode Manuel)".to_string())
                    } else if policy.pinned_account.is_none() && ex.input.enabled {
                        (600_u16, "Compte actif (mode Manuel)".to_string())
                    } else {
                        (100_u16, "En réserve (mode Manuel)".to_string())
                    }
                }
                ArbitrageMode::Relay => {
                    let base = match ex.relay_idx {
                        Some(idx) => 900_i32.saturating_sub((idx as i32) * 100),
                        None => 200_i32,
                    };
                    let adjusted = if apply_5h_penalty {
                        (base - 350).max(50)
                    } else {
                        base
                    };
                    let reason = match ex.relay_idx {
                        Some(0) if !apply_5h_penalty => "Relais #1 (prioritaire)".to_string(),
                        Some(idx) if apply_5h_penalty => format!(
                            "Relais #{} ralenti (fenêtre 5h à {} %)",
                            idx + 1,
                            ex.rem_5h.unwrap_or(0)
                        ),
                        Some(idx) => format!("Relais #{} (repli)", idx + 1),
                        None => "Hors ordre de relais".to_string(),
                    };
                    (adjusted.clamp(1, 1000) as u16, reason)
                }
                ArbitrageMode::Auto => {
                    let rem7 = ex.rem_7d.unwrap_or(50) as f64;
                    let plan_mult = plan_multiplier(ex.input.plan_type.as_deref());

                    // 1. Pression de péremption 7j : % restant + proximité du reset.
                    let (expiry_urgency, burn_rate_score, burn_rate_pct_h) = match ex.reset_7d {
                        Some(at) if at > now => {
                            let hours_left = ((at - now).max(3600) as f64) / 3600.0;
                            let usable_factor = (rem7 / 5.0).min(1.0);
                            let urgency =
                                (1.0 - (hours_left / 168.0).min(1.0)) * 280.0 * usable_factor;
                            let rate = rem7 / hours_left;
                            let rate_pts = (rate / 2.5).min(1.0) * 260.0;
                            (urgency, rate_pts, Some(rate))
                        }
                        _ => (0.0, 0.0, None),
                    };

                    // 2. Marge disponible pondérée par le plan.
                    let headroom = (rem7 / 100.0) * 100.0 * plan_mult;

                    // 3. Pression des banked resets et de leur date d'expiration.
                    let mut banked_pts = 0.0_f64;
                    if ex.input.manual_resets_available > 0 {
                        let days_to_exp = ex
                            .next_banked_exp
                            .map(|exp| ((exp - now).max(3600) as f64) / 86400.0)
                            .unwrap_or(30.0);
                        let resets_f = (ex.input.manual_resets_available.min(4)) as f64;
                        let exp_urgency = (14.0 / days_to_exp.max(3.5)).min(3.5);
                        if rem7 > 5.0 {
                            // Il faut vider la fenêtre courante pour pouvoir consommer le reset avant expiration.
                            banked_pts = (resets_f * exp_urgency * 95.0).min(340.0);
                        } else {
                            // Quasi vide : finir les derniers % pour rendre le reset déclenchable.
                            banked_pts = (resets_f * exp_urgency * 40.0).min(140.0);
                        }
                    }

                    let mut total = (expiry_urgency + burn_rate_score + headroom + banked_pts).round() as i32;
                    if apply_5h_penalty {
                        total -= 420;
                    } else if is_last {
                        total += i32::from(policy.hysteresis_margin);
                        hysteresis_applied = true;
                    }
                    let final_score = total.clamp(1, 1000) as u16;

                    let mut parts = Vec::new();
                    if ex.banked_ready {
                        parts.push(format!(
                            "{} reset(s) en banque prêt(s)",
                            ex.input.manual_resets_available
                        ));
                    } else if ex.input.manual_resets_available > 0 {
                        if let Some(exp) = ex.next_banked_exp {
                            parts.push(format!(
                                "{} reset(s) en banque (exp. dans {})",
                                ex.input.manual_resets_available,
                                format_duration_compact(exp - now)
                            ));
                        } else {
                            parts.push(format!(
                                "{} reset(s) en banque",
                                ex.input.manual_resets_available
                            ));
                        }
                    }
                    if let Some(r7) = ex.rem_7d {
                        if let Some(at) = ex.reset_7d {
                            let dur = format_duration_compact(at - now);
                            if let Some(rate) = burn_rate_pct_h {
                                parts.push(format!("{r7} % avant reset dans {dur} ({rate:.2} %/h)"));
                            } else {
                                parts.push(format!("{r7} % avant reset dans {dur}"));
                            }
                        } else {
                            parts.push(format!("{r7} % restants"));
                        }
                    }
                    if apply_5h_penalty {
                        parts.push(format!("5h bas ({} %)", ex.rem_5h.unwrap_or(0)));
                    }
                    if parts.is_empty() {
                        parts.push("Quota non exposé (disponible)".to_string());
                    }
                    (final_score, parts.join(" · "))
                }
            }
        };

        raw_rows.push((
            AccountYieldScore {
                account_key: ex.input.account_key.clone(),
                account_label: ex.input.account_label.clone(),
                account_email: ex.input.account_email.clone(),
                connection_ids: ex.input.connection_ids.clone(),
                machines: ex.input.machines.clone(),
                eligible: ex.eligible,
                score,
                remaining_7d_percent: ex.rem_7d,
                remaining_5h_percent: ex.rem_5h,
                next_reset_7d_at: ex.reset_7d,
                manual_resets_available: ex.input.manual_resets_available,
                next_banked_expiration_at: ex.next_banked_exp,
                banked_reset_ready: ex.banked_ready,
                hysteresis_applied,
                reason,
            },
            ex.input.enabled,
            ex.relay_idx,
        ));
    }

    raw_rows.sort_by(|(a, a_en, _), (b, b_en, _)| {
        b.eligible
            .cmp(&a.eligible)
            .then_with(|| b.score.cmp(&a.score))
            .then_with(|| b_en.cmp(a_en))
            .then_with(|| a.account_label.cmp(&b.account_label))
    });

    let ranking: Vec<AccountYieldScore> = raw_rows.into_iter().map(|(row, _, _)| row).collect();
    let eligible_count = ranking.iter().filter(|r| r.eligible).count();
    let banked_reset_ready_accounts: Vec<String> = ranking
        .iter()
        .filter(|r| r.banked_reset_ready)
        .map(|r| r.account_label.clone())
        .collect();

    let best = ranking.iter().find(|r| r.eligible);
    let (recommended_account_key, recommended_label, reason) = match best {
        Some(winner) => (
            Some(winner.account_key.clone()),
            Some(winner.account_label.clone()),
            winner.reason.clone(),
        ),
        None => (
            None,
            None,
            "Aucun compte éligible disponible sur ce pool".to_string(),
        ),
    };

    EngineArbitrageRecommendation {
        engine: engine.to_ascii_lowercase(),
        pool: pool.to_string(),
        pool_label: pool_display_label(engine, pool),
        mode: policy.mode,
        recommended_account_key,
        recommended_label,
        reason,
        accounts_count: ranking.len(),
        eligible_count,
        banked_reset_ready_accounts,
        ranking,
    }
}

/// Construit les recommandations d'arbitrage pour tous les fournisseurs présents dans un `UsageReport`.
pub(crate) fn recommendations_from_subscriptions(
    subscriptions: &[crate::usage_quotas::SubscriptionQuota],
    arbitrage: &AccountArbitrageFile,
    now: i64,
) -> Vec<EngineArbitrageRecommendation> {
    let mut by_engine: BTreeMap<String, Vec<&crate::usage_quotas::SubscriptionQuota>> =
        BTreeMap::new();
    for sub in subscriptions {
        let eng = sub.engine.to_ascii_lowercase();
        if !matches!(eng.as_str(), "antigravity" | "claude" | "codex" | "cursor") {
            continue;
        }
        by_engine.entry(eng).or_default().push(sub);
    }

    let mut out = Vec::new();
    for (engine, subs) in by_engine {
        let inputs: Vec<AccountYieldInput> = subs
            .iter()
            .map(|s| {
                let account_key = s
                    .account_email
                    .clone()
                    .or_else(|| s.account_id.clone())
                    .unwrap_or_else(|| s.id.clone());
                let windows = s
                    .windows
                    .iter()
                    .map(|w| YieldWindowSample {
                        window: w.window.clone(),
                        pool: w.pool.clone(),
                        remaining_percent: w.remaining_percent.unwrap_or_else(|| {
                            if w.status == "rejected" { 0 } else { 100 }
                        }),
                        resets_at: w.resets_at,
                        status: w.status.clone(),
                    })
                    .collect();
                AccountYieldInput {
                    account_key,
                    account_label: s.account_label.clone(),
                    account_email: s.account_email.clone(),
                    connection_ids: s.connection_ids.clone(),
                    machines: s.machines.clone(),
                    logged_in: s.logged_in.unwrap_or(s.source_state != "disconnected" && s.source_state != "inactive_cached"),
                    enabled: s.source_state != "inactive_cached" && s.source_state != "disconnected",
                    plan_type: s.plan_type.clone(),
                    credits_unlimited: s.credits_unlimited,
                    manual_resets_available: s.manual_resets_available.unwrap_or(0),
                    manual_reset_expirations: s.manual_reset_expirations.clone(),
                    windows,
                }
            })
            .collect();

        let pools: &[&str] = if engine == "antigravity" {
            &["gemini", "3p"]
        } else {
            &["default"]
        };
        let policy = arbitrage.policy_for(&engine, None);
        for pool in pools {
            let last = arbitrage.last_chosen_for(&engine, pool);
            let rec = score_account_snapshots(&engine, pool, &inputs, &policy, last, now);
            out.push(rec);
        }
    }
    out
}

/// Retourne une map `connection_id -> rang (0 = meilleur)` pour départager les comptes actifs
/// d'un même fournisseur lors du routage dans `native_delegation.rs`.
/// Retourne une map vide s'il n'y a pas au moins 2 comptes distincts pour ce moteur.
pub(crate) fn routing_priority_for_connections(
    usage_cache_path: &Path,
    arbitrage_path: &Path,
    engine: &str,
    model: Option<&str>,
    candidate_connections: &[(String, String, Option<String>)], // (connection_id, machine_id, profile_dir)
    now: i64,
) -> (HashMap<String, usize>, Option<LastAccountChoice>) {
    let inputs = crate::usage_quotas::yield_inputs_for_connections(
        usage_cache_path,
        engine,
        candidate_connections,
        now,
    );
    if inputs.len() < 2 {
        return (HashMap::new(), None);
    }
    let pool = pool_for_model(engine, model);
    let arb = load_arbitrage_file(arbitrage_path);
    let policy = arb.policy_for(engine, None);
    let last = arb.last_chosen_for(engine, pool);
    let rec = score_account_snapshots(engine, pool, &inputs, &policy, last, now);

    let mut ranks = HashMap::new();
    for (idx, row) in rec.ranking.iter().enumerate() {
        for cid in &row.connection_ids {
            ranks.entry(cid.clone()).or_insert(idx);
        }
    }
    let top_choice = rec.ranking.first().filter(|r| r.eligible).and_then(|r| {
        r.connection_ids.first().map(|cid| LastAccountChoice {
            account_key: r.account_key.clone(),
            connection_id: cid.clone(),
            chosen_at: now,
            score: r.score,
            reason: r.reason.clone(),
        })
    });
    (ranks, top_choice)
}

/// Cache mémoire (TTL 5 min) des statistiques empiriques par modèle lues depuis `bridget.db`.
pub(crate) fn collect_model_empirical_stats_cached(
    db_path: &Path,
    arbitrage: &AccountArbitrageFile,
    declared_models: &[(String, String)],
    now: i64,
) -> Vec<ModelEmpiricalStats> {
    use std::sync::{Mutex, OnceLock};
    struct CachedStats {
        db_path: PathBuf,
        arb_updated_at: i64,
        computed_at: i64,
        stats: Vec<ModelEmpiricalStats>,
    }
    static CACHE: OnceLock<Mutex<Option<CachedStats>>> = OnceLock::new();
    let lock = CACHE.get_or_init(|| Mutex::new(None));
    if let Ok(guard) = lock.lock()
        && let Some(c) = guard.as_ref()
        && c.db_path == db_path
        && c.arb_updated_at == arbitrage.updated_at
        && now.saturating_sub(c.computed_at) < 300
        && c.stats.len() >= declared_models.len()
    {
        return c.stats.clone();
    }
    let stats = collect_model_empirical_stats(db_path, arbitrage, declared_models, now);
    if let Ok(mut guard) = lock.lock() {
        *guard = Some(CachedStats {
            db_path: db_path.to_path_buf(),
            arb_updated_at: arbitrage.updated_at,
            computed_at: now,
            stats: stats.clone(),
        });
    }
    stats
}

/// Persiste `last_chosen` dans `account-arbitrage.json` uniquement si le compte change
/// ou si le dernier enregistrement date de plus de 60 s (zéro bruit disque).
pub(crate) fn record_routing_choice_throttled(
    arbitrage_path: &Path,
    engine: &str,
    pool: &str,
    choice: LastAccountChoice,
) {
    let mut file = load_arbitrage_file(arbitrage_path);
    if let Some(prev) = file.last_chosen_for(engine, pool)
        && prev.account_key == choice.account_key
        && choice.chosen_at.saturating_sub(prev.chosen_at) < 60
    {
        return;
    }
    file.record_choice(engine, pool, choice);
    let _ = save_arbitrage_file(arbitrage_path, &file);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mk_account(
        key: &str,
        rem_7d: u8,
        reset_in_hours: i64,
        rem_5h: u8,
        banked: u32,
        banked_exp_in_days: Option<i64>,
        plan: Option<&str>,
        now: i64,
    ) -> AccountYieldInput {
        AccountYieldInput {
            account_key: key.to_string(),
            account_label: key.to_string(),
            account_email: Some(key.to_string()),
            connection_ids: vec![format!("conn-{key}")],
            machines: vec!["cartae".to_string()],
            logged_in: true,
            enabled: true,
            plan_type: plan.map(str::to_string),
            credits_unlimited: false,
            manual_resets_available: banked,
            manual_reset_expirations: banked_exp_in_days
                .map(|d| vec![now + d * 86400])
                .unwrap_or_default(),
            windows: vec![
                YieldWindowSample {
                    window: "five_hour".into(),
                    pool: None,
                    remaining_percent: rem_5h,
                    resets_at: Some(now + 3 * 3600),
                    status: "available".into(),
                },
                YieldWindowSample {
                    window: "seven_day".into(),
                    pool: None,
                    remaining_percent: rem_7d,
                    resets_at: Some(now + reset_in_hours * 3600),
                    status: if rem_7d == 0 { "rejected" } else { "available" }.into(),
                },
            ],
        }
    }

    #[test]
    fn spec321_prefers_account_expiring_sooner_to_avoid_wasting_tokens() {
        let now = 1_800_000_000;
        let acc_a = mk_account("a@ex.com", 80, 120, 100, 0, None, Some("Pro"), now);
        let acc_b = mk_account("b@ex.com", 35, 18, 100, 0, None, Some("Pro"), now);
        let rec = score_account_snapshots(
            "codex",
            "default",
            &[acc_a, acc_b],
            &EngineArbitragePolicy::default(),
            None,
            now,
        );
        assert_eq!(rec.recommended_account_key.as_deref(), Some("b@ex.com"));
        assert!(rec.ranking[0].score > rec.ranking[1].score);
        assert!(rec.reason.contains("18h"));
    }

    #[test]
    fn spec321_prioritizes_account_with_expiring_banked_reset() {
        let now = 1_800_000_000;
        let acc_a = mk_account("no-banked@ex.com", 75, 100, 100, 0, None, Some("Max 20x"), now);
        let acc_b = mk_account("with-banked@ex.com", 75, 100, 100, 1, Some(7), Some("Max 20x"), now);
        let rec = score_account_snapshots(
            "claude",
            "default",
            &[acc_a, acc_b],
            &EngineArbitragePolicy::default(),
            None,
            now,
        );
        assert_eq!(
            rec.recommended_account_key.as_deref(),
            Some("with-banked@ex.com")
        );
        assert!(rec.reason.contains("reset(s) en banque"));
    }

    #[test]
    fn spec321_flags_banked_reset_ready_when_window_almost_empty() {
        let now = 1_800_000_000;
        let acc = mk_account("ready@ex.com", 8, 96, 100, 1, Some(10), Some("Max 20x"), now);
        let rec = score_account_snapshots(
            "claude",
            "default",
            &[acc],
            &EngineArbitragePolicy::default(),
            None,
            now,
        );
        assert!(rec.ranking[0].banked_reset_ready);
        assert_eq!(rec.banked_reset_ready_accounts, vec!["ready@ex.com"]);
    }

    #[test]
    fn spec321_avoids_saturated_5h_and_exhausted_7d_accounts() {
        let now = 1_800_000_000;
        let acc_exhausted = mk_account("empty@ex.com", 0, 10, 100, 0, None, None, now);
        let acc_5h_low = mk_account("hot5h@ex.com", 40, 12, 4, 0, None, None, now);
        let acc_healthy = mk_account("healthy@ex.com", 65, 96, 95, 0, None, None, now);
        let rec = score_account_snapshots(
            "claude",
            "default",
            &[acc_exhausted, acc_5h_low, acc_healthy],
            &EngineArbitragePolicy::default(),
            None,
            now,
        );
        assert_eq!(
            rec.recommended_account_key.as_deref(),
            Some("healthy@ex.com")
        );
        assert!(!rec.ranking.iter().find(|r| r.account_key == "empty@ex.com").unwrap().eligible);
    }

    #[test]
    fn spec321_antigravity_separates_gemini_and_3p_pools() {
        let now = 1_800_000_000;
        let acc_a = AccountYieldInput {
            account_key: "a@example.com".into(),
            account_label: "a@example.com".into(),
            account_email: Some("a@example.com".into()),
            connection_ids: vec!["agy-a".into()],
            machines: vec!["cartae".into()],
            logged_in: true,
            enabled: true,
            plan_type: None,
            credits_unlimited: false,
            manual_resets_available: 0,
            manual_reset_expirations: Vec::new(),
            windows: vec![
                YieldWindowSample {
                    window: "gemini-weekly".into(),
                    pool: Some("Gemini".into()),
                    remaining_percent: 40,
                    resets_at: Some(now + 12 * 3600),
                    status: "available".into(),
                },
                YieldWindowSample {
                    window: "3p-weekly".into(),
                    pool: Some("Claude/GPT".into()),
                    remaining_percent: 0,
                    resets_at: Some(now + 48 * 3600),
                    status: "rejected".into(),
                },
            ],
        };
        let acc_b = AccountYieldInput {
            account_key: "b@example.com".into(),
            account_label: "b@example.com".into(),
            account_email: Some("b@example.com".into()),
            connection_ids: vec!["agy-b".into()],
            machines: vec!["cartae".into()],
            logged_in: true,
            enabled: true,
            plan_type: None,
            credits_unlimited: false,
            manual_resets_available: 0,
            manual_reset_expirations: Vec::new(),
            windows: vec![
                YieldWindowSample {
                    window: "gemini-weekly".into(),
                    pool: Some("Gemini".into()),
                    remaining_percent: 85,
                    resets_at: Some(now + 140 * 3600),
                    status: "available".into(),
                },
                YieldWindowSample {
                    window: "3p-weekly".into(),
                    pool: Some("Claude/GPT".into()),
                    remaining_percent: 60,
                    resets_at: Some(now + 80 * 3600),
                    status: "available".into(),
                },
            ],
        };
        assert_eq!(pool_for_model("antigravity", Some("gemini-3.1-pro")), "gemini");
        assert_eq!(pool_for_model("antigravity", Some("claude-sonnet-5-5")), "3p");

        let rec_gem = score_account_snapshots(
            "antigravity",
            "gemini",
            &[acc_a.clone(), acc_b.clone()],
            &EngineArbitragePolicy::default(),
            None,
            now,
        );
        let rec_3p = score_account_snapshots(
            "antigravity",
            "3p",
            &[acc_a, acc_b],
            &EngineArbitragePolicy::default(),
            None,
            now,
        );
        assert_eq!(rec_gem.recommended_account_key.as_deref(), Some("a@example.com"));
        assert_eq!(rec_3p.recommended_account_key.as_deref(), Some("b@example.com"));
    }

    #[test]
    fn spec321_hysteresis_and_manual_and_relay_modes() {
        let now = 1_800_000_000;
        let acc_a = mk_account("a@ex.com", 60, 72, 100, 0, None, None, now);
        let acc_b = mk_account("b@ex.com", 62, 70, 100, 0, None, None, now);
        let last = LastAccountChoice {
            account_key: "a@ex.com".into(),
            connection_id: "conn-a@ex.com".into(),
            chosen_at: now - 60,
            score: 300,
            reason: "prev".into(),
        };
        let rec_hyst = score_account_snapshots(
            "claude",
            "default",
            &[acc_a.clone(), acc_b.clone()],
            &EngineArbitragePolicy::default(),
            Some(&last),
            now,
        );
        assert_eq!(rec_hyst.recommended_account_key.as_deref(), Some("a@ex.com"));
        assert!(rec_hyst.ranking[0].hysteresis_applied);

        let manual = EngineArbitragePolicy {
            mode: ArbitrageMode::Manual,
            pinned_account: Some("b@ex.com".into()),
            ..Default::default()
        };
        let rec_man = score_account_snapshots(
            "claude",
            "default",
            &[acc_a.clone(), acc_b.clone()],
            &manual,
            Some(&last),
            now,
        );
        assert_eq!(rec_man.recommended_account_key.as_deref(), Some("b@ex.com"));

        let relay = EngineArbitragePolicy {
            mode: ArbitrageMode::Relay,
            relay_order: vec!["a@ex.com".into(), "b@ex.com".into()],
            ..Default::default()
        };
        let rec_rel = score_account_snapshots(
            "claude",
            "default",
            &[acc_a, acc_b],
            &relay,
            None,
            now,
        );
        assert_eq!(rec_rel.recommended_account_key.as_deref(), Some("a@ex.com"));
    }

    #[test]
    fn spec321_empirical_guard_suspends_drain_and_protects_tier1() {
        let cfg = EmpiricalGuardConfig::default();
        // Modèle Tier 2 sain : autorisé pour tâche Tier 2, INTERDIT pour tâche Tier 1.
        let healthy_t2 = evaluate_model_guard(
            "gpt-6.2-sol",
            "codex",
            ModelTier::Tier2,
            false,
            10,
            9,
            8,
            11,
            &cfg,
        );
        assert!(!healthy_t2.drain_blocked);
        assert_eq!(healthy_t2.first_pass_rate_pct, Some(80));
        assert!(model_allows_quota_drain(
            healthy_t2.tier,
            ModelTier::Tier2,
            healthy_t2.drain_blocked
        ));
        assert!(!model_allows_quota_drain(
            healthy_t2.tier,
            ModelTier::Tier1,
            healthy_t2.drain_blocked
        ));

        // Modèle dégradé (40% 1er coup, 2.1 it/tâche sur 10 tâches) : garde-fou bloque même sur Tier 2.
        let degraded = evaluate_model_guard(
            "gpt-6.2-sol",
            "codex",
            ModelTier::Tier2,
            false,
            10,
            7,
            4,
            21,
            &cfg,
        );
        assert!(degraded.drain_blocked);
        assert!(degraded.suggestion.as_deref().unwrap().contains("suspendu"));
        assert!(!model_allows_quota_drain(
            degraded.tier,
            ModelTier::Tier2,
            degraded.drain_blocked
        ));
    }
}
