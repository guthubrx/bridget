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
            "1" | "tier1" | "tier_1" | "s" | "frontier" | "elite" | "élite" => Some(Self::Tier1),
            "2" | "tier2" | "tier_2" | "a" | "courant" | "standard" => Some(Self::Tier2),
            "3" | "tier3" | "tier_3" | "b" | "c" | "light" | "micro" | "eco" | "éco" | "batch" => {
                Some(Self::Tier3)
            }
            _ => None,
        }
    }

    pub(crate) fn from_capability_class(c: bridget_transport::protocol::CapabilityClass) -> Self {
        match c {
            bridget_transport::protocol::CapabilityClass::S => Self::Tier1,
            bridget_transport::protocol::CapabilityClass::A => Self::Tier2,
            bridget_transport::protocol::CapabilityClass::B
            | bridget_transport::protocol::CapabilityClass::C => Self::Tier3,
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

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
pub(crate) struct SubscriptionProfileMeta {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan_label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub monthly_price: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub currency: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reset_url: Option<String>,
    /// Fin de la période payée (renouvellement ou fin si résilié), en secondes Unix.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub renewal_at: Option<i64>,
    /// Résilié chez le fournisseur : l'abonnement s'arrête à `renewal_at`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cancelled: Option<bool>,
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
    #[serde(default)]
    pub subscription_profiles: BTreeMap<String, SubscriptionProfileMeta>,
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
            subscription_profiles: BTreeMap::new(),
        }
    }
}

impl AccountArbitrageFile {
    pub(crate) fn policy_for(
        &self,
        engine: &str,
        machine_id: Option<&str>,
    ) -> EngineArbitragePolicy {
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

    pub(crate) fn profile_for(
        &self,
        engine: &str,
        account_key: &str,
    ) -> Option<&SubscriptionProfileMeta> {
        let scoped = format!(
            "{}:{}",
            engine.to_ascii_lowercase(),
            account_key.to_ascii_lowercase()
        );
        self.subscription_profiles
            .get(&scoped)
            .or_else(|| self.subscription_profiles.get(account_key))
            .or_else(|| {
                self.subscription_profiles
                    .iter()
                    .find(|(k, _)| {
                        k.eq_ignore_ascii_case(&scoped) || k.eq_ignore_ascii_case(account_key)
                    })
                    .map(|(_, v)| v)
            })
    }

    pub(crate) fn effective_tier(&self, model: &str) -> (ModelTier, bool) {
        let (settings, from_file, _) = crate::instance_settings::settings_snapshot_nonblocking();
        if from_file || !settings.classes.is_empty() {
            let (cls, unclassified) = settings.classify_model(model);
            if !unclassified {
                return (ModelTier::from_capability_class(cls), true);
            }
        }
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
    let is_low_effort = model_lower.ends_with("-low") || model_lower.contains("-low-");
    let is_elite_family = model_lower.contains("opus")
        || model_lower.contains("fable")
        || model_lower.contains("astra")
        || model_lower.contains("gemini-4-neon")
        || model_lower.contains("gemini-4-carbon")
        || model_lower.contains("gemini-4-hydrogen")
        || model_lower.contains("gemini-pro-orchestrator")
        || model_lower.contains("gemini-3.1-pro")
        || model_lower.contains("gemini-3-pro")
        || model_lower.contains("neo");

    let is_mini = model_lower.contains("-mini")
        || model_lower.contains("_mini")
        || model_lower.starts_with("mini-")
        || model_lower == "mini";
    if is_elite_family && !is_low_effort {
        ModelTier::Tier1
    } else if model_lower.contains("haiku")
        || is_mini
        || model_lower.contains("flash")
        || model_lower.contains("spark")
        || model_lower.contains("luna")
        || model_lower.contains("terra")
        || model_lower.contains("gpt-oss")
        || model_lower == "composer-1"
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
    let first_pass_rate_pct =
        (samples > 0).then(|| ((first_pass_ok * 100) / samples).min(100) as u8);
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
        agg.entry((eng.to_ascii_lowercase(), model.clone()))
            .or_default();
    }

    if let Ok(conn) = rusqlite::Connection::open_with_flags(
        db_path,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
    ) {
        let _ = conn.busy_timeout(std::time::Duration::from_millis(250));
        // Lecture directe de `convergence_metrics_raw` (indexée sur `finished_at`, < 1 ms).
        // On ignore `cancelled` (annulation humaine, pas un défaut du modèle).
        if let Ok(mut stmt) = conn.prepare(
            "SELECT lower(producer_engine), producer_model, outcome, iterations_used
             FROM convergence_metrics_raw
             WHERE finished_at >= ?1
               AND producer_model != ''
               AND outcome != 'cancelled'",
        ) && let Ok(rows) = stmt.query_map([cutoff], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, i64>(3)?,
            ))
        }) {
            for row in rows.flatten() {
                let (eng, model, outcome, iters_raw) = row;
                let iters = iters_raw.max(1) as u32;
                let entry = agg.entry((eng, model)).or_default();
                entry.0 += 1;
                entry.3 += iters;
                if matches!(outcome.as_str(), "approved" | "completed") {
                    entry.1 += 1;
                    if iters == 1 {
                        entry.2 += 1;
                    }
                }
            }
        }
    }

    agg.into_iter()
        .map(
            |((eng, model), (samples, completed, first_pass, total_iters))| {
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
            },
        )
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
    #[serde(default)]
    pub ends_at: Option<i64>,
    pub account_key: String,
    pub account_label: String,
    pub account_email: Option<String>,
    pub connection_ids: Vec<String>,
    pub machines: Vec<String>,
    pub logged_in: bool,
    pub enabled: bool,
    pub plan_type: Option<String>,
    #[serde(default)]
    pub monthly_price: Option<u32>,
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
    pub logged_in: bool,
    pub enabled: bool,
    pub eligible: bool,
    pub is_recommended: bool,
    pub score: u16,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub plan_label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub monthly_price: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub currency: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reset_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub renewal_at: Option<i64>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub subscription_cancelled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remaining_7d_percent: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remaining_5h_percent: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_reset_7d_at: Option<i64>,
    pub manual_resets_available: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_banked_expiration_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub manual_reset_expirations: Vec<i64>,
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub disconnected_note: Option<String>,
    pub accounts_count: usize,
    pub eligible_count: usize,
    pub banked_reset_ready_accounts: Vec<String>,
    pub ranking: Vec<AccountYieldScore>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub(crate) struct ProviderPlanPreset {
    pub label: &'static str,
    pub monthly_price: u32,
    pub currency: &'static str,
    pub note: &'static str,
}

/// Catalogue des paliers d'abonnements 2026 proposés en 1 clic dans l'écran des jauges.
pub(crate) fn provider_plan_presets() -> BTreeMap<&'static str, Vec<ProviderPlanPreset>> {
    let mut map = BTreeMap::new();
    map.insert(
        "codex",
        vec![
            ProviderPlanPreset {
                label: "Free",
                monthly_price: 0,
                currency: "$",
                note: "Accès de base",
            },
            ProviderPlanPreset {
                label: "Go",
                monthly_price: 8,
                currency: "$",
                note: "Entrée de gamme",
            },
            ProviderPlanPreset {
                label: "Plus",
                monthly_price: 20,
                currency: "$",
                note: "Fenêtres 5h + 7j",
            },
            ProviderPlanPreset {
                label: "Team",
                monthly_price: 30,
                currency: "$",
                note: "Équipe / siège",
            },
            ProviderPlanPreset {
                label: "Pro 100",
                monthly_price: 100,
                currency: "$",
                note: "Pro intermédiaire",
            },
            ProviderPlanPreset {
                label: "Pro 200",
                monthly_price: 200,
                currency: "$",
                note: "Pro intensif",
            },
            ProviderPlanPreset {
                label: "Pro 500",
                monthly_price: 500,
                currency: "$",
                note: "Capacité maximale",
            },
        ],
    );
    map.insert(
        "claude",
        vec![
            ProviderPlanPreset {
                label: "Pro",
                monthly_price: 20,
                currency: "$",
                note: "Référence 1x",
            },
            ProviderPlanPreset {
                label: "Team",
                monthly_price: 30,
                currency: "$",
                note: "Équipe / siège",
            },
            ProviderPlanPreset {
                label: "Max 5x",
                monthly_price: 100,
                currency: "$",
                note: "5x Pro (5h + 7j)",
            },
            ProviderPlanPreset {
                label: "Ultra",
                monthly_price: 200,
                currency: "$",
                note: "ex-Max 20x · 10x hebdo",
            },
        ],
    );
    map.insert(
        "antigravity",
        vec![
            ProviderPlanPreset {
                label: "Gratuit",
                monthly_price: 0,
                currency: "$",
                note: "Quotas de base",
            },
            ProviderPlanPreset {
                label: "AI Plus",
                monthly_price: 8,
                currency: "$",
                note: "Google AI Plus",
            },
            ProviderPlanPreset {
                label: "AI Pro",
                monthly_price: 20,
                currency: "$",
                note: "Google AI Pro",
            },
            ProviderPlanPreset {
                label: "AI Ultra 100",
                monthly_price: 100,
                currency: "$",
                note: "5x AI Pro",
            },
            ProviderPlanPreset {
                label: "AI Ultra 200",
                monthly_price: 200,
                currency: "$",
                note: "20x AI Pro",
            },
        ],
    );
    map.insert(
        "cursor",
        vec![
            ProviderPlanPreset {
                label: "Free",
                monthly_price: 0,
                currency: "$",
                note: "Accès limité",
            },
            ProviderPlanPreset {
                label: "Plus",
                monthly_price: 8,
                currency: "$",
                note: "Modèles natifs",
            },
            ProviderPlanPreset {
                label: "Pro (legacy)",
                monthly_price: 20,
                currency: "$",
                note: "Ancien forfait Pro",
            },
            ProviderPlanPreset {
                label: "Premium",
                monthly_price: 30,
                currency: "$",
                note: "Claude + GPT inclus",
            },
            ProviderPlanPreset {
                label: "Pro+",
                monthly_price: 60,
                currency: "$",
                note: "Pool étendu",
            },
            ProviderPlanPreset {
                label: "Super",
                monthly_price: 100,
                currency: "$",
                note: "4x usage intensif",
            },
            ProviderPlanPreset {
                label: "Ultra",
                monthly_price: 200,
                currency: "$",
                note: "20x agents lourds",
            },
        ],
    );
    map
}

