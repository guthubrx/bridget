//! Auto-maintenance disque autonome de Bridget (Spec 410) :
//! - Configuration persistée (`disk-maintenance.json`, droits `0600`) partagée entre
//!   `bridget-core`, les workers locaux et la console Web ;
//! - Sauvetage sans perte des worktrees non commités dans `refs/bridget-salvage/<id>`
//!   avant retrait du checkout sur disque, puis expiration bornée des références ;
//! - Purge SQLite périodique des tables d'audit/idempotence/livraison expirées dans
//!   `bridget.db`, rotation des sauvegardes compressées et compactage `VACUUM` contrôlé ;
//! - Mesure directe de l'empreinte disque Bridget par catégorie (0 jeton IA).

use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub const CONFIG_FILE_NAME: &str = "disk-maintenance.json";
pub const STATE_FILE_NAME: &str = "disk-maintenance-state.json";
/// Sorties de compilation recréables, même non ignorées par le dépôt (ex. `target-banc/`) :
/// elles ne rendent pas un worktree « sale » et n'entrent jamais dans une sauvegarde Git.
pub(crate) const BUILD_OUTPUT_EXCLUDES: [&str; 6] = [
    ":(exclude,glob)target*/**",
    ":(exclude,glob)**/target*/**",
    ":(exclude,glob)node_modules/**",
    ":(exclude,glob)**/node_modules/**",
    ":(exclude,glob)build/**",
    ":(exclude,glob)**/build/**",
];
const WAL_TRUNCATE_THRESHOLD_BYTES: u64 = 64 * 1024 * 1024;
const FEDERATION_LOG_MAX_BYTES: u64 = 5 * 1024 * 1024;
const FEDERATION_LOG_KEEP_TAIL_BYTES: u64 = 256 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct DiskMaintenanceConfig {
    pub enabled: bool,
    pub commit_view_retention_hours: u32,
    pub clean_worktree_retention_hours: u32,
    pub dirty_worktree_salvage_hours: u32,
    pub salvage_ref_retention_days: u32,
    pub db_retention_days: u32,
    pub db_vacuum_min_freelist_mb: u32,
    pub db_sweep_interval_hours: u32,
    pub keep_db_backups: u32,
    pub compress_db_backups: bool,
}

impl Default for DiskMaintenanceConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            commit_view_retention_hours: 2,
            clean_worktree_retention_hours: 4,
            dirty_worktree_salvage_hours: 48,
            salvage_ref_retention_days: 30,
            db_retention_days: 30,
            db_vacuum_min_freelist_mb: 16,
            db_sweep_interval_hours: 24,
            keep_db_backups: 3,
            compress_db_backups: true,
        }
    }
}

impl DiskMaintenanceConfig {
    pub fn normalized(mut self) -> Self {
        self.commit_view_retention_hours = self.commit_view_retention_hours.clamp(1, 720);
        self.clean_worktree_retention_hours = self.clean_worktree_retention_hours.clamp(1, 720);
        self.dirty_worktree_salvage_hours = self.dirty_worktree_salvage_hours.clamp(1, 720);
        self.salvage_ref_retention_days = self.salvage_ref_retention_days.clamp(1, 365);
        self.db_retention_days = self.db_retention_days.clamp(3, 365);
        self.db_vacuum_min_freelist_mb = self.db_vacuum_min_freelist_mb.clamp(4, 512);
        self.db_sweep_interval_hours = self.db_sweep_interval_hours.clamp(1, 168);
        self.keep_db_backups = self.keep_db_backups.clamp(1, 10);
        self
    }

    pub fn load(namespace_root: &Path) -> Self {
        let path = namespace_root.join(CONFIG_FILE_NAME);
        let Ok(raw) = fs::read_to_string(&path) else {
            return Self::default();
        };
        serde_json::from_str::<Self>(&raw)
            .map(Self::normalized)
            .unwrap_or_default()
    }

    pub fn load_default() -> Self {
        let cfg = crate::daemon::DaemonConfig::default();
        if let Some(root) = cfg.db_path.parent() {
            Self::load(root)
        } else {
            Self::default()
        }
    }

    pub fn save(&self, namespace_root: &Path) -> Result<PathBuf, String> {
        let norm = self.clone().normalized();
        let bytes = serde_json::to_vec_pretty(&norm).map_err(|e| e.to_string())?;
        write_private_atomic(&namespace_root.join(CONFIG_FILE_NAME), &bytes)?;
        Ok(namespace_root.join(CONFIG_FILE_NAME))
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct DiskMaintenanceState {
    pub last_run_at: Option<i64>,
    pub last_rows_deleted: u64,
    pub last_db_bytes_before: u64,
    pub last_db_bytes_after: u64,
    pub last_vacuum_ran: bool,
    pub last_backups_removed: usize,
    pub last_error: Option<String>,
}

impl DiskMaintenanceState {
    pub fn load(namespace_root: &Path) -> Self {
        let path = namespace_root.join(STATE_FILE_NAME);
        let Ok(raw) = fs::read_to_string(&path) else {
            return Self::default();
        };
        serde_json::from_str(&raw).unwrap_or_default()
    }

    pub fn save(&self, namespace_root: &Path) -> Result<(), String> {
        let bytes = serde_json::to_vec_pretty(self).map_err(|e| e.to_string())?;
        write_private_atomic(&namespace_root.join(STATE_FILE_NAME), &bytes)
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct DbMaintenanceReport {
    pub ran_at: i64,
    pub retention_days: u32,
    pub rows_deleted_idempotency: u64,
    pub rows_deleted_deliveries: u64,
    pub rows_deleted_submissions: u64,
    pub rows_deleted_admissions: u64,
    pub rows_deleted_delegations: u64,
    pub total_rows_deleted: u64,
    pub db_bytes_before: u64,
    pub db_bytes_after: u64,
    pub reclaimed_bytes: u64,
    pub freelist_bytes_before_vacuum: u64,
    pub vacuum_ran: bool,
    pub backups_removed: usize,
}

fn now_unix() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn write_private_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = path.parent().ok_or("path_parent_missing")?;
    fs::create_dir_all(parent).map_err(|e| format!("mkdir_failed: {e}"))?;
    let tmp = parent.join(format!(
        ".{}.{}.tmp",
        path.file_name().and_then(|n| n.to_str()).unwrap_or("file"),
        uuid::Uuid::new_v4().simple()
    ));
    let mut f = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&tmp)
        .map_err(|e| format!("tmp_open_failed: {e}"))?;
    f.write_all(bytes).and_then(|_| f.sync_all()).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("tmp_write_failed: {e}")
    })?;
    drop(f);
    fs::rename(&tmp, path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("rename_failed: {e}")
    })?;
    let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
    if let Ok(dir) = File::open(parent) {
        let _ = dir.sync_all();
    }
    Ok(())
}

