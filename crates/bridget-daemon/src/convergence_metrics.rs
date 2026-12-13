//! Métriques durables de convergence et politique de rétention/rollup multi-paliers
//! façon Time Machine (`raw` -> `daily` -> `monthly` -> purge finale, Spec 314).
//!
//! Garanties SQLite :
//! - Toutes les dimensions des clés primaires d'agrégation sont `TEXT NOT NULL DEFAULT ''`
//!   (aucun `NULL` ne casse `ON CONFLICT DO UPDATE`).
//! - L'enregistrement d'une métrique et la persistance de `metrics_recorded = true` sur le
//!   graphe se font dans une seule transaction atomique : zéro double comptage même si les
//!   lignes brutes sont agrégées immédiatement.
//! - Le rollup utilise une sélection exacte par table temporaire de clés dans la transaction
//!   afin que l'ensemble agrégé et l'ensemble supprimé soient strictement identiques.

use bridget_transport::protocol::{ConvergenceMetricsPolicy, ConvergenceMetricsPolicyUpdate};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

pub const MIN_RAW_RETENTION_DAYS: u32 = 1;
pub const MAX_RAW_RETENTION_DAYS: u32 = 365;
pub const MIN_DAILY_RETENTION_DAYS: u32 = 7;
pub const MAX_DAILY_RETENTION_DAYS: u32 = 1825;
pub const MIN_MONTHLY_RETENTION_MONTHS: u32 = 1;
pub const MAX_MONTHLY_RETENTION_MONTHS: u32 = 120;
pub const MIN_GRAPH_RETENTION_DAYS: u32 = 7;
pub const MAX_GRAPH_RETENTION_DAYS: u32 = 365;
pub const MIN_MAX_RAW_ROWS: u32 = 500;
pub const MAX_MAX_RAW_ROWS: u32 = 100_000;
const ROLLUP_BATCH_LIMIT: usize = 2000;
const GRAPH_PURGE_BATCH_LIMIT: usize = 256;

/// Ligne brute enregistrée à la clôture d'une étape de graphe (convergée ou simple).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ConvergenceMetricRawRow {
    pub graph_id: String,
    pub step_id: String,
    pub project: String,
    #[serde(default)]
    pub bridget_build_id: String,
    #[serde(default)]
    pub model_tier: String,
    pub producer_engine: String,
    pub producer_model: String,
    pub verifier_engine: String,
    pub verifier_model: String,
    pub verifier_orthogonal: bool,
    pub outcome: String,
    pub iterations_used: u32,
    pub tier1_iterations: u32,
    pub tier2_iterations: u32,
    pub tier_escalated: bool,
    pub gate_configured: bool,
    pub gate_runs: u32,
    pub gate_failures: u32,
    pub gate_saved_verifier_calls: u32,
    pub stagnation_saved_iterations: u32,
    pub duration_secs: i64,
    #[serde(default)]
    pub first_verifier_engine: Option<String>,
    #[serde(default)]
    pub first_verifier_model: Option<String>,
    #[serde(default)]
    pub first_approved: Option<bool>,
    #[serde(default)]
    pub usage_expected: u32,
    #[serde(default)]
    pub usage_measured: u32,
    #[serde(default)]
    pub input_tokens: u64,
    #[serde(default)]
    pub output_tokens: u64,
    #[serde(default)]
    pub cache_creation_input_tokens: u64,
    #[serde(default)]
    pub cache_read_input_tokens: u64,
    #[serde(default)]
    pub blackboard_reads: u32,
    #[serde(default)]
    pub blackboard_writes: u32,
    #[serde(default)]
    pub roadmap_project: String,
    #[serde(default)]
    pub roadmap_item: String,
    pub finished_at: i64,
}

/// Bilan d'un passage de rollup et purge multi-paliers.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ConvergenceMaintenanceReport {
    pub raw_rolled_to_daily: usize,
    pub daily_rolled_to_monthly: usize,
    pub monthly_purged: usize,
    pub graphs_purged: usize,
}

pub fn ensure_schema(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS convergence_metrics_policy (
            id INTEGER PRIMARY KEY CHECK(id = 1),
            raw_retention_days INTEGER NOT NULL,
            daily_retention_days INTEGER NOT NULL,
            monthly_retention_months INTEGER NOT NULL,
            graph_retention_days INTEGER NOT NULL,
            max_raw_rows INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS convergence_metrics_raw (
            graph_id TEXT NOT NULL,
            step_id TEXT NOT NULL,
            project TEXT NOT NULL DEFAULT '',
            producer_engine TEXT NOT NULL DEFAULT '',
            producer_model TEXT NOT NULL DEFAULT '',
            verifier_engine TEXT NOT NULL DEFAULT '',
            verifier_model TEXT NOT NULL DEFAULT '',
            verifier_orthogonal INTEGER NOT NULL DEFAULT 0,
            outcome TEXT NOT NULL DEFAULT '',
            iterations_used INTEGER NOT NULL DEFAULT 0,
            tier1_iterations INTEGER NOT NULL DEFAULT 0,
            tier2_iterations INTEGER NOT NULL DEFAULT 0,
            tier_escalated INTEGER NOT NULL DEFAULT 0,
            gate_configured INTEGER NOT NULL DEFAULT 0,
            gate_runs INTEGER NOT NULL DEFAULT 0,
            gate_failures INTEGER NOT NULL DEFAULT 0,
            gate_saved_verifier_calls INTEGER NOT NULL DEFAULT 0,
            stagnation_saved_iterations INTEGER NOT NULL DEFAULT 0,
            duration_secs INTEGER NOT NULL DEFAULT 0,
            finished_at INTEGER NOT NULL,
            PRIMARY KEY (graph_id, step_id)
        );
        CREATE INDEX IF NOT EXISTS idx_conv_metrics_raw_finished
            ON convergence_metrics_raw(finished_at);
        CREATE TABLE IF NOT EXISTS convergence_metrics_daily (
            day_utc TEXT NOT NULL,
            project TEXT NOT NULL DEFAULT '',
            producer_engine TEXT NOT NULL DEFAULT '',
            producer_model TEXT NOT NULL DEFAULT '',
            verifier_engine TEXT NOT NULL DEFAULT '',
            verifier_model TEXT NOT NULL DEFAULT '',
            outcome TEXT NOT NULL DEFAULT '',
            steps_count INTEGER NOT NULL DEFAULT 0,
            approved_count INTEGER NOT NULL DEFAULT 0,
            tier_escalated_count INTEGER NOT NULL DEFAULT 0,
            orthogonal_count INTEGER NOT NULL DEFAULT 0,
            total_iterations INTEGER NOT NULL DEFAULT 0,
            total_tier1_iterations INTEGER NOT NULL DEFAULT 0,
            total_tier2_iterations INTEGER NOT NULL DEFAULT 0,
            total_gate_runs INTEGER NOT NULL DEFAULT 0,
            total_gate_failures INTEGER NOT NULL DEFAULT 0,
            total_gate_saved_verifier_calls INTEGER NOT NULL DEFAULT 0,
            total_stagnation_saved_iterations INTEGER NOT NULL DEFAULT 0,
            total_duration_secs INTEGER NOT NULL DEFAULT 0,
            min_duration_secs INTEGER NOT NULL DEFAULT 0,
            max_duration_secs INTEGER NOT NULL DEFAULT 0,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (day_utc, project, producer_engine, producer_model, verifier_engine, verifier_model, outcome)
        );
        CREATE INDEX IF NOT EXISTS idx_conv_metrics_daily_day
            ON convergence_metrics_daily(day_utc);
        CREATE TABLE IF NOT EXISTS convergence_metrics_monthly (
            month_utc TEXT NOT NULL,
            project TEXT NOT NULL DEFAULT '',
            producer_engine TEXT NOT NULL DEFAULT '',
            producer_model TEXT NOT NULL DEFAULT '',
            verifier_engine TEXT NOT NULL DEFAULT '',
            verifier_model TEXT NOT NULL DEFAULT '',
            outcome TEXT NOT NULL DEFAULT '',
            steps_count INTEGER NOT NULL DEFAULT 0,
            approved_count INTEGER NOT NULL DEFAULT 0,
            tier_escalated_count INTEGER NOT NULL DEFAULT 0,
            orthogonal_count INTEGER NOT NULL DEFAULT 0,
            total_iterations INTEGER NOT NULL DEFAULT 0,
            total_tier1_iterations INTEGER NOT NULL DEFAULT 0,
            total_tier2_iterations INTEGER NOT NULL DEFAULT 0,
            total_gate_runs INTEGER NOT NULL DEFAULT 0,
            total_gate_failures INTEGER NOT NULL DEFAULT 0,
            total_gate_saved_verifier_calls INTEGER NOT NULL DEFAULT 0,
            total_stagnation_saved_iterations INTEGER NOT NULL DEFAULT 0,
            total_duration_secs INTEGER NOT NULL DEFAULT 0,
            min_duration_secs INTEGER NOT NULL DEFAULT 0,
            max_duration_secs INTEGER NOT NULL DEFAULT 0,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (month_utc, project, producer_engine, producer_model, verifier_engine, verifier_model, outcome)
        );
        CREATE INDEX IF NOT EXISTS idx_conv_metrics_monthly_month
            ON convergence_metrics_monthly(month_utc);
        CREATE TABLE IF NOT EXISTS graph_build_metrics (
            bridget_build_id TEXT NOT NULL DEFAULT '',
            project TEXT NOT NULL DEFAULT '',
            model_tier TEXT NOT NULL DEFAULT '',
            steps_count INTEGER NOT NULL DEFAULT 0,
            approved_count INTEGER NOT NULL DEFAULT 0,
            budget_exhausted_count INTEGER NOT NULL DEFAULT 0,
            tier_escalated_count INTEGER NOT NULL DEFAULT 0,
            total_iterations INTEGER NOT NULL DEFAULT 0,
            total_gate_runs INTEGER NOT NULL DEFAULT 0,
            total_gate_saved_verifier_calls INTEGER NOT NULL DEFAULT 0,
            total_stagnation_saved_iterations INTEGER NOT NULL DEFAULT 0,
            total_duration_secs INTEGER NOT NULL DEFAULT 0,
            total_input_tokens INTEGER NOT NULL DEFAULT 0,
            total_output_tokens INTEGER NOT NULL DEFAULT 0,
            total_cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
            total_cache_read_tokens INTEGER NOT NULL DEFAULT 0,
            total_blackboard_reads INTEGER NOT NULL DEFAULT 0,
            total_blackboard_writes INTEGER NOT NULL DEFAULT 0,
            first_seen_at INTEGER NOT NULL DEFAULT 0,
            last_seen_at INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (bridget_build_id, project, model_tier)
        );
        CREATE INDEX IF NOT EXISTS idx_graph_build_metrics_last_seen
            ON graph_build_metrics(last_seen_at);
        CREATE TABLE IF NOT EXISTS bridget_build_history (
            build_id TEXT PRIMARY KEY,
            package_version TEXT NOT NULL DEFAULT '',
            first_seen_at INTEGER NOT NULL,
            last_seen_at INTEGER NOT NULL,
            starts_count INTEGER NOT NULL DEFAULT 1
        );
        CREATE TABLE IF NOT EXISTS usage_attribution (
            agent_id TEXT PRIMARY KEY,
            task_id TEXT NOT NULL DEFAULT '',
            request_id TEXT NOT NULL DEFAULT '',
            build_id TEXT NOT NULL DEFAULT '',
            project TEXT NOT NULL DEFAULT '',
            machine TEXT NOT NULL DEFAULT '',
            graph_id TEXT NOT NULL DEFAULT '',
            step_id TEXT NOT NULL DEFAULT '',
            roadmap_project TEXT NOT NULL DEFAULT '',
            roadmap_item TEXT NOT NULL DEFAULT '',
            task_state TEXT NOT NULL DEFAULT '',
            branch TEXT NOT NULL DEFAULT '',
            base_commit TEXT NOT NULL DEFAULT '',
            head_commit TEXT NOT NULL DEFAULT '',
            commit_subject TEXT NOT NULL DEFAULT '',
            commits_count INTEGER NOT NULL DEFAULT 0,
            first_seen_at INTEGER NOT NULL DEFAULT 0,
            updated_at INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_usage_attribution_build
            ON usage_attribution(build_id);
        CREATE INDEX IF NOT EXISTS idx_usage_attribution_commit
            ON usage_attribution(head_commit);
        CREATE INDEX IF NOT EXISTS idx_usage_attribution_updated
            ON usage_attribution(updated_at);",
    )?;
    ensure_raw_columns(conn)
}

/// Synchronise et rattrape de facon 100 % procedurale (0 IA) la table permanente
/// `usage_attribution` depuis `native_delegations`, `native_delegation_graph_tasks`
/// et `native_delegation_graphs`. Les lignes survivent a la purge 7 j de
/// `native_delegations` et se mettent a jour au fil de l'eau (travaux en cours -> commits).
pub fn sync_usage_attribution_from_delegations(conn: &Connection, now: i64) -> usize {
    if !table_exists(conn, "native_delegations") {
        return 0;
    }
    if !table_exists(conn, "usage_attribution") && ensure_schema(conn).is_err() {
        return 0;
    }
    // 1) Carte optionnelle graph_id -> (roadmap_project, roadmap_item).
    let mut graph_roadmap: std::collections::HashMap<String, (String, String)> =
        std::collections::HashMap::new();
    if table_exists(conn, "native_delegation_graphs")
        && let Ok(mut gstmt) = conn.prepare(
            "SELECT graph_id,
                    COALESCE(json_extract(payload, '$.roadmap_ref.project_id'), json_extract(payload, '$.roadmap_ref.project'), ''),
                    COALESCE(json_extract(payload, '$.roadmap_ref.item_id'), json_extract(payload, '$.roadmap_ref.item'), '')
             FROM native_delegation_graphs",
        )
        && let Ok(rows) = gstmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
            ))
        })
    {
        for (gid, rp, ri) in rows.flatten() {
            graph_roadmap.insert(gid, (rp, ri));
        }
    }
    // 2) Carte task_id -> (graph_id, step_id).
    let mut task_graph: std::collections::HashMap<String, (String, String)> =
        std::collections::HashMap::new();
    if table_exists(conn, "native_delegation_graph_tasks")
        && let Ok(mut tstmt) =
            conn.prepare("SELECT task_id, graph_id, step_id FROM native_delegation_graph_tasks")
        && let Ok(rows) = tstmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
            ))
        })
    {
        for (tid, gid, sid) in rows.flatten() {
            task_graph.insert(tid, (gid, sid));
        }
    }

    let has_build_col = conn
        .prepare("PRAGMA table_info(native_delegations)")
        .ok()
        .and_then(|mut s| {
            s.query_map([], |r| r.get::<_, String>(1))
                .ok()
                .map(|rows| rows.filter_map(Result::ok).any(|c| c == "bridget_build_id"))
        })
        .unwrap_or(false);
    let build_expr = if has_build_col {
        "COALESCE(bridget_build_id, '')"
    } else {
        "''"
    };
    let sql = format!(
        "SELECT task_id,
                COALESCE(request_id, ''),
                {build_expr},
                COALESCE(json_extract(payload, '$.child'), ''),
                COALESCE(json_extract(payload, '$.remote_placement.machine_id'), ''),
                COALESCE(json_extract(payload, '$.cwd'), ''),
                COALESCE(json_extract(payload, '$.state'), ''),
                COALESCE(json_extract(payload, '$.workspace.branch'), ''),
                COALESCE(json_extract(payload, '$.workspace.base_commit'), ''),
                COALESCE(json_extract(payload, '$.workspace.head_commit'), json_extract(payload, '$.workspace.branch_commit'), ''),
                COALESCE(json_extract(payload, '$.workspace.commits[0].subject'), ''),
                COALESCE(CAST(json_extract(payload, '$.workspace.commit_count') AS INTEGER), 0),
                COALESCE(CAST(json_extract(payload, '$.created_at') AS INTEGER), 0),
                COALESCE(CAST(json_extract(payload, '$.updated_at') AS INTEGER), 0)
         FROM native_delegations
         WHERE COALESCE(json_extract(payload, '$.child'), '') != ''
         ORDER BY rowid ASC"
    );
    let Ok(mut stmt) = conn.prepare(&sql) else {
        return 0;
    };
    let Ok(mut upsert) = conn.prepare(
        "INSERT INTO usage_attribution (
            agent_id, task_id, request_id, build_id, project, machine,
            graph_id, step_id, roadmap_project, roadmap_item,
            task_state, branch, base_commit, head_commit, commit_subject,
            commits_count, first_seen_at, updated_at
         ) VALUES (
            ?1, ?2, ?3, ?4, ?5, ?6,
            ?7, ?8, ?9, ?10,
            ?11, ?12, ?13, ?14, ?15,
            ?16, ?17, ?18
         )
         ON CONFLICT(agent_id) DO UPDATE SET
            task_id = CASE WHEN excluded.task_id != '' THEN excluded.task_id ELSE usage_attribution.task_id END,
            request_id = CASE WHEN excluded.request_id != '' THEN excluded.request_id ELSE usage_attribution.request_id END,
            build_id = CASE WHEN excluded.build_id != '' THEN excluded.build_id ELSE usage_attribution.build_id END,
            project = CASE WHEN excluded.project != '' THEN excluded.project ELSE usage_attribution.project END,
            machine = CASE WHEN excluded.machine != '' THEN excluded.machine ELSE usage_attribution.machine END,
            graph_id = CASE WHEN excluded.graph_id != '' THEN excluded.graph_id ELSE usage_attribution.graph_id END,
            step_id = CASE WHEN excluded.step_id != '' THEN excluded.step_id ELSE usage_attribution.step_id END,
            roadmap_project = CASE WHEN excluded.roadmap_project != '' THEN excluded.roadmap_project ELSE usage_attribution.roadmap_project END,
            roadmap_item = CASE WHEN excluded.roadmap_item != '' THEN excluded.roadmap_item ELSE usage_attribution.roadmap_item END,
            task_state = CASE WHEN excluded.task_state != '' THEN excluded.task_state ELSE usage_attribution.task_state END,
            branch = CASE WHEN excluded.branch != '' THEN excluded.branch ELSE usage_attribution.branch END,
            base_commit = CASE WHEN excluded.base_commit != '' THEN excluded.base_commit ELSE usage_attribution.base_commit END,
            head_commit = CASE WHEN excluded.head_commit != '' THEN excluded.head_commit ELSE usage_attribution.head_commit END,
            commit_subject = CASE WHEN excluded.commit_subject != '' THEN excluded.commit_subject ELSE usage_attribution.commit_subject END,
            commits_count = MAX(usage_attribution.commits_count, excluded.commits_count),
            first_seen_at = CASE WHEN usage_attribution.first_seen_at > 0 AND excluded.first_seen_at > 0
                THEN MIN(usage_attribution.first_seen_at, excluded.first_seen_at)
                ELSE MAX(usage_attribution.first_seen_at, excluded.first_seen_at) END,
            updated_at = MAX(usage_attribution.updated_at, excluded.updated_at)",
    ) else {
        return 0;
    };

    let Ok(rows) = stmt.query_map([], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, String>(2)?,
            r.get::<_, String>(3)?,
            r.get::<_, String>(4)?,
            r.get::<_, String>(5)?,
            r.get::<_, String>(6)?,
            r.get::<_, String>(7)?,
            r.get::<_, String>(8)?,
            r.get::<_, String>(9)?,
            r.get::<_, String>(10)?,
            r.get::<_, i64>(11)?,
            r.get::<_, i64>(12)?,
            r.get::<_, i64>(13)?,
        ))
    }) else {
        return 0;
    };

    let mut synced = 0usize;
    for (
        task_id,
        request_id,
        build_id,
        agent_id,
        machine,
        cwd,
        task_state,
        branch,
        base_commit,
        head_commit,
        commit_subject,
        commits_count,
        created_at,
        updated_at,
    ) in rows.flatten()
    {
        let proj = short_project_name(&cwd);
        let (gid, sid) = task_graph
            .get(&task_id)
            .cloned()
            .unwrap_or_else(|| (String::new(), String::new()));
        let (rp, ri) = if !gid.is_empty() {
            graph_roadmap
                .get(&gid)
                .cloned()
                .unwrap_or_else(|| (String::new(), String::new()))
        } else {
            (String::new(), String::new())
        };
        let eff_first = if created_at > 0 { created_at } else { now };
        let eff_upd = if updated_at > 0 {
            updated_at
        } else {
            eff_first
        };
        let eff_commits = if commits_count > 0 {
            commits_count
        } else if !head_commit.is_empty() {
            1
        } else {
            0
        };
        if upsert
            .execute(params![
                agent_id,
                task_id,
                request_id,
                build_id,
                proj,
                machine,
                gid,
                sid,
                rp,
                ri,
                task_state,
                branch,
                base_commit,
                head_commit,
                commit_subject,
                eff_commits,
                eff_first,
                eff_upd,
            ])
            .is_ok()
        {
            synced += 1;
        }
    }
    synced
}