/// Infère le forfait, le prix indicatif et l'URL officielle de gestion des resets d'un abonnement.
pub(crate) fn infer_subscription_meta(
    engine: &str,
    plan_type: Option<&str>,
    override_meta: Option<&SubscriptionProfileMeta>,
) -> (Option<String>, Option<u32>, Option<String>, Option<String>) {
    let eng = engine.to_ascii_lowercase();
    let raw_plan = plan_type.map(str::trim).filter(|s| !s.is_empty());
    let lower = raw_plan.unwrap_or("").to_ascii_lowercase();

    let (def_label, def_price, def_cur, def_url): (
        Option<String>,
        Option<u32>,
        Option<String>,
        Option<String>,
    ) = match eng.as_str() {
        "claude" => {
            // « Max 20x » est l'ancien nom du forfait Claude « Ultra ».
            let (lbl, price) = if lower.contains("20x") || lower.contains("ultra") {
                (Some("Ultra".to_string()), Some(200))
            } else if lower.contains("5x") || lower == "max" {
                (Some("Max 5x".to_string()), Some(100))
            } else if lower.contains("team") {
                (Some("Team".to_string()), Some(30))
            } else if lower.contains("pro") {
                (Some("Pro".to_string()), Some(20))
            } else if lower.contains("free") || lower.contains("gratuit") {
                (Some("Free".to_string()), Some(0))
            } else {
                (raw_plan.map(str::to_string), None)
            };
            (
                lbl,
                price,
                Some("$".to_string()),
                Some("https://claude.ai/settings/usage".to_string()),
            )
        }
        "codex" => {
            let (lbl, price) = if lower.contains("500") {
                (Some("Pro 500".to_string()), Some(500))
            } else if lower.contains("100") && lower.contains("pro") {
                (Some("Pro 100".to_string()), Some(100))
            } else if lower.contains("200") && lower.contains("pro") {
                (Some("Pro 200".to_string()), Some(200))
            } else if lower.contains("pro") {
                (Some("Pro".to_string()), Some(200))
            } else if lower.contains("team") || lower.contains("business") {
                (Some("Team".to_string()), Some(30))
            } else if lower.contains("plus") {
                (Some("Plus".to_string()), Some(20))
            } else if lower == "go" || lower.contains("chatgpt go") {
                (Some("Go".to_string()), Some(8))
            } else if lower.contains("free") || lower.contains("gratuit") {
                (Some("Free".to_string()), Some(0))
            } else {
                (raw_plan.map(str::to_string), None)
            };
            (
                lbl,
                price,
                Some("$".to_string()),
                Some("https://chatgpt.com/codex/settings/usage".to_string()),
            )
        }
        "antigravity" => {
            let (lbl, price) = if lower.contains("ultra") && lower.contains("100") {
                (Some("AI Ultra 100".to_string()), Some(100))
            } else if lower.contains("ultra") && lower.contains("250") {
                (Some("AI Ultra".to_string()), Some(250))
            } else if lower.contains("ultra") {
                (Some("AI Ultra 200".to_string()), Some(200))
            } else if lower.contains("pro") {
                (Some("AI Pro".to_string()), Some(20))
            } else if lower.contains("plus") {
                (Some("AI Plus".to_string()), Some(8))
            } else if lower.contains("free") || lower.contains("gratuit") {
                (Some("Gratuit".to_string()), Some(0))
            } else {
                (raw_plan.map(str::to_string), None)
            };
            (
                lbl,
                price,
                Some("$".to_string()),
                Some("https://one.google.com/plans".to_string()),
            )
        }
        "cursor" => {
            let (lbl, price) = if lower.contains("ultra") {
                (Some("Ultra".to_string()), Some(200))
            } else if lower.contains("super") {
                (Some("Super".to_string()), Some(100))
            } else if lower.contains("pro+") || lower.contains("pro plus") {
                (Some("Pro+".to_string()), Some(60))
            } else if lower.contains("premium") || lower.contains("team") {
                (Some("Premium".to_string()), Some(30))
            } else if lower.contains("plus") {
                (Some("Plus".to_string()), Some(8))
            } else if lower.contains("free") || lower.contains("gratuit") {
                (Some("Free".to_string()), Some(0))
            } else {
                (Some(raw_plan.unwrap_or("Pro").to_string()), Some(20))
            };
            (
                lbl,
                price,
                Some("$".to_string()),
                Some("https://www.cursor.com/settings".to_string()),
            )
        }
        _ => (
            raw_plan.map(str::to_string),
            None,
            Some("€".to_string()),
            None,
        ),
    };

    let plan_label = override_meta
        .and_then(|m| m.plan_label.clone())
        .filter(|s| !s.trim().is_empty())
        .map(|label| {
            // Un profil saisi avec l'ancien nom Claude suit le nom affiché par le fournisseur.
            if eng == "claude" && label.trim().eq_ignore_ascii_case("max 20x") {
                "Ultra".to_string()
            } else {
                label
            }
        })
        .or(def_label);
    let monthly_price = override_meta.and_then(|m| m.monthly_price).or(def_price);
    let currency = override_meta
        .and_then(|m| m.currency.clone())
        .filter(|s| !s.trim().is_empty())
        .or(def_cur);
    let reset_url = override_meta
        .and_then(|m| m.reset_url.clone())
        .filter(|s| !s.trim().is_empty())
        .or(def_url);
    (plan_label, monthly_price, currency, reset_url)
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
    if engine.eq_ignore_ascii_case("claude") {
        let is_fable = model.is_some_and(|s| s.to_ascii_lowercase().contains("fable"));
        return if is_fable { "fable" } else { "default" };
    }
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
    } else if engine.eq_ignore_ascii_case("claude") {
        match pool {
            "fable" => "Claude · Fable (max 50 %)".to_string(),
            _ => "Claude".to_string(),
        }
    } else {
        match engine.to_ascii_lowercase().as_str() {
            "codex" => "Codex".to_string(),
            "cursor" => "Cursor".to_string(),
            other => other.to_string(),
        }
    }
}

