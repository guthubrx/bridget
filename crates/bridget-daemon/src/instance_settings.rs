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
            return Err("cache_affinity_ttl_secs doit etre compris entre 0 et 3600 secondes".into());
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

    pub fn deserialize<'de, D>(
        deserializer: D,
    ) -> Result<Option<Option<CapabilityClass>>, D::Error>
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
pub struct DiscoveredModelClassification {
    pub model: String,
    pub engines: Vec<String>,
    pub effective_class: CapabilityClass,
    pub unclassified: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct InstanceSettings {
    #[serde(default = "default_schema_version")]
    pub version: u16,
    #[serde(default = "default_accent_color")]
    pub console_accent_color: String,
    #[serde(default)]
    pub classes: BTreeMap<CapabilityClass, Vec<String>>,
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
            family_order: Vec::new(),
            global: ScopedOrchestrationSettings::factory_defaults(),
            project_identities: BTreeMap::new(),
            machine_identities: BTreeMap::new(),
            projects: BTreeMap::new(),
            introspection: IntrospectionConfig::default(),
        }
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
                sources.insert("cache_affinity_min_quota_pct".into(), SettingSource::Project);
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
                sources.insert("guards.require_clean_worktree".into(), SettingSource::Project);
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

    /// Classe un modele decouvert :
    /// - s'il figure explicitement dans `self.classes`, retourne `(class, false)` ;
    /// - sinon, retourne `(CapabilityClass::A, true)` (`Nouveau · A classer`), afin qu'il
    ///   soit utilisable immediatement sans recompilation tout en restant visible a classer.
    pub fn classify_model(&self, model: &str) -> (CapabilityClass, bool) {
        let needle = model.trim().to_ascii_lowercase();
        if needle.is_empty() {
            return (CapabilityClass::A, true);
        }
        for class in CapabilityClass::ALL {
            if let Some(list) = self.classes.get(&class)
                && list.iter().any(|m| m.trim().eq_ignore_ascii_case(&needle))
            {
                return (class, false);
            }
        }
        (CapabilityClass::A, true)
    }

    /// Rang de preference d'un modele au sein de sa classe (0 = premier choix, `usize::MAX` si non classe).
    pub fn model_rank_in_class(&self, class: CapabilityClass, model: &str) -> usize {
        let needle = model.trim().to_ascii_lowercase();
        self.classes
            .get(&class)
            .and_then(|list| {
                list.iter()
                    .position(|m| m.trim().eq_ignore_ascii_case(&needle))
            })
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

    pub fn build_discovered_catalog(
        &self,
        discovered: &[(String, String)],
    ) -> Vec<DiscoveredModelClassification> {
        let mut by_model: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
        for (engine, model) in discovered {
            let m = model.trim();
            if m.is_empty() {
                continue;
            }
            by_model
                .entry(m.to_string())
                .or_default()
                .insert(engine.trim().to_ascii_lowercase());
        }
        by_model
            .into_iter()
            .map(|(model, engines)| {
                let (effective_class, unclassified) = self.classify_model(&model);
                DiscoveredModelClassification {
                    model,
                    engines: engines.into_iter().collect(),
                    effective_class,
                    unclassified,
                }
            })
            .collect()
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
    // Dedupliquer proprement chaque classe en preservant l'ordre de preference.
    for list in parsed.classes.values_mut() {
        let mut seen = BTreeSet::new();
        list.retain(|m| {
            let key = m.trim().to_ascii_lowercase();
            !key.is_empty() && seen.insert(key)
        });
    }
    parsed.projects.retain(|_, ov| !ov.is_empty());
    Ok((parsed, true))
}

pub fn load_settings_from_path(path: &Path) -> Result<(InstanceSettings, bool), String> {
    let (parsed, from_file) = load_settings_from_path_unchecked(path)?;
    if from_file {
        parsed.validate()?;
    }
    Ok((parsed, from_file))
}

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
    clean.projects.retain(|_, ov| !ov.is_empty());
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
    fs::rename(&tmp_path, path)
        .map_err(|e| format!("remplacement atomique '{}' impossible : {e}", path.display()))?;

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
            let src = payload.get("patch").filter(|v| v.is_object()).unwrap_or(payload);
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
            let src = payload.get("patch").filter(|v| v.is_object()).unwrap_or(payload);
            if let Some(cls) = src.get("classes") {
                current.classes = serde_json::from_value(cls.clone())
                    .map_err(|e| format!("classes invalide : {e}"))?;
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
                return Err(format!("scope '{scope}' invalide (attendu 'global' ou 'project:<id>')"));
            }
        }
        "introspection_config" => {
            let src = payload.get("patch").filter(|v| v.is_object()).unwrap_or(payload);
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
            let restored: InstanceSettings = payload
                .get("settings")
                .cloned()
                .ok_or_else(|| "settings requis pour full_restore".to_string())
                .and_then(|v| serde_json::from_value(v).map_err(|e| e.to_string()))?;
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
            "default_producer_class" => global.default_producer_class = factory.default_producer_class,
            "default_verifier_class" => global.default_verifier_class = factory.default_verifier_class,
            "default_pre_verify_class" => global.default_pre_verify_class = factory.default_pre_verify_class,
            "default_resume_on_limit" => global.default_resume_on_limit = factory.default_resume_on_limit,
            "producer_quota_policy" => global.producer_quota_policy = factory.producer_quota_policy,
            "verifier_quota_policy" => global.verifier_quota_policy = factory.verifier_quota_policy,
            "cache_affinity_ttl_secs" => global.cache_affinity_ttl_secs = factory.cache_affinity_ttl_secs,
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
            "guards.exclude_paths" => global.guards.exclude_paths = factory.guards.exclude_paths.clone(),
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
    if let Some(v) = obj.get("cache_affinity_min_quota_pct").and_then(Value::as_u64) {
        global.cache_affinity_min_quota_pct = v.min(100) as u8;
    }
    if let Some(v) = obj.get("auto_land_approved_commits").and_then(Value::as_bool) {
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
    if let Some(v) = obj.get("cache_affinity_min_quota_pct").and_then(Value::as_u64) {
        ov.cache_affinity_min_quota_pct = Some(v.min(100) as u8);
    }
    if let Some(v) = obj.get("auto_land_approved_commits").and_then(Value::as_bool) {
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
        assert_eq!(def.global.producer_quota_policy, QuotaExhaustionPolicy::Propose);
        assert_eq!(
            def.global.verifier_quota_policy,
            QuotaExhaustionPolicy::SwitchAndReport
        );
        assert!(def.global.guards.commit_message_regex.is_none());
        assert!(def.global.guards.forbidden_added_line_regex.is_none());
    }

    #[test]
    fn spec326_atomic_0600_cascade_3_levels_and_newer_version_guard() {
        let dir = std::env::temp_dir().join(format!("bridget-settings-326-{}", uuid::Uuid::new_v4()));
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
        assert_eq!(res_parix.effective.default_producer_class, CapabilityClass::S);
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
            res_parix.effective.guards.forbidden_added_line_regex.as_deref(),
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
        assert!(!s3.projects.contains_key("parix"), "surcharge vide nettoyee");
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
        s.classes
            .insert(CapabilityClass::B, vec!["glm-5.4".into()]);
        s.family_order = vec!["claude".into(), "codex".into(), "antigravity".into()];

        assert_eq!(s.classify_model("gpt-6.2-astra"), (CapabilityClass::S, false));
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
}