/// Enregistre l'observation d'un build Bridget au démarrage du daemon (journal des versions déployées).
pub fn record_build_seen(
    conn: &Connection,
    build_id: &str,
    package_version: &str,
    now: i64,
) -> rusqlite::Result<()> {
    let bid = build_id.trim();
    if bid.is_empty() {
        return Ok(());
    }
    conn.execute(
        "INSERT INTO bridget_build_history (build_id, package_version, first_seen_at, last_seen_at, starts_count)
         VALUES (?1, ?2, ?3, ?3, 1)
         ON CONFLICT(build_id) DO UPDATE SET
            package_version = CASE WHEN excluded.package_version != '' THEN excluded.package_version ELSE bridget_build_history.package_version END,
            first_seen_at = MIN(bridget_build_history.first_seen_at, excluded.first_seen_at),
            last_seen_at = MAX(bridget_build_history.last_seen_at, excluded.last_seen_at),
            starts_count = bridget_build_history.starts_count + 1",
        params![bid, package_version.trim(), now],
    )?;
    let _ = sync_usage_attribution_from_delegations(conn, now);
    Ok(())
}

/// Estimation indicative du coût équivalent API public en USD (référence par million de jetons,
/// distincte d'une facturation forfaitaire d'abonnement).
#[derive(Debug, Clone, Copy, Default)]
pub struct TokenCostBreakdown {
    pub priced: bool,
    pub input_usd: f64,
    pub output_usd: f64,
    pub cache_write_usd: f64,
    pub cache_read_usd: f64,
    pub total_usd: f64,
    pub cache_savings_usd: f64,
    pub fast_premium_usd: f64,
}

fn round_usd4(v: f64) -> f64 {
    (v * 10_000.0).round() / 10_000.0
}

/// Facteur indicatif applique aux appels en mode rapide (`service_tier = fast | priority`),
/// aligne sur la majoration x2 des paliers Priority/Fast publics.
const FAST_TIER_MULTIPLIER: f64 = 2.0;

pub fn estimate_tokens_cost_breakdown(
    model: &str,
    service_tier: Option<&str>,
    input: u64,
    output: u64,
    cache_write: u64,
    cache_read: u64,
) -> TokenCostBreakdown {
    let lower = model.to_ascii_lowercase();
    let tokens: Vec<&str> = lower
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|t| !t.is_empty())
        .collect();
    let has = |needle: &str| tokens.contains(&needle);
    if has("glm") || has("gclaude") {
        return TokenCostBreakdown {
            priced: false,
            ..Default::default()
        };
    }
    // Grille indicative publique API (USD / 1M jetons : entree, sortie, ecriture cache, lecture cache).
    // Seules les familles connues recoivent une estimation ; tout modele non reconnu renvoie `priced: false`.
    let rates = if has("opus") {
        Some((5.0, 25.0, 6.25, 0.50))
    } else if has("haiku") {
        Some((1.0, 5.0, 1.25, 0.10))
    } else if has("sonnet") || has("claude") || has("fable") {
        Some((3.0, 15.0, 3.75, 0.30))
    } else if has("mini") || has("nano") {
        Some((0.25, 2.0, 0.25, 0.025))
    } else if has("flash") || has("light") {
        Some((0.30, 2.50, 0.30, 0.03))
    } else if has("frontier") || has("astra") {
        Some((5.0, 25.0, 6.25, 0.50))
    } else if has("gemini") || has("neon") || has("carbon") || has("hydrogen") {
        Some((1.25, 10.0, 1.25, 0.125))
    } else if has("gpt") || has("codex") || has("sol") || has("o3") || has("o4") {
        Some((2.50, 10.0, 2.50, 0.25))
    } else {
        None
    };
    let Some((in_rate, out_rate, cw_rate, cr_rate)) = rates else {
        return TokenCostBreakdown {
            priced: false,
            ..Default::default()
        };
    };
    let is_fast = service_tier
        .map(|s| matches!(s.trim().to_ascii_lowercase().as_str(), "fast" | "priority"))
        .unwrap_or(false);
    let mult = if is_fast { FAST_TIER_MULTIPLIER } else { 1.0 };
    let base_in = (input as f64 * in_rate) / 1_000_000.0;
    let base_out = (output as f64 * out_rate) / 1_000_000.0;
    let base_cw = (cache_write as f64 * cw_rate) / 1_000_000.0;
    let base_cr = (cache_read as f64 * cr_rate) / 1_000_000.0;
    let base_tot = base_in + base_out + base_cw + base_cr;
    let savings = (cache_read as f64 * (in_rate - cr_rate).max(0.0) * mult) / 1_000_000.0;
    TokenCostBreakdown {
        priced: true,
        input_usd: base_in * mult,
        output_usd: base_out * mult,
        cache_write_usd: base_cw * mult,
        cache_read_usd: base_cr * mult,
        total_usd: base_tot * mult,
        cache_savings_usd: savings,
        fast_premium_usd: if is_fast { base_tot } else { 0.0 },
    }
}

pub fn estimate_tokens_cost_usd(
    model: &str,
    input: u64,
    output: u64,
    cache_write: u64,
    cache_read: u64,
) -> f64 {
    round_usd4(
        estimate_tokens_cost_breakdown(model, None, input, output, cache_write, cache_read)
            .total_usd,
    )
}

fn ensure_raw_columns(conn: &Connection) -> rusqlite::Result<()> {
    let mut existing = std::collections::BTreeSet::new();
    let mut stmt = conn.prepare("PRAGMA table_info(convergence_metrics_raw)")?;
    let rows = stmt.query_map([], |r| r.get::<_, String>(1))?;
    for col in rows {
        existing.insert(col?);
    }
    let additions = [
        ("bridget_build_id", "TEXT NOT NULL DEFAULT ''"),
        ("model_tier", "TEXT NOT NULL DEFAULT ''"),
        ("input_tokens", "INTEGER NOT NULL DEFAULT 0"),
        ("output_tokens", "INTEGER NOT NULL DEFAULT 0"),
        ("cache_creation_input_tokens", "INTEGER NOT NULL DEFAULT 0"),
        ("cache_read_input_tokens", "INTEGER NOT NULL DEFAULT 0"),
        ("blackboard_reads", "INTEGER NOT NULL DEFAULT 0"),
        ("blackboard_writes", "INTEGER NOT NULL DEFAULT 0"),
        ("roadmap_project", "TEXT NOT NULL DEFAULT ''"),
        ("roadmap_item", "TEXT NOT NULL DEFAULT ''"),
        ("usage_expected", "INTEGER"),
        ("usage_measured", "INTEGER"),
        ("pricing_version", "TEXT"),
        ("first_verifier_engine", "TEXT"),
        ("first_verifier_model", "TEXT"),
        ("first_approved", "INTEGER"),
    ];
    for (col, spec) in additions {
        if !existing.contains(col) {
            conn.execute(
                &format!("ALTER TABLE convergence_metrics_raw ADD COLUMN {col} {spec}"),
                [],
            )?;
        }
    }
    Ok(())
}

pub fn validate_policy(policy: &ConvergenceMetricsPolicy) -> Result<(), String> {
    if !(MIN_RAW_RETENTION_DAYS..=MAX_RAW_RETENTION_DAYS).contains(&policy.raw_retention_days) {
        return Err(format!(
            "raw_retention_days doit être compris entre {MIN_RAW_RETENTION_DAYS} et {MAX_RAW_RETENTION_DAYS}."
        ));
    }
    if !(MIN_DAILY_RETENTION_DAYS..=MAX_DAILY_RETENTION_DAYS).contains(&policy.daily_retention_days)
    {
        return Err(format!(
            "daily_retention_days doit être compris entre {MIN_DAILY_RETENTION_DAYS} et {MAX_DAILY_RETENTION_DAYS}."
        ));
    }
    if !(MIN_MONTHLY_RETENTION_MONTHS..=MAX_MONTHLY_RETENTION_MONTHS)
        .contains(&policy.monthly_retention_months)
    {
        return Err(format!(
            "monthly_retention_months doit être compris entre {MIN_MONTHLY_RETENTION_MONTHS} et {MAX_MONTHLY_RETENTION_MONTHS}."
        ));
    }
    if !(MIN_GRAPH_RETENTION_DAYS..=MAX_GRAPH_RETENTION_DAYS).contains(&policy.graph_retention_days)
    {
        return Err(format!(
            "graph_retention_days doit être compris entre {MIN_GRAPH_RETENTION_DAYS} et {MAX_GRAPH_RETENTION_DAYS}."
        ));
    }
    if !(MIN_MAX_RAW_ROWS..=MAX_MAX_RAW_ROWS).contains(&policy.max_raw_rows) {
        return Err(format!(
            "max_raw_rows doit être compris entre {MIN_MAX_RAW_ROWS} et {MAX_MAX_RAW_ROWS}."
        ));
    }
    if policy.daily_retention_days < policy.raw_retention_days {
        return Err(format!(
            "Invariant violé : daily_retention_days ({}) doit être >= raw_retention_days ({}).",
            policy.daily_retention_days, policy.raw_retention_days
        ));
    }
    if policy.monthly_retention_months.saturating_mul(31) <= policy.daily_retention_days {
        return Err(format!(
            "Invariant violé : monthly_retention_months * 31 ({}) doit être strictement supérieur à daily_retention_days ({}).",
            policy.monthly_retention_months.saturating_mul(31),
            policy.daily_retention_days
        ));
    }
    Ok(())
}

pub fn load_policy(conn: &Connection) -> Result<ConvergenceMetricsPolicy, String> {
    let row = conn
        .query_row(
            "SELECT raw_retention_days, daily_retention_days, monthly_retention_months, graph_retention_days, max_raw_rows, updated_at
             FROM convergence_metrics_policy WHERE id = 1",
            [],
            |r| {
                Ok(ConvergenceMetricsPolicy {
                    raw_retention_days: r.get(0)?,
                    daily_retention_days: r.get(1)?,
                    monthly_retention_months: r.get(2)?,
                    graph_retention_days: r.get(3)?,
                    max_raw_rows: r.get(4)?,
                    updated_at: r.get(5)?,
                })
            },
        )
        .optional()
        .map_err(|e| e.to_string())?;
    Ok(row.unwrap_or_default())
}