/// Poids économique/capacitaire d'un forfait, ancré à 1.0 pour un forfait de référence à 20 $/mois.
/// Utilise en priorité le tarif mensuel saisi ou inféré (courbe logarithmique douce), afin qu'un
/// forfait Pro 200 $ ou AI Ultra 200 $ pèse réellement face à un forfait 20 $ sans écraser une
/// échéance imminente.
fn plan_value_weight(engine: &str, plan_type: Option<&str>, monthly_price: Option<u32>) -> f64 {
    let effective_price =
        monthly_price.or_else(|| infer_subscription_meta(engine, plan_type, None).1);
    if let Some(price) = effective_price {
        if price == 0 {
            return 0.65;
        }
        return (1.0 + 0.30 * (f64::from(price) / 20.0).ln()).clamp(0.75, 2.2);
    }
    let Some(raw) = plan_type else {
        return 1.0;
    };
    let lower = raw.to_ascii_lowercase();
    if lower.contains("500") {
        1.97
    } else if lower.contains("ultra") || lower.contains("20x") || lower.contains("enterprise") {
        1.69
    } else if lower.contains("5x")
        || lower.contains("100")
        || lower.contains("super")
        || lower.contains("max")
    {
        1.48
    } else if lower.contains("pro+") || lower.contains("pro plus") {
        1.33
    } else if lower.contains("pro") || lower.contains("team") || lower.contains("premium") {
        1.15
    } else if lower.contains("free") || lower.contains("gratuit") {
        0.65
    } else {
        1.0
    }
}

fn is_claude_fable_yield_window(win: &YieldWindowSample) -> bool {
    let w = win.window.to_ascii_lowercase();
    let p = win.pool.as_deref().unwrap_or("").to_ascii_lowercase();
    w == "seven_day_fable"
        || w == "seven_day_overage_included"
        || w.contains("fable")
        || p == "fable"
}

