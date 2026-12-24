//! Observateur quotidien des 24 dernieres heures (Spec 326, Lot 4).
//!
//! Principes invariants :
//! - Passe 1 (obligatoire, 100 % Rust deterministe, 0 jeton LLM) : ouvre `bridget.db` en
//!   `SQLITE_OPEN_READ_ONLY` avec `busy_timeout(2 s)` sans jamais bloquer le WAL du daemon,
//!   exclut les pannes reseau/infrastructure transitoires, exige au moins `min_occurrences`
//!   (defaut `3`) preuves reelles avant d'emettre la moindre suggestion (zero bruit au repos).
//! - Passe 2 (strictement opt-in via `settings.introspection.llm_summarizer_model`) :
//!   expurge systematiquement chemins prives, jetons secrets et UUID avant toute synthese.
//! - Actions en un clic (`apply`, `ignore`, `ban_category`, `revert`) sous verrou atomique
//!   `0600`, passant par le meme validateur `mutate_settings_section_at_path` que l'API
//!   `Parametres`, avec protection contre l'ecrasement d'une modification manuelle posterieure
//!   lors d'un `revert` et suivi comparatif avant/apres a J+7.

use crate::instance_settings::{
    InstanceSettings, load_settings_from_path, mutate_settings_section_at_path,
    revert_setting_if_unchanged_at_path,
};
use bridget_transport::poison::RecoverPoison;
use bridget_transport::protocol::{
    CapabilityClass, NativeDelegationRequest, QuotaExhaustionPolicy,
};
use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use std::time::Duration;