/// Worktrees propres retirés par passage de purge : 2 au repos, 10 quand le disque a
/// moins de 15 % libres (des missions de 5 à 7 Gio en rafale dépassent sinon la purge).
pub(crate) fn worktree_purge_batch(path: &Path) -> usize {
    purge_batch_for(statvfs_bytes(path))
}

fn purge_batch_for(space: Option<(u64, u64)>) -> usize {
    match space {
        Some((free, total)) if total > 0 && free.saturating_mul(100) < total.saturating_mul(15) => {
            10
        }
        _ => 2,
    }
}

fn statvfs_bytes(path: &Path) -> Option<(u64, u64)> {
    use std::os::unix::ffi::OsStrExt;
    let c_path = std::ffi::CString::new(path.as_os_str().as_bytes()).ok()?;
    // SAFETY: pointeur CString valide le temps de l'appel ; structure mise à zéro.
    unsafe {
        let mut stat: libc::statvfs = std::mem::zeroed();
        if libc::statvfs(c_path.as_ptr(), &mut stat) != 0 {
            return None;
        }
        #[allow(clippy::unnecessary_cast)]
        let free = stat.f_bavail as u64 * stat.f_frsize as u64;
        #[allow(clippy::unnecessary_cast)]
        let total = stat.f_blocks as u64 * stat.f_frsize as u64;
        Some((free, total))
    }
}

fn dir_bytes_bounded(root: &Path, max_entries: usize) -> u64 {
    if !root.exists() {
        return 0;
    }
    if let Ok(meta) = fs::symlink_metadata(root)
        && meta.is_file()
    {
        return meta.len();
    }
    let mut total = 0u64;
    let mut seen = 0usize;
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            seen += 1;
            if seen > max_entries {
                return total;
            }
            let p = entry.path();
            let Ok(meta) = fs::symlink_metadata(&p) else {
                continue;
            };
            if meta.file_type().is_symlink() {
                continue;
            }
            if meta.is_dir() {
                stack.push(p);
            } else {
                total = total.saturating_add(meta.len());
            }
        }
    }
    total
}

fn is_db_backup_name(name: &str) -> bool {
    name.starts_with("bridget.db.before-")
        && (name.ends_with(".bak") || name.ends_with(".bak.zst") || name.ends_with(".bak.gz"))
}

/// Rotation conservatrice des sauvegardes `bridget.db.before-*.bak{,.zst,.gz}` + compression
/// opportuniste des anciens `.bak` non compressés lorsque `compress` est activé.
pub fn rotate_db_backups(namespace_root: &Path, keep: usize, compress: bool) -> usize {
    let keep = keep.max(1);
    let Ok(entries) = fs::read_dir(namespace_root) else {
        return 0;
    };
    let mut backups: Vec<(PathBuf, SystemTime)> = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if !is_db_backup_name(name) {
            continue;
        }
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if !meta.is_file() {
            continue;
        }
        let mtime = meta.modified().unwrap_or(UNIX_EPOCH);
        backups.push((path, mtime));
    }
    backups.sort_by(|a, b| b.1.cmp(&a.1));
    let mut removed = 0usize;
    let kept: Vec<PathBuf> = backups.iter().take(keep).map(|(p, _)| p.clone()).collect();
    for (path, _) in backups.into_iter().skip(keep) {
        if fs::remove_file(path).is_ok() {
            removed += 1;
        }
    }
    if compress {
        for path in kept {
            if path
                .file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.ends_with(".bak"))
            {
                let zst_ok = Command::new("zstd")
                    .args(["-q", "-T0", "-3", "--rm", "-f"])
                    .arg(&path)
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status()
                    .is_ok_and(|s| s.success());
                if zst_ok {
                    let mut zst_path = path.as_os_str().to_os_string();
                    zst_path.push(".zst");
                    let _ = fs::set_permissions(
                        PathBuf::from(zst_path),
                        fs::Permissions::from_mode(0o600),
                    );
                } else {
                    let gz_ok = Command::new("gzip")
                        .args(["-1", "-f"])
                        .arg(&path)
                        .stdin(Stdio::null())
                        .stdout(Stdio::null())
                        .stderr(Stdio::null())
                        .status()
                        .is_ok_and(|s| s.success());
                    if gz_ok {
                        let mut gz_path = path.as_os_str().to_os_string();
                        gz_path.push(".gz");
                        let _ = fs::set_permissions(
                            PathBuf::from(gz_path),
                            fs::Permissions::from_mode(0o600),
                        );
                    }
                }
            }
        }
    }
    removed
}

