//! Domaine des réveils : occurrence figée et calendrier civil borné.
use bridget_transport::protocol::{
    CommunicationProject, DEFAULT_WAKE_WATCH_STALE_SECS, MAX_WAKE_FALLBACK_SECS,
    MAX_WAKE_WATCH_IDS, MAX_WAKE_WATCH_PATHS, MAX_WAKE_WATCH_STALE_SECS, MIN_WAKE_FALLBACK_SECS,
    MIN_WAKE_WATCH_STALE_SECS, WakeCadence, WakeProbeSpec, WakeProbeTrigger, WakeTarget,
    WakeWatchSpec, WatchedPathStat,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::ffi::CStr;
use std::os::unix::fs::MetadataExt;
/// Une lecture List avec cette version ne demande que les capacités.
/// Les mutations gardent la version 1. Un ancien maître sait refuser
/// explicitement cette lecture sans décoder une cadence à venir.
pub(crate) const WAKE_CAPABILITIES_QUERY: u16 = 2;

pub(crate) const CLI_WAKE_SCOPE: &str = "bridget_internal_cli_wake158B_v1";
pub(crate) const SCHEDULED_WAKE_SCOPE: &str = "bridget_internal_scheduled_wake158B_v1";
pub(crate) const MISSED_SUMMARY_SCOPE: &str = "bridget_internal_missed_summary158B_v1";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum WakeSource {
    Scheduled,
    CliOnce,
    MissedSummary,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum WakePhase {
    Prepared,
    Deferred,
    DispatchingAgent,
    CommittedThread,
    Confirmed,
    OutcomeUnknown,
    MissedBeforeDeparture,
    OwnerUnavailable,
}
impl WakePhase {
    pub(crate) fn terminal(&self) -> bool {
        matches!(
            self,
            Self::CommittedThread
                | Self::Confirmed
                | Self::OutcomeUnknown
                | Self::MissedBeforeDeparture
                | Self::OwnerUnavailable
        )
    }
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct NativeWakeOrigin {
    pub task_id: String,
    pub instance_id: String,
    pub mission: String,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct FrozenWake {
    pub version: u16,
    pub source: WakeSource,
    pub target: WakeTarget,
    pub owner: String,
    pub owner_project: Option<CommunicationProject>,
    pub owner_native: Option<NativeWakeOrigin>,
    pub due_at: i64,
    pub issued_at: i64,
    pub grace_until: i64,
    pub id: String,
    pub label: String,
    pub body: String,
    #[serde(skip)]
    pub canonical_bytes: Vec<u8>,
    pub thread_operation_id: Option<String>,
    pub delivery_id: Option<String>,
    pub phase: WakePhase,
}
impl FrozenWake {
    /// O(B). Ce canon est réservé au domaine CLI158B, jamais canonical_send.
    pub(crate) fn freeze_canonical(&mut self) -> Result<(), &'static str> {
        if self.version != 1
            || self.label.len() > 2048
            || self.grace_until != self.due_at.saturating_add(600)
        {
            return Err("invalid_request");
        }
        let mut immutable = self.clone();
        immutable.phase = WakePhase::Prepared;
        immutable.delivery_id = None;
        self.canonical_bytes = serde_json::to_vec(&immutable).map_err(|_| "invalid_request")?;
        Ok(())
    }
}
fn is_zero_u64(v: &u64) -> bool {
    *v == 0
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct WakeSchedule {
    pub schedule_id: String,
    pub owner: String,
    pub owner_project: Option<CommunicationProject>,
    pub owner_native: Option<NativeWakeOrigin>,
    pub target: WakeTarget,
    pub cadence: WakeCadence,
    pub label: String,
    pub anchor_at: i64,
    pub next_at: i64,
    pub timezone: String,
    pub next_calendar_date: Option<String>,
    pub previous_calendar_date: Option<String>,
    pub occurrence: Option<FrozenWake>,
    pub cancelled_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub probe: Option<WakeProbeSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub watch: Option<WakeWatchSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_probe_digest: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_probe_exit: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_probe_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_wake_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_activity_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_path_digest: Option<String>,
    #[serde(default, skip_serializing_if = "is_zero_u64")]
    pub probe_suppressed_count: u64,
}

/// Préfixe de `last_path_digest` pendant une sonde en erreur :
/// `ERR:<empreinte de l'erreur>:<dernière empreinte valide>`. La structure refuse
/// les champs inconnus ; ce format reste lisible par une version précédente.
const PATH_ERROR_PREFIX: &str = "ERR:";

/// Sépare la dernière empreinte valide des chemins et l'éventuelle erreur en cours.
fn split_path_digest(stored: Option<&str>) -> (Option<&str>, Option<&str>) {
    let Some(stored) = stored else {
        return (None, None);
    };
    match stored
        .strip_prefix(PATH_ERROR_PREFIX)
        .and_then(|rest| rest.split_once(':'))
    {
        Some((error, valid)) => (Some(valid).filter(|v| !v.is_empty()), Some(error)),
        None => (Some(stored), None),
    }
}

/// Indique si le réveil de secours (double détente) est arrivé à échéance.
pub(crate) fn fallback_wake_due(
    fallback_after_secs: Option<u64>,
    anchor_at: i64,
    last_wake_at: Option<i64>,
    now: i64,
) -> bool {
    let Some(limit) = fallback_after_secs else {
        return false;
    };
    let since = last_wake_at.unwrap_or(anchor_at);
    now.saturating_sub(since) >= limit.min(i64::MAX as u64) as i64
}

pub(crate) fn validate_wake_watch(watch: &WakeWatchSpec) -> Result<(), String> {
    let has_signal = watch.missions
        || !watch.task_ids.is_empty()
        || !watch.graph_ids.is_empty()
        || !watch.paths.is_empty();
    if !has_signal {
        return Err(
            "watch doit surveiller au moins une source : missions=true, task_ids, graph_ids ou paths."
                .into(),
        );
    }
    if watch.task_ids.len() > MAX_WAKE_WATCH_IDS {
        return Err(format!(
            "watch.task_ids limité à {MAX_WAKE_WATCH_IDS} tâches."
        ));
    }
    for tid in &watch.task_ids {
        if crate::threads::canonical_uuid(tid).as_deref() != Some(tid.as_str()) {
            return Err(format!("watch.task_ids contient un UUID invalide : {tid}"));
        }
    }
    if watch.graph_ids.len() > MAX_WAKE_WATCH_IDS {
        return Err(format!(
            "watch.graph_ids limité à {MAX_WAKE_WATCH_IDS} graphes."
        ));
    }
    for gid in &watch.graph_ids {
        if gid.is_empty() || gid.len() > 128 || gid.chars().any(bridget_core::is_disallowed_control)
        {
            return Err(format!("watch.graph_ids invalide : {gid}"));
        }
    }
    if watch.paths.len() > MAX_WAKE_WATCH_PATHS {
        return Err(format!(
            "watch.paths limité à {MAX_WAKE_WATCH_PATHS} chemins."
        ));
    }
    for p in &watch.paths {
        if crate::origin_proof::validate_watched_path(p).is_err() {
            return Err(format!(
                "watch.paths doit contenir uniquement des chemins absolus valides sans '..' : {p}"
            ));
        }
    }
    if let Some(host) = watch.host.as_deref() {
        let trimmed = host.trim();
        if trimmed != host {
            return Err(
                "watch.host ne doit pas commencer ni finir par un espace (ex. \"monordinateur\")."
                    .into(),
            );
        }
        if trimmed.is_empty()
            || trimmed.len() > 128
            || trimmed.chars().any(bridget_core::is_disallowed_control)
            || !trimmed
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
        {
            return Err("watch.host invalide.".into());
        }
    }
    if let Some(stale) = watch.stale_after_secs
        && !(MIN_WAKE_WATCH_STALE_SECS..=MAX_WAKE_WATCH_STALE_SECS).contains(&stale)
    {
        return Err(format!(
            "watch.stale_after_secs doit être compris entre {MIN_WAKE_WATCH_STALE_SECS} et {MAX_WAKE_WATCH_STALE_SECS} secondes."
        ));
    }
    if let Some(fallback) = watch.fallback_after_secs
        && !(MIN_WAKE_FALLBACK_SECS..=MAX_WAKE_FALLBACK_SECS).contains(&fallback)
    {
        return Err(format!(
            "watch.fallback_after_secs doit être compris entre {MIN_WAKE_FALLBACK_SECS} et {MAX_WAKE_FALLBACK_SECS} secondes."
        ));
    }
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct WatchedTaskSummary {
    pub task_id: String,
    pub state: String,
    pub updated_at: i64,
    pub started_at: Option<i64>,
    pub acknowledged: bool,
    pub delivered: bool,
    pub waiting_input: bool,
    pub quota_hold: bool,
    pub restart_resumes: u8,
    pub error: Option<String>,
    pub request_id: String,
    /// L'agent de la mission est en plein tour avec un lien vivant : le travail avance
    /// même si l'état visible de la tâche ne change pas (fausses alertes d'inactivité).
    pub child_busy: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct WatchedGraphSummary {
    pub graph_id: String,
    pub state: String,
    pub updated_at: i64,
    pub notice_sent: bool,
    pub running_steps: usize,
    pub done_steps: usize,
    pub failed_steps: usize,
    pub total_steps: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum WatchDecision {
    Suppress {
        digest: String,
        path_digest: Option<String>,
        activity_at: i64,
    },
    AutoCancel {
        reason: String,
    },
    Wake {
        trigger_reason: String,
        summary: String,
        digest: String,
        path_digest: Option<String>,
        activity_at: i64,
    },
}

fn sha256_hex(input: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(input.as_bytes());
    format!("{:x}", hasher.finalize())
}

fn is_pre_start_technical_error(error: Option<&str>) -> bool {
    let Some(err) = error else {
        return false;
    };
    // WorkerUnavailable et StaleConnection sont exclus : le worker distant peut déjà
    // exécuter la mission (issue inconnue), comme dans native_delegation.
    err.starts_with("remote_start_failed:remote_prepare:")
        || err == "remote_start_failed:start_recovery_reservation_expired"
}

/// Évalue mécaniquement (0 jeton LLM) l'état des missions, graphes et fichiers surveillés.
#[cfg(test)]
pub(crate) fn evaluate_wake_watch(
    schedule: &WakeSchedule,
    watch: &WakeWatchSpec,
    tasks: &[WatchedTaskSummary],
    graphs: &[WatchedGraphSummary],
    paths: Option<&Result<Vec<WatchedPathStat>, String>>,
    path_host: Option<&str>,
    now: i64,
) -> WatchDecision {
    evaluate_watch_policy(false, schedule, watch, tasks, graphs, paths, path_host, now)
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn evaluate_watch_policy(
    managed: bool,
    schedule: &WakeSchedule,
    watch: &WakeWatchSpec,
    tasks: &[WatchedTaskSummary],
    graphs: &[WatchedGraphSummary],
    paths: Option<&Result<Vec<WatchedPathStat>, String>>,
    path_host: Option<&str>,
    now: i64,
) -> WatchDecision {
    let mut mission_canon = String::new();
    let mut active_tasks = 0usize;
    let mut quota_held_tasks = 0usize;
    let mut urgent_reasons: Vec<String> = Vec::new();
    let mut summary_lines: Vec<String> = Vec::new();

    let mut sorted_tasks = tasks.to_vec();
    sorted_tasks.sort_by(|a, b| a.task_id.cmp(&b.task_id));
    let mut latest_activity = schedule.last_activity_at.unwrap_or(schedule.anchor_at);

    for t in &sorted_tasks {
        latest_activity = latest_activity.max(t.updated_at.min(now));
        let err_str = t.error.as_deref().unwrap_or("");
        mission_canon.push_str(&format!(
            "T:{}:{}:{}:{}:{}:{};",
            t.task_id, t.state, t.acknowledged, t.waiting_input, t.quota_hold, err_str
        ));
        let short_id = &t.task_id[..t.task_id.len().min(8)];
        let is_terminal = matches!(
            t.state.as_str(),
            "result_available" | "failed" | "cancelled"
        );
        if !is_terminal {
            active_tasks += 1;
            if t.child_busy {
                latest_activity = latest_activity.max(now);
            }
            if t.quota_hold {
                quota_held_tasks += 1;
            }
            if t.waiting_input {
                urgent_reasons.push(format!(
                    "mission {short_id} en attente de validation/réponse"
                ));
            }
            summary_lines.push(format!(
                "- mission {short_id} : {} (maj il y a {} s{}{})",
                t.state,
                now.saturating_sub(t.updated_at).max(0),
                if t.quota_hold { ", attente quota" } else { "" },
                if t.child_busy {
                    ", agent en plein tour"
                } else {
                    ""
                }
            ));
        } else {
            if t.state == "result_available" && !t.acknowledged && !t.delivered {
                urgent_reasons.push(format!("résultat disponible sur {short_id} (non acquitté)"));
            } else if t.state == "failed" && !t.acknowledged && !t.delivered {
                if watch.auto_recover_technical
                    && t.started_at.is_none()
                    && t.restart_resumes == 0
                    && is_pre_start_technical_error(t.error.as_deref())
                {
                    urgent_reasons.push(format!(
                        "panne technique avant démarrage sur {short_id} ({err_str}) : aucune exécution n'a commencé ; si le travail reste utile, relancez-le par une nouvelle demande (nouvelle request_id, la clé {} rend ce même échec)",
                        t.request_id
                    ));
                } else {
                    urgent_reasons.push(format!("échec mission {short_id} ({err_str})"));
                }
            } else if t.state == "cancelled" && !t.acknowledged && !t.delivered {
                urgent_reasons.push(format!("mission {short_id} annulée (non acquittée)"));
            }
            summary_lines.push(format!(
                "- mission {short_id} : {}{}{}",
                t.state,
                if t.acknowledged {
                    " (acquittée)"
                } else if t.delivered {
                    " (avis remis)"
                } else {
                    ""
                },
                if err_str.is_empty() {
                    String::new()
                } else {
                    format!(" [{err_str}]")
                }
            ));
        }
    }

    let mut sorted_graphs = graphs.to_vec();
    sorted_graphs.sort_by(|a, b| a.graph_id.cmp(&b.graph_id));
    let mut active_graphs = 0usize;
    for g in &sorted_graphs {
        latest_activity = latest_activity.max(g.updated_at.min(now));
        mission_canon.push_str(&format!(
            "G:{}:{}:{}/{}/{}:{};",
            g.graph_id, g.state, g.done_steps, g.failed_steps, g.total_steps, g.notice_sent
        ));
        let short_id = &g.graph_id[..g.graph_id.len().min(14)];
        if g.state == "running" {
            active_graphs += 1;
        } else if !g.notice_sent {
            urgent_reasons.push(format!("graphe {short_id} terminé ({})", g.state));
        }
        summary_lines.push(format!(
            "- graphe {short_id} : {} ({}/{} étapes terminées, {} en cours, {} en échec)",
            g.state, g.done_steps, g.total_steps, g.running_steps, g.failed_steps
        ));
    }

    let (last_valid_paths, last_path_error) =
        split_path_digest(schedule.last_path_digest.as_deref());
    let (path_digest, path_error, path_changed) = match paths {
        None => (None, None, false),
        Some(Ok(entries)) => {
            let mut pcanon = String::new();
            for e in entries {
                pcanon.push_str(&format!(
                    "P:{}:{}:{}:{}:{}:{};",
                    e.path, e.exists, e.is_dir, e.entry_count, e.total_bytes, e.max_mtime_secs
                ));
                if e.exists && e.max_mtime_secs > 0 {
                    latest_activity = latest_activity.max(e.max_mtime_secs.min(now));
                }
                summary_lines.push(format!(
                    "- chemin {} ({}) : {}",
                    e.path,
                    path_host.unwrap_or("local"),
                    if e.exists {
                        format!(
                            "{} entrée(s), {} octets, maj il y a {} s",
                            e.entry_count,
                            e.total_bytes,
                            now.saturating_sub(e.max_mtime_secs).max(0)
                        )
                    } else {
                        "absent".into()
                    }
                ));
            }
            let pd = sha256_hex(&pcanon);
            // Une erreur entre-temps ne remplace pas la référence : comparer au
            // dernier état réellement lu.
            let changed = last_valid_paths.is_some_and(|prev| prev != pd);
            if changed {
                latest_activity = latest_activity.max(now);
            }
            (Some(pd), None, changed)
        }
        Some(Err(err)) => {
            let error_digest = sha256_hex(&format!("ERR:{err}"));
            let changed = last_path_error != Some(error_digest.as_str());
            let pd = format!(
                "{PATH_ERROR_PREFIX}{error_digest}:{}",
                last_valid_paths.unwrap_or("")
            );
            summary_lines.push(format!(
                "- sonde fichiers ({}) indisponible : {err}",
                path_host.unwrap_or("local")
            ));
            (Some(pd), Some((err.clone(), changed)), false)
        }
    };

    // Seul l'état valide des chemins compte : une sonde en erreur n'est pas une activité.
    let full_digest = sha256_hex(&format!(
        "{mission_canon}|{}",
        split_path_digest(path_digest.as_deref()).0.unwrap_or("")
    ));
    let state_changed = schedule
        .last_probe_digest
        .as_deref()
        .is_some_and(|prev| prev != full_digest);
    // Changement des seules missions/graphes : le digest précédent recalculé avec
    // l'ancien digest de chemins. Un changement de fichier seul ne relance pas
    // l'alerte urgente (respect de `wake_on_path_change=false`).
    let missions_changed = schedule.last_probe_digest.as_deref().is_some_and(|prev| {
        prev != sha256_hex(&format!(
            "{mission_canon}|{}",
            last_valid_paths.unwrap_or("")
        ))
    });
    if state_changed {
        latest_activity = latest_activity.max(now);
    }

    let watches_missions =
        watch.missions || !watch.task_ids.is_empty() || !watch.graph_ids.is_empty();
    let stale_limit = watch
        .stale_after_secs
        .unwrap_or(DEFAULT_WAKE_WATCH_STALE_SECS) as i64;
    let since_last_wake = now.saturating_sub(schedule.last_wake_at.unwrap_or(schedule.anchor_at));

    // 1) Événement immédiat sur missions/graphes (nouveau changement ou résultat/échec non acquitté
    //    sans spammer deux fois sur le même état figé avant le délai de secours/inactivité).
    if !urgent_reasons.is_empty()
        && (schedule.last_probe_digest.is_none()
            || missions_changed
            || (!managed && since_last_wake >= stale_limit))
    {
        return WatchDecision::Wake {
            trigger_reason: urgent_reasons.join(" ; "),
            summary: summary_lines.join("\n"),
            digest: full_digest,
            path_digest,
            activity_at: latest_activity,
        };
    }

    // 2) Changement de fichier/dossier quand l'agent a explicitement demandé `wake_on_path_change`.
    if watch.wake_on_path_change && path_changed {
        return WatchDecision::Wake {
            trigger_reason: "modification détectée sur un chemin surveillé".into(),
            summary: summary_lines.join("\n"),
            digest: full_digest,
            path_digest,
            activity_at: latest_activity,
        };
    }

    // 3) Erreur sonde fichiers sur machine distante (réveil au passage OK -> erreur).
    if let Some((err, true)) = path_error {
        return WatchDecision::Wake {
            trigger_reason: format!(
                "sonde fichiers indisponible sur {} ({err})",
                path_host.unwrap_or("local")
            ),
            summary: summary_lines.join("\n"),
            digest: full_digest,
            path_digest,
            activity_at: latest_activity,
        };
    }

    // 4) Auto-annulation à 0 jeton quand toutes les missions/graphes surveillés sont clos.
    if watch.auto_cancel_when_idle
        && watches_missions
        // Une lecture partielle ne prouve jamais que tout le groupe est terminé.
        && watch.task_ids.iter().all(|id| sorted_tasks.iter().any(|row| row.task_id == *id))
        && watch.graph_ids.iter().all(|id| sorted_graphs.iter().any(|row| row.graph_id == *id))
        && active_tasks == 0
        && active_graphs == 0
        && urgent_reasons.is_empty()
        && (!sorted_tasks.is_empty()
            || !sorted_graphs.is_empty()
            || schedule.last_probe_at.is_some())
    {
        return WatchDecision::AutoCancel {
            reason: "missions et graphes terminés, avis remis ou acquittés".into(),
        };
    }

    // 5) Inactivité anormale dépassée (`stale_after_secs`).
    let has_running_work = active_tasks > 0 || active_graphs > 0 || !watch.paths.is_empty();
    let all_in_quota_hold =
        watch.auto_recover_technical && active_tasks > 0 && active_tasks == quota_held_tasks;
    let idle_secs = now.saturating_sub(latest_activity);
    if has_running_work
        && !all_in_quota_hold
        && idle_secs >= stale_limit
        && since_last_wake >= stale_limit
        && (!managed
            || schedule
                .last_wake_at
                .is_none_or(|wake| latest_activity > wake))
    {
        return WatchDecision::Wake {
            trigger_reason: format!(
                "inactivité dépassée ({} s sans mouvement ; seuil {} s)",
                idle_secs, stale_limit
            ),
            summary: summary_lines.join("\n"),
            digest: full_digest,
            path_digest,
            activity_at: latest_activity,
        };
    }

    // 6) Double détente : réveil de secours périodique si aucun réveil depuis `fallback_after_secs`.
    if !managed
        && fallback_wake_due(
            watch.fallback_after_secs,
            schedule.anchor_at,
            schedule.last_wake_at,
            now,
        )
    {
        return WatchDecision::Wake {
            trigger_reason: format!(
                "réveil de secours (double détente après {} contrôle(s) muet(s) à 0 jeton)",
                schedule.probe_suppressed_count
            ),
            summary: summary_lines.join("\n"),
            digest: full_digest,
            path_digest,
            activity_at: latest_activity,
        };
    }

    WatchDecision::Suppress {
        digest: full_digest,
        path_digest,
        activity_at: latest_activity,
    }
}

/// Décide si une sonde déterministe doit réveiller l'agent cible (ou rester muette à 0 jeton).
#[cfg(test)]
pub(crate) fn probe_should_wake(
    trigger: WakeProbeTrigger,
    previous_digest: Option<&str>,
    exit_code: Option<i32>,
    timed_out: bool,
    spawn_error: Option<&str>,
    current_digest: &str,
) -> bool {
    probe_due(
        false,
        trigger,
        previous_digest,
        exit_code,
        timed_out,
        spawn_error,
        current_digest,
    )
}

pub(crate) fn probe_due(
    managed: bool,
    trigger: WakeProbeTrigger,
    previous_digest: Option<&str>,
    exit_code: Option<i32>,
    timed_out: bool,
    spawn_error: Option<&str>,
    current_digest: &str,
) -> bool {
    if managed && previous_digest == Some(current_digest) {
        return false;
    }
    let failed = timed_out || spawn_error.is_some() || exit_code != Some(0);
    match trigger {
        WakeProbeTrigger::Nonzero => failed,
        WakeProbeTrigger::Change => match previous_digest {
            None => failed,
            Some(prev) => prev != current_digest,
        },
        WakeProbeTrigger::Always => true,
    }
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct CalendarSnapshot {
    pub fingerprint: String,
    pub next_at: i64,
    pub due_at: Option<i64>,
    pub calendar_date: Option<String>,
    pub next_calendar_date: Option<String>,
}
/// O(B+j), j<=7 ; UUID et champs métier fermés, aucune résolution de cible.
pub(crate) fn validate_schedule(schedule: &WakeSchedule) -> Result<(), &'static str> {
    if uuid::Uuid::parse_str(&schedule.schedule_id).is_err()
        || schedule.owner.is_empty()
        || schedule.label.len() > 2048
    {
        return Err("invalid_request");
    }
    if schedule.probe.is_some() && schedule.watch.is_some() {
        return Err("invalid_request");
    }
    if let Some(probe) = schedule.probe.as_ref()
        && crate::deterministic_gate::validate_wake_probe(probe).is_err()
    {
        return Err("invalid_request");
    }
    if let Some(watch) = schedule.watch.as_ref()
        && validate_wake_watch(watch).is_err()
    {
        return Err("invalid_request");
    }
    match &schedule.target {
        WakeTarget::SelfTarget {} => {}
        WakeTarget::Agent { id } | WakeTarget::Thread { id } => {
            if crate::threads::canonical_uuid(id).as_deref() != Some(id) {
                return Err("invalid_request");
            }
        }
    }
    match &schedule.cadence {
        WakeCadence::Once { at } if *at > schedule.anchor_at && *at < i64::MAX - 600 => Ok(()),
        WakeCadence::Interval { seconds } if *seconds >= 60 && *seconds <= i64::MAX as u64 => {
            Ok(())
        }
        WakeCadence::At { time, weekdays } => {
            let bytes = time.as_bytes();
            if bytes.len() != 5
                || bytes[2] != b':'
                || !bytes
                    .iter()
                    .enumerate()
                    .all(|(i, c)| i == 2 || c.is_ascii_digit())
            {
                return Err("invalid_request");
            }
            let hour = (bytes[0] - b'0') * 10 + bytes[1] - b'0';
            let minute = (bytes[3] - b'0') * 10 + bytes[4] - b'0';
            if hour > 23
                || minute > 59
                || weekdays.is_empty()
                || weekdays.len() > 7
                || weekdays.iter().any(|d| !(1..=7).contains(d))
                || weekdays
                    .iter()
                    .enumerate()
                    .any(|(i, d)| weekdays[..i].contains(d))
            {
                Err("invalid_request")
            } else {
                Ok(())
            }
        }
        _ => Err("invalid_request"),
    }
}
fn local(epoch: i64) -> Result<libc::tm, &'static str> {
    #[allow(clippy::useless_conversion)] // time_t varie selon la plateforme
    let raw: libc::time_t = epoch.try_into().map_err(|_| "calendar_unavailable")?;
    // SAFETY: structure C POD de `libc` pour laquelle le motif entièrement nul est une représentation valide.
    let mut civil: libc::tm = unsafe { std::mem::zeroed() };
    // SAFETY: les pointeurs passés à localtime_r désignent des variables locales valides pendant l'appel.
    if unsafe { libc::localtime_r(&raw, &mut civil) }.is_null() {
        return Err("calendar_unavailable");
    }
    if civil.tm_gmtoff.abs() > 86400 || civil.tm_gmtoff % 60 != 0 {
        return Err("calendar_unavailable");
    }
    Ok(civil)
}
/// O(Z), Z identifiant TZ serveur ; metadata hors verrou si TZ est absent.
pub(crate) fn timezone_fingerprint(now: i64) -> Result<String, &'static str> {
    let civil = local(now)?;
    if civil.tm_zone.is_null() {
        return Err("calendar_unavailable");
    }
    // SAFETY: le pointeur C non nul est garanti terminé par un octet nul par l'appel système précédent pour la durée de cet emprunt.
    let zone = unsafe { CStr::from_ptr(civil.tm_zone) }
        .to_str()
        .map_err(|_| "calendar_unavailable")?;
    let configured = match std::env::var_os("TZ") {
        Some(value) => format!("env:{}", value.to_str().ok_or("calendar_unavailable")?),
        None => {
            let path = std::path::Path::new("/etc/localtime");
            let metadata = std::fs::symlink_metadata(path).map_err(|_| "calendar_unavailable")?;
            let target = if metadata.file_type().is_symlink() {
                std::fs::read_link(path).map_err(|_| "calendar_unavailable")?
            } else {
                path.to_path_buf()
            };
            let actual = std::fs::metadata(path).map_err(|_| "calendar_unavailable")?;
            format!(
                "file:{}:{}:{}:{}:{}:{}:{}:{}",
                target.to_str().ok_or("calendar_unavailable")?,
                metadata.ino(),
                metadata.mtime(),
                metadata.mtime_nsec(),
                actual.ino(),
                actual.mtime(),
                actual.mtime_nsec(),
                actual.len()
            )
        }
    };
    Ok(format!(
        "{}:{}:{:x}",
        zone,
        civil.tm_gmtoff,
        Sha256::digest(configured.as_bytes())
    ))
}
fn date(civil: &libc::tm) -> String {
    format!(
        "{:04}-{:02}-{:02}",
        civil.tm_year + 1900,
        civil.tm_mon + 1,
        civil.tm_mday
    )
}
/// O(2881). Inverse civil exact ; couvre aussi les folds sans changement DST.
fn first_civil_epoch(day: &libc::tm, hour: i32, minute: i32) -> Result<Option<i64>, &'static str> {
    let mut utc = *day;
    utc.tm_hour = hour;
    utc.tm_min = minute;
    utc.tm_sec = 0;
    utc.tm_isdst = 0;
    // SAFETY: les pointeurs passés à timegm désignent des variables locales valides pendant l'appel.
    let center = (unsafe { libc::timegm(&mut utc) }) as i64;
    for step in -1440i64..=1440 {
        let epoch = center
            .checked_add(step * 60)
            .ok_or("calendar_unavailable")?;
        let candidate = local(epoch)?;
        if candidate.tm_year == day.tm_year
            && candidate.tm_mon == day.tm_mon
            && candidate.tm_mday == day.tm_mday
            && candidate.tm_hour == hour
            && candidate.tm_min == minute
            && candidate.tm_sec == 0
        {
            return Ok(Some(epoch));
        }
    }
    Ok(None)
}
/// O(2881*8+B), hors verrou daemon ; l'appelant compare le fingerprint au CAS.
pub(crate) fn calculate_cadence(
    schedule: &WakeSchedule,
    now: i64,
) -> Result<CalendarSnapshot, &'static str> {
    validate_schedule(schedule)?;
    let fingerprint = timezone_fingerprint(now)?;
    match &schedule.cadence {
        WakeCadence::Once { at } => Ok(CalendarSnapshot {
            fingerprint,
            next_at: if *at > now {
                *at
            } else {
                at.saturating_add(601)
            },
            due_at: (*at <= now && schedule.next_at <= *at).then_some(*at),
            calendar_date: None,
            next_calendar_date: None,
        }),
        WakeCadence::Interval { seconds } => {
            let step = *seconds as i64;
            let passed = now
                .checked_sub(schedule.anchor_at)
                .ok_or("calendar_unavailable")?;
            let last = schedule
                .anchor_at
                .checked_add(
                    passed
                        .div_euclid(step)
                        .checked_mul(step)
                        .ok_or("calendar_unavailable")?,
                )
                .ok_or("calendar_unavailable")?;
            let next = last.checked_add(step).ok_or("calendar_unavailable")?;
            Ok(CalendarSnapshot {
                fingerprint,
                next_at: next,
                due_at: (last >= schedule.next_at && last <= now).then_some(last),
                calendar_date: None,
                next_calendar_date: None,
            })
        }
        WakeCadence::At { time, weekdays } => {
            let hour = time[..2].parse::<i32>().map_err(|_| "invalid_request")?;
            let minute = time[3..].parse::<i32>().map_err(|_| "invalid_request")?;
            let today = local(now)?;
            let mut midnight = today;
            midnight.tm_hour = 0;
            midnight.tm_min = 0;
            midnight.tm_sec = 0;
            // SAFETY: les pointeurs passés à timegm désignent des variables locales valides pendant l'appel.
            let base = (unsafe { libc::timegm(&mut midnight) }) as i64;
            let mut due = None;
            let mut due_date = None;
            let mut next = None;
            let mut next_date = None;
            // L'échéance déjà calculée reste due après minuit et après une
            // nouvelle zone ; seules les échéances futures sont recalculées.
            if schedule.next_at <= now
                && now.saturating_sub(schedule.next_at) <= 600
                && let Some(civil_date) = schedule.next_calendar_date.as_ref()
                && schedule.previous_calendar_date.as_deref() != Some(civil_date.as_str())
            {
                due = Some(schedule.next_at);
                due_date = Some(civil_date.clone());
            }
            for offset in 0..8 {
                let epoch = base
                    .checked_add(offset * 86400)
                    .ok_or("calendar_unavailable")?;
                #[allow(clippy::useless_conversion)] // time_t varie selon la plateforme
                let raw: libc::time_t = epoch.try_into().map_err(|_| "calendar_unavailable")?;
                // SAFETY: structure C POD de `libc` pour laquelle le motif entièrement nul est une représentation valide.
                let mut day: libc::tm = unsafe { std::mem::zeroed() };
                // SAFETY: les pointeurs passés à gmtime_r désignent des variables locales valides pendant l'appel.
                if unsafe { libc::gmtime_r(&raw, &mut day) }.is_null() {
                    return Err("calendar_unavailable");
                }
                let weekday = if day.tm_wday == 0 {
                    7
                } else {
                    day.tm_wday as u8
                };
                if !weekdays.contains(&weekday)
                    || schedule.previous_calendar_date.as_deref() == Some(date(&day).as_str())
                {
                    continue;
                }
                let Some(candidate) = first_civil_epoch(&day, hour, minute)? else {
                    continue;
                };
                if candidate <= now {
                    if candidate >= schedule.next_at
                        && now.saturating_sub(candidate) <= 600
                        && due.is_none()
                    {
                        due = Some(candidate);
                        due_date = Some(date(&day));
                    }
                } else {
                    next = Some(candidate);
                    next_date = Some(date(&day));
                    break;
                }
            }
            let next_at = next.ok_or("calendar_unavailable")?;
            if timezone_fingerprint(now)? != fingerprint {
                return Err("calendar_unavailable");
            }
            Ok(CalendarSnapshot {
                fingerprint,
                next_at,
                due_at: due,
                calendar_date: due_date,
                next_calendar_date: next_date,
            })
        }
    }
}

#[cfg(test)]
#[path = "wake_schedules_tests.rs"]
mod tests;