static INTROSPECTION_LOCK: LazyLock<Mutex<()>> = LazyLock::new(|| Mutex::new(()));

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SuggestionMetricsSnapshot {
    pub total_tasks: u32,
    #[serde(default)]
    pub total_graphs: u32,
    pub hard_pinned_count: u32,
    pub hard_pinned_pct: u8,
    pub slow_verify_turns: u32,
    pub guard_or_gate_catches: u32,
    pub revise_count: u32,
    pub quota_refusals: u32,
    #[serde(default)]
    pub infra_failures_excluded: u32,
    #[serde(default)]
    pub class_s_pct: u8,
    #[serde(default)]
    pub useful_yield_pct: u8,
    #[serde(default)]
    pub fallback_pct: u8,
    #[serde(default)]
    pub wasted_api_usd_cents: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct IntrospectionSuggestion {
    pub id: String,
    pub category: String,
    pub scope: String,
    pub title: String,
    pub occurrences: u32,
    pub evidence_summary: String,
    pub evidence_examples: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub llm_rationale: Option<String>,
    pub config_diff_preview: String,
    pub target_pointer: String,
    pub proposed_value: Value,
    pub patch: Value,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AppliedSuggestionRecord {
    pub suggestion_id: String,
    pub category: String,
    pub scope: String,
    pub title: String,
    pub applied_at: i64,
    pub target_pointer: String,
    pub applied_value: Value,
    pub previous_value: Value,
    pub restore_section_patch: Value,
    pub baseline_24h: SuggestionMetricsSnapshot,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reverted_at: Option<i64>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct IntrospectionPersistentState {
    #[serde(default)]
    pub last_run_at: Option<i64>,
    #[serde(default)]
    pub banned_categories: BTreeSet<String>,
    #[serde(default)]
    pub ignored_suggestion_ids: BTreeSet<String>,
    #[serde(default)]
    pub applied_history: Vec<AppliedSuggestionRecord>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct AppliedFollowupView {
    pub suggestion_id: String,
    pub category: String,
    pub scope: String,
    pub title: String,
    pub applied_at: i64,
    pub days_elapsed: u32,
    pub j7_ready: bool,
    pub baseline_24h: SuggestionMetricsSnapshot,
    pub current_24h: SuggestionMetricsSnapshot,
    pub can_revert: bool,
    pub reverted_at: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Introspection24hReport {
    pub window_hours: u32,
    pub generated_at: i64,
    pub llm_summary_status: String,
    pub metrics_24h: SuggestionMetricsSnapshot,
    pub suggestions: Vec<IntrospectionSuggestion>,
    pub banned_categories: Vec<String>,
    pub applied_history: Vec<AppliedFollowupView>,
}

pub fn default_introspection_state_path() -> Result<PathBuf, String> {
    if let Ok(ov) = std::env::var("BRIDGET_INTROSPECTION_STATE_PATH") {
        let t = ov.trim();
        if !t.is_empty() {
            return Ok(PathBuf::from(t));
        }
    }
    let settings_path = crate::instance_settings::default_settings_path()?;
    Ok(settings_path
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .join("introspection-state.json"))
}

#[cfg_attr(test, allow(dead_code))]
pub fn default_daemon_db_path() -> Option<PathBuf> {
    if let Ok(ov) = std::env::var("BRIDGET_INTROSPECTION_DB_PATH") {
        let t = ov.trim();
        if !t.is_empty() {
            return Some(PathBuf::from(t));
        }
    }
    let home = std::env::var("HOME").ok()?;
    [
        PathBuf::from(&home).join(".local/share/bridget/bridget.db"),
        PathBuf::from(&home).join(".cache/bridget-core/bridget.db"),
        PathBuf::from(&home).join("Library/Application Support/bridget/bridget.db"),
    ]
    .into_iter()
    .find(|candidate| candidate.exists())
}

pub fn load_introspection_state(path: &Path) -> IntrospectionPersistentState {
    if !path.exists() {
        return IntrospectionPersistentState::default();
    }
    fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

fn save_introspection_state_locked(
    path: &Path,
    state: &IntrospectionPersistentState,
) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("creation dossier '{}' impossible : {e}", parent.display()))?;
        let _ = fs::set_permissions(parent, fs::Permissions::from_mode(0o700));
    }
    let serialized = serde_json::to_string_pretty(state)
        .map_err(|e| format!("serialisation impossible : {e}"))?;
    let tmp = path.with_extension(format!("json.tmp.{}", std::process::id()));
    {
        let mut f = OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .mode(0o600)
            .open(&tmp)
            .map_err(|e| format!("ouverture temp '{}' impossible : {e}", tmp.display()))?;
        f.write_all(serialized.as_bytes())
            .and_then(|_| f.write_all(b"\n"))
            .and_then(|_| f.sync_all())
            .map_err(|e| format!("ecriture temp '{}' impossible : {e}", tmp.display()))?;
    }
    fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600))
        .map_err(|e| format!("chmod 0600 impossible : {e}"))?;
    fs::rename(&tmp, path).map_err(|e| format!("rename '{}' impossible : {e}", path.display()))?;
    Ok(())
}

/// Expurge tout chemin personnel, jeton secret ou UUID avant affichage public ou Passe 2.
pub fn redact_sensitive_text(raw: &str) -> String {
    let mut tokens = Vec::new();
    for word in raw.split_whitespace() {
        let lower = word.to_ascii_lowercase();
        if lower.contains("/users/")
            || lower.contains("/home/")
            || lower.contains("/volumes/")
            || lower.contains("/private/")
            || lower.starts_with("~/")
        {
            tokens.push("<chemin>".to_string());
            continue;
        }
        if lower.contains("rdm_")
            || lower.contains("sk-")
            || lower.contains("ghp_")
            || lower.starts_with("eyj")
        {
            tokens.push("<secret>".to_string());
            continue;
        }
        // Masquer les UUID 8-4-4-4-12 et les SHA 40 hex
        let clean = word.trim_matches(|c: char| !c.is_ascii_alphanumeric() && c != '-');
        let is_uuid = clean.len() == 36
            && clean.chars().enumerate().all(|(i, c)| {
                if matches!(i, 8 | 13 | 18 | 23) {
                    c == '-'
                } else {
                    c.is_ascii_hexdigit()
                }
            });
        let is_sha40 = clean.len() == 40 && clean.bytes().all(|b| b.is_ascii_hexdigit());
        if is_uuid {
            tokens.push("<uuid>".to_string());
        } else if is_sha40 {
            tokens.push("<sha>".to_string());
        } else {
            tokens.push(word.to_string());
        }
    }
    let joined = tokens.join(" ");
    joined.chars().take(160).collect()
}

fn is_transient_infra_error(text: &str) -> bool {
    let l = text.to_ascii_lowercase();
    l.contains("worker_unavailable")
        || l.contains("workerunavailable")
        || l.contains("staleconnection")
        || l.contains("probeexpired")
        || l.contains("ssh")
        || l.contains("connection refused")
        || l.contains("broken pipe")
        || l.contains("acp_retriable_error")
        || l.contains("eaddrnotavail")
}

fn normalize_project_slug(cwd_or_pid: &str) -> String {
    crate::efficiency_cockpit::normalize_project_slug(cwd_or_pid)
}

fn lexical_tokens(text: &str) -> BTreeSet<String> {
    const STOP: &[&str] = &[
        "dans", "pour", "avec", "sans", "plus", "cette", "sont", "etre", "doit", "faire", "the",
        "and", "for", "with", "that", "this", "from", "chemin", "uuid", "sha",
    ];
    text.to_ascii_lowercase()
        .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
        .filter(|w| w.len() >= 4 && !STOP.contains(w))
        .map(|w| w.chars().take(12).collect::<String>())
        .collect()
}

fn jaccard_similarity(a: &BTreeSet<String>, b: &BTreeSet<String>) -> f64 {
    if a.is_empty() || b.is_empty() {
        return 0.0;
    }
    let inter = a.intersection(b).count() as f64;
    let union = a.union(b).count() as f64;
    inter / union
}

fn suggestion_stable_id(category: &str, scope: &str, day_bucket: i64) -> String {
    let mut h = Sha256::new();
    h.update(format!("{category}:{scope}:{day_bucket}").as_bytes());
    let hex = format!("{:x}", h.finalize());
    format!("sug-{}", &hex[..12])
}

pub fn analyze_last_24h(
    db_path: Option<&Path>,
    settings: &InstanceSettings,
    persisted: &IntrospectionPersistentState,
    now: i64,
) -> Introspection24hReport {
    let since = now.saturating_sub(24 * 3600);
    let min_occ = settings.introspection.min_occurrences.max(2);
    let day_bucket = now / 86_400;

    let mut metrics = SuggestionMetricsSnapshot::default();
    let mut pin_by_project: BTreeMap<String, (u32, BTreeMap<String, u32>)> = BTreeMap::new();
    let mut slow_verify_by_project: BTreeMap<String, (u32, Vec<u64>)> = BTreeMap::new();
    let mut revise_texts: Vec<(String, String)> = Vec::new();

    if let Some(path) = db_path
        && path.exists()
        && let Ok(conn) = Connection::open_with_flags(
            path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
    {
        let _ = conn.busy_timeout(Duration::from_millis(2000));

        // 1. Analyse `auto_admission_receipts` sur 24 h
        if let Ok(mut stmt) = conn.prepare(
            "SELECT canonical, refusal_code FROM auto_admission_receipts WHERE created_at >= ?1 LIMIT 5000",
        ) && let Ok(rows) = stmt.query_map([since], |r| {
            Ok((r.get::<_, Vec<u8>>(0)?, r.get::<_, Option<String>>(1)?))
        }) {
            for row in rows.flatten() {
                let (canonical, refusal_code) = row;
                if let Some(ref code) = refusal_code {
                    if is_transient_infra_error(code) {
                        metrics.infra_failures_excluded =
                            metrics.infra_failures_excluded.saturating_add(1);
                        continue;
                    }
                    if code.contains("quota_exhausted") || code.contains("usage_limit") {
                        metrics.quota_refusals = metrics.quota_refusals.saturating_add(1);
                    }
                }
                if let Ok(NativeDelegationRequest::AutoDelegateV2(req)) =
                    serde_json::from_slice::<NativeDelegationRequest>(&canonical)
                {
                    metrics.total_tasks = metrics.total_tasks.saturating_add(1);
                    let unmotivated_pin =
                        req.pin.is_none() && req.engine.is_some() && req.model.is_some();
                    if unmotivated_pin {
                        metrics.hard_pinned_count = metrics.hard_pinned_count.saturating_add(1);
                        let pslug = req
                            .project_id
                            .as_deref()
                            .map(normalize_project_slug)
                            .filter(|s| !s.is_empty())
                            .unwrap_or_else(|| normalize_project_slug(&req.cwd));
                        if !pslug.is_empty() {
                            let entry = pin_by_project.entry(pslug).or_default();
                            entry.0 = entry.0.saturating_add(1);
                            if let Some(m) = req.model {
                                *entry.1.entry(m).or_insert(0) += 1;
                            }
                        }
                    }
                }
            }
        }

        // 2. Analyse `native_delegation_graphs` sur 24 h (delais verify > 300 s, rejets revise et gardes)
        if let Ok(mut stmt) = conn.prepare(
            "SELECT payload FROM native_delegation_graphs WHERE updated_at >= ?1 LIMIT 1000",
        ) && let Ok(rows) = stmt.query_map([since], |r| r.get::<_, String>(0))
        {
            for raw in rows.flatten() {
                let Ok(val) = serde_json::from_str::<Value>(&raw) else {
                    continue;
                };
                metrics.total_graphs = metrics.total_graphs.saturating_add(1);
                let Some(steps) = val.get("steps").and_then(Value::as_array) else {
                    continue;
                };
                for step in steps {
                    let cwd = step
                        .pointer("/delegation/project_id")
                        .and_then(Value::as_str)
                        .or_else(|| step.pointer("/delegation/cwd").and_then(Value::as_str))
                        .unwrap_or("global");
                    let pslug = normalize_project_slug(cwd);
                    let Some(iters) = step
                        .pointer("/convergence_state/iterations")
                        .and_then(Value::as_array)
                    else {
                        continue;
                    };
                    for it in iters {
                        let verdict = it.get("verdict").and_then(Value::as_str).unwrap_or("");
                        let reason = it.get("reason").and_then(Value::as_str).unwrap_or("");
                        if is_transient_infra_error(reason) {
                            metrics.infra_failures_excluded =
                                metrics.infra_failures_excluded.saturating_add(1);
                            continue;
                        }
                        if let (Some(st_at), Some(fn_at)) = (
                            it.get("started_at").and_then(Value::as_i64),
                            it.get("finished_at").and_then(Value::as_i64),
                        ) {
                            let dur = fn_at.saturating_sub(st_at);
                            if dur > 300 && matches!(verdict, "approve" | "revise") {
                                metrics.slow_verify_turns =
                                    metrics.slow_verify_turns.saturating_add(1);
                                let e = slow_verify_by_project.entry(pslug.clone()).or_default();
                                e.0 = e.0.saturating_add(1);
                                e.1.push(dur as u64);
                            }
                        }
                        if verdict == "gate_failed" || verdict == "guard_failed" {
                            metrics.guard_or_gate_catches =
                                metrics.guard_or_gate_catches.saturating_add(1);
                            if !reason.is_empty() {
                                revise_texts.push((pslug.clone(), redact_sensitive_text(reason)));
                            }
                        } else if verdict == "revise" {
                            metrics.revise_count = metrics.revise_count.saturating_add(1);
                            if let Some(pts) = it.get("blocking_points").and_then(Value::as_array) {
                                for pt in pts.iter().filter_map(Value::as_str) {
                                    if !is_transient_infra_error(pt) && !pt.trim().is_empty() {
                                        revise_texts
                                            .push((pslug.clone(), redact_sensitive_text(pt)));
                                    }
                                }
                            } else if !reason.is_empty() {
                                revise_texts.push((pslug.clone(), redact_sensitive_text(reason)));
                            }
                        }
                    }
                }
            }
        }
    }

    if metrics.total_tasks > 0 {
        metrics.hard_pinned_pct = ((u64::from(metrics.hard_pinned_count) * 100)
            / u64::from(metrics.total_tasks))
        .min(100) as u8;
    }

    let eff24 = crate::efficiency_cockpit::summarize_efficiency_24h(db_path, settings, now);
    metrics.class_s_pct = eff24.class_s_pct;
    metrics.useful_yield_pct = eff24.useful_yield_pct;
    metrics.fallback_pct = eff24.fallback_pct;
    metrics.wasted_api_usd_cents = eff24.wasted_api_usd_cents;

    let mut suggestions = Vec::new();

    if settings.introspection.enabled {
        // Suggestion Categorie 1 : Epinglages en dur repetes sans `pin.reason` (>= min_occ)
        if !persisted.banned_categories.contains("unmotivated_hard_pin") {
            for (proj, (count, models_hist)) in &pin_by_project {
                if *count < min_occ {
                    continue;
                }
                let top_model = models_hist
                    .iter()
                    .max_by_key(|(_, c)| *c)
                    .map(|(m, _)| m.as_str())
                    .unwrap_or("");
                let (suggested_cls, _) = settings.classify_model(top_model);
                let resolved = settings.resolve_for_project(Some(proj));
                if resolved.sources.get("default_producer_class")
                    == Some(&crate::instance_settings::SettingSource::Project)
                    && resolved.effective.default_producer_class == suggested_cls
                {
                    continue;
                }
                let scope = format!("project:{proj}");
                let id = suggestion_stable_id("unmotivated_hard_pin", &scope, day_bucket);
                if persisted.ignored_suggestion_ids.contains(&id) {
                    continue;
                }
                suggestions.push(IntrospectionSuggestion {
                    id,
                    category: "unmotivated_hard_pin".into(),
                    scope: scope.clone(),
                    title: format!(
                        "Remplacer les epinglages en dur sur '{proj}' par la Classe {} par defaut",
                        suggested_cls.as_str()
                    ),
                    occurrences: *count,
                    evidence_summary: format!(
                        "{count} appels sur '{proj}' ont fige engine+model sans pin.reason en 24 h (modele dominant : {top_model})."
                    ),
                    evidence_examples: models_hist
                        .iter()
                        .take(3)
                        .map(|(m, c)| format!("{m} ({c} appels)"))
                        .collect(),
                    llm_rationale: None,
                    config_diff_preview: format!(
                        "projects.{proj}.default_producer_class = \"{}\"",
                        suggested_cls.as_str()
                    ),
                    target_pointer: format!("/projects/{proj}/default_producer_class"),
                    proposed_value: json!(suggested_cls.as_str()),
                    patch: json!({
                        "section": "quotas_cache",
                        "scope": scope,
                        "patch": {
                            "default_producer_class": suggested_cls.as_str()
                        }
                    }),
                });
            }
        }

        // Suggestion Categorie 2 : Refroidissement du cache KV (> 300 s) pendant les revues (>= min_occ)
        if !persisted.banned_categories.contains("cache_cooling_verify") {
            for (proj, (count, durs)) in &slow_verify_by_project {
                if *count < min_occ {
                    continue;
                }
                let resolved = settings.resolve_for_project(Some(proj));
                if resolved.effective.default_pre_verify_class.is_some() {
                    continue;
                }
                let scope = format!("project:{proj}");
                let id = suggestion_stable_id("cache_cooling_verify", &scope, day_bucket);
                if persisted.ignored_suggestion_ids.contains(&id) {
                    continue;
                }
                let avg_s = if durs.is_empty() {
                    0
                } else {
                    durs.iter().sum::<u64>() / (durs.len() as u64)
                };
                suggestions.push(IntrospectionSuggestion {
                    id,
                    category: "cache_cooling_verify".into(),
                    scope: scope.clone(),
                    title: format!(
                        "Activer le pre-verificateur rapide Classe B sur '{proj}' pour garder le cache producteur chaud"
                    ),
                    occurrences: *count,
                    evidence_summary: format!(
                        "{count} tours de convergence sur '{proj}' ont depasse la fenetre de cache chaud de 300 s (moyenne {avg_s} s)."
                    ),
                    evidence_examples: durs
                        .iter()
                        .take(3)
                        .map(|d| format!("Cycle producteur -> revue : {d} s (> 300 s)"))
                        .collect(),
                    llm_rationale: None,
                    config_diff_preview: format!(
                        "projects.{proj}.default_pre_verify_class = \"B\""
                    ),
                    target_pointer: format!("/projects/{proj}/default_pre_verify_class"),
                    proposed_value: json!(CapabilityClass::B.as_str()),
                    patch: json!({
                        "section": "quotas_cache",
                        "scope": scope,
                        "patch": {
                            "default_pre_verify_class": "B"
                        }
                    }),
                });
            }
        }

        // Suggestion Categorie 3 : Refus de quotas repetes (>= min_occ) sous politique `Forbid` / `Propose`
        if !persisted
            .banned_categories
            .contains("quota_refusal_policy_upgrade")
            && metrics.quota_refusals >= min_occ
            && matches!(
                settings.global.producer_quota_policy,
                QuotaExhaustionPolicy::Forbid | QuotaExhaustionPolicy::Propose
            )
        {
            let id = suggestion_stable_id("quota_refusal_policy_upgrade", "global", day_bucket);
            if !persisted.ignored_suggestion_ids.contains(&id) {
                suggestions.push(IntrospectionSuggestion {
                    id,
                    category: "quota_refusal_policy_upgrade".into(),
                    scope: "global".into(),
                    title: "Autoriser la bascule avant depart de meme classe avec rapport (switch_and_report)".into(),
                    occurrences: metrics.quota_refusals,
                    evidence_summary: format!(
                        "{} refus de forfait constates en 24 h alors que la politique globale est '{}'.",
                        metrics.quota_refusals,
                        settings.global.producer_quota_policy.as_str()
                    ),
                    evidence_examples: vec![format!(
                        "{} admissions bloquees sur limite de forfait",
                        metrics.quota_refusals
                    )],
                    llm_rationale: None,
                    config_diff_preview:
                        "global.producer_quota_policy = \"switch_and_report\"".into(),
                    target_pointer: "/global/producer_quota_policy".into(),
                    proposed_value: json!("switch_and_report"),
                    patch: json!({
                        "section": "quotas_cache",
                        "scope": "global",
                        "patch": {
                            "producer_quota_policy": "switch_and_report"
                        }
                    }),
                });
            }
        }

        // Suggestion Categorie 4 : Clusters lexicaux de rejets `revise` (>= min_occ, Jaccard >= 0.45)
        if !persisted
            .banned_categories
            .contains("recurring_revise_cluster")
            && (revise_texts.len() as u32) >= min_occ
        {
            let mut clusters: Vec<(BTreeSet<String>, Vec<String>)> = Vec::new();
            for (_proj, txt) in &revise_texts {
                let toks = lexical_tokens(txt);
                if toks.is_empty() {
                    continue;
                }
                if let Some((ctoks, examples)) = clusters
                    .iter_mut()
                    .find(|(ct, _)| jaccard_similarity(ct, &toks) >= 0.45)
                {
                    for t in toks {
                        ctoks.insert(t);
                    }
                    examples.push(txt.clone());
                } else {
                    clusters.push((toks, vec![txt.clone()]));
                }
            }
            for (ctoks, examples) in clusters {
                let occ = examples.len() as u32;
                if occ < min_occ {
                    continue;
                }
                // Proposer une garde concrete si la garde worktree propre est desactivee
                if !settings.global.guards.require_clean_worktree
                    && ctoks.iter().any(|t| {
                        t.starts_with("dirty")
                            || t.starts_with("worktree")
                            || t.starts_with("commit")
                    })
                {
                    let id = suggestion_stable_id(
                        "recurring_revise_cluster",
                        "global:clean_wt",
                        day_bucket,
                    );
                    if !persisted.ignored_suggestion_ids.contains(&id) {
                        suggestions.push(IntrospectionSuggestion {
                            id,
                            category: "recurring_revise_cluster".into(),
                            scope: "global".into(),
                            title: "Reactiver la garde require_clean_worktree (0 jeton) suite aux oublis de commit".into(),
                            occurrences: occ,
                            evidence_summary: format!(
                                "{occ} rejets similaires detectes en 24 h sur des fichiers non committes."
                            ),
                            evidence_examples: examples.into_iter().take(3).collect(),
                            llm_rationale: None,
                            config_diff_preview: "global.guards.require_clean_worktree = true".into(),
                            target_pointer: "/global/guards/require_clean_worktree".into(),
                            proposed_value: json!(true),
                            patch: json!({
                                "section": "guards_git",
                                "scope": "global",
                                "patch": { "guards": { "require_clean_worktree": true } }
                            }),
                        });
                    }
                }
            }
        }

        // Suggestion Categorie 5 : Sur-utilisation de la Classe S sur les producteurs (>= min_occ et >= 35 %)
        if !persisted.banned_categories.contains("class_s_overuse") {
            for (proj, (s_cnt, tot_prod, s_usd)) in &eff24.produce_s_by_project {
                if *s_cnt < min_occ || *tot_prod == 0 {
                    continue;
                }
                let s_pct = (u64::from(*s_cnt) * 100) / u64::from(*tot_prod);
                if s_pct < 35 {
                    continue;
                }
                let resolved = settings.resolve_for_project(Some(proj));
                if resolved.sources.get("default_producer_class")
                    == Some(&crate::instance_settings::SettingSource::Project)
                    && resolved.effective.default_producer_class == CapabilityClass::A
                {
                    continue;
                }
                let target_ptr = format!("/projects/{proj}/default_producer_class");
                if suggestions.iter().any(|s| s.target_pointer == target_ptr) {
                    continue;
                }
                let scope = format!("project:{proj}");
                let id = suggestion_stable_id("class_s_overuse", &scope, day_bucket);
                if persisted.ignored_suggestion_ids.contains(&id) {
                    continue;
                }
                suggestions.push(IntrospectionSuggestion {
                    id,
                    category: "class_s_overuse".into(),
                    scope: scope.clone(),
                    title: format!(
                        "Fixer la Classe A par defaut sur les producteurs de '{proj}' (actuellement {s_pct} % en S)"
                    ),
                    occurrences: *s_cnt,
                    evidence_summary: format!(
                        "{s_cnt} producteurs sur {tot_prod} de '{proj}' ont tourne en Classe S en 24 h ({s_usd:.2} $ equiv. API). Demarrer en A avec escalade S reduit fortement le burn rate."
                    ),
                    evidence_examples: vec![format!(
                        "{s_cnt}/{tot_prod} producteurs en Classe S ({s_usd:.2} $ equiv. API)"
                    )],
                    llm_rationale: None,
                    config_diff_preview: format!(
                        "projects.{proj}.default_producer_class = \"A\""
                    ),
                    target_pointer: format!("/projects/{proj}/default_producer_class"),
                    proposed_value: json!(CapabilityClass::A.as_str()),
                    patch: json!({
                        "section": "quotas_cache",
                        "scope": scope,
                        "patch": {
                            "default_producer_class": "A"
                        }
                    }),
                });
            }
        }

        // Suggestion Categorie 6 : Taux de repli (fallback) eleve (>= 35 % sur >= 10 admissions)
        let already_has_quota_policy = suggestions
            .iter()
            .any(|s| s.category == "quota_refusal_policy_upgrade");
        if !already_has_quota_policy
            && !persisted.banned_categories.contains("high_fallback_rate")
            && eff24.aar_total >= 10
            && eff24.fallback_pct >= 35
            && matches!(
                settings.global.producer_quota_policy,
                QuotaExhaustionPolicy::Forbid | QuotaExhaustionPolicy::Propose
            )
        {
            let id = suggestion_stable_id("high_fallback_rate", "global", day_bucket);
            if !persisted.ignored_suggestion_ids.contains(&id) {
                suggestions.push(IntrospectionSuggestion {
                    id,
                    category: "high_fallback_rate".into(),
                    scope: "global".into(),
                    title: format!(
                        "Reduire les replis ({} % en 24 h) en activant switch_and_report",
                        eff24.fallback_pct
                    ),
                    occurrences: eff24.fallback_count,
                    evidence_summary: format!(
                        "{} admissions sur {} ont bascule en plan B en 24 h alors que producer_quota_policy est '{}'.",
                        eff24.fallback_count,
                        eff24.aar_total,
                        settings.global.producer_quota_policy.as_str()
                    ),
                    evidence_examples: vec![format!(
                        "Fallback : {}/{} ({} %)",
                        eff24.fallback_count, eff24.aar_total, eff24.fallback_pct
                    )],
                    llm_rationale: None,
                    config_diff_preview: "global.producer_quota_policy = \"switch_and_report\""
                        .into(),
                    target_pointer: "/global/producer_quota_policy".into(),
                    proposed_value: json!("switch_and_report"),
                    patch: json!({
                        "section": "quotas_cache",
                        "scope": "global",
                        "patch": {
                            "producer_quota_policy": "switch_and_report"
                        }
                    }),
                });
            }
        }
    }

    let llm_summary_status = match settings.introspection.llm_summarizer_model.as_deref() {
        None => "disabled".to_string(),
        Some(_) if suggestions.is_empty() => "skipped_empty".to_string(),
        Some(_) => "deferred_stage1_only".to_string(),
    };

    let current_settings_json = serde_json::to_value(settings).unwrap_or(Value::Null);
    let applied_history = persisted
        .applied_history
        .iter()
        .rev()
        .take(20)
        .map(|rec| {
            let elapsed_secs = now.saturating_sub(rec.applied_at).max(0) as u64;
            let days_elapsed = (elapsed_secs / 86_400) as u32;
            let current_val = current_settings_json
                .pointer(&rec.target_pointer)
                .cloned()
                .unwrap_or(Value::Null);
            let can_revert = rec.reverted_at.is_none() && current_val == rec.applied_value;
            AppliedFollowupView {
                suggestion_id: rec.suggestion_id.clone(),
                category: rec.category.clone(),
                scope: rec.scope.clone(),
                title: rec.title.clone(),
                applied_at: rec.applied_at,
                days_elapsed,
                j7_ready: days_elapsed >= 7,
                baseline_24h: rec.baseline_24h.clone(),
                current_24h: metrics.clone(),
                can_revert,
                reverted_at: rec.reverted_at,
            }
        })
        .collect();

    Introspection24hReport {
        window_hours: 24,
        generated_at: now,
        llm_summary_status,
        metrics_24h: metrics,
        suggestions,
        banned_categories: persisted.banned_categories.iter().cloned().collect(),
        applied_history,
    }
}

pub fn apply_introspection_action(
    settings_path: &Path,
    state_path: &Path,
    db_path: Option<&Path>,
    suggestion_id: &str,
    action: &str,
    now: i64,
) -> Result<Introspection24hReport, String> {
    let _guard = INTROSPECTION_LOCK.lock().recover_poison();
    let (settings, _) = load_settings_from_path(settings_path)?;
    let mut persisted = load_introspection_state(state_path);
    let current_report = analyze_last_24h(db_path, &settings, &persisted, now);

    match action {
        "apply" => {
            let sug = current_report
                .suggestions
                .iter()
                .find(|s| s.id == suggestion_id)
                .ok_or_else(|| {
                    format!("suggestion '{suggestion_id}' introuvable ou deja traitee")
                })?;
            let before_json = serde_json::to_value(&settings).unwrap_or(Value::Null);
            let prev_target_val = before_json
                .pointer(&sug.target_pointer)
                .cloned()
                .unwrap_or(Value::Null);
            let (new_settings, _) = mutate_settings_section_at_path(settings_path, &sug.patch)?;
            let after_json = serde_json::to_value(&new_settings).unwrap_or(Value::Null);
            let applied_target_val = after_json
                .pointer(&sug.target_pointer)
                .cloned()
                .unwrap_or_else(|| sug.proposed_value.clone());

            let restore_section_patch = build_restore_patch_for_suggestion(sug, &prev_target_val);
            persisted.applied_history.push(AppliedSuggestionRecord {
                suggestion_id: sug.id.clone(),
                category: sug.category.clone(),
                scope: sug.scope.clone(),
                title: sug.title.clone(),
                applied_at: now,
                target_pointer: sug.target_pointer.clone(),
                applied_value: applied_target_val,
                previous_value: prev_target_val,
                restore_section_patch,
                baseline_24h: current_report.metrics_24h.clone(),
                reverted_at: None,
            });
            persisted.last_run_at = Some(now);
            save_introspection_state_locked(state_path, &persisted)?;
            return Ok(analyze_last_24h(db_path, &new_settings, &persisted, now));
        }
        "ignore" => {
            persisted
                .ignored_suggestion_ids
                .insert(suggestion_id.trim().to_string());
            save_introspection_state_locked(state_path, &persisted)?;
        }
        "ban_category" => {
            let cat = current_report
                .suggestions
                .iter()
                .find(|s| s.id == suggestion_id)
                .map(|s| s.category.clone())
                .unwrap_or_else(|| suggestion_id.trim().to_string());
            if cat.is_empty() {
                return Err("categorie vide".into());
            }
            persisted.banned_categories.insert(cat);
            save_introspection_state_locked(state_path, &persisted)?;
        }
        "unban_category" => {
            persisted.banned_categories.remove(suggestion_id.trim());
            save_introspection_state_locked(state_path, &persisted)?;
        }
        "revert" => {
            let rec = persisted
                .applied_history
                .iter_mut()
                .rev()
                .find(|r| r.suggestion_id == suggestion_id && r.reverted_at.is_none())
                .ok_or_else(|| {
                    format!("application '{suggestion_id}' introuvable ou deja annulee")
                })?;
            let restored_settings = revert_setting_if_unchanged_at_path(
                settings_path,
                &rec.target_pointer,
                &rec.applied_value,
                &rec.restore_section_patch,
            )?;
            rec.reverted_at = Some(now);
            save_introspection_state_locked(state_path, &persisted)?;
            return Ok(analyze_last_24h(
                db_path,
                &restored_settings,
                &persisted,
                now,
            ));
        }
        other => return Err(format!("action introspection inconnue : '{other}'")),
    }

    let (reloaded, _) = load_settings_from_path(settings_path)?;
    Ok(analyze_last_24h(db_path, &reloaded, &persisted, now))
}

fn build_restore_patch_for_suggestion(sug: &IntrospectionSuggestion, prev_val: &Value) -> Value {
    let section = sug
        .patch
        .get("section")
        .and_then(Value::as_str)
        .unwrap_or("quotas_cache");
    let leaf_key = sug
        .target_pointer
        .rsplit('/')
        .next()
        .unwrap_or("default_producer_class");
    let full_key = if sug.target_pointer.contains("/guards/") {
        format!("guards.{leaf_key}")
    } else {
        leaf_key.to_string()
    };
    if sug.scope.starts_with("project:") && prev_val.is_null() {
        json!({
            "section": section,
            "scope": sug.scope,
            "reset_keys": [full_key],
        })
    } else if sug.target_pointer.contains("/guards/") {
        json!({
            "section": section,
            "scope": sug.scope,
            "patch": { "guards": { leaf_key: prev_val } },
        })
    } else {
        json!({
            "section": section,
            "scope": sug.scope,
            "patch": { leaf_key: prev_val },
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn spec326_introspector_zero_noise_below_threshold_and_redacts_secrets() {
        let redacted = redact_sensitive_text(
            "Erreur sur /Users/moi/Nextcloud/73.parix avec rdm_secret123 et 50c8b0e1-c64b-4b3f-b450-022427e6174c",
        );
        assert!(!redacted.contains("/Users/moi"));
        assert!(!redacted.contains("rdm_secret123"));
        assert!(!redacted.contains("50c8b0e1"));
        assert!(redacted.contains("<chemin>"));
        assert!(redacted.contains("<secret>"));
        assert!(redacted.contains("<uuid>"));

        let settings = InstanceSettings::factory_defaults();
        let state = IntrospectionPersistentState::default();
        let rep = analyze_last_24h(None, &settings, &state, 1_796_635_000);
        assert!(rep.suggestions.is_empty(), "0 bruit sans >= 3 preuves");
        assert_eq!(rep.llm_summary_status, "disabled");
    }

    #[test]
    fn spec326_introspector_detects_3_occurrences_applies_bans_and_protects_revert() {
        let dir = std::env::temp_dir().join(format!("bridget-intro-326-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("bridget.db");
        let settings_path = dir.join("settings.json");
        let state_path = dir.join("introspection-state.json");
        let now = 1_796_635_000_i64;

        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "CREATE TABLE auto_admission_receipts(
                owner TEXT, request_id TEXT, canonical BLOB, refusal_code TEXT, created_at INTEGER
            );
            CREATE TABLE native_delegation_graphs(
                graph_id TEXT PRIMARY KEY, payload TEXT, updated_at INTEGER
            );",
        )
        .unwrap();

        // Inserer 3 appels epingles sans `pin.reason` sur `73.parix` + 3 refus de quota
        for i in 1..=3 {
            let req = NativeDelegationRequest::AutoDelegateV2(
                bridget_transport::protocol::AutoDelegateV2 {
                    context: None,
                    request_id: format!("r-{i}"),
                    quota_fallback_authorized: None,
                    resume_on_limit: None,
                    machine_id: Some("cartae".into()),
                    project_id: Some("parix".into()),
                    engine: Some("codex".into()),
                    connection_id: None,
                    agent_type: None,
                    model: Some("gpt-6.2-astra".into()),
                    effort: None,
                    service_tier: None,
                    workload: bridget_transport::protocol::AutoDelegateWorkload::General,
                    expected_base_commit: None,
                    task: "mesh".into(),
                    cwd: "/tmp/73.parix".into(),
                    posture: None,
                    reply_timeout: None,
                    workspace: None,
                    resume_task_id: None,
                    resume_fallback_context: None,
                    keep_alive_secs: None,
                    brief: None,
                    child_requests: None,
                    urgent: None,
                    deliverable: None,
                    roadmap_ref: None,
                    tier: None,
                    pin: None,
                },
            );
            let bytes = serde_json::to_vec(&req).unwrap();
            conn.execute(
                "INSERT INTO auto_admission_receipts VALUES ('o', ?1, ?2, 'provider_quota_exhausted', ?3)",
                rusqlite::params![format!("r-{i}"), bytes, now - 600],
            )
            .unwrap();
        }
        drop(conn);

        let mut init_settings = InstanceSettings::factory_defaults();
        init_settings
            .classes
            .insert(CapabilityClass::S, vec!["gpt-6.2-astra".into()]);
        crate::instance_settings::save_settings_to_path(&settings_path, &init_settings).unwrap();

        let rep1 = analyze_last_24h(
            Some(&db_path),
            &init_settings,
            &IntrospectionPersistentState::default(),
            now,
        );
        assert_eq!(rep1.suggestions.len(), 2);
        let pin_sug = rep1
            .suggestions
            .iter()
            .find(|s| s.category == "unmotivated_hard_pin")
            .unwrap()
            .clone();
        let quota_sug = rep1
            .suggestions
            .iter()
            .find(|s| s.category == "quota_refusal_policy_upgrade")
            .unwrap()
            .clone();

        // 1) `apply` sur la suggestion projet `parix` -> surcharge `default_producer_class = S` creee !
        let rep_after_apply = apply_introspection_action(
            &settings_path,
            &state_path,
            Some(&db_path),
            &pin_sug.id,
            "apply",
            now,
        )
        .unwrap();
        assert_eq!(rep_after_apply.applied_history.len(), 1);
        assert!(rep_after_apply.applied_history[0].can_revert);
        let (s_after, _) = load_settings_from_path(&settings_path).unwrap();
        assert_eq!(
            s_after
                .resolve_for_project(Some("parix"))
                .effective
                .default_producer_class,
            CapabilityClass::S
        );

        // 2) `ban_category` sur `quota_refusal_policy_upgrade` -> ne ressort plus !
        let rep_after_ban = apply_introspection_action(
            &settings_path,
            &state_path,
            Some(&db_path),
            &quota_sug.id,
            "ban_category",
            now,
        )
        .unwrap();
        assert!(rep_after_ban.suggestions.is_empty());

        // 3) Si l'utilisateur modifie manuellement `parix.default_producer_class` vers `B`,
        //    `revert` refuse d'ecraser sa modification manuelle !
        mutate_settings_section_at_path(
            &settings_path,
            &json!({
                "section": "quotas_cache",
                "scope": "project:parix",
                "patch": { "default_producer_class": "B" }
            }),
        )
        .unwrap();
        let conflict = apply_introspection_action(
            &settings_path,
            &state_path,
            Some(&db_path),
            &pin_sug.id,
            "revert",
            now + 60,
        );
        assert!(
            conflict
                .unwrap_err()
                .contains("revert_conflict_manual_edit")
        );

        let _ = fs::remove_dir_all(&dir);
    }
}