pub fn collect_disk_footprint(namespace_root: &Path, db_path: &Path) -> Value {
    let home = std::env::var("HOME").map(PathBuf::from).ok();
    let db_bytes = fs::symlink_metadata(db_path).map(|m| m.len()).unwrap_or(0);
    let mut backups_bytes = 0u64;
    let mut backups_count = 0usize;
    if let Ok(entries) = fs::read_dir(namespace_root) {
        for entry in entries.flatten() {
            let p = entry.path();
            if let Some(name) = p.file_name().and_then(|n| n.to_str())
                && is_db_backup_name(name)
                && let Ok(m) = fs::symlink_metadata(&p)
                && m.is_file()
            {
                backups_bytes = backups_bytes.saturating_add(m.len());
                backups_count += 1;
            }
        }
    }
    let projects_bytes = home
        .as_ref()
        .map(|h| dir_bytes_bounded(&h.join(".local/share/bridget-projects"), 250_000))
        .unwrap_or(0);
    let worker_store_bytes = home
        .as_ref()
        .map(|h| dir_bytes_bounded(&h.join(".local/share/bridget-worker"), 100_000))
        .unwrap_or(0);
    let maintenance_bytes = home
        .as_ref()
        .map(|h| dir_bytes_bounded(&h.join(".local/share/bridget-maintenance"), 50_000))
        .unwrap_or(0);
    let (free_bytes, total_bytes) = statvfs_bytes(namespace_root).unwrap_or((0, 0));
    let used_pct = if total_bytes > 0 {
        ((total_bytes.saturating_sub(free_bytes)) as f64 * 100.0 / total_bytes as f64).round()
            as u64
    } else {
        0
    };
    json!({
        "disk_free_bytes": free_bytes,
        "disk_total_bytes": total_bytes,
        "disk_used_pct": used_pct,
        "bridget_db_bytes": db_bytes,
        "db_backups_bytes": backups_bytes,
        "db_backups_count": backups_count,
        "projects_bytes": projects_bytes,
        "worker_store_bytes": worker_store_bytes,
        "maintenance_bytes": maintenance_bytes,
    })
}

fn table_exists(conn: &Connection, name: &str) -> bool {
    conn.query_row(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1",
        [name],
        |_| Ok(()),
    )
    .is_ok()
}

