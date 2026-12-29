//! Configuration en cascade hors Git de Bridget (`~/.config/bridget/settings.json`, Spec 326).
//!
//! Principes invariants :
//! - Aucune preference personnelle ni ordre arbitraire de fournisseurs code en dur :
//!   sans fichier `settings.json`, `InstanceSettings::factory_defaults()` applique des
//!   reglages strictement neutres (`resume_on_limit = false`, `family_order = []`,
//!   `producer_quota_policy = Propose`, `verifier_quota_policy = SwitchAndReport`).
//! - Cascade a 3 niveaux (`Usine neutre -> Instance globale -> Surcharge par projet`)
//!   champ par champ (y compris pour les 6 gardes pre-revue), avec indication de la
//!   source (`default` | `instance` | `project`) et reinitialisation individuelle (`reset_keys`).
//! - Tout modele decouvert non encore classe par l'utilisateur est immediatement routable
//!   et affecte par prudence a `CapabilityClass::A` avec `unclassified = true`.
//! - Ecriture atomique en permissions `0600`, garde `version == 1` (refus d'ecraser un
//!   fichier `version > 1` lors d'un rollback), et cache de rechargement a chaud sur `(mtime, len)`.

pub(crate) mod limits;

use bridget_transport::poison::RecoverPoison;
use bridget_transport::protocol::{CapabilityClass, QuotaExhaustionPolicy};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use std::time::{Instant, SystemTime};

pub const SETTINGS_SCHEMA_VERSION: u16 = 1;

pub const ALLOWED_SWATCH_COLORS: &[&str] = &[
    "gray", "red", "orange", "amber", "yellow", "lime", "green", "emerald", "teal", "cyan", "sky",
    "blue", "indigo", "violet", "purple", "fuchsia", "pink", "rose",
];

pub const ALLOWED_ENTITY_ICONS: &[&str] = &[
    "cube", "book", "bridge", "compass", "terminal", "cpu", "laptop", "shield", "layers", "globe",
    "sparkles", "folder",
];

pub const ALLOWED_CLASS_EFFORTS: &[&str] = &["low", "medium", "high", "xhigh", "max"];
const EFFORT_LADDER: &[&str] = &["low", "medium", "high", "xhigh", "max", "ultra"];

static SETTINGS_WRITE_LOCK: LazyLock<Mutex<()>> = LazyLock::new(|| Mutex::new(()));

struct CachedSettings {
    path: PathBuf,
    mtime: Option<SystemTime>,
    len: u64,
    checked_at: Instant,
    from_file: bool,
    settings: InstanceSettings,
}

static SETTINGS_CACHE: LazyLock<Mutex<Option<CachedSettings>>> = LazyLock::new(|| Mutex::new(None));

pub fn is_valid_swatch_color(color: &str) -> bool {
    ALLOWED_SWATCH_COLORS.contains(&color.trim())
}

pub fn is_valid_entity_icon(icon: &str) -> bool {
    ALLOWED_ENTITY_ICONS.contains(&icon.trim())
}

fn default_schema_version() -> u16 {
    SETTINGS_SCHEMA_VERSION
}

fn default_accent_color() -> String {
    "indigo".into()
}

fn default_entity_color() -> String {
    "blue".into()
}

fn default_entity_icon() -> String {
    "folder".into()
}

fn default_true() -> bool {
    true
}

fn default_class_a() -> CapabilityClass {
    CapabilityClass::A
}

fn default_verifier_quota_policy() -> QuotaExhaustionPolicy {
    QuotaExhaustionPolicy::SwitchAndReport
}

fn default_cache_ttl_secs() -> u64 {
    300
}

fn default_cache_min_quota_pct() -> u8 {
    10
}

fn default_guard_exclude_paths() -> Vec<String> {
    vec!["*test*".into(), "*tests*".into()]
}

fn default_guard_forbidden_paths() -> Vec<String> {
    vec![".env".into(), ".env.*".into(), "node_modules/**".into()]
}

fn default_max_file_bytes() -> Option<u64> {
    Some(10 * 1024 * 1024)
}

fn default_min_occurrences() -> u32 {
    3
}

fn default_auto_demote_age_months() -> u16 {
    6
}

pub fn default_class_efforts() -> BTreeMap<CapabilityClass, String> {
    let mut m = BTreeMap::new();
    m.insert(CapabilityClass::S, "xhigh".into());
    m.insert(CapabilityClass::A, "high".into());
    m.insert(CapabilityClass::B, "medium".into());
    m.insert(CapabilityClass::C, "low".into());
    m
}

pub fn is_valid_year_month(raw: &str) -> bool {
    let b = raw.trim().as_bytes();
    if b.len() != 7 || b[4] != b'-' {
        return false;
    }
    if !b[0..4].iter().all(u8::is_ascii_digit) || !b[5..7].iter().all(u8::is_ascii_digit) {
        return false;
    }
    let year: u32 = raw.trim()[0..4].parse().unwrap_or(0);
    let month: u32 = raw.trim()[5..7].parse().unwrap_or(0);
    (2020..=2099).contains(&year) && (1..=12).contains(&month)
}

pub fn parse_year_month_index(ym: &str) -> Option<i32> {
    let s = ym.trim();
    if !is_valid_year_month(s) {
        return None;
    }
    let y: i32 = s[0..4].parse().ok()?;
    let m: i32 = s[5..7].parse().ok()?;
    Some(y * 12 + (m - 1))
}

pub fn unix_ts_to_year_month(ts: i64) -> Option<String> {
    if ts <= 1_577_836_800 {
        return None;
    }
    // Conversion civile UTC (algorithme de Howard Hinnant, O(1), sans dependance externe).
    let days = ts.div_euclid(86_400);
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let mut y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    if m <= 2 {
        y += 1;
    }
    if !(2020..=2099).contains(&y) {
        return None;
    }
    Some(format!("{y:04}-{m:02}"))
}

/// Separe un eventuel suffixe de niveau de reflexion colle au nom du modele (ex. Antigravity
/// `gemini-4-neon-xhigh` -> `("gemini-4-neon", Some("xhigh"))`, `claude-opus-5-5-low` ->
/// `("claude-opus-5-5", Some("low"))`), tout en laissant intacts les vrais noms de modeles.
pub fn split_model_effort_suffix(raw: &str) -> (String, Option<&'static str>) {
    let lower = raw.trim().to_ascii_lowercase();
    for (suffix, norm) in [
        ("-xhigh", "xhigh"),
        ("-medium", "medium"),
        ("-ultra", "ultra"),
        ("-high", "high"),
        ("-low", "low"),
        ("-max", "max"),
    ] {
        if let Some(prefix) = lower.strip_suffix(suffix)
            && !prefix.is_empty()
        {
            return (prefix.to_string(), Some(norm));
        }
    }
    (lower, None)
}

pub fn canonical_base_model(raw: &str) -> String {
    split_model_effort_suffix(raw).0
}

pub fn is_internal_orchestrator_alias(base_model: &str) -> bool {
    let b = base_model.trim().to_ascii_lowercase();
    b == "gemini-pro-orchestrator" || b.starts_with("gemini-pro-orchestrator-")
}

/// Choisit le niveau de reflexion supporte le plus proche de `desired` (en privilegiant le meme
/// niveau, sinon le niveau immediatement inferieur disponible, sinon le niveau superieur le plus proche).
pub fn pick_closest_supported_effort(desired: &str, supported: &[String]) -> Option<String> {
    if supported.is_empty() {
        return None;
    }
    let desired_norm = desired.trim().to_ascii_lowercase();
    if let Some(exact) = supported
        .iter()
        .find(|s| s.trim().eq_ignore_ascii_case(&desired_norm))
    {
        return Some(exact.trim().to_ascii_lowercase());
    }
    let target_idx = EFFORT_LADDER
        .iter()
        .position(|e| *e == desired_norm)
        .unwrap_or(2);
    for idx in (0..target_idx).rev() {
        let cand = EFFORT_LADDER[idx];
        if let Some(found) = supported
            .iter()
            .find(|s| s.trim().eq_ignore_ascii_case(cand))
        {
            return Some(found.trim().to_ascii_lowercase());
        }
    }
    for cand in EFFORT_LADDER.iter().skip(target_idx + 1) {
        if let Some(found) = supported
            .iter()
            .find(|s| s.trim().eq_ignore_ascii_case(cand))
        {
            return Some(found.trim().to_ascii_lowercase());
        }
    }
    None
}

fn parse_ver_pair(seg: &str) -> Option<(u32, u32)> {
    if let Some((maj, min)) = seg.split_once('.') {
        let a: u32 = maj.parse().ok()?;
        let b: u32 = min.parse().ok()?;
        Some((a, b))
    } else {
        let a: u32 = seg.parse().ok()?;
        Some((a, 0))
    }
}

/// Extrait `(lignee, (majeur, mineur))` depuis un identifiant de modele de base canonique.
/// Exemples :
/// - `gpt-6.2-sol` -> `Some(("gpt-sol", (6, 2)))`
/// - `claude-opus-5-5` -> `Some(("claude-opus", (5, 5)))`
/// - `claude-opus-5` -> `Some(("claude-opus", (5, 0)))`
/// - `gemini-4-neon` -> `Some(("gemini-neon", (4, 0)))`
/// - `composer-2.5` -> `Some(("composer", (2, 5)))`
pub fn parse_model_lineage_version(base_model: &str) -> Option<(String, (u32, u32))> {
    let b = canonical_base_model(base_model);
    if b.is_empty() || b == "auto" || is_internal_orchestrator_alias(&b) {
        return None;
    }
    if let Some(rest) = b.strip_prefix("gpt-") {
        if let Some((ver_str, tier)) = rest.split_once('-')
            && let Some(ver) = parse_ver_pair(ver_str)
            && !tier.is_empty()
        {
            return Some((format!("gpt-{tier}"), ver));
        }
        if let Some(ver) = parse_ver_pair(rest) {
            return Some(("gpt".into(), ver));
        }
    }
    if let Some(rest) = b.strip_prefix("claude-") {
        let parts: Vec<&str> = rest.split('-').collect();
        if parts.len() >= 2 && parts[0].chars().all(|c| c.is_ascii_alphabetic()) {
            let tier = parts[0];
            if parts.len() == 2
                && let Some(ver) = parse_ver_pair(parts[1])
            {
                return Some((format!("claude-{tier}"), ver));
            }
            if parts.len() == 3
                && let (Ok(maj), Ok(min)) = (parts[1].parse::<u32>(), parts[2].parse::<u32>())
                && min < 100
            {
                return Some((format!("claude-{tier}"), (maj, min)));
            }
        }
    }
    if let Some(rest) = b.strip_prefix("gemini-")
        && let Some((ver_str, tier)) = rest.split_once('-')
        && let Some(ver) = parse_ver_pair(ver_str)
        && !tier.is_empty()
    {
        return Some((format!("gemini-{tier}"), ver));
    }
    if let Some((prefix, ver_str)) = b.rsplit_once('-')
        && !prefix.is_empty()
        && let Some(ver) = parse_ver_pair(ver_str)
    {
        return Some((prefix.to_string(), ver));
    }
    None
}

/// Referentiel factuel initial des mois de sortie (`AAAA-MM`) pour les modeles historiques
/// deja presents avant l'horodatage `observed_at` de la decouverte automatique.
pub fn known_model_release_month(base_model: &str) -> Option<&'static str> {
    let b = canonical_base_model(base_model);
    match b.as_str() {
        "gemini-3.8-flash" | "composer-1" => Some("2026-02"),
        "gpt-5.6-sol" | "gpt-5.6-terra" | "gpt-5.6-luna" => Some("2026-03"),
        "gpt-5.5" => Some("2026-04"),
        "composer-2.5" => Some("2026-05"),
        "claude-opus-5" => Some("2026-07"),
        "gpt-6-sol" | "gpt-6-astra" | "gpt-6-luna" => Some("2026-08"),
        "gpt-6.1-sol" | "claude-opus-5-5" | "claude-sonnet-5-5" => Some("2026-09"),
        "gpt-6.1-terra" | "claude-haiku-5-5" => Some("2026-10"),
        "claude-fable-5-2" | "gpt-6.2-sol" | "gpt-6.2-astra" | "gemini-4-neon"
        | "gemini-4-carbon" | "gemini-4-hydrogen" | "gemini-4-argon" | "gpt-oss-120b"
        | "glm-5.4" => Some("2026-11"),
        "gpt-6.3-astra" => Some("2026-12"),
        _ => None,
    }
}