pub fn update_policy(
    conn: &Connection,
    update: &ConvergenceMetricsPolicyUpdate,
    now: i64,
) -> Result<ConvergenceMetricsPolicy, String> {
    let mut policy = load_policy(conn)?;
    if let Some(v) = update.raw_retention_days {
        policy.raw_retention_days = v;
    }
    if let Some(v) = update.daily_retention_days {
        policy.daily_retention_days = v;
    }
    if let Some(v) = update.monthly_retention_months {
        policy.monthly_retention_months = v;
    }
    if let Some(v) = update.graph_retention_days {
        policy.graph_retention_days = v;
    }
    if let Some(v) = update.max_raw_rows {
        policy.max_raw_rows = v;
    }
    policy.updated_at = now;
    validate_policy(&policy)?;
    conn.execute(
        "INSERT INTO convergence_metrics_policy
            (id, raw_retention_days, daily_retention_days, monthly_retention_months, graph_retention_days, max_raw_rows, updated_at)
         VALUES (1, ?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT(id) DO UPDATE SET
            raw_retention_days = excluded.raw_retention_days,
            daily_retention_days = excluded.daily_retention_days,
            monthly_retention_months = excluded.monthly_retention_months,
            graph_retention_days = excluded.graph_retention_days,
            max_raw_rows = excluded.max_raw_rows,
            updated_at = excluded.updated_at",
        params![
            policy.raw_retention_days,
            policy.daily_retention_days,
            policy.monthly_retention_months,
            policy.graph_retention_days,
            policy.max_raw_rows,
            policy.updated_at,
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok(policy)
}

/// Insère une ligne brute dans la transaction courante (appelé atomiquement avec `save_graph`)
/// et met à jour l'agrégat durable par version Bridget (`graph_build_metrics`) uniquement si
/// la ligne brute est nouvellement insérée (zéro double comptage garanti).
pub fn insert_raw_in_tx(conn: &Connection, row: &ConvergenceMetricRawRow) -> Result<(), String> {
    let duration = row.duration_secs.max(0);
    let inserted = conn
        .execute(
            "INSERT OR IGNORE INTO convergence_metrics_raw (
                graph_id, step_id, project, bridget_build_id, model_tier,
                producer_engine, producer_model, verifier_engine, verifier_model,
                verifier_orthogonal, outcome, iterations_used, tier1_iterations,
                tier2_iterations, tier_escalated, gate_configured, gate_runs,
                gate_failures, gate_saved_verifier_calls, stagnation_saved_iterations,
                duration_secs, input_tokens, output_tokens, cache_creation_input_tokens,
                cache_read_input_tokens, blackboard_reads, blackboard_writes,
                roadmap_project, roadmap_item, finished_at, usage_expected, usage_measured, pricing_version,
                first_verifier_engine, first_verifier_model, first_approved
             ) VALUES (
                ?1, ?2, ?3, ?4, ?5,
                ?6, ?7, ?8, ?9,
                ?10, ?11, ?12, ?13,
                ?14, ?15, ?16, ?17,
                ?18, ?19, ?20,
                ?21, ?22, ?23, ?24,
                ?25, ?26, ?27,
                ?28, ?29, ?30, ?31, ?32, ?33, ?34, ?35, ?36
             )",
            params![
                row.graph_id,
                row.step_id,
                row.project,
                row.bridget_build_id,
                row.model_tier,
                row.producer_engine,
                row.producer_model,
                row.verifier_engine,
                row.verifier_model,
                i32::from(row.verifier_orthogonal),
                row.outcome,
                row.iterations_used,
                row.tier1_iterations,
                row.tier2_iterations,
                i32::from(row.tier_escalated),
                i32::from(row.gate_configured),
                row.gate_runs,
                row.gate_failures,
                row.gate_saved_verifier_calls,
                row.stagnation_saved_iterations,
                duration,
                row.input_tokens as i64,
                row.output_tokens as i64,
                row.cache_creation_input_tokens as i64,
                row.cache_read_input_tokens as i64,
                row.blackboard_reads,
                row.blackboard_writes,
                row.roadmap_project,
                row.roadmap_item,
                row.finished_at,
                row.usage_expected,
                row.usage_measured,
                "indicatif-2026-12-11",
                row.first_verifier_engine,
                row.first_verifier_model,
                row.first_approved,
            ],
        )
        .map_err(|e| e.to_string())?;
    if inserted > 0 {
        let is_success = i64::from(matches!(row.outcome.as_str(), "approved" | "completed"));
        let is_budget_stop = i64::from(row.outcome == "budget_exhausted");
        conn.execute(
            "INSERT INTO graph_build_metrics (
                bridget_build_id, project, model_tier,
                steps_count, approved_count, budget_exhausted_count, tier_escalated_count,
                total_iterations, total_gate_runs, total_gate_saved_verifier_calls,
                total_stagnation_saved_iterations, total_duration_secs,
                total_input_tokens, total_output_tokens, total_cache_creation_tokens,
                total_cache_read_tokens, total_blackboard_reads, total_blackboard_writes,
                first_seen_at, last_seen_at
             ) VALUES (
                ?1, ?2, ?3,
                1, ?4, ?5, ?6,
                ?7, ?8, ?9,
                ?10, ?11,
                ?12, ?13, ?14,
                ?15, ?16, ?17,
                ?18, ?18
             )
             ON CONFLICT(bridget_build_id, project, model_tier) DO UPDATE SET
                steps_count = steps_count + 1,
                approved_count = approved_count + excluded.approved_count,
                budget_exhausted_count = budget_exhausted_count + excluded.budget_exhausted_count,
                tier_escalated_count = tier_escalated_count + excluded.tier_escalated_count,
                total_iterations = total_iterations + excluded.total_iterations,
                total_gate_runs = total_gate_runs + excluded.total_gate_runs,
                total_gate_saved_verifier_calls = total_gate_saved_verifier_calls + excluded.total_gate_saved_verifier_calls,
                total_stagnation_saved_iterations = total_stagnation_saved_iterations + excluded.total_stagnation_saved_iterations,
                total_duration_secs = total_duration_secs + excluded.total_duration_secs,
                total_input_tokens = total_input_tokens + excluded.total_input_tokens,
                total_output_tokens = total_output_tokens + excluded.total_output_tokens,
                total_cache_creation_tokens = total_cache_creation_tokens + excluded.total_cache_creation_tokens,
                total_cache_read_tokens = total_cache_read_tokens + excluded.total_cache_read_tokens,
                total_blackboard_reads = total_blackboard_reads + excluded.total_blackboard_reads,
                total_blackboard_writes = total_blackboard_writes + excluded.total_blackboard_writes,
                first_seen_at = MIN(first_seen_at, excluded.first_seen_at),
                last_seen_at = MAX(last_seen_at, excluded.last_seen_at)",
            params![
                row.bridget_build_id,
                row.project,
                row.model_tier,
                is_success,
                is_budget_stop,
                i64::from(row.tier_escalated),
                i64::from(row.iterations_used),
                i64::from(row.gate_runs),
                i64::from(row.gate_saved_verifier_calls),
                i64::from(row.stagnation_saved_iterations),
                duration,
                row.input_tokens as i64,
                row.output_tokens as i64,
                row.cache_creation_input_tokens as i64,
                row.cache_read_input_tokens as i64,
                i64::from(row.blackboard_reads),
                i64::from(row.blackboard_writes),
                row.finished_at,
            ],
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Convertit un horodatage Unix (secondes UTC) en `(YYYY-MM-DD, YYYY-MM)` sans dépendance externe.
pub fn unix_to_utc_day_month(ts: i64) -> (String, String) {
    let days = ts.div_euclid(86_400);
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    (format!("{y:04}-{m:02}-{d:02}"), format!("{y:04}-{m:02}"))
}

fn subtract_months_utc(ts: i64, months: u32) -> String {
    let (_, ym) = unix_to_utc_day_month(ts);
    let mut parts = ym.split('-');
    let year: i64 = parts.next().and_then(|s| s.parse().ok()).unwrap_or(1970);
    let month: i64 = parts.next().and_then(|s| s.parse().ok()).unwrap_or(1);
    let total = year * 12 + (month - 1) - i64::from(months);
    let cut_y = total.div_euclid(12);
    let cut_m = total.rem_euclid(12) + 1;
    format!("{cut_y:04}-{cut_m:02}")
}

/// Exécute en une transaction SQLite atomique le rollup multi-paliers façon Time Machine :
/// 1) `raw -> daily` (âge > `raw_retention_days` ou surplus au-delà de `max_raw_rows`),
/// 2) `daily -> monthly` (âge > `daily_retention_days`),
/// 3) purge `monthly` (âge > `monthly_retention_months`),
/// 4) purge des graphes terminaux anciens (`notice_sent = 1`, âge > `graph_retention_days`) + leurs liaisons.
pub fn run_rollup_and_purge(
    conn: &mut Connection,
    now: i64,
) -> Result<ConvergenceMaintenanceReport, String> {
    let policy = load_policy(conn)?;
    let raw_cutoff = now.saturating_sub(i64::from(policy.raw_retention_days) * 86_400);
    let (daily_cutoff_day, _) =
        unix_to_utc_day_month(now.saturating_sub(i64::from(policy.daily_retention_days) * 86_400));
    let monthly_cutoff = subtract_months_utc(now, policy.monthly_retention_months);
    let graph_cutoff = now.saturating_sub(i64::from(policy.graph_retention_days) * 86_400);

    let tx = conn.transaction().map_err(|e| e.to_string())?;
    let mut report = ConvergenceMaintenanceReport::default();

    // 1) Sélection exacte des lignes brutes à agréger dans une table temporaire de rowids.
    tx.execute_batch(
        "CREATE TEMP TABLE IF NOT EXISTS _conv_raw_batch(rid INTEGER PRIMARY KEY);
         DELETE FROM _conv_raw_batch;",
    )
    .map_err(|e| e.to_string())?;

    // Par âge
    tx.execute(
        "INSERT OR IGNORE INTO _conv_raw_batch(rid)
         SELECT rowid FROM convergence_metrics_raw
         WHERE finished_at < ?1
         ORDER BY finished_at ASC
         LIMIT ?2",
        params![raw_cutoff, ROLLUP_BATCH_LIMIT as i64],
    )
    .map_err(|e| e.to_string())?;

    // Par volume (`max_raw_rows`) sur les lignes restantes
    let remaining_raw: i64 = tx
        .query_row(
            "SELECT COUNT(*) FROM convergence_metrics_raw
             WHERE rowid NOT IN (SELECT rid FROM _conv_raw_batch)",
            [],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    if remaining_raw > i64::from(policy.max_raw_rows) {
        let excess =
            (remaining_raw - i64::from(policy.max_raw_rows)).min(ROLLUP_BATCH_LIMIT as i64);
        tx.execute(
            "INSERT OR IGNORE INTO _conv_raw_batch(rid)
             SELECT rowid FROM convergence_metrics_raw
             WHERE rowid NOT IN (SELECT rid FROM _conv_raw_batch)
             ORDER BY finished_at ASC
             LIMIT ?1",
            params![excess],
        )
        .map_err(|e| e.to_string())?;
    }

    let raw_count: i64 = tx
        .query_row("SELECT COUNT(*) FROM _conv_raw_batch", [], |r| r.get(0))
        .map_err(|e| e.to_string())?;
    if raw_count > 0 {
        tx.execute(
            "INSERT INTO convergence_metrics_daily (
                day_utc, project, producer_engine, producer_model, verifier_engine, verifier_model, outcome,
                steps_count, approved_count, tier_escalated_count, orthogonal_count,
                total_iterations, total_tier1_iterations, total_tier2_iterations,
                total_gate_runs, total_gate_failures, total_gate_saved_verifier_calls,
                total_stagnation_saved_iterations, total_duration_secs, min_duration_secs, max_duration_secs, updated_at
             )
             SELECT
                strftime('%Y-%m-%d', finished_at, 'unixepoch') AS day_utc,
                project, producer_engine, producer_model, verifier_engine, verifier_model, outcome,
                COUNT(*),
                SUM(CASE WHEN outcome IN ('approved', 'completed') THEN 1 ELSE 0 END),
                SUM(tier_escalated),
                SUM(verifier_orthogonal),
                SUM(iterations_used),
                SUM(tier1_iterations),
                SUM(tier2_iterations),
                SUM(gate_runs),
                SUM(gate_failures),
                SUM(gate_saved_verifier_calls),
                SUM(stagnation_saved_iterations),
                SUM(duration_secs),
                MIN(duration_secs),
                MAX(duration_secs),
                ?1
             FROM convergence_metrics_raw
             WHERE rowid IN (SELECT rid FROM _conv_raw_batch)
             GROUP BY day_utc, project, producer_engine, producer_model, verifier_engine, verifier_model, outcome
             ON CONFLICT(day_utc, project, producer_engine, producer_model, verifier_engine, verifier_model, outcome)
             DO UPDATE SET
                steps_count = steps_count + excluded.steps_count,
                approved_count = approved_count + excluded.approved_count,
                tier_escalated_count = tier_escalated_count + excluded.tier_escalated_count,
                orthogonal_count = orthogonal_count + excluded.orthogonal_count,
                total_iterations = total_iterations + excluded.total_iterations,
                total_tier1_iterations = total_tier1_iterations + excluded.total_tier1_iterations,
                total_tier2_iterations = total_tier2_iterations + excluded.total_tier2_iterations,
                total_gate_runs = total_gate_runs + excluded.total_gate_runs,
                total_gate_failures = total_gate_failures + excluded.total_gate_failures,
                total_gate_saved_verifier_calls = total_gate_saved_verifier_calls + excluded.total_gate_saved_verifier_calls,
                total_stagnation_saved_iterations = total_stagnation_saved_iterations + excluded.total_stagnation_saved_iterations,
                total_duration_secs = total_duration_secs + excluded.total_duration_secs,
                min_duration_secs = MIN(min_duration_secs, excluded.min_duration_secs),
                max_duration_secs = MAX(max_duration_secs, excluded.max_duration_secs),
                updated_at = excluded.updated_at",
            params![now],
        )
        .map_err(|e| e.to_string())?;
        let deleted = tx
            .execute(
                "DELETE FROM convergence_metrics_raw WHERE rowid IN (SELECT rid FROM _conv_raw_batch)",
                [],
            )
            .map_err(|e| e.to_string())?;
        report.raw_rolled_to_daily = deleted;
    }

    // 2) Rollup exact `daily -> monthly` via table temporaire de rowids.
    tx.execute_batch(
        "CREATE TEMP TABLE IF NOT EXISTS _conv_daily_batch(rid INTEGER PRIMARY KEY);
         DELETE FROM _conv_daily_batch;",
    )
    .map_err(|e| e.to_string())?;
    tx.execute(
        "INSERT INTO _conv_daily_batch(rid)
         SELECT rowid FROM convergence_metrics_daily
         WHERE day_utc < ?1
         ORDER BY day_utc ASC
         LIMIT ?2",
        params![daily_cutoff_day, ROLLUP_BATCH_LIMIT as i64],
    )
    .map_err(|e| e.to_string())?;
    let daily_count: i64 = tx
        .query_row("SELECT COUNT(*) FROM _conv_daily_batch", [], |r| r.get(0))
        .map_err(|e| e.to_string())?;
    if daily_count > 0 {
        tx.execute(
            "INSERT INTO convergence_metrics_monthly (
                month_utc, project, producer_engine, producer_model, verifier_engine, verifier_model, outcome,
                steps_count, approved_count, tier_escalated_count, orthogonal_count,
                total_iterations, total_tier1_iterations, total_tier2_iterations,
                total_gate_runs, total_gate_failures, total_gate_saved_verifier_calls,
                total_stagnation_saved_iterations, total_duration_secs, min_duration_secs, max_duration_secs, updated_at
             )
             SELECT
                substr(day_utc, 1, 7) AS month_utc,
                project, producer_engine, producer_model, verifier_engine, verifier_model, outcome,
                SUM(steps_count),
                SUM(approved_count),
                SUM(tier_escalated_count),
                SUM(orthogonal_count),
                SUM(total_iterations),
                SUM(total_tier1_iterations),
                SUM(total_tier2_iterations),
                SUM(total_gate_runs),
                SUM(total_gate_failures),
                SUM(total_gate_saved_verifier_calls),
                SUM(total_stagnation_saved_iterations),
                SUM(total_duration_secs),
                MIN(min_duration_secs),
                MAX(max_duration_secs),
                ?1
             FROM convergence_metrics_daily
             WHERE rowid IN (SELECT rid FROM _conv_daily_batch)
             GROUP BY month_utc, project, producer_engine, producer_model, verifier_engine, verifier_model, outcome
             ON CONFLICT(month_utc, project, producer_engine, producer_model, verifier_engine, verifier_model, outcome)
             DO UPDATE SET
                steps_count = steps_count + excluded.steps_count,
                approved_count = approved_count + excluded.approved_count,
                tier_escalated_count = tier_escalated_count + excluded.tier_escalated_count,
                orthogonal_count = orthogonal_count + excluded.orthogonal_count,
                total_iterations = total_iterations + excluded.total_iterations,
                total_tier1_iterations = total_tier1_iterations + excluded.total_tier1_iterations,
                total_tier2_iterations = total_tier2_iterations + excluded.total_tier2_iterations,
                total_gate_runs = total_gate_runs + excluded.total_gate_runs,
                total_gate_failures = total_gate_failures + excluded.total_gate_failures,
                total_gate_saved_verifier_calls = total_gate_saved_verifier_calls + excluded.total_gate_saved_verifier_calls,
                total_stagnation_saved_iterations = total_stagnation_saved_iterations + excluded.total_stagnation_saved_iterations,
                total_duration_secs = total_duration_secs + excluded.total_duration_secs,
                min_duration_secs = MIN(min_duration_secs, excluded.min_duration_secs),
                max_duration_secs = MAX(max_duration_secs, excluded.max_duration_secs),
                updated_at = excluded.updated_at",
            params![now],
        )
        .map_err(|e| e.to_string())?;
        let deleted = tx
            .execute(
                "DELETE FROM convergence_metrics_daily WHERE rowid IN (SELECT rid FROM _conv_daily_batch)",
                [],
            )
            .map_err(|e| e.to_string())?;
        report.daily_rolled_to_monthly = deleted;
    }

    // 3) Purge des agrégats mensuels expirés.
    report.monthly_purged = tx
        .execute(
            "DELETE FROM convergence_metrics_monthly WHERE month_utc < ?1",
            params![monthly_cutoff],
        )
        .map_err(|e| e.to_string())?;

    // 4) Purge des graphes terminaux anciens dont l'avis parent est remis (`notice_sent = 1`)
    //    et de leurs liaisons `native_delegation_graph_tasks` dans la même transaction.
    tx.execute_batch(
        "CREATE TEMP TABLE IF NOT EXISTS _conv_graph_purge(graph_id TEXT PRIMARY KEY);
         DELETE FROM _conv_graph_purge;",
    )
    .map_err(|e| e.to_string())?;
    tx.execute(
        "INSERT INTO _conv_graph_purge(graph_id)
         SELECT graph_id FROM native_delegation_graphs
         WHERE state != 'running'
           AND updated_at < ?1
           AND json_extract(payload, '$.notice_sent') = 1
         ORDER BY updated_at ASC
         LIMIT ?2",
        params![graph_cutoff, GRAPH_PURGE_BATCH_LIMIT as i64],
    )
    .map_err(|e| e.to_string())?;
    tx.execute(
        "DELETE FROM native_delegation_graph_tasks
         WHERE graph_id IN (SELECT graph_id FROM _conv_graph_purge)",
        [],
    )
    .map_err(|e| e.to_string())?;
    report.graphs_purged = tx
        .execute(
            "DELETE FROM native_delegation_graphs
             WHERE graph_id IN (SELECT graph_id FROM _conv_graph_purge)",
            [],
        )
        .map_err(|e| e.to_string())?;

    tx.commit().map_err(|e| e.to_string())?;
    Ok(report)
}

#[derive(Debug, Clone, Default)]
struct BuildAgg {
    key: String,
    steps: i64,
    approved: i64,
    budget_stops: i64,
    tier_escalated: i64,
    total_iterations: i64,
    gate_saved: i64,
    total_duration_secs: i64,
    input_tokens: i64,
    output_tokens: i64,
    cache_creation_tokens: i64,
    cache_read_tokens: i64,
    blackboard_reads: i64,
    blackboard_writes: i64,
    last_seen_at: i64,
}

impl BuildAgg {
    fn facturable_tokens(&self) -> i64 {
        self.input_tokens
            .saturating_add(self.output_tokens)
            .saturating_add(self.cache_creation_tokens)
    }

    fn avg_facturable_per_step(&self) -> i64 {
        if self.steps > 0 {
            self.facturable_tokens() / self.steps
        } else {
            0
        }
    }

    fn approval_rate_pct(&self) -> i64 {
        if self.steps > 0 {
            (self.approved * 100) / self.steps
        } else {
            0
        }
    }

    fn cache_hit_ratio_pct(&self) -> i64 {
        let prompt_total = self
            .input_tokens
            .saturating_add(self.cache_creation_tokens)
            .saturating_add(self.cache_read_tokens);
        if prompt_total > 0 {
            (self.cache_read_tokens * 100) / prompt_total
        } else {
            0
        }
    }

    fn avg_duration_secs(&self) -> i64 {
        if self.steps > 0 {
            self.total_duration_secs / self.steps
        } else {
            0
        }
    }

    fn to_json(&self, key_field: &str) -> Value {
        let model_hint = if key_field == "model_tier" {
            self.key.as_str()
        } else {
            "standard"
        };
        let estimated_usd = estimate_tokens_cost_usd(
            model_hint,
            self.input_tokens.max(0) as u64,
            self.output_tokens.max(0) as u64,
            self.cache_creation_tokens.max(0) as u64,
            self.cache_read_tokens.max(0) as u64,
        );
        json!({
            key_field: self.key,
            "steps": self.steps,
            "approved": self.approved,
            "approval_rate_pct": self.approval_rate_pct(),
            "budget_stops": self.budget_stops,
            "tier_escalated": self.tier_escalated,
            "avg_iterations_x10": if self.steps > 0 { (self.total_iterations * 10) / self.steps } else { 0 },
            "avg_duration_secs": self.avg_duration_secs(),
            "gate_saved_verifier_calls": self.gate_saved,
            "input_tokens": self.input_tokens,
            "output_tokens": self.output_tokens,
            "cache_creation_input_tokens": self.cache_creation_tokens,
            "cache_read_input_tokens": self.cache_read_tokens,
            "facturable_tokens": self.facturable_tokens(),
            "avg_facturable_tokens_per_step": self.avg_facturable_per_step(),
            "cache_hit_ratio_pct": self.cache_hit_ratio_pct(),
            "estimated_api_equiv_usd": estimated_usd,
            "blackboard_reads": self.blackboard_reads,
            "blackboard_writes": self.blackboard_writes,
            "last_seen_at": self.last_seen_at,
        })
    }
}

#[derive(Debug, Clone, Default)]
struct FleetBuildAgg {
    build_id: String,
    tasks_total: i64,
    succeeded: i64,
    failed: i64,
    cancelled: i64,
    in_progress: i64,
    finished_count: i64,
    total_duration_secs: i64,
    input_tokens: u64,
    output_tokens: u64,
    cache_creation_tokens: u64,
    cache_read_tokens: u64,
    estimated_api_equiv_usd: f64,
    first_seen_at: i64,
    last_seen_at: i64,
}

impl FleetBuildAgg {
    fn facturable_tokens(&self) -> u64 {
        self.input_tokens
            .saturating_add(self.output_tokens)
            .saturating_add(self.cache_creation_tokens)
    }

    fn avg_facturable_per_task(&self) -> i64 {
        if self.tasks_total > 0 {
            (self.facturable_tokens() / self.tasks_total as u64) as i64
        } else {
            0
        }
    }

    fn success_rate_pct(&self) -> i64 {
        let terminal = self.succeeded + self.failed + self.cancelled;
        if terminal > 0 {
            (self.succeeded * 100) / terminal
        } else {
            0
        }
    }

    fn cache_hit_ratio_pct(&self) -> i64 {
        let prompt_total = self
            .input_tokens
            .saturating_add(self.cache_creation_tokens)
            .saturating_add(self.cache_read_tokens);
        if prompt_total > 0 {
            ((self.cache_read_tokens * 100) / prompt_total) as i64
        } else {
            0
        }
    }

    fn avg_duration_secs(&self) -> i64 {
        if self.finished_count > 0 {
            self.total_duration_secs / self.finished_count
        } else {
            0
        }
    }

    fn to_json(&self) -> Value {
        let usd = (self.estimated_api_equiv_usd * 10_000.0).round() / 10_000.0;
        let avg_usd = if self.tasks_total > 0 {
            ((usd / self.tasks_total as f64) * 10_000.0).round() / 10_000.0
        } else {
            0.0
        };
        json!({
            "bridget_build_id": self.build_id,
            "tasks_total": self.tasks_total,
            "succeeded": self.succeeded,
            "failed": self.failed,
            "cancelled": self.cancelled,
            "in_progress": self.in_progress,
            "success_rate_pct": self.success_rate_pct(),
            "avg_duration_secs": self.avg_duration_secs(),
            "input_tokens": self.input_tokens,
            "output_tokens": self.output_tokens,
            "cache_creation_input_tokens": self.cache_creation_tokens,
            "cache_read_input_tokens": self.cache_read_tokens,
            "facturable_tokens": self.facturable_tokens(),
            "avg_facturable_tokens_per_task": self.avg_facturable_per_task(),
            "cache_hit_ratio_pct": self.cache_hit_ratio_pct(),
            "estimated_api_equiv_usd": usd,
            "avg_estimated_api_equiv_usd_per_task": avg_usd,
            "first_seen_at": self.first_seen_at,
            "last_seen_at": self.last_seen_at,
        })
    }
}

fn table_exists(conn: &Connection, name: &str) -> bool {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1)",
        params![name],
        |r| r.get::<_, i64>(0),
    )
    .unwrap_or(0)
        == 1
}

fn query_build_history(conn: &Connection) -> Vec<Value> {
    if !table_exists(conn, "bridget_build_history") {
        return Vec::new();
    }
    let Ok(mut stmt) = conn.prepare(
        "SELECT build_id, package_version, first_seen_at, last_seen_at, starts_count
         FROM bridget_build_history
         ORDER BY last_seen_at DESC
         LIMIT 32",
    ) else {
        return Vec::new();
    };
    stmt.query_map([], |r| {
        Ok(json!({
            "build_id": r.get::<_, String>(0)?,
            "package_version": r.get::<_, String>(1)?,
            "first_seen_at": r.get::<_, i64>(2)?,
            "last_seen_at": r.get::<_, i64>(3)?,
            "starts_count": r.get::<_, i64>(4)?,
        }))
    })
    .ok()
    .map(|iter| iter.filter_map(Result::ok).collect())
    .unwrap_or_default()
}

fn query_fleet_tasks_by_build(conn: &Connection, since_ts: i64) -> Vec<FleetBuildAgg> {
    if !table_exists(conn, "native_delegations") {
        return Vec::new();
    }
    let has_build_col = conn
        .prepare("PRAGMA table_info(native_delegations)")
        .ok()
        .and_then(|mut s| {
            s.query_map([], |r| r.get::<_, String>(1))
                .ok()
                .map(|rows| rows.filter_map(Result::ok).any(|c| c == "bridget_build_id"))
        })
        .unwrap_or(false);
    let build_expr = if has_build_col {
        "COALESCE(NULLIF(bridget_build_id, ''), 'legacy_pre_371')"
    } else {
        "'legacy_pre_371'"
    };
    let sql = format!(
        "SELECT {build_expr},
                COALESCE(json_extract(payload, '$.state'), ''),
                COALESCE(CAST(json_extract(payload, '$.created_at') AS INTEGER), 0),
                COALESCE(CAST(json_extract(payload, '$.completed_at') AS INTEGER), CAST(json_extract(payload, '$.updated_at') AS INTEGER), 0),
                COALESCE(json_extract(payload, '$.child'), ''),
                COALESCE(json_extract(payload, '$.child_instance'), ''),
                COALESCE(
                    json_extract(payload, '$.request.AutoDelegateV2.model'),
                    json_extract(payload, '$.request.Delegate.model'),
                    json_extract(payload, '$.definition.command'),
                    ''
                )
         FROM native_delegations
         WHERE COALESCE(CAST(json_extract(payload, '$.created_at') AS INTEGER), 0) >= ?1"
    );
    let Ok(mut stmt) = conn.prepare(&sql) else {
        return Vec::new();
    };
    let has_exec_usage =
        table_exists(conn, "executions") && table_exists(conn, "execution_usage_totals");
    let has_usage_samples = table_exists(conn, "usage_samples");
    let mut by_build: std::collections::BTreeMap<String, FleetBuildAgg> =
        std::collections::BTreeMap::new();

    let rows: Vec<(String, String, i64, i64, String, String, String)> = stmt
        .query_map(params![since_ts], |r| {
            Ok((
                r.get(0)?,
                r.get(1)?,
                r.get(2)?,
                r.get(3)?,
                r.get(4)?,
                r.get(5)?,
                r.get(6)?,
            ))
        })
        .ok()
        .map(|it| it.filter_map(Result::ok).collect())
        .unwrap_or_default();

    for (build_id, state, created_at, end_at, child, child_instance, model) in rows {
        let entry = by_build
            .entry(build_id.clone())
            .or_insert_with(|| FleetBuildAgg {
                build_id: build_id.clone(),
                first_seen_at: created_at,
                last_seen_at: created_at,
                ..Default::default()
            });
        entry.tasks_total += 1;
        if created_at > 0 && (entry.first_seen_at == 0 || created_at < entry.first_seen_at) {
            entry.first_seen_at = created_at;
        }
        if created_at > entry.last_seen_at {
            entry.last_seen_at = created_at;
        }
        match state.as_str() {
            "result_available" | "completed" => {
                entry.succeeded += 1;
                if end_at >= created_at && created_at > 0 {
                    entry.finished_count += 1;
                    entry.total_duration_secs += end_at - created_at;
                }
            }
            "failed" => {
                entry.failed += 1;
                if end_at >= created_at && created_at > 0 {
                    entry.finished_count += 1;
                    entry.total_duration_secs += end_at - created_at;
                }
            }
            "cancelled" => {
                entry.cancelled += 1;
                if end_at >= created_at && created_at > 0 {
                    entry.finished_count += 1;
                    entry.total_duration_secs += end_at - created_at;
                }
            }
            _ => {
                entry.in_progress += 1;
            }
        }

        let mut tokens: Option<(u64, u64, u64, u64)> = None;
        if has_exec_usage
            && !child_instance.is_empty()
            && let Ok((inp, out, cw, cr)) = conn.query_row(
                "SELECT COALESCE(SUM(u.input_tokens), 0),
                        COALESCE(SUM(u.output_tokens), 0),
                        COALESCE(SUM(u.cache_creation_input_tokens), 0),
                        COALESCE(SUM(u.cache_read_input_tokens), 0)
                 FROM execution_usage_totals u
                 JOIN executions e ON e.execution_id = u.execution_id
                 WHERE e.agent_instance_id = ?1",
                params![child_instance],
                |r| {
                    Ok((
                        r.get::<_, i64>(0)?.max(0) as u64,
                        r.get::<_, i64>(1)?.max(0) as u64,
                        r.get::<_, i64>(2)?.max(0) as u64,
                        r.get::<_, i64>(3)?.max(0) as u64,
                    ))
                },
            )
            && (inp > 0 || out > 0 || cw > 0 || cr > 0)
        {
            tokens = Some((inp, out, cw, cr));
        }
        if tokens.is_none()
            && has_usage_samples
            && !child.is_empty()
            && let Ok((inp, out, cw, cr)) = conn.query_row(
                "SELECT COALESCE(SUM(input_tokens), 0),
                        COALESCE(SUM(output_tokens), 0),
                        COALESCE(SUM(cache_creation_input_tokens), 0),
                        COALESCE(SUM(cache_read_input_tokens), 0)
                 FROM usage_samples
                 WHERE agent = ?1
                   AND observed_at >= ?2
                   AND (?3 <= 0 OR observed_at <= ?3)",
                params![
                    child,
                    created_at,
                    if end_at >= created_at && created_at > 0 {
                        end_at.saturating_add(60)
                    } else {
                        0
                    }
                ],
                |r| {
                    Ok((
                        r.get::<_, i64>(0)?.max(0) as u64,
                        r.get::<_, i64>(1)?.max(0) as u64,
                        r.get::<_, i64>(2)?.max(0) as u64,
                        r.get::<_, i64>(3)?.max(0) as u64,
                    ))
                },
            )
            && (inp > 0 || out > 0 || cw > 0 || cr > 0)
        {
            tokens = Some((inp, out, cw, cr));
        }
        if let Some((inp, out, cw, cr)) = tokens {
            entry.input_tokens = entry.input_tokens.saturating_add(inp);
            entry.output_tokens = entry.output_tokens.saturating_add(out);
            entry.cache_creation_tokens = entry.cache_creation_tokens.saturating_add(cw);
            entry.cache_read_tokens = entry.cache_read_tokens.saturating_add(cr);
            entry.estimated_api_equiv_usd += estimate_tokens_cost_usd(&model, inp, out, cw, cr);
        }
    }

    let mut list: Vec<FleetBuildAgg> = by_build.into_values().collect();
    list.sort_by(|a, b| b.last_seen_at.cmp(&a.last_seen_at));
    list
}

fn query_build_or_tier_agg(
    conn: &Connection,
    group_col: &str,
    proj_filter: &str,
    since_ts: i64,
    limit: i64,
) -> Result<Vec<BuildAgg>, String> {
    let sql = format!(
        "SELECT {group_col},
                SUM(steps_count),
                SUM(approved_count),
                SUM(budget_exhausted_count),
                SUM(tier_escalated_count),
                SUM(total_iterations),
                SUM(total_gate_saved_verifier_calls),
                SUM(total_duration_secs),
                SUM(total_input_tokens),
                SUM(total_output_tokens),
                SUM(total_cache_creation_tokens),
                SUM(total_cache_read_tokens),
                SUM(total_blackboard_reads),
                SUM(total_blackboard_writes),
                MAX(last_seen_at)
         FROM graph_build_metrics
         WHERE last_seen_at >= ?1 AND (?2 = '' OR project = ?2)
         GROUP BY {group_col}
         ORDER BY MAX(last_seen_at) DESC
         LIMIT ?3"
    );
    let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![since_ts, proj_filter, limit], |r| {
            Ok(BuildAgg {
                key: r.get(0)?,
                steps: r.get(1)?,
                approved: r.get(2)?,
                budget_stops: r.get(3)?,
                tier_escalated: r.get(4)?,
                total_iterations: r.get(5)?,
                gate_saved: r.get(6)?,
                total_duration_secs: r.get(7)?,
                input_tokens: r.get(8)?,
                output_tokens: r.get(9)?,
                cache_creation_tokens: r.get(10)?,
                cache_read_tokens: r.get(11)?,
                blackboard_reads: r.get(12)?,
                blackboard_writes: r.get(13)?,
                last_seen_at: r.get(14)?,
            })
        })
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    Ok(rows)
}