/// Purge les tables volumineuses expirées de `bridget.db` sans jamais toucher aux tâches/graphes
/// actifs, à l'historique `ledger`, à la mémoire des spécialistes ni aux artefacts publiés.
pub fn run_db_maintenance(
    namespace_root: &Path,
    db_path: &Path,
    cfg: &DiskMaintenanceConfig,
    force_vacuum: bool,
) -> Result<DbMaintenanceReport, String> {
    let cfg = cfg.clone().normalized();
    let now = now_unix();
    let cutoff = now.saturating_sub(i64::from(cfg.db_retention_days) * 86_400);
    let expired_cutoff = cutoff.min(now.saturating_sub(86_400));

    let db_bytes_before = fs::symlink_metadata(db_path).map(|m| m.len()).unwrap_or(0);
    let conn = Connection::open(db_path).map_err(|e| format!("db_open_failed: {e}"))?;
    conn.busy_timeout(Duration::from_secs(5))
        .map_err(|e| format!("db_busy_timeout_failed: {e}"))?;
    let _ = conn.execute_batch("PRAGMA foreign_keys = ON;");

    let mut report = DbMaintenanceReport {
        ran_at: now,
        retention_days: cfg.db_retention_days,
        db_bytes_before,
        ..Default::default()
    };

    if table_exists(&conn, "idempotency_records") {
        let n = conn
            .execute(
                "DELETE FROM idempotency_records WHERE state = 'terminal' AND expires_at > 0 AND expires_at < ?1",
                [expired_cutoff],
            )
            .map_err(|e| format!("purge_idempotency_failed: {e}"))?;
        report.rows_deleted_idempotency = n as u64;
    }

    if table_exists(&conn, "send_deliveries") {
        let n = conn
            .execute(
                "DELETE FROM send_deliveries WHERE phase IN ('acked','cancelled','indeterminate','orphaned') AND expires_at > 0 AND expires_at < ?1",
                [expired_cutoff],
            )
            .map_err(|e| format!("purge_deliveries_failed: {e}"))?;
        report.rows_deleted_deliveries = n as u64;
    }

    // work_submissions est référencé par executions/message_correlations/specialist_requests :
    // on vide uniquement la colonne volumineuse `message_json` (nullable) afin de préserver
    // toutes les clés étrangères et identifiants.
    if table_exists(&conn, "work_submissions") {
        let n = conn
            .execute(
                "UPDATE work_submissions SET message_json = NULL WHERE state != 'prepared' AND accepted_at > 0 AND accepted_at < ?1 AND message_json IS NOT NULL",
                [cutoff],
            )
            .map_err(|e| format!("purge_submissions_failed: {e}"))?;
        report.rows_deleted_submissions = n as u64;
    }

    if table_exists(&conn, "auto_admission_receipts") {
        let sql = if table_exists(&conn, "native_delegations") {
            "DELETE FROM auto_admission_receipts WHERE state IN ('admitted','refused','cancelled') AND updated_at > 0 AND updated_at < ?1 AND (task_id IS NULL OR task_id NOT IN (SELECT task_id FROM native_delegations WHERE json_extract(payload,'$.state') NOT IN ('result_available','failed','cancelled')))"
        } else {
            "DELETE FROM auto_admission_receipts WHERE state IN ('admitted','refused','cancelled') AND updated_at > 0 AND updated_at < ?1"
        };
        let n = conn
            .execute(sql, [cutoff])
            .map_err(|e| format!("purge_admissions_failed: {e}"))?;
        report.rows_deleted_admissions = n as u64;
    }

    if table_exists(&conn, "native_delegations") {
        let sql = if table_exists(&conn, "native_delegation_graph_tasks")
            && table_exists(&conn, "native_delegation_graphs")
        {
            "DELETE FROM native_delegations WHERE json_extract(payload,'$.state') IN ('result_available','failed','cancelled') AND coalesce(json_extract(payload,'$.cleanup_done'),0)=1 AND coalesce(json_extract(payload,'$.updated_at'),0) > 0 AND coalesce(json_extract(payload,'$.updated_at'),0) < ?1 AND task_id NOT IN (SELECT t.task_id FROM native_delegation_graph_tasks t JOIN native_delegation_graphs g ON g.graph_id = t.graph_id WHERE g.state NOT IN ('completed','failed','cancelled','partial_failure'))"
        } else {
            "DELETE FROM native_delegations WHERE json_extract(payload,'$.state') IN ('result_available','failed','cancelled') AND coalesce(json_extract(payload,'$.cleanup_done'),0)=1 AND coalesce(json_extract(payload,'$.updated_at'),0) > 0 AND coalesce(json_extract(payload,'$.updated_at'),0) < ?1"
        };
        let n = conn
            .execute(sql, [cutoff])
            .map_err(|e| format!("purge_delegations_failed: {e}"))?;
        report.rows_deleted_delegations = n as u64;
    }

    report.total_rows_deleted = report.rows_deleted_idempotency
        + report.rows_deleted_deliveries
        + report.rows_deleted_submissions
        + report.rows_deleted_admissions
        + report.rows_deleted_delegations;

    let freelist_count: u64 = conn
        .query_row("PRAGMA freelist_count", [], |r| r.get(0))
        .unwrap_or(0);
    let page_size: u64 = conn
        .query_row("PRAGMA page_size", [], |r| r.get(0))
        .unwrap_or(4096);
    let freelist_bytes = freelist_count.saturating_mul(page_size);
    report.freelist_bytes_before_vacuum = freelist_bytes;

    let _ = conn.execute_batch(&format!(
        "PRAGMA journal_size_limit = {WAL_TRUNCATE_THRESHOLD_BYTES};"
    ));

    let wal_path = PathBuf::from(format!("{}-wal", db_path.display()));
    let wal_bytes_before = fs::symlink_metadata(&wal_path)
        .map(|m| m.len())
        .unwrap_or(0);

    let min_vacuum_bytes = u64::from(cfg.db_vacuum_min_freelist_mb) * 1024 * 1024;
    if force_vacuum || freelist_bytes >= min_vacuum_bytes {
        let _ = conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
        if conn.execute_batch("VACUUM;").is_ok() {
            let _ = conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
            report.vacuum_ran = true;
        }
    } else if wal_bytes_before > WAL_TRUNCATE_THRESHOLD_BYTES || report.total_rows_deleted > 0 {
        let _ = conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
    }
    drop(conn);
    let _ = trim_federation_logs_default();

    report.backups_removed = rotate_db_backups(
        namespace_root,
        cfg.keep_db_backups as usize,
        cfg.compress_db_backups,
    );
    report.db_bytes_after = fs::symlink_metadata(db_path).map(|m| m.len()).unwrap_or(0);
    report.reclaimed_bytes = report.db_bytes_before.saturating_sub(report.db_bytes_after);

    let state = DiskMaintenanceState {
        last_run_at: Some(now),
        last_rows_deleted: report.total_rows_deleted,
        last_db_bytes_before: report.db_bytes_before,
        last_db_bytes_after: report.db_bytes_after,
        last_vacuum_ran: report.vacuum_ran,
        last_backups_removed: report.backups_removed,
        last_error: None,
    };
    let _ = state.save(namespace_root);
    Ok(report)
}

/// Tronque en place tout journal de tunnel SSH fédéré (`logs/*.log`) dépassant `max_bytes`
/// en conservant ses `keep_tail_bytes` derniers octets, sans casser le descripteur ouvert
/// par launchd ou systemd. Retourne le nombre de fichiers tronqués.
pub(crate) fn trim_federation_logs_in_dir(
    federation_root: &Path,
    max_bytes: u64,
    keep_tail_bytes: u64,
) -> usize {
    let Ok(entries) = fs::read_dir(federation_root) else {
        return 0;
    };
    let mut trimmed = 0usize;
    for entry in entries.flatten() {
        let logs_dir = entry.path().join("logs");
        let Ok(log_entries) = fs::read_dir(&logs_dir) else {
            continue;
        };
        for log_entry in log_entries.flatten() {
            let path = log_entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("log") {
                continue;
            }
            let Ok(meta) = fs::symlink_metadata(&path) else {
                continue;
            };
            if !meta.file_type().is_file() || meta.len() <= max_bytes {
                continue;
            }
            let keep = keep_tail_bytes.min(meta.len()) as usize;
            let Ok(mut file) = OpenOptions::new().read(true).write(true).open(&path) else {
                continue;
            };
            let mut tail = vec![0u8; keep];
            let start = meta.len().saturating_sub(keep as u64);
            if file.seek(SeekFrom::Start(start)).is_ok()
                && file.read_exact(&mut tail).is_ok()
                && file.seek(SeekFrom::Start(0)).is_ok()
                && file.write_all(&tail).is_ok()
                && file.set_len(tail.len() as u64).is_ok()
            {
                let _ = file.sync_data();
                trimmed += 1;
            }
        }
    }
    trimmed
}