fn step_down_class(class: CapabilityClass, steps: u32) -> Option<CapabilityClass> {
    let idx: i32 = match class {
        CapabilityClass::S => 0,
        CapabilityClass::A => 1,
        CapabilityClass::B => 2,
        CapabilityClass::C => 3,
    };
    match idx + (steps as i32) {
        0 => Some(CapabilityClass::S),
        1 => Some(CapabilityClass::A),
        2 => Some(CapabilityClass::B),
        3 => Some(CapabilityClass::C),
        _ => None,
    }
}

fn class_severity_index(class: CapabilityClass) -> u8 {
    match class {
        CapabilityClass::S => 0,
        CapabilityClass::A => 1,
        CapabilityClass::B => 2,
        CapabilityClass::C => 3,
    }
}

pub(crate) fn gemini_4_lineage_class(model: &str) -> Option<CapabilityClass> {
    match canonical_base_model(model).as_str() {
        "gemini-4-carbon" => Some(CapabilityClass::S),
        "gemini-4-neon" => Some(CapabilityClass::A),
        "gemini-4-hydrogen" => Some(CapabilityClass::C),
        _ => None,
    }
}

fn natural_lineage_nominal_class(base_model: &str) -> Option<CapabilityClass> {
    let b = canonical_base_model(base_model);
    if let Some(class) = gemini_4_lineage_class(&b) {
        Some(class)
    } else if b.contains("opus") || b.contains("fable") || b.contains("astra") {
        Some(CapabilityClass::S)
    } else if b.contains("haiku")
        || b.contains("luna")
        || b.contains("hydrogen")
        || b.contains("flash")
    {
        Some(CapabilityClass::C)
    } else if b.contains("terra") || b.starts_with("glm-") {
        Some(CapabilityClass::B)
    } else if b.contains("sonnet") || b.contains("-sol") || b.starts_with("composer-") {
        Some(CapabilityClass::A)
    } else {
        None
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EntityVisualIdentity {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default = "default_entity_color")]
    pub color: String,
    #[serde(default = "default_entity_icon")]
    pub icon: String,
}

impl Default for EntityVisualIdentity {
    fn default() -> Self {
        Self {
            label: None,
            color: default_entity_color(),
            icon: default_entity_icon(),
        }
    }
}

impl EntityVisualIdentity {
    pub fn validate(&self) -> Result<(), String> {
        if let Some(lbl) = &self.label
            && (lbl.len() > 64 || lbl.chars().any(char::is_control))
        {
            return Err("identite visuelle : label invalide (<= 64 car. sans controle)".into());
        }
        if !is_valid_swatch_color(&self.color) {
            return Err(format!(
                "identite visuelle : couleur '{}' invalide (18 teintes autorisees)",
                self.color
            ));
        }
        if !is_valid_entity_icon(&self.icon) {
            return Err(format!(
                "identite visuelle : icone '{}' invalide (12 icones autorisees)",
                self.icon
            ));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PreVerifyGuardsConfig {
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default = "default_true")]
    pub require_clean_worktree: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commit_message_regex: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub forbidden_added_line_regex: Option<String>,
    #[serde(default = "default_guard_exclude_paths")]
    pub exclude_paths: Vec<String>,
    #[serde(default = "default_guard_forbidden_paths")]
    pub forbidden_paths_glob: Vec<String>,
    #[serde(default = "default_max_file_bytes")]
    pub max_file_bytes: Option<u64>,
    #[serde(default = "default_true")]
    pub no_external_symlinks: bool,
}

impl Default for PreVerifyGuardsConfig {
    fn default() -> Self {
        Self::factory_defaults()
    }
}

impl PreVerifyGuardsConfig {
    pub fn factory_defaults() -> Self {
        Self {
            enabled: true,
            require_clean_worktree: true,
            commit_message_regex: None,
            forbidden_added_line_regex: None,
            exclude_paths: default_guard_exclude_paths(),
            forbidden_paths_glob: default_guard_forbidden_paths(),
            max_file_bytes: default_max_file_bytes(),
            no_external_symlinks: true,
        }
    }
}

/// Surcharge champ par champ des 6 gardes pre-revue au niveau d'un projet.
/// Pour les chaines optionnelles (`commit_message_regex`, `forbidden_added_line_regex`),
/// `None` signifie herite du global, `Some("")` desactive le motif sur ce projet,
/// et `Some(motif)` remplace le motif global. Pour `max_file_bytes`, `Some(0)` desactive
/// le plafond sur ce projet.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct PreVerifyGuardsOverride {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub require_clean_worktree: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commit_message_regex: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub forbidden_added_line_regex: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exclude_paths: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub forbidden_paths_glob: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_file_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub no_external_symlinks: Option<bool>,
}

impl PreVerifyGuardsOverride {
    pub fn is_empty(&self) -> bool {
        self.enabled.is_none()
            && self.require_clean_worktree.is_none()
            && self.commit_message_regex.is_none()
            && self.forbidden_added_line_regex.is_none()
            && self.exclude_paths.is_none()
            && self.forbidden_paths_glob.is_none()
            && self.max_file_bytes.is_none()
            && self.no_external_symlinks.is_none()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ScopedOrchestrationSettings {
    #[serde(default = "default_class_a")]
    pub default_producer_class: CapabilityClass,
    #[serde(default = "default_class_a")]
    pub default_verifier_class: CapabilityClass,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_pre_verify_class: Option<CapabilityClass>,
    #[serde(default)]
    pub default_resume_on_limit: bool,
    #[serde(default)]
    pub producer_quota_policy: QuotaExhaustionPolicy,
    #[serde(default = "default_verifier_quota_policy")]
    pub verifier_quota_policy: QuotaExhaustionPolicy,
    #[serde(default = "default_cache_ttl_secs")]
    pub cache_affinity_ttl_secs: u64,
    #[serde(default = "default_cache_min_quota_pct")]
    pub cache_affinity_min_quota_pct: u8,
    #[serde(default)]
    pub guards: PreVerifyGuardsConfig,
    #[serde(default)]
    pub auto_land_approved_commits: bool,
}

impl Default for ScopedOrchestrationSettings {
    fn default() -> Self {
        Self::factory_defaults()
    }
}

impl ScopedOrchestrationSettings {
    pub fn factory_defaults() -> Self {
        Self {
            default_producer_class: CapabilityClass::A,
            default_verifier_class: CapabilityClass::A,
            default_pre_verify_class: None,
            default_resume_on_limit: false,
            producer_quota_policy: QuotaExhaustionPolicy::Propose,
            verifier_quota_policy: QuotaExhaustionPolicy::SwitchAndReport,
            cache_affinity_ttl_secs: 300,
            cache_affinity_min_quota_pct: 10,
            guards: PreVerifyGuardsConfig::factory_defaults(),
            auto_land_approved_commits: false,
        }
    }

    pub fn validate(&self) -> Result<(), String> {
        if self.cache_affinity_ttl_secs > 3600 {
            return Err(
                "cache_affinity_ttl_secs doit etre compris entre 0 et 3600 secondes".into(),
            );
        }
        if self.cache_affinity_min_quota_pct > 95 {
            return Err("cache_affinity_min_quota_pct doit etre compris entre 0 et 95 %".into());
        }
        if let Some(pat) = self.guards.commit_message_regex.as_deref()
            && !pat.is_empty()
        {
            crate::pre_verify_guards::validate_safe_regex(pat)
                .map_err(|e| format!("guards.commit_message_regex invalide : {e}"))?;
        }
        if let Some(pat) = self.guards.forbidden_added_line_regex.as_deref()
            && !pat.is_empty()
        {
            crate::pre_verify_guards::validate_safe_regex(pat)
                .map_err(|e| format!("guards.forbidden_added_line_regex invalide : {e}"))?;
        }
        for g in &self.guards.exclude_paths {
            crate::pre_verify_guards::validate_safe_glob(g)
                .map_err(|e| format!("guards.exclude_paths ('{g}') : {e}"))?;
        }
        for g in &self.guards.forbidden_paths_glob {
            crate::pre_verify_guards::validate_safe_glob(g)
                .map_err(|e| format!("guards.forbidden_paths_glob ('{g}') : {e}"))?;
        }
        Ok(())
    }
}

mod double_option_class {
    use bridget_transport::protocol::CapabilityClass;
    use serde::{Deserialize, Deserializer, Serialize, Serializer};

    pub fn serialize<S>(
        value: &Option<Option<CapabilityClass>>,
        serializer: S,
    ) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        match value {
            None => serializer.serialize_none(),
            Some(inner) => inner.serialize(serializer),
        }
    }

    pub fn deserialize<'de, D>(deserializer: D) -> Result<Option<Option<CapabilityClass>>, D::Error>
    where
        D: Deserializer<'de>,
    {
        Option::<CapabilityClass>::deserialize(deserializer).map(Some)
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProjectSettingsOverride {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_producer_class: Option<CapabilityClass>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_verifier_class: Option<CapabilityClass>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "double_option_class"
    )]
    pub default_pre_verify_class: Option<Option<CapabilityClass>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_resume_on_limit: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub producer_quota_policy: Option<QuotaExhaustionPolicy>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verifier_quota_policy: Option<QuotaExhaustionPolicy>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_affinity_ttl_secs: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_affinity_min_quota_pct: Option<u8>,
    #[serde(default, skip_serializing_if = "PreVerifyGuardsOverride::is_empty")]
    pub guards: PreVerifyGuardsOverride,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_land_approved_commits: Option<bool>,
}

impl ProjectSettingsOverride {
    pub fn is_empty(&self) -> bool {
        self.default_producer_class.is_none()
            && self.default_verifier_class.is_none()
            && self.default_pre_verify_class.is_none()
            && self.default_resume_on_limit.is_none()
            && self.producer_quota_policy.is_none()
            && self.verifier_quota_policy.is_none()
            && self.cache_affinity_ttl_secs.is_none()
            && self.cache_affinity_min_quota_pct.is_none()
            && self.guards.is_empty()
            && self.auto_land_approved_commits.is_none()
    }