fn query_single_build_agg(
    conn: &Connection,
    build_prefix: &str,
    proj_filter: &str,
) -> Result<Option<BuildAgg>, String> {
    let prefix = build_prefix.trim();
    if prefix.is_empty() {
        return Ok(None);
    }
    let like_pat = format!("{prefix}%");
    let row = conn
        .query_row(
            "SELECT MIN(bridget_build_id),
                    SUM(steps_count),
                    SUM(approved_count),
                    SUM(budget_exhausted_count),
                    SUM(tier_escalated_count),
                    SUM(total_iterations),
                    SUM(total_gate_saved_verifier_calls),
                    SUM(total_duration_secs),
                    SUM(total_input_tokens),
                    SUM(total_output_tokens),
                    SUM(total_cache_creation_tokens),
                    SUM(total_cache_read_tokens),
                    SUM(total_blackboard_reads),
                    SUM(total_blackboard_writes),
                    MAX(last_seen_at)
             FROM graph_build_metrics
             WHERE (bridget_build_id = ?1 OR bridget_build_id LIKE ?2)
               AND (?3 = '' OR project = ?3)",
            params![prefix, like_pat, proj_filter],
            |r| {
                let key: Option<String> = r.get(0)?;
                Ok(key.map(|k| BuildAgg {
                    key: k,
                    steps: r.get::<_, i64>(1).unwrap_or(0),
                    approved: r.get::<_, i64>(2).unwrap_or(0),
                    budget_stops: r.get::<_, i64>(3).unwrap_or(0),
                    tier_escalated: r.get::<_, i64>(4).unwrap_or(0),
                    total_iterations: r.get::<_, i64>(5).unwrap_or(0),
                    gate_saved: r.get::<_, i64>(6).unwrap_or(0),
                    total_duration_secs: r.get::<_, i64>(7).unwrap_or(0),
                    input_tokens: r.get::<_, i64>(8).unwrap_or(0),
                    output_tokens: r.get::<_, i64>(9).unwrap_or(0),
                    cache_creation_tokens: r.get::<_, i64>(10).unwrap_or(0),
                    cache_read_tokens: r.get::<_, i64>(11).unwrap_or(0),
                    blackboard_reads: r.get::<_, i64>(12).unwrap_or(0),
                    blackboard_writes: r.get::<_, i64>(13).unwrap_or(0),
                    last_seen_at: r.get::<_, i64>(14).unwrap_or(0),
                }))
            },
        )
        .map_err(|e| e.to_string())?;
    Ok(row.filter(|agg| agg.steps > 0))
}

fn pct_delta(before: i64, after: i64) -> Option<i64> {
    if before <= 0 {
        None
    } else {
        Some(((after - before) * 100) / before)
    }
}

fn infer_machine_from_provider_kind(pk: &str, known_machines: &[String]) -> Option<String> {
    let trimmed = pk.trim();
    if trimmed.is_empty() {
        return None;
    }
    let pk_tokens: Vec<&str> = trimmed
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|t| !t.is_empty())
        .collect();
    for m in known_machines {
        let m_low = m.to_ascii_lowercase();
        if m_low.is_empty() {
            continue;
        }
        if trimmed == m_low
            || trimmed.ends_with(&format!("-{m_low}"))
            || pk_tokens.contains(&m_low.as_str())
        {
            return Some(m.clone());
        }
    }
    // Repli generique : extraire le suffixe apres un prefixe moteur connu
    // (`claude-<host>`, `codex-<host>`, `account-<engine>-<slot>-<host>`).
    for prefix in [
        "claude-",
        "codex-",
        "cursor-",
        "glm-",
        "gclaude-",
        "antigravity-",
        "gemini-",
    ] {
        if let Some(rest) = trimmed.strip_prefix(prefix) {
            let candidate = rest.trim();
            if !candidate.is_empty()
                && !matches!(
                    candidate,
                    "local" | "default" | "cli" | "acp" | "stream" | "json" | "pro" | "max" | "mac"
                )
            {
                return Some(candidate.to_string());
            }
        }
    }
    if trimmed.starts_with("account-")
        && let Some(last) = trimmed.rsplit('-').next()
        && !last.is_empty()
        && !matches!(last, "local" | "default" | "mac")
    {
        return Some(last.to_string());
    }
    None
}

fn infer_provider_and_machine(
    provider_kind: &str,
    source: &str,
    model: &str,
    delegation_machine: Option<&str>,
    known_machines: &[String],
) -> (String, String) {
    let pk = provider_kind.to_ascii_lowercase();
    let src = source.to_ascii_lowercase();
    let mdl = model.to_ascii_lowercase();
    let provider = if pk.contains("glm") || mdl.contains("glm") || pk.contains("gclaude") {
        "glm"
    } else if pk.contains("cursor") {
        "cursor"
    } else if pk.contains("antigravity") || src == "acp" {
        "antigravity"
    } else if pk.contains("codex") || src.contains("codex") || mdl.starts_with("gpt-") {
        "codex"
    } else if pk.contains("claude")
        || src.contains("claude")
        || mdl.contains("claude")
        || mdl.contains("sonnet")
        || mdl.contains("opus")
        || mdl.contains("haiku")
    {
        "claude"
    } else {
        "other"
    };
    let machine = if let Some(m) = delegation_machine.filter(|s| !s.trim().is_empty()) {
        m.trim().to_string()
    } else if let Some(m) = infer_machine_from_provider_kind(&pk, known_machines) {
        m
    } else {
        "flotte".into()
    };
    (provider.into(), machine)
}

fn short_project_name(cwd: &str) -> String {
    let trimmed = cwd.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return String::new();
    }
    let parts: Vec<&str> = trimmed.split('/').filter(|s| !s.is_empty()).collect();
    if let Some(pos) = parts
        .iter()
        .position(|p| *p == ".worktrees" || *p == ".bridget-commit-views")
        && pos > 0
    {
        return parts[pos - 1].to_string();
    }
    parts.last().copied().unwrap_or("").to_string()
}