/// Applique la rotation bornée des journaux de fédération sous `~/.local/share/bridget-federation`.
pub(crate) fn trim_federation_logs_default() -> usize {
    let Ok(home) = std::env::var("HOME") else {
        return 0;
    };
    let root = PathBuf::from(home).join(".local/share/bridget-federation");
    trim_federation_logs_in_dir(
        &root,
        FEDERATION_LOG_MAX_BYTES,
        FEDERATION_LOG_KEEP_TAIL_BYTES,
    )
}

/// Sauvegarde sans perte tous les fichiers modifiés et non suivis (hors `.gitignore`) d'un
/// worktree sale dans une référence Git dédiée `refs/bridget-salvage/<short_id>`, sans jamais
/// modifier `HEAD` ni aucune branche `refs/heads/*`, en utilisant un index temporaire privé.
/// Retourne le SHA après création exclusive de la référence et publication
/// de la preuve qui permettra de restaurer le bon checkout.
pub(crate) fn salvage_dirty_worktree_to_git(
    toplevel: &Path,
    worktree_path: &Path,
    short_id: &str,
) -> Result<String, String> {
    let clean_id: String = short_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .take(48)
        .collect();
    if clean_id.is_empty() {
        return Err("salvage_invalid_id".into());
    }
    let head_out = Command::new("git")
        .arg("-C")
        .arg(worktree_path)
        .args(["rev-parse", "--verify", "HEAD"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .map_err(|e| format!("salvage_head_spawn: {e}"))?;
    if !head_out.status.success() {
        return Err("salvage_head_unreadable".into());
    }
    let head_sha = String::from_utf8_lossy(&head_out.stdout).trim().to_owned();
    if head_sha.len() != 40 || !head_sha.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("salvage_head_invalid".into());
    }

    let tmp_idx = std::env::temp_dir().join(format!(
        "bridget-salvage-{}.idx",
        uuid::Uuid::new_v4().simple()
    ));
    let _ = fs::remove_file(&tmp_idx);

    let run_with_idx = |args: &[&str]| -> Result<String, String> {
        let out = Command::new("git")
            .arg("-C")
            .arg(worktree_path)
            .args(args)
            .env("GIT_INDEX_FILE", &tmp_idx)
            .env("LC_ALL", "C")
            .env("GIT_AUTHOR_NAME", "Bridget Salvage")
            .env("GIT_AUTHOR_EMAIL", "salvage@example.com")
            .env("GIT_COMMITTER_NAME", "Bridget Salvage")
            .env("GIT_COMMITTER_EMAIL", "salvage@example.com")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .output()
            .map_err(|e| format!("salvage_git_spawn: {e}"))?;
        // `git add` sort en 1 quand une exclusion de sortie de compilation couvre un chemin
        // deja ignore (ex. `target/`) ; l'index temporaire est pourtant ecrit, sans ce chemin.
        let only_ignored_notice = args.contains(&"add")
            && out.status.code() == Some(1)
            && String::from_utf8_lossy(&out.stderr)
                .starts_with("The following paths are ignored by one of your .gitignore files:");
        if !out.status.success() && !only_ignored_notice {
            return Err(format!(
                "salvage_git_failed({:?}): {}",
                args,
                String::from_utf8_lossy(&out.stderr).trim()
            ));
        }
        Ok(String::from_utf8_lossy(&out.stdout).trim().to_owned())
    };

    let result = (|| -> Result<String, String> {
        let branch = run_with_idx(&["symbolic-ref", "--short", "HEAD"])?;
        // Conserver aussi l'index : le contenu préparé peut différer à
        // la fois du dernier commit et du fichier visible. En cas de
        // conflits non résolus, write-tree échoue et le dossier reste.
        let staged =
            crate::workspace_git::run_git(worktree_path, &["write-tree"], Duration::from_secs(30))?
                .complete()?;
        let staged_commit = run_with_idx(&[
            "commit-tree",
            &staged,
            "-p",
            &head_sha,
            "-m",
            "Index avant sauvegarde",
        ])?;
        run_with_idx(&["read-tree", &staged])?;
        let mut add_args = vec!["-c", "advice.addIgnoredFile=false", "add", "-A", "--", "."];
        add_args.extend(BUILD_OUTPUT_EXCLUDES);
        run_with_idx(&add_args)?;
        let tree_sha = run_with_idx(&["write-tree"])?;
        let msg = format!("bridget-salvage: {clean_id}");
        let commit_sha = run_with_idx(&[
            "commit-tree",
            &tree_sha,
            "-p",
            &head_sha,
            "-p",
            &staged_commit,
            "-m",
            &msg,
        ])?;
        if commit_sha.len() != 40 || !commit_sha.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err("salvage_commit_invalid".into());
        }
        let mut ref_name = format!("refs/bridget-salvage/{clean_id}");
        if run_with_idx(&["show-ref", "--verify", "--quiet", &ref_name]).is_ok() {
            ref_name.push_str(&format!("-{}", uuid::Uuid::new_v4().simple()));
        }
        // L'ancien objet vide exige une création, même en cas de course.
        let upd = Command::new("git")
            .arg("-C")
            .arg(toplevel)
            .args(["update-ref", "--no-deref", &ref_name, &commit_sha, ""])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .output()
            .map_err(|e| format!("salvage_updateref_spawn: {e}"))?;
        if !upd.status.success() {
            return Err(format!(
                "salvage_updateref_failed: {}",
                String::from_utf8_lossy(&upd.stderr).trim()
            ));
        }
        let ver = Command::new("git")
            .arg("-C")
            .arg(toplevel)
            .args(["rev-parse", "--verify", &ref_name])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .output()
            .map_err(|e| format!("salvage_verify_spawn: {e}"))?;
        if !ver.status.success() || String::from_utf8_lossy(&ver.stdout).trim() != commit_sha {
            return Err("salvage_verify_mismatch".into());
        }
        crate::workspace_git::save_salvage(
            toplevel,
            worktree_path,
            &branch,
            &ref_name,
            &commit_sha,
        )?;
        Ok(commit_sha)
    })();

    let _ = fs::remove_file(&tmp_idx);
    result
}