    pub fn reset_key(&mut self, key: &str) -> Result<(), String> {
        match key {
            "default_producer_class" => self.default_producer_class = None,
            "default_verifier_class" => self.default_verifier_class = None,
            "default_pre_verify_class" => self.default_pre_verify_class = None,
            "default_resume_on_limit" => self.default_resume_on_limit = None,
            "producer_quota_policy" => self.producer_quota_policy = None,
            "verifier_quota_policy" => self.verifier_quota_policy = None,
            "cache_affinity_ttl_secs" => self.cache_affinity_ttl_secs = None,
            "cache_affinity_min_quota_pct" => self.cache_affinity_min_quota_pct = None,
            "auto_land_approved_commits" => self.auto_land_approved_commits = None,
            "guards.enabled" => self.guards.enabled = None,
            "guards.require_clean_worktree" => self.guards.require_clean_worktree = None,
            "guards.commit_message_regex" => self.guards.commit_message_regex = None,
            "guards.forbidden_added_line_regex" => self.guards.forbidden_added_line_regex = None,
            "guards.exclude_paths" => self.guards.exclude_paths = None,
            "guards.forbidden_paths_glob" => self.guards.forbidden_paths_glob = None,
            "guards.max_file_bytes" => self.guards.max_file_bytes = None,
            "guards.no_external_symlinks" => self.guards.no_external_symlinks = None,
            other => return Err(format!("cle de surcharge projet inconnue : '{other}'")),
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct IntrospectionConfig {
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default = "default_min_occurrences")]
    pub min_occurrences: u32,
    /// `None` = 100 % deterministe a 0 jeton LLM ; `Some("glm-5.4")` = synthese courte opt-in.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub llm_summarizer_model: Option<String>,
}

impl Default for IntrospectionConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            min_occurrences: 3,
            llm_summarizer_model: None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SettingSource {
    Default,
    Instance,
    Project,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ResolvedOrchestrationSettings {
    pub effective: ScopedOrchestrationSettings,
    pub sources: BTreeMap<String, SettingSource>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiscoveredModelInput {
    pub engine: String,
    pub model: String,
    #[serde(default)]
    pub supported_efforts: Vec<String>,
    #[serde(default)]
    pub observed_at: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiscoveredModelClassification {
    pub model: String,
    pub engines: Vec<String>,
    #[serde(default)]
    pub supported_efforts: Vec<String>,
    pub nominal_class: CapabilityClass,
    pub effective_class: CapabilityClass,
    pub unclassified: bool,
    #[serde(default)]
    pub archived: bool,
    #[serde(default)]
    pub manually_archived: bool,
    #[serde(default)]
    pub pinned: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub release_date: Option<String>,
    #[serde(default)]
    pub release_date_source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lineage: Option<String>,
    #[serde(default)]
    pub generations_behind: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub age_months: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub demotion_reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct InstanceSettings {
    #[serde(default = "default_schema_version")]
    pub version: u16,
    #[serde(default = "default_accent_color")]
    pub console_accent_color: String,
    #[serde(default)]
    pub classes: BTreeMap<CapabilityClass, Vec<String>>,
    #[serde(default = "default_class_efforts")]
    pub class_default_efforts: BTreeMap<CapabilityClass, String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub model_release_dates: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    pub archived_models: BTreeSet<String>,
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    pub pinned_model_classes: BTreeSet<String>,
    #[serde(default = "default_true")]
    pub auto_demote_by_lineage: bool,
    #[serde(default = "default_auto_demote_age_months")]
    pub auto_demote_by_age_months: u16,
    #[serde(default)]
    pub family_order: Vec<String>,
    #[serde(default)]
    pub global: ScopedOrchestrationSettings,
    #[serde(default)]
    pub project_identities: BTreeMap<String, EntityVisualIdentity>,
    #[serde(default)]
    pub machine_identities: BTreeMap<String, EntityVisualIdentity>,
    #[serde(default)]
    pub projects: BTreeMap<String, ProjectSettingsOverride>,
    #[serde(default)]
    pub introspection: IntrospectionConfig,
    /// Missions actives simultanées permises à un même agent parent.
    #[serde(default = "default_max_missions_per_agent")]
    pub max_active_missions_per_agent: u16,
    /// Missions actives simultanées permises sur toute la flotte.
    #[serde(default = "default_max_missions_fleet")]
    pub max_active_missions_fleet: u16,
}

pub const DEFAULT_MAX_MISSIONS_PER_AGENT: u16 = 16;
pub const DEFAULT_MAX_MISSIONS_FLEET: u16 = 128;
fn default_max_missions_per_agent() -> u16 {
    DEFAULT_MAX_MISSIONS_PER_AGENT
}
fn default_max_missions_fleet() -> u16 {
    DEFAULT_MAX_MISSIONS_FLEET
}

/// Plafonds de missions actives réglés (agent parent, flotte), lus sans bloquer.
pub fn mission_caps() -> (usize, usize) {
    let (settings, _, _) = settings_snapshot_nonblocking();
    let mut per_agent = usize::from(settings.max_active_missions_per_agent);
    let mut fleet = usize::from(settings.max_active_missions_fleet);
    if let Ok(path) = default_settings_path() {
        if let Ok((source, choice)) =
            limits::effective_rule_with_source(&path, None, limits::Rule::ActiveMissionsPerOwner)
            && source != "factory"
        {
            per_agent = match choice {
                limits::Choice::Limit { value } => (value as usize).clamp(1, 10_000),
                limits::Choice::Off {} | limits::Choice::Warn { .. } => 10_000,
                limits::Choice::Inherit {} => per_agent,
            };
        }
        if let Ok((source, choice)) =
            limits::effective_rule_with_source(&path, None, limits::Rule::ActiveMissionsTotal)
            && source != "factory"
        {
            fleet = match choice {
                limits::Choice::Limit { value } => (value as usize).clamp(1, 10_000),
                limits::Choice::Off {} | limits::Choice::Warn { .. } => 10_000,
                limits::Choice::Inherit {} => fleet,
            };
        }
    }
    (per_agent, fleet)
}

impl Default for InstanceSettings {
    fn default() -> Self {
        Self::factory_defaults()
    }
}

impl InstanceSettings {
    pub fn factory_defaults() -> Self {
        Self {
            version: SETTINGS_SCHEMA_VERSION,
            console_accent_color: default_accent_color(),
            classes: BTreeMap::new(),
            class_default_efforts: default_class_efforts(),
            model_release_dates: BTreeMap::new(),
            archived_models: BTreeSet::new(),
            pinned_model_classes: BTreeSet::new(),
            auto_demote_by_lineage: true,
            auto_demote_by_age_months: default_auto_demote_age_months(),
            family_order: Vec::new(),
            global: ScopedOrchestrationSettings::factory_defaults(),
            project_identities: BTreeMap::new(),
            machine_identities: BTreeMap::new(),
            projects: BTreeMap::new(),
            introspection: IntrospectionConfig::default(),
            max_active_missions_per_agent: DEFAULT_MAX_MISSIONS_PER_AGENT,
            max_active_missions_fleet: DEFAULT_MAX_MISSIONS_FLEET,
        }
    }

    pub fn desired_effort_for_class(&self, class: CapabilityClass) -> &str {
        if let Some(eff) = self.class_default_efforts.get(&class) {
            let trimmed = eff.trim();
            if !trimmed.is_empty() {
                return trimmed;
            }
        }
        match class {
            CapabilityClass::S => "xhigh",
            CapabilityClass::A => "high",
            CapabilityClass::B => "medium",
            CapabilityClass::C => "low",
        }
    }

    /// Normalise sur place les identifiants de modeles en modeles de base canoniques
    /// (fusionnant les anciennes variantes suffixees `-xhigh/-high/-medium/-low`, retirant
    /// les alias internes d'orchestration et garantissant qu'un modele n'appartient qu'a une
    /// seule classe ou a `archived_models`).
    pub fn normalize_in_place(&mut self) {
        let defaults = default_class_efforts();
        let mut clean_efforts = BTreeMap::new();
        for cls in CapabilityClass::ALL {
            let val = self
                .class_default_efforts
                .get(&cls)
                .map(|s| s.trim().to_ascii_lowercase())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| defaults[&cls].clone());
            clean_efforts.insert(cls, val);
        }
        self.class_default_efforts = clean_efforts;

        let mut clean_dates = BTreeMap::new();
        for (k, v) in &self.model_release_dates {
            let base = canonical_base_model(k);
            let ym = v.trim();
            if !base.is_empty() && !is_internal_orchestrator_alias(&base) && !ym.is_empty() {
                clean_dates.insert(base, ym.to_string());
            }
        }
        self.model_release_dates = clean_dates;

        self.archived_models = self
            .archived_models
            .iter()
            .map(|m| canonical_base_model(m))
            .filter(|b| !b.is_empty() && !is_internal_orchestrator_alias(b))
            .collect();

        self.pinned_model_classes = self
            .pinned_model_classes
            .iter()
            .map(|m| canonical_base_model(m))
            .filter(|b| {
                !b.is_empty()
                    && !is_internal_orchestrator_alias(b)
                    && !self.archived_models.contains(b)
            })
            .collect();

        // Determiner la classe proprietaire unique de chaque modele de base :
        // 1. Si le modele de base non suffixe est deja present, sa premiere classe gagne.
        // 2. Sinon (anciennes variantes suffixees eclatees entre classes), la classe majoritaire
        //    gagne ; en cas d'egalite entre plusieurs classes (ex. -high en S, -medium en A, -low en C),
        //    la classe nominale naturelle de la lignee departage si elle figure parmi les ex-aequo.
        let mut explicit_unsuffixed: BTreeMap<String, CapabilityClass> = BTreeMap::new();
        let mut counts_by_base: BTreeMap<String, BTreeMap<CapabilityClass, usize>> =
            BTreeMap::new();
        for cls in CapabilityClass::ALL {
            if let Some(list) = self.classes.get(&cls) {
                for raw in list {
                    let (base, suf) = split_model_effort_suffix(raw);
                    if base.is_empty()
                        || is_internal_orchestrator_alias(&base)
                        || self.archived_models.contains(&base)
                    {
                        continue;
                    }
                    if suf.is_none() {
                        explicit_unsuffixed.entry(base.clone()).or_insert(cls);
                    }
                    *counts_by_base
                        .entry(base)
                        .or_default()
                        .entry(cls)
                        .or_insert(0) += 1;
                }
            }
        }

        let mut owner_class: BTreeMap<String, CapabilityClass> = BTreeMap::new();
        for (base, per_cls) in counts_by_base {
            if let Some(&cls) = explicit_unsuffixed.get(&base) {
                owner_class.insert(base, cls);
                continue;
            }
            let max_cnt = per_cls.values().copied().max().unwrap_or(0);
            let tied: Vec<CapabilityClass> = CapabilityClass::ALL
                .into_iter()
                .filter(|c| per_cls.get(c).copied().unwrap_or(0) == max_cnt)
                .collect();
            let chosen = if tied.len() == 1 {
                tied[0]
            } else if let Some(nat) = natural_lineage_nominal_class(&base)
                && tied.contains(&nat)
            {
                nat
            } else {
                tied[0]
            };
            owner_class.insert(base, chosen);
        }

        let mut clean_classes: BTreeMap<CapabilityClass, Vec<String>> = BTreeMap::new();
        for cls in CapabilityClass::ALL {
            if let Some(list) = self.classes.get(&cls) {
                let mut seen = BTreeSet::new();
                let mut out = Vec::new();
                for raw in list {
                    let base = canonical_base_model(raw);
                    if owner_class.get(&base) == Some(&cls) && seen.insert(base.clone()) {
                        out.push(base);
                    }
                }
                if !out.is_empty() {
                    clean_classes.insert(cls, out);
                }
            }
        }
        self.classes = clean_classes;
        self.projects.retain(|_, ov| !ov.is_empty());
    }

    pub fn validate(&self) -> Result<(), String> {
        if self.version == 0 || self.version > SETTINGS_SCHEMA_VERSION {
            return Err(format!(
                "settings.version={} non supportee par ce binaire (attendu {})",
                self.version, SETTINGS_SCHEMA_VERSION
            ));
        }
        if !is_valid_swatch_color(&self.console_accent_color) {
            return Err(format!(
                "console_accent_color '{}' invalide",
                self.console_accent_color
            ));
        }
        if self.auto_demote_by_age_months > 120 {
            return Err("auto_demote_by_age_months doit etre compris entre 0 et 120 mois".into());
        }
        if !(1..=64).contains(&self.max_active_missions_per_agent) {
            return Err("max_active_missions_per_agent doit être compris entre 1 et 64".into());
        }
        if !(8..=512).contains(&self.max_active_missions_fleet)
            || self.max_active_missions_fleet < self.max_active_missions_per_agent
        {
            return Err("max_active_missions_fleet doit être compris entre 8 et 512, et au moins égal au plafond par agent".into());
        }
        for (cls, eff) in &self.class_default_efforts {
            let norm = eff.trim().to_ascii_lowercase();
            if !ALLOWED_CLASS_EFFORTS.contains(&norm.as_str()) {
                return Err(format!(
                    "class_default_efforts.{} ('{}') invalide (attendu low, medium, high, xhigh ou max)",
                    cls.as_str(),
                    eff
                ));
            }
        }
        for (model, ym) in &self.model_release_dates {
            if model.trim().is_empty() || !is_valid_year_month(ym) {
                return Err(format!(
                    "model_release_dates['{}'] = '{}' invalide (attendu AAAA-MM)",
                    model, ym
                ));
            }
        }
        self.global.validate()?;
        for (pid, ident) in &self.project_identities {
            if pid.trim().is_empty() || pid.len() > 128 {
                return Err("project_identities : identifiant de projet invalide".into());
            }
            ident.validate()?;
        }
        for (mid, ident) in &self.machine_identities {
            if mid.trim().is_empty() || mid.len() > 128 {
                return Err("machine_identities : identifiant de machine invalide".into());
            }
            ident.validate()?;
        }
        for pid in self.projects.keys() {
            let resolved = self.resolve_for_project(Some(pid));
            resolved.effective.validate()?;
        }
        if !(2..=50).contains(&self.introspection.min_occurrences) {
            return Err("introspection.min_occurrences doit etre compris entre 2 et 50".into());
        }
        Ok(())
    }

    /// Resout la configuration effective pour `project_id` (ou global si `None`) avec la source
    /// exacte (`default` | `instance` | `project`) de chaque champ.
    pub fn resolve_for_project(&self, project_id: Option<&str>) -> ResolvedOrchestrationSettings {
        let factory = ScopedOrchestrationSettings::factory_defaults();
        let mut eff = self.global.clone();
        let mut sources = BTreeMap::new();

        macro_rules! mark_global {
            ($key:expr, $g:expr, $f:expr) => {
                sources.insert(
                    $key.to_string(),
                    if $g == $f {
                        SettingSource::Default
                    } else {
                        SettingSource::Instance
                    },
                );
            };
        }

        mark_global!(
            "default_producer_class",
            self.global.default_producer_class,
            factory.default_producer_class
        );
        mark_global!(
            "default_verifier_class",
            self.global.default_verifier_class,
            factory.default_verifier_class
        );
        mark_global!(
            "default_pre_verify_class",
            self.global.default_pre_verify_class,
            factory.default_pre_verify_class
        );
        mark_global!(
            "default_resume_on_limit",
            self.global.default_resume_on_limit,
            factory.default_resume_on_limit
        );
        mark_global!(
            "producer_quota_policy",
            self.global.producer_quota_policy,
            factory.producer_quota_policy
        );
        mark_global!(
            "verifier_quota_policy",
            self.global.verifier_quota_policy,
            factory.verifier_quota_policy
        );
        mark_global!(
            "cache_affinity_ttl_secs",
            self.global.cache_affinity_ttl_secs,
            factory.cache_affinity_ttl_secs
        );
        mark_global!(
            "cache_affinity_min_quota_pct",
            self.global.cache_affinity_min_quota_pct,
            factory.cache_affinity_min_quota_pct
        );
        mark_global!(
            "auto_land_approved_commits",
            self.global.auto_land_approved_commits,
            factory.auto_land_approved_commits
        );
        mark_global!(
            "guards.enabled",
            self.global.guards.enabled,
            factory.guards.enabled
        );
        mark_global!(
            "guards.require_clean_worktree",
            self.global.guards.require_clean_worktree,
            factory.guards.require_clean_worktree
        );
        mark_global!(
            "guards.commit_message_regex",
            self.global.guards.commit_message_regex,
            factory.guards.commit_message_regex
        );
        mark_global!(
            "guards.forbidden_added_line_regex",
            self.global.guards.forbidden_added_line_regex,
            factory.guards.forbidden_added_line_regex
        );
        mark_global!(
            "guards.exclude_paths",
            self.global.guards.exclude_paths,
            factory.guards.exclude_paths
        );
        mark_global!(
            "guards.forbidden_paths_glob",
            self.global.guards.forbidden_paths_glob,
            factory.guards.forbidden_paths_glob
        );
        mark_global!(
            "guards.max_file_bytes",
            self.global.guards.max_file_bytes,
            factory.guards.max_file_bytes
        );
        mark_global!(
            "guards.no_external_symlinks",
            self.global.guards.no_external_symlinks,
            factory.guards.no_external_symlinks
        );

        if let Some(ov) = project_id.and_then(|pid| self.projects.get(pid)) {
            if let Some(v) = ov.default_producer_class {
                eff.default_producer_class = v;
                sources.insert("default_producer_class".into(), SettingSource::Project);
            }
            if let Some(v) = ov.default_verifier_class {
                eff.default_verifier_class = v;
                sources.insert("default_verifier_class".into(), SettingSource::Project);
            }
            if let Some(v) = ov.default_pre_verify_class {
                eff.default_pre_verify_class = v;
                sources.insert("default_pre_verify_class".into(), SettingSource::Project);
            }
            if let Some(v) = ov.default_resume_on_limit {
                eff.default_resume_on_limit = v;
                sources.insert("default_resume_on_limit".into(), SettingSource::Project);
            }
            if let Some(v) = ov.producer_quota_policy {
                eff.producer_quota_policy = v;
                sources.insert("producer_quota_policy".into(), SettingSource::Project);
            }
            if let Some(v) = ov.verifier_quota_policy {
                eff.verifier_quota_policy = v;
                sources.insert("verifier_quota_policy".into(), SettingSource::Project);
            }
            if let Some(v) = ov.cache_affinity_ttl_secs {
                eff.cache_affinity_ttl_secs = v;
                sources.insert("cache_affinity_ttl_secs".into(), SettingSource::Project);
            }
            if let Some(v) = ov.cache_affinity_min_quota_pct {
                eff.cache_affinity_min_quota_pct = v;
                sources.insert(
                    "cache_affinity_min_quota_pct".into(),
                    SettingSource::Project,
                );
            }
            if let Some(v) = ov.auto_land_approved_commits {
                eff.auto_land_approved_commits = v;
                sources.insert("auto_land_approved_commits".into(), SettingSource::Project);
            }
            if let Some(v) = ov.guards.enabled {
                eff.guards.enabled = v;
                sources.insert("guards.enabled".into(), SettingSource::Project);
            }
            if let Some(v) = ov.guards.require_clean_worktree {
                eff.guards.require_clean_worktree = v;
                sources.insert(
                    "guards.require_clean_worktree".into(),
                    SettingSource::Project,
                );
            }
            if let Some(v) = &ov.guards.commit_message_regex {
                eff.guards.commit_message_regex = if v.trim().is_empty() {
                    None
                } else {
                    Some(v.clone())
                };
                sources.insert("guards.commit_message_regex".into(), SettingSource::Project);
            }
            if let Some(v) = &ov.guards.forbidden_added_line_regex {
                eff.guards.forbidden_added_line_regex = if v.trim().is_empty() {
                    None
                } else {
                    Some(v.clone())
                };
                sources.insert(
                    "guards.forbidden_added_line_regex".into(),
                    SettingSource::Project,
                );
            }
            if let Some(v) = &ov.guards.exclude_paths {
                eff.guards.exclude_paths = v.clone();
                sources.insert("guards.exclude_paths".into(), SettingSource::Project);
            }
            if let Some(v) = &ov.guards.forbidden_paths_glob {
                eff.guards.forbidden_paths_glob = v.clone();
                sources.insert("guards.forbidden_paths_glob".into(), SettingSource::Project);
            }
            if let Some(v) = ov.guards.max_file_bytes {
                eff.guards.max_file_bytes = if v == 0 { None } else { Some(v) };
                sources.insert("guards.max_file_bytes".into(), SettingSource::Project);
            }
            if let Some(v) = ov.guards.no_external_symlinks {
                eff.guards.no_external_symlinks = v;
                sources.insert("guards.no_external_symlinks".into(), SettingSource::Project);
            }
        }

        ResolvedOrchestrationSettings {
            effective: eff,
            sources,
        }
    }

    /// Classe nominale d'un modele decouvert (comparee sur son modele de base canonique) :
    /// - s'il figure explicitement dans `self.classes`, retourne `(class, false)` ;
    /// - sinon, si sa lignee possede deja au moins un modele classe par l'utilisateur,
    ///   herite la classe de la generation la plus recente configuree avec `unclassified = true` ;
    /// - sinon, retourne `(CapabilityClass::A, true)` (`Nouveau · A classer`), afin qu'il
    ///   soit utilisable immediatement sans recompilation tout en restant visible a classer.
    pub fn classify_model(&self, model: &str) -> (CapabilityClass, bool) {
        let base = canonical_base_model(model);
        if base.is_empty() {
            return (CapabilityClass::A, true);
        }
        for class in CapabilityClass::ALL {
            if let Some(list) = self.classes.get(&class)
                && list.iter().any(|m| canonical_base_model(m) == base)
            {
                return (class, false);
            }
        }
        if let Some((target_lin, _)) = parse_model_lineage_version(&base) {
            let mut best: Option<((u32, u32), CapabilityClass)> = None;
            for class in CapabilityClass::ALL {
                if let Some(list) = self.classes.get(&class) {
                    for m in list {
                        if let Some((lin, ver)) = parse_model_lineage_version(m)
                            && lin == target_lin
                            && best.is_none_or(|(bver, bcls)| {
                                ver > bver
                                    || (ver == bver
                                        && class_severity_index(class) < class_severity_index(bcls))
                            })
                        {
                            best = Some((ver, class));
                        }
                    }
                }
            }
            if let Some((_, inherited_cls)) = best {
                return (inherited_cls, true);
            }
        }
        (CapabilityClass::A, true)
    }

    /// Rang de preference d'un modele au sein de sa classe (0 = premier choix, `usize::MAX` si non classe).
    pub fn model_rank_in_class(&self, class: CapabilityClass, model: &str) -> usize {
        let base = canonical_base_model(model);
        if base.is_empty() {
            return usize::MAX;
        }
        self.classes
            .get(&class)
            .and_then(|list| list.iter().position(|m| canonical_base_model(m) == base))
            .unwrap_or(usize::MAX)
    }

    /// Rang de departage entre familles de moteurs a score egal.
    /// Sans `family_order` configure par l'utilisateur, retourne `0` pour tout le monde (100 % neutre).
    pub fn family_preference_rank(&self, family: &str) -> u8 {
        if self.family_order.is_empty() {
            return 0;
        }
        let needle = family.trim().to_ascii_lowercase();
        let len = self.family_order.len().min(32);
        for (idx, item) in self.family_order.iter().take(len).enumerate() {
            if item.trim().eq_ignore_ascii_case(&needle) {
                return (len - idx) as u8;
            }
        }
        0
    }

    /// Evalue le catalogue complet des modeles de base canoniques avec fusion des variantes
    /// de niveau de reflexion, calcul de date de sortie (`AAAA-MM`) et declassement automatique
    /// par generation (`N-1` plafonne a `-1 classe`, `<= N-2` archive) et par age (`> N mois` archive).
    pub fn evaluate_discovered_catalog(
        &self,
        inputs: &[DiscoveredModelInput],
        now_ts: i64,
    ) -> Vec<DiscoveredModelClassification> {
        #[derive(Default)]
        struct Acc {
            engines: BTreeSet<String>,
            efforts: BTreeSet<String>,
            earliest_obs: Option<i64>,
        }

        let mut by_base: BTreeMap<String, Acc> = BTreeMap::new();
        for inp in inputs {
            let trimmed = inp.model.trim();
            if trimmed.is_empty() {
                continue;
            }
            let (base, suf_opt) = split_model_effort_suffix(trimmed);
            if base.is_empty() || is_internal_orchestrator_alias(&base) {
                continue;
            }
            let entry = by_base.entry(base).or_default();
            let eng = inp.engine.trim().to_ascii_lowercase();
            if !eng.is_empty() {
                entry.engines.insert(eng);
            }
            if let Some(suf) = suf_opt {
                entry.efforts.insert(suf.to_string());
            }
            for eff in &inp.supported_efforts {
                let e = eff.trim().to_ascii_lowercase();
                if !e.is_empty() {
                    entry.efforts.insert(e);
                }
            }
            if let Some(obs) = inp.observed_at.filter(|&ts| ts > 0) {
                entry.earliest_obs = Some(entry.earliest_obs.map_or(obs, |cur| cur.min(obs)));
            }
        }

        // Garantir que les modeles configures ou archives manuellement restent visibles dans l'UI.
        for list in self.classes.values() {
            for m in list {
                let base = canonical_base_model(m);
                if !base.is_empty() && !is_internal_orchestrator_alias(&base) {
                    by_base
                        .entry(base)
                        .or_default()
                        .engines
                        .insert("configuré".into());
                }
            }
        }
        for m in &self.archived_models {
            let base = canonical_base_model(m);
            if !base.is_empty() && !is_internal_orchestrator_alias(&base) {
                by_base
                    .entry(base)
                    .or_default()
                    .engines
                    .insert("configuré".into());
            }
        }

        let manual_arch_set: BTreeSet<String> = self
            .archived_models
            .iter()
            .map(|m| canonical_base_model(m))
            .collect();
        let pinned_set: BTreeSet<String> = self
            .pinned_model_classes
            .iter()
            .map(|m| canonical_base_model(m))
            .filter(|b| !manual_arch_set.contains(b))
            .collect();
        let mut user_dates: BTreeMap<String, String> = BTreeMap::new();
        for (k, v) in &self.model_release_dates {
            let b = canonical_base_model(k);
            let ym = v.trim();
            if !b.is_empty() && is_valid_year_month(ym) {
                user_dates.insert(b, ym.to_string());
            }
        }

        // Calculer les generations distinctes par lignee (hors modeles archives manuellement).
        let mut lineage_versions: BTreeMap<String, BTreeSet<(u32, u32)>> = BTreeMap::new();
        let mut lineage_top_class: BTreeMap<(String, (u32, u32)), CapabilityClass> =
            BTreeMap::new();
        for base in by_base.keys() {
            if manual_arch_set.contains(base) {
                continue;
            }
            if let Some((lin, ver)) = parse_model_lineage_version(base) {
                lineage_versions.entry(lin.clone()).or_default().insert(ver);
                let (nom_cls, _) = self.classify_model(base);
                lineage_top_class
                    .entry((lin, ver))
                    .and_modify(|cur| {
                        if class_severity_index(nom_cls) < class_severity_index(*cur) {
                            *cur = nom_cls;
                        }
                    })
                    .or_insert(nom_cls);
            }
        }

        let now_ym_idx = unix_ts_to_year_month(now_ts).and_then(|ym| parse_year_month_index(&ym));

        by_base
            .into_iter()
            .map(|(base, mut acc)| {
                if acc.engines.len() > 1 {
                    acc.engines.remove("configuré");
                    acc.engines.remove("configured");
                } else if acc.engines.remove("configured") {
                    acc.engines.insert("configuré".into());
                }

                let mut ordered_efforts: Vec<String> = Vec::new();
                for &known in EFFORT_LADDER {
                    if acc.efforts.remove(known) {
                        ordered_efforts.push(known.to_string());
                    }
                }
                ordered_efforts.extend(acc.efforts);

                let (release_date, release_date_source) =
                    if let Some(ym) = user_dates.get(&base).cloned() {
                        (Some(ym), "user".to_string())
                    } else if let Some(ym) = known_model_release_month(&base) {
                        (Some(ym.to_string()), "known".to_string())
                    } else if let Some(ym) = acc.earliest_obs.and_then(unix_ts_to_year_month) {
                        (Some(ym), "observed".to_string())
                    } else {
                        (None, "none".to_string())
                    };

                let age_months = match (
                    now_ym_idx,
                    release_date.as_deref().and_then(parse_year_month_index),
                ) {
                    (Some(cur_idx), Some(rel_idx)) => Some((cur_idx - rel_idx).max(0) as u32),
                    _ => None,
                };

                let (nominal_class, unclassified) = self.classify_model(&base);
                let manually_archived = manual_arch_set.contains(&base);
                let pinned = pinned_set.contains(&base);

                let mut lineage_opt: Option<String> = None;
                let mut generations_behind: u32 = 0;
                let mut leader_class = nominal_class;

                if let Some((lin, ver)) = parse_model_lineage_version(&base) {
                    if let Some(vers_asc) = lineage_versions.get(&lin) {
                        let vers_desc: Vec<(u32, u32)> = vers_asc.iter().copied().rev().collect();
                        if let Some(&top_ver) = vers_desc.first() {
                            if let Some(&l_cls) = lineage_top_class.get(&(lin.clone(), top_ver)) {
                                leader_class = l_cls;
                            }
                            generations_behind = vers_desc
                                .iter()
                                .position(|&v| v == ver)
                                .map_or(0, |idx| idx as u32);
                        }
                    }
                    lineage_opt = Some(lin);
                }

                let mut effective_class = nominal_class;
                let mut archived = false;
                let mut demotion_reason: Option<String> = None;

                if manually_archived {
                    archived = true;
                    demotion_reason = Some("Archivé manuellement".into());
                } else if !pinned {
                    let lin_label = lineage_opt.as_deref().unwrap_or("lignée");
                    if self.auto_demote_by_lineage && generations_behind >= 2 {
                        archived = true;
                        demotion_reason =
                            Some(format!("Dépassé N-{generations_behind} ({lin_label})"));
                    } else if self.auto_demote_by_age_months > 0
                        && let Some(age) = age_months
                        && age > u32::from(self.auto_demote_by_age_months)
                    {
                        archived = true;
                        demotion_reason = Some(format!(
                            "Âge {age} mois > {} mois",
                            self.auto_demote_by_age_months
                        ));
                    } else if self.auto_demote_by_lineage && generations_behind == 1 {
                        match step_down_class(leader_class, 1) {
                            None => {
                                archived = true;
                                demotion_reason =
                                    Some(format!("Dépassé N-1 sous Classe C ({lin_label})"));
                            }
                            Some(cap_cls) => {
                                if class_severity_index(effective_class)
                                    < class_severity_index(cap_cls)
                                {
                                    effective_class = cap_cls;
                                    demotion_reason = Some(format!(
                                        "Déclassé N-1 ({lin_label}, nominal {})",
                                        nominal_class.as_str()
                                    ));
                                }
                            }
                        }
                    }
                }

                DiscoveredModelClassification {
                    model: base,
                    engines: acc.engines.into_iter().collect(),
                    supported_efforts: ordered_efforts,
                    nominal_class,
                    effective_class,
                    unclassified,
                    archived,
                    manually_archived,
                    pinned,
                    release_date,
                    release_date_source,
                    lineage: lineage_opt,
                    generations_behind,
                    age_months,
                    demotion_reason,
                }
            })
            .collect()
    }

    /// Retourne la classe effective routable pour un candidat precis `candidate_model` au sein
    /// d'un ensemble de candidats `all_candidate_models` :
    /// - `None` si le modele est un alias interne d'orchestration ou est archive (manuellement,
    ///   `<= N-2` ou au-dela du plafond d'age en mois) ;
    /// - pour les moteurs a modeles suffixes par niveau de reflexion (ex. Antigravity
    ///   `gemini-4-neon-xhigh/-high/-medium/-low`), ne retient (`Some(cls)`) QUE la variante
    ///   dont le suffixe correspond au niveau de reflexion souhaite pour `cls` (ou `requested_effort`).
    pub fn effective_routable_class(
        &self,
        candidate_model: &str,
        all_candidate_models: &[String],
        requested_effort: Option<&str>,
        now_ts: i64,
    ) -> Option<CapabilityClass> {
        let (base, suffix_opt) = split_model_effort_suffix(candidate_model);
        if base.is_empty() || is_internal_orchestrator_alias(&base) {
            return None;
        }
        let mut inputs: Vec<DiscoveredModelInput> = all_candidate_models
            .iter()
            .map(|m| DiscoveredModelInput {
                engine: String::new(),
                model: m.clone(),
                supported_efforts: Vec::new(),
                observed_at: None,
            })
            .collect();
        if !all_candidate_models
            .iter()
            .any(|m| canonical_base_model(m) == base)
        {
            inputs.push(DiscoveredModelInput {
                engine: String::new(),
                model: candidate_model.to_string(),
                supported_efforts: Vec::new(),
                observed_at: None,
            });
        }
        let catalog = self.evaluate_discovered_catalog(&inputs, now_ts);
        let entry = catalog.into_iter().find(|e| e.model == base)?;
        if entry.archived {
            return None;
        }
        let cls = entry.effective_class;
        if let Some(suf) = suffix_opt {
            let mut sibling_suffixes: Vec<String> = Vec::new();
            for m in all_candidate_models {
                let (m_base, m_suf) = split_model_effort_suffix(m);
                if m_base == base
                    && let Some(ms) = m_suf
                    && !sibling_suffixes.iter().any(|x| x == ms)
                {
                    sibling_suffixes.push(ms.to_string());
                }
            }
            if !sibling_suffixes.is_empty() {
                let desired = requested_effort
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| self.desired_effort_for_class(cls));
                if let Some(best_suf) = pick_closest_supported_effort(desired, &sibling_suffixes)
                    && !suf.eq_ignore_ascii_case(&best_suf)
                {
                    return None;
                }
            }
        }
        Some(cls)
    }
}

pub fn default_settings_path() -> Result<PathBuf, String> {
    if let Ok(override_path) = std::env::var("BRIDGET_SETTINGS_PATH") {
        let trimmed = override_path.trim();
        if !trimmed.is_empty() {
            return Ok(PathBuf::from(trimmed));
        }
    }
    if let Ok(xdg) = std::env::var("XDG_CONFIG_HOME") {
        let trimmed = xdg.trim();
        if !trimmed.is_empty() {
            return Ok(PathBuf::from(trimmed).join("bridget").join("settings.json"));
        }
    }
    let home = std::env::var("HOME").map_err(|_| "variable HOME absente".to_string())?;
    if home.trim().is_empty() {
        return Err("variable HOME vide".into());
    }
    Ok(PathBuf::from(home)
        .join(".config")
        .join("bridget")
        .join("settings.json"))
}

fn load_settings_from_path_unchecked(path: &Path) -> Result<(InstanceSettings, bool), String> {
    if !path.exists() {
        return Ok((InstanceSettings::factory_defaults(), false));
    }
    let raw = fs::read_to_string(path)
        .map_err(|e| format!("lecture settings '{}' impossible : {e}", path.display()))?;
    let val: Value = serde_json::from_str(&raw)
        .map_err(|e| format!("JSON invalide dans '{}' : {e}", path.display()))?;
    if let Some(ver) = val.get("version").and_then(Value::as_u64)
        && (ver == 0 || ver > u64::from(SETTINGS_SCHEMA_VERSION))
    {
        return Err(format!(
            "settings_version_unsupported: version {ver} dans '{}' (max supporte {})",
            path.display(),
            SETTINGS_SCHEMA_VERSION
        ));
    }
    let mut parsed: InstanceSettings = serde_json::from_value(val)
        .map_err(|e| format!("decodage settings '{}' impossible : {e}", path.display()))?;
    parsed.normalize_in_place();
    Ok((parsed, true))
}

pub fn load_settings_from_path(path: &Path) -> Result<(InstanceSettings, bool), String> {
    let (parsed, from_file) = load_settings_from_path_unchecked(path)?;
    if from_file {
        parsed.validate()?;
    }
    Ok((parsed, from_file))
}

#[cfg_attr(not(test), allow(dead_code))]
pub fn save_settings_to_path(path: &Path, settings: &InstanceSettings) -> Result<(), String> {
    settings.validate()?;
    let _guard = SETTINGS_WRITE_LOCK.lock().recover_poison();
    save_settings_to_path_locked(path, settings)
}

fn save_settings_to_path_locked(path: &Path, settings: &InstanceSettings) -> Result<(), String> {
    if path.exists()
        && let Ok(existing_raw) = fs::read_to_string(path)
        && let Ok(existing_val) = serde_json::from_str::<Value>(&existing_raw)
        && let Some(ver) = existing_val.get("version").and_then(Value::as_u64)
        && ver > u64::from(SETTINGS_SCHEMA_VERSION)
    {
        return Err(format!(
            "settings_newer_version_refused: refus d'ecraser '{}' (version {ver} > {})",
            path.display(),
            SETTINGS_SCHEMA_VERSION
        ));
    }
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("creation dossier '{}' impossible : {e}", parent.display()))?;
        let _ = fs::set_permissions(parent, fs::Permissions::from_mode(0o700));
    }
    let mut clean = settings.clone();
    clean.normalize_in_place();
    let serialized = serde_json::to_string_pretty(&clean)
        .map_err(|e| format!("serialisation settings impossible : {e}"))?;
    let tmp_path = path.with_extension(format!("json.tmp.{}", std::process::id()));
    {
        let mut f = OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .mode(0o600)
            .open(&tmp_path)
            .map_err(|e| format!("ouverture temp '{}' impossible : {e}", tmp_path.display()))?;
        f.write_all(serialized.as_bytes())
            .and_then(|_| f.write_all(b"\n"))
            .and_then(|_| f.sync_all())
            .map_err(|e| format!("ecriture temp '{}' impossible : {e}", tmp_path.display()))?;
    }
    fs::set_permissions(&tmp_path, fs::Permissions::from_mode(0o600))
        .map_err(|e| format!("chmod 0600 '{}' impossible : {e}", tmp_path.display()))?;
    fs::rename(&tmp_path, path).map_err(|e| {
        format!(
            "remplacement atomique '{}' impossible : {e}",
            path.display()
        )
    })?;

    // Rafraichir immediatement le cache local si le chemin correspond.
    if let Ok(meta) = fs::metadata(path) {
        let mut cache = SETTINGS_CACHE.lock().recover_poison();
        *cache = Some(CachedSettings {
            path: path.to_path_buf(),
            mtime: meta.modified().ok(),
            len: meta.len(),
            checked_at: Instant::now(),
            from_file: true,
            settings: clean,
        });
    }
    Ok(())
}

/// Lecture non bloquante rechargeable a chaud (verifie `mtime` et `len` au plus 1 fois/seconde).
pub fn settings_snapshot_nonblocking() -> (InstanceSettings, bool, Option<PathBuf>) {
    let Ok(path) = default_settings_path() else {
        return (InstanceSettings::factory_defaults(), false, None);
    };
    let now = Instant::now();
    {
        let mut cache = SETTINGS_CACHE.lock().recover_poison();
        if let Some(c) = cache.as_mut()
            && c.path == path
            && now.duration_since(c.checked_at).as_millis() < 900
        {
            return (c.settings.clone(), c.from_file, Some(path));
        }
    }
    let meta = fs::metadata(&path).ok();
    let cur_mtime = meta.as_ref().and_then(|m| m.modified().ok());
    let cur_len = meta.as_ref().map_or(0, |m| m.len());
    {
        let mut cache = SETTINGS_CACHE.lock().recover_poison();
        if let Some(c) = cache.as_mut()
            && c.path == path
            && c.from_file == meta.is_some()
            && c.mtime == cur_mtime
            && c.len == cur_len
        {
            c.checked_at = now;
            return (c.settings.clone(), c.from_file, Some(path));
        }
    }
    match load_settings_from_path(&path) {
        Ok((loaded, from_file)) => {
            let mut cache = SETTINGS_CACHE.lock().recover_poison();
            *cache = Some(CachedSettings {
                path: path.clone(),
                mtime: cur_mtime,
                len: cur_len,
                checked_at: now,
                from_file,
                settings: loaded.clone(),
            });
            (loaded, from_file, Some(path))
        }
        Err(err) => {
            log::warn!("instance_settings: repli sur le dernier etat valide ({err})");
            let cache = SETTINGS_CACHE.lock().recover_poison();
            if let Some(c) = cache.as_ref()
                && c.path == path
            {
                return (c.settings.clone(), c.from_file, Some(path));
            }
            (InstanceSettings::factory_defaults(), false, Some(path))
        }
    }
}

fn apply_section_mutation_in_memory(
    current: &mut InstanceSettings,
    payload: &Value,
) -> Result<(), String> {
    let section = payload
        .get("section")
        .and_then(Value::as_str)
        .ok_or_else(|| "champ 'section' requis".to_string())?;

    match section {
        "appearance" => {
            let src = payload
                .get("patch")
                .filter(|v| v.is_object())
                .unwrap_or(payload);
            if let Some(acc) = src.get("console_accent_color").and_then(Value::as_str) {
                current.console_accent_color = acc.trim().to_string();
            }
            if let Some(pids) = src.get("project_identities") {
                current.project_identities = serde_json::from_value(pids.clone())
                    .map_err(|e| format!("project_identities invalide : {e}"))?;
            }
            if let Some(mids) = src.get("machine_identities") {
                current.machine_identities = serde_json::from_value(mids.clone())
                    .map_err(|e| format!("machine_identities invalide : {e}"))?;
            }
        }
        "classes" => {
            let src = payload
                .get("patch")
                .filter(|v| v.is_object())
                .unwrap_or(payload);
            if let Some(cls) = src.get("classes") {
                current.classes = serde_json::from_value(cls.clone())
                    .map_err(|e| format!("classes invalide : {e}"))?;
            }
            if let Some(effs) = src.get("class_default_efforts") {
                current.class_default_efforts = serde_json::from_value(effs.clone())
                    .map_err(|e| format!("class_default_efforts invalide : {e}"))?;
            }
            if let Some(dates) = src.get("model_release_dates") {
                current.model_release_dates = serde_json::from_value(dates.clone())
                    .map_err(|e| format!("model_release_dates invalide : {e}"))?;
            }
            if let Some(arch) = src.get("archived_models") {
                current.archived_models = serde_json::from_value(arch.clone())
                    .map_err(|e| format!("archived_models invalide : {e}"))?;
            }
            if let Some(pins) = src.get("pinned_model_classes") {
                current.pinned_model_classes = serde_json::from_value(pins.clone())
                    .map_err(|e| format!("pinned_model_classes invalide : {e}"))?;
            }
            if let Some(auto_lin) = src.get("auto_demote_by_lineage").and_then(Value::as_bool) {
                current.auto_demote_by_lineage = auto_lin;
            }
            if let Some(auto_age) = src.get("auto_demote_by_age_months").and_then(Value::as_u64) {
                if auto_age > 120 {
                    return Err(
                        "auto_demote_by_age_months doit etre compris entre 0 et 120 mois".into(),
                    );
                }
                current.auto_demote_by_age_months = auto_age as u16;
            }
            if let Some(fam) = src.get("family_order") {
                current.family_order = serde_json::from_value(fam.clone())
                    .map_err(|e| format!("family_order invalide : {e}"))?;
            }
            let scope = payload
                .get("scope")
                .and_then(Value::as_str)
                .unwrap_or("global");
            let reset_keys: Vec<String> = payload
                .get("reset_keys")
                .and_then(|v| serde_json::from_value(v.clone()).ok())
                .unwrap_or_default();
            if src.get("default_producer_class").is_some()
                || src.get("default_verifier_class").is_some()
                || !reset_keys.is_empty()
            {
                if scope == "global" {
                    apply_global_patch(&mut current.global, src, &reset_keys)?;
                } else if let Some(pid) = scope.strip_prefix("project:") {
                    let pid = pid.trim();
                    if pid.is_empty() || pid.len() > 128 {
                        return Err("scope projet invalide".into());
                    }
                    let entry = current.projects.entry(pid.to_string()).or_default();
                    apply_project_patch(entry, src, &reset_keys)?;
                    if entry.is_empty() {
                        current.projects.remove(pid);
                    }
                }
            }
            current.normalize_in_place();
        }
        "quotas_cache" | "guards_git" => {
            let scope = payload
                .get("scope")
                .and_then(Value::as_str)
                .unwrap_or("global");
            let patch = payload.get("patch").unwrap_or(&Value::Null);
            let reset_keys: Vec<String> = payload
                .get("reset_keys")
                .and_then(|v| serde_json::from_value(v.clone()).ok())
                .unwrap_or_default();

            // Plafonds de missions : réglage d'instance, jamais par projet.
            let mut patch = patch.clone();
            for (key, slot) in [
                (
                    "max_active_missions_per_agent",
                    &mut current.max_active_missions_per_agent,
                ),
                (
                    "max_active_missions_fleet",
                    &mut current.max_active_missions_fleet,
                ),
            ] {
                if let Some(value) = patch.as_object_mut().and_then(|p| p.remove(key)) {
                    if scope != "global" {
                        return Err(format!("{key} se règle seulement pour toute l'instance"));
                    }
                    *slot = value
                        .as_u64()
                        .and_then(|v| u16::try_from(v).ok())
                        .ok_or_else(|| format!("{key} doit être un entier"))?;
                }
            }
            let patch = &patch;
            if scope == "global" {
                apply_global_patch(&mut current.global, patch, &reset_keys)?;
            } else if let Some(pid) = scope.strip_prefix("project:") {
                let pid = pid.trim();
                if pid.is_empty() || pid.len() > 128 {
                    return Err("scope projet invalide".into());
                }
                let entry = current.projects.entry(pid.to_string()).or_default();
                apply_project_patch(entry, patch, &reset_keys)?;
                if entry.is_empty() {
                    current.projects.remove(pid);
                }
            } else {
                return Err(format!(
                    "scope '{scope}' invalide (attendu 'global' ou 'project:<id>')"
                ));
            }
        }
        "introspection_config" => {
            let src = payload
                .get("patch")
                .filter(|v| v.is_object())
                .unwrap_or(payload);
            if let Some(en) = src.get("enabled").and_then(Value::as_bool) {
                current.introspection.enabled = en;
            }
            if let Some(min_occ) = src.get("min_occurrences").and_then(Value::as_u64) {
                current.introspection.min_occurrences = min_occ as u32;
            }
            if let Some(m) = src.get("llm_summarizer_model") {
                current.introspection.llm_summarizer_model = m
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty() && *s != "disabled")
                    .map(str::to_string);
            }
        }
        "full_restore" => {
            let mut restored: InstanceSettings = payload
                .get("settings")
                .cloned()
                .ok_or_else(|| "settings requis pour full_restore".to_string())
                .and_then(|v| serde_json::from_value(v).map_err(|e| e.to_string()))?;
            restored.normalize_in_place();
            *current = restored;
        }
        other => return Err(format!("section settings inconnue : '{other}'")),
    }
    Ok(())
}

/// Applique de maniere atomique une mutation par section (`POST /api/settings/instance` et `Introspection`).
/// Retourne `(nouvel_etat, valeur_precedente_ciblee)`.
pub fn mutate_settings_section_at_path(
    path: &Path,
    payload: &Value,
) -> Result<(InstanceSettings, Value), String> {
    let _guard = SETTINGS_WRITE_LOCK.lock().recover_poison();
    let (mut current, _) = load_settings_from_path_unchecked(path)?;
    let prev_snapshot = serde_json::to_value(&current).unwrap_or(Value::Null);

    apply_section_mutation_in_memory(&mut current, payload)?;
    current.validate()?;
    save_settings_to_path_locked(path, &current)?;
    Ok((current, prev_snapshot))
}

/// Verifie et retablit atomiquement sous `SETTINGS_WRITE_LOCK` la valeur precedente d'une suggestion
/// d'introspection uniquement si l'utilisateur ne l'a pas modifiee manuellement entre-temps.
pub fn revert_setting_if_unchanged_at_path(
    path: &Path,
    target_pointer: &str,
    expected_current: &Value,
    restore_payload: &Value,
) -> Result<InstanceSettings, String> {
    let _guard = SETTINGS_WRITE_LOCK.lock().recover_poison();
    let (mut current, _) = load_settings_from_path_unchecked(path)?;
    let current_json = serde_json::to_value(&current).unwrap_or(Value::Null);
    let live_val = current_json
        .pointer(target_pointer)
        .cloned()
        .unwrap_or(Value::Null);
    if &live_val != expected_current {
        return Err(
            "revert_conflict_manual_edit: ce reglage a ete modifie manuellement depuis l'application ; annulation automatique refusee pour ne pas ecraser votre choix."
                .into(),
        );
    }
    apply_section_mutation_in_memory(&mut current, restore_payload)?;
    current.validate()?;
    save_settings_to_path_locked(path, &current)?;
    Ok(current)
}

fn apply_global_patch(
    global: &mut ScopedOrchestrationSettings,
    patch: &Value,
    reset_keys: &[String],
) -> Result<(), String> {
    let factory = ScopedOrchestrationSettings::factory_defaults();
    for key in reset_keys {
        match key.as_str() {
            "default_producer_class" => {
                global.default_producer_class = factory.default_producer_class
            }
            "default_verifier_class" => {
                global.default_verifier_class = factory.default_verifier_class
            }
            "default_pre_verify_class" => {
                global.default_pre_verify_class = factory.default_pre_verify_class
            }
            "default_resume_on_limit" => {
                global.default_resume_on_limit = factory.default_resume_on_limit
            }
            "producer_quota_policy" => global.producer_quota_policy = factory.producer_quota_policy,
            "verifier_quota_policy" => global.verifier_quota_policy = factory.verifier_quota_policy,
            "cache_affinity_ttl_secs" => {
                global.cache_affinity_ttl_secs = factory.cache_affinity_ttl_secs
            }
            "cache_affinity_min_quota_pct" => {
                global.cache_affinity_min_quota_pct = factory.cache_affinity_min_quota_pct
            }
            "auto_land_approved_commits" => {
                global.auto_land_approved_commits = factory.auto_land_approved_commits
            }
            "guards.enabled" => global.guards.enabled = factory.guards.enabled,
            "guards.require_clean_worktree" => {
                global.guards.require_clean_worktree = factory.guards.require_clean_worktree
            }
            "guards.commit_message_regex" => {
                global.guards.commit_message_regex = factory.guards.commit_message_regex.clone()
            }
            "guards.forbidden_added_line_regex" => {
                global.guards.forbidden_added_line_regex =
                    factory.guards.forbidden_added_line_regex.clone()
            }
            "guards.exclude_paths" => {
                global.guards.exclude_paths = factory.guards.exclude_paths.clone()
            }
            "guards.forbidden_paths_glob" => {
                global.guards.forbidden_paths_glob = factory.guards.forbidden_paths_glob.clone()
            }
            "guards.max_file_bytes" => global.guards.max_file_bytes = factory.guards.max_file_bytes,
            "guards.no_external_symlinks" => {
                global.guards.no_external_symlinks = factory.guards.no_external_symlinks
            }
            other => return Err(format!("cle reset globale inconnue : '{other}'")),
        }
    }
    let Some(obj) = patch.as_object() else {
        return Ok(());
    };
    if let Some(v) = obj.get("default_producer_class") {
        global.default_producer_class =
            serde_json::from_value(v.clone()).map_err(|e| e.to_string())?;
    }
    if let Some(v) = obj.get("default_verifier_class") {
        global.default_verifier_class =
            serde_json::from_value(v.clone()).map_err(|e| e.to_string())?;
    }
    if let Some(v) = obj.get("default_pre_verify_class") {
        global.default_pre_verify_class = if v.is_null() || v.as_str() == Some("") {
            None
        } else {
            Some(serde_json::from_value(v.clone()).map_err(|e| e.to_string())?)
        };
    }
    if let Some(v) = obj.get("default_resume_on_limit").and_then(Value::as_bool) {
        global.default_resume_on_limit = v;
    }
    if let Some(v) = obj.get("producer_quota_policy") {
        global.producer_quota_policy =
            serde_json::from_value(v.clone()).map_err(|e| e.to_string())?;
    }
    if let Some(v) = obj.get("verifier_quota_policy") {
        global.verifier_quota_policy =
            serde_json::from_value(v.clone()).map_err(|e| e.to_string())?;
    }
    if let Some(v) = obj.get("cache_affinity_ttl_secs").and_then(Value::as_u64) {
        global.cache_affinity_ttl_secs = v;
    }
    if let Some(v) = obj
        .get("cache_affinity_min_quota_pct")
        .and_then(Value::as_u64)
    {
        global.cache_affinity_min_quota_pct = v.min(100) as u8;
    }
    if let Some(v) = obj
        .get("auto_land_approved_commits")
        .and_then(Value::as_bool)
    {
        global.auto_land_approved_commits = v;
    }
    if let Some(g) = obj.get("guards").and_then(Value::as_object) {
        if let Some(v) = g.get("enabled").and_then(Value::as_bool) {
            global.guards.enabled = v;
        }
        if let Some(v) = g.get("require_clean_worktree").and_then(Value::as_bool) {
            global.guards.require_clean_worktree = v;
        }
        if let Some(v) = g.get("commit_message_regex") {
            global.guards.commit_message_regex = v
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
        }
        if let Some(v) = g.get("forbidden_added_line_regex") {
            global.guards.forbidden_added_line_regex = v
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
        }
        if let Some(v) = g.get("exclude_paths") {
            global.guards.exclude_paths =
                serde_json::from_value(v.clone()).map_err(|e| e.to_string())?;
        }
        if let Some(v) = g.get("forbidden_paths_glob") {
            global.guards.forbidden_paths_glob =
                serde_json::from_value(v.clone()).map_err(|e| e.to_string())?;
        }
        if let Some(v) = g.get("max_file_bytes") {
            global.guards.max_file_bytes = match v.as_u64() {
                Some(0) | None if v.is_null() => None,
                Some(0) => None,
                Some(n) => Some(n),
                None => return Err("guards.max_file_bytes doit etre un entier >= 0".into()),
            };
        }
        if let Some(v) = g.get("no_external_symlinks").and_then(Value::as_bool) {
            global.guards.no_external_symlinks = v;
        }
    }
    Ok(())
}

fn apply_project_patch(
    ov: &mut ProjectSettingsOverride,
    patch: &Value,
    reset_keys: &[String],
) -> Result<(), String> {
    for key in reset_keys {
        ov.reset_key(key)?;
    }
    let Some(obj) = patch.as_object() else {
        return Ok(());
    };
    if let Some(v) = obj.get("default_producer_class") {
        ov.default_producer_class =
            Some(serde_json::from_value(v.clone()).map_err(|e| e.to_string())?);
    }
    if let Some(v) = obj.get("default_verifier_class") {
        ov.default_verifier_class =
            Some(serde_json::from_value(v.clone()).map_err(|e| e.to_string())?);
    }
    if let Some(v) = obj.get("default_pre_verify_class") {
        ov.default_pre_verify_class = Some(if v.is_null() || v.as_str() == Some("") {
            None
        } else {
            Some(serde_json::from_value(v.clone()).map_err(|e| e.to_string())?)
        });
    }
    if let Some(v) = obj.get("default_resume_on_limit").and_then(Value::as_bool) {
        ov.default_resume_on_limit = Some(v);
    }
    if let Some(v) = obj.get("producer_quota_policy") {
        ov.producer_quota_policy =
            Some(serde_json::from_value(v.clone()).map_err(|e| e.to_string())?);
    }
    if let Some(v) = obj.get("verifier_quota_policy") {
        ov.verifier_quota_policy =
            Some(serde_json::from_value(v.clone()).map_err(|e| e.to_string())?);
    }
    if let Some(v) = obj.get("cache_affinity_ttl_secs").and_then(Value::as_u64) {
        ov.cache_affinity_ttl_secs = Some(v);
    }
    if let Some(v) = obj
        .get("cache_affinity_min_quota_pct")
        .and_then(Value::as_u64)
    {
        ov.cache_affinity_min_quota_pct = Some(v.min(100) as u8);
    }
    if let Some(v) = obj
        .get("auto_land_approved_commits")
        .and_then(Value::as_bool)
    {
        ov.auto_land_approved_commits = Some(v);
    }
    if let Some(g) = obj.get("guards").and_then(Value::as_object) {
        if let Some(v) = g.get("enabled").and_then(Value::as_bool) {
            ov.guards.enabled = Some(v);
        }
        if let Some(v) = g.get("require_clean_worktree").and_then(Value::as_bool) {
            ov.guards.require_clean_worktree = Some(v);
        }
        if let Some(v) = g.get("commit_message_regex").and_then(Value::as_str) {
            ov.guards.commit_message_regex = Some(v.trim().to_string());
        }
        if let Some(v) = g.get("forbidden_added_line_regex").and_then(Value::as_str) {
            ov.guards.forbidden_added_line_regex = Some(v.trim().to_string());
        }
        if let Some(v) = g.get("exclude_paths") {
            ov.guards.exclude_paths =
                Some(serde_json::from_value(v.clone()).map_err(|e| e.to_string())?);
        }
        if let Some(v) = g.get("forbidden_paths_glob") {
            ov.guards.forbidden_paths_glob =
                Some(serde_json::from_value(v.clone()).map_err(|e| e.to_string())?);
        }
        if let Some(v) = g.get("max_file_bytes").and_then(Value::as_u64) {
            ov.guards.max_file_bytes = Some(v);
        }
        if let Some(v) = g.get("no_external_symlinks").and_then(Value::as_bool) {
            ov.guards.no_external_symlinks = Some(v);
        }
    }
    Ok(())
}

pub fn serialize_resolved_for_api(resolved: &ResolvedOrchestrationSettings) -> Value {
    json!({
        "effective": resolved.effective,
        "sources": resolved.sources,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn spec326_factory_defaults_are_strictly_neutral() {
        let def = InstanceSettings::factory_defaults();
        assert_eq!(def.version, 1);
        assert!(def.family_order.is_empty());
        assert_eq!(def.family_preference_rank("claude"), 0);
        assert_eq!(def.family_preference_rank("codex"), 0);
        assert_eq!(def.family_preference_rank("antigravity"), 0);
        assert!(!def.global.default_resume_on_limit);
        assert_eq!(
            def.global.producer_quota_policy,
            QuotaExhaustionPolicy::Propose
        );
        assert_eq!(
            def.global.verifier_quota_policy,
            QuotaExhaustionPolicy::SwitchAndReport
        );
        assert!(def.global.guards.commit_message_regex.is_none());
        assert!(def.global.guards.forbidden_added_line_regex.is_none());
    }

    #[test]
    fn spec326_atomic_0600_cascade_3_levels_and_newer_version_guard() {
        let dir =
            std::env::temp_dir().join(format!("bridget-settings-326-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("settings.json");

        // 1. Absence de fichier -> defauts d'usine.
        let (s0, from_file) = load_settings_from_path(&path).unwrap();
        assert!(!from_file);
        assert!(!s0.global.default_resume_on_limit);

        // 2. Mutation globale + permissions 0600.
        let (s1, _) = mutate_settings_section_at_path(
            &path,
            &json!({
                "section": "guards_git",
                "scope": "global",
                "patch": {
                    "guards": {
                        "forbidden_added_line_regex": "(?i)co-authored-by:",
                        "max_file_bytes": 5242880
                    }
                }
            }),
        )
        .unwrap();
        let mode = fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
        assert_eq!(
            s1.global.guards.forbidden_added_line_regex.as_deref(),
            Some("(?i)co-authored-by:")
        );

        // 3. Surcharge champ par champ sur un projet (un seul champ garde modifie -> le reste herite du global !).
        let (s2, _) = mutate_settings_section_at_path(
            &path,
            &json!({
                "section": "guards_git",
                "scope": "project:parix",
                "patch": {
                    "default_producer_class": "S",
                    "guards": {
                        "max_file_bytes": 52428800
                    }
                }
            }),
        )
        .unwrap();
        let res_parix = s2.resolve_for_project(Some("parix"));
        assert_eq!(
            res_parix.effective.default_producer_class,
            CapabilityClass::S
        );
        assert_eq!(
            res_parix.sources.get("default_producer_class"),
            Some(&SettingSource::Project)
        );
        assert_eq!(res_parix.effective.guards.max_file_bytes, Some(52_428_800));
        assert_eq!(
            res_parix.sources.get("guards.max_file_bytes"),
            Some(&SettingSource::Project)
        );
        // Herite de l'instance globale :
        assert_eq!(
            res_parix
                .effective
                .guards
                .forbidden_added_line_regex
                .as_deref(),
            Some("(?i)co-authored-by:")
        );
        assert_eq!(
            res_parix.sources.get("guards.forbidden_added_line_regex"),
            Some(&SettingSource::Instance)
        );
        // Herite de l'usine :
        assert_eq!(
            res_parix.sources.get("default_resume_on_limit"),
            Some(&SettingSource::Default)
        );

        // 4. Reinitialisation individuelle (`reset_keys` = bouton ↺) :
        let (s3, _) = mutate_settings_section_at_path(
            &path,
            &json!({
                "section": "guards_git",
                "scope": "project:parix",
                "reset_keys": ["guards.max_file_bytes", "default_producer_class"]
            }),
        )
        .unwrap();
        assert!(
            !s3.projects.contains_key("parix"),
            "surcharge vide nettoyee"
        );
        let res_after = s3.resolve_for_project(Some("parix"));
        assert_eq!(res_after.effective.guards.max_file_bytes, Some(5_242_880));
        assert_eq!(
            res_after.sources.get("guards.max_file_bytes"),
            Some(&SettingSource::Instance)
        );

        // 5. Protection rollback : refus d'ecraser un fichier de version future (version = 99).
        fs::write(&path, r#"{"version": 99}"#).unwrap();
        assert!(save_settings_to_path(&path, &s3).is_err());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn spec326_unknown_discovered_models_default_to_class_a_unclassified() {
        let mut s = InstanceSettings::factory_defaults();
        s.classes.insert(
            CapabilityClass::S,
            vec!["claude-fable-5-2".into(), "gpt-6.2-astra".into()],
        );
        s.classes.insert(CapabilityClass::B, vec!["glm-5.4".into()]);
        s.family_order = vec!["claude".into(), "codex".into(), "antigravity".into()];

        assert_eq!(
            s.classify_model("gpt-6.2-astra"),
            (CapabilityClass::S, false)
        );
        assert_eq!(s.classify_model("GLM-5.4"), (CapabilityClass::B, false));
        assert_eq!(
            s.classify_model("brand-new-model-2027"),
            (CapabilityClass::A, true)
        );
        assert!(
            s.family_preference_rank("claude") > s.family_preference_rank("codex")
                && s.family_preference_rank("codex") > s.family_preference_rank("antigravity")
        );
    }

    #[test]
    fn spec326_double_option_pre_verify_roundtrip_and_disk_validation() {
        let dir =
            std::env::temp_dir().join(format!("bridget-settings-m1m5-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("settings.json");

        // 1. Global active `default_pre_verify_class = B`, projet `alpha` le desactive explicitement (`null` -> `Some(None)`).
        mutate_settings_section_at_path(
            &path,
            &json!({
                "section": "quotas_cache",
                "scope": "global",
                "patch": { "default_pre_verify_class": "B" }
            }),
        )
        .unwrap();
        mutate_settings_section_at_path(
            &path,
            &json!({
                "section": "quotas_cache",
                "scope": "project:alpha",
                "patch": { "default_pre_verify_class": null }
            }),
        )
        .unwrap();

        // Relecture depuis le disque : `Some(None)` doit etre preserve (`effective = None`, `source = Project`) !
        let (reloaded, _) = load_settings_from_path(&path).unwrap();
        assert_eq!(
            reloaded.global.default_pre_verify_class,
            Some(CapabilityClass::B)
        );
        let res_alpha = reloaded.resolve_for_project(Some("alpha"));
        assert_eq!(res_alpha.effective.default_pre_verify_class, None);
        assert_eq!(
            res_alpha.sources.get("default_pre_verify_class"),
            Some(&SettingSource::Project)
        );

        // 2. Fichier edite manuellement sur disque avec une regex malformee -> `load_settings_from_path` le refuse,
        //    mais `mutate_settings_section_at_path` permet a l'utilisateur de reparer la regex !
        fs::write(
            &path,
            r#"{"version":1,"global":{"guards":{"commit_message_regex":"[unclosed"}}}"#,
        )
        .unwrap();
        assert!(load_settings_from_path(&path).is_err());
        let (repaired, _) = mutate_settings_section_at_path(
            &path,
            &json!({
                "section": "guards_git",
                "scope": "global",
                "patch": { "guards": { "commit_message_regex": "^feat: .+" } }
            }),
        )
        .unwrap();
        assert_eq!(
            repaired.global.guards.commit_message_regex.as_deref(),
            Some("^feat: .+")
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn gemini_carbon_and_neon_use_class_before_effort() {
        let s: InstanceSettings = serde_json::from_value(json!({
            "version": 1,
            "classes": {"S": ["gemini-4-carbon"], "A": ["gemini-4-neon"]}
        }))
        .unwrap();
        let candidates = [
            "gemini-4-carbon-low",
            "gemini-4-carbon-high",
            "gemini-4-neon-high",
            "gemini-4-neon-xhigh",
        ]
        .map(str::to_string);
        let now = 1_797_190_000;
        assert_eq!(
            s.effective_routable_class(&candidates[1], &candidates, None, now),
            Some(CapabilityClass::S)
        );
        assert_eq!(
            s.effective_routable_class(&candidates[2], &candidates, None, now),
            Some(CapabilityClass::A)
        );
        assert_eq!(
            s.effective_routable_class(&candidates[3], &candidates, Some("xhigh"), now),
            Some(CapabilityClass::A)
        );
    }

    #[test]
    fn spec326_lot5_base_models_efforts_release_dates_and_lineage_demotion() {
        let mut s: InstanceSettings = serde_json::from_value(json!({
            "version": 1,
            "classes": {
                "S": [
                    "claude-fable-5-2",
                    "gemini-4-neon-xhigh",
                    "gemini-4-neon-high",
                    "gpt-6.2-astra",
                    "claude-opus-5-5",
                    "gemini-4-carbon-high"
                ],
                "A": [
                    "gpt-6.2-sol",
                    "claude-sonnet-5-5",
                    "gemini-4-neon-medium",
                    "gemini-4-carbon-medium",
                    "composer-2.5"
                ],
                "B": ["glm-5.4", "auto", "gpt-6.1-sol"],
                "C": ["claude-haiku-5-5", "gpt-6-luna", "gemini-4-hydrogen-low", "gemini-4-carbon-low"]
            }
        }))
        .unwrap();
        s.normalize_in_place();

        // 1. Normalisation canonique : un seul modele de base par ligne, sans doublon entre classes.
        assert_eq!(
            s.classes[&CapabilityClass::S],
            vec![
                "claude-fable-5-2",
                "gemini-4-neon",
                "gpt-6.2-astra",
                "claude-opus-5-5",
                "gemini-4-carbon",
            ]
        );
        assert_eq!(
            s.classes[&CapabilityClass::A],
            vec!["gpt-6.2-sol", "claude-sonnet-5-5", "composer-2.5"]
        );
        assert_eq!(
            s.classes[&CapabilityClass::C],
            vec!["claude-haiku-5-5", "gpt-6-luna", "gemini-4-hydrogen"]
        );

        // 2. Niveaux de reflexion par defaut par classe : S=xhigh, A=high, B=medium, C=low.
        assert_eq!(s.desired_effort_for_class(CapabilityClass::S), "xhigh");
        assert_eq!(s.desired_effort_for_class(CapabilityClass::A), "high");
        assert_eq!(s.desired_effort_for_class(CapabilityClass::B), "medium");
        assert_eq!(s.desired_effort_for_class(CapabilityClass::C), "low");

        // 3. Evaluation catalogue en decembre 2026 (2026-12-07 UTC = 1_796_660_000).
        let now_dec_2026: i64 = 1_796_660_000;
        let inputs = vec![
            DiscoveredModelInput {
                engine: "claude".into(),
                model: "claude-opus-5-5".into(),
                supported_efforts: vec![
                    "low".into(),
                    "medium".into(),
                    "high".into(),
                    "xhigh".into(),
                    "max".into(),
                ],
                observed_at: Some(1_796_176_516),
            },
            DiscoveredModelInput {
                engine: "antigravity".into(),
                model: "claude-opus-5-5-low".into(),
                supported_efforts: vec![],
                observed_at: Some(1_795_255_568),
            },
            DiscoveredModelInput {
                engine: "antigravity".into(),
                model: "claude-opus-5-5-medium".into(),
                supported_efforts: vec![],
                observed_at: Some(1_795_255_568),
            },
            DiscoveredModelInput {
                engine: "antigravity".into(),
                model: "claude-opus-5-5-high".into(),
                supported_efforts: vec![],
                observed_at: None,
            },
            DiscoveredModelInput {
                engine: "claude".into(),
                model: "claude-opus-5".into(),
                supported_efforts: vec![],
                observed_at: None,
            },
            DiscoveredModelInput {
                engine: "antigravity".into(),
                model: "gemini-4-neon-xhigh".into(),
                supported_efforts: vec![],
                observed_at: Some(1_795_255_568),
            },
            DiscoveredModelInput {
                engine: "antigravity".into(),
                model: "gemini-4-neon-low".into(),
                supported_efforts: vec![],
                observed_at: Some(1_795_255_568),
            },
            DiscoveredModelInput {
                engine: "antigravity".into(),
                model: "gemini-pro-orchestrator-neon".into(),
                supported_efforts: vec![],
                observed_at: Some(1_795_255_568),
            },
            DiscoveredModelInput {
                engine: "codex".into(),
                model: "gpt-6.2-sol".into(),
                supported_efforts: vec![
                    "low".into(),
                    "medium".into(),
                    "high".into(),
                    "xhigh".into(),
                ],
                observed_at: Some(1_795_950_305),
            },
            DiscoveredModelInput {
                engine: "codex".into(),
                model: "gpt-6.1-sol".into(),
                supported_efforts: vec![
                    "low".into(),
                    "medium".into(),
                    "high".into(),
                    "xhigh".into(),
                ],
                observed_at: Some(1_792_053_123),
            },
            DiscoveredModelInput {
                engine: "codex".into(),
                model: "gpt-6-sol".into(),
                supported_efforts: vec!["low".into(), "medium".into(), "high".into()],
                observed_at: Some(1_792_053_123),
            },
            DiscoveredModelInput {
                engine: "codex".into(),
                model: "gpt-5.6-sol".into(),
                supported_efforts: vec!["low".into(), "medium".into()],
                observed_at: Some(1_792_053_123),
            },
            DiscoveredModelInput {
                engine: "cursor".into(),
                model: "composer-1".into(),
                supported_efforts: vec![],
                observed_at: None,
            },
        ];

        let cat = s.evaluate_discovered_catalog(&inputs, now_dec_2026);
        let find = |name: &str| cat.iter().find(|e| e.model == name).unwrap();

        // Alias interne exclu :
        assert!(cat.iter().all(|e| !e.model.contains("orchestrator")));

        // Fusion multi-fournisseurs d'un meme modele de base :
        let opus55 = find("claude-opus-5-5");
        assert_eq!(opus55.engines, vec!["antigravity", "claude"]);
        assert_eq!(opus55.effective_class, CapabilityClass::S);
        assert!(!opus55.archived);
        assert_eq!(opus55.release_date.as_deref(), Some("2026-09"));

        // Generation N-1 (claude-opus-5 sous claude-opus-5-5 en S) -> declassee en A :
        let opus5 = find("claude-opus-5");
        assert_eq!(opus5.nominal_class, CapabilityClass::S);
        assert_eq!(opus5.effective_class, CapabilityClass::A);
        assert_eq!(opus5.generations_behind, 1);
        assert!(!opus5.archived);

        // Generation N-1 deja placee en B sous N en A (gpt-6.1-sol sous gpt-6.2-sol) -> reste en B sans double penalite :
        let sol61 = find("gpt-6.1-sol");
        assert_eq!(sol61.effective_class, CapabilityClass::B);
        assert!(!sol61.archived);

        // Generation <= N-2 (gpt-6-sol, gpt-5.6-sol) et age > 6 mois (composer-1, 2026-02) -> archives :
        assert!(find("gpt-6-sol").archived);
        assert!(find("gpt-5.6-sol").archived);
        assert!(find("composer-1").archived);

        // 4. Routage effectif des variantes suffixees Antigravity :
        let all_cands: Vec<String> = inputs.iter().map(|i| i.model.clone()).collect();
        // Pour gemini-4-neon (Classe S, effort xhigh), SEUL `-xhigh` matche S ; `-low` est rejete partout !
        assert_eq!(
            s.effective_routable_class("gemini-4-neon-xhigh", &all_cands, None, now_dec_2026),
            Some(CapabilityClass::S)
        );
        assert_eq!(
            s.effective_routable_class("gemini-4-neon-low", &all_cands, None, now_dec_2026),
            None
        );
        // Pour claude-opus-5-5 sur Antigravity (ou seules -low/-medium/-high existent), `-high` est le plus proche de `xhigh` :
        assert_eq!(
            s.effective_routable_class("claude-opus-5-5-high", &all_cands, None, now_dec_2026),
            Some(CapabilityClass::S)
        );
        assert_eq!(
            s.effective_routable_class("claude-opus-5-5-low", &all_cands, None, now_dec_2026),
            None
        );
        // Modele archive ou alias orchestrator -> non routable (`None`) :
        assert_eq!(
            s.effective_routable_class("gpt-6-sol", &all_cands, None, now_dec_2026),
            None
        );
        assert_eq!(
            s.effective_routable_class(
                "gemini-pro-orchestrator-neon",
                &all_cands,
                None,
                now_dec_2026
            ),
            None
        );

        // 5. Epinglage utilisateur (`pinned_model_classes`) -> maintien force de la classe nominale :
        s.classes
            .get_mut(&CapabilityClass::C)
            .unwrap()
            .push("composer-1".into());
        s.pinned_model_classes.insert("composer-1".into());
        assert_eq!(
            s.effective_routable_class("composer-1", &all_cands, None, now_dec_2026),
            Some(CapabilityClass::C)
        );
    }
}
