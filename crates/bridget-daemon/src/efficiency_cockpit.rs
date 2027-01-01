//! Cockpit d'efficacite, de discipline des classes (S / A / B / C), de routage
//! et de burn rate (0 jeton LLM).
//!
//! Principes invariants :
//! - Lecture seule sur `bridget.db` (`SQLITE_OPEN_READ_ONLY` + `busy_timeout(2 s)`),
//!   sans jamais bloquer le WAL du daemon.
//! - Reutilise `convergence_metrics::estimate_tokens_cost_usd` et
//!   `InstanceSettings::classify_model` (zero duplication de grille tarifaire ou de classes).
//! - Pas temporel reglable (`hour` / `day` / `month`) aligne sur le fuseau horaire demande
//!   (`tz_offset_min`), avec marqueurs automatiques des deploiements (`bridget_build_history`).
//! - Calcul de burn rate quota resistant aux oscillations historiques (rebonds A -> B -> A).

use crate::convergence_metrics::estimate_tokens_cost_usd;
use crate::instance_settings::InstanceSettings;
use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EfficiencyStep {
    Hour,
    Day,
    Month,
}

impl EfficiencyStep {
    pub fn from_opt(raw: Option<&str>, window_days: u32) -> Self {
        match raw.map(str::trim).map(str::to_ascii_lowercase).as_deref() {
            Some("hour") | Some("hourly") | Some("horaire") => Self::Hour,
            Some("day") | Some("daily") | Some("quotidien") => Self::Day,
            Some("month") | Some("monthly") | Some("mensuel") => Self::Month,
            _ => {
                if window_days <= 1 {
                    Self::Hour
                } else if window_days <= 30 {
                    Self::Day
                } else {
                    Self::Month
                }
            }
        }
    }