/// Supprime les références `refs/bridget-salvage/*` plus anciennes que `retention_days` jours
/// et déclenche `git gc --auto` si au moins une référence a expiré.
pub(crate) fn prune_expired_salvage_refs(toplevel: &Path, now: i64, retention_days: u32) -> usize {
    let cutoff = now.saturating_sub(i64::from(retention_days.max(1)) * 86_400);
    let Ok(out) = Command::new("git")
        .arg("-C")
        .arg(toplevel)
        .args([
            "for-each-ref",
            "--format=%(refname) %(committerdate:unix) %(objectname)",
            "refs/bridget-salvage",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .output()
    else {
        return 0;
    };
    if !out.status.success() {
        return 0;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let mut removed = 0usize;
    for line in text.lines() {
        let mut parts = line.split_whitespace();
        let (Some(refname), Some(ts_str)) = (parts.next(), parts.next()) else {
            continue;
        };
        if !refname.starts_with("refs/bridget-salvage/") {
            continue;
        }
        let Ok(ts) = ts_str.parse::<i64>() else {
            continue;
        };
        let Some(expected) = parts.next() else {
            continue;
        };
        if ts < cutoff {
            let ok = Command::new("git")
                .arg("-C")
                .arg(toplevel)
                .args(["update-ref", "--no-deref", "-d", refname, expected])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .is_ok_and(|s| s.success());
            if ok {
                removed += 1;
            }
        }
    }
    if removed > 0 {
        let _ = Command::new("git")
            .arg("-C")
            .arg(toplevel)
            .args(["gc", "--auto"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    removed
}

/// CLI `bridget maintenance status|set|run`.
pub fn run_cli(args: &[String]) -> Result<Value, String> {
    let sub = args.first().map(String::as_str).unwrap_or("status");
    let cfg_daemon = crate::daemon::DaemonConfig::default();
    let namespace_root = cfg_daemon
        .db_path
        .parent()
        .ok_or("namespace_root_unavailable")?
        .to_path_buf();

    match sub {
        "status" => {
            let cfg = DiskMaintenanceConfig::load(&namespace_root);
            let state = DiskMaintenanceState::load(&namespace_root);
            let footprint = collect_disk_footprint(&namespace_root, &cfg_daemon.db_path);
            Ok(json!({
                "status": "ok",
                "config": cfg,
                "state": state,
                "footprint": footprint,
                "config_path": namespace_root.join(CONFIG_FILE_NAME),
            }))
        }
        "set" => {
            let mut raw_json: Option<String> = None;
            let mut i = 1usize;
            while i < args.len() {
                if args[i] == "--payload" && i + 1 < args.len() {
                    raw_json = Some(args[i + 1].clone());
                    i += 2;
                } else {
                    i += 1;
                }
            }
            let raw = raw_json.ok_or("maintenance_set_missing_payload")?;
            let parsed: DiskMaintenanceConfig = serde_json::from_str(&raw)
                .map_err(|e| format!("maintenance_config_invalid: {e}"))?;
            let norm = parsed.normalized();
            let path = norm.save(&namespace_root)?;
            Ok(json!({
                "status": "ok",
                "config": norm,
                "config_path": path,
            }))
        }
        "run" => {
            let force_vacuum = args.iter().any(|a| a == "--vacuum");
            let cfg = DiskMaintenanceConfig::load(&namespace_root);
            let report =
                run_db_maintenance(&namespace_root, &cfg_daemon.db_path, &cfg, force_vacuum)?;
            let footprint = collect_disk_footprint(&namespace_root, &cfg_daemon.db_path);
            Ok(json!({
                "status": "ok",
                "report": report,
                "footprint": footprint,
            }))
        }
        other => Err(format!("maintenance_subcommand_unknown: {other}")),
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn incb4dc9b2c_purge_acceleree_sous_pression_disque() {
        assert_eq!(super::purge_batch_for(Some((10, 100))), 10);
        assert_eq!(super::purge_batch_for(Some((15, 100))), 2);
        assert_eq!(super::purge_batch_for(Some((50, 100))), 2);
        assert_eq!(super::purge_batch_for(None), 2);
        assert_eq!(super::purge_batch_for(Some((0, 0))), 2);
    }

    use super::*;

    #[test]
    fn spec410_salvage_dirty_worktree_preserves_uncommitted_files_and_expires_ref() {
        let root = std::env::temp_dir().join(format!("b-salvage-{}", uuid::Uuid::new_v4()));
        let repo = root.join("repo");
        fs::create_dir_all(&repo).unwrap();
        let git = |dir: &Path, args: &[&str]| {
            let out = Command::new("git")
                .arg("-C")
                .arg(dir)
                .args(args)
                .env("GIT_AUTHOR_NAME", "Test")
                .env("GIT_AUTHOR_EMAIL", "test@example.com")
                .env("GIT_COMMITTER_NAME", "Test")
                .env("GIT_COMMITTER_EMAIL", "test@example.com")
                .output()
                .unwrap();
            assert!(
                out.status.success(),
                "git {:?} failed: {}",
                args,
                String::from_utf8_lossy(&out.stderr)
            );
            String::from_utf8_lossy(&out.stdout).trim().to_owned()
        };

        git(&repo, &["init", "-b", "main"]);
        fs::write(repo.join(".gitignore"), ".worktrees/\ntarget/\n").unwrap();
        fs::write(repo.join("src.rs"), "fn v1() {}\n").unwrap();
        git(&repo, &["add", "."]);
        git(&repo, &["commit", "-m", "init"]);
        let main_before = git(&repo, &["rev-parse", "main"]);

        let wt = repo.join(".worktrees/dirty999");
        fs::create_dir_all(repo.join(".worktrees")).unwrap();
        git(
            &repo,
            &[
                "worktree",
                "add",
                "-b",
                "bridget/dirty999",
                wt.to_str().unwrap(),
            ],
        );
        fs::write(wt.join("src.rs"), "fn v2_unsaved() {}\n").unwrap();
        fs::write(wt.join("new_draft.txt"), "brouillon precieux\n").unwrap();
        fs::create_dir_all(wt.join("target")).unwrap();
        fs::write(wt.join("target/heavy.bin"), vec![0u8; 4096]).unwrap();
        fs::create_dir_all(wt.join("target-banc/release")).unwrap();
        fs::write(wt.join("target-banc/release/heavy.bin"), vec![0u8; 4096]).unwrap();

        let salvage_sha = salvage_dirty_worktree_to_git(&repo, &wt, "dirty999").unwrap();
        assert_eq!(git(&repo, &["rev-parse", "main"]), main_before);
        assert_eq!(
            git(&repo, &["rev-parse", "refs/bridget-salvage/dirty999"]),
            salvage_sha
        );
        // Supprimer le worktree ne perd aucun fichier modifie ou cree : tout reste dans refs/bridget-salvage/dirty999.
        git(
            &repo,
            &["worktree", "remove", "--force", wt.to_str().unwrap()],
        );
        assert!(!wt.exists());
        assert_eq!(
            git(&repo, &["show", "refs/bridget-salvage/dirty999:src.rs"]),
            "fn v2_unsaved() {}"
        );
        assert_eq!(
            git(
                &repo,
                &["show", "refs/bridget-salvage/dirty999:new_draft.txt"]
            ),
            "brouillon precieux"
        );
        // Le fichier ignore target/heavy.bin n'a pas pollue Git.
        let ignored_check = Command::new("git")
            .arg("-C")
            .arg(&repo)
            .args([
                "cat-file",
                "-e",
                "refs/bridget-salvage/dirty999:target/heavy.bin",
            ])
            .status()
            .unwrap();
        assert!(!ignored_check.success());
        // Une sortie de compilation non ignoree (target-banc/) reste hors de la sauvegarde.
        let banc_check = Command::new("git")
            .arg("-C")
            .arg(&repo)
            .args([
                "cat-file",
                "-e",
                "refs/bridget-salvage/dirty999:target-banc/release/heavy.bin",
            ])
            .status()
            .unwrap();
        assert!(!banc_check.success());

        // Expiration apres 31 jours -> la reference de sauvetage est purgee proprement.
        let now = now_unix();
        assert_eq!(prune_expired_salvage_refs(&repo, now + 31 * 86_400, 30), 1);
        let gone = Command::new("git")
            .arg("-C")
            .arg(&repo)
            .args(["rev-parse", "--verify", "refs/bridget-salvage/dirty999"])
            .status()
            .unwrap();
        assert!(!gone.success());

        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn spec410_db_maintenance_purges_expired_rows_preserves_active_and_rotates_backups() {
        let root = std::env::temp_dir().join(format!("b-dbmaint-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let db = root.join("bridget.db");
        let conn = Connection::open(&db).unwrap();
        conn.execute_batch(
            r#"
            CREATE TABLE idempotency_records (state TEXT, expires_at INTEGER, payload TEXT);
            CREATE TABLE send_deliveries (phase TEXT, expires_at INTEGER, body TEXT);
            CREATE TABLE work_submissions (submission_id TEXT PRIMARY KEY, state TEXT, accepted_at INTEGER, message_json TEXT);
            CREATE TABLE executions (execution_id TEXT PRIMARY KEY, submission_id TEXT NOT NULL REFERENCES work_submissions(submission_id));
            CREATE TABLE auto_admission_receipts (state TEXT, updated_at INTEGER, task_id TEXT, metadata TEXT);
            CREATE TABLE native_delegations (task_id TEXT, payload TEXT);
            CREATE TABLE ledger (id TEXT, body TEXT);
            "#,
        )
        .unwrap();
        let now = now_unix();
        let old = now - 45 * 86_400;
        let recent = now - 2 * 86_400;
        conn.execute(
            "INSERT INTO idempotency_records VALUES ('terminal', ?1, 'old'), ('terminal', ?2, 'new')",
            [old, recent],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO send_deliveries VALUES ('acked', ?1, 'old'), ('dispatching', ?1, 'live'), ('acked', ?2, 'new')",
            [old, recent],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO work_submissions VALUES ('s-old', 'accepted', ?1, 'old-json'), ('s-prep', 'prepared', ?1, 'live-json')",
            [old],
        )
        .unwrap();
        conn.execute("INSERT INTO executions VALUES ('e1', 's-old')", [])
            .unwrap();
        conn.execute(
            "INSERT INTO native_delegations VALUES ('t-old', ?1), ('t-live', ?2)",
            [
                format!(r#"{{"state":"result_available","cleanup_done":1,"updated_at":{old}}}"#),
                format!(r#"{{"state":"working","cleanup_done":0,"updated_at":{old}}}"#),
            ],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO auto_admission_receipts VALUES ('admitted', ?1, 't-old', 'big'), ('admitted', ?1, 't-live', 'keep')",
            [old],
        )
        .unwrap();
        conn.execute("INSERT INTO ledger VALUES ('m1', 'important history')", [])
            .unwrap();
        drop(conn);

        // Cree 5 sauvegardes (mix .bak et .bak.zst) -> la rotation n'en garde que 3.
        for i in 0..5 {
            let ext = if i % 2 == 0 { "bak.zst" } else { "bak" };
            let p = root.join(format!("bridget.db.before-40{i}.{ext}"));
            fs::write(&p, b"backup").unwrap();
            std::thread::sleep(Duration::from_millis(15));
        }

        let cfg = DiskMaintenanceConfig::default();
        cfg.save(&root).unwrap();
        assert_eq!(DiskMaintenanceConfig::load(&root), cfg);

        let report = run_db_maintenance(&root, &db, &cfg, true).unwrap();
        assert_eq!(report.rows_deleted_idempotency, 1);
        assert_eq!(report.rows_deleted_deliveries, 1);
        assert_eq!(report.rows_deleted_submissions, 1);
        assert_eq!(report.rows_deleted_admissions, 1);
        assert_eq!(report.rows_deleted_delegations, 1);
        assert!(report.vacuum_ran);
        assert_eq!(report.backups_removed, 2);

        let check = Connection::open(&db).unwrap();
        let ledger_cnt: i64 = check
            .query_row("SELECT count(*) FROM ledger", [], |r| r.get(0))
            .unwrap();
        let live_del: i64 = check
            .query_row(
                "SELECT count(*) FROM native_delegations WHERE task_id='t-live'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let live_adm: i64 = check
            .query_row(
                "SELECT count(*) FROM auto_admission_receipts WHERE task_id='t-live'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(ledger_cnt, 1, "ledger jamais touche");
        assert_eq!(live_del, 1, "tache active preservee");
        assert_eq!(live_adm, 1, "recu de tache active preserve");

        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn wal_depassant_seuil_est_tronque_meme_sans_vacuum() {
        let root = std::env::temp_dir().join(format!(
            "bridget-maint-wal-test-{}",
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&root).unwrap();
        let db = root.join("bridget.db");
        let wal = root.join("bridget.db-wal");

        let store = crate::store::Store::open(&db).unwrap();
        let limit: i64 = store
            .connection()
            .query_row("PRAGMA journal_size_limit", [], |r| r.get(0))
            .unwrap();
        assert_eq!(limit, 64 * 1024 * 1024);

        // Desactive l'autocheckpoint pour accumuler des pages dans le WAL comme sous charge.
        store
            .connection()
            .execute_batch(
                "PRAGMA wal_autocheckpoint = 0;
                 CREATE TABLE kv_wal_test (id INTEGER PRIMARY KEY, blob TEXT);",
            )
            .unwrap();
        let payload = "x".repeat(4096);
        for i in 0..40 {
            store
                .connection()
                .execute(
                    "INSERT INTO kv_wal_test VALUES (?1, ?2)",
                    rusqlite::params![i, payload],
                )
                .unwrap();
        }

        let wal_before = fs::metadata(&wal).map(|m| m.len()).unwrap_or(0);
        assert!(
            wal_before > 0,
            "le WAL doit contenir des pages non checkpointees"
        );

        store.maintain_storage();

        let wal_after = fs::metadata(&wal).map(|m| m.len()).unwrap_or(0);
        assert!(
            wal_after < wal_before,
            "le WAL doit etre tronque meme connexion ouverte ({wal_before} -> {wal_after})"
        );
        drop(store);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn trim_federation_logs_tronque_en_place_et_garde_la_fin() {
        let root = std::env::temp_dir().join(format!(
            "bridget-fedlog-test-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let logs = root.join("cartae-master177/logs");
        fs::create_dir_all(&logs).unwrap();
        let log_path = logs.join("stderr.log");
        let mut data = vec![b'A'; 4096];
        data.extend_from_slice(b"DERNIERE_LIGNE_UTILE\n");
        fs::write(&log_path, &data).unwrap();

        let trimmed = trim_federation_logs_in_dir(&root, 1024, 256);
        assert_eq!(trimmed, 1);
        let after = fs::read(&log_path).unwrap();
        assert_eq!(after.len(), 256);
        assert!(after.ends_with(b"DERNIERE_LIGNE_UTILE\n"));

        // Second passage : sous le seuil -> aucune troncature.
        assert_eq!(trim_federation_logs_in_dir(&root, 1024, 256), 0);
        let _ = fs::remove_dir_all(root);
    }
}