/// Agrege `usage_samples` (enrichi par `native_delegations`) en buckets compacts
/// `(day_utc, provider, machine, model, project, speed)` pour le poste Couts/Jetons (Spec 325).
pub fn query_usage_analytics(
    conn: &Connection,
    window_days: u32,
    now: i64,
) -> Result<Value, String> {
    let window = window_days.clamp(1, 365);
    let since_ts = now.saturating_sub(i64::from(window) * 86_400);
    if !table_exists(conn, "usage_samples") {
        return Ok(json!({
            "window_days": window,
            "since_ts": since_ts,
            "now": now,
            "samples_count": 0,
            "sessions_count": 0,
            "sessions_by_provider": {},
            "sessions_by_machine": {},
            "sessions_by_machine_provider": {},
            "totals": {
                "processed_tokens": 0,
                "input_tokens": 0,
                "output_tokens": 0,
                "cache_creation_tokens": 0,
                "cache_read_tokens": 0,
                "unpriced_tokens": 0,
                "total_usd": 0.0,
                "cache_savings_usd": 0.0,
                "input_usd": 0.0,
                "output_usd": 0.0,
                "cache_write_usd": 0.0,
                "cache_read_usd": 0.0,
                "standard_usd": 0.0,
                "fast_usd": 0.0,
                "fast_premium_usd": 0.0
            },
            "buckets": [],
            "burn_rate": {
                "bucket_secs": if window == 1 { 3600 } else if window <= 7 { 21600 } else { 86400 },
                "since_ts": since_ts,
                "now": now,
                "buckets": []
            },
            "deliveries": [],
            "delivery_usage": [],
            "by_commit": [],
            "attribution_coverage": {
                "total_tokens": 0,
                "delivery_tokens": 0,
                "task_tokens": 0,
                "commit_or_wip_tokens": 0,
                "commit_tokens": 0
            }
        }));
    }

    // 0) Synchronisation procedurale incrementale (0 IA) vers la table permanente `usage_attribution`.
    let _ = sync_usage_attribution_from_delegations(conn, now);

    #[derive(Clone, Default)]
    struct AttrRow {
        task_id: String,
        request_id: String,
        build_id: String,
        project: String,
        machine: String,
        step_id: String,
        roadmap_item: String,
        task_state: String,
        branch: String,
        base_commit: String,
        head_commit: String,
        commit_subject: String,
    }
    let mut attr_map: std::collections::HashMap<String, AttrRow> = std::collections::HashMap::new();
    if table_exists(conn, "usage_attribution")
        && let Ok(mut astmt) = conn.prepare(
            "SELECT agent_id, task_id, request_id, build_id, project, machine,
                    step_id, roadmap_item, task_state, branch, base_commit,
                    head_commit, commit_subject
             FROM usage_attribution",
        )
        && let Ok(rows) = astmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                AttrRow {
                    task_id: r.get::<_, String>(1)?,
                    request_id: r.get::<_, String>(2)?,
                    build_id: r.get::<_, String>(3)?,
                    project: r.get::<_, String>(4)?,
                    machine: r.get::<_, String>(5)?,
                    step_id: r.get::<_, String>(6)?,
                    roadmap_item: r.get::<_, String>(7)?,
                    task_state: r.get::<_, String>(8)?,
                    branch: r.get::<_, String>(9)?,
                    base_commit: r.get::<_, String>(10)?,
                    head_commit: r.get::<_, String>(11)?,
                    commit_subject: r.get::<_, String>(12)?,
                },
            ))
        })
    {
        for (aid, row) in rows.flatten() {
            attr_map.insert(aid, row);
        }
    }

    // Historique complet des livraisons Bridget ordonne chronologiquement (pour barres verticales
    // et attribution par horodatage a 100 % sans IA).
    struct BuildEntry {
        build_id: String,
        package_version: String,
        first_seen_at: i64,
        starts_count: i64,
    }
    let mut build_timeline: Vec<BuildEntry> = Vec::new();
    if table_exists(conn, "bridget_build_history")
        && let Ok(mut bstmt) = conn.prepare(
            "SELECT build_id, package_version, first_seen_at, starts_count
             FROM bridget_build_history
             ORDER BY first_seen_at ASC",
        )
        && let Ok(rows) = bstmt.query_map([], |r| {
            Ok(BuildEntry {
                build_id: r.get::<_, String>(0)?,
                package_version: r.get::<_, String>(1)?,
                first_seen_at: r.get::<_, i64>(2)?,
                starts_count: r.get::<_, i64>(3)?,
            })
        })
    {
        build_timeline.extend(rows.flatten());
    }
    let find_build_at = |ts: i64| -> Option<&BuildEntry> {
        let idx = build_timeline.partition_point(|b| b.first_seen_at <= ts);
        if idx > 0 {
            build_timeline.get(idx - 1)
        } else {
            None
        }
    };
    let build_meta_map: std::collections::HashMap<&str, &BuildEntry> = build_timeline
        .iter()
        .map(|b| (b.build_id.as_str(), b))
        .collect();
    // Duree active de chaque livraison dans la fenetre [since_ts, now] (pour le burn rate par livraison).
    let mut build_active_secs: std::collections::HashMap<String, i64> =
        std::collections::HashMap::new();
    for (idx, b) in build_timeline.iter().enumerate() {
        let start = b.first_seen_at.max(since_ts);
        let next_start = build_timeline
            .get(idx + 1)
            .map(|n| n.first_seen_at)
            .unwrap_or(now)
            .min(now);
        if next_start > start {
            *build_active_secs.entry(b.build_id.clone()).or_insert(0) += next_start - start;
        }
    }

    // 1) Enrichissement en une passe depuis native_delegations (child -> machine, project, service_tier).
    let mut del_meta: std::collections::HashMap<String, (String, String, Option<String>)> =
        std::collections::HashMap::new();
    if table_exists(conn, "native_delegations")
        && let Ok(mut dstmt) = conn.prepare(
            "SELECT COALESCE(json_extract(payload, '$.child'), ''),
                    COALESCE(json_extract(payload, '$.remote_placement.machine_id'), ''),
                    COALESCE(json_extract(payload, '$.cwd'), ''),
                    json_extract(payload, '$.service_tier')
             FROM native_delegations
             WHERE COALESCE(json_extract(payload, '$.child'), '') != ''
             ORDER BY rowid ASC",
        )
        && let Ok(rows) = dstmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, Option<String>>(3)?,
            ))
        })
    {
        for (child, machine, cwd, tier) in rows.flatten() {
            let proj = short_project_name(&cwd);
            del_meta.insert(child, (machine, proj, tier));
        }
    }
    let mut known_machines: Vec<String> = del_meta
        .values()
        .map(|(m, _, _)| m.trim().to_string())
        .filter(|m| !m.is_empty())
        .collect::<std::collections::BTreeSet<_>>()
        .into_iter()
        .collect();
    known_machines.sort_by(|a, b| b.len().cmp(&a.len()).then_with(|| a.cmp(b)));

    #[derive(Default)]
    struct BucketAcc {
        samples: u64,
        agents: std::collections::BTreeSet<String>,
        input_tokens: u64,
        output_tokens: u64,
        cache_creation_tokens: u64,
        cache_read_tokens: u64,
        priced: bool,
        input_usd: f64,
        output_usd: f64,
        cache_write_usd: f64,
        cache_read_usd: f64,
        total_usd: f64,
        cache_savings_usd: f64,
        fast_premium_usd: f64,
    }

    #[derive(Default)]
    struct BurnBucketAcc {
        samples: u64,
        processed_tokens: u64,
        uncached_tokens: u64,
        output_tokens: u64,
        total_usd: f64,
    }
    #[derive(Default)]
    struct CommitAcc {
        kind: String,
        commit_sha: String,
        subject: String,
        branch: String,
        project: String,
        step_id: String,
        roadmap_item: String,
        build_id: String,
        task_state: String,
        provider: String,
        machine: String,
        top_provider_tokens: u64,
        processed_tokens: u64,
        uncached_tokens: u64,
        output_tokens: u64,
        total_usd: f64,
        priced: bool,
        agents: std::collections::BTreeSet<String>,
        last_seen_at: i64,
    }
    #[derive(Default)]
    struct DeliveryUsageAcc {
        samples: u64,
        agents: std::collections::BTreeSet<String>,
        commits: std::collections::BTreeSet<String>,
        processed_tokens: u64,
        uncached_tokens: u64,
        output_tokens: u64,
        total_usd: f64,
        priced: bool,
    }

    let burn_bucket_secs: i64 = if window == 1 {
        3_600
    } else if window <= 7 {
        21_600
    } else {
        86_400
    };
    let mut burn_buckets: std::collections::BTreeMap<(i64, String, String), BurnBucketAcc> =
        std::collections::BTreeMap::new();
    let mut by_commit_map: std::collections::BTreeMap<String, CommitAcc> =
        std::collections::BTreeMap::new();
    let mut delivery_usage_map: std::collections::BTreeMap<
        (String, String, String),
        DeliveryUsageAcc,
    > = std::collections::BTreeMap::new();
    let mut cov_delivery_tokens: u64 = 0;
    let mut cov_task_tokens: u64 = 0;
    let mut cov_commit_or_wip_tokens: u64 = 0;
    let mut cov_commit_tokens: u64 = 0;

    let mut buckets: std::collections::BTreeMap<
        (String, String, String, String, String, String),
        BucketAcc,
    > = std::collections::BTreeMap::new();
    let mut all_agents = std::collections::BTreeSet::<String>::new();
    let mut agents_by_provider: std::collections::BTreeMap<
        String,
        std::collections::BTreeSet<String>,
    > = std::collections::BTreeMap::new();
    let mut agents_by_machine: std::collections::BTreeMap<
        String,
        std::collections::BTreeSet<String>,
    > = std::collections::BTreeMap::new();
    let mut agents_by_mp: std::collections::BTreeMap<String, std::collections::BTreeSet<String>> =
        std::collections::BTreeMap::new();
    let mut samples_count: u64 = 0;

    let mut tot_in: u64 = 0;
    let mut tot_out: u64 = 0;
    let mut tot_cw: u64 = 0;
    let mut tot_cr: u64 = 0;
    let mut tot_unpriced: u64 = 0;
    let mut tot_usd: f64 = 0.0;
    let mut tot_savings: f64 = 0.0;
    let mut tot_in_usd: f64 = 0.0;
    let mut tot_out_usd: f64 = 0.0;
    let mut tot_cw_usd: f64 = 0.0;
    let mut tot_cr_usd: f64 = 0.0;
    let mut tot_std_usd: f64 = 0.0;
    let mut tot_fast_usd: f64 = 0.0;
    let mut tot_fast_prem: f64 = 0.0;

    let mut stmt = conn
        .prepare(
            "SELECT agent, observed_at, input_tokens, output_tokens,
                    cache_creation_input_tokens, cache_read_input_tokens,
                    COALESCE(source, ''), COALESCE(provider_kind, ''), COALESCE(model, '')
             FROM usage_samples
             WHERE observed_at >= ?1",
        )
        .map_err(|e| e.to_string())?;
    let mut rows = stmt.query(params![since_ts]).map_err(|e| e.to_string())?;
    while let Some(r) = rows.next().map_err(|e| e.to_string())? {
        let agent: String = r.get(0).unwrap_or_default();
        let obs: i64 = r.get(1).unwrap_or(0);
        let inp: u64 = r.get::<_, i64>(2).unwrap_or(0).max(0) as u64;
        let out: u64 = r.get::<_, i64>(3).unwrap_or(0).max(0) as u64;
        let cw: u64 = r.get::<_, i64>(4).unwrap_or(0).max(0) as u64;
        let cr: u64 = r.get::<_, i64>(5).unwrap_or(0).max(0) as u64;
        let source: String = r.get(6).unwrap_or_default();
        let pk: String = r.get(7).unwrap_or_default();
        let raw_model: String = r.get(8).unwrap_or_default();

        let model = if raw_model.trim().is_empty() {
            if !pk.trim().is_empty() {
                pk.trim().to_string()
            } else if !source.trim().is_empty() {
                source.trim().to_string()
            } else {
                "inconnu".into()
            }
        } else {
            raw_model.trim().to_string()
        };
        let meta = del_meta.get(&agent);
        let attr = attr_map.get(&agent);
        let del_machine = meta
            .map(|m| m.0.as_str())
            .filter(|s| !s.is_empty())
            .or_else(|| attr.map(|a| a.machine.as_str()).filter(|s| !s.is_empty()));
        let project = meta
            .map(|m| m.1.clone())
            .filter(|s| !s.is_empty())
            .or_else(|| attr.map(|a| a.project.clone()).filter(|s| !s.is_empty()))
            .unwrap_or_else(|| "hors-projet".into());
        let tier = meta.and_then(|m| m.2.as_deref());
        let speed = if tier
            .map(|s| matches!(s.trim().to_ascii_lowercase().as_str(), "fast" | "priority"))
            .unwrap_or(false)
        {
            "fast".to_string()
        } else {
            "standard".to_string()
        };
        let (provider, machine) =
            infer_provider_and_machine(&pk, &source, &model, del_machine, &known_machines);
        let (day_utc, _) = unix_to_utc_day_month(obs);
        let cb = estimate_tokens_cost_breakdown(&model, tier, inp, out, cw, cr);

        samples_count += 1;
        if !agent.is_empty() {
            all_agents.insert(agent.clone());
            agents_by_provider
                .entry(provider.clone())
                .or_default()
                .insert(agent.clone());
            agents_by_machine
                .entry(machine.clone())
                .or_default()
                .insert(agent.clone());
            agents_by_mp
                .entry(format!("{machine}|{provider}"))
                .or_default()
                .insert(agent.clone());
        }
        tot_in = tot_in.saturating_add(inp);
        tot_out = tot_out.saturating_add(out);
        tot_cw = tot_cw.saturating_add(cw);
        tot_cr = tot_cr.saturating_add(cr);
        if !cb.priced {
            tot_unpriced = tot_unpriced
                .saturating_add(inp)
                .saturating_add(out)
                .saturating_add(cw)
                .saturating_add(cr);
        }

        let processed_sample = inp
            .saturating_add(out)
            .saturating_add(cw)
            .saturating_add(cr);
        let uncached_sample = inp.saturating_add(out).saturating_add(cw);
        let sample_usd = if cb.priced { cb.total_usd } else { 0.0 };

        // Burn rate buckets (pas fin : 1 h / 6 h / 24 h selon la fenetre).
        let bucket_ts = if obs > 0 {
            (obs / burn_bucket_secs) * burn_bucket_secs
        } else {
            (since_ts / burn_bucket_secs) * burn_bucket_secs
        };
        let bb = burn_buckets
            .entry((bucket_ts, provider.clone(), machine.clone()))
            .or_default();
        bb.samples += 1;
        bb.processed_tokens = bb.processed_tokens.saturating_add(processed_sample);
        bb.uncached_tokens = bb.uncached_tokens.saturating_add(uncached_sample);
        bb.output_tokens = bb.output_tokens.saturating_add(out);
        bb.total_usd += sample_usd;

        // Attribution procedurale (0 IA) : livraison + commit / travail en cours.
        let eff_build_id = attr
            .map(|a| a.build_id.as_str())
            .filter(|s| !s.is_empty())
            .or_else(|| find_build_at(obs).map(|b| b.build_id.as_str()))
            .unwrap_or("")
            .to_string();
        if !eff_build_id.is_empty() {
            cov_delivery_tokens = cov_delivery_tokens.saturating_add(processed_sample);
            let du = delivery_usage_map
                .entry((eff_build_id.clone(), provider.clone(), machine.clone()))
                .or_default();
            du.samples += 1;
            if !agent.is_empty() {
                du.agents.insert(agent.clone());
            }
            if let Some(a) = attr
                && !a.head_commit.is_empty()
            {
                du.commits.insert(a.head_commit.clone());
            }
            du.processed_tokens = du.processed_tokens.saturating_add(processed_sample);
            du.uncached_tokens = du.uncached_tokens.saturating_add(uncached_sample);
            du.output_tokens = du.output_tokens.saturating_add(out);
            du.total_usd += sample_usd;
            du.priced |= cb.priced;
        }
        if let Some(a) = attr {
            cov_task_tokens = cov_task_tokens.saturating_add(processed_sample);
            let (ckey, ckind) = if !a.head_commit.is_empty() {
                cov_commit_tokens = cov_commit_tokens.saturating_add(processed_sample);
                cov_commit_or_wip_tokens =
                    cov_commit_or_wip_tokens.saturating_add(processed_sample);
                (a.head_commit.clone(), "commit")
            } else if !a.branch.is_empty() || !a.base_commit.is_empty() {
                cov_commit_or_wip_tokens =
                    cov_commit_or_wip_tokens.saturating_add(processed_sample);
                (
                    format!(
                        "wip:{}",
                        if !a.task_id.is_empty() {
                            a.task_id.as_str()
                        } else {
                            agent.as_str()
                        }
                    ),
                    "wip",
                )
            } else {
                (
                    format!(
                        "task:{}",
                        if !a.task_id.is_empty() {
                            a.task_id.as_str()
                        } else {
                            agent.as_str()
                        }
                    ),
                    "task",
                )
            };
            let ce = by_commit_map.entry(ckey).or_default();
            if ce.kind.is_empty() || ckind == "commit" {
                ce.kind = ckind.to_string();
            }
            if ce.commit_sha.is_empty() && !a.head_commit.is_empty() {
                ce.commit_sha = a.head_commit.clone();
            }
            if ce.subject.is_empty() {
                if !a.commit_subject.is_empty() {
                    ce.subject = a.commit_subject.clone();
                } else if !a.step_id.is_empty() {
                    ce.subject = a.step_id.clone();
                } else if !a.request_id.is_empty() {
                    ce.subject = a.request_id.clone();
                }
            }
            if ce.branch.is_empty() && !a.branch.is_empty() {
                ce.branch = a.branch.clone();
            }
            if ce.project.is_empty() {
                ce.project = project.clone();
            }
            if ce.step_id.is_empty() && !a.step_id.is_empty() {
                ce.step_id = a.step_id.clone();
            }
            if ce.roadmap_item.is_empty() && !a.roadmap_item.is_empty() {
                ce.roadmap_item = a.roadmap_item.clone();
            }
            if ce.build_id.is_empty() && !eff_build_id.is_empty() {
                ce.build_id = eff_build_id.clone();
            }
            if !a.task_state.is_empty() {
                ce.task_state = a.task_state.clone();
            }
            if processed_sample >= ce.top_provider_tokens || ce.provider.is_empty() {
                ce.top_provider_tokens = processed_sample;
                ce.provider = provider.clone();
                ce.machine = machine.clone();
            }
            ce.processed_tokens = ce.processed_tokens.saturating_add(processed_sample);
            ce.uncached_tokens = ce.uncached_tokens.saturating_add(uncached_sample);
            ce.output_tokens = ce.output_tokens.saturating_add(out);
            ce.total_usd += sample_usd;
            ce.priced |= cb.priced;
            if !agent.is_empty() {
                ce.agents.insert(agent.clone());
            }
            ce.last_seen_at = ce.last_seen_at.max(obs);
        }

        let b = buckets
            .entry((day_utc, provider, machine, model, project, speed))
            .or_default();
        b.samples += 1;
        if !agent.is_empty() {
            b.agents.insert(agent);
        }
        b.input_tokens = b.input_tokens.saturating_add(inp);
        b.output_tokens = b.output_tokens.saturating_add(out);
        b.cache_creation_tokens = b.cache_creation_tokens.saturating_add(cw);
        b.cache_read_tokens = b.cache_read_tokens.saturating_add(cr);
        b.priced |= cb.priced;
        b.input_usd += cb.input_usd;
        b.output_usd += cb.output_usd;
        b.cache_write_usd += cb.cache_write_usd;
        b.cache_read_usd += cb.cache_read_usd;
        b.total_usd += cb.total_usd;
        b.cache_savings_usd += cb.cache_savings_usd;
        b.fast_premium_usd += cb.fast_premium_usd;
    }

    // Conservation stricte : les totaux USD sont calcules a partir des buckets arrondis.
    let bucket_list: Vec<Value> = buckets
        .into_iter()
        .map(|((day_utc, provider, machine, model, project, speed), b)| {
            let processed = b
                .input_tokens
                .saturating_add(b.output_tokens)
                .saturating_add(b.cache_creation_tokens)
                .saturating_add(b.cache_read_tokens);
            let r_in = if b.priced {
                round_usd4(b.input_usd)
            } else {
                0.0
            };
            let r_out = if b.priced {
                round_usd4(b.output_usd)
            } else {
                0.0
            };
            let r_cw = if b.priced {
                round_usd4(b.cache_write_usd)
            } else {
                0.0
            };
            let r_cr = if b.priced {
                round_usd4(b.cache_read_usd)
            } else {
                0.0
            };
            let r_tot = if b.priced {
                round_usd4(b.total_usd)
            } else {
                0.0
            };
            let r_sav = if b.priced {
                round_usd4(b.cache_savings_usd)
            } else {
                0.0
            };
            let r_prem = if b.priced {
                round_usd4(b.fast_premium_usd)
            } else {
                0.0
            };
            if b.priced {
                tot_in_usd += r_in;
                tot_out_usd += r_out;
                tot_cw_usd += r_cw;
                tot_cr_usd += r_cr;
                tot_usd += r_tot;
                tot_savings += r_sav;
                if speed == "fast" {
                    tot_fast_usd += r_tot;
                    tot_fast_prem += r_prem;
                } else {
                    tot_std_usd += r_tot;
                }
            }
            json!({
                "day_utc": day_utc,
                "provider": provider,
                "machine": machine,
                "model": model,
                "project": project,
                "speed": speed,
                "samples": b.samples,
                "sessions": b.agents.len(),
                "processed_tokens": processed,
                "input_tokens": b.input_tokens,
                "output_tokens": b.output_tokens,
                "cache_creation_tokens": b.cache_creation_tokens,
                "cache_read_tokens": b.cache_read_tokens,
                "priced": b.priced,
                "input_usd": r_in,
                "output_usd": r_out,
                "cache_write_usd": r_cw,
                "cache_read_usd": r_cr,
                "total_usd": r_tot,
                "cache_savings_usd": r_sav,
                "fast_premium_usd": r_prem,
            })
        })
        .collect();

    let sessions_by_provider: serde_json::Map<String, Value> = agents_by_provider
        .into_iter()
        .map(|(k, v)| (k, json!(v.len())))
        .collect();
    let sessions_by_machine: serde_json::Map<String, Value> = agents_by_machine
        .into_iter()
        .map(|(k, v)| (k, json!(v.len())))
        .collect();
    let sessions_by_machine_provider: serde_json::Map<String, Value> = agents_by_mp
        .into_iter()
        .map(|(k, v)| (k, json!(v.len())))
        .collect();

    let processed_total = tot_in
        .saturating_add(tot_out)
        .saturating_add(tot_cw)
        .saturating_add(tot_cr);

    let burn_bucket_list: Vec<Value> = burn_buckets
        .into_iter()
        .map(|((bucket_ts, provider, machine), bb)| {
            json!({
                "bucket_ts": bucket_ts,
                "provider": provider,
                "machine": machine,
                "samples": bb.samples,
                "processed_tokens": bb.processed_tokens,
                "uncached_tokens": bb.uncached_tokens,
                "output_tokens": bb.output_tokens,
                "total_usd": round_usd4(bb.total_usd),
            })
        })
        .collect();

    let deliveries_list: Vec<Value> = build_timeline
        .iter()
        .filter(|b| b.first_seen_at >= since_ts && b.first_seen_at <= now)
        .map(|b| {
            let act_secs = build_active_secs.get(&b.build_id).copied().unwrap_or(0);
            json!({
                "build_id": b.build_id,
                "package_version": b.package_version,
                "deployed_at": b.first_seen_at,
                "starts_count": b.starts_count,
                "active_secs": act_secs,
            })
        })
        .collect();

    let delivery_usage_list: Vec<Value> = delivery_usage_map
        .into_iter()
        .map(|((build_id, provider, machine), du)| {
            let meta = build_meta_map.get(build_id.as_str());
            let deployed_at = meta.map(|m| m.first_seen_at).unwrap_or(0);
            let pkg_ver = meta.map(|m| m.package_version.as_str()).unwrap_or("");
            let act_secs = build_active_secs.get(&build_id).copied().unwrap_or(0);
            json!({
                "build_id": build_id,
                "package_version": pkg_ver,
                "deployed_at": deployed_at,
                "active_secs": act_secs,
                "provider": provider,
                "machine": machine,
                "samples": du.samples,
                "sessions": du.agents.len(),
                "commits_count": du.commits.len(),
                "processed_tokens": du.processed_tokens,
                "uncached_tokens": du.uncached_tokens,
                "output_tokens": du.output_tokens,
                "total_usd": if du.priced { round_usd4(du.total_usd) } else { 0.0 },
                "priced": du.priced,
            })
        })
        .collect();

    let mut commit_rows: Vec<(String, CommitAcc)> = by_commit_map.into_iter().collect();
    commit_rows.sort_by(|a, b| {
        b.1.total_usd
            .partial_cmp(&a.1.total_usd)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| b.1.processed_tokens.cmp(&a.1.processed_tokens))
    });
    commit_rows.truncate(120);
    let by_commit_list: Vec<Value> = commit_rows
        .into_iter()
        .map(|(key, c)| {
            json!({
                "key": key,
                "kind": c.kind,
                "commit_sha": c.commit_sha,
                "subject": c.subject,
                "branch": c.branch,
                "project": c.project,
                "step_id": c.step_id,
                "roadmap_item": c.roadmap_item,
                "build_id": c.build_id,
                "task_state": c.task_state,
                "provider": c.provider,
                "machine": c.machine,
                "processed_tokens": c.processed_tokens,
                "uncached_tokens": c.uncached_tokens,
                "output_tokens": c.output_tokens,
                "total_usd": if c.priced { round_usd4(c.total_usd) } else { 0.0 },
                "priced": c.priced,
                "sessions": c.agents.len(),
                "last_seen_at": c.last_seen_at,
            })
        })
        .collect();

    Ok(json!({
        "window_days": window,
        "since_ts": since_ts,
        "now": now,
        "samples_count": samples_count,
        "sessions_count": all_agents.len(),
        "sessions_by_provider": sessions_by_provider,
        "sessions_by_machine": sessions_by_machine,
        "sessions_by_machine_provider": sessions_by_machine_provider,
        "totals": {
            "processed_tokens": processed_total,
            "input_tokens": tot_in,
            "output_tokens": tot_out,
            "cache_creation_tokens": tot_cw,
            "cache_read_tokens": tot_cr,
            "unpriced_tokens": tot_unpriced,
            "total_usd": round_usd4(tot_usd),
            "cache_savings_usd": round_usd4(tot_savings),
            "input_usd": round_usd4(tot_in_usd),
            "output_usd": round_usd4(tot_out_usd),
            "cache_write_usd": round_usd4(tot_cw_usd),
            "cache_read_usd": round_usd4(tot_cr_usd),
            "standard_usd": round_usd4(tot_std_usd),
            "fast_usd": round_usd4(tot_fast_usd),
            "fast_premium_usd": round_usd4(tot_fast_prem),
        },
        "buckets": bucket_list,
        "burn_rate": {
            "bucket_secs": burn_bucket_secs,
            "since_ts": since_ts,
            "now": now,
            "buckets": burn_bucket_list,
        },
        "deliveries": deliveries_list,
        "delivery_usage": delivery_usage_list,
        "by_commit": by_commit_list,
        "attribution_coverage": {
            "total_tokens": processed_total,
            "delivery_tokens": cov_delivery_tokens,
            "task_tokens": cov_task_tokens,
            "commit_or_wip_tokens": cov_commit_or_wip_tokens,
            "commit_tokens": cov_commit_tokens,
        },
    }))
}