    pub fn unit_suffix(self) -> &'static str {
        match self {
            Self::Hour => "/h",
            Self::Day => "/j",
            Self::Month => "/mois",
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct EfficiencyFilter {
    pub window_days: u32,
    pub step: Option<String>,
    pub machine: Option<String>,
    pub provider: Option<String>,
    pub project: Option<String>,
    pub tz_offset_min: i32,
}

#[derive(Debug, Clone, Serialize)]
pub struct BuildDeployMarker {
    pub build_id: String,
    pub package_version: String,
    pub first_seen_at: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct BucketDiagnostic {
    pub code: String,
    pub severity: String,
    pub label: String,
    pub count: u32,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct PeriodDiagnosticSummary {
    pub code: String,
    pub severity: String,
    pub label: String,
    pub buckets_count: u32,
    pub events_count: u32,
}

#[derive(Debug, Clone, Serialize)]
pub struct EfficiencyBucket {
    pub ts_start: i64,
    pub ts_end: i64,
    pub label: String,
    pub total: u32,
    pub ok: u32,
    pub failed: u32,
    pub cancelled: u32,
    pub running: u32,
    pub yield_pct: Option<f64>,
    pub cls_s: u32,
    pub cls_a: u32,
    pub cls_b: u32,
    pub cls_c: u32,
    pub cls_other: u32,
    pub api_usd: f64,
    pub wasted_usd: f64,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    pub auto_count: u32,
    pub fallback_count: u32,
    pub explicit_count: u32,
    pub signals_count: u32,
    pub builds_deployed: Vec<BuildDeployMarker>,
    pub diagnostics: Vec<BucketDiagnostic>,
}

#[derive(Debug, Clone, Serialize)]
pub struct EfficiencyKpis {
    pub total_tasks: u32,
    pub completed_ok: u32,
    pub failed: u32,
    pub cancelled: u32,
    pub running: u32,
    pub useful_yield_pct: Option<f64>,
    pub throughput_per_step: f64,
    pub throughput_unit: String,
    pub first_pass_pct: Option<f64>,
    pub convergence_steps: u32,
    pub total_api_usd: f64,
    pub wasted_api_usd: f64,
    pub waste_pct: Option<f64>,
    pub total_output_tokens: u64,
    pub total_cache_read_tokens: u64,
    pub class_s_task_pct: f64,
    pub class_s_cost_pct: f64,
    pub fallback_pct: Option<f64>,
    pub autonomy_pct: Option<f64>,
    pub signals_count: u32,
    pub median_duration_secs: Option<u64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ClassBreakdownRow {
    pub class_code: String,
    pub models_label: String,
    pub tasks: u32,
    pub task_share_pct: f64,
    pub ok: u32,
    pub failed: u32,
    pub cancelled: u32,
    pub yield_pct: Option<f64>,
    pub api_usd: f64,
    pub cost_share_pct: f64,
    pub wasted_usd: f64,
    pub fallback_pct: Option<f64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct RoleMatrixRow {
    pub role: String,
    pub role_label: String,
    pub total: u32,
    pub cls_s: u32,
    pub cls_a: u32,
    pub cls_b: u32,
    pub cls_c: u32,
    pub cls_other: u32,
    pub s_share_pct: f64,
    pub yield_pct: Option<f64>,
    pub api_usd: f64,
    pub fallback_pct: Option<f64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct TopSConsumer {
    pub project: String,
    pub role: String,
    pub model: String,
    pub tasks: u32,
    pub yield_pct: Option<f64>,
    pub api_usd: f64,
    pub share_of_s_cost_pct: f64,
}

#[derive(Debug, Clone, Serialize)]
pub struct QuotaBurnRow {
    pub sub_id: String,
    pub engine: String,
    pub account_label: String,
    pub window: String,
    pub current_remaining_pct: f64,
    pub net_burn_pct: f64,
    pub burn_per_hour: f64,
    pub burn_per_day: f64,
    pub estimated_hours_left: Option<f64>,
    pub coverage_hours: f64,
    pub samples_count: u32,
    pub bounce_filtered: u32,
}

#[derive(Debug, Clone, Serialize)]
pub struct DriftAlert {
    pub code: String,
    pub severity: String,
    pub title: String,
    pub detail: String,
    pub action_hint: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct EfficiencyFiltersAvailable {
    pub machines: Vec<String>,
    pub providers: Vec<String>,
    pub projects: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct EfficiencyReport {
    pub coordination: Option<crate::coordination_metrics::Coordination>,
    pub version: u32,
    pub now: i64,
    pub window_days: u32,
    pub effective_window_days: u32,
    pub step: EfficiencyStep,
    pub step_capped_note: Option<String>,
    pub tz_offset_min: i32,
    pub filters_available: EfficiencyFiltersAvailable,
    pub kpis: EfficiencyKpis,
    pub series: Vec<EfficiencyBucket>,
    pub by_class: Vec<ClassBreakdownRow>,
    pub role_class_matrix: Vec<RoleMatrixRow>,
    pub top_s_consumers: Vec<TopSConsumer>,
    pub quota_burn: Vec<QuotaBurnRow>,
    pub quota_coverage_days: Option<f64>,
    pub drift_alerts: Vec<DriftAlert>,
    pub period_diagnostics: Vec<PeriodDiagnosticSummary>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct PolicySimulationRequest {
    #[serde(default = "default_sim_window")]
    pub window_days: u32,
    #[serde(default)]
    pub machine: Option<String>,
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub project: Option<String>,
    #[serde(default = "default_produce_shift")]
    pub produce_s_to_a_pct: u8,
    #[serde(default)]
    pub standalone_s_to_a_pct: u8,
    #[serde(default = "default_verify_shift")]
    pub verify_s_to_a_pct: u8,
    #[serde(default = "default_escalation_pct")]
    pub escalation_to_s_pct: u8,
    #[serde(default = "default_true")]
    pub preverify_a_to_b: bool,
}

fn default_sim_window() -> u32 {
    7
}
fn default_produce_shift() -> u8 {
    80
}
fn default_verify_shift() -> u8 {
    100
}
fn default_escalation_pct() -> u8 {
    20
}
fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize)]
pub struct PolicySimulationResult {
    pub window_days: u32,
    pub total_tasks_analyzed: u32,
    pub baseline_api_usd: f64,
    pub simulated_api_usd: f64,
    pub saved_api_usd: f64,
    pub saved_pct: f64,
    pub baseline_s_task_pct: f64,
    pub simulated_s_task_pct: f64,
    pub migrated_tasks_count: u32,
    pub escalated_back_to_s_count: u32,
    pub observed_a_over_s_ratio: f64,
    pub observed_b_over_a_ratio: f64,
    pub assumptions_note: String,
}

#[derive(Debug, Clone)]
struct TaskRow {
    agent_id: String,
    created_at: i64,
    duration_secs: Option<u64>,
    state: String,
    model: String,
    class_code: String,
    engine: String,
    machine: String,
    project: String,
    role: String,
    aar_mode: String,
    api_usd: f64,
    output_tokens: u64,
    cache_read_tokens: u64,
    failure_category: Option<&'static str>,
}

#[derive(Debug, Deserialize)]
struct RawHistoryLine {
    ts: i64,
    sub_id: String,
    window: String,
    remaining_percent: f64,
}

fn round2(v: f64) -> f64 {
    (v * 100.0).round() / 100.0
}

fn round1(v: f64) -> f64 {
    (v * 10.0).round() / 10.0
}

fn norm_filter(raw: Option<&str>) -> Option<String> {
    let s = raw?.trim();
    if s.is_empty() || s.eq_ignore_ascii_case("all") {
        None
    } else {
        Some(s.to_ascii_lowercase())
    }
}

fn parse_ts_value(v: Option<&Value>) -> i64 {
    let Some(val) = v else {
        return 0;
    };
    if let Some(n) = val.as_i64() {
        return n;
    }
    if let Some(n) = val.as_u64() {
        return n as i64;
    }
    if let Some(s) = val.as_str() {
        if let Ok(n) = s.parse::<i64>() {
            return n;
        }
        // RFC3339 basique YYYY-MM-DDTHH:MM:SSZ
        if let Some(ts) = parse_rfc3339_basic(s) {
            return ts;
        }
    }
    0
}

fn parse_rfc3339_basic(s: &str) -> Option<i64> {
    let b = s.as_bytes();
    if b.len() < 19 || b[4] != b'-' || b[7] != b'-' || (b[10] != b'T' && b[10] != b' ') {
        return None;
    }
    let y: i32 = s[0..4].parse().ok()?;
    let m: u32 = s[5..7].parse().ok()?;
    let d: u32 = s[8..10].parse().ok()?;
    let hh: u32 = s[11..13].parse().ok()?;
    let mm: u32 = s[14..16].parse().ok()?;
    let ss: u32 = s[17..19].parse().ok()?;
    let days = days_from_civil(y, m, d);
    Some(days * 86_400 + i64::from(hh) * 3600 + i64::from(mm) * 60 + i64::from(ss))
}

/// Algorithme de Howard Hinnant : jours depuis 1970-01-01.
fn days_from_civil(y: i32, m: u32, d: u32) -> i64 {
    let y = i64::from(y) - if m <= 2 { 1 } else { 0 };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u64;
    let m = u64::from(m);
    let d = u64::from(d);
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe as i64 - 719_468
}

/// Inverse de Howard Hinnant : (annee, mois 1..12, jour 1..31) depuis jours Unix.
fn civil_from_days(z: i64) -> (i32, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = y + if m <= 2 { 1 } else { 0 };
    (y as i32, m as u32, d as u32)
}

fn month_short_fr(m: u32) -> &'static str {
    match m {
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
        _ => "?",
    }
}

fn local_ymd_hms(ts_utc: i64, tz_offset_min: i32) -> (i32, u32, u32, u32, u32) {
    let local = ts_utc + i64::from(tz_offset_min) * 60;
    let days = local.div_euclid(86_400);
    let rem = local.rem_euclid(86_400);
    let (y, m, d) = civil_from_days(days);
    let hh = (rem / 3600) as u32;
    let mm = ((rem % 3600) / 60) as u32;
    (y, m, d, hh, mm)
}

fn bucket_bounds_for_ts(
    ts_utc: i64,
    step: EfficiencyStep,
    tz_offset_min: i32,
) -> (i64, i64, String) {
    let tz_secs = i64::from(tz_offset_min) * 60;
    let local = ts_utc + tz_secs;
    match step {
        EfficiencyStep::Hour => {
            let start_local = local.div_euclid(3600) * 3600;
            let start_utc = start_local - tz_secs;
            let end_utc = start_utc + 3600;
            let (_y, m, d, hh, _) = local_ymd_hms(start_utc, tz_offset_min);
            (start_utc, end_utc, format!("{d:02}/{m:02} {hh:02}h"))
        }
        EfficiencyStep::Day => {
            let day = local.div_euclid(86_400);
            let start_utc = day * 86_400 - tz_secs;
            let end_utc = start_utc + 86_400;
            let (_y, m, d) = civil_from_days(day);
            (start_utc, end_utc, format!("{d:02} {}", month_short_fr(m)))
        }
        EfficiencyStep::Month => {
            let day = local.div_euclid(86_400);
            let (y, m, _) = civil_from_days(day);
            let start_day = days_from_civil(y, m, 1);
            let (ny, nm) = if m == 12 { (y + 1, 1) } else { (y, m + 1) };
            let end_day = days_from_civil(ny, nm, 1);
            let start_utc = start_day * 86_400 - tz_secs;
            let end_utc = end_day * 86_400 - tz_secs;
            (start_utc, end_utc, format!("{} {y}", month_short_fr(m)))
        }
    }
}

fn build_empty_axis(
    start_ts: i64,
    end_ts: i64,
    step: EfficiencyStep,
    tz_offset_min: i32,
    short_hour_labels: bool,
) -> Vec<EfficiencyBucket> {
    let mut out = Vec::new();
    let (mut cur_start, mut cur_end, mut label) =
        bucket_bounds_for_ts(start_ts, step, tz_offset_min);
    let mut guard = 0usize;
    while cur_start <= end_ts && guard < 1000 {
        guard += 1;
        if short_hour_labels && step == EfficiencyStep::Hour {
            let (_, _, _, hh, _) = local_ymd_hms(cur_start, tz_offset_min);
            label = format!("{hh:02}h");
        }
        out.push(EfficiencyBucket {
            ts_start: cur_start,
            ts_end: cur_end,
            label,
            total: 0,
            ok: 0,
            failed: 0,
            cancelled: 0,
            running: 0,
            yield_pct: None,
            cls_s: 0,
            cls_a: 0,
            cls_b: 0,
            cls_c: 0,
            cls_other: 0,
            api_usd: 0.0,
            wasted_usd: 0.0,
            output_tokens: 0,
            cache_read_tokens: 0,
            auto_count: 0,
            fallback_count: 0,
            explicit_count: 0,
            signals_count: 0,
            builds_deployed: Vec::new(),
            diagnostics: Vec::new(),
        });
        let (ns, ne, nl) = bucket_bounds_for_ts(cur_end, step, tz_offset_min);
        if ns <= cur_start {
            break;
        }
        cur_start = ns;
        cur_end = ne;
        label = nl;
    }
    out
}

fn classify_model_code(settings: &InstanceSettings, model: &str) -> String {
    let trimmed = model.trim();
    if trimmed.is_empty() {
        return "Autre".into();
    }
    let lower = trimmed.to_ascii_lowercase();
    // 1. Correspondance directe dans settings.json (avec et sans suffixe d'effort).
    let mut base = lower.as_str();
    for suf in ["-xhigh", "-high", "-medium", "-low", "-minimal", "-max"] {
        if let Some(stripped) = base.strip_suffix(suf) {
            base = stripped;
            break;
        }
    }
    for (cls, entries) in &settings.classes {
        for entry in entries {
            let em = entry.trim().to_ascii_lowercase();
            if em == lower || em == base || (!em.is_empty() && lower.starts_with(&em)) {
                return cls.as_str().to_string();
            }
        }
    }
    // 2. Heuristique famille de secours (modeles historiques ou renommes).
    if lower.contains("opus")
        || lower.contains("fable")
        || lower.contains("neon")
        || lower.contains("astra")
    {
        return "S".into();
    }
    if lower.contains("sonnet")
        || lower.contains("carbon")
        || lower.contains("gpt-6.2-sol")
        || lower.contains("gpt-5.4")
        || lower.contains("gpt-5.3")
    {
        return "A".into();
    }
    if lower.contains("glm")
        || lower.contains("composer")
        || lower.contains("gpt-6.1")
        || lower == "auto"
    {
        return "B".into();
    }
    if lower.contains("haiku")
        || lower.contains("luna")
        || lower.contains("hydrogen")
        || lower.contains("flash")
        || lower.contains("mini")
    {
        return "C".into();
    }
    "Autre".into()
}

fn detect_engine(raw_engine: &str, canonical: &str, model: &str) -> String {
    let hay = format!(
        "{} {} {}",
        raw_engine.to_ascii_lowercase(),
        canonical.to_ascii_lowercase(),
        model.to_ascii_lowercase()
    );
    for e in ["glm", "cursor", "antigravity", "codex", "claude", "gemini"] {
        if hay.contains(e) {
            return e.into();
        }
    }
    if raw_engine.trim().is_empty() {
        "autre".into()
    } else {
        raw_engine.trim().to_ascii_lowercase()
    }
}

fn detect_machine(rp_machine: &str, attr_machine: &str, canonical: &str) -> String {
    if !rp_machine.trim().is_empty() {
        return rp_machine.trim().to_string();
    }
    if !attr_machine.trim().is_empty() {
        return attr_machine.trim().to_string();
    }
    let lower = canonical.to_ascii_lowercase();
    for m in ["cartae", "ksstore", "monordinateur", "macbook-m1", "ines"] {
        if lower.contains(m) {
            return m.into();
        }
    }
    "inconnu".into()
}

/// Identifiant `auto-<hex>` d'une copie préparée par Bridget sur une autre machine.
fn prepared_copy_id(path: &str) -> Option<&str> {
    let rest = &path[path.find("/bridget-projects/auto-")? + "/bridget-projects/".len()..];
    Some(rest.split('/').next().unwrap_or(rest))
}

/// Copie préparée -> dossier source, appris des tâches dont la demande vient du poste source.
fn prepared_copy_sources(conn: &Connection) -> HashMap<String, String> {
    let mut out = HashMap::new();
    if let Ok(mut stmt) = conn.prepare(
        "SELECT json_extract(payload,'$.cwd'), json_extract(payload,'$.request.cwd') FROM native_delegations
         WHERE json_extract(payload,'$.cwd') LIKE '%/bridget-projects/auto-%'",
    ) && let Ok(rows) = stmt.query_map([], |r| Ok((sql_text(r, 0), sql_text(r, 1))))
    {
        for (task_cwd, source_cwd) in rows.flatten() {
            if prepared_copy_id(&source_cwd).is_none()
                && let Some(id) = prepared_copy_id(&task_cwd)
            {
                out.entry(id.to_owned()).or_insert(source_cwd);
            }
        }
    }
    out
}

/// Nom de dossier générique d'une copie préparée : jamais un nom de projet.
fn generic_project_name(name: &str) -> bool {
    matches!(name, "10.Scripts" | "repository" | "mirror" | "attachments")
}

fn detect_project(attr_project: &str, cwd: &str, req_id: &str) -> String {
    let ap = attr_project.trim();
    if !ap.is_empty()
        && !generic_project_name(normalize_project_slug(ap).as_str())
        && ap != "10.Scripts"
    {
        return normalize_project_slug(ap);
    }
    // Une copie préparée (…/bridget-projects/auto-…) contient « bridget » sans l'être.
    let named_cwd = if prepared_copy_id(cwd).is_some() {
        ""
    } else {
        cwd
    };
    let hay = format!(
        "{} {}",
        named_cwd.to_ascii_lowercase(),
        req_id.to_ascii_lowercase()
    );
    for (needle, slug) in [
        ("parix", "parix"),
        ("bridget", "bridget"),
        ("revue", "revue"),
        ("modules", "modules-prives"),
        ("roadmap", "kairn"),
        ("kairn", "kairn"),
        ("wildwake", "wildwake"),
    ] {
        if hay.contains(needle) {
            return slug.into();
        }
    }
    if !ap.is_empty() && !generic_project_name(normalize_project_slug(ap).as_str()) {
        return normalize_project_slug(ap);
    }
    if !cwd.trim().is_empty() && prepared_copy_id(cwd).is_none() {
        let base = Path::new(cwd.trim())
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("autre");
        return normalize_project_slug(base);
    }
    "autre".into()
}

pub(crate) fn normalize_project_slug(raw: &str) -> String {
    let trimmed = raw
        .trim()
        .trim_end_matches('/')
        .trim_end_matches(".git")
        .trim_end_matches('/');
    let last = trimmed.rsplit('/').next().unwrap_or(trimmed);
    // Enleve un prefixe numerique type "73.parix" -> "parix"
    let clean = match last.split_once('.') {
        Some((p, rest))
            if !p.is_empty() && p.chars().all(|c| c.is_ascii_digit()) && !rest.is_empty() =>
        {
            rest
        }
        _ => last,
    };
    if clean.is_empty() {
        "autre".into()
    } else {
        clean.to_ascii_lowercase()
    }
}

fn detect_role(req_id: &str, has_graph: bool) -> String {
    if req_id.contains(":preverify") {
        "pre_verify".into()
    } else if req_id.contains(":verify") {
        "verify".into()
    } else if req_id.contains(":produce") {
        "produce".into()
    } else if has_graph {
        "graphe_autre".into()
    } else {
        "standalone".into()
    }
}

fn role_label_fr(role: &str) -> &'static str {
    match role {
        "produce" => "Producteur (graphe)",
        "verify" => "Vérificateur",
        "pre_verify" => "Pré-vérificateur",
        "standalone" => "Délégation autonome",
        "graphe_autre" => "Autre étape de graphe",
        _ => "Autre",
    }
}

fn classify_failure_category(p: &Value, state: &str) -> Option<&'static str> {
    if !matches!(state, "failed" | "timeout" | "timed_out" | "cancelled") {
        return None;
    }
    if matches!(state, "timeout" | "timed_out") {
        return Some("timeout");
    }
    let mut text = String::new();
    for key in [
        "failure_reason",
        "error",
        "error_code",
        "failure_code",
        "cancel_reason",
    ] {
        if let Some(v) = p.get(key) {
            if let Some(s) = v.as_str() {
                text.push(' ');
                text.push_str(s);
            } else if !v.is_null() {
                text.push(' ');
                text.push_str(&v.to_string());
            }
        }
    }
    let low = text.to_ascii_lowercase();
    if low.contains("usage_limit")
        || low.contains("quota")
        || low.contains("rate_limit")
        || low.contains("oauth_session_expired")
    {
        return Some("quota");
    }
    if low.contains("acp_permission_denied") {
        return Some("acp");
    }
    if low.contains("workerunavailable")
        || low.contains("origin_worker_unavailable")
        || low.contains("origin_binding_unavailable")
        || low.contains("origin_proof_unavailable")
    {
        return Some("worker");
    }
    if low.contains("timeout") || low.contains("échéance") || low.contains("echeance") {
        return Some("timeout");
    }
    if low.contains("model_not_accepted") || low.contains("remote_start_failed") {
        return Some("model");
    }
    if low.contains("api_error") {
        return Some("api_error");
    }
    None
}

fn open_db_readonly(db_path: &Path) -> Option<Connection> {
    if !db_path.exists() {
        return None;
    }
    let conn = Connection::open_with_flags(
        db_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .ok()?;
    let _ = conn.busy_timeout(Duration::from_secs(2));
    Some(conn)
}

fn sql_text(row: &rusqlite::Row<'_>, idx: usize) -> String {
    if let Ok(s) = row.get::<_, String>(idx) {
        return s;
    }
    if let Ok(b) = row.get::<_, Vec<u8>>(idx) {
        return String::from_utf8_lossy(&b).into_owned();
    }
    String::new()
}

fn load_tasks_and_usage(
    conn: &Connection,
    settings: &InstanceSettings,
    start_ts: i64,
) -> (Vec<TaskRow>, HashMap<String, (f64, u64, u64)>) {
    // 1. Admissions (mode: automatic / fallback / explicit)
    // Distingue le routage deterministe normal sur le premier candidat (`mode=fallback`,
    // `candidate_id=c001`, `reason=""`) d'un vrai repli vers un candidat secondaire (`c002+`)
    // ou motive par un motif d'echec/indisponibilite.
    let mut aar_mode_by_task: HashMap<String, String> = HashMap::new();
    if let Ok(mut stmt) = conn.prepare(
        "SELECT task_id, mode, candidate_id, reason FROM auto_admission_receipts WHERE created_at >= ?1 AND task_id IS NOT NULL",
    ) {
        if let Ok(rows) = stmt.query_map([start_ts], |r| {
            Ok((
                sql_text(r, 0),
                sql_text(r, 1),
                sql_text(r, 2),
                sql_text(r, 3),
            ))
        }) {
            for (tid, mode, cand, reason) in rows.flatten() {
                if tid.is_empty() || mode.is_empty() {
                    continue;
                }
                let normalized = if mode == "fallback"
                    && cand.trim() == "c001"
                    && reason.trim().is_empty()
                {
                    "automatic".to_string()
                } else {
                    mode
                };
                aar_mode_by_task.insert(tid, normalized);
            }
        }
    } else if let Ok(mut stmt) = conn.prepare(
        "SELECT task_id, mode FROM auto_admission_receipts WHERE created_at >= ?1 AND task_id IS NOT NULL",
    )
        && let Ok(rows) = stmt.query_map([start_ts], |r| Ok((sql_text(r, 0), sql_text(r, 1)))) {
            for r in rows.flatten() {
                if !r.0.is_empty() && !r.1.is_empty() {
                    aar_mode_by_task.insert(r.0, r.1);
                }
            }
        }

    // 2. Attribution (project, machine, graph_id, agent_id)
    let mut attr_by_task: HashMap<String, (String, String, bool, String)> = HashMap::new();
    let mut task_by_agent: HashMap<String, String> = HashMap::new();
    if let Ok(mut stmt) =
        conn.prepare("SELECT task_id, project, machine, graph_id, agent_id FROM usage_attribution")
        && let Ok(rows) = stmt.query_map([], |r| {
            Ok((
                sql_text(r, 0),
                sql_text(r, 1),
                sql_text(r, 2),
                sql_text(r, 3),
                sql_text(r, 4),
            ))
        })
    {
        for (tid, proj, mach, gid, aid) in rows.flatten() {
            if !tid.is_empty() {
                if !aid.is_empty() {
                    task_by_agent.insert(aid.clone(), tid.clone());
                }
                attr_by_task.insert(tid, (proj, mach, !gid.is_empty(), aid));
            }
        }
    }

    // 3. Usage samples (tokens & cout API equivalent par agent_id dans la fenetre)
    let mut usage_by_agent: HashMap<String, (f64, u64, u64)> = HashMap::new();
    if let Ok(mut stmt) = conn.prepare(
        "SELECT agent, input_tokens, output_tokens, cache_creation_input_tokens, cache_read_input_tokens, model
         FROM usage_samples WHERE observed_at >= ?1",
    )
        && let Ok(rows) = stmt.query_map([start_ts], |r| {
            Ok((
                sql_text(r, 0),
                r.get::<_, i64>(1).unwrap_or(0).max(0) as u64,
                r.get::<_, i64>(2).unwrap_or(0).max(0) as u64,
                r.get::<_, i64>(3).unwrap_or(0).max(0) as u64,
                r.get::<_, i64>(4).unwrap_or(0).max(0) as u64,
                sql_text(r, 5),
            ))
        }) {
            for (agent, inp, out, cw, cr, model) in rows.flatten() {
                let usd = estimate_tokens_cost_usd(&model, inp, out, cw, cr);
                let entry = usage_by_agent.entry(agent).or_insert((0.0, 0, 0));
                entry.0 += usd;
                entry.1 = entry.1.saturating_add(out);
                entry.2 = entry.2.saturating_add(cr);
            }
        }

    // 4. Native delegations
    let copy_sources = prepared_copy_sources(conn);
    let mut tasks = Vec::new();
    if let Ok(mut stmt) =
        conn.prepare("SELECT task_id, request_id, canonical, payload FROM native_delegations")
        && let Ok(rows) = stmt.query_map([], |r| {
            Ok((
                sql_text(r, 0),
                sql_text(r, 1),
                sql_text(r, 2),
                sql_text(r, 3),
            ))
        })
    {
        for (tid, req_id, canonical, payload_s) in rows.flatten() {
            let Ok(p) = serde_json::from_str::<Value>(&payload_s) else {
                continue;
            };
            let cts = {
                let c = parse_ts_value(p.get("created_at"));
                if c > 0 {
                    c
                } else {
                    parse_ts_value(p.get("started_at"))
                }
            };
            if cts < start_ts {
                continue;
            }
            let uts = parse_ts_value(p.get("updated_at"));
            let state = p
                .get("state")
                .or_else(|| p.get("status"))
                .and_then(Value::as_str)
                .unwrap_or("unknown")
                .to_string();
            let duration_secs = if state == "result_available" && uts > cts {
                Some((uts - cts) as u64)
            } else {
                None
            };
            let model = p
                .get("model")
                .or_else(|| p.get("request").and_then(|r| r.get("model")))
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let raw_engine = p
                .get("engine")
                .or_else(|| p.get("agent_type"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let engine = detect_engine(raw_engine, &canonical, &model);
            let rp_machine = p
                .get("remote_placement")
                .and_then(|rp| {
                    rp.get("machine_id")
                        .or_else(|| rp.get("target_machine"))
                        .and_then(Value::as_str)
                })
                .unwrap_or("");
            let attr = attr_by_task.get(&tid);
            let attr_proj = attr.map(|a| a.0.as_str()).unwrap_or("");
            let attr_mach = attr.map(|a| a.1.as_str()).unwrap_or("");
            let has_graph = attr.map(|a| a.2).unwrap_or(false);
            let attr_agent = attr.map(|a| a.3.as_str()).unwrap_or("");
            let cwd = p
                .get("cwd")
                .or_else(|| p.get("workspace").and_then(|w| w.get("cwd")))
                .and_then(Value::as_str)
                .unwrap_or("");
            // Le dossier de la demande, sur la machine du parent, nomme le vrai projet ;
            // une copie préparée est ramenée à son dossier source connu.
            let request_cwd = p
                .get("request")
                .and_then(|r| r.get("cwd"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let mut source_cwd = if request_cwd.is_empty() {
                cwd
            } else {
                request_cwd
            };
            if let Some(known) = prepared_copy_id(source_cwd).and_then(|id| copy_sources.get(id)) {
                source_cwd = known.as_str();
            }
            let machine = detect_machine(rp_machine, attr_mach, &canonical);
            let project = detect_project(attr_proj, source_cwd, &req_id);
            let role = detect_role(&req_id, has_graph);
            let class_code = classify_model_code(settings, &model);
            let aar_mode = aar_mode_by_task
                .get(&tid)
                .cloned()
                .unwrap_or_else(|| "direct".into());
            let agent_id = p
                .get("child_agent")
                .or_else(|| p.get("agent_id"))
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .unwrap_or(attr_agent)
                .to_string();
            let (api_usd, output_tokens, cache_read_tokens) = usage_by_agent
                .get(&agent_id)
                .copied()
                .unwrap_or((0.0, 0, 0));
            let failure_category = classify_failure_category(&p, &state);

            tasks.push(TaskRow {
                agent_id,
                created_at: cts,
                duration_secs,
                state,
                model,
                class_code,
                engine,
                machine,
                project,
                role,
                aar_mode,
                api_usd,
                output_tokens,
                cache_read_tokens,
                failure_category,
            });
        }
    }

    // Garder usage_by_agent pour compter aussi les echantillons hors-delegation (ex. sessions directes)
    let _ = task_by_agent;
    (tasks, usage_by_agent)
}

fn load_quota_history_points(
    conn: Option<&Connection>,
    history_jsonl_path: Option<&Path>,
    start_ts: i64,
    now: i64,
) -> Vec<(String, String, i64, f64)> {
    // Deduplique par (sub_id, window, ts) entre SQLite et JSONL
    let mut map: BTreeMap<(String, String, i64), f64> = BTreeMap::new();
    if let Some(c) = conn
        && let Ok(mut stmt) = c.prepare(
            "SELECT sub_id, window, ts, remaining_percent
             FROM usage_quota_history
             WHERE ts >= ?1 AND ts <= ?2",
        )
        && let Ok(rows) = stmt.query_map([start_ts, now + 60], |r| {
            Ok((
                sql_text(r, 0),
                sql_text(r, 1),
                r.get::<_, i64>(2).unwrap_or(0),
                r.get::<_, f64>(3).unwrap_or(0.0),
            ))
        })
    {
        for (sub, win, ts, rem) in rows.flatten() {
            map.insert((sub, win, ts), rem);
        }
    }
    if let Some(path) = history_jsonl_path
        && let Ok(raw) = fs::read_to_string(path)
    {
        for line in raw.lines() {
            if let Ok(pt) = serde_json::from_str::<RawHistoryLine>(line)
                && pt.ts >= start_ts
                && pt.ts <= now + 60
            {
                map.entry((pt.sub_id, pt.window, pt.ts))
                    .or_insert(pt.remaining_percent);
            }
        }
    }
    map.into_iter()
        .map(|((s, w, ts), rem)| (s, w, ts, rem))
        .collect()
}

/// Calcule le burn rate net par (sub_id, window) en filtrant les oscillations
/// artificielles A -> B -> A dans un intervalle court (<= 600 s).
fn compute_quota_burn_rows(
    points: &[(String, String, i64, f64)],
    provider_filter: Option<&str>,
) -> (Vec<QuotaBurnRow>, Option<f64>) {
    let mut by_series: BTreeMap<(String, String), Vec<(i64, f64)>> = BTreeMap::new();
    let mut global_min_ts: Option<i64> = None;
    let mut global_max_ts: Option<i64> = None;

    for (sub_id, window, ts, rem) in points {
        // Ignorer les fenetres "unknown" sans identite claire
        if window == "unknown" {
            continue;
        }
        global_min_ts = Some(global_min_ts.map_or(*ts, |m| m.min(*ts)));
        global_max_ts = Some(global_max_ts.map_or(*ts, |m| m.max(*ts)));
        by_series
            .entry((sub_id.clone(), window.clone()))
            .or_default()
            .push((*ts, *rem));
    }

    let coverage_days = match (global_min_ts, global_max_ts) {
        (Some(mn), Some(mx)) if mx > mn => Some(round2((mx - mn) as f64 / 86_400.0)),
        _ => None,
    };

    let mut rows = Vec::new();
    for ((sub_id, window), mut pts) in by_series {
        let engine = sub_id
            .split(':')
            .next()
            .unwrap_or("autre")
            .to_ascii_lowercase();
        if let Some(pf) = provider_filter
            && engine != pf
        {
            continue;
        }
        // Ne garder que les comptes nommes canoniques (`*:account:*`) s'ils existent
        if !sub_id.contains(":account:") {
            continue;
        }
        pts.sort_by_key(|p| p.0);
        if pts.len() < 2 {
            continue;
        }

        // Passe anti-oscillation :
        // 1) Eliminer les rebonds isoles A -> B -> A en <= 600 s.
        // 2) Detecter et aplatir les sequences ping-pong repetees (ex. 0, 32, 0, 32, 0, 32 en <= 900 s)
        //    sans JAMAIS confondre un vrai reset de cycle (ex. 15 % -> 100 % suivi d'une decroissance normale).
        let mut clean: Vec<(i64, f64)> = Vec::with_capacity(pts.len());
        let mut bounce_filtered: u32 = 0;
        let mut i = 0usize;
        while i < pts.len() {
            // Detecter un run alternant A, B, A, B... (au moins 3 points alternes rapproches)
            if i + 2 < pts.len() {
                let (t0, r0) = pts[i];
                let (_t1, r1) = pts[i + 1];
                let (t2, r2) = pts[i + 2];
                if (t2 - t0) <= 900 && (r0 - r2).abs() <= 1.0 && (r1 - r0).abs() >= 5.0 {
                    // Avancer tant que la serie alterne entre r0 et r1 en intervalles courts
                    let mut j = i + 2;
                    while j + 1 < pts.len() {
                        let (tn, rn) = pts[j + 1];
                        let (tp, _) = pts[j];
                        let expected = if (j + 1 - i).is_multiple_of(2) {
                            r0
                        } else {
                            r1
                        };
                        if (tn - tp) <= 600 && (rn - expected).abs() <= 1.0 {
                            j += 1;
                        } else {
                            break;
                        }
                    }
                    // Garder la borne basse deterministe sur debut et fin du run ping-pong
                    let low = r0.min(r1);
                    clean.push((pts[i].0, low));
                    if j > i {
                        clean.push((pts[j].0, low));
                    }
                    bounce_filtered = bounce_filtered.saturating_add((j - i) as u32);
                    i = j + 1;
                    continue;
                }
            }
            clean.push(pts[i]);
            i += 1;
        }
        if clean.len() < 2 {
            continue;
        }

        // Somme des baisses reelles sur chaque segment entre resets normaux :
        // une remontee (ex. 15 % -> 100 % lors d'un reset 5 h ou 7 j) demarre simplement un nouveau segment
        // et n'est PAS comptee comme oscillation.
        let span_secs = (clean.last().unwrap().0 - clean.first().unwrap().0).max(60) as f64;
        let span_hours = span_secs / 3600.0;
        let cur_rem = clean.last().unwrap().1;

        let mut net_burn = 0.0;
        for pair in clean.windows(2) {
            let (_t0, r0) = pair[0];
            let (_t1, r1) = pair[1];
            let d = r0 - r1;
            if d > 0.0 && d < 95.0 {
                net_burn += d;
            }
        }

        let burn_per_hour = net_burn / span_hours;
        let burn_per_day = burn_per_hour * 24.0;
        let estimated_hours_left = if burn_per_hour > 0.05 && cur_rem > 0.0 {
            Some(round1(cur_rem / burn_per_hour))
        } else {
            None
        };

        let account_label = sub_id
            .split(":account:")
            .nth(1)
            .unwrap_or(&sub_id)
            .to_string();

        rows.push(QuotaBurnRow {
            sub_id,
            engine,
            account_label,
            window,
            current_remaining_pct: round1(cur_rem),
            net_burn_pct: round1(net_burn),
            burn_per_hour: round2(burn_per_hour),
            burn_per_day: round1(burn_per_day),
            estimated_hours_left,
            coverage_hours: round1(span_hours),
            samples_count: clean.len() as u32,
            bounce_filtered,
        });
    }

    rows.sort_by(|a, b| {
        b.burn_per_hour
            .total_cmp(&a.burn_per_hour)
            .then_with(|| a.engine.cmp(&b.engine))
            .then_with(|| a.account_label.cmp(&b.account_label))
    });
    (rows, coverage_days)
}

pub fn compute_efficiency_report(
    db_path: Option<&Path>,
    history_jsonl_path: Option<&Path>,
    settings: &InstanceSettings,
    filter: &EfficiencyFilter,
    now: i64,
) -> EfficiencyReport {
    let window_days = filter.window_days.clamp(1, 365);
    let step = EfficiencyStep::from_opt(filter.step.as_deref(), window_days);
    // Borne de lisibilite pour le pas horaire sur tres longue fenetre (<= 14 jours = 336 barres)
    let (effective_window_days, step_capped_note) = if step == EfficiencyStep::Hour
        && window_days > 14
    {
        (
            14,
            Some(format!(
                "Pas horaire borné aux 14 derniers jours (sur la fenêtre demandée de {window_days} j) pour garder le graphique fluide."
            )),
        )
    } else {
        (window_days, None)
    };
    let tz_offset_min = filter.tz_offset_min.clamp(-720, 840);
    let start_ts = now - i64::from(effective_window_days) * 86_400;

    let f_machine = norm_filter(filter.machine.as_deref());
    let f_provider = norm_filter(filter.provider.as_deref());
    let f_project = norm_filter(filter.project.as_deref());

    let conn = db_path.and_then(open_db_readonly);

    let (all_tasks, _usage_by_agent) = match conn.as_ref() {
        Some(c) => load_tasks_and_usage(c, settings, start_ts),
        None => (Vec::new(), HashMap::new()),
    };

    // Options de filtres disponibles sur la fenetre
    let mut machines_set = BTreeSet::new();
    let mut providers_set = BTreeSet::new();
    let mut projects_set = BTreeSet::new();
    for t in &all_tasks {
        if !t.machine.is_empty() {
            machines_set.insert(t.machine.clone());
        }
        if !t.engine.is_empty() {
            providers_set.insert(t.engine.clone());
        }
        if !t.project.is_empty() {
            projects_set.insert(t.project.clone());
        }
    }

    let filtered: Vec<&TaskRow> = all_tasks
        .iter()
        .filter(|t| {
            if let Some(m) = f_machine.as_deref()
                && t.machine.to_ascii_lowercase() != m
            {
                return false;
            }
            if let Some(p) = f_provider.as_deref()
                && t.engine.to_ascii_lowercase() != p
            {
                return false;
            }
            if let Some(pr) = f_project.as_deref()
                && t.project.to_ascii_lowercase() != pr
            {
                return false;
            }
            true
        })
        .collect();

    // Construire l'axe temporel complet au pas choisi
    let short_hour_labels = effective_window_days <= 1;
    let mut series = build_empty_axis(start_ts, now, step, tz_offset_min, short_hour_labels);

    let find_bucket_idx = |series: &[EfficiencyBucket], ts: i64| -> Option<usize> {
        series
            .binary_search_by(|b| {
                if ts < b.ts_start {
                    std::cmp::Ordering::Greater
                } else if ts >= b.ts_end {
                    std::cmp::Ordering::Less
                } else {
                    std::cmp::Ordering::Equal
                }
            })
            .ok()
    };

    // Injecter les deploiements de builds (bridget_build_history)
    if let Some(c) = conn.as_ref()
        && let Ok(mut stmt) = c.prepare(
            "SELECT build_id, package_version, first_seen_at
             FROM bridget_build_history
             WHERE first_seen_at >= ?1 AND first_seen_at <= ?2
             ORDER BY first_seen_at ASC",
        )
        && let Ok(rows) = stmt.query_map([start_ts, now], |r| {
            Ok(BuildDeployMarker {
                build_id: sql_text(r, 0),
                package_version: sql_text(r, 1),
                first_seen_at: r.get::<_, i64>(2).unwrap_or(0),
            })
        })
    {
        for m in rows.flatten() {
            if let Some(idx) = find_bucket_idx(&series, m.first_seen_at)
                && !series[idx]
                    .builds_deployed
                    .iter()
                    .any(|x| x.build_id == m.build_id)
            {
                series[idx].builds_deployed.push(m);
            }
        }
    }

    // Injecter les signalements (ledger)
    let mut total_signals: u32 = 0;
    if let Some(c) = conn.as_ref()
        && let Ok(mut stmt) = c.prepare("SELECT ts, body FROM ledger WHERE ts >= ?1 AND ts <= ?2")
        && let Ok(rows) = stmt.query_map([start_ts, now], |r| {
            Ok((r.get::<_, i64>(0).unwrap_or(0), sql_text(r, 1)))
        })
    {
        for (ts, body) in rows.flatten() {
            let low = body.to_ascii_lowercase();
            if low.contains("signalement") && (low.contains("bridget") || low.contains("incident"))
            {
                total_signals = total_signals.saturating_add(1);
                if let Some(idx) = find_bucket_idx(&series, ts) {
                    series[idx].signals_count = series[idx].signals_count.saturating_add(1);
                }
            }
        }
    }

    // Mesure premier coup depuis convergence_metrics_raw
    let mut conv_steps: u32 = 0;
    let mut conv_first_pass: u32 = 0;
    if let Some(c) = conn.as_ref()
        && let Ok(mut stmt) = c.prepare(
            "SELECT project, outcome, iterations_used FROM convergence_metrics_raw WHERE finished_at >= ?1",
        )
            && let Ok(rows) = stmt.query_map([start_ts], |r| {
                Ok((
                    sql_text(r, 0),
                    sql_text(r, 1),
                    r.get::<_, i64>(2).unwrap_or(0),
                ))
            }) {
                for (proj, outcome, iters) in rows.flatten() {
                    if let Some(pr) = f_project.as_deref()
                        && normalize_project_slug(&proj) != pr {
                            continue;
                        }
                    conv_steps = conv_steps.saturating_add(1);
                    if outcome == "approved" && iters <= 1 {
                        conv_first_pass = conv_first_pass.saturating_add(1);
                    }
                }
            }

    // Agregats globaux, par classe, par role et top depensiers S
    let mut ok_tot = 0u32;
    let mut fail_tot = 0u32;
    let mut canc_tot = 0u32;
    let mut run_tot = 0u32;
    let mut auto_tot = 0u32;
    let mut fallback_tot = 0u32;
    let mut explicit_tot = 0u32;
    let mut total_api_usd = 0.0;
    let mut wasted_api_usd = 0.0;
    let mut total_out_tok = 0u64;
    let mut total_cr_tok = 0u64;
    let mut durations: Vec<u64> = Vec::new();

    // (tasks, ok, fail, canc, api_usd, wasted_usd, fallback, aar_total)
    let mut cls_agg: BTreeMap<String, (u32, u32, u32, u32, f64, f64, u32, u32)> = BTreeMap::new();
    // (total, s, a, b, c, other, ok, fail, canc, api_usd, fallback, aar_total)
    let mut role_agg: BTreeMap<
        String,
        (u32, u32, u32, u32, u32, u32, u32, u32, u32, f64, u32, u32),
    > = BTreeMap::new();
    // (project, role, model) -> (tasks, ok, term, api_usd)
    let mut s_consumers: BTreeMap<(String, String, String), (u32, u32, u32, f64)> = BTreeMap::new();
    let mut bucket_fail_cats: Vec<HashMap<&'static str, u32>> = vec![HashMap::new(); series.len()];

    for t in &filtered {
        let is_ok = t.state == "result_available";
        let is_fail = matches!(t.state.as_str(), "failed" | "timeout" | "timed_out");
        let is_canc = t.state == "cancelled";
        let is_wasted = is_fail || is_canc;
        let wasted = if is_wasted { t.api_usd } else { 0.0 };

        if is_ok {
            ok_tot += 1;
            if let Some(d) = t.duration_secs {
                durations.push(d);
            }
        } else if is_fail {
            fail_tot += 1;
        } else if is_canc {
            canc_tot += 1;
        } else {
            run_tot += 1;
        }

        let is_auto = t.aar_mode == "automatic";
        let is_fb = t.aar_mode == "fallback";
        let is_exp = t.aar_mode == "explicit";
        if is_auto {
            auto_tot += 1;
        } else if is_fb {
            fallback_tot += 1;
        } else if is_exp {
            explicit_tot += 1;
        }

        total_api_usd += t.api_usd;
        wasted_api_usd += wasted;
        total_out_tok = total_out_tok.saturating_add(t.output_tokens);
        total_cr_tok = total_cr_tok.saturating_add(t.cache_read_tokens);

        if let Some(idx) = find_bucket_idx(&series, t.created_at) {
            let b = &mut series[idx];
            b.total += 1;
            if is_ok {
                b.ok += 1;
            } else if is_fail {
                b.failed += 1;
            } else if is_canc {
                b.cancelled += 1;
            } else {
                b.running += 1;
            }
            match t.class_code.as_str() {
                "S" => b.cls_s += 1,
                "A" => b.cls_a += 1,
                "B" => b.cls_b += 1,
                "C" => b.cls_c += 1,
                _ => b.cls_other += 1,
            }
            b.api_usd += t.api_usd;
            b.wasted_usd += wasted;
            b.output_tokens = b.output_tokens.saturating_add(t.output_tokens);
            b.cache_read_tokens = b.cache_read_tokens.saturating_add(t.cache_read_tokens);
            if is_auto {
                b.auto_count += 1;
            } else if is_fb {
                b.fallback_count += 1;
            } else if is_exp {
                b.explicit_count += 1;
            }
            if let Some(cat) = t.failure_category {
                *bucket_fail_cats[idx].entry(cat).or_insert(0) += 1;
            }
        }

        let ca = cls_agg
            .entry(t.class_code.clone())
            .or_insert((0, 0, 0, 0, 0.0, 0.0, 0, 0));
        ca.0 += 1;
        if is_ok {
            ca.1 += 1;
        } else if is_fail {
            ca.2 += 1;
        } else if is_canc {
            ca.3 += 1;
        }
        ca.4 += t.api_usd;
        ca.5 += wasted;
        if is_auto || is_fb || is_exp {
            ca.7 += 1;
            if is_fb {
                ca.6 += 1;
            }
        }

        let ra = role_agg
            .entry(t.role.clone())
            .or_insert((0, 0, 0, 0, 0, 0, 0, 0, 0, 0.0, 0, 0));
        ra.0 += 1;
        match t.class_code.as_str() {
            "S" => ra.1 += 1,
            "A" => ra.2 += 1,
            "B" => ra.3 += 1,
            "C" => ra.4 += 1,
            _ => ra.5 += 1,
        }
        if is_ok {
            ra.6 += 1;
        } else if is_fail {
            ra.7 += 1;
        } else if is_canc {
            ra.8 += 1;
        }
        ra.9 += t.api_usd;
        if is_auto || is_fb || is_exp {
            ra.11 += 1;
            if is_fb {
                ra.10 += 1;
            }
        }

        if t.class_code == "S" {
            let sc = s_consumers
                .entry((t.project.clone(), t.role.clone(), t.model.clone()))
                .or_insert((0, 0, 0, 0.0));
            sc.0 += 1;
            if is_ok {
                sc.1 += 1;
            }
            if is_ok || is_fail || is_canc {
                sc.2 += 1;
            }
            sc.3 += t.api_usd;
        }
    }

    // Finaliser arrondis, yield_pct et diagnostics algorithmiques par creneau (0 jeton LLM)
    let mut period_diag_map: HashMap<String, PeriodDiagnosticSummary> = HashMap::new();
    let push_diag = |b: &mut EfficiencyBucket,
                     pm: &mut HashMap<String, PeriodDiagnosticSummary>,
                     code: &str,
                     severity: &str,
                     label: &str,
                     count: u32,
                     detail: String| {
        b.diagnostics.push(BucketDiagnostic {
            code: code.into(),
            severity: severity.into(),
            label: label.into(),
            count,
            detail,
        });
        let entry = pm
            .entry(code.into())
            .or_insert_with(|| PeriodDiagnosticSummary {
                code: code.into(),
                severity: severity.into(),
                label: label.into(),
                buckets_count: 0,
                events_count: 0,
            });
        entry.buckets_count += 1;
        entry.events_count += count;
    };
    for (idx, b) in series.iter_mut().enumerate() {
        let term = b.ok + b.failed + b.cancelled;
        b.yield_pct = if term > 0 {
            Some(round1(100.0 * f64::from(b.ok) / f64::from(term)))
        } else {
            None
        };
        b.api_usd = round2(b.api_usd);
        b.wasted_usd = round2(b.wasted_usd);

        let cats = &bucket_fail_cats[idx];
        if let Some(&cnt) = cats.get("quota") {
            let pl = if cnt > 1 {
                "tâches bloquées"
            } else {
                "tâche bloquée"
            };
            push_diag(
                b,
                &mut period_diag_map,
                "quota",
                "bad",
                "Fin d'abonnement / quota",
                cnt,
                format!("{cnt} {pl} sur limite d'abonnement ou session expirée"),
            );
        }
        if let Some(&cnt) = cats.get("acp") {
            push_diag(
                b,
                &mut period_diag_map,
                "acp",
                "bad",
                "Droits ACP refusés",
                cnt,
                format!("{cnt} refus de lecture outil sur adaptateur ACP"),
            );
        }
        if let Some(&cnt) = cats.get("model") {
            let pl = if cnt > 1 {
                "démarrages refusés"
            } else {
                "démarrage refusé"
            };
            push_diag(
                b,
                &mut period_diag_map,
                "model",
                "bad",
                "Démarrage / modèle refusé",
                cnt,
                format!("{cnt} {pl} (modèle non accepté ou échec d'ouverture)"),
            );
        }
        if let Some(&cnt) = cats.get("api_error") {
            let pl = if cnt > 1 { "erreurs" } else { "erreur" };
            push_diag(
                b,
                &mut period_diag_map,
                "api_error",
                "bad",
                "Erreur API fournisseur",
                cnt,
                format!("{cnt} {pl} API fournisseur"),
            );
        }
        if let Some(&cnt) = cats.get("worker") {
            let pl = if cnt > 1 {
                "tâches touchées"
            } else {
                "tâche touchée"
            };
            push_diag(
                b,
                &mut period_diag_map,
                "worker",
                "warn",
                "Coupure worker / lien",
                cnt,
                format!("{cnt} {pl} par une coupure worker ou lien T3"),
            );
        }
        if let Some(&cnt) = cats.get("timeout") {
            let pl = if cnt > 1 {
                "tâches coupées"
            } else {
                "tâche coupée"
            };
            push_diag(
                b,
                &mut period_diag_map,
                "timeout",
                "warn",
                "Délai dépassé",
                cnt,
                format!("{cnt} {pl} avant la fin (délai dépassé)"),
            );
        }
        if b.cancelled >= 3 && b.total > 0 && (b.cancelled * 100 / b.total) >= 20 {
            let pct = (b.cancelled * 100) / b.total;
            push_diag(
                b,
                &mut period_diag_map,
                "cancel",
                "warn",
                "Vague d'annulations",
                b.cancelled,
                format!("{} annulations ({pct} % du créneau)", b.cancelled),
            );
        }
        if b.builds_deployed.len() >= 2 {
            let cnt = b.builds_deployed.len() as u32;
            push_diag(
                b,
                &mut period_diag_map,
                "deploys",
                "info",
                "Rafale de livraisons",
                cnt,
                format!("{cnt} versions Bridget déployées sur ce créneau"),
            );
        }
        if b.total >= 4 && (b.cls_s * 100 / b.total) >= 40 {
            let pct = (b.cls_s * 100) / b.total;
            push_diag(
                b,
                &mut period_diag_map,
                "class_s",
                "warn",
                "Surpoids Classe S",
                b.cls_s,
                format!("{} tâches en Classe S ({pct} % du créneau)", b.cls_s),
            );
        }
        if b.total >= 4 && (b.fallback_count * 100 / b.total) >= 40 {
            let pct = (b.fallback_count * 100) / b.total;
            push_diag(
                b,
                &mut period_diag_map,
                "fallback",
                "warn",
                "Replis routeur élevés",
                b.fallback_count,
                format!(
                    "{} bascules en repli routeur ({pct} % du créneau)",
                    b.fallback_count
                ),
            );
        }
    }
    let mut period_diagnostics: Vec<PeriodDiagnosticSummary> =
        period_diag_map.into_values().collect();
    period_diagnostics.sort_by(|a, b| {
        let rank = |s: &str| match s {
            "bad" => 0u8,
            "warn" => 1u8,
            _ => 2u8,
        };
        rank(&a.severity)
            .cmp(&rank(&b.severity))
            .then_with(|| b.events_count.cmp(&a.events_count))
            .then_with(|| a.code.cmp(&b.code))
    });

    let total_tasks = filtered.len() as u32;
    let term_tot = ok_tot + fail_tot + canc_tot;
    let useful_yield_pct = if term_tot > 0 {
        Some(round1(100.0 * f64::from(ok_tot) / f64::from(term_tot)))
    } else {
        None
    };

    let elapsed_steps = match step {
        EfficiencyStep::Hour => (f64::from(effective_window_days) * 24.0).max(1.0),
        EfficiencyStep::Day => f64::from(effective_window_days).max(1.0),
        EfficiencyStep::Month => (f64::from(effective_window_days) / 30.0).max(1.0),
    };
    let throughput_per_step = round1(f64::from(total_tasks) / elapsed_steps);

    let first_pass_pct = if conv_steps > 0 {
        Some(round1(
            100.0 * f64::from(conv_first_pass) / f64::from(conv_steps),
        ))
    } else {
        None
    };

    let waste_pct = if total_api_usd > 0.0 {
        Some(round1(100.0 * wasted_api_usd / total_api_usd))
    } else {
        None
    };

    let s_stats = cls_agg
        .get("S")
        .copied()
        .unwrap_or((0, 0, 0, 0, 0.0, 0.0, 0, 0));
    let class_s_task_pct = if total_tasks > 0 {
        round1(100.0 * f64::from(s_stats.0) / f64::from(total_tasks))
    } else {
        0.0
    };
    let class_s_cost_pct = if total_api_usd > 0.0 {
        round1(100.0 * s_stats.4 / total_api_usd)
    } else {
        0.0
    };

    let aar_tot = auto_tot + fallback_tot + explicit_tot;
    let fallback_pct = if aar_tot > 0 {
        Some(round1(100.0 * f64::from(fallback_tot) / f64::from(aar_tot)))
    } else {
        None
    };
    let autonomy_pct = if aar_tot > 0 {
        Some(round1(100.0 * f64::from(auto_tot) / f64::from(aar_tot)))
    } else {
        None
    };

    durations.sort_unstable();
    let median_duration_secs = if durations.is_empty() {
        None
    } else {
        Some(durations[durations.len() / 2])
    };

    // Construire by_class ordonne S, A, B, C, Autre
    let models_label_for = |code: &str| -> String {
        for (cls, entries) in &settings.classes {
            if cls.as_str() == code {
                let names: Vec<&str> = entries.iter().map(String::as_str).take(4).collect();
                if !names.is_empty() {
                    return names.join(", ");
                }
            }
        }
        match code {
            "S" => "Fable, Opus, Neon, Astra".into(),
            "A" => "Sonnet, Carbon, GPT-6.2-Sol".into(),
            "B" => "GLM-5.4, Composer, Auto, GPT-6.1".into(),
            "C" => "Haiku, Luna, Hydrogen".into(),
            _ => "Autres modèles".into(),
        }
    };

    let mut by_class = Vec::new();
    for code in ["S", "A", "B", "C", "Autre"] {
        let (cnt, ok, fail, canc, usd, wusd, fb, atot) = cls_agg
            .get(code)
            .copied()
            .unwrap_or((0, 0, 0, 0, 0.0, 0.0, 0, 0));
        if code == "Autre" && cnt == 0 {
            continue;
        }
        let term = ok + fail + canc;
        by_class.push(ClassBreakdownRow {
            class_code: code.into(),
            models_label: models_label_for(code),
            tasks: cnt,
            task_share_pct: if total_tasks > 0 {
                round1(100.0 * f64::from(cnt) / f64::from(total_tasks))
            } else {
                0.0
            },
            ok,
            failed: fail,
            cancelled: canc,
            yield_pct: if term > 0 {
                Some(round1(100.0 * f64::from(ok) / f64::from(term)))
            } else {
                None
            },
            api_usd: round2(usd),
            cost_share_pct: if total_api_usd > 0.0 {
                round1(100.0 * usd / total_api_usd)
            } else {
                0.0
            },
            wasted_usd: round2(wusd),
            fallback_pct: if atot > 0 {
                Some(round1(100.0 * f64::from(fb) / f64::from(atot)))
            } else {
                None
            },
        });
    }

    // Matrice role x classe
    let mut role_class_matrix = Vec::new();
    for role in [
        "produce",
        "verify",
        "pre_verify",
        "standalone",
        "graphe_autre",
    ] {
        let Some(&(tot, cs, ca, cb, cc, co, ok, fail, canc, usd, fb, atot)) = role_agg.get(role)
        else {
            continue;
        };
        let term = ok + fail + canc;
        role_class_matrix.push(RoleMatrixRow {
            role: role.into(),
            role_label: role_label_fr(role).into(),
            total: tot,
            cls_s: cs,
            cls_a: ca,
            cls_b: cb,
            cls_c: cc,
            cls_other: co,
            s_share_pct: if tot > 0 {
                round1(100.0 * f64::from(cs) / f64::from(tot))
            } else {
                0.0
            },
            yield_pct: if term > 0 {
                Some(round1(100.0 * f64::from(ok) / f64::from(term)))
            } else {
                None
            },
            api_usd: round2(usd),
            fallback_pct: if atot > 0 {
                Some(round1(100.0 * f64::from(fb) / f64::from(atot)))
            } else {
                None
            },
        });
    }

    // Top depensiers S
    let mut top_s_consumers: Vec<TopSConsumer> = s_consumers
        .into_iter()
        .map(
            |((proj, role, model), (tasks, ok, term, usd))| TopSConsumer {
                project: proj,
                role,
                model,
                tasks,
                yield_pct: if term > 0 {
                    Some(round1(100.0 * f64::from(ok) / f64::from(term)))
                } else {
                    None
                },
                api_usd: round2(usd),
                share_of_s_cost_pct: if s_stats.4 > 0.0 {
                    round1(100.0 * usd / s_stats.4)
                } else {
                    0.0
                },
            },
        )
        .collect();
    top_s_consumers.sort_by(|a, b| {
        b.api_usd
            .total_cmp(&a.api_usd)
            .then_with(|| b.tasks.cmp(&a.tasks))
    });
    top_s_consumers.truncate(8);

    // Burn rate % quotas
    let quota_points = load_quota_history_points(conn.as_ref(), history_jsonl_path, start_ts, now);
    let (quota_burn, quota_coverage_days) =
        compute_quota_burn_rows(&quota_points, f_provider.as_deref());

    // Alertes de derive deterministes (0 jeton)
    let mut drift_alerts = Vec::new();
    if let Some(prod) = role_class_matrix.iter().find(|r| r.role == "produce")
        && prod.total >= 5
        && prod.s_share_pct >= 35.0
    {
        drift_alerts.push(DriftAlert {
                code: "produce_class_s_overuse".into(),
                severity: "warn".into(),
                title: format!(
                    "Producteurs trop souvent en Classe S ({:.0} %)",
                    prod.s_share_pct
                ),
                detail: format!(
                    "{} producteurs sur {} tournent directement en S ({:.2} $ équiv. API). La règle cible est A par défaut + escalade S en cas d'échec.",
                    prod.cls_s, prod.total, prod.api_usd
                ),
                action_hint: "Tester l'impact dans le simulateur ci-dessous ou appliquer via Paramètres > Introspection 24 h.".into(),
            });
    }
    if let Some(fb) = fallback_pct
        && aar_tot >= 10
        && fb >= 30.0
    {
        drift_alerts.push(DriftAlert {
                code: "high_fallback_rate".into(),
                severity: if fb >= 50.0 { "bad".into() } else { "warn".into() },
                title: format!("Taux de repli (fallback) élevé ({fb:.0} %)"),
                detail: format!(
                    "{fallback_tot} admissions sur {aar_tot} ont basculé en plan B. Le routeur vise trop souvent un premier choix épuisé ou indisponible."
                ),
                action_hint: "Vérifier les comptes à 0 % dans l'onglet Limites ou passer producer_quota_policy à switch_and_report.".into(),
            });
    }
    if let Some(wp) = waste_pct
        && total_api_usd >= 20.0
        && wp >= 10.0
    {
        drift_alerts.push(DriftAlert {
                code: "high_api_waste".into(),
                severity: if wp >= 20.0 { "bad".into() } else { "warn".into() },
                title: format!("Gaspillage notable sur tâches ratées/annulées ({wp:.1} %)"),
                detail: format!(
                    "{:.2} $ équiv. API perdus sur {:.2} $ consommés ({fail_tot} échecs, {canc_tot} annulations).",
                    wasted_api_usd, total_api_usd
                ),
                action_hint: "Repérer les créneaux rouges dans la courbe de burn rate pour isoler la cause (quota, timeout ou annulation).".into(),
            });
    }
    for qb in &quota_burn {
        let is_long_win = qb.window.contains("weekly")
            || qb.window.contains("seven_day")
            || qb.window.contains("10080")
            || qb.window.contains("monthly");
        if is_long_win
            && qb.burn_per_hour >= 3.0
            && qb.current_remaining_pct > 0.0
            && qb.current_remaining_pct <= 60.0
        {
            drift_alerts.push(DriftAlert {
                code: format!("fast_quota_burn:{}", qb.sub_id),
                severity: "warn".into(),
                title: format!(
                    "Consommation rapide sur {} ({}) : {:.1} %/h",
                    qb.account_label, qb.window, qb.burn_per_hour
                ),
                detail: format!(
                    "Il reste {:.0} % sur ce compteur ({} h estimées à ce rythme).",
                    qb.current_remaining_pct,
                    qb.estimated_hours_left
                        .map(|h| format!("~{h:.0}"))
                        .unwrap_or_else(|| "?".into())
                ),
                action_hint: "Rééquilibrer les tâches courantes en Classe A ou B ou basculer la priorité sur un compte de réserve.".into(),
            });
            break;
        }
    }

    let kpis = EfficiencyKpis {
        total_tasks,
        completed_ok: ok_tot,
        failed: fail_tot,
        cancelled: canc_tot,
        running: run_tot,
        useful_yield_pct,
        throughput_per_step,
        throughput_unit: step.unit_suffix().into(),
        first_pass_pct,
        convergence_steps: conv_steps,
        total_api_usd: round2(total_api_usd),
        wasted_api_usd: round2(wasted_api_usd),
        waste_pct,
        total_output_tokens: total_out_tok,
        total_cache_read_tokens: total_cr_tok,
        class_s_task_pct,
        class_s_cost_pct,
        fallback_pct,
        autonomy_pct,
        signals_count: total_signals,
        median_duration_secs,
    };

    let selected =
        (f_machine.is_some() || f_provider.is_some() || f_project.is_some()).then(|| {
            filtered
                .iter()
                .map(|t| t.agent_id.as_str())
                .filter(|id| !id.is_empty())
                .collect()
        });
    EfficiencyReport {
        coordination: conn
            .as_ref()
            .and_then(|c| crate::coordination_metrics::report(c, start_ts, now, selected.as_ref())),
        version: 1,
        now,
        window_days,
        effective_window_days,
        step,
        step_capped_note,
        tz_offset_min,
        filters_available: EfficiencyFiltersAvailable {
            machines: machines_set.into_iter().collect(),
            providers: providers_set.into_iter().collect(),
            projects: projects_set.into_iter().collect(),
        },
        kpis,
        series,
        by_class,
        role_class_matrix,
        top_s_consumers,
        quota_burn,
        quota_coverage_days,
        drift_alerts,
        period_diagnostics,
    }
}

/// Rejeu hors-ligne deterministe (0 jeton) d'une politique de classes sur l'historique reel.
pub fn simulate_policy_on_history(
    db_path: Option<&Path>,
    settings: &InstanceSettings,
    req: &PolicySimulationRequest,
    now: i64,
) -> PolicySimulationResult {
    let window_days = req.window_days.clamp(1, 90);
    let start_ts = now - i64::from(window_days) * 86_400;
    let f_machine = norm_filter(req.machine.as_deref());
    let f_provider = norm_filter(req.provider.as_deref());
    let f_project = norm_filter(req.project.as_deref());

    let conn = db_path.and_then(open_db_readonly);
    let (all_tasks, _) = match conn.as_ref() {
        Some(c) => load_tasks_and_usage(c, settings, start_ts),
        None => (Vec::new(), HashMap::new()),
    };

    let filtered: Vec<&TaskRow> = all_tasks
        .iter()
        .filter(|t| {
            if let Some(m) = f_machine.as_deref()
                && t.machine.to_ascii_lowercase() != m
            {
                return false;
            }
            if let Some(p) = f_provider.as_deref()
                && t.engine.to_ascii_lowercase() != p
            {
                return false;
            }
            if let Some(pr) = f_project.as_deref()
                && t.project.to_ascii_lowercase() != pr
            {
                return false;
            }
            true
        })
        .collect();

    // Calcul des couts unitaires reels observes par classe dans la fenetre (bornes raisonnables)
    let mut sum_cnt: HashMap<&str, (f64, u32)> = HashMap::new();
    for t in &filtered {
        if t.api_usd > 0.0 {
            let e = sum_cnt.entry(t.class_code.as_str()).or_insert((0.0, 0));
            e.0 += t.api_usd;
            e.1 += 1;
        }
    }
    let avg_s = sum_cnt
        .get("S")
        .filter(|x| x.1 >= 3)
        .map(|x| x.0 / f64::from(x.1));
    let avg_a = sum_cnt
        .get("A")
        .filter(|x| x.1 >= 3)
        .map(|x| x.0 / f64::from(x.1));
    let avg_b = sum_cnt
        .get("B")
        .filter(|x| x.1 >= 3)
        .map(|x| x.0 / f64::from(x.1));

    let a_over_s = match (avg_a, avg_s) {
        (Some(a), Some(s)) if s > 0.0 => (a / s).clamp(0.10, 0.55),
        _ => 0.22,
    };
    let b_over_a = match (avg_b, avg_a) {
        (Some(b), Some(a)) if a > 0.0 => (b / a).clamp(0.05, 0.45),
        _ => 0.12,
    };

    let prod_shift = f64::from(req.produce_s_to_a_pct.min(100)) / 100.0;
    let stand_shift = f64::from(req.standalone_s_to_a_pct.min(100)) / 100.0;
    let verify_shift = f64::from(req.verify_s_to_a_pct.min(100)) / 100.0;
    let esc_rate = f64::from(req.escalation_to_s_pct.min(100)) / 100.0;

    let mut baseline_usd = 0.0;
    let mut simulated_usd = 0.0;
    let mut base_s_tasks = 0.0;
    let mut sim_s_tasks = 0.0;
    let mut migrated_tasks = 0.0;
    let mut escalated_tasks = 0.0;

    for t in &filtered {
        baseline_usd += t.api_usd;
        if t.class_code == "S" {
            base_s_tasks += 1.0;
            let shift = match t.role.as_str() {
                "produce" => prod_shift,
                "standalone" => stand_shift,
                "verify" => verify_shift,
                _ => 0.0,
            };
            if shift > 0.0 {
                // La part migree demarre en A ; une fraction `esc_rate` escalade vers S
                // (dans ce cas on paye A + S, d'ou un modele honnete et conservateur).
                let kept_s = 1.0 - shift;
                let solved_in_a = shift * (1.0 - esc_rate);
                let escalated_to_s = shift * esc_rate;
                let cost_factor =
                    kept_s + solved_in_a * a_over_s + escalated_to_s * (a_over_s + 1.0);
                simulated_usd += t.api_usd * cost_factor;
                sim_s_tasks += kept_s + escalated_to_s;
                migrated_tasks += shift;
                escalated_tasks += escalated_to_s;
            } else {
                simulated_usd += t.api_usd;
                sim_s_tasks += 1.0;
            }
        } else if t.class_code == "A" && t.role == "pre_verify" && req.preverify_a_to_b {
            simulated_usd += t.api_usd * b_over_a;
            migrated_tasks += 1.0;
        } else {
            simulated_usd += t.api_usd;
        }
    }

    let total_tasks = filtered.len() as u32;
    // Conserver le signe reel : si une escalade tres elevee coute plus cher que le temoin,
    // on renvoie une economie negative (surcout) plutot que de la masquer a 0.
    let saved_usd = baseline_usd - simulated_usd;
    let saved_pct = if baseline_usd > 0.0 {
        round1(100.0 * saved_usd / baseline_usd)
    } else {
        0.0
    };
    let baseline_s_task_pct = if total_tasks > 0 {
        round1(100.0 * base_s_tasks / f64::from(total_tasks))
    } else {
        0.0
    };
    let simulated_s_task_pct = if total_tasks > 0 {
        round1(100.0 * sim_s_tasks / f64::from(total_tasks))
    } else {
        0.0
    };

    PolicySimulationResult {
        window_days,
        total_tasks_analyzed: total_tasks,
        baseline_api_usd: round2(baseline_usd),
        simulated_api_usd: round2(simulated_usd),
        saved_api_usd: round2(saved_usd),
        saved_pct,
        baseline_s_task_pct,
        simulated_s_task_pct,
        migrated_tasks_count: migrated_tasks.round() as u32,
        escalated_back_to_s_count: escalated_tasks.round() as u32,
        observed_a_over_s_ratio: round2(a_over_s),
        observed_b_over_a_ratio: round2(b_over_a),
        assumptions_note: format!(
            "Simulation prudente : une tâche escaladée de A vers S paie les deux tentatives (ratio coût A/S observé = {:.0} %, B/A = {:.0} %).",
            a_over_s * 100.0,
            b_over_a * 100.0
        ),
    }
}

/// Resumes rapides des 24 h utilises par `daily_introspector.rs` (0 duplication).
#[derive(Debug, Clone, Default)]
pub struct Efficiency24hSummary {
    pub total_tasks: u32,
    pub useful_yield_pct: u8,
    pub class_s_pct: u8,
    pub fallback_pct: u8,
    pub wasted_api_usd_cents: u64,
    pub produce_s_by_project: BTreeMap<String, (u32, u32, f64)>, // (cls_s, total_produce, s_usd)
    pub fallback_count: u32,
    pub aar_total: u32,
}

pub fn summarize_efficiency_24h(
    db_path: Option<&Path>,
    settings: &InstanceSettings,
    now: i64,
) -> Efficiency24hSummary {
    let mut out = Efficiency24hSummary::default();
    let Some(conn) = db_path.and_then(open_db_readonly) else {
        return out;
    };
    let start_ts = now - 86_400;
    let (tasks, _) = load_tasks_and_usage(&conn, settings, start_ts);
    let mut ok = 0u32;
    let mut term = 0u32;
    let mut cls_s = 0u32;
    let mut wasted_usd = 0.0;

    for t in &tasks {
        out.total_tasks = out.total_tasks.saturating_add(1);
        if t.state == "result_available" {
            ok += 1;
            term += 1;
        } else if t.state == "failed" || t.state == "cancelled" {
            term += 1;
            wasted_usd += t.api_usd;
        }
        if t.class_code == "S" {
            cls_s += 1;
        }
        if matches!(t.aar_mode.as_str(), "automatic" | "fallback" | "explicit") {
            out.aar_total += 1;
            if t.aar_mode == "fallback" {
                out.fallback_count += 1;
            }
        }
        if t.role == "produce" {
            let e = out
                .produce_s_by_project
                .entry(t.project.clone())
                .or_insert((0, 0, 0.0));
            e.1 += 1;
            if t.class_code == "S" {
                e.0 += 1;
                e.2 += t.api_usd;
            }
        }
    }
    if term > 0 {
        out.useful_yield_pct = ((u64::from(ok) * 100) / u64::from(term)).min(100) as u8;
    }
    if out.total_tasks > 0 {
        out.class_s_pct = ((u64::from(cls_s) * 100) / u64::from(out.total_tasks)).min(100) as u8;
    }
    if out.aar_total > 0 {
        out.fallback_pct =
            ((u64::from(out.fallback_count) * 100) / u64::from(out.aar_total)).min(100) as u8;
    }
    out.wasted_api_usd_cents = (wasted_usd * 100.0).round().max(0.0) as u64;
    out
}

pub fn default_history_jsonl_path(db_path: Option<&Path>) -> Option<PathBuf> {
    if let Some(p) = db_path
        .and_then(|d| d.parent())
        .map(|d| d.join("usage-history.jsonl"))
        && p.exists()
    {
        return Some(p);
    }
    let home = std::env::var("HOME").ok()?;
    let candidate = PathBuf::from(home).join(".cache/bridget-core/usage-history.jsonl");
    if candidate.exists() {
        Some(candidate)
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn make_test_db() -> (PathBuf, PathBuf, i64) {
        let dir = std::env::temp_dir().join(format!("bridget-eff-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("bridget.db");
        let hist_path = dir.join("usage-history.jsonl");
        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "CREATE TABLE native_delegations (
                task_id TEXT PRIMARY KEY,
                owner_instance TEXT,
                request_id TEXT,
                canonical TEXT,
                payload TEXT,
                bridget_build_id TEXT
            );
            CREATE TABLE auto_admission_receipts (
                task_id TEXT,
                mode TEXT,
                created_at INTEGER
            );
            CREATE TABLE usage_attribution (
                agent_id TEXT,
                task_id TEXT,
                project TEXT,
                machine TEXT,
                graph_id TEXT
            );
            CREATE TABLE usage_samples (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                agent TEXT,
                observed_at INTEGER,
                input_tokens INTEGER,
                output_tokens INTEGER,
                cache_creation_input_tokens INTEGER,
                cache_read_input_tokens INTEGER,
                source TEXT,
                provider_kind TEXT,
                model TEXT
            );
            CREATE TABLE ledger (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                ts INTEGER,
                sender TEXT,
                target TEXT,
                body TEXT,
                conversation_key TEXT
            );
            CREATE TABLE bridget_build_history (
                build_id TEXT PRIMARY KEY,
                package_version TEXT,
                first_seen_at INTEGER,
                last_seen_at INTEGER,
                starts_count INTEGER
            );
            CREATE TABLE convergence_metrics_raw (
                graph_id TEXT,
                step_id TEXT,
                project TEXT,
                outcome TEXT,
                iterations_used INTEGER,
                finished_at INTEGER
            );
            CREATE TABLE usage_quota_history (
                sub_id TEXT NOT NULL,
                window TEXT NOT NULL,
                ts INTEGER NOT NULL,
                remaining_percent INTEGER NOT NULL,
                PRIMARY KEY (sub_id, window, ts)
            );",
        )
        .unwrap();

        let now = 1_796_824_800i64; // 2026-12-09 15:00 Paris
        let deploy_ts = now - 7200; // 2h plus tot

        // Build deployed
        conn.execute(
            "INSERT INTO bridget_build_history VALUES ('8d70bd23925e', '0.8.55', ?1, ?1, 1)",
            [deploy_ts],
        )
        .unwrap();

        // 4 taches : 2 produce en S (1 ok, 1 cancelled), 1 verify en A (ok), 1 pre_verify en B (ok)
        let rows = [
            (
                "t1",
                "req:step1:produce",
                "account-claude-cartae",
                "claude-opus-5-5",
                "result_available",
                "fallback",
                "parix",
                "cartae",
                "g1",
                "a1",
                now - 9000,
                1000,
                50_000,
                100_000,
            ),
            (
                "t2",
                "req:step2:produce",
                "account-claude-cartae",
                "claude-opus-5-5",
                "cancelled",
                "fallback",
                "parix",
                "cartae",
                "g1",
                "a2",
                now - 8400,
                500,
                20_000,
                50_000,
            ),
            (
                "t3",
                "req:step1:verify",
                "account-claude-ksstore",
                "claude-sonnet-5-5",
                "result_available",
                "automatic",
                "parix",
                "ksstore",
                "g1",
                "a3",
                now - 3000,
                1000,
                20_000,
                50_000,
            ),
            (
                "t4",
                "req:step1:preverify",
                "account-cursor-cartae",
                "composer-2.5",
                "result_available",
                "automatic",
                "parix",
                "cartae",
                "g1",
                "a4",
                now - 1800,
                500,
                10_000,
                10_000,
            ),
        ];
        for (tid, rid, can, model, st, mode, proj, mach, gid, aid, ts, inp, out, cr) in rows {
            let payload = json!({
                "created_at": ts,
                "updated_at": ts + 120,
                "state": st,
                "model": model,
                "child_agent": aid,
                "remote_placement": { "machine_id": mach }
            })
            .to_string();
            conn.execute(
                "INSERT INTO native_delegations VALUES (?1, 'owner', ?2, ?3, ?4, '8d70bd23925e')",
                rusqlite::params![tid, rid, can, payload],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO auto_admission_receipts VALUES (?1, ?2, ?3)",
                rusqlite::params![tid, mode, ts],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO usage_attribution VALUES (?1, ?2, ?3, ?4, ?5)",
                rusqlite::params![aid, tid, proj, mach, gid],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO usage_samples (agent, observed_at, input_tokens, output_tokens, cache_creation_input_tokens, cache_read_input_tokens, source, provider_kind, model)
                 VALUES (?1, ?2, ?3, ?4, 0, ?5, 'test', ?6, ?7)",
                rusqlite::params![aid, ts, inp, out, cr, can, model],
            )
            .unwrap();
        }

        // Convergence: 1 approved en 1 tour, 1 approved en 2 tours -> 50% premier coup
        conn.execute(
            "INSERT INTO convergence_metrics_raw VALUES ('g1', 's1', 'parix', 'approved', 1, ?1)",
            [now - 1000],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO convergence_metrics_raw VALUES ('g1', 's2', 'parix', 'approved', 2, ?1)",
            [now - 900],
        )
        .unwrap();

        // Quota history avec une oscillation 32 -> 0 -> 32 en 120 s (doit etre filtree!)
        // + un compte Claude stable qui consomme 10 % en 2 h (5 %/h).
        let hlines = [
            json!({"ts": now - 7200, "sub_id": "claude:account:compte-e@example.com", "window": "seven_day", "remaining_percent": 70}),
            json!({"ts": now - 3600, "sub_id": "claude:account:compte-e@example.com", "window": "seven_day", "remaining_percent": 65}),
            json!({"ts": now - 60, "sub_id": "claude:account:compte-e@example.com", "window": "seven_day", "remaining_percent": 60}),
            json!({"ts": now - 600, "sub_id": "antigravity:account:compte-a@example.com", "window": "gemini-weekly", "remaining_percent": 32}),
            json!({"ts": now - 540, "sub_id": "antigravity:account:compte-a@example.com", "window": "gemini-weekly", "remaining_percent": 0}),
            json!({"ts": now - 480, "sub_id": "antigravity:account:compte-a@example.com", "window": "gemini-weekly", "remaining_percent": 32}),
        ];
        let body = hlines
            .iter()
            .map(|v| v.to_string())
            .collect::<Vec<_>>()
            .join("\n");
        fs::write(&hist_path, body).unwrap();

        (dir, db_path, now)
    }

    #[test]
    fn efficiency_report_supports_hour_day_month_and_filters_oscillation() {
        let (dir, db_path, now) = make_test_db();
        let hist_path = dir.join("usage-history.jsonl");
        let settings = InstanceSettings::default();

        for (win, step_s, expected_step) in [
            (1, Some("hour"), EfficiencyStep::Hour),
            (7, Some("day"), EfficiencyStep::Day),
            (30, Some("month"), EfficiencyStep::Month),
        ] {
            let report = compute_efficiency_report(
                Some(&db_path),
                Some(&hist_path),
                &settings,
                &EfficiencyFilter {
                    window_days: win,
                    step: step_s.map(str::to_string),
                    tz_offset_min: 60,
                    ..Default::default()
                },
                now,
            );
            assert_eq!(report.step, expected_step);
            assert_eq!(report.kpis.total_tasks, 4);
            assert_eq!(report.kpis.completed_ok, 3);
            assert_eq!(report.kpis.cancelled, 1);
            assert_eq!(report.kpis.useful_yield_pct, Some(75.0));
            assert_eq!(report.kpis.first_pass_pct, Some(50.0));
            assert_eq!(report.kpis.fallback_pct, Some(50.0));
            assert!(report.series.iter().any(|b| !b.builds_deployed.is_empty()));

            let claude_q = report
                .quota_burn
                .iter()
                .find(|q| q.sub_id == "claude:account:compte-e@example.com")
                .expect("claude burn row");
            assert!((claude_q.net_burn_pct - 10.0).abs() < 0.2);
            assert!(claude_q.burn_per_hour > 4.5 && claude_q.burn_per_hour < 5.5);

            let agy_q = report
                .quota_burn
                .iter()
                .find(|q| q.sub_id == "antigravity:account:compte-a@example.com")
                .expect("agy row");
            assert_eq!(
                agy_q.net_burn_pct, 0.0,
                "le rebond 32 -> 0 -> 32 doit etre filtre"
            );
            assert!(agy_q.bounce_filtered >= 1);
        }

        // Simulation hors-ligne : passer 100 % des producteurs S vers A (20 % escalade) reduit le cout
        let sim = simulate_policy_on_history(
            Some(&db_path),
            &settings,
            &PolicySimulationRequest {
                window_days: 7,
                machine: None,
                provider: None,
                project: None,
                produce_s_to_a_pct: 100,
                standalone_s_to_a_pct: 0,
                verify_s_to_a_pct: 0,
                escalation_to_s_pct: 20,
                preverify_a_to_b: true,
            },
            now,
        );
        assert!(sim.saved_api_usd > 0.0);
        assert!(sim.simulated_s_task_pct < sim.baseline_s_task_pct);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn quota_burn_sums_across_normal_resets_and_filters_ping_pong_runs() {
        let base = 1_796_800_000i64;
        // 4 vrais cycles de reset 5h : 100->20 (80), 100->30 (70), 100->10 (90), 100->40 (60) => total 300 %
        let mut pts = vec![
            (
                "codex:account:acct1".into(),
                "primary/300m".into(),
                base,
                100.0,
            ),
            (
                "codex:account:acct1".into(),
                "primary/300m".into(),
                base + 3600,
                20.0,
            ),
            (
                "codex:account:acct1".into(),
                "primary/300m".into(),
                base + 4000,
                100.0,
            ),
            (
                "codex:account:acct1".into(),
                "primary/300m".into(),
                base + 7600,
                30.0,
            ),
            (
                "codex:account:acct1".into(),
                "primary/300m".into(),
                base + 8000,
                100.0,
            ),
            (
                "codex:account:acct1".into(),
                "primary/300m".into(),
                base + 11600,
                10.0,
            ),
            (
                "codex:account:acct1".into(),
                "primary/300m".into(),
                base + 12000,
                100.0,
            ),
            (
                "codex:account:acct1".into(),
                "primary/300m".into(),
                base + 15600,
                40.0,
            ),
        ];
        // Serie ping-pong 0, 32, 0, 32, 0, 32 toutes les 60 s => burn net = 0 %
        for k in 0..8 {
            pts.push((
                "antigravity:account:pingpong@example.com".into(),
                "gemini-weekly".into(),
                base + k * 60,
                if k % 2 == 0 { 0.0 } else { 32.0 },
            ));
        }
        let (rows, _) = compute_quota_burn_rows(&pts, None);
        let codex = rows
            .iter()
            .find(|r| r.sub_id == "codex:account:acct1")
            .expect("codex row");
        assert!(
            (codex.net_burn_pct - 300.0).abs() < 0.2,
            "got {}",
            codex.net_burn_pct
        );
        assert_eq!(codex.bounce_filtered, 0);

        let pp = rows
            .iter()
            .find(|r| r.sub_id == "antigravity:account:pingpong@example.com")
            .expect("pingpong row");
        assert_eq!(pp.net_burn_pct, 0.0);
        assert!(pp.bounce_filtered >= 4);
    }

    #[test]
    fn algorithmic_bucket_diagnostics_classify_quota_acp_timeout_and_worker() {
        assert_eq!(
            classify_failure_category(
                &json!({"failure_reason": "{\"code\":\"usage_limit\"}"}),
                "failed"
            ),
            Some("quota")
        );
        assert_eq!(
            classify_failure_category(
                &json!({"error": "acp_permission_denied : MCP Tool"}),
                "failed"
            ),
            Some("acp")
        );
        assert_eq!(
            classify_failure_category(
                &json!({"failure_reason": "mission_reply_timeout"}),
                "failed"
            ),
            Some("timeout")
        );
        assert_eq!(
            classify_failure_category(
                &json!({"failure_reason": "remote_start_failed:remote_parent_proof:WorkerUnavailable"}),
                "failed"
            ),
            Some("worker")
        );
        assert_eq!(
            classify_failure_category(
                &json!({"failure_reason": "remote_start_failed:model_not_accepted:exit=1"}),
                "failed"
            ),
            Some("model")
        );
        assert_eq!(
            classify_failure_category(
                &json!({"failure_reason": "usage_limit"}),
                "result_available"
            ),
            None
        );
    }

    #[test]
    fn deterministic_c001_without_reason_is_not_counted_as_fallback() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE auto_admission_receipts (task_id TEXT, mode TEXT, candidate_id TEXT, reason TEXT, created_at INTEGER);
             CREATE TABLE native_delegations (task_id TEXT, request_id TEXT, canonical TEXT, payload TEXT);",
        )
        .unwrap();
        let now = 1_796_824_800i64;
        for (idx, (tid, mode, cand, reason)) in [
            ("t1", "fallback", "c001", ""),
            ("t2", "fallback", "c002", ""),
            ("t3", "fallback", "c001", "quota_primary"),
            ("t4", "automatic", "c001", ""),
        ]
        .into_iter()
        .enumerate()
        {
            let ts = now - 100 + idx as i64;
            conn.execute(
                "INSERT INTO auto_admission_receipts VALUES (?1, ?2, ?3, ?4, ?5)",
                rusqlite::params![tid, mode, cand, reason, ts],
            )
            .unwrap();
            let payload = json!({
                "state": "result_available",
                "created_at": ts,
                "completed_at": ts + 10,
                "request": { "Delegate": { "agent_type": "claude", "model": "claude-sonnet-5-5" } }
            })
            .to_string();
            conn.execute(
                "INSERT INTO native_delegations VALUES (?1, ?2, '', ?3)",
                rusqlite::params![tid, format!("req-{tid}"), payload],
            )
            .unwrap();
        }
        let (tasks, _) = load_tasks_and_usage(&conn, &InstanceSettings::default(), now - 3600);
        let by_ts: HashMap<i64, &str> = tasks
            .iter()
            .map(|t| (t.created_at, t.aar_mode.as_str()))
            .collect();
        assert_eq!(by_ts.get(&(now - 100)), Some(&"automatic"));
        assert_eq!(by_ts.get(&(now - 99)), Some(&"fallback"));
        assert_eq!(by_ts.get(&(now - 98)), Some(&"fallback"));
        assert_eq!(by_ts.get(&(now - 97)), Some(&"automatic"));
    }
}

#[cfg(test)]
mod prepared_copy_project_tests {
    use super::*;

    #[test]
    fn copie_preparee_ramenee_au_vrai_projet() {
        assert_eq!(
            prepared_copy_id(
                "/home/moi/.local/share/bridget-projects/auto-54c0/repository/.worktrees/x"
            ),
            Some("auto-54c0")
        );
        assert_eq!(
            prepared_copy_id("/Users/moi/Nextcloud/10.Scripts/73.parix"),
            None
        );
        // L'attribution générique « repository » ne nomme jamais le projet.
        assert_eq!(
            detect_project(
                "repository",
                "/Users/moi/Nextcloud/10.Scripts/73.parix",
                "r"
            ),
            "parix"
        );
        assert_eq!(
            detect_project(
                "",
                "/home/moi/.local/share/bridget-projects/auto-1/repository",
                "r"
            ),
            "autre"
        );
        assert_eq!(detect_project("73.parix", "", "r"), "parix");
    }
}