fn window_matches_pool(engine: &str, pool: &str, win: &YieldWindowSample) -> bool {
    if engine.eq_ignore_ascii_case("claude") {
        let w = win.window.to_ascii_lowercase();
        let p = win.pool.as_deref().unwrap_or("").to_ascii_lowercase();
        let is_fable = is_claude_fable_yield_window(win);
        let is_other_scoped = matches!(w.as_str(), "seven_day_opus" | "seven_day_sonnet")
            || matches!(p.as_str(), "opus" | "sonnet");
        return match pool {
            "fable" => !is_other_scoped,
            _ => !is_fable && !is_other_scoped,
        };
    }
    if !engine.eq_ignore_ascii_case("antigravity") {
        return true;
    }
    let w = win.window.to_ascii_lowercase();
    let p = win.pool.as_deref().unwrap_or("").to_ascii_lowercase();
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

/// Profil déclaré dont aucune sonde n'a rendu ni mesure, ni identité, ni forfait.
/// L'absence de réponse n'atteste pas une connexion : il ne passe jamais devant un
/// compte vérifié (inc-20261223-b640b946).
fn never_verified(input: &AccountYieldInput) -> bool {
    input.windows.is_empty()
        && input.account_email.is_none()
        && input.plan_type.is_none()
        && !input.credits_unlimited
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

const FINAL_WINDOW: i64 = 72 * 3600;
const LAST_WEEK: i64 = 7 * 86400;

fn subscription_end(profile: &SubscriptionProfileMeta) -> Option<i64> {
    profile
        .renewal_at
        .filter(|at| *at > 0 && profile.cancelled == Some(true))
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
        reset_5h: Option<i64>,
        eligible: bool,
        unverified: bool,
        penalize_5h: bool,
        next_banked_exp: Option<i64>,
        banked_ready: bool,
        relay_idx: Option<usize>,
    }

    let mut extracted = Vec::with_capacity(inputs.len());
    for input in inputs {
        let mut rem_5h: Option<u8> = None;
        let mut reset_5h: Option<i64> = None;
        let mut rem_7d: Option<u8> = None;
        let mut reset_7d: Option<i64> = None;

        for win in &input.windows {
            if !window_matches_pool(engine, pool, win) {
                continue;
            }
            let rem = effective_remaining(win, now);
            let future_reset = win.resets_at.filter(|at| *at > now);
            if is_short_window(win) {
                if rem_5h.is_none_or(|prev| rem < prev) {
                    rem_5h = Some(rem);
                    reset_5h = future_reset;
                } else if reset_5h.is_none() {
                    reset_5h = future_reset;
                }
            } else if is_long_window(win) {
                if rem_7d.is_none_or(|prev| rem < prev) {
                    rem_7d = Some(rem);
                    reset_7d = future_reset;
                } else if reset_7d.is_none() {
                    reset_7d = future_reset;
                }
            } else if rem_7d.is_none() {
                rem_7d = Some(rem);
                reset_7d = future_reset;
            }
        }

        let exhausted_7d = rem_7d == Some(0) && !input.credits_unlimited;
        let unverified = never_verified(input)
            && !(policy.mode == ArbitrageMode::Manual
                && policy
                    .pinned_account
                    .as_deref()
                    .is_some_and(|sel| matches_account_selector(input, sel)));
        let ended = input.ends_at.is_some_and(|at| at <= now);
        let empty =
            policy.mode == ArbitrageMode::Auto && rem_5h == Some(0) && !input.credits_unlimited;
        let eligible = input.logged_in && !exhausted_7d && !unverified && !ended && !empty;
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
        let banked_ready = input.manual_resets_available > 0 && rem_7d.is_some_and(|r| r <= 15);
        let relay_idx = policy
            .relay_order
            .iter()
            .position(|sel| matches_account_selector(input, sel));

        extracted.push(Extracted {
            input,
            rem_7d,
            reset_7d,
            rem_5h,
            reset_5h,
            eligible,
            unverified,
            penalize_5h,
            next_banked_exp,
            banked_ready,
            relay_idx,
        });
    }

    for ex in extracted {
        let apply_5h_penalty = ex.penalize_5h && any_healthy_5h;
        let is_last = last_chosen.is_some_and(|lc| {
            matches_account_selector(ex.input, &lc.account_key)
                || matches_account_selector(ex.input, &lc.connection_id)
        });
        let mut hysteresis_applied = false;

        let left = ex.input.ends_at.map(|at| at.saturating_sub(now));
        let (score, reason) = if left.is_some_and(|t| t <= 0) {
            (0, "Forfait terminé".to_string())
        } else if !ex.input.logged_in {
            (0_u16, "Hors session active (non connecté)".to_string())
        } else if ex.unverified {
            (0_u16, "Connexion non vérifiée (aucune mesure)".to_string())
        } else if !ex.eligible && ex.rem_5h == Some(0) {
            (0, "Quota de cinq heures épuisé".to_string())
        } else if !ex.eligible {
            let r = match ex.reset_7d {
                Some(at) => format!(
                    "Quota 7j épuisé (reset dans {})",
                    format_duration_compact(at - now)
                ),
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
                    let plan_w = plan_value_weight(
                        engine,
                        ex.input.plan_type.as_deref(),
                        ex.input.monthly_price,
                    );
                    let plan_boost = 0.65 + 0.35 * plan_w;

                    // 1. Rythme réel 7j : écart par rapport à la diagonale temps écoulé / temps restant.
                    //    - lag_pct > 0 : compte EN RETARD (zone bleue hachurée) -> risque de gâchis, à accélérer.
                    //    - lag_pct < 0 : compte DÉJÀ EN AVANCE (zone jaune « à sec avant ») -> freiné pour laisser
                    //      travailler les comptes en retard ou neufs.
                    let (pacing_pts, burn_rate_score, burn_rate_pct_h, lag_pct_opt) =
                        match ex.reset_7d {
                            Some(at) if at > now => {
                                let hours_left = ((at - now).max(3600) as f64) / 3600.0;
                                let time_left_pct = (hours_left / 168.0).min(1.0) * 100.0;
                                let lag_pct = rem7 - time_left_pct;
                                let nearness = 1.0 + (1.0 - (hours_left / 168.0).min(1.0));
                                let pacing = if lag_pct >= 0.0 {
                                    (lag_pct * 3.2 * nearness).min(240.0) * plan_boost
                                } else {
                                    (lag_pct * 2.5).max(-140.0)
                                };
                                let rate = rem7 / hours_left;
                                let rate_pts = (rate / 2.2).min(1.0) * 240.0 * plan_boost;
                                (pacing, rate_pts, Some(rate), Some(lag_pct))
                            }
                            _ => (0.0, 0.0, None, None),
                        };

                    // 2. Marge disponible pondérée par la valeur réelle du forfait.
                    let headroom = (rem7 / 100.0) * 110.0 * plan_w;

                    // 3. Bonus fenêtre 5h renouvelable qui expire bientôt (uniquement si 7j n'est pas déjà en avance).
                    let five_hour_bonus = if !apply_5h_penalty
                        && lag_pct_opt.is_none_or(|lag| lag >= -3.0)
                        && let (Some(r5), Some(at5)) = (ex.rem_5h, ex.reset_5h)
                        && at5 > now
                    {
                        let secs_left_5h = (at5 - now).min(5 * 3600) as f64;
                        let elapsed_5h_pct =
                            (1.0 - (secs_left_5h / 18_000.0).clamp(0.0, 1.0)) * 100.0;
                        let lag_5h = f64::from(r5) - (100.0 - elapsed_5h_pct);
                        if lag_5h > 10.0 {
                            ((lag_5h - 10.0) * 0.9).min(65.0)
                        } else {
                            0.0
                        }
                    } else {
                        0.0
                    };

                    // 3b. Pression d'expiration hebdomadaire imminente :
                    //     si un compte sain en 5h risque de perdre >= 15 % de son quota 7j dans les
                    //     36 h (rythme requis > 1,5 %/h), il obtient un bonus dédié pour ne jamais
                    //     être étouffé par un compte ayant des resets en banque à plusieurs jours.
                    let imminent_waste_pts = if !apply_5h_penalty
                        && let (Some(at), Some(rate)) = (ex.reset_7d, burn_rate_pct_h)
                        && at > now
                        && rem7 >= 15.0
                        && rate > 1.5
                    {
                        let hours_left = ((at - now).max(3600) as f64) / 3600.0;
                        if hours_left <= 36.0 {
                            let urgency = (1.0 - (hours_left / 36.0)).clamp(0.0, 1.0);
                            let volume = ((rem7 - 10.0) / 50.0).clamp(0.1, 1.0);
                            (urgency * volume * 220.0 * plan_boost).min(220.0)
                        } else {
                            0.0
                        }
                    } else {
                        0.0
                    };

                    // 4. Pression des banked resets, évaluée individuellement par date d'expiration.
                    //    Un reset lointain (ex. 77 jours) ne doit jamais multiplier l'urgence d'un
                    //    reset plus proche, et un reset à plusieurs jours ne doit pas dépasser un
                    //    quota hebdomadaire sur le point d'expirer.
                    let mut banked_pts = 0.0_f64;
                    let mut urgent_banked_48h = false;
                    if ex.input.manual_resets_available > 0 {
                        let count = (ex.input.manual_resets_available.min(4)) as usize;
                        let mut future_days: Vec<f64> = ex
                            .input
                            .manual_reset_expirations
                            .iter()
                            .copied()
                            .filter(|exp| *exp > now)
                            .map(|exp| ((exp - now).max(3600) as f64) / 86_400.0)
                            .collect();
                        future_days.sort_by(|a, b| a.total_cmp(b));
                        future_days.truncate(count);
                        while future_days.len() < count {
                            future_days.push(30.0);
                        }
                        let min_days = future_days.first().copied().unwrap_or(30.0);
                        urgent_banked_48h = min_days <= 2.0 && rem7 > 5.0;
                        let weighted_urgency: f64 = future_days
                            .iter()
                            .map(|&d| (7.0 / d.max(1.0)).min(4.5))
                            .sum();
                        let cap = if rem7 <= 5.0 {
                            110.0
                        } else if min_days <= 2.0 {
                            280.0
                        } else {
                            180.0
                        };
                        let factor = if rem7 > 5.0 { 65.0 } else { 30.0 };
                        banked_pts = (weighted_urgency * factor).min(cap);
                    }

                    // Si un reset en banque expire sous 48 h, ne pas freiner le compte pour
                    // « avance 7j » : il doit vider sa fenêtre courante pour ne pas perdre le reset.
                    let effective_pacing_pts = if urgent_banked_48h {
                        pacing_pts.max(0.0)
                    } else {
                        pacing_pts
                    };

                    let mut total = (effective_pacing_pts
                        + burn_rate_score
                        + headroom
                        + five_hour_bonus
                        + imminent_waste_pts
                        + banked_pts)
                        .round() as i32;
                    if apply_5h_penalty {
                        total -= 420;
                    } else if is_last {
                        total += (f64::from(policy.hysteresis_margin) * plan_boost).round() as i32;
                        hysteresis_applied = true;
                    }
                    let final_score = total.clamp(1, 1000) as u16;

                    let mut parts = Vec::new();
                    if ex.banked_ready {
                        parts.push(format!(
                            "{} recharge(s) en réserve prête(s)",
                            ex.input.manual_resets_available
                        ));
                    } else if ex.input.manual_resets_available > 0 {
                        if let Some(exp) = ex.next_banked_exp {
                            parts.push(format!(
                                "{} recharge(s) en réserve (expire dans {})",
                                ex.input.manual_resets_available,
                                format_duration_compact(exp - now)
                            ));
                        } else {
                            parts.push(format!(
                                "{} recharge(s) en réserve",
                                ex.input.manual_resets_available
                            ));
                        }
                    }
                    if five_hour_bonus >= 15.0 {
                        parts.push("5h à écouler".to_string());
                    } else if let Some(lag) = lag_pct_opt {
                        if lag >= 4.0 {
                            parts.push("en retard".to_string());
                        } else if lag <= -4.0 {
                            parts.push("en avance".to_string());
                        }
                    }
                    if let Some(r7) = ex.rem_7d {
                        if let Some(at) = ex.reset_7d {
                            let dur = format_duration_compact(at - now);
                            if let Some(rate) = burn_rate_pct_h {
                                parts.push(format!(
                                    "{r7} % restants, prochain cycle dans {dur} ({rate:.2} %/h)"
                                ));
                            } else {
                                parts.push(format!("{r7} % restants, prochain cycle dans {dur}"));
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
                    let score = if let Some(t) = left.filter(|t| *t <= LAST_WEEK) {
                        parts.insert(
                            0,
                            format!("Fin du forfait dans {}", format_duration_compact(t)),
                        );
                        // Réserver la priorité absolue aux trois derniers jours.
                        if t <= FINAL_WINDOW {
                            1000
                        } else {
                            let gain = (1000 - i64::from(final_score)) * (LAST_WEEK - t)
                                / (LAST_WEEK - FINAL_WINDOW);
                            (final_score + gain as u16).min(1000)
                        }
                    } else {
                        final_score
                    };
                    (score, parts.join(" · "))
                }
            }
        };

        let (plan_label, inferred_price, currency, reset_url) =
            infer_subscription_meta(engine, ex.input.plan_type.as_deref(), None);
        let monthly_price = ex.input.monthly_price.or(inferred_price);
        let mut future_exps: Vec<i64> = ex
            .input
            .manual_reset_expirations
            .iter()
            .copied()
            .filter(|exp| *exp > now)
            .collect();
        future_exps.sort_unstable();
        future_exps.dedup();

        raw_rows.push((
            AccountYieldScore {
                account_key: ex.input.account_key.clone(),
                account_label: ex.input.account_label.clone(),
                account_email: ex.input.account_email.clone(),
                connection_ids: ex.input.connection_ids.clone(),
                machines: ex.input.machines.clone(),
                logged_in: ex.input.logged_in,
                enabled: ex.input.enabled,
                eligible: ex.eligible,
                is_recommended: false,
                score,
                plan_label,
                monthly_price,
                currency,
                reset_url,
                renewal_at: ex.input.ends_at,
                subscription_cancelled: ex.input.ends_at.is_some(),
                remaining_7d_percent: ex.rem_7d,
                remaining_5h_percent: ex.rem_5h,
                next_reset_7d_at: ex.reset_7d,
                manual_resets_available: ex.input.manual_resets_available,
                next_banked_expiration_at: ex.next_banked_exp,
                manual_reset_expirations: future_exps,
                banked_reset_ready: ex.banked_ready,
                hysteresis_applied,
                reason,
            },
            ex.input.enabled,
            ex.relay_idx,
        ));
    }

    let deadline = |row: &AccountYieldScore| {
        row.renewal_at
            .filter(|at| {
                policy.mode == ArbitrageMode::Auto
                    && *at > now
                    && at.saturating_sub(now) <= FINAL_WINDOW
            })
            .unwrap_or(i64::MAX)
    };
    raw_rows.sort_by(|(a, a_en, _), (b, b_en, _)| {
        b.eligible
            .cmp(&a.eligible)
            .then_with(|| deadline(a).cmp(&deadline(b)))
            .then_with(|| b.score.cmp(&a.score))
            .then_with(|| b_en.cmp(a_en))
            .then_with(|| a.account_label.cmp(&b.account_label))
    });

    let mut ranking: Vec<AccountYieldScore> = raw_rows.into_iter().map(|(row, _, _)| row).collect();
    let eligible_count = ranking.iter().filter(|r| r.eligible).count();
    let banked_reset_ready_accounts: Vec<String> = ranking
        .iter()
        .filter(|r| r.banked_reset_ready)
        .map(|r| r.account_label.clone())
        .collect();

    if let Some(winner) = ranking.iter_mut().find(|r| r.eligible) {
        winner.is_recommended = true;
    }

    let best = ranking.iter().find(|r| r.eligible);
    let (recommended_account_key, recommended_label, reason, winner_reset) = match best {
        Some(winner) => (
            Some(winner.account_key.clone()),
            Some(winner.account_label.clone()),
            winner.reason.clone(),
            winner.next_reset_7d_at,
        ),
        None => (
            None,
            None,
            "Aucun compte éligible disponible sur ce pool".to_string(),
            None,
        ),
    };

    // Si un compte connu mais non connecté en profil isolé a du quota qui expire plus tôt que le compte actif,
    // l'expliquer clairement à l'utilisateur au lieu de le laisser croire à une erreur de l'arbitre.
    let disconnected_note = ranking
        .iter()
        .find(|r| {
            !r.logged_in
                && r.remaining_7d_percent.is_some_and(|p| p > 0)
                && match (r.next_reset_7d_at, winner_reset) {
                    (Some(dis_at), Some(win_at)) => dis_at < win_at,
                    (Some(_), None) => true,
                    _ => false,
                }
        })
        .map(|r| {
            let rem = r.remaining_7d_percent.unwrap_or(0);
            let dur = r
                .next_reset_7d_at
                .map(|at| format_duration_compact(at - now))
                .unwrap_or_else(|| "bientôt".into());
            format!(
                "{} ({rem} %, reset dans {dur}) est hors session active : ajoutez-le en profil isolé pour que le mode Auto puisse le vider avant expiration.",
                r.account_label
            )
        });

    EngineArbitrageRecommendation {
        engine: engine.to_ascii_lowercase(),
        pool: pool.to_string(),
        pool_label: pool_display_label(engine, pool),
        mode: policy.mode,
        recommended_account_key,
        recommended_label,
        reason,
        disconnected_note,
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
                let ov = arbitrage.profile_for(&engine, &account_key);
                let (eff_plan, eff_price, _, _) =
                    infer_subscription_meta(&engine, s.plan_type.as_deref(), ov);
                let windows = s
                    .windows
                    .iter()
                    .map(|w| YieldWindowSample {
                        window: w.window.clone(),
                        pool: w.pool.clone(),
                        remaining_percent: w
                            .remaining_percent
                            .unwrap_or_else(|| if w.status == "rejected" { 0 } else { 100 }),
                        resets_at: w.resets_at,
                        status: w.status.clone(),
                    })
                    .collect();
                AccountYieldInput {
                    ends_at: ov.and_then(subscription_end),
                    account_key,
                    account_label: s.account_label.clone(),
                    account_email: s.account_email.clone(),
                    connection_ids: s.connection_ids.clone(),
                    machines: s.machines.clone(),
                    logged_in: s.logged_in.unwrap_or(
                        s.source_state != "disconnected" && s.source_state != "inactive_cached",
                    ),
                    enabled: s.source_state != "inactive_cached"
                        && s.source_state != "disconnected",
                    plan_type: eff_plan.or_else(|| s.plan_type.clone()),
                    monthly_price: eff_price,
                    credits_unlimited: s.credits_unlimited,
                    manual_resets_available: s.manual_resets_available.unwrap_or(0),
                    manual_reset_expirations: s.manual_reset_expirations.clone(),
                    windows,
                }
            })
            .collect();

        let has_claude_fable_pool = engine == "claude"
            && inputs
                .iter()
                .any(|inp| inp.windows.iter().any(is_claude_fable_yield_window));
        let pools: &[&str] = if engine == "antigravity" {
            &["gemini", "3p"]
        } else if has_claude_fable_pool {
            &["default", "fable"]
        } else {
            &["default"]
        };
        let policy = arbitrage.policy_for(&engine, None);
        for pool in pools {
            let last = arbitrage.last_chosen_for(&engine, pool);
            let mut rec = score_account_snapshots(&engine, pool, &inputs, &policy, last, now);
            for row in &mut rec.ranking {
                if let Some(ov) = arbitrage.profile_for(&engine, &row.account_key) {
                    let (lbl, price, cur, url) =
                        infer_subscription_meta(&engine, row.plan_label.as_deref(), Some(ov));
                    row.plan_label = lbl;
                    row.monthly_price = price;
                    row.currency = cur;
                    row.reset_url = url;
                    row.renewal_at = ov.renewal_at.filter(|at| *at > 0);
                    row.subscription_cancelled = ov.cancelled.unwrap_or(false);
                }
            }
            out.push(rec);
        }
    }
    out
}

/// Résultat d'arbitrage « Zéro gâchis » par `(pool, connection_id)` pour le routeur natif.
pub(crate) struct ConnectionRoutingYield {
    // None exclut une connexion. Some indique une fin prioritaire.
    pub deadlines: HashMap<(String, String), Option<i64>>,
    /// Rang intra-fournisseur par `(pool, connection_id)` (0 = meilleur compte sur ce pool ;
    /// renseigné uniquement quand au moins 2 comptes distincts coexistent pour le moteur).
    pub intra_ranks: HashMap<(String, String), usize>,
    /// Score « Zéro gâchis » (`0..=1000`) par `(pool, connection_id)` pour l'arbitrage inter-fournisseurs.
    pub yield_scores: HashMap<(String, String), u16>,
    /// Meilleur compte par pool pour la persistance throttlée de l'hystérésis.
    pub top_choices: Vec<(String, LastAccountChoice)>,
}

/// Calcule les rangs intra-fournisseur et scores « Zéro gâchis » sur un ou plusieurs pools
/// (ex. `gemini` et `3p` séparément pour Antigravity), en appliquant les forfaits/tarifs
/// enregistrés dans `account-arbitrage.json` avant le scoring.
pub(crate) fn routing_yield_for_connections(
    usage_cache_path: &Path,
    arbitrage_path: &Path,
    engine: &str,
    pools: &[&str],
    candidate_connections: &[(String, String, Option<String>)], // (connection_id, machine_id, profile_dir)
    now: i64,
) -> ConnectionRoutingYield {
    let mut inputs = crate::usage_quotas::yield_inputs_for_connections(
        usage_cache_path,
        engine,
        candidate_connections,
        now,
    );
    if inputs.is_empty() || pools.is_empty() {
        return ConnectionRoutingYield {
            deadlines: HashMap::new(),
            intra_ranks: HashMap::new(),
            yield_scores: HashMap::new(),
            top_choices: Vec::new(),
        };
    }
    let arb = load_arbitrage_file(arbitrage_path);
    for input in &mut inputs {
        if let Some(ov) = arb.profile_for(engine, &input.account_key) {
            input.ends_at = subscription_end(ov);
            let (lbl, price, _, _) =
                infer_subscription_meta(engine, input.plan_type.as_deref(), Some(ov));
            if lbl.is_some() {
                input.plan_type = lbl;
            }
            if price.is_some() {
                input.monthly_price = price;
            }
        }
    }
    let policy = arb.policy_for(engine, None);
    let multi_account = inputs.len() >= 2;
    let mut deadlines = HashMap::new();
    let mut intra_ranks = HashMap::new();
    let mut yield_scores = HashMap::new();
    let mut top_choices = Vec::new();

    for &pool in pools {
        let last = arb.last_chosen_for(engine, pool);
        let rec = score_account_snapshots(engine, pool, &inputs, &policy, last, now);
        for (idx, row) in rec.ranking.iter().enumerate() {
            for cid in &row.connection_ids {
                let key = (pool.to_string(), cid.clone());
                if row.renewal_at.is_some_and(|at| at <= now)
                    || (policy.mode == ArbitrageMode::Auto
                        && !row.eligible
                        && (row.remaining_5h_percent == Some(0)
                            || row.remaining_7d_percent == Some(0)))
                {
                    deadlines.insert(key, None);
                } else if row.eligible
                    && policy.mode == ArbitrageMode::Auto
                    && let Some(at) = row
                        .renewal_at
                        .filter(|at| at.saturating_sub(now) <= FINAL_WINDOW)
                {
                    deadlines.insert(key, Some(at));
                }
                if multi_account {
                    intra_ranks
                        .entry((pool.to_string(), cid.clone()))
                        .or_insert(idx);
                }
                yield_scores
                    .entry((pool.to_string(), cid.clone()))
                    .or_insert(row.score);
            }
        }
        if multi_account
            && let Some(top) = rec.ranking.first().filter(|r| r.eligible)
            && let Some(cid) = top.connection_ids.first()
        {
            top_choices.push((
                pool.to_string(),
                LastAccountChoice {
                    account_key: top.account_key.clone(),
                    connection_id: cid.clone(),
                    chosen_at: now,
                    score: top.score,
                    reason: top.reason.clone(),
                },
            ));
        }
    }
    ConnectionRoutingYield {
        deadlines,
        intra_ranks,
        yield_scores,
        top_choices,
    }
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
            ends_at: None,
            account_key: key.to_string(),
            account_label: key.to_string(),
            account_email: Some(key.to_string()),
            connection_ids: vec![format!("conn-{key}")],
            machines: vec!["cartae".to_string()],
            logged_in: true,
            enabled: true,
            plan_type: plan.map(str::to_string),
            monthly_price: None,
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
    fn cancelled_plan_boundaries_and_fallback() {
        let now = 1_800_000_000;
        for engine in ["codex", "claude", "antigravity", "cursor"] {
            let other = mk_account("a", 90, 8, 90, 0, None, None, now);
            let rank = |left, short, mode| {
                let mut ending = mk_account("z", 20, 130, short, 0, None, None, now);
                ending.ends_at = Some(now + left);
                let mut other = other.clone();
                if engine == "antigravity" {
                    for input in [&mut ending, &mut other] {
                        input.windows[0].window = "gemini-5h".into();
                        input.windows[1].window = "gemini-weekly".into();
                    }
                }
                score_account_snapshots(
                    engine,
                    pool_for_model(engine, Some("gemini")),
                    &[ending, other],
                    &EngineArbitragePolicy {
                        mode,
                        ..Default::default()
                    },
                    None,
                    now,
                )
            };
            let auto = |t| rank(t, 90, ArbitrageMode::Auto);
            let score = |t| {
                auto(t)
                    .ranking
                    .into_iter()
                    .find(|r| r.account_key == "z")
                    .unwrap()
                    .score
            };
            assert_eq!(score(LAST_WEEK + 1), score(LAST_WEEK));
            assert!(score(5 * 86400) > score(LAST_WEEK));
            assert_eq!(
                auto(FINAL_WINDOW).recommended_account_key.as_deref(),
                Some("z")
            );
            assert_eq!(auto(0).recommended_account_key.as_deref(), Some("a"));
            assert_eq!(
                rank(1, 0, ArbitrageMode::Auto)
                    .recommended_account_key
                    .as_deref(),
                Some("a")
            );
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
        let acc_a = mk_account(
            "no-banked@ex.com",
            75,
            100,
            100,
            0,
            None,
            Some("Max 20x"),
            now,
        );
        let acc_b = mk_account(
            "with-banked@ex.com",
            75,
            100,
            100,
            1,
            Some(7),
            Some("Max 20x"),
            now,
        );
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
        assert!(rec.reason.contains("recharge(s) en réserve"));
    }

    #[test]
    fn spec321_flags_banked_reset_ready_when_window_almost_empty() {
        let now = 1_800_000_000;
        let acc = mk_account(
            "ready@ex.com",
            8,
            96,
            100,
            1,
            Some(10),
            Some("Max 20x"),
            now,
        );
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
        assert!(
            !rec.ranking
                .iter()
                .find(|r| r.account_key == "empty@ex.com")
                .unwrap()
                .eligible
        );
    }

    #[test]
    fn spec321_antigravity_separates_gemini_and_3p_pools() {
        let now = 1_800_000_000;
        let acc_a = AccountYieldInput {
            ends_at: None,
            account_key: "a@example.com".into(),
            account_label: "a@example.com".into(),
            account_email: Some("a@example.com".into()),
            connection_ids: vec!["agy-a".into()],
            machines: vec!["cartae".into()],
            logged_in: true,
            enabled: true,
            plan_type: None,
            monthly_price: None,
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
            ends_at: None,
            account_key: "b@example.com".into(),
            account_label: "b@example.com".into(),
            account_email: Some("b@example.com".into()),
            connection_ids: vec!["agy-b".into()],
            machines: vec!["cartae".into()],
            logged_in: true,
            enabled: true,
            plan_type: None,
            monthly_price: None,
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
        assert_eq!(
            pool_for_model("antigravity", Some("gemini-3.1-pro")),
            "gemini"
        );
        assert_eq!(
            pool_for_model("antigravity", Some("claude-sonnet-5-5")),
            "3p"
        );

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
        assert_eq!(
            rec_gem.recommended_account_key.as_deref(),
            Some("a@example.com")
        );
        assert_eq!(
            rec_3p.recommended_account_key.as_deref(),
            Some("b@example.com")
        );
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
        assert_eq!(
            rec_hyst.recommended_account_key.as_deref(),
            Some("a@ex.com")
        );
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
        let rec_rel =
            score_account_snapshots("claude", "default", &[acc_a, acc_b], &relay, None, now);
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

    #[test]
    fn spec321_collect_model_empirical_stats_reads_convergence_metrics_raw() {
        let now = 1_800_000_000;
        let dir = std::env::temp_dir().join(format!("bridget-321-db-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("bridget.db");
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "CREATE TABLE convergence_metrics_raw (
                graph_id TEXT NOT NULL, step_id TEXT NOT NULL,
                producer_engine TEXT NOT NULL, producer_model TEXT NOT NULL,
                outcome TEXT NOT NULL, iterations_used INTEGER NOT NULL,
                finished_at INTEGER NOT NULL, PRIMARY KEY (graph_id, step_id)
            );",
        )
        .unwrap();
        for i in 0..5 {
            conn.execute(
                "INSERT INTO convergence_metrics_raw VALUES (?1, 's1', 'codex', 'gpt-6.2-sol', 'approved', 1, ?2)",
                rusqlite::params![format!("g{i}"), now - 3600],
            )
            .unwrap();
        }
        conn.execute(
            "INSERT INTO convergence_metrics_raw VALUES ('g-cancel', 's1', 'codex', 'gpt-6.2-sol', 'cancelled', 3, ?1)",
            rusqlite::params![now - 3600],
        )
        .unwrap();
        drop(conn);

        let arb = AccountArbitrageFile::default();
        let stats = collect_model_empirical_stats(
            &db_path,
            &arb,
            &[("codex".into(), "gpt-6.2-sol".into())],
            now,
        );
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!(stats.len(), 1);
        assert_eq!(stats[0].samples, 5);
        assert_eq!(stats[0].completed, 5);
        assert_eq!(stats[0].first_pass_rate_pct, Some(100));
        assert_eq!(stats[0].avg_iterations_tenths, Some(10));
        assert!(!stats[0].drain_blocked);
    }

    /// inc-20261223-b640b946 : quatre profils jamais mesurés passaient devant le
    /// seul compte connecté, presque épuisé.
    #[test]
    fn never_verified_profile_ranks_after_verified_accounts() {
        let now = 1_800_000_000;
        let blank = |key: &str| {
            let mut input = mk_account(key, 100, 100, 100, 0, None, None, now);
            input.account_email = None;
            input.windows.clear();
            input
        };
        let low = mk_account("reel@ex.com", 11, 103, 60, 0, None, Some("Pro"), now);
        let spent = mk_account("epuise@ex.com", 0, 90, 60, 0, None, Some("Pro"), now);
        // Connecté sans quota exposé : son identité est connue, il garde son rang.
        let mut silent = blank("discret@ex.com");
        silent.account_email = Some("discret@ex.com".into());
        let inputs = [blank("vide-a"), blank("vide-b"), spent, low, silent];
        let auto = EngineArbitragePolicy::default();
        let rec = score_account_snapshots("codex", "default", &inputs, &auto, None, now);
        let order: Vec<&str> = rec.ranking.iter().map(|r| r.account_key.as_str()).collect();
        assert_eq!(order[0], "discret@ex.com");
        assert_eq!(order[1], "reel@ex.com");
        assert_eq!(rec.eligible_count, 2);
        for row in rec
            .ranking
            .iter()
            .filter(|r| r.account_key.starts_with("vide"))
        {
            assert_eq!(
                (row.eligible, row.score, row.is_recommended),
                (false, 0, false)
            );
            assert!(row.reason.contains("non vérifiée"), "{}", row.reason);
        }
        // Le choix explicite de François reste prioritaire.
        let pinned = EngineArbitragePolicy {
            mode: ArbitrageMode::Manual,
            pinned_account: Some("vide-b".into()),
            ..EngineArbitragePolicy::default()
        };
        let rec = score_account_snapshots("codex", "default", &inputs, &pinned, None, now);
        assert_eq!(rec.recommended_account_key.as_deref(), Some("vide-b"));
    }

    #[test]
    fn spec321_disconnected_note_and_subscription_meta_inference() {
        let now = 1_800_000_000;
        let mut active = mk_account("runbox@ex.com", 83, 146, 95, 0, None, Some("AI Ultra"), now);
        active.windows[1].window = "gemini-weekly".into();
        let mut offline = mk_account("gmail@ex.com", 12, 27, 100, 0, None, None, now);
        offline.windows[1].window = "gemini-weekly".into();
        offline.logged_in = false;
        offline.enabled = false;
        let rec = score_account_snapshots(
            "antigravity",
            "gemini",
            &[active, offline],
            &EngineArbitragePolicy::default(),
            None,
            now,
        );
        assert_eq!(
            rec.recommended_account_key.as_deref(),
            Some("runbox@ex.com")
        );
        assert!(rec.ranking[0].is_recommended);
        assert!(!rec.ranking[1].logged_in);
        let note = rec.disconnected_note.as_deref().unwrap();
        assert!(note.contains("gmail@ex.com"));
        assert!(note.contains("hors session active"));

        let (lbl, price, cur, url) = infer_subscription_meta("claude", Some("Max 20x"), None);
        assert_eq!(lbl.as_deref(), Some("Ultra"));
        assert_eq!(price, Some(200));
        assert_eq!(cur.as_deref(), Some("$"));
        assert_eq!(url.as_deref(), Some("https://claude.ai/settings/usage"));

        let custom = SubscriptionProfileMeta {
            plan_label: Some("AI Ultra Perso".into()),
            monthly_price: Some(250),
            currency: Some("€".into()),
            reset_url: None,
            ..Default::default()
        };
        let (lbl2, price2, cur2, _) = infer_subscription_meta("antigravity", None, Some(&custom));
        assert_eq!(lbl2.as_deref(), Some("AI Ultra Perso"));
        assert_eq!(price2, Some(250));
        assert_eq!(cur2.as_deref(), Some("€"));
    }

    #[test]
    fn spec321_pacing_stops_draining_ahead_account_and_prefers_higher_burn_account() {
        let now = 1_800_000_000;
        // Cas réel capture Antigravity Claude/GPT (pool `3p`) :
        // gmail = 18 % dans 38h (temps restant 22.6 %, déjà en avance « à sec avant », 0.47 %/h)
        // runbox = 59 % dans 102h (temps restant 60.7 %, 0.58 %/h) -> doit l'emporter.
        let mut gmail = mk_account("compte-a@example.com", 18, 38, 100, 0, None, None, now);
        gmail.windows[0].window = "3p-5h".into();
        gmail.windows[0].pool = Some("Claude/GPT".into());
        gmail.windows[1].window = "3p-weekly".into();
        gmail.windows[1].pool = Some("Claude/GPT".into());
        let mut runbox = mk_account("compte-b@example.com", 59, 102, 100, 0, None, None, now);
        runbox.windows[0].window = "3p-5h".into();
        runbox.windows[0].pool = Some("Claude/GPT".into());
        runbox.windows[1].window = "3p-weekly".into();
        runbox.windows[1].pool = Some("Claude/GPT".into());
        let rec = score_account_snapshots(
            "antigravity",
            "3p",
            &[gmail, runbox],
            &EngineArbitragePolicy::default(),
            None,
            now,
        );
        assert_eq!(
            rec.recommended_account_key.as_deref(),
            Some("compte-b@example.com")
        );
    }

    #[test]
    fn spec321_pacing_and_5h_expiry_prefers_fresh_account_over_ahead_account() {
        let now = 1_800_000_000;
        // Cas réel capture Antigravity Gemini (pool `gemini`) :
        // runbox = 79 % dans 141h (déjà en avance « à sec ~1j 20h avant », 0.56 %/h)
        // gmail = 100 % dans 165h (0.61 %/h) avec 5h à 100 % expirant dans 2h -> doit l'emporter.
        let mut gmail = mk_account("compte-a@example.com", 100, 165, 100, 0, None, None, now);
        gmail.windows[0].window = "gemini-5h".into();
        gmail.windows[0].pool = Some("Gemini".into());
        gmail.windows[0].resets_at = Some(now + 2 * 3600);
        gmail.windows[1].window = "gemini-weekly".into();
        gmail.windows[1].pool = Some("Gemini".into());
        let mut runbox = mk_account("compte-b@example.com", 79, 141, 96, 0, None, None, now);
        runbox.windows[0].window = "gemini-5h".into();
        runbox.windows[0].pool = Some("Gemini".into());
        runbox.windows[1].window = "gemini-weekly".into();
        runbox.windows[1].pool = Some("Gemini".into());
        let rec = score_account_snapshots(
            "antigravity",
            "gemini",
            &[runbox, gmail],
            &EngineArbitragePolicy::default(),
            None,
            now,
        );
        assert_eq!(
            rec.recommended_account_key.as_deref(),
            Some("compte-a@example.com")
        );
        assert!(rec.reason.contains("5h à écouler"));
    }

    #[test]
    fn spec321_subscription_profile_override_weights_score_and_hysteresis_matches_cid() {
        let now = 1_800_000_000;
        let sub_pro = crate::usage_quotas::SubscriptionQuota {
            id: "agy-pro".into(),
            engine: "antigravity".into(),
            provider_label: "Antigravity".into(),
            account_label: "a@example.com".into(),
            account_email: Some("a@example.com".into()),
            account_id: None,
            plan_type: None,
            logged_in: Some(true),
            source_state: "live_probe".into(),
            source_label: "live".into(),
            machine_id: "cartae".into(),
            machines: vec!["cartae".into()],
            connection_ids: vec!["agy-pro-cid".into()],
            credits_balance: None,
            credits_unlimited: false,
            manual_resets_available: None,
            manual_reset_expirations: Vec::new(),
            observed_at: Some(now),
            detail: None,
            windows: vec![crate::usage_quotas::QuotaWindow {
                window: "gemini-weekly".into(),
                label: "Gemini · 7j".into(),
                pool: Some("Gemini".into()),
                remaining_percent: Some(90),
                used_percent: Some(10),
                resets_at: Some(now + 150 * 3600),
                status: "available".into(),
                delta_1h: None,
                own_used_percent: None,
                observed_at: Some(now),
            }],
        };
        let mut sub_ultra = sub_pro.clone();
        sub_ultra.id = "agy-ultra".into();
        sub_ultra.account_label = "b@example.com".into();
        sub_ultra.account_email = Some("b@example.com".into());
        sub_ultra.connection_ids = vec!["agy-ultra-cid".into()];

        let mut arb = AccountArbitrageFile::default();
        arb.subscription_profiles.insert(
            "antigravity:a@example.com".into(),
            SubscriptionProfileMeta {
                plan_label: Some("AI Pro".into()),
                monthly_price: Some(20),
                currency: Some("$".into()),
                reset_url: None,
                ..Default::default()
            },
        );
        arb.subscription_profiles.insert(
            "antigravity:b@example.com".into(),
            SubscriptionProfileMeta {
                plan_label: Some("AI Ultra 200".into()),
                monthly_price: Some(200),
                currency: Some("$".into()),
                reset_url: None,
                renewal_at: Some(now + 3 * 86_400),
                cancelled: Some(true),
            },
        );
        let recs = recommendations_from_subscriptions(&[sub_pro, sub_ultra], &arb, now);
        let gem = recs
            .iter()
            .find(|r| r.engine == "antigravity" && r.pool == "gemini")
            .unwrap();
        // L'échéance et la résiliation saisies remontent jusqu'à la console.
        let ultra = gem
            .ranking
            .iter()
            .find(|r| r.account_key == "b@example.com")
            .unwrap();
        assert_eq!(ultra.renewal_at, Some(now + 3 * 86_400));
        assert!(ultra.subscription_cancelled);
        let pro = gem
            .ranking
            .iter()
            .find(|r| r.account_key == "a@example.com")
            .unwrap();
        assert_eq!(pro.renewal_at, None);
        assert!(!pro.subscription_cancelled);
        assert_eq!(
            gem.recommended_account_key.as_deref(),
            Some("b@example.com")
        );
        assert!(gem.ranking[0].score > gem.ranking[1].score);

        // Hystérésis : correspondance même si `last_chosen` a enregistré un `connection_id`.
        let acc_a = mk_account("a@ex.com", 60, 72, 100, 0, None, Some("Pro"), now);
        let acc_b = mk_account("b@ex.com", 62, 70, 100, 0, None, Some("Pro"), now);
        let last_cid = LastAccountChoice {
            account_key: "conn-a@ex.com".into(),
            connection_id: "conn-a@ex.com".into(),
            chosen_at: now - 30,
            score: 200,
            reason: "prev".into(),
        };
        let rec_hyst = score_account_snapshots(
            "codex",
            "default",
            &[acc_a, acc_b],
            &EngineArbitragePolicy::default(),
            Some(&last_cid),
            now,
        );
        assert_eq!(
            rec_hyst.recommended_account_key.as_deref(),
            Some("a@ex.com")
        );
        assert!(rec_hyst.ranking[0].hysteresis_applied);
    }

    #[test]
    fn spec321_2026_plan_presets_and_model_tiers_cover_active_catalog() {
        let presets = provider_plan_presets();
        assert!(
            presets["codex"]
                .iter()
                .any(|p| p.label == "Pro 500" && p.monthly_price == 500)
        );
        assert!(
            presets["claude"]
                .iter()
                .any(|p| p.label == "Ultra" && p.monthly_price == 200)
        );
        assert!(
            presets["antigravity"]
                .iter()
                .any(|p| p.label == "AI Ultra 200" && p.monthly_price == 200)
        );
        assert!(
            presets["cursor"]
                .iter()
                .any(|p| p.label == "Super" && p.monthly_price == 100)
        );

        assert_eq!(default_model_tier("gemini-4-neon-high"), ModelTier::Tier1);
        assert_eq!(
            default_model_tier("gemini-4-hydrogen-xhigh"),
            ModelTier::Tier1
        );
        assert_eq!(default_model_tier("gemini-4-neon-low"), ModelTier::Tier2);
        assert_eq!(default_model_tier("gpt-6.2-astra"), ModelTier::Tier1);
        assert_eq!(default_model_tier("gpt-6.2-sol"), ModelTier::Tier2);
        assert_eq!(
            default_model_tier("gemini-3.8-flash-high"),
            ModelTier::Tier3
        );
        assert_eq!(default_model_tier("gpt-6-luna"), ModelTier::Tier3);
        assert_eq!(default_model_tier("composer-2.5"), ModelTier::Tier2);
        assert_eq!(default_model_tier("composer-1"), ModelTier::Tier3);
    }

    #[test]
    fn spec477_claude_fable_pool_isolated_in_arbitrage_and_pool_mapping() {
        use crate::usage_quotas::{QuotaWindow, SubscriptionQuota};
        assert_eq!(pool_for_model("claude", Some("claude-fable-5-2")), "fable");
        assert_eq!(pool_for_model("claude", Some("claude-opus-5-5")), "default");
        assert_eq!(
            pool_for_model("claude", Some("claude-sonnet-5-5")),
            "default"
        );
        assert_eq!(
            pool_for_model("claude", Some("claude-haiku-5-5")),
            "default"
        );

        let now = 1_796_734_000_i64;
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
            windows: vec![
                QuotaWindow {
                    window: "five_hour".into(),
                    label: "5h".into(),
                    pool: None,
                    used_percent: Some(0),
                    remaining_percent: Some(100),
                    resets_at: None,
                    status: "idle".into(),
                    delta_1h: None,
                    own_used_percent: None,
                    observed_at: Some(now),
                },
                QuotaWindow {
                    window: "seven_day".into(),
                    label: "7j".into(),
                    pool: None,
                    used_percent: Some(74),
                    remaining_percent: Some(26),
                    resets_at: Some(now + 400_000),
                    status: "available".into(),
                    delta_1h: None,
                    own_used_percent: None,
                    observed_at: Some(now),
                },
                QuotaWindow {
                    window: "seven_day_fable".into(),
                    label: "Fable · 7j (50 %)".into(),
                    pool: Some("fable".into()),
                    used_percent: Some(100),
                    remaining_percent: Some(0),
                    resets_at: Some(now + 400_000),
                    status: "rejected".into(),
                    delta_1h: None,
                    own_used_percent: None,
                    observed_at: Some(now),
                },
            ],
            credits_balance: None,
            credits_unlimited: false,
            manual_resets_available: Some(0),
            manual_reset_expirations: vec![],
            observed_at: Some(now),
            detail: None,
        };
        let recs =
            recommendations_from_subscriptions(&[sub], &AccountArbitrageFile::default(), now);
        let rec_default = recs
            .iter()
            .find(|r| r.engine == "claude" && r.pool == "default")
            .expect("arbitrage Claude global");
        let rec_fable = recs
            .iter()
            .find(|r| r.engine == "claude" && r.pool == "fable")
            .expect("arbitrage Claude Fable");
        assert!(
            rec_default.ranking[0].eligible,
            "Claude global doit rester éligible (26 %)"
        );
        assert_eq!(rec_default.ranking[0].remaining_7d_percent, Some(26));
        assert!(
            !rec_fable.ranking[0].eligible,
            "Claude Fable doit être épuisé (0 %)"
        );
        assert_eq!(rec_fable.ranking[0].remaining_7d_percent, Some(0));
    }

    #[test]
    fn spec321_imminent_weekly_reset_beats_multi_day_banked_resets() {
        let now = 1_800_000_000;
        // Compte A : 51 % restants, remise à zéro 7j dans 12 h -> risque élevé de gaspillage.
        let expiring_7d = mk_account(
            "compte-b@example.com",
            51,
            12,
            100,
            0,
            None,
            Some("Ultra"),
            now,
        );
        // Compte B : 41 % restants, reset 7j dans 28 h, 2 resets en banque (3,5 j et 77 j).
        let mut with_banked = mk_account(
            "compte-e@example.com",
            41,
            28,
            100,
            2,
            None,
            Some("Ultra"),
            now,
        );
        with_banked.manual_reset_expirations = vec![now + 84 * 3600, now + 77 * 86_400];
        let last = LastAccountChoice {
            account_key: "compte-e@example.com".into(),
            connection_id: "conn-compte-e@example.com".into(),
            chosen_at: now - 120,
            score: 500,
            reason: "prev".into(),
        };
        let rec = score_account_snapshots(
            "claude",
            "default",
            &[expiring_7d, with_banked],
            &EngineArbitragePolicy::default(),
            Some(&last),
            now,
        );
        assert_eq!(
            rec.recommended_account_key.as_deref(),
            Some("compte-b@example.com"),
            "le quota 7j expirant dans 12 h doit passer devant des resets en banque à 3,5 j / 77 j"
        );

        // En revanche, quand ce compte vient de réinitialiser (86 %, reset dans 160 h),
        // compte-e@example.com (41 %, reset dans 28 h + reset en banque dans 3,5 j) garde la priorité.
        let fresh_7d = mk_account(
            "compte-b@example.com",
            86,
            160,
            100,
            0,
            None,
            Some("Ultra"),
            now,
        );
        let mut moi_near = mk_account(
            "compte-e@example.com",
            41,
            28,
            100,
            2,
            None,
            Some("Ultra"),
            now,
        );
        moi_near.manual_reset_expirations = vec![now + 84 * 3600, now + 77 * 86_400];
        let rec_fresh = score_account_snapshots(
            "claude",
            "default",
            &[fresh_7d, moi_near],
            &EngineArbitragePolicy::default(),
            None,
            now,
        );
        assert_eq!(
            rec_fresh.recommended_account_key.as_deref(),
            Some("compte-e@example.com")
        );

        // Et un reset en banque expirant sous 24 h prime toujours devant un compte à 60 h du reset.
        let non_imminent = mk_account(
            "compte-b@example.com",
            55,
            60,
            100,
            0,
            None,
            Some("Ultra"),
            now,
        );
        let mut urgent_banked = mk_account(
            "compte-e@example.com",
            35,
            80,
            100,
            1,
            None,
            Some("Ultra"),
            now,
        );
        urgent_banked.manual_reset_expirations = vec![now + 18 * 3600];
        let rec_urgent_banked = score_account_snapshots(
            "claude",
            "default",
            &[non_imminent, urgent_banked],
            &EngineArbitragePolicy::default(),
            None,
            now,
        );
        assert_eq!(
            rec_urgent_banked.recommended_account_key.as_deref(),
            Some("compte-e@example.com")
        );

        // Un compte à reset 7j imminent mais saturé sur sa fenêtre 5h (2 %) ne doit PAS
        // bénéficier d'imminent_waste_pts ni dépasser un compte sain en 5h.
        let saturated_imminent = mk_account(
            "saturated-imminent@ex.com",
            51,
            12,
            2,
            0,
            None,
            Some("Ultra"),
            now,
        );
        let healthy_other = mk_account(
            "healthy-other@ex.com",
            65,
            96,
            95,
            0,
            None,
            Some("Ultra"),
            now,
        );
        let rec_sat = score_account_snapshots(
            "claude",
            "default",
            &[saturated_imminent, healthy_other],
            &EngineArbitragePolicy::default(),
            None,
            now,
        );
        assert_eq!(
            rec_sat.recommended_account_key.as_deref(),
            Some("healthy-other@ex.com"),
            "la pénalité 5h doit aussi désactiver imminent_waste_pts"
        );
    }
}