fn query_roadmap_item_costs(
    conn: &Connection,
    proj_filter: &str,
    since_ts: i64,
    limit: usize,
) -> Result<Vec<Value>, String> {
    #[derive(Default)]
    struct Bucket {
        steps: i64,
        approved: i64,
        escalated: i64,
        iterations: i64,
        duration_secs: i64,
        input_tokens: u64,
        output_tokens: u64,
        cache_creation_tokens: u64,
        cache_read_tokens: u64,
        estimated_usd: f64,
        last_finished_at: i64,
    }
    let mut stmt = conn
        .prepare(
            "SELECT roadmap_project, roadmap_item, producer_model, outcome,
                    iterations_used, duration_secs,
                    input_tokens, output_tokens,
                    cache_creation_input_tokens, cache_read_input_tokens,
                    tier_escalated, finished_at
             FROM convergence_metrics_raw
             WHERE roadmap_item != ''
               AND finished_at >= ?1
               AND (?2 = '' OR project = ?2 OR roadmap_project = ?2)",
        )
        .map_err(|e| e.to_string())?;
    let mut buckets: std::collections::BTreeMap<(String, String), Bucket> =
        std::collections::BTreeMap::new();
    let mut rows = stmt
        .query(params![since_ts, proj_filter])
        .map_err(|e| e.to_string())?;
    while let Some(r) = rows.next().map_err(|e| e.to_string())? {
        let rproj: String = r.get(0).unwrap_or_default();
        let ritem: String = r.get(1).unwrap_or_default();
        let model: String = r.get(2).unwrap_or_default();
        let outcome: String = r.get(3).unwrap_or_default();
        let iters: i64 = r.get(4).unwrap_or(0);
        let dur: i64 = r.get(5).unwrap_or(0);
        let inp: u64 = r.get::<_, i64>(6).unwrap_or(0).max(0) as u64;
        let out: u64 = r.get::<_, i64>(7).unwrap_or(0).max(0) as u64;
        let cc: u64 = r.get::<_, i64>(8).unwrap_or(0).max(0) as u64;
        let cr: u64 = r.get::<_, i64>(9).unwrap_or(0).max(0) as u64;
        let esc: i64 = r.get(10).unwrap_or(0);
        let fin: i64 = r.get(11).unwrap_or(0);
        let b = buckets.entry((rproj, ritem)).or_default();
        b.steps += 1;
        if matches!(outcome.as_str(), "approved" | "completed") {
            b.approved += 1;
        }
        if esc > 0 {
            b.escalated += 1;
        }
        b.iterations += iters;
        b.duration_secs += dur;
        b.input_tokens = b.input_tokens.saturating_add(inp);
        b.output_tokens = b.output_tokens.saturating_add(out);
        b.cache_creation_tokens = b.cache_creation_tokens.saturating_add(cc);
        b.cache_read_tokens = b.cache_read_tokens.saturating_add(cr);
        b.estimated_usd += estimate_tokens_cost_usd(&model, inp, out, cc, cr);
        if fin > b.last_finished_at {
            b.last_finished_at = fin;
        }
    }
    let mut entries: Vec<((String, String), Bucket)> = buckets.into_iter().collect();
    entries.sort_by(|a, b| {
        b.1.estimated_usd
            .total_cmp(&a.1.estimated_usd)
            .then_with(|| b.1.last_finished_at.cmp(&a.1.last_finished_at))
    });
    entries.truncate(limit);
    Ok(entries
        .into_iter()
        .map(|((rproj, ritem), b)| {
            let facturable = b
                .input_tokens
                .saturating_add(b.output_tokens)
                .saturating_add(b.cache_creation_tokens);
            let total_tokens = facturable.saturating_add(b.cache_read_tokens);
            let usd = (b.estimated_usd * 10_000.0).round() / 10_000.0;
            json!({
                "roadmap_project": rproj,
                "roadmap_item": ritem,
                "steps": b.steps,
                "approved_steps": b.approved,
                "approval_rate_pct": if b.steps > 0 { (b.approved * 100) / b.steps } else { 0 },
                "escalated_steps": b.escalated,
                "iterations": b.iterations,
                "duration_secs": b.duration_secs,
                "input_tokens": b.input_tokens,
                "output_tokens": b.output_tokens,
                "cache_creation_input_tokens": b.cache_creation_tokens,
                "cache_read_input_tokens": b.cache_read_tokens,
                "facturable_tokens": facturable,
                "total_tokens": total_tokens,
                "estimated_api_equiv_usd": usd,
                "last_finished_at": b.last_finished_at,
            })
        })
        .collect())
}

/// Agrège `raw` + `daily` + `monthly` + `graph_build_metrics` sur la fenêtre demandée (`window_days`, défaut 90 j).
pub fn query_metrics_report(
    conn: &Connection,
    project: Option<&str>,
    window_days: Option<u32>,
    compare: Option<(&str, &str)>,
    now: i64,
) -> Result<Value, String> {
    let policy = load_policy(conn)?;
    let window = window_days.unwrap_or(90).clamp(1, 3650);
    let since_ts = now.saturating_sub(i64::from(window) * 86_400);
    let (since_day, since_month) = unix_to_utc_day_month(since_ts);
    let proj_filter = project
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("");

    let sql = "
        WITH unified AS (
            SELECT
                project, producer_engine, producer_model, verifier_engine, verifier_model, outcome,
                1 AS steps_count,
                CASE WHEN outcome IN ('approved', 'completed') THEN 1 ELSE 0 END AS approved_count,
                tier_escalated AS tier_escalated_count,
                verifier_orthogonal AS orthogonal_count,
                iterations_used AS total_iterations,
                tier1_iterations AS total_tier1_iterations,
                tier2_iterations AS total_tier2_iterations,
                gate_runs AS total_gate_runs,
                gate_failures AS total_gate_failures,
                gate_saved_verifier_calls AS total_gate_saved_verifier_calls,
                stagnation_saved_iterations AS total_stagnation_saved_iterations,
                duration_secs AS total_duration_secs
            FROM convergence_metrics_raw
            WHERE finished_at >= ?1 AND (?4 = '' OR project = ?4)
            UNION ALL
            SELECT
                project, producer_engine, producer_model, verifier_engine, verifier_model, outcome,
                steps_count, approved_count, tier_escalated_count, orthogonal_count,
                total_iterations, total_tier1_iterations, total_tier2_iterations,
                total_gate_runs, total_gate_failures, total_gate_saved_verifier_calls,
                total_stagnation_saved_iterations, total_duration_secs
            FROM convergence_metrics_daily
            WHERE day_utc >= ?2 AND (?4 = '' OR project = ?4)
            UNION ALL
            SELECT
                project, producer_engine, producer_model, verifier_engine, verifier_model, outcome,
                steps_count, approved_count, tier_escalated_count, orthogonal_count,
                total_iterations, total_tier1_iterations, total_tier2_iterations,
                total_gate_runs, total_gate_failures, total_gate_saved_verifier_calls,
                total_stagnation_saved_iterations, total_duration_secs
            FROM convergence_metrics_monthly
            WHERE month_utc >= ?3 AND (?4 = '' OR project = ?4)
        )
        SELECT
            COALESCE(SUM(steps_count), 0),
            COALESCE(SUM(approved_count), 0),
            COALESCE(SUM(tier_escalated_count), 0),
            COALESCE(SUM(orthogonal_count), 0),
            COALESCE(SUM(total_iterations), 0),
            COALESCE(SUM(total_gate_runs), 0),
            COALESCE(SUM(total_gate_failures), 0),
            COALESCE(SUM(total_gate_saved_verifier_calls), 0),
            COALESCE(SUM(total_stagnation_saved_iterations), 0),
            COALESCE(SUM(total_duration_secs), 0)
        FROM unified";

    let (
        steps_count,
        approved_count,
        tier_escalated_count,
        orthogonal_count,
        total_iterations,
        total_gate_runs,
        total_gate_failures,
        total_gate_saved_verifier_calls,
        total_stagnation_saved_iterations,
        total_duration_secs,
    ): (i64, i64, i64, i64, i64, i64, i64, i64, i64, i64) = conn
        .query_row(
            sql,
            params![since_ts, since_day, since_month, proj_filter],
            |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                    r.get(6)?,
                    r.get(7)?,
                    r.get(8)?,
                    r.get(9)?,
                ))
            },
        )
        .map_err(|e| e.to_string())?;

    let mut by_pair_stmt = conn
        .prepare(
            "WITH unified AS (
                SELECT producer_engine, producer_model, verifier_engine, verifier_model,
                       1 AS steps_count,
                       CASE WHEN outcome IN ('approved', 'completed') THEN 1 ELSE 0 END AS approved_count,
                       tier_escalated AS tier_escalated_count,
                       iterations_used AS total_iterations,
                       gate_saved_verifier_calls AS total_gate_saved,
                       stagnation_saved_iterations AS total_stag_saved
                FROM convergence_metrics_raw
                WHERE finished_at >= ?1 AND (?4 = '' OR project = ?4)
                UNION ALL
                SELECT producer_engine, producer_model, verifier_engine, verifier_model,
                       steps_count, approved_count, tier_escalated_count, total_iterations,
                       total_gate_saved_verifier_calls, total_stagnation_saved_iterations
                FROM convergence_metrics_daily
                WHERE day_utc >= ?2 AND (?4 = '' OR project = ?4)
                UNION ALL
                SELECT producer_engine, producer_model, verifier_engine, verifier_model,
                       steps_count, approved_count, tier_escalated_count, total_iterations,
                       total_gate_saved_verifier_calls, total_stagnation_saved_iterations
                FROM convergence_metrics_monthly
                WHERE month_utc >= ?3 AND (?4 = '' OR project = ?4)
            )
            SELECT producer_engine, producer_model, verifier_engine, verifier_model,
                   SUM(steps_count) AS n,
                   SUM(approved_count) AS ok,
                   SUM(tier_escalated_count) AS esc,
                   SUM(total_iterations) AS iters,
                   SUM(total_gate_saved) AS gate_saved,
                   SUM(total_stag_saved) AS stag_saved
            FROM unified
            GROUP BY producer_engine, producer_model, verifier_engine, verifier_model
            ORDER BY n DESC
            LIMIT 32",
        )
        .map_err(|e| e.to_string())?;
    let pairs: Vec<Value> = by_pair_stmt
        .query_map(
            params![since_ts, since_day, since_month, proj_filter],
            |r| {
                let n: i64 = r.get(4)?;
                let ok: i64 = r.get(5)?;
                let iters: i64 = r.get(7)?;
                Ok(json!({
                    "producer_engine": r.get::<_, String>(0)?,
                    "producer_model": r.get::<_, String>(1)?,
                    "verifier_engine": r.get::<_, String>(2)?,
                    "verifier_model": r.get::<_, String>(3)?,
                    "steps": n,
                    "approved": ok,
                    "approval_rate_pct": if n > 0 { (ok * 100) / n } else { 0 },
                    "tier_escalated": r.get::<_, i64>(6)?,
                    "avg_iterations_x10": if n > 0 { (iters * 10) / n } else { 0 },
                    "gate_saved_verifier_calls": r.get::<_, i64>(8)?,
                    "stagnation_saved_iterations": r.get::<_, i64>(9)?,
                }))
            },
        )
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;

    let mut by_outcome_stmt = conn
        .prepare(
            "WITH unified AS (
                SELECT outcome, 1 AS steps_count FROM convergence_metrics_raw
                WHERE finished_at >= ?1 AND (?4 = '' OR project = ?4)
                UNION ALL
                SELECT outcome, steps_count FROM convergence_metrics_daily
                WHERE day_utc >= ?2 AND (?4 = '' OR project = ?4)
                UNION ALL
                SELECT outcome, steps_count FROM convergence_metrics_monthly
                WHERE month_utc >= ?3 AND (?4 = '' OR project = ?4)
            )
            SELECT outcome, SUM(steps_count) AS n FROM unified GROUP BY outcome ORDER BY n DESC",
        )
        .map_err(|e| e.to_string())?;
    let mut outcomes = serde_json::Map::new();
    for row in by_outcome_stmt
        .query_map(
            params![since_ts, since_day, since_month, proj_filter],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)),
        )
        .map_err(|e| e.to_string())?
    {
        let (k, v) = row.map_err(|e| e.to_string())?;
        outcomes.insert(k, json!(v));
    }

    let raw_rows: i64 = conn
        .query_row("SELECT COUNT(*) FROM convergence_metrics_raw", [], |r| {
            r.get(0)
        })
        .unwrap_or(0);
    let daily_rows: i64 = conn
        .query_row("SELECT COUNT(*) FROM convergence_metrics_daily", [], |r| {
            r.get(0)
        })
        .unwrap_or(0);
    let monthly_rows: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM convergence_metrics_monthly",
            [],
            |r| r.get(0),
        )
        .unwrap_or(0);

    let by_build: Vec<Value> =
        query_build_or_tier_agg(conn, "bridget_build_id", proj_filter, since_ts, 32)?
            .into_iter()
            .map(|agg| agg.to_json("bridget_build_id"))
            .collect();
    let by_tier: Vec<Value> =
        query_build_or_tier_agg(conn, "model_tier", proj_filter, since_ts, 16)?
            .into_iter()
            .map(|agg| {
                let mut agg = agg;
                if agg.key.is_empty() {
                    agg.key = "auto".into();
                }
                agg.to_json("model_tier")
            })
            .collect();
    let comparison = if let Some((base_ref, head_ref)) = compare {
        let base = query_single_build_agg(conn, base_ref, proj_filter)?;
        let head = query_single_build_agg(conn, head_ref, proj_filter)?;
        let deltas = match (&base, &head) {
            (Some(a), Some(b)) => json!({
                "approval_rate_delta_pp": b.approval_rate_pct() - a.approval_rate_pct(),
                "avg_facturable_tokens_delta_pct": pct_delta(a.avg_facturable_per_step(), b.avg_facturable_per_step()),
                "cache_hit_ratio_delta_pp": b.cache_hit_ratio_pct() - a.cache_hit_ratio_pct(),
                "avg_duration_delta_pct": pct_delta(a.avg_duration_secs(), b.avg_duration_secs()),
            }),
            _ => Value::Null,
        };
        json!({
            "requested_base": base_ref,
            "requested_head": head_ref,
            "base": base.as_ref().map(|a| a.to_json("bridget_build_id")),
            "head": head.as_ref().map(|b| b.to_json("bridget_build_id")),
            "deltas": deltas,
        })
    } else {
        Value::Null
    };

    let fleet_builds = query_fleet_tasks_by_build(conn, since_ts);
    let build_history = query_build_history(conn);
    let fleet_compare = if let Some((base_ref, head_ref)) = compare {
        let base = fleet_builds
            .iter()
            .find(|b| b.build_id == base_ref || b.build_id.starts_with(base_ref));
        let head = fleet_builds
            .iter()
            .find(|b| b.build_id == head_ref || b.build_id.starts_with(head_ref));
        let deltas = match (base, head) {
            (Some(a), Some(b)) => json!({
                "success_rate_delta_pp": b.success_rate_pct() - a.success_rate_pct(),
                "avg_facturable_tokens_delta_pct": pct_delta(a.avg_facturable_per_task(), b.avg_facturable_per_task()),
                "cache_hit_ratio_delta_pp": b.cache_hit_ratio_pct() - a.cache_hit_ratio_pct(),
                "avg_duration_delta_pct": pct_delta(a.avg_duration_secs(), b.avg_duration_secs()),
            }),
            _ => Value::Null,
        };
        json!({
            "requested_base": base_ref,
            "requested_head": head_ref,
            "base": base.map(FleetBuildAgg::to_json),
            "head": head.map(FleetBuildAgg::to_json),
            "deltas": deltas,
        })
    } else {
        Value::Null
    };
    let fleet_tasks_by_build: Vec<Value> =
        fleet_builds.iter().map(FleetBuildAgg::to_json).collect();
    let by_roadmap_item = query_roadmap_item_costs(conn, proj_filter, since_ts, 64)?;
    let usage_analytics = if compare.is_none() && proj_filter.is_empty() {
        query_usage_analytics(conn, window, now)?
    } else {
        Value::Null
    };

    Ok(json!({
        "version": 1,
        "status": "ok",
        "window_days": window,
        "project": if proj_filter.is_empty() { Value::Null } else { json!(proj_filter) },
        "totals": {
            "steps": steps_count,
            "approved": approved_count,
            "approval_rate_pct": if steps_count > 0 { (approved_count * 100) / steps_count } else { 0 },
            "tier_escalated": tier_escalated_count,
            "verifier_orthogonal": orthogonal_count,
            "total_iterations": total_iterations,
            "gate_runs": total_gate_runs,
            "gate_failures": total_gate_failures,
            "gate_saved_verifier_calls": total_gate_saved_verifier_calls,
            "stagnation_saved_iterations": total_stagnation_saved_iterations,
            "total_duration_secs": total_duration_secs,
        },
        "outcomes": outcomes,
        "by_model_pair": pairs,
        "by_build": by_build,
        "by_tier": by_tier,
        "by_roadmap_item": by_roadmap_item,
        "usage_analytics": usage_analytics,
        "comparison": comparison,
        "build_history": build_history,
        "fleet_tasks_by_build": fleet_tasks_by_build,
        "fleet_compare": fleet_compare,
        "storage": {
            "raw_rows": raw_rows,
            "daily_rows": daily_rows,
            "monthly_rows": monthly_rows,
        },
        "policy": policy,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mem_conn() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE native_delegation_graphs (
                graph_id TEXT PRIMARY KEY,
                owner TEXT NOT NULL,
                request_id TEXT NOT NULL,
                state TEXT NOT NULL,
                updated_at INTEGER NOT NULL,
                payload TEXT NOT NULL
            );
            CREATE TABLE native_delegation_graph_tasks (
                task_id TEXT PRIMARY KEY,
                graph_id TEXT NOT NULL,
                step_id TEXT NOT NULL,
                suppress_step_notices INTEGER NOT NULL DEFAULT 1
            );",
        )
        .unwrap();
        ensure_schema(&conn).unwrap();
        conn
    }

    fn sample_raw(
        graph_id: &str,
        step_id: &str,
        finished_at: i64,
        duration: i64,
    ) -> ConvergenceMetricRawRow {
        ConvergenceMetricRawRow {
            graph_id: graph_id.into(),
            step_id: step_id.into(),
            project: "64.bridget".into(),
            bridget_build_id: "build314".into(),
            model_tier: "standard".into(),
            producer_engine: "codex".into(),
            producer_model: "gpt-5.4".into(),
            verifier_engine: "".into(),
            verifier_model: "".into(),
            verifier_orthogonal: false,
            outcome: "approved".into(),
            iterations_used: 2,
            tier1_iterations: 2,
            tier2_iterations: 0,
            tier_escalated: false,
            gate_configured: true,
            gate_runs: 2,
            gate_failures: 1,
            gate_saved_verifier_calls: 1,
            stagnation_saved_iterations: 0,
            duration_secs: duration,
            input_tokens: 1_000,
            output_tokens: 400,
            cache_creation_input_tokens: 600,
            first_verifier_engine: Some("initial".into()),
            first_verifier_model: Some("first".into()),
            first_approved: Some(false),
            usage_expected: 2,
            usage_measured: 1,
            cache_read_input_tokens: 8_000,
            blackboard_reads: 0,
            blackboard_writes: 0,
            roadmap_project: String::new(),
            roadmap_item: String::new(),
            finished_at,
        }
    }

    #[test]
    fn spec314_policy_validation_enforces_time_machine_invariants() {
        let mut p = ConvergenceMetricsPolicy::default();
        assert!(validate_policy(&p).is_ok());

        p.daily_retention_days = 10;
        p.raw_retention_days = 30;
        assert!(validate_policy(&p).is_err());

        p.raw_retention_days = 10;
        p.daily_retention_days = 180;
        p.monthly_retention_months = 2; // 62 <= 180
        assert!(validate_policy(&p).is_err());

        p.monthly_retention_months = 12;
        p.graph_retention_days = 3; // < 7
        assert!(validate_policy(&p).is_err());
    }

    #[test]
    fn spec314_time_machine_rollup_conserves_sums_min_max_and_purges_graphs() {
        let mut conn = mem_conn();
        let now = 1_795_800_000_i64; // ~2026-11-27
        let old_raw = now - 45 * 86_400; // > 30 j
        let very_old_raw = now - 220 * 86_400; // > 180 j
        let ancient_raw = now - 800 * 86_400; // > 24 mois

        // Deux lignes le même jour avec verifier vide (teste NOT NULL DEFAULT '' + MIN/MAX)
        insert_raw_in_tx(&conn, &sample_raw("g1", "s1", old_raw, 40)).unwrap();
        insert_raw_in_tx(&conn, &sample_raw("g2", "s1", old_raw + 60, 120)).unwrap();
        insert_raw_in_tx(&conn, &sample_raw("g3", "s1", very_old_raw, 90)).unwrap();
        insert_raw_in_tx(&conn, &sample_raw("g4", "s1", ancient_raw, 50)).unwrap();
        // Une ligne récente qui doit rester en raw
        insert_raw_in_tx(&conn, &sample_raw("g5", "s1", now - 3600, 30)).unwrap();

        // Deux graphes anciens : un avec notice_sent=1 (purgé), un avec notice_sent=0 (conservé)
        conn.execute(
            "INSERT INTO native_delegation_graphs VALUES ('g-old-done','o','r1','completed',?1,'{\"notice_sent\":true}')",
            params![now - 40 * 86_400],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO native_delegation_graph_tasks VALUES ('t-old','g-old-done','s1',1)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO native_delegation_graphs VALUES ('g-old-unnotified','o','r2','completed',?1,'{\"notice_sent\":false}')",
            params![now - 40 * 86_400],
        )
        .unwrap();

        let rep = run_rollup_and_purge(&mut conn, now).unwrap();
        assert_eq!(rep.raw_rolled_to_daily, 4);
        assert_eq!(rep.daily_rolled_to_monthly, 2); // very_old + ancient
        assert_eq!(rep.monthly_purged, 1); // ancient > 24 mois
        assert_eq!(rep.graphs_purged, 1);

        // Vérifier conservation exacte sur la journée old_raw (2 étapes, min=40, max=120, sum=160)
        let (steps, min_d, max_d, sum_d): (i64, i64, i64, i64) = conn
            .query_row(
                "SELECT steps_count, min_duration_secs, max_duration_secs, total_duration_secs
                 FROM convergence_metrics_daily",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .unwrap();
        assert_eq!((steps, min_d, max_d, sum_d), (2, 40, 120, 160));

        // Vérifier que les tâches du graphe purgé ont bien été retirées et que g-old-unnotified reste
        let task_left: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM native_delegation_graph_tasks",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(task_left, 0);
        let graphs_left: i64 = conn
            .query_row("SELECT COUNT(*) FROM native_delegation_graphs", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(graphs_left, 1);

        // Vérifier fusion multi-paliers sur 365 jours (1 raw + 2 daily + 1 monthly = 4 étapes)
        let view = query_metrics_report(&conn, Some("64.bridget"), Some(365), None, now).unwrap();
        assert_eq!(view["totals"]["steps"], 4);
        assert_eq!(view["totals"]["gate_saved_verifier_calls"], 4);
        assert_eq!(view["storage"]["raw_rows"], 1);
        assert_eq!(view["storage"]["daily_rows"], 1);
        assert_eq!(view["storage"]["monthly_rows"], 1);

        // Idempotence : un second passage immédiat ne double ni ne purge rien de plus
        let rep2 = run_rollup_and_purge(&mut conn, now).unwrap();
        assert_eq!(rep2, ConvergenceMaintenanceReport::default());
    }

    #[test]
    fn spec316_build_metrics_compare_et_zero_double_comptage() {
        let conn = mem_conn();
        let now = 1_795_900_000_i64;
        let mut a1 = sample_raw("ga1", "s1", now - 200, 100);
        a1.bridget_build_id = "aaaa1111".into();
        a1.model_tier = "frontier".into();
        a1.input_tokens = 8_000;
        a1.output_tokens = 2_000;
        a1.cache_creation_input_tokens = 10_000;
        a1.cache_read_input_tokens = 2_000;
        insert_raw_in_tx(&conn, &a1).unwrap();
        // Réinsertion identique : doit être ignorée sans doubler `graph_build_metrics`.
        insert_raw_in_tx(&conn, &a1).unwrap();

        let mut b1 = sample_raw("gb1", "s1", now - 100, 60);
        b1.bridget_build_id = "bbbb2222".into();
        b1.model_tier = "light".into();
        b1.input_tokens = 1_000;
        b1.output_tokens = 1_000;
        b1.cache_creation_input_tokens = 2_000;
        b1.cache_read_input_tokens = 16_000;
        b1.blackboard_reads = 2;
        b1.blackboard_writes = 1;
        insert_raw_in_tx(&conn, &b1).unwrap();

        let report = query_metrics_report(
            &conn,
            Some("64.bridget"),
            Some(30),
            Some(("aaaa", "bbbb")),
            now,
        )
        .unwrap();
        assert_eq!(report["by_build"].as_array().unwrap().len(), 2);
        assert_eq!(report["by_tier"].as_array().unwrap().len(), 2);
        let cmp = &report["comparison"];
        assert_eq!(cmp["base"]["steps"], 1);
        assert_eq!(cmp["base"]["facturable_tokens"], 20_000);
        assert_eq!(cmp["head"]["steps"], 1);
        assert_eq!(cmp["head"]["facturable_tokens"], 4_000);
        assert_eq!(cmp["head"]["cache_hit_ratio_pct"], 84);
        assert_eq!(cmp["deltas"]["avg_facturable_tokens_delta_pct"], -80);
        assert_eq!(cmp["deltas"]["avg_duration_delta_pct"], -40);
    }

    #[test]
    fn spec318_fleet_metrics_build_history_et_cout_indicatif() {
        let conn = mem_conn();
        conn.execute_batch(
            "CREATE TABLE native_delegations (
                task_id TEXT PRIMARY KEY,
                owner_instance TEXT NOT NULL,
                request_id TEXT NOT NULL,
                canonical BLOB NOT NULL,
                payload TEXT NOT NULL,
                bridget_build_id TEXT NOT NULL DEFAULT ''
            );
            CREATE TABLE executions (
                execution_id TEXT PRIMARY KEY,
                agent_instance_id TEXT
            );
            CREATE TABLE execution_usage_totals (
                execution_id TEXT NOT NULL,
                generation INTEGER NOT NULL DEFAULT 1,
                source TEXT NOT NULL DEFAULT 'test',
                input_tokens INTEGER NOT NULL DEFAULT 0,
                output_tokens INTEGER NOT NULL DEFAULT 0,
                cache_creation_input_tokens INTEGER NOT NULL DEFAULT 0,
                cache_read_input_tokens INTEGER NOT NULL DEFAULT 0
            );",
        )
        .unwrap();
        let now = 1_795_900_000_i64;
        record_build_seen(&conn, "build_v1", "0.8.54", now - 300).unwrap();
        record_build_seen(&conn, "build_v2", "0.8.55", now - 100).unwrap();
        record_build_seen(&conn, "build_v2", "0.8.55", now - 50).unwrap();

        // Mission build_v1 : opus, 100k input + 20k output, échec puis succès.
        conn.execute(
            "INSERT INTO native_delegations VALUES ('t1','o1','r1',X'01',?1,'build_v1')",
            params![
                json!({
                    "state":"result_available","created_at": now - 250,"completed_at": now - 150,
                    "child":"agent-1","child_instance":"inst-1",
                    "request":{"AutoDelegateV2":{"model":"claude-opus-4-6"}}
                })
                .to_string()
            ],
        )
        .unwrap();
        conn.execute("INSERT INTO executions VALUES ('e1','inst-1')", [])
            .unwrap();
        conn.execute(
            "INSERT INTO execution_usage_totals VALUES ('e1',1,'test',100000,20000,0,0)",
            [],
        )
        .unwrap();

        // Mission build_v2 : haiku avec cache hit élevé (80%).
        conn.execute(
            "INSERT INTO native_delegations VALUES ('t2','o1','r2',X'02',?1,'build_v2')",
            params![
                json!({
                    "state":"result_available","created_at": now - 90,"completed_at": now - 50,
                    "child":"agent-2","child_instance":"inst-2",
                    "request":{"AutoDelegateV2":{"model":"claude-haiku-4-5"}}
                })
                .to_string()
            ],
        )
        .unwrap();
        conn.execute("INSERT INTO executions VALUES ('e2','inst-2')", [])
            .unwrap();
        conn.execute(
            "INSERT INTO execution_usage_totals VALUES ('e2',1,'test',10000,5000,10000,80000)",
            [],
        )
        .unwrap();

        // Mission historique sans build_id -> groupée sous legacy_pre_371.
        conn.execute(
            "INSERT INTO native_delegations VALUES ('t0','o1','r0',X'00',?1,'')",
            params![
                json!({
                    "state":"failed","created_at": now - 400,"updated_at": now - 380,
                    "child":"agent-0","child_instance":null
                })
                .to_string()
            ],
        )
        .unwrap();

        let report =
            query_metrics_report(&conn, None, Some(30), Some(("build_v1", "build_v2")), now)
                .unwrap();
        assert_eq!(report["build_history"].as_array().unwrap().len(), 2);
        assert_eq!(report["build_history"][0]["build_id"], "build_v2");
        assert_eq!(report["build_history"][0]["starts_count"], 2);
        let fleet = report["fleet_tasks_by_build"].as_array().unwrap();
        assert_eq!(fleet.len(), 3);
        let v1 = fleet
            .iter()
            .find(|x| x["bridget_build_id"] == "build_v1")
            .unwrap();
        let v2 = fleet
            .iter()
            .find(|x| x["bridget_build_id"] == "build_v2")
            .unwrap();
        assert_eq!(v1["estimated_api_equiv_usd"].as_f64().unwrap(), 1.0);
        assert_eq!(v2["estimated_api_equiv_usd"].as_f64().unwrap(), 0.0555);
        assert_eq!(v2["cache_hit_ratio_pct"], 80);
        let fcmp = &report["fleet_compare"];
        assert_eq!(fcmp["deltas"]["avg_facturable_tokens_delta_pct"], -79);
        assert_eq!(fcmp["deltas"]["cache_hit_ratio_delta_pp"], 80);
    }

    #[test]
    fn spec323_convergence_metrics_raw_migration_and_roadmap_columns() {
        let conn = Connection::open_in_memory().unwrap();
        // Table historique sans les colonnes roadmap_project / roadmap_item.
        conn.execute_batch(
            "CREATE TABLE convergence_metrics_raw (
                graph_id TEXT NOT NULL,
                step_id TEXT NOT NULL,
                project TEXT NOT NULL DEFAULT '',
                producer_engine TEXT NOT NULL DEFAULT '',
                producer_model TEXT NOT NULL DEFAULT '',
                verifier_engine TEXT NOT NULL DEFAULT '',
                verifier_model TEXT NOT NULL DEFAULT '',
                verifier_orthogonal INTEGER NOT NULL DEFAULT 0,
                outcome TEXT NOT NULL DEFAULT '',
                iterations_used INTEGER NOT NULL DEFAULT 0,
                tier1_iterations INTEGER NOT NULL DEFAULT 0,
                tier2_iterations INTEGER NOT NULL DEFAULT 0,
                tier_escalated INTEGER NOT NULL DEFAULT 0,
                gate_configured INTEGER NOT NULL DEFAULT 0,
                gate_runs INTEGER NOT NULL DEFAULT 0,
                gate_failures INTEGER NOT NULL DEFAULT 0,
                gate_saved_verifier_calls INTEGER NOT NULL DEFAULT 0,
                stagnation_saved_iterations INTEGER NOT NULL DEFAULT 0,
                duration_secs INTEGER NOT NULL DEFAULT 0,
                finished_at INTEGER NOT NULL,
                PRIMARY KEY (graph_id, step_id)
            );",
        )
        .unwrap();

        ensure_schema(&conn).unwrap();
        // Idempotence de la migration.
        ensure_schema(&conn).unwrap();

        let mut row = sample_raw("g-spec323", "s1", 1_796_500_000, 42);
        row.roadmap_project = "bridget".into();
        row.roadmap_item = "BR-C6-PONT-KAIRN".into();
        insert_raw_in_tx(&conn, &row).unwrap();

        let (proj, item): (String, String) = conn
            .query_row(
                "SELECT roadmap_project, roadmap_item FROM convergence_metrics_raw WHERE graph_id = 'g-spec323' AND step_id = 's1'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        let coverage: (u32, u32, String) = conn.query_row(
            "SELECT usage_expected, usage_measured, pricing_version FROM convergence_metrics_raw WHERE graph_id='g-spec323'",
            [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        ).unwrap();
        assert_eq!(coverage, (2, 1, "indicatif-2026-12-11".into()));
        assert_eq!(proj, "bridget");
        assert_eq!(item, "BR-C6-PONT-KAIRN");

        // Spec 324 : verifier l'agregation by_roadmap_item dans query_metrics_report.
        let mut row2 = sample_raw("g-spec323-2", "s2", 1_796_500_120, 60);
        row2.roadmap_project = "bridget".into();
        row2.roadmap_item = "BR-C6-PONT-KAIRN".into();
        row2.input_tokens = 100_000;
        row2.output_tokens = 20_000;
        row2.producer_model = "claude-sonnet-4-6".into();
        insert_raw_in_tx(&conn, &row2).unwrap();

        let report = query_metrics_report(&conn, None, Some(30), None, 1_796_500_200).unwrap();
        let items = report["by_roadmap_item"]
            .as_array()
            .expect("by_roadmap_item");
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["roadmap_project"], "bridget");
        assert_eq!(items[0]["roadmap_item"], "BR-C6-PONT-KAIRN");
        assert_eq!(items[0]["steps"], 2);
        assert_eq!(items[0]["duration_secs"], 102);
        assert!(items[0]["facturable_tokens"].as_u64().unwrap() >= 120_000);
        assert!(items[0]["estimated_api_equiv_usd"].as_f64().unwrap() > 0.0);
    }

    #[test]
    fn spec325_usage_analytics_conserves_sums_cache_savings_and_unpriced_glm() {
        let conn = mem_conn();
        conn.execute_batch(
            "CREATE TABLE usage_samples (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                agent TEXT NOT NULL,
                observed_at INTEGER NOT NULL,
                input_tokens INTEGER NOT NULL,
                output_tokens INTEGER NOT NULL,
                cache_creation_input_tokens INTEGER NOT NULL,
                cache_read_input_tokens INTEGER NOT NULL,
                source TEXT,
                provider_kind TEXT,
                model TEXT
            );
            CREATE TABLE native_delegations (
                task_id TEXT PRIMARY KEY,
                owner_instance TEXT NOT NULL,
                request_id TEXT NOT NULL,
                canonical BLOB NOT NULL,
                payload TEXT NOT NULL,
                bridget_build_id TEXT NOT NULL DEFAULT ''
            );",
        )
        .unwrap();
        let now = 1_796_578_000_i64;
        conn.execute(
            "INSERT INTO native_delegations VALUES ('t1','o','r1',X'01',?1,'b1')",
            params![
                json!({
                    "child": "agent-opus",
                    "cwd": "/Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/abc",
                    "service_tier": "fast",
                    "remote_placement": {"machine_id": "cartae"}
                })
                .to_string()
            ],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO usage_samples (agent, observed_at, input_tokens, output_tokens, cache_creation_input_tokens, cache_read_input_tokens, source, provider_kind, model)
             VALUES ('agent-opus', ?1, 100000, 20000, 50000, 1000000, 'claude-stream-json', 'claude-cartae', 'claude-opus-5-5'),
                    ('agent-glm',  ?2, 200000, 30000, 0, 500000, 'claude-stream-json', 'glm-mac', 'glm-5.4'),
                    ('agent-agy',  ?3, 0, 40000, 0, 2000000, 'acp', 'account-antigravity-gmail-monordinateur', 'gemini-4-neon-high')",
            params![now - 3600, now - 7200, now - 86_400 * 2],
        ).unwrap();

        let analytics = query_usage_analytics(&conn, 30, now).unwrap();
        assert_eq!(analytics["samples_count"], 3);
        assert_eq!(analytics["sessions_count"], 3);
        let buckets = analytics["buckets"].as_array().unwrap();
        assert_eq!(buckets.len(), 3);

        // Conservation stricte : somme des buckets == totals.
        let sum_tokens: u64 = buckets
            .iter()
            .map(|b| b["processed_tokens"].as_u64().unwrap())
            .sum();
        assert_eq!(
            sum_tokens,
            analytics["totals"]["processed_tokens"].as_u64().unwrap()
        );
        let sum_usd: f64 = buckets
            .iter()
            .map(|b| b["total_usd"].as_f64().unwrap())
            .sum();
        let tot_usd = analytics["totals"]["total_usd"].as_f64().unwrap();
        assert!(
            (sum_usd - tot_usd).abs() < 0.001,
            "sum={sum_usd} tot={tot_usd}"
        );

        // GLM est marque priced=false et ses jetons vont dans unpriced_tokens.
        let glm = buckets.iter().find(|b| b["model"] == "glm-5.4").unwrap();
        assert_eq!(glm["priced"], false);
        assert_eq!(glm["total_usd"], 0.0);
        assert_eq!(analytics["totals"]["unpriced_tokens"], 730_000);

        // Opus en service_tier=fast isole son surcout fast_premium_usd et ses economies cache.
        let opus = buckets
            .iter()
            .find(|b| b["model"] == "claude-opus-5-5")
            .unwrap();
        assert_eq!(opus["speed"], "fast");
        assert_eq!(opus["project"], "64.bridget");
        assert_eq!(opus["machine"], "cartae");
        assert!(opus["fast_premium_usd"].as_f64().unwrap() > 0.0);
        assert!(analytics["totals"]["cache_savings_usd"].as_f64().unwrap() > 5.0);
    }

    #[test]
    fn spec476_usage_analytics_burn_rate_deliveries_and_persistent_procedural_attribution() {
        let conn = Connection::open_in_memory().unwrap();
        ensure_schema(&conn).unwrap();
        conn.execute_batch(
            "CREATE TABLE usage_samples (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                agent TEXT NOT NULL,
                observed_at INTEGER NOT NULL,
                input_tokens INTEGER NOT NULL DEFAULT 0,
                output_tokens INTEGER NOT NULL DEFAULT 0,
                cache_creation_input_tokens INTEGER NOT NULL DEFAULT 0,
                cache_read_input_tokens INTEGER NOT NULL DEFAULT 0,
                source TEXT,
                provider_kind TEXT,
                model TEXT
            );
            CREATE TABLE native_delegations (
                task_id TEXT PRIMARY KEY,
                request_id TEXT NOT NULL DEFAULT '',
                bridget_build_id TEXT NOT NULL DEFAULT '',
                payload TEXT NOT NULL
            );
            CREATE TABLE native_delegation_graphs (
                graph_id TEXT PRIMARY KEY,
                payload TEXT NOT NULL
            );
            CREATE TABLE native_delegation_graph_tasks (
                task_id TEXT PRIMARY KEY,
                graph_id TEXT NOT NULL,
                step_id TEXT NOT NULL
            );",
        )
        .unwrap();

        let now = 1_796_730_000_i64;
        // Deux livraisons dans la fenetre 24 h : b1 a now - 7200, b2 a now - 3600.
        record_build_seen(&conn, "b11111111111", "0.8.55", now - 7_200).unwrap();
        record_build_seen(&conn, "b22222222222", "0.8.55", now - 3_600).unwrap();

        conn.execute(
            "INSERT INTO native_delegation_graphs (graph_id, payload) VALUES (?1, ?2)",
            params![
                "g-476",
                json!({"roadmap_ref": {"project_id": "parix", "item_id": "LOT-476"}}).to_string()
            ],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO native_delegation_graph_tasks (task_id, graph_id, step_id) VALUES (?1, ?2, ?3)",
            params!["t-done", "g-476", "step_commit"],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO native_delegation_graph_tasks (task_id, graph_id, step_id) VALUES (?1, ?2, ?3)",
            params!["t-wip", "g-476", "step_en_cours"],
        )
        .unwrap();

        // Tache 1 : terminee avec commit SHA + sujet (sous b1).
        conn.execute(
            "INSERT INTO native_delegations (task_id, request_id, bridget_build_id, payload) VALUES (?1, ?2, ?3, ?4)",
            params![
                "t-done",
                "req-done",
                "b11111111111",
                json!({
                    "child": "agent-done",
                    "cwd": "/Users/moi/Nextcloud/10.Scripts/73.parix",
                    "state": "result_available",
                    "created_at": now - 6_500,
                    "updated_at": now - 6_000,
                    "remote_placement": {"machine_id": "cartae"},
                    "workspace": {
                        "branch": "bridget/t-done",
                        "base_commit": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                        "head_commit": "299c3b404f879577c543a08f4a7d55a290a4af11",
                        "commit_count": 1,
                        "commits": [{"sha": "299c3b404f879577c543a08f4a7d55a290a4af11", "subject": "perf(ombres): Compiler les enveloppes en WASM"}]
                    }
                })
                .to_string()
            ],
        )
        .unwrap();

        // Tache 2 : en cours (branche ouverte, pas encore de commit, sous b2).
        conn.execute(
            "INSERT INTO native_delegations (task_id, request_id, bridget_build_id, payload) VALUES (?1, ?2, ?3, ?4)",
            params![
                "t-wip",
                "req-wip",
                "b22222222222",
                json!({
                    "child": "agent-wip",
                    "cwd": "/Users/moi/Nextcloud/10.Scripts/73.parix",
                    "state": "working",
                    "created_at": now - 2_000,
                    "updated_at": now - 1_500,
                    "remote_placement": {"machine_id": "cartae"},
                    "workspace": {
                        "branch": "bridget/t-wip",
                        "base_commit": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
                    }
                })
                .to_string()
            ],
        )
        .unwrap();

        conn.execute(
            "INSERT INTO usage_samples (agent, observed_at, input_tokens, output_tokens, cache_creation_input_tokens, cache_read_input_tokens, source, provider_kind, model)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            params!["agent-done", now - 6_100, 100_000, 50_000, 0, 5_000_000, "acp", "antigravity-cartae", "claude-sonnet-5-5-high"],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO usage_samples (agent, observed_at, input_tokens, output_tokens, cache_creation_input_tokens, cache_read_input_tokens, source, provider_kind, model)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            params!["agent-wip", now - 1_800, 200_000, 20_000, 0, 1_000_000, "claude-stream-json", "glm-cartae", "glm-5.4"],
        )
        .unwrap();

        // 1) Premier appel : backfill procedural 0 IA + burn_rate (pas 1 h) + 2 livraisons + 2 items (commit + wip).
        let an1 = query_usage_analytics(&conn, 1, now).unwrap();
        assert_eq!(an1["burn_rate"]["bucket_secs"], 3600);
        assert_eq!(an1["burn_rate"]["buckets"].as_array().unwrap().len(), 2);
        assert_eq!(an1["deliveries"].as_array().unwrap().len(), 2);
        assert_eq!(an1["delivery_usage"].as_array().unwrap().len(), 2);
        let commits1 = an1["by_commit"].as_array().unwrap();
        assert_eq!(commits1.len(), 2);
        let c_done = commits1.iter().find(|c| c["kind"] == "commit").unwrap();
        assert_eq!(
            c_done["commit_sha"],
            "299c3b404f879577c543a08f4a7d55a290a4af11"
        );
        assert_eq!(
            c_done["subject"],
            "perf(ombres): Compiler les enveloppes en WASM"
        );
        assert_eq!(c_done["roadmap_item"], "LOT-476");
        let c_wip = commits1.iter().find(|c| c["kind"] == "wip").unwrap();
        assert_eq!(c_wip["branch"], "bridget/t-wip");
        assert_eq!(c_wip["task_state"], "working");
        assert_eq!(
            an1["attribution_coverage"]["commit_or_wip_tokens"],
            an1["attribution_coverage"]["total_tokens"]
        );
        assert_eq!(
            an1["attribution_coverage"]["delivery_tokens"],
            an1["attribution_coverage"]["total_tokens"]
        );

        // 2) Simuler la purge 7 jours de `native_delegations` : `usage_attribution` doit tout conserver !
        conn.execute(
            "DELETE FROM native_delegations WHERE task_id = 't-done'",
            [],
        )
        .unwrap();
        let an2 = query_usage_analytics(&conn, 1, now).unwrap();
        let commits2 = an2["by_commit"].as_array().unwrap();
        assert!(
            commits2
                .iter()
                .any(|c| c["commit_sha"] == "299c3b404f879577c543a08f4a7d55a290a4af11")
        );
    }
}
