//! Saga native durable. Les identités et effets appartiennent au daemon.
use bridget_transport::poison::RecoverPoison;
use bridget_transport::protocol::{
    FallbackTarget, NativeDelegationRequest, ResolvedAgentDefinition, SpawnPosture,
};
use rusqlite::{Connection, OptionalExtension, Transaction, params};
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

pub(crate) const MAX_AUTO_ADMISSION_CANONICAL_BYTES: usize = 512 * 1024;
/// Borne historique des snapshots 163 (version absente ou `1`).
pub(crate) const MAX_AUTO_ADMISSION_METADATA_V1_BYTES: usize = 16 * 1024;
/// Borne des snapshots de routage 168/356 (alignée sur MAX_ROUTING_CANDIDATES=512). Le canon reste volontairement séparé.
pub(crate) const MAX_AUTO_ADMISSION_METADATA_V2_BYTES: usize = 512 * 1024;
/// Alias conservé pour les appelants 163 : il ne doit jamais valider un reçu v2.
#[cfg(test)]
pub(crate) const MAX_AUTO_ADMISSION_METADATA_BYTES: usize = MAX_AUTO_ADMISSION_METADATA_V1_BYTES;
/// Sentinelle du registre signé SQLite. La durée d'une conversation n'est
/// jamais additionnée sans saturation, ni présentée comme une durée réelle.
pub(crate) const NO_DEADLINE: i64 = i64::MAX;
pub(crate) const MAX_TASK_ROUNDS: u32 = 8;
#[cfg(test)]
pub(crate) const MAX_ACTIVE_ADMISSIONS: usize = 128;
#[cfg(test)]
pub(crate) const MAX_ACTIVE_ADMISSIONS_PER_OWNER: usize = 16;

const NATIVE_HOLDS_SLOT_SQL: &str = "json_extract(payload,'$.state') IN ('queued','starting','mission_pending','working','waiting_for_children','cancelling') OR (json_extract(payload,'$.state') IN ('result_available','failed','cancelled') AND coalesce(json_extract(payload,'$.guarded'),0)=1 AND coalesce(json_extract(payload,'$.cleanup_done'),0)=0)";
const AUTO_HOLDS_SLOT_SQL: &str = "state IN ('pending','decision_started','chosen')";

/// Compteur éphémère commun aux lectures en attente. Chaque opération est O(1).
/// Ordre des verrous : état puis compteur. Ne jamais garder le compteur en prenant l'état.
#[derive(Clone, Default)]
pub(crate) struct WaitEpoch(Arc<(Mutex<u64>, Condvar)>);

impl WaitEpoch {
    pub fn get(&self) -> u64 {
        *self.0.0.lock().recover_poison()
    }

    pub fn bump(&self) {
        let mut epoch = self.0.0.lock().recover_poison();
        *epoch = epoch.wrapping_add(1);
        self.0.1.notify_all();
    }

    pub fn wait_changed(&self, seen: u64, slice: Duration) {
        let epoch = self.0.0.lock().recover_poison();
        drop(
            self.0
                .1
                .wait_timeout_while(epoch, slice, |epoch| *epoch == seen)
                .recover_poison(),
        );
    }
}

#[path = "delegation_lineage.rs"]
mod lineage;
#[cfg(test)]
pub(crate) use lineage::delegation_lineage_tests::task as lineage_test_task;
pub(crate) use lineage::{MAX_RETAINED_TASKS, ProjectionMutation};

pub(crate) struct DelegationStore {
    pub(crate) graph_cycle_at: std::cell::Cell<Option<i64>>,
    pub(crate) unreadable_graphs: std::cell::Cell<usize>,
    conn: Connection,
    changes: std::cell::RefCell<std::collections::BTreeMap<String, ProjectionMutation>>,
    notify: std::sync::mpsc::SyncSender<()>,
    receiver: std::cell::RefCell<Option<std::sync::mpsc::Receiver<()>>>,
    wait_epoch: WaitEpoch,
    boot_nonce: String,
    watermark_cache: std::cell::RefCell<Option<(u64, u32, u32)>>,
}

/// Ligne durable155. L'identifiant fournisseur contient son JSON canonique,
/// y compris les guillemets d'une chaîne ; un entier reste distinct d'une chaîne.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct ChildRequest {
    pub request_id: String,
    pub task_id: String,
    pub child_instance: String,
    pub provider_session: String,
    pub turn_id: String,
    pub provider_request_id: String,
    pub content_hash: String,
    pub kind: String,
    pub verdict: String,
    pub state: String,
    pub outcome: Option<String>,
    pub summary: String,
    pub facts_json: String,
    pub model_text: String,
    pub offered_json: String,
    pub created_at: i64,
    pub deadline_at: i64,
    pub decision: Option<String>,
    pub answer_json: Option<String>,
    pub decided_by: Option<String>,
    pub decided_at: Option<i64>,
    pub delivery_state: String,
    pub void_reason: Option<String>,
    pub sent_at: Option<i64>,
    pub delivered_at: Option<i64>,
    pub inbox_item_id: Option<String>,
    pub inbox_settled: bool,
}

impl ChildRequest {
    /// O(B), B taille bornée de la ligne, sans interprétation des faits stockés.
    fn from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Self> {
        Ok(Self {
            request_id: row.get("request_id")?,
            task_id: row.get("task_id")?,
            child_instance: row.get("child_instance")?,
            provider_session: row.get("provider_session")?,
            turn_id: row.get("turn_id")?,
            provider_request_id: row.get("provider_request_id")?,
            content_hash: row.get("content_hash")?,
            kind: row.get("kind")?,
            verdict: row.get("verdict")?,
            state: row.get("state")?,
            outcome: row.get("outcome")?,
            summary: row.get("summary")?,
            facts_json: row.get("facts_json")?,
            model_text: row.get("model_text")?,
            offered_json: row.get("offered_json")?,
            created_at: row.get("created_at")?,
            deadline_at: row.get("deadline_at")?,
            decision: row.get("decision")?,
            answer_json: row.get("answer_json")?,
            decided_by: row.get("decided_by")?,
            decided_at: row.get("decided_at")?,
            delivery_state: row.get("delivery_state")?,
            void_reason: row.get("void_reason")?,
            sent_at: row.get("sent_at")?,
            delivered_at: row.get("delivered_at")?,
            inbox_item_id: row.get("inbox_item_id")?,
            inbox_settled: row.get("inbox_settled")?,
        })
    }
}

/// Ligne unique d'arrêt158A ; distincte de la pause et des tâches natives.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct HaltState {
    pub halted: bool,
    pub since: Option<i64>,
    pub by: Option<String>,
    pub reason: Option<String>,
    pub generation: u64,
}

/// État durable d'une admission automatique, distinct de toute Task native.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum AutoAdmissionState {
    Pending,
    DecisionStarted,
    Chosen,
    Admitted,
    Refused,
}

impl AutoAdmissionState {
    fn as_sql(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::DecisionStarted => "decision_started",
            Self::Chosen => "chosen",
            Self::Admitted => "admitted",
            Self::Refused => "refused",
        }
    }

    fn from_sql(value: &str) -> Option<Self> {
        match value {
            "pending" => Some(Self::Pending),
            "decision_started" => Some(Self::DecisionStarted),
            "chosen" => Some(Self::Chosen),
            "admitted" => Some(Self::Admitted),
            "refused" => Some(Self::Refused),
            _ => None,
        }
    }
}

/// Information projetable, mais jamais une autorisation de lancement.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum AutoAdmissionMode {
    Explicit,
    Automatic,
    Fallback,
}

/// Niveau de la chaîne qui possède actuellement le CAS. Ce n'est pas une
/// politique : la source détaillée et le repli restent dans le snapshot opaque.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum AutoAdmissionDecisionLevel {
    DecisionService,
    LightweightModel,
}

impl AutoAdmissionMode {
    fn as_sql(self) -> &'static str {
        match self {
            Self::Explicit => "explicit",
            Self::Automatic => "automatic",
            Self::Fallback => "fallback",
        }
    }

    fn from_sql(value: &str) -> Option<Self> {
        match value {
            "explicit" => Some(Self::Explicit),
            "automatic" => Some(Self::Automatic),
            "fallback" => Some(Self::Fallback),
            _ => None,
        }
    }
}

/// Reçu 163. Le canon auto et celui du Delegate résolu ne sont pas
/// interchangeables ; le premier seul porte l'idempotence de l'appelant.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct AutoAdmissionReceipt {
    pub owner: String,
    pub request_id: String,
    pub canonical: Vec<u8>,
    pub metadata: Vec<u8>,
    /// 1 pour le reçu 163 (y compris l'absence historique), 2 pour le snapshot168.
    pub metadata_version: u8,
    pub state: AutoAdmissionState,
    pub coordinator_epoch: i64,
    pub revision: i64,
    pub policy_revision: i64,
    pub policy_digest: String,
    pub candidate_id: Option<String>,
    pub delegate_canonical: Option<Vec<u8>>,
    pub mode: Option<AutoAdmissionMode>,
    pub reason: Option<String>,
    pub task_id: Option<String>,
    pub refusal_code: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

impl AutoAdmissionReceipt {
    fn valid_atom(value: &str, max: usize) -> bool {
        !value.is_empty()
            && value.len() <= max
            && !value.chars().any(bridget_core::is_disallowed_control)
    }

    fn valid_digest(value: &str) -> bool {
        value.len() == 64
            && value
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    }

    fn valid_candidate_id(&self, value: &str) -> bool {
        if self.metadata_version == 1 {
            return bridget_transport::protocol::is_auto_candidate_id(value);
        }
        bridget_transport::protocol::is_routing_candidate_id(value)
    }

    fn validate(&self) -> Result<(), String> {
        let metadata_limit = match self.metadata_version {
            1 => MAX_AUTO_ADMISSION_METADATA_V1_BYTES,
            2 => MAX_AUTO_ADMISSION_METADATA_V2_BYTES,
            _ => return Err("auto_admission_invalid".into()),
        };
        if !Self::valid_atom(&self.owner, 256)
            || !Self::valid_atom(&self.request_id, 256)
            || self.canonical.is_empty()
            || self.canonical.len() > MAX_AUTO_ADMISSION_CANONICAL_BYTES
            || self.metadata.is_empty()
            || self.metadata.len() > metadata_limit
            || !serde_json::from_slice::<serde_json::Value>(&self.metadata)
                .ok()
                .is_some_and(|value| value.is_object())
            || self.coordinator_epoch < 0
            || self.revision < 0
            || self.policy_revision <= 0
            || !Self::valid_digest(&self.policy_digest)
            || self.created_at < 0
            || self.updated_at < self.created_at
            || self
                .candidate_id
                .as_deref()
                .is_some_and(|value| !self.valid_candidate_id(value))
            || self.delegate_canonical.as_ref().is_some_and(|value| {
                value.is_empty() || value.len() > MAX_AUTO_ADMISSION_CANONICAL_BYTES
            })
            || self
                .reason
                .as_deref()
                .is_some_and(|value| !bridget_transport::protocol::is_auto_admission_reason(value))
            || self
                .task_id
                .as_deref()
                .is_some_and(|value| !Self::valid_atom(value, 256))
            || self
                .refusal_code
                .as_deref()
                .is_some_and(|value| !Self::valid_atom(value, 128))
        {
            return Err("auto_admission_invalid".into());
        }
        let chosen =
            self.candidate_id.is_some() && self.delegate_canonical.is_some() && self.mode.is_some();
        match self.state {
            AutoAdmissionState::Pending | AutoAdmissionState::DecisionStarted
                if chosen || self.task_id.is_some() || self.refusal_code.is_some() =>
            {
                Err("auto_admission_invalid".into())
            }
            AutoAdmissionState::Chosen
                if !chosen || self.task_id.is_some() || self.refusal_code.is_some() =>
            {
                Err("auto_admission_invalid".into())
            }
            AutoAdmissionState::Admitted
                if !chosen || self.task_id.is_none() || self.refusal_code.is_some() =>
            {
                Err("auto_admission_invalid".into())
            }
            AutoAdmissionState::Refused
                if self.refusal_code.is_none() || self.task_id.is_some() =>
            {
                Err("auto_admission_invalid".into())
            }
            _ => Ok(()),
        }
    }

    fn from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Self> {
        let state: String = row.get("state")?;
        let mode: Option<String> = row.get("mode")?;
        let state = AutoAdmissionState::from_sql(&state).ok_or_else(|| {
            rusqlite::Error::InvalidColumnType(5, "state".into(), rusqlite::types::Type::Text)
        })?;
        let mode = match mode.as_deref() {
            None => None,
            Some(value) => Some(AutoAdmissionMode::from_sql(value).ok_or_else(|| {
                rusqlite::Error::InvalidColumnType(12, "mode".into(), rusqlite::types::Type::Text)
            })?),
        };
        Ok(Self {
            owner: row.get("owner")?,
            request_id: row.get("request_id")?,
            canonical: row.get("canonical")?,
            metadata: row.get("metadata")?,
            metadata_version: row.get("metadata_version")?,
            state,
            coordinator_epoch: row.get("coordinator_epoch")?,
            revision: row.get("revision")?,
            policy_revision: row.get("policy_revision")?,
            policy_digest: row.get("policy_digest")?,
            candidate_id: row.get("candidate_id")?,
            delegate_canonical: row.get("delegate_canonical")?,
            mode,
            reason: row.get("reason")?,
            task_id: row.get("task_id")?,
            refusal_code: row.get("refusal_code")?,
            created_at: row.get("created_at")?,
            updated_at: row.get("updated_at")?,
        })
    }
}

fn auto_admission_receipt_in(
    tx: &Transaction<'_>,
    owner: &str,
    request_id: &str,
) -> Result<Option<AutoAdmissionReceipt>, String> {
    tx.query_row(
        "SELECT owner,request_id,canonical,metadata,metadata_version,state,coordinator_epoch,revision,policy_revision,policy_digest,candidate_id,delegate_canonical,mode,reason,task_id,refusal_code,created_at,updated_at FROM auto_admission_receipts WHERE owner=?1 AND request_id=?2",
        params![owner, request_id],
        AutoAdmissionReceipt::from_row,
    )
    .optional()
    .map_err(|error| error.to_string())
}

fn receipt_decision_level(
    receipt: &AutoAdmissionReceipt,
) -> Result<AutoAdmissionDecisionLevel, String> {
    if receipt.metadata_version != 2 {
        return Err("auto_admission_level_unsupported".into());
    }
    let value: serde_json::Value =
        serde_json::from_slice(&receipt.metadata).map_err(|_| "auto_admission_invalid")?;
    match value
        .get("decision_level")
        .and_then(serde_json::Value::as_str)
    {
        Some("decision_service") => Ok(AutoAdmissionDecisionLevel::DecisionService),
        Some("lightweight_model") => Ok(AutoAdmissionDecisionLevel::LightweightModel),
        _ => Err("auto_admission_invalid".into()),
    }
}

const AUTO_RECEIPT_COLUMNS_163: &[&str] = &[
    "owner",
    "request_id",
    "canonical",
    "metadata",
    "state",
    "coordinator_epoch",
    "revision",
    "policy_revision",
    "policy_digest",
    "candidate_id",
    "delegate_canonical",
    "mode",
    "reason",
    "task_id",
    "refusal_code",
    "created_at",
    "updated_at",
];
const AUTO_RECEIPT_COLUMNS_168: &[&str] = &[
    "owner",
    "request_id",
    "canonical",
    "metadata",
    "metadata_version",
    "state",
    "coordinator_epoch",
    "revision",
    "policy_revision",
    "policy_digest",
    "candidate_id",
    "delegate_canonical",
    "mode",
    "reason",
    "task_id",
    "refusal_code",
    "created_at",
    "updated_at",
];
const AUTO_RECEIPT_CREATE_168: &str = "CREATE TABLE auto_admission_receipts_168_new(
  owner TEXT NOT NULL,
  request_id TEXT NOT NULL,
  canonical BLOB NOT NULL CHECK (length(canonical) BETWEEN 1 AND 524288),
  metadata BLOB NOT NULL,
  metadata_version INTEGER NOT NULL DEFAULT 1 CHECK (metadata_version IN (1,2)),
  state TEXT NOT NULL CHECK (state IN ('pending','decision_started','chosen','admitted','refused')),
  coordinator_epoch INTEGER NOT NULL CHECK (coordinator_epoch >= 0),
  revision INTEGER NOT NULL CHECK (revision >= 0),
  policy_revision INTEGER NOT NULL CHECK (policy_revision > 0),
  policy_digest TEXT NOT NULL,
  candidate_id TEXT,
  delegate_canonical BLOB,
  mode TEXT CHECK (mode IS NULL OR mode IN ('explicit','automatic','fallback')),
  reason TEXT,
  task_id TEXT,
  refusal_code TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK (length(metadata) BETWEEN 1 AND CASE metadata_version WHEN 2 THEN 524288 ELSE 16384 END),
  PRIMARY KEY(owner, request_id)
)";
const AUTO_RECEIPT_INDEXES_168: &str = "
CREATE INDEX auto_admission_receipts_maintenance
ON auto_admission_receipts(coordinator_epoch, state, updated_at);
CREATE INDEX auto_admission_receipts_task
ON auto_admission_receipts(task_id) WHERE task_id IS NOT NULL;
CREATE INDEX auto_admission_receipts_refused_purge
ON auto_admission_receipts(state, task_id, updated_at, owner, request_id)
WHERE state='refused' AND task_id IS NULL;";

/// Migration froide de la seule table de reçus. Toute forme non reconnue est
/// refusée avant écriture : une ouverture ne doit jamais "réparer" une base
/// inconnue ni désactiver les contraintes SQLite.
fn migrate_auto_admission_receipts_168(tx: &Transaction<'_>) -> rusqlite::Result<()> {
    let columns = tx
        .prepare("PRAGMA table_info(auto_admission_receipts)")?
        .query_map([], |row| row.get::<_, String>(1))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let names = columns.iter().map(String::as_str).collect::<Vec<_>>();
    let preserve_metadata_version = if names == AUTO_RECEIPT_COLUMNS_168 {
        if verify_auto_receipt_schema_168(tx).is_ok() {
            return Ok(());
        }
        verify_auto_receipt_schema_168_legacy_128k(tx)?;
        true
    } else if names == AUTO_RECEIPT_COLUMNS_163 {
        verify_auto_receipt_schema_163(tx)?;
        false
    } else {
        return Err(rusqlite::Error::InvalidQuery);
    };
    reject_unexpected_auto_receipt_dependencies(tx)?;
    tx.execute_batch(AUTO_RECEIPT_CREATE_168)?;
    let copy_sql = if preserve_metadata_version {
        "INSERT INTO auto_admission_receipts_168_new(
           owner,request_id,canonical,metadata,metadata_version,state,coordinator_epoch,revision,
           policy_revision,policy_digest,candidate_id,delegate_canonical,mode,reason,task_id,
           refusal_code,created_at,updated_at)
         SELECT owner,request_id,canonical,metadata,metadata_version,state,coordinator_epoch,revision,
           policy_revision,policy_digest,candidate_id,delegate_canonical,mode,reason,task_id,
           refusal_code,created_at,updated_at
         FROM auto_admission_receipts;
         DROP TABLE auto_admission_receipts;
         ALTER TABLE auto_admission_receipts_168_new RENAME TO auto_admission_receipts;"
    } else {
        "INSERT INTO auto_admission_receipts_168_new(
           owner,request_id,canonical,metadata,metadata_version,state,coordinator_epoch,revision,
           policy_revision,policy_digest,candidate_id,delegate_canonical,mode,reason,task_id,
           refusal_code,created_at,updated_at)
         SELECT owner,request_id,canonical,metadata,1,state,coordinator_epoch,revision,
           policy_revision,policy_digest,candidate_id,delegate_canonical,mode,reason,task_id,
           refusal_code,created_at,updated_at
         FROM auto_admission_receipts;
         DROP TABLE auto_admission_receipts;
         ALTER TABLE auto_admission_receipts_168_new RENAME TO auto_admission_receipts;"
    };
    tx.execute_batch(copy_sql)?;
    tx.execute_batch(AUTO_RECEIPT_INDEXES_168)?;
    verify_auto_receipt_schema_168(tx)?;
    let quick_check: String = tx.query_row("PRAGMA quick_check", [], |row| row.get(0))?;
    let foreign_key_violation: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_foreign_key_check)",
        [],
        |row| row.get(0),
    )?;
    if quick_check != "ok" || foreign_key_violation {
        return Err(rusqlite::Error::InvalidQuery);
    }
    Ok(())
}

fn normalized_auto_receipt_sql(tx: &Transaction<'_>) -> rusqlite::Result<String> {
    let sql: String = tx.query_row(
        "SELECT sql FROM sqlite_master WHERE type='table' AND name='auto_admission_receipts'",
        [],
        |row| row.get(0),
    )?;
    let normalized = sql
        .to_ascii_lowercase()
        .chars()
        .filter(|c| !c.is_whitespace())
        .collect::<String>();
    // SQLite cite le nom de table après ALTER TABLE ... RENAME. Ne
    // normaliser que cet identifiant connu ; les contraintes restent exactes.
    let table = normalized
        .strip_prefix("createtableifnotexists")
        .or_else(|| normalized.strip_prefix("createtable"))
        .ok_or(rusqlite::Error::InvalidQuery)?;
    let body = table
        .strip_prefix("\"auto_admission_receipts\"(")
        .or_else(|| table.strip_prefix("auto_admission_receipts("))
        .ok_or(rusqlite::Error::InvalidQuery)?;
    Ok(format!("createtableauto_admission_receipts({body}"))
}

fn verify_auto_receipt_schema_163(tx: &Transaction<'_>) -> rusqlite::Result<()> {
    reject_unexpected_auto_receipt_dependencies(tx)?;
    verify_auto_receipt_columns(tx, AUTO_RECEIPT_COLUMNS_163)?;
    let sql = normalized_auto_receipt_sql(tx)?;
    const EXPECTED: &str = "createtableauto_admission_receipts(ownertextnotnull,request_idtextnotnull,canonicalblobnotnullcheck(length(canonical)between1and524288),metadatablobnotnullcheck(length(metadata)between1and16384),statetextnotnullcheck(statein('pending','decision_started','chosen','admitted','refused')),coordinator_epochintegernotnullcheck(coordinator_epoch>=0),revisionintegernotnullcheck(revision>=0),policy_revisionintegernotnullcheck(policy_revision>0),policy_digesttextnotnull,candidate_idtext,delegate_canonicalblob,modetextcheck(modeisnullormodein('explicit','automatic','fallback')),reasontext,task_idtext,refusal_codetext,created_atintegernotnull,updated_atintegernotnull,primarykey(owner,request_id))";
    if sql != EXPECTED {
        return Err(rusqlite::Error::InvalidQuery);
    }
    verify_auto_receipt_indexes(tx)?;
    Ok(())
}

fn reject_unexpected_auto_receipt_dependencies(tx: &Transaction<'_>) -> rusqlite::Result<()> {
    let has_trigger: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='trigger' AND tbl_name='auto_admission_receipts')",
        [], |row| row.get(0),
    )?;
    let has_foreign_key: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_foreign_key_list('auto_admission_receipts'))",
        [],
        |row| row.get(0),
    )?;
    if has_trigger || has_foreign_key {
        Err(rusqlite::Error::InvalidQuery)
    } else {
        let mut tables = tx.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name<>'auto_admission_receipts'")?;
        let tables = tables
            .query_map([], |row| row.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        for table in tables {
            let escaped = table.replace('"', "\"\"");
            let mut foreign_keys =
                tx.prepare(&format!("PRAGMA foreign_key_list(\"{escaped}\")"))?;
            let references_receipt = foreign_keys
                .query_map([], |row| row.get::<_, String>(2))?
                .collect::<rusqlite::Result<Vec<_>>>()?
                .into_iter()
                .any(|target| target.eq_ignore_ascii_case("auto_admission_receipts"));
            if references_receipt {
                return Err(rusqlite::Error::InvalidQuery);
            }
        }
        Ok(())
    }
}

fn verify_auto_receipt_schema_168_legacy_128k(tx: &Transaction<'_>) -> rusqlite::Result<()> {
    reject_unexpected_auto_receipt_dependencies(tx)?;
    verify_auto_receipt_columns(tx, AUTO_RECEIPT_COLUMNS_168)?;
    let sql = normalized_auto_receipt_sql(tx)?;
    const EXPECTED: &str = "createtableauto_admission_receipts(ownertextnotnull,request_idtextnotnull,canonicalblobnotnullcheck(length(canonical)between1and524288),metadatablobnotnull,metadata_versionintegernotnulldefault1check(metadata_versionin(1,2)),statetextnotnullcheck(statein('pending','decision_started','chosen','admitted','refused')),coordinator_epochintegernotnullcheck(coordinator_epoch>=0),revisionintegernotnullcheck(revision>=0),policy_revisionintegernotnullcheck(policy_revision>0),policy_digesttextnotnull,candidate_idtext,delegate_canonicalblob,modetextcheck(modeisnullormodein('explicit','automatic','fallback')),reasontext,task_idtext,refusal_codetext,created_atintegernotnull,updated_atintegernotnull,check(length(metadata)between1andcasemetadata_versionwhen2then131072else16384end),primarykey(owner,request_id))";
    if sql != EXPECTED {
        return Err(rusqlite::Error::InvalidQuery);
    }
    verify_auto_receipt_indexes(tx)?;
    Ok(())
}

fn verify_auto_receipt_schema_168(tx: &Transaction<'_>) -> rusqlite::Result<()> {
    reject_unexpected_auto_receipt_dependencies(tx)?;
    verify_auto_receipt_columns(tx, AUTO_RECEIPT_COLUMNS_168)?;
    let sql = normalized_auto_receipt_sql(tx)?;
    const EXPECTED: &str = "createtableauto_admission_receipts(ownertextnotnull,request_idtextnotnull,canonicalblobnotnullcheck(length(canonical)between1and524288),metadatablobnotnull,metadata_versionintegernotnulldefault1check(metadata_versionin(1,2)),statetextnotnullcheck(statein('pending','decision_started','chosen','admitted','refused')),coordinator_epochintegernotnullcheck(coordinator_epoch>=0),revisionintegernotnullcheck(revision>=0),policy_revisionintegernotnullcheck(policy_revision>0),policy_digesttextnotnull,candidate_idtext,delegate_canonicalblob,modetextcheck(modeisnullormodein('explicit','automatic','fallback')),reasontext,task_idtext,refusal_codetext,created_atintegernotnull,updated_atintegernotnull,check(length(metadata)between1andcasemetadata_versionwhen2then524288else16384end),primarykey(owner,request_id))";
    if sql != EXPECTED {
        return Err(rusqlite::Error::InvalidQuery);
    }
    verify_auto_receipt_indexes(tx)?;
    Ok(())
}

fn verify_auto_receipt_indexes(tx: &Transaction<'_>) -> rusqlite::Result<()> {
    for (index, expected) in [
        (
            "auto_admission_receipts_maintenance",
            "createindexauto_admission_receipts_maintenanceonauto_admission_receipts(coordinator_epoch,state,updated_at)",
        ),
        (
            "auto_admission_receipts_task",
            "createindexauto_admission_receipts_taskonauto_admission_receipts(task_id)wheretask_idisnotnull",
        ),
        (
            "auto_admission_receipts_refused_purge",
            "createindexauto_admission_receipts_refused_purgeonauto_admission_receipts(state,task_id,updated_at,owner,request_id)wherestate='refused'andtask_idisnull",
        ),
    ] {
        let actual: String = tx.query_row("SELECT sql FROM sqlite_master WHERE type='index' AND name=?1 AND tbl_name='auto_admission_receipts'", [index], |row| row.get(0))?;
        let actual = actual
            .to_ascii_lowercase()
            .chars()
            .filter(|c| !c.is_whitespace())
            .collect::<String>();
        let actual = actual
            .strip_prefix("createindexifnotexists")
            .map(|tail| format!("createindex{tail}"))
            .unwrap_or(actual);
        if actual != expected {
            return Err(rusqlite::Error::InvalidQuery);
        }
    }
    Ok(())
}

fn verify_auto_receipt_columns(tx: &Transaction<'_>, expected: &[&str]) -> rusqlite::Result<()> {
    let actual = tx
        .prepare("PRAGMA table_info(auto_admission_receipts)")?
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?.to_ascii_uppercase(),
                row.get::<_, i64>(3)?,
                row.get::<_, i64>(5)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    if actual.len() != expected.len()
        || actual
            .iter()
            .map(|column| column.0.as_str())
            .collect::<Vec<_>>()
            != expected
    {
        return Err(rusqlite::Error::InvalidQuery);
    }
    for (index, (_, ty, not_null, pk)) in actual.iter().enumerate() {
        let expected_type = match expected[index] {
            "canonical" | "metadata" | "delegate_canonical" => "BLOB",
            "coordinator_epoch" | "revision" | "policy_revision" | "created_at" | "updated_at"
            | "metadata_version" => "INTEGER",
            _ => "TEXT",
        };
        if ty != expected_type
            || (*not_null == 0
                && !matches!(
                    expected[index],
                    "candidate_id"
                        | "delegate_canonical"
                        | "mode"
                        | "reason"
                        | "task_id"
                        | "refusal_code"
                ))
            || (*pk
                != if index == 0 {
                    1
                } else if index == 1 {
                    2
                } else {
                    0
                })
        {
            return Err(rusqlite::Error::InvalidQuery);
        }
    }
    Ok(())
}

fn tombstoned_in(tx: &Transaction<'_>, owner: &str, request_id: &str) -> Result<bool, String> {
    tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM native_delegation_tombstones WHERE owner=?1 AND request_id=?2)",
        params![owner, request_id],
        |row| row.get(0),
    )
    .map_err(|error| error.to_string())
}

fn native_admission_key_reserved_in(
    tx: &Transaction<'_>,
    owner: &str,
    request_id: &str,
) -> Result<bool, String> {
    tx.query_row(
        "SELECT EXISTS(
            SELECT 1 FROM native_delegations
            WHERE json_extract(payload,'$.owner')=?1 AND request_id=?2
            UNION ALL
            SELECT 1 FROM native_delegation_refusals
            WHERE owner=?1 AND request_id=?2
        )",
        params![owner, request_id],
        |row| row.get(0),
    )
    .map_err(|error| error.to_string())
}

fn retained_admission_keys_in(tx: &Transaction<'_>) -> Result<usize, String> {
    tx.query_row(
        "SELECT count(*) FROM (
            SELECT json_extract(payload,'$.owner') AS owner,request_id FROM native_delegations
            UNION
            SELECT owner,request_id FROM auto_admission_receipts
        )",
        [],
        |row| row.get(0),
    )
    .map_err(|error| error.to_string())
}

fn admission_counts_for_owner_in(
    tx: &Transaction<'_>,
    owner: &str,
) -> Result<(usize, usize, usize), String> {
    let active_keys = active_admission_keys_sql();
    let active = tx
        .query_row(
            &format!("SELECT count(*) FROM ({active_keys})"),
            [],
            |row| row.get(0),
        )
        .map_err(|error| error.to_string())?;
    let owner_active = tx
        .query_row(
            &format!("SELECT count(*) FROM ({active_keys}) WHERE owner=?1"),
            [owner],
            |row| row.get(0),
        )
        .map_err(|error| error.to_string())?;
    Ok((active, owner_active, retained_admission_keys_in(tx)?))
}

fn active_admission_keys_sql() -> String {
    format!(
        "SELECT json_extract(payload,'$.owner') AS owner,request_id
         FROM native_delegations INDEXED BY native_delegations_state
         WHERE ({NATIVE_HOLDS_SLOT_SQL})
         UNION
         SELECT owner,request_id FROM auto_admission_receipts
         WHERE {AUTO_HOLDS_SLOT_SQL}"
    )
}

fn purge_auto_refusals_in(
    tx: &Transaction<'_>,
    now: i64,
    limit: usize,
    older_than: Option<i64>,
) -> Result<usize, String> {
    if limit == 0 {
        return Ok(0);
    }
    let limit = i64::try_from(limit).map_err(|_| "auto_admission_invalid")?;
    let keys = match older_than {
        Some(older_than) => {
            let mut statement = tx
                .prepare(
                    "SELECT receipt.owner,receipt.request_id
                     FROM auto_admission_receipts AS receipt
                     WHERE receipt.state='refused' AND receipt.task_id IS NULL
                       AND receipt.updated_at<?1
                       AND NOT EXISTS (
                           SELECT 1 FROM native_delegations AS task
                           WHERE json_extract(task.payload,'$.owner')=receipt.owner
                             AND task.request_id=receipt.request_id
                       )
                     ORDER BY receipt.updated_at,receipt.owner,receipt.request_id
                     LIMIT ?2",
                )
                .map_err(|error| error.to_string())?;
            statement
                .query_map(params![older_than, limit], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
                })
                .map_err(|error| error.to_string())?
                .collect::<rusqlite::Result<Vec<_>>>()
                .map_err(|error| error.to_string())?
        }
        None => {
            let mut statement = tx
                .prepare(
                    "SELECT receipt.owner,receipt.request_id
                     FROM auto_admission_receipts AS receipt
                     WHERE receipt.state='refused' AND receipt.task_id IS NULL
                       AND NOT EXISTS (
                           SELECT 1 FROM native_delegations AS task
                           WHERE json_extract(task.payload,'$.owner')=receipt.owner
                             AND task.request_id=receipt.request_id
                       )
                     ORDER BY receipt.updated_at,receipt.owner,receipt.request_id
                     LIMIT ?1",
                )
                .map_err(|error| error.to_string())?;
            statement
                .query_map([limit], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
                })
                .map_err(|error| error.to_string())?
                .collect::<rusqlite::Result<Vec<_>>>()
                .map_err(|error| error.to_string())?
        }
    };
    for (owner, request_id) in &keys {
        // La pierre est inscrite avant la suppression, dans la même transaction :
        // une erreur de suppression annule aussi ce refus request_expired.
        tx.execute(
            "INSERT INTO native_delegation_tombstones(owner,request_id,purged_at) VALUES(?1,?2,?3)
             ON CONFLICT(owner,request_id) DO UPDATE SET purged_at=excluded.purged_at",
            params![owner, request_id, now],
        )
        .map_err(|error| error.to_string())?;
        let deleted = tx
            .execute(
                "DELETE FROM auto_admission_receipts
                 WHERE owner=?1 AND request_id=?2 AND state='refused' AND task_id IS NULL
                   AND NOT EXISTS (
                       SELECT 1 FROM native_delegations AS task
                       WHERE json_extract(task.payload,'$.owner')=?1 AND task.request_id=?2
                   )",
                params![owner, request_id],
            )
            .map_err(|error| error.to_string())?;
        if deleted != 1 {
            return Err("auto_admission_purge_conflict".into());
        }
    }
    Ok(keys.len())
}

/// Purge atomiquement jusqu'à `limit` reçus `admitted` orphelins dont la tâche
/// n'existe plus dans `native_delegations`, en posant ou rafraîchissant leur
/// pierre tombale pour préserver le rejet de rejeu (`request_expired`).
fn purge_orphan_auto_admitted_in(
    tx: &Transaction<'_>,
    now: i64,
    limit: usize,
    require_tombstone: bool,
) -> Result<usize, String> {
    if limit == 0 {
        return Ok(0);
    }
    let limit_i64 = i64::try_from(limit).map_err(|_| "auto_admission_invalid")?;
    let sql = if require_tombstone {
        "SELECT receipt.owner, receipt.request_id
         FROM auto_admission_receipts AS receipt
         WHERE receipt.state = 'admitted'
           AND (
               receipt.task_id IS NULL
               OR NOT EXISTS (
                   SELECT 1 FROM native_delegations AS task
                   WHERE task.task_id = receipt.task_id
               )
           )
           AND NOT EXISTS (
               SELECT 1 FROM native_delegations AS task
               WHERE json_extract(task.payload, '$.owner') = receipt.owner
                 AND task.request_id = receipt.request_id
           )
           AND EXISTS (
               SELECT 1 FROM native_delegation_tombstones AS tomb
               WHERE tomb.owner = receipt.owner
                 AND tomb.request_id = receipt.request_id
           )
         ORDER BY receipt.updated_at, receipt.owner, receipt.request_id
         LIMIT ?1"
    } else {
        "SELECT receipt.owner, receipt.request_id
         FROM auto_admission_receipts AS receipt
         WHERE receipt.state = 'admitted'
           AND (
               receipt.task_id IS NULL
               OR NOT EXISTS (
                   SELECT 1 FROM native_delegations AS task
                   WHERE task.task_id = receipt.task_id
               )
           )
           AND NOT EXISTS (
               SELECT 1 FROM native_delegations AS task
               WHERE json_extract(task.payload, '$.owner') = receipt.owner
                 AND task.request_id = receipt.request_id
           )
         ORDER BY receipt.updated_at, receipt.owner, receipt.request_id
         LIMIT ?1"
    };
    let keys: Vec<(String, String)> = {
        let mut statement = tx.prepare(sql).map_err(|error| error.to_string())?;
        statement
            .query_map([limit_i64], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(|error| error.to_string())?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(|error| error.to_string())?
    };
    for (owner, request_id) in &keys {
        tx.execute(
            "INSERT INTO native_delegation_tombstones(owner,request_id,purged_at) VALUES(?1,?2,?3)
             ON CONFLICT(owner,request_id) DO UPDATE SET purged_at=excluded.purged_at",
            params![owner, request_id, now],
        )
        .map_err(|error| error.to_string())?;
        tx.execute(
            "DELETE FROM auto_admission_receipts
             WHERE owner=?1 AND request_id=?2 AND state='admitted'",
            params![owner, request_id],
        )
        .map_err(|error| error.to_string())?;
    }
    Ok(keys.len())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct RoundRecord {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub desktop_default_request: Option<String>,
    pub round: u32,
    pub request_id: String,
    pub digest: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum WorkspaceStrategy {
    Worktree,
    CommitView,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum WorkspaceState {
    Active,
    Kept,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct WorkspaceCommit {
    pub sha: String,
    pub subject: String,
}

/// Liaison conservée du reçu de préparation : aucune autorité déduite de la notice.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ViewBinding {
    pub worker: bridget_transport::protocol::WorkerIdentity,
    pub command: bridget_transport::protocol::WorkerCommandIdentity,
    pub prepare_digest: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct CommitViewRecord {
    pub proof_root: String,
    pub binding: ViewBinding,
    pub intent_digest: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(crate) struct WorkspaceSalvage {
    pub reference: String,
}

impl WorkspaceSalvage {
    pub fn message(&self) -> String {
        format!(
            "Travail non commité conservé dans {}. Comparez avec git diff HEAD {} avant de modifier ce dossier.",
            self.reference, self.reference
        )
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct WorkspaceRecord {
    pub strategy: WorkspaceStrategy,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commit_view: Option<CommitViewRecord>,
    pub state: WorkspaceState,
    pub toplevel: String,
    pub path: String,
    pub branch: String,
    pub base_commit: String,
    pub head_commit: Option<String>,
    pub branch_commit: Option<String>,
    pub head_on_branch: Option<bool>,
    pub commit_count: Option<u32>,
    pub commits: Vec<WorkspaceCommit>,
    pub truncated: bool,
    pub dirty: Option<bool>,
}

/// Trace durable de la sélection, distincte de l'enveloppe canonique originale.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Substitution {
    pub requested: FallbackTarget,
    pub selected: FallbackTarget,
    pub reason: String,
    /// Objets {agent_type, model, code} produits par l'admission, sans DTO neuf.
    pub tried: Vec<serde_json::Value>,
}

/// Phase durable de la relance160 ; seule la tâche porte le checkpoint.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum QuotaWaitPhase {
    Waiting,
    Relaunching,
    Done,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct QuotaWait {
    pub since: i64,
    pub reset_at: i64,
    pub round: u8,
    pub identity: String,
    pub execution_id: String,
    pub phase: QuotaWaitPhase,
    pub until: Option<i64>,
    pub resume_execution_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct QuotaHold {
    pub since: i64,
    pub error: String,
    pub execution_id: String,
}

/// Huit rondes × trois exécutions quota + deux reprises processus sur toute
/// la tâche = 26. Les autres reprises consomment aussi la borne64 ; saturation
/// refuse avant dispatch, sans supprimer une réservation ou preuve active.
pub(crate) const MAX_REMOTE_RESULT_SLOTS: usize = 64;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct RemoteResultReceipt {
    pub worker: bridget_transport::protocol::WorkerIdentity,
    pub identity: bridget_transport::protocol::WorkerResultIdentity,
    pub message_id: String,
    pub digest: String,
    pub disposition: bridget_transport::protocol::RemoteResultDisposition,
    #[serde(default)]
    pub conflict_seen: bool,
}

/// Étape durable d'une reprise après refus de Start (198). L'ordre est celui des effets.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum StartRecoveryPhase {
    /// Intention durable, avant toute E/S vers le worker.
    Planned,
    /// Le worker a fermé durablement l'ancienne commande sans naissance.
    Fenced,
    /// L'ancienne lease Fleet est invalidée (idempotent après crash).
    Invalidated,
    /// Préparation refaite sur le même worktree, snapshot parent courant écrit.
    Prepared,
    /// Nouvelle lease réservée ; toute commande existante est désormais observée.
    Relaunched,
    /// Refus de capacité connu de la nouvelle commande : une reprise bornée reste possible.
    Closed,
    /// Release confirmé.
    Done,
}

/// Commande précédente et cause fermées d'une tentative terminée.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct StartAttemptRecord {
    pub command: bridget_transport::protocol::WorkerCommandIdentity,
    pub issued_at: i64,
    pub deadline_at: i64,
    /// Sous-code fermé ; absent pour un refus historique sans cause.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cause: Option<String>,
}

/// Refus local avant toute réservation active et avant tout Start distant.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct StartLocalRefusal {
    pub command_id: String,
    pub issued_at: i64,
    pub code: String,
}

/// Plan stable : un rejeu, un restart ou un ACK perdu retrouvent exactement
/// la même nouvelle commande, jamais une seconde.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct StartRecovery {
    pub phase: StartRecoveryPhase,
    pub previous: bridget_transport::protocol::WorkerCommandIdentity,
    pub previous_issued_at: i64,
    pub previous_deadline_at: i64,
    pub new_command_id: String,
    pub issued_at: i64,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub history: Vec<StartAttemptRecord>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub local_refusals: Vec<StartLocalRefusal>,
}

pub(crate) const MAX_START_RECOVERIES: usize = 3;

impl StartRecovery {
    /// Vrai tant que la nouvelle lease n'existe pas : les effets restants sont
    /// ceux du plan, et la boucle de clôture ne doit pas lire l'ancienne lease.
    pub fn in_progress(&self) -> bool {
        matches!(
            self.phase,
            StartRecoveryPhase::Planned
                | StartRecoveryPhase::Fenced
                | StartRecoveryPhase::Invalidated
                | StartRecoveryPhase::Prepared
        )
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct SessionResume {
    pub root_task_id: String,
    pub child_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct Task {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_resume: Option<SessionResume>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_resumed: Option<bool>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub remote_session_saved: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_salvage: Option<WorkspaceSalvage>,
    pub task_id: String,
    #[serde(default)]
    pub root_owner_agent_id: String,
    #[serde(default)]
    pub parent_task_id: Option<String>,
    #[serde(default)]
    pub updated_at: i64,
    #[serde(default)]
    pub started_at: Option<i64>,
    #[serde(default)]
    pub completed_at: Option<i64>,
    pub owner: String,
    pub owner_instance: String,
    pub origin_owner_instance: String,
    #[serde(default)]
    pub parent_execution_id: Option<String>,
    pub request: NativeDelegationRequest,
    /// Choix explicite figé par AutoV2 ; aucun défaut déduit du catalogue.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub service_tier: Option<String>,
    /// Reference Kairn optionnelle attachee a cette mission (Spec 323).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub roadmap_ref: Option<bridget_transport::protocol::RoadmapRef>,
    #[serde(default)]
    pub substitution: Option<Substitution>,
    #[serde(default)]
    pub child_requests: Option<String>,
    #[serde(default)]
    pub permission_snapshot: Option<bridget_transport::protocol::NativePermissionSnapshot>,
    /// Autorité d'une mission admise ; aucun effet sur une nouvelle demande.
    /// Absence : contrat historique. Version inconnue : aucune remise.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub admission_authority_version: Option<u16>,
    #[serde(default)]
    pub effective_posture: Option<SpawnPosture>,
    pub definition: ResolvedAgentDefinition,
    pub cwd: String,
    /// Placement figé162 ; l'absence est locale pour ce lecteur seulement.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_placement: Option<bridget_transport::protocol::RemotePlacement>,
    #[serde(default)]
    pub remote_prepared: bool,
    /// Liaison C19 durcie avant création distante, aussi sans publication.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commit_view_prepare: Option<ViewBinding>,

    /// Reprise198 après refus de Start ; absente pour toute tâche historique.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_recovery: Option<StartRecovery>,
    /// Réparations explicites185. Le canon de lancement reste inchangé.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub workspace_repairs: Vec<bridget_transport::protocol::WorkspaceRepairStatusV1>,

    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub remote_result_slots: Vec<bridget_transport::protocol::WorkerResultSlot>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub remote_result_receipts: Vec<RemoteResultReceipt>,
    #[serde(default)]
    pub workspace: Option<WorkspaceRecord>,
    /// Mission dont le rapport est rangé, y compris si Git était indisponible.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_report_mission: Option<String>,
    pub child: String,
    pub child_instance: Option<String>,
    pub mission: String,
    #[serde(default)]
    pub mission_deadline_at: Option<i64>,
    /// Date absolue reçue du parent. Elle reste opposable au prochain tour
    /// et ne recommence jamais au départ effectif de l'enfant.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_deadline_at: Option<i64>,
    /// Règle choisie à l'admission. Absente des dossiers antérieurs.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub work_rule: Option<crate::instance_settings::limits::WorkRule>,
    /// Horodatage de la pré-alerte douce avant échéance de mission (au plus une fois par ronde).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pre_timeout_warned_at: Option<i64>,
    pub created_at: i64,
    pub state: String,
    pub result: Option<String>,
    pub error: Option<String>,
    pub result_sent: bool,
    #[serde(default)]
    pub cleanup_done: bool,
    #[serde(default)]
    pub failure_sent: bool,
    /// Durée figée à l'admission. Absence historique = 3600 s. NO_DEADLINE = libre.
    #[serde(default)]
    pub reply_timeout: Option<i64>,
    /// Preuve durable que la remise du résultat ou de l'avis d'échec a été accusée.
    #[serde(default)]
    pub delivery_acked: bool,
    /// Lecture explicite du parent ; distincte de la preuve de livraison.
    #[serde(default)]
    pub acknowledged_at: Option<i64>,
    /// Enveloppe du premier lancement ; absente dans les payloads antérieurs.
    #[serde(default)]
    pub launch_issued_at: Option<i64>,
    /// Enveloppe du premier envoi de mission, conservée pour ses rejeux.
    #[serde(default)]
    pub mission_issued_at: Option<i64>,
    /// Reprises après redémarrage, distinctes des reprises de pause.
    #[serde(default)]
    pub restart_resumes: u8,
    /// Historique append-only160 ; la longueur est le compteur de rondes.
    #[serde(default)]
    pub quota_waits: Vec<QuotaWait>,
    /// Décision d'échec bornée160 ; l'opt-in reste dans request.
    #[serde(default)]
    pub quota_hold: Option<QuotaHold>,
    /// Arrêts déjà confirmés pour l'annulation de cet arbre.
    #[serde(default)]
    pub cancel_stopped: Vec<String>,
    #[serde(default)]
    pub round: u32,
    #[serde(default)]
    pub idle_deadline_at: Option<i64>,
    #[serde(default)]
    pub round_body: Option<String>,
    #[serde(default)]
    pub rounds: Vec<RoundRecord>,
    #[serde(default)]
    pub guarded: bool,
    #[serde(default)]
    pub guard_released: bool,
    #[serde(default)]
    pub unacked_rounds: Vec<u32>,
}

/// Fenêtre de pré-alerte douce avant expiration d'une mission longue (secondes).
/// Aucune pré-alerte pour les missions courtes (< 5 min). Entre 3 et 5 min pour
/// les missions de 10 min et plus (bornée à un tiers du budget entre 5 et 9 min).
pub(crate) fn pre_timeout_warning_lead_secs(reply_timeout_secs: i64) -> Option<i64> {
    if reply_timeout_secs < 300 {
        return None;
    }
    Some(
        (reply_timeout_secs / 10)
            .clamp(180, 300)
            .min(reply_timeout_secs / 3),
    )
}

/// Message de réorientation douce (`steer`) injecté à l'enfant avant l'échéance.
pub(crate) fn format_pre_timeout_warning(task_id: &str, remaining_secs: i64) -> String {
    let mins = (remaining_secs + 30) / 60;
    format!(
        "[Bridget : pré-alerte échéance] Il reste environ {mins} min ({remaining_secs} s) avant la limite de réponse de cette mission ({task_id}). Arrête les explorations secondaires, fais un `git commit` propre sur ton worktree si tu as modifié des fichiers (arbre propre requis pour les portes de vérification), et remets immédiatement un compte-rendu factuel de l'avancement, du SHA courant et des points restants."
    )
}

impl Task {
    pub(crate) fn admitted_parent(
        &self,
    ) -> Result<Option<&bridget_transport::protocol::ProviderPermissions>, String> {
        match self.admission_authority_version {
            None => Ok(None),
            Some(1) => {
                let snapshot = self
                    .permission_snapshot
                    .as_ref()
                    .ok_or("admission_authority_invalid")?;
                if snapshot.version != 1
                    || snapshot.source != "provider_turn"
                    || snapshot.owner_agent_id != self.owner
                    || (snapshot.owner_instance_id != self.owner_instance
                        && snapshot.owner_instance_id != self.origin_owner_instance)
                    || snapshot.project_cwd != self.cwd
                {
                    return Err("admission_authority_invalid".into());
                }
                bridget_transport::protocol::validate_permissions(&snapshot.parent, true)?;
                Ok(Some(&snapshot.parent))
            }
            Some(_) => Err("admission_authority_unsupported".into()),
        }
    }

    pub(crate) fn commit_view_binding(&self) -> Option<&ViewBinding> {
        match self.workspace.as_ref() {
            Some(record) if matches!(record.strategy, WorkspaceStrategy::CommitView) => {
                let binding = &record.commit_view.as_ref()?.binding;
                if self
                    .commit_view_prepare
                    .as_ref()
                    .is_some_and(|expected| expected != binding)
                {
                    None
                } else {
                    Some(binding)
                }
            }
            None => self.commit_view_prepare.as_ref(),
            _ => None,
        }
    }

    /// O(W+B), W attentes quota (au plus2), B octets du motif ; mémoire O(B).
    /// Le checkpoint d'échec reste interne tant que la clôture de relance est ouverte.
    pub(crate) fn projected_error(&self) -> Option<&str> {
        if self.state == "working"
            && self
                .quota_waits
                .iter()
                .any(|wait| wait.phase != QuotaWaitPhase::Done)
        {
            return None;
        }
        let error = self.error.as_deref()?;
        if let Ok(serde_json::Value::Object(object)) =
            serde_json::from_str::<serde_json::Value>(error)
            && object.len() == 2
            && object.get("code").and_then(serde_json::Value::as_str) == Some("usage_limit")
            && object
                .get("limit_reset_at")
                .and_then(serde_json::Value::as_i64)
                .is_some_and(|at| at >= 0)
        {
            return Some("usage_limit");
        }
        Some(error)
    }

    /// Le lieu de naissance reste dans le canon et la flotte. Cette projection
    /// donne le dossier physique uniquement après publication de la réparation.
    pub fn effective_execution_cwd(&self) -> &str {
        self.workspace_repairs
            .last()
            .filter(|v| v.phase == "published")
            .and_then(|v| v.prepared.as_ref())
            .map(|v| v.placement.execution_cwd.as_str())
            .or_else(|| {
                self.remote_placement
                    .as_ref()
                    .map(|v| v.execution_cwd.as_str())
            })
            .unwrap_or(&self.cwd)
    }

    pub fn effective_child_policy(&self) -> Option<&serde_json::Value> {
        self.workspace_repairs
            .last()
            .filter(|v| v.phase == "published")
            .and_then(|v| v.prepared.as_ref())
            .map(|v| &v.child_policy)
            .or_else(|| self.permission_snapshot.as_ref().map(|v| &v.child_policy))
    }

    pub fn terminal(&self) -> bool {
        matches!(
            self.state.as_str(),
            "result_available" | "failed" | "cancelled"
        )
    }

    /// L'attente ACP peut expirer avant la mission. Seules les dates de cette
    /// ronde font foi, jamais l'âge de la tâche ni l'accusé de l'avis au parent.
    pub(crate) fn acp_prompt_timeout(&self) -> Option<(&'static str, String)> {
        let raw = self.error.as_deref()?;
        let cause = raw.strip_prefix("livraison échouée: ").unwrap_or(raw);
        if self.state != "failed"
            || !matches!(
                cause,
                "timeout ACP pour session/prompt"
                    | "timeout ACP pour session/prompt:provider_output_unobserved"
            )
        {
            return None;
        }
        let round = self.round_no();
        let (code, mut message) = match (
            self.mission_issued_at,
            self.mission_deadline_at,
            self.completed_at,
        ) {
            (Some(start), Some(end), Some(done)) if start > 0 && end > start && done >= end => (
                "mission_reply_timeout",
                format!(
                    "Ronde {round} terminée sans réponse finale. Le délai de réponse de {} secondes est écoulé.",
                    end - start
                ),
            ),
            _ => (
                "acp_prompt_timeout",
                format!(
                    "Ronde {round} terminée sans réponse finale. Le délai d’attente ACP a expiré. Les dates ne confirment pas que l’échéance de la ronde était atteinte."
                ),
            ),
        };
        if cause.ends_with(":provider_output_unobserved") {
            message.push_str(" Aucune trame du fournisseur observée. La réception de la consigne et le début du travail restent inconnus.");
        }
        Some((code, message))
    }

    pub fn round_no(&self) -> u32 {
        self.round.max(1)
    }

    pub fn result_message_id(&self) -> String {
        self.result_message_id_for_round(self.round_no())
    }

    /// O(L), L longueur de l'identifiant ; même règle pour les ACK passés.
    pub fn result_message_id_for_round(&self, round: u32) -> String {
        if round <= 1 {
            format!("native-result-{}", self.task_id)
        } else {
            format!("native-result-{}-r{round}", self.task_id)
        }
    }

    /// O(1+B), B octets des seuls labels/identifiants ; projection froide158A.
    /// Partagé par la vue globale et la ligne rendue après l'annulation humaine.
    pub(crate) fn overview_row(&self, now: i64) -> serde_json::Value {
        serde_json::json!({
            "task_id":self.task_id,"owner":self.owner,"child":self.child,"state":self.state,
            "age_secs":now.saturating_sub(self.created_at),
            "deadline_in_secs":self.mission_deadline_at.filter(|&d| d != NO_DEADLINE).map(|deadline| deadline.saturating_sub(now)),
            "parent_task_id":self.parent_task_id,
        })
    }

    pub fn holds_slot(&self) -> bool {
        !self.terminal() || (self.guarded && !self.cleanup_done)
    }

    /// Garde structurelle conservée pour la rétention : ne prouve ni présence
    /// ni délai valide. Une inéligibilité de reprise n'autorise aucun retrait.
    pub fn continuation_guard_open(&self) -> bool {
        self.state == "result_available"
            && !self
                .workspace_repairs
                .last()
                .is_some_and(|v| v.blocks_dispatch())
            && self.result_sent
            && self.idle_deadline_at.is_some()
            && !self.guard_released
    }

    pub(crate) fn continuable_at(&self, now: i64) -> bool {
        self.continuation_guard_open()
            && self.guarded
            && self.round_no() < MAX_TASK_ROUNDS
            && self.idle_deadline_at.is_some_and(|deadline| deadline > now)
    }
}

/// Note facultative de mission : bon, moyen ou mauvais ; raison seulement avec la note.
pub fn validate_task_quality(
    quality: Option<&str>,
    reason: Option<&str>,
) -> Result<(), &'static str> {
    match (quality, reason) {
        (None, None) => Ok(()),
        (None, Some(_)) => Err("quality_reason exige quality (bon, moyen ou mauvais)"),
        (Some(q), _) if !matches!(q, "bon" | "moyen" | "mauvais") => {
            Err("quality doit valoir bon, moyen ou mauvais")
        }
        (Some(_), Some(r))
            if r.trim().is_empty()
                || r.len() > 280
                || r.chars()
                    .any(|c| c.is_control() || bridget_core::is_disallowed_control(c)) =>
        {
            Err(
                "quality_reason : une phrase non vide, sans caractère de contrôle, au plus 280 octets",
            )
        }
        _ => Ok(()),
    }
}

/// Refus d'une mission écrite par une version plus récente de Bridget.
pub(crate) const TASK_FORMAT_NEWER: &str = "task_format_newer";

/// Lecture d'une mission enregistrée. Un champ ou une valeur inconnus viennent
/// d'une version plus récente : `TASK_FORMAT_NEWER`. Toute autre anomalie reste
/// l'erreur de lecture d'origine.
pub(crate) fn parse_task(payload: &str) -> Result<Task, String> {
    serde_json::from_str(payload).map_err(|error| {
        let detail = error.to_string();
        if error.is_data()
            && (detail.starts_with("unknown field") || detail.starts_with("unknown variant"))
        {
            TASK_FORMAT_NEWER.into()
        } else {
            detail
        }
    })
}

/// Pour les lectures groupées après un retour de version : une seule mission au
/// format plus récent arrêtait le démarrage de tout le service. Elle est laissée
/// intacte, jamais relancée ni convertie, et signalée une fois.
pub(crate) fn known_task(payload: &str) -> Result<Option<Task>, String> {
    match parse_task(payload) {
        Ok(task) => Ok(Some(task)),
        Err(code) if code == TASK_FORMAT_NEWER => {
            static WARNED: std::sync::LazyLock<
                std::sync::Mutex<std::collections::BTreeSet<String>>,
            > = std::sync::LazyLock::new(Default::default);
            let task_id = serde_json::from_str::<serde_json::Value>(payload)
                .ok()
                .and_then(|value| value["task_id"].as_str().map(str::to_owned))
                .unwrap_or_default();
            if WARNED
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .insert(task_id.clone())
            {
                log::warn!(
                    "bridget_task_format_newer {}",
                    serde_json::json!({"task_id":task_id,"scope":"this_task",
                        "effect":"left_untouched",
                        "next_action":"Revenir à une version de Bridget au moins aussi récente que celle qui a écrit cette mission. Les autres missions continuent."})
                );
            }
            Ok(None)
        }
        Err(error) => Err(error),
    }
}

const PENDING_DELEGATIONS_WHERE: &str = "json_extract(payload,'$.state') NOT IN ('failed','cancelled','result_available') OR (json_extract(payload,'$.state')='result_available' AND (json_extract(payload,'$.result_sent')=0 OR coalesce(json_extract(payload,'$.cleanup_done'),0)=0)) OR (json_extract(payload,'$.state')='failed' AND coalesce(json_extract(payload,'$.cleanup_done'),0)=0) OR (json_extract(payload,'$.state')='cancelled' AND (json_extract(payload,'$.workspace') IS NOT NULL OR json_extract(payload,'$.commit_view_prepare') IS NOT NULL) AND coalesce(json_extract(payload,'$.cleanup_done'),0)=0)";

impl DelegationStore {
    pub fn open(path: &Path) -> rusqlite::Result<Self> {
        let conn = Connection::open(path)?;
        conn.busy_timeout(std::time::Duration::from_secs(5))?;
        let tx =
            rusqlite::Transaction::new_unchecked(&conn, rusqlite::TransactionBehavior::Immediate)?;
        tx.execute_batch("CREATE TABLE IF NOT EXISTS native_delegations (
            task_id TEXT PRIMARY KEY, owner_instance TEXT NOT NULL,
            request_id TEXT NOT NULL, canonical BLOB NOT NULL, payload TEXT NOT NULL,
            UNIQUE(owner_instance, request_id));
            CREATE UNIQUE INDEX IF NOT EXISTS native_live_conversation
            ON native_delegations(json_extract(payload,'$.session_resume.root_task_id'))
            WHERE json_extract(payload,'$.session_resume.root_task_id') IS NOT NULL AND
                (coalesce(json_extract(payload,'$.cleanup_done'),0)=0 OR json_extract(payload,'$.state') NOT IN ('failed','cancelled','result_available'));
            CREATE UNIQUE INDEX IF NOT EXISTS native_delegations_mission ON native_delegations(json_extract(payload,'$.mission'));
            CREATE UNIQUE INDEX IF NOT EXISTS native_delegations_owner_request ON native_delegations(json_extract(payload,'$.owner'),request_id);
            CREATE INDEX IF NOT EXISTS native_delegations_failed_agent ON native_delegations(json_extract(payload,'$.owner'),json_extract(payload,'$.state'));
            CREATE TABLE IF NOT EXISTS native_delegation_grants (
            owner_instance TEXT PRIMARY KEY, cwd TEXT NOT NULL, posture TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS native_delegation_revocations (agent_id TEXT PRIMARY KEY);
            CREATE TABLE IF NOT EXISTS native_operator_mandates (
                agent TEXT PRIMARY KEY, instance TEXT NOT NULL UNIQUE,
                project TEXT NOT NULL, mandate TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS native_operator_hosts (
                host TEXT PRIMARY KEY, decision TEXT NOT NULL);
            CREATE TRIGGER IF NOT EXISTS clear_mandate_on_grant_update AFTER UPDATE ON native_delegation_grants
            BEGIN DELETE FROM native_operator_mandates WHERE instance=OLD.owner_instance; END;
            CREATE TRIGGER IF NOT EXISTS clear_mandate_on_grant_delete AFTER DELETE ON native_delegation_grants
            BEGIN DELETE FROM native_operator_mandates WHERE instance=OLD.owner_instance; END;
            CREATE TABLE IF NOT EXISTS native_delegation_refusals (
            owner TEXT NOT NULL, request_id TEXT NOT NULL, canonical BLOB NOT NULL,
            code TEXT NOT NULL, refused_at INTEGER NOT NULL, PRIMARY KEY(owner, request_id));
            CREATE TABLE IF NOT EXISTS native_delegation_past_missions (
            mission TEXT PRIMARY KEY, task_id TEXT NOT NULL);
            CREATE INDEX IF NOT EXISTS native_delegation_past_missions_task
            ON native_delegation_past_missions(task_id);
CREATE TABLE IF NOT EXISTS native_child_requests(
  request_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  child_instance TEXT NOT NULL,
  provider_session TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  provider_request_id TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('approval_command','approval_file','elicitation_form','user_input')),
  verdict TEXT NOT NULL CHECK (verdict IN ('parent','human','forbidden')),
  state TEXT NOT NULL CHECK (state IN ('open','answered','expired','cancelled','refused')),
  outcome TEXT,
  summary TEXT NOT NULL,
  facts_json TEXT NOT NULL,
  model_text TEXT NOT NULL,
  offered_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  deadline_at INTEGER NOT NULL,
  decision TEXT,
  answer_json TEXT,
  decided_by TEXT,
  decided_at INTEGER,
  delivery_state TEXT NOT NULL DEFAULT 'none' CHECK (delivery_state IN ('none','pending','sent','delivered','void','unknown')),
  void_reason TEXT,
  sent_at INTEGER,
  delivered_at INTEGER,
  inbox_item_id TEXT,
  inbox_settled INTEGER NOT NULL DEFAULT 0,
  UNIQUE(task_id, child_instance, provider_session, turn_id, provider_request_id));
CREATE INDEX IF NOT EXISTS native_child_requests_open ON native_child_requests(state, deadline_at);
CREATE INDEX IF NOT EXISTS native_child_requests_task ON native_child_requests(task_id, state);
CREATE INDEX IF NOT EXISTS native_child_requests_inbox ON native_child_requests(inbox_settled, state);
CREATE TABLE IF NOT EXISTS native_delegation_halt(
  id INTEGER PRIMARY KEY CHECK (id = 1),
  halted INTEGER NOT NULL CHECK (halted IN (0, 1)),
  since INTEGER,
  by_actor TEXT,
  reason TEXT,
  generation INTEGER NOT NULL
);
INSERT OR IGNORE INTO native_delegation_halt(id, halted, generation) VALUES (1, 0, 0);
CREATE TABLE IF NOT EXISTS native_delegation_halt_commands(
  command_id TEXT PRIMARY KEY,
  applied_at INTEGER NOT NULL,
  response_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS auto_admission_receipts(
  owner TEXT NOT NULL,
  request_id TEXT NOT NULL,
  canonical BLOB NOT NULL CHECK (length(canonical) BETWEEN 1 AND 524288),
  metadata BLOB NOT NULL,
  metadata_version INTEGER NOT NULL DEFAULT 1 CHECK (metadata_version IN (1,2)),
  state TEXT NOT NULL CHECK (state IN ('pending','decision_started','chosen','admitted','refused')),
  coordinator_epoch INTEGER NOT NULL CHECK (coordinator_epoch >= 0),
  revision INTEGER NOT NULL CHECK (revision >= 0),
  policy_revision INTEGER NOT NULL CHECK (policy_revision > 0),
  policy_digest TEXT NOT NULL,
  candidate_id TEXT,
  delegate_canonical BLOB,
  mode TEXT CHECK (mode IS NULL OR mode IN ('explicit','automatic','fallback')),
  reason TEXT,
  task_id TEXT,
  refusal_code TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK (length(metadata) BETWEEN 1 AND CASE metadata_version WHEN 2 THEN 524288 ELSE 16384 END),
  PRIMARY KEY(owner, request_id)
);
CREATE INDEX IF NOT EXISTS auto_admission_receipts_maintenance
ON auto_admission_receipts(coordinator_epoch, state, updated_at);
CREATE INDEX IF NOT EXISTS auto_admission_receipts_task
ON auto_admission_receipts(task_id) WHERE task_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS auto_admission_receipts_refused_purge
ON auto_admission_receipts(state, task_id, updated_at, owner, request_id)
WHERE state='refused' AND task_id IS NULL;
CREATE TABLE IF NOT EXISTS native_delegation_graphs(
  graph_id TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  owner_instance TEXT NOT NULL,
  request_id TEXT NOT NULL,
  state TEXT NOT NULL,
  canonical BLOB NOT NULL,
  payload TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS native_delegation_graphs_owner_request
ON native_delegation_graphs(owner, request_id);
CREATE INDEX IF NOT EXISTS native_delegation_graphs_state
ON native_delegation_graphs(state, updated_at);
CREATE INDEX IF NOT EXISTS native_graph_pending
ON native_delegation_graphs(created_at, graph_id)
WHERE state='running' OR CASE WHEN json_valid(payload) THEN json_extract(payload,'$.notice_sent')=0 ELSE 1 END;
CREATE TABLE IF NOT EXISTS native_delegation_graph_tasks(
  task_id TEXT PRIMARY KEY,
  graph_id TEXT NOT NULL,
  step_id TEXT NOT NULL,
  suppress_notice INTEGER NOT NULL DEFAULT 1
);
")?;
        migrate_auto_admission_receipts_168(&tx)?;
        {
            let mut has_build_col = false;
            let mut stmt = tx.prepare("PRAGMA table_info(native_delegations)")?;
            let cols = stmt.query_map([], |row| row.get::<_, String>(1))?;
            for col in cols {
                if col? == "bridget_build_id" {
                    has_build_col = true;
                }
            }
            drop(stmt);
            if !has_build_col {
                tx.execute(
                    "ALTER TABLE native_delegations ADD COLUMN bridget_build_id TEXT NOT NULL DEFAULT ''",
                    [],
                )?;
            }
            tx.execute(
                "CREATE INDEX IF NOT EXISTS idx_native_delegations_build ON native_delegations(bridget_build_id)",
                [],
            )?;
        }
        crate::convergence_metrics::ensure_schema(&tx)?;
        crate::advisors::ensure_schema(&tx)?;
        // Note facultative du parent sur une mission rendue ; la dernière note gagne.
        tx.execute_batch(
            "CREATE TABLE IF NOT EXISTS mission_quality_notes(
                task_id TEXT PRIMARY KEY,
                owner TEXT NOT NULL,
                quality TEXT NOT NULL CHECK(quality IN ('bon','moyen','mauvais')),
                reason TEXT,
                noted_at INTEGER NOT NULL)",
        )?;
        const LEGACY_INDEX: &str = "CREATE INDEX native_delegations_state ON native_delegations(json_extract(payload,'$.state'))";
        const CURRENT_INDEX: &str = "CREATE INDEX native_delegations_state ON native_delegations(json_extract(payload,'$.state'),coalesce(json_extract(payload,'$.guarded'),0),coalesce(json_extract(payload,'$.cleanup_done'),0),owner_instance)";
        let existing: Option<String> = tx.query_row(
            "SELECT sql FROM sqlite_master WHERE type='index' AND name='native_delegations_state'",
            [],
            |row| row.get(0),
        ).optional()?;
        // Migration froide O(n log n) : un seul index existant est reconstruit.
        match existing {
            None => tx.execute_batch(CURRENT_INDEX)?,
            Some(sql) if sql.trim() == CURRENT_INDEX => {}
            Some(sql) if sql.trim() == LEGACY_INDEX => {
                tx.execute_batch("DROP INDEX native_delegations_state")?;
                tx.execute_batch(CURRENT_INDEX)?;
            }
            Some(_) => return Err(rusqlite::Error::InvalidQuery),
        }
        // Index partiels pour éviter le scan complet JSON de native_delegations
        // à chaque tick 1 s (pending() + failed_for_owners()) sous Mutex<DaemonState>.
        tx.execute_batch(&format!(
            "CREATE INDEX IF NOT EXISTS native_delegations_pending \
             ON native_delegations(task_id) WHERE {PENDING_DELEGATIONS_WHERE}; \
             CREATE INDEX IF NOT EXISTS native_delegations_failed_unsent \
             ON native_delegations(json_extract(payload,'$.owner'), task_id) \
             WHERE json_extract(payload,'$.state')='failed' \
               AND coalesce(json_extract(payload,'$.failure_sent'),0)=0 \
               AND coalesce(json_extract(payload,'$.cleanup_done'),0)=1;"
        ))?;
        tx.commit()?;
        let (notify, receiver) = std::sync::mpsc::sync_channel(1);
        let store = Self {
            graph_cycle_at: Default::default(),
            unreadable_graphs: Default::default(),
            conn,
            changes: std::cell::RefCell::new(std::collections::BTreeMap::new()),
            notify,
            receiver: std::cell::RefCell::new(Some(receiver)),
            wait_epoch: WaitEpoch::default(),
            boot_nonce: uuid::Uuid::new_v4().simple().to_string()[..8].to_string(),
            watermark_cache: std::cell::RefCell::new(None),
        };
        store.initialize_lineage()?;
        Ok(store)
    }

    /// O(1), lecture de l'unique ligne ; aucun effet sur pause, tâches ou réveils.
    pub fn delegation_halt(
        &self,
    ) -> Result<HaltState, bridget_transport::protocol::DelegationControlRefusal> {
        use bridget_transport::protocol::DelegationControlRefusal as E;
        self.conn.query_row(
            "SELECT halted,since,by_actor,reason,generation FROM native_delegation_halt WHERE id=1",
            [], |row| Ok(HaltState { halted:row.get(0)?, since:row.get(1)?, by:row.get(2)?,
                reason:row.get(3)?, generation:row.get(4)? }),
        ).map_err(|_| E::StoreUnavailable)
    }

    /// O(r log r+B), r<=257 reçus, B<=512 caractères ; transaction immédiate.
    /// L'appelant est déjà autorisé. `cancelled` est le nombre d'arbres ciblés
    /// pour annulation à cet instant ; le callback ne s'évalue qu'après absence
    /// du reçu, sous cette transaction et le verrou d'état tenu par l'appelant.
    /// Aucun parcours d'annulation ici. Un rejeu ne modifie jamais le reçu ni l'état.
    pub fn set_delegation_halt(
        &self,
        command_id: &str,
        halted: bool,
        actor: &str,
        reason: Option<&str>,
        cancelled: impl FnOnce() -> Result<u32, bridget_transport::protocol::DelegationControlRefusal>,
        now: i64,
    ) -> Result<serde_json::Value, bridget_transport::protocol::DelegationControlRefusal> {
        use bridget_transport::protocol::DelegationControlRefusal as E;
        let tx = rusqlite::Transaction::new_unchecked(
            &self.conn,
            rusqlite::TransactionBehavior::Immediate,
        )
        .map_err(|_| E::StoreUnavailable)?;
        let saved: Option<String> = tx
            .query_row(
                "SELECT response_json FROM native_delegation_halt_commands WHERE command_id=?1",
                [command_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(|_| E::StoreUnavailable)?;
        if let Some(saved) = saved {
            // Décodage typé : un reçu malformé ne devient jamais une mutation neuve.
            let mut response: bridget_transport::protocol::DaemonToWrapper =
                serde_json::from_str(&saved).map_err(|_| E::StoreUnavailable)?;
            let bridget_transport::protocol::DaemonToWrapper::DelegationHaltState {
                replayed, ..
            } = &mut response
            else {
                return Err(E::StoreUnavailable);
            };
            *replayed = true;
            let response = serde_json::to_value(response).map_err(|_| E::StoreUnavailable)?;
            tx.commit().map_err(|_| E::StoreUnavailable)?;
            return Ok(response);
        }
        // Même convention que la pause087 : un booléen inchangé conserve auteur/date/motif.
        let mut state = self.delegation_halt()?;
        let cancelled = cancelled()?;
        if state.halted != halted {
            state.halted = halted;
            state.generation = state.generation.checked_add(1).ok_or(E::StoreUnavailable)?;
            state.since = halted.then_some(now);
            state.by = halted.then(|| actor.to_owned());
            state.reason = if halted {
                reason.map(|text| {
                    text.chars()
                        .take(crate::referent_control::MAX_REASON_CHARS)
                        .collect()
                })
            } else {
                None
            };
            tx.execute("UPDATE native_delegation_halt SET halted=?1,since=?2,by_actor=?3,reason=?4,generation=?5 WHERE id=1",
                params![state.halted,state.since,state.by,state.reason,state.generation])
                .map_err(|_| E::StoreUnavailable)?;
        }
        let response = bridget_transport::protocol::DaemonToWrapper::DelegationHaltState {
            halted: state.halted,
            since: state.since,
            by: state.by,
            reason: state.reason,
            generation: state.generation,
            cancelled,
            replayed: false,
        };
        let response = serde_json::to_value(response).map_err(|_| E::StoreUnavailable)?;
        tx.execute("INSERT INTO native_delegation_halt_commands(command_id,applied_at,response_json) VALUES(?1,?2,?3)",
            params![command_id,now,response.to_string()]).map_err(|_| E::StoreUnavailable)?;
        // Plus anciens d'abord ; rowid départage les commandes d'une même seconde.
        tx.execute("DELETE FROM native_delegation_halt_commands WHERE command_id IN (
            SELECT command_id FROM native_delegation_halt_commands ORDER BY applied_at DESC,rowid DESC LIMIT -1 OFFSET 256)",
            []).map_err(|_| E::StoreUnavailable)?;
        tx.commit().map_err(|_| E::StoreUnavailable)?;
        Ok(response)
    }

    /// Complexité : O(n log n) - n = tâches conservées, borné à4096.
    /// Le décodage déjà fourni par tasks() ajoute O(B), B octets des payloads.
    /// Projection globale en lecture seule ; aucun corps de mission/résultat/cwd.
    pub fn overview_page(
        &self,
        state_filter: &str,
        limit: u32,
    ) -> Result<serde_json::Value, bridget_transport::protocol::DelegationControlRefusal> {
        use bridget_transport::protocol::DelegationControlRefusal as E;
        if !matches!(state_filter, "active" | "all") || !(1..=100).contains(&limit) {
            return Err(E::InvalidRequest);
        }
        let mut tasks = self.tasks().map_err(|_| E::StoreUnavailable)?;
        let total_active = tasks.iter().filter(|task| task.holds_slot()).count() as u32;
        if state_filter == "active" {
            tasks.retain(Task::holds_slot);
        }
        tasks.sort_by(|a, b| {
            b.created_at
                .cmp(&a.created_at)
                .then_with(|| b.task_id.cmp(&a.task_id))
        });
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_err(|_| E::StoreUnavailable)?
            .as_secs()
            .min(i64::MAX as u64) as i64;
        let items = tasks
            .into_iter()
            .take(limit as usize)
            .map(|task| task.overview_row(now))
            .collect();
        // Tous les champs d'arrêt viennent de cette seule lecture, jamais de fragments distincts.
        let halt = self.delegation_halt()?;
        serde_json::to_value(
            bridget_transport::protocol::DaemonToWrapper::DelegationOverview {
                halted: halt.halted,
                since: halt.since,
                by: halt.by,
                reason: halt.reason,
                items,
                total_active,
            },
        )
        .map_err(|_| E::StoreUnavailable)
    }

    /// O(log n+B). Les deux clés uniques et l'empreinte sont contrôlées dans
    /// une transaction immédiate ; un conflit ne modifie jamais la ligne.
    pub fn insert_child_request(&self, request: &ChildRequest) -> Result<ChildRequest, String> {
        let provider_id: bridget_transport::protocol::ChildProviderRequestId =
            serde_json::from_str(&request.provider_request_id).map_err(|e| e.to_string())?;
        let provider_id = serde_json::to_string(&provider_id).map_err(|e| e.to_string())?;
        let tx = rusqlite::Transaction::new_unchecked(
            &self.conn,
            rusqlite::TransactionBehavior::Immediate,
        )
        .map_err(|e| e.to_string())?;
        tx.execute(
            "INSERT INTO native_child_requests (request_id, task_id, child_instance, provider_session, turn_id, provider_request_id, content_hash, kind, verdict, state, outcome, summary, facts_json, model_text, offered_json, created_at, deadline_at, decision, answer_json, decided_by, decided_at, delivery_state, void_reason, sent_at, delivered_at, inbox_item_id, inbox_settled) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25, ?26, ?27) ON CONFLICT DO NOTHING",
            params![request.request_id, request.task_id, request.child_instance, request.provider_session, request.turn_id, provider_id, request.content_hash, request.kind, request.verdict, request.state, request.outcome, request.summary, request.facts_json, request.model_text, request.offered_json, request.created_at, request.deadline_at, request.decision, request.answer_json, request.decided_by, request.decided_at, request.delivery_state, request.void_reason, request.sent_at, request.delivered_at, request.inbox_item_id, request.inbox_settled],
        ).map_err(|e| e.to_string())?;
        let existing = tx.query_row(
            "SELECT * FROM native_child_requests WHERE task_id=?1 AND child_instance=?2 AND provider_session=?3 AND turn_id=?4 AND provider_request_id=?5",
            params![request.task_id, request.child_instance, request.provider_session, request.turn_id, provider_id],
            ChildRequest::from_row,
        ).optional().map_err(|e| e.to_string())?.ok_or("request_conflict")?;
        if existing.content_hash != request.content_hash {
            return Err("request_conflict".into());
        }
        tx.commit().map_err(|e| e.to_string())?;
        Ok(existing)
    }

    /// O(log n+B), lecture par clé primaire.
    pub fn get_child_request(&self, request_id: &str) -> Result<Option<ChildRequest>, String> {
        self.conn
            .query_row(
                "SELECT * FROM native_child_requests WHERE request_id=?1",
                [request_id],
                ChildRequest::from_row,
            )
            .optional()
            .map_err(|e| e.to_string())
    }

    /// O(log n+k+B), index task/state ; k<=32 selon l'admission155.
    pub(crate) fn child_requests_for_task(
        &self,
        task_id: &str,
    ) -> Result<Vec<ChildRequest>, String> {
        let mut statement=self.conn.prepare("SELECT * FROM native_child_requests WHERE task_id=?1 ORDER BY created_at,request_id LIMIT 32").map_err(|e|e.to_string())?;
        statement
            .query_map([task_id], ChildRequest::from_row)
            .map_err(|e| e.to_string())?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(|e| e.to_string())
    }

    /// O(n+B), parcours de l'index state/deadline existant, au plus512 lignes.
    /// Une remise void ne prouve pas Closed ; les clôtures confirmées sont exclues.
    pub(crate) fn child_request_followups(&self) -> Result<Vec<ChildRequest>, String> {
        let mut statement=self.conn.prepare("SELECT * FROM native_child_requests INDEXED BY native_child_requests_open WHERE state='open' OR delivery_state IN ('pending','sent') OR (delivery_state IN ('none','void') AND coalesce(void_reason,'')!='closed_before_apply') ORDER BY deadline_at,request_id LIMIT 512").map_err(|e|e.to_string())?;
        statement
            .query_map([], ChildRequest::from_row)
            .map_err(|e| e.to_string())?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(|e| e.to_string())
    }

    /// O(u+B), u lignes non soldées de l'index existant, sortie<=512 lignes.
    /// Les décisions humaines sont lues par leur item exact, sans relever la boîte.
    pub(crate) fn child_inbox_followups(&self) -> Result<Vec<ChildRequest>, String> {
        let mut statement=self.conn.prepare("SELECT * FROM native_child_requests INDEXED BY native_child_requests_inbox WHERE inbox_settled=0 AND inbox_item_id IS NOT NULL ORDER BY state LIMIT 512").map_err(|e|e.to_string())?;
        statement
            .query_map([], ChildRequest::from_row)
            .map_err(|e| e.to_string())?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(|e| e.to_string())
    }

    /// O(log n), CAS : un lien déjà publié ne peut pas être remplacé.
    pub(crate) fn link_child_inbox(&self, request_id: &str, item_id: &str) -> Result<bool, String> {
        self.conn.execute("UPDATE native_child_requests SET inbox_item_id=?2 WHERE request_id=?1 AND inbox_item_id IS NULL",params![request_id,item_id])
            .map(|count|count==1).map_err(|e|e.to_string())
    }

    /// O(log n), après règlement exact de l'item ; ne touche aucune décision.
    pub(crate) fn mark_child_inbox_settled(&self, request_id: &str) -> Result<bool, String> {
        self.conn.execute("UPDATE native_child_requests SET inbox_settled=1 WHERE request_id=?1 AND inbox_item_id IS NOT NULL AND inbox_settled=0",[request_id]).map(|count|count==1).map_err(|e|e.to_string())
    }

    /// O(log n), trace de fermeture demandée ; aucune décision historique changée.
    pub(crate) fn mark_child_closing(&self, request_id: &str, reason: &str) -> Result<(), String> {
        self.conn.execute("UPDATE native_child_requests SET void_reason=coalesce(void_reason,?2) WHERE request_id=?1 AND delivery_state NOT IN ('delivered','unknown') AND coalesce(void_reason,'')!='closed_before_apply'",params![request_id,reason])
            .map(|_|()).map_err(|e|e.to_string())
    }

    /// O(log n+B). Preuve : Closed reçu, OU arrêt OS149/152 attesté AVANT
    /// premier envoi (sent_at=None), via settle_after_stop ; aucune trame inventée.
    /// La décision et l'issue terminales sont conservées.
    pub(crate) fn confirm_child_closed(
        &self,
        request_id: &str,
        applied: bool,
        now: i64,
    ) -> Result<bool, String> {
        self.conn.execute("UPDATE native_child_requests SET delivery_state=CASE WHEN ?2 THEN 'delivered' ELSE 'void' END,void_reason=CASE WHEN ?2 THEN void_reason ELSE 'closed_before_apply' END,delivered_at=CASE WHEN ?2 THEN ?3 ELSE delivered_at END,state=CASE WHEN state='open' THEN 'cancelled' ELSE state END,outcome=CASE WHEN state='open' THEN 'cancelled' ELSE outcome END,decided_by=CASE WHEN state='open' THEN 'system' ELSE decided_by END,decided_at=CASE WHEN state='open' THEN ?3 ELSE decided_at END WHERE request_id=?1 AND delivery_state NOT IN ('delivered','unknown') AND coalesce(void_reason,'')!='closed_before_apply'",params![request_id,applied,now])
            .map(|count|count==1).map_err(|e|e.to_string())
    }

    /// O(log n+k), k<=32 ; provider ET item humain soldés avant cleanup_done.
    pub(crate) fn child_closure_pending(&self, task_id: &str) -> Result<bool, String> {
        self.conn.query_row("SELECT EXISTS(SELECT 1 FROM native_child_requests WHERE task_id=?1 AND ((delivery_state NOT IN ('delivered','unknown') AND coalesce(void_reason,'')!='closed_before_apply') OR (inbox_item_id IS NOT NULL AND inbox_settled=0)))",[task_id],|row|row.get(0)).map_err(|e|e.to_string())
    }

    /// O(log n+k log k+B), k lignes ouvertes de la tâche (borne métier : 4).
    pub fn open_child_requests(&self, task_id: &str) -> Result<Vec<ChildRequest>, String> {
        let mut stmt = self.conn.prepare("SELECT * FROM native_child_requests WHERE task_id=?1 AND state='open' ORDER BY created_at,request_id")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([task_id], ChildRequest::from_row)
            .map_err(|e| e.to_string())?;
        rows.collect::<rusqlite::Result<Vec<_>>>()
            .map_err(|e| e.to_string())
    }

    /// O(log n+k+B), index state/deadline ; au plus 512 lignes par lecture.
    #[cfg(test)]
    pub fn due_child_requests(&self, now: i64) -> Result<Vec<ChildRequest>, String> {
        let mut stmt = self.conn.prepare("SELECT * FROM native_child_requests WHERE state='open' AND deadline_at<=?1 ORDER BY deadline_at LIMIT 512")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([now], ChildRequest::from_row)
            .map_err(|e| e.to_string())?;
        rows.collect::<rusqlite::Result<Vec<_>>>()
            .map_err(|e| e.to_string())
    }

    /// O(log n+k), index task/state. Retour : (ouvertes, total).
    pub fn child_request_counts(&self, task_id: &str) -> Result<(usize, usize), String> {
        self.conn.query_row("SELECT coalesce(sum(state='open'),0),count(*) FROM native_child_requests WHERE task_id=?1", [task_id],
            |row| Ok((row.get(0)?, row.get(1)?))).map_err(|e| e.to_string())
    }

    /// O(log n+B). CAS de décision distinct du claim de remise ; false ne
    /// donne aucun droit d'envoi. Les validations métier appartiennent à l'appelant.
    pub fn decide_child_request(
        &self,
        request_id: &str,
        decision: &str,
        answer_json: Option<&str>,
        decided_by: &str,
        outcome: &str,
        now: i64,
    ) -> Result<bool, String> {
        if !matches!(decision, "accept" | "decline" | "cancel") {
            return Err("decision_not_offered".into());
        }
        self.conn.execute("UPDATE native_child_requests SET state='answered',outcome=?2,decision=?3,answer_json=?4,decided_by=?5,decided_at=?6,delivery_state='pending' WHERE request_id=?1 AND state='open' AND deadline_at>?6 AND delivery_state='none'",
            params![request_id,outcome,decision,answer_json,decided_by,now]).map(|count| count == 1).map_err(|e| e.to_string())
    }

    /// O(log n+B), clôture unique : aucun état terminal ne peut être réécrit.
    pub fn close_child_request(
        &self,
        request_id: &str,
        state: &str,
        outcome: &str,
        now: i64,
    ) -> Result<bool, String> {
        if !matches!(state, "expired" | "cancelled" | "refused") {
            return Err("request_closed".into());
        }
        self.conn.execute("UPDATE native_child_requests SET state=?2,outcome=?3,decided_by='system',decided_at=?4 WHERE request_id=?1 AND state='open'",
            params![request_id,state,outcome,now]).map(|count| count == 1).map_err(|e| e.to_string())
    }

    /// O(log n). À appeler APRÈS revalidation FR027 sous le verrou métier.
    /// sent_at est committé avant toute trame ; false interdit l'envoi.
    pub fn claim_child_request(&self, request_id: &str, now: i64) -> Result<bool, String> {
        self.conn.execute("UPDATE native_child_requests SET delivery_state='sent',sent_at=?2 WHERE request_id=?1 AND state='answered' AND delivery_state='pending' AND deadline_at>?2",
            params![request_id,now]).map(|count| count == 1).map_err(|e| e.to_string())
    }

    /// O(log n+B). Une invalidation ne réactive jamais un accord déjà envoyé.
    pub fn void_pending_child_request(
        &self,
        request_id: &str,
        reason: &str,
    ) -> Result<bool, String> {
        self.conn.execute("UPDATE native_child_requests SET delivery_state='void',void_reason=?2 WHERE request_id=?1 AND delivery_state='pending'",
            params![request_id,reason]).map(|count| count == 1).map_err(|e| e.to_string())
    }

    /// O(log n+B). Seule une remise sent peut être réglée ; les décisions
    /// historiques restent intactes, y compris si leur application est inconnue.
    pub fn settle_sent_child_request(
        &self,
        request_id: &str,
        delivery: &str,
        reason: Option<&str>,
        now: i64,
    ) -> Result<bool, String> {
        if !matches!(delivery, "delivered" | "void" | "unknown") {
            return Err("request_closed".into());
        }
        self.conn.execute("UPDATE native_child_requests SET delivery_state=?2,void_reason=?3,delivered_at=CASE WHEN ?2='delivered' THEN ?4 ELSE delivered_at END,outcome=CASE WHEN ?2='unknown' THEN 'cancelled_outcome_unknown' ELSE outcome END WHERE request_id=?1 AND delivery_state='sent'",
            params![request_id,delivery,reason,now]).map(|count| count == 1).map_err(|e| e.to_string())
    }

    pub fn wait_epoch(&self) -> WaitEpoch {
        self.wait_epoch.clone()
    }

    #[cfg(test)]
    pub fn test_connection(&self) -> &Connection {
        &self.conn
    }

    #[cfg(test)]
    pub fn by_request(
        &self,
        owner: &str,
        request_id: &str,
        canonical: &[u8],
    ) -> Result<Option<Task>, String> {
        let row: Option<(Vec<u8>, String)> = self.conn.query_row(
            "SELECT canonical,payload FROM native_delegations WHERE owner_instance=?1 AND request_id=?2",
            params![owner, request_id], |row| Ok((row.get(0)?, row.get(1)?)))
            .optional().map_err(|error| error.to_string())?;
        match row {
            Some((saved, payload)) if saved == canonical => serde_json::from_str(&payload)
                .map(Some)
                .map_err(|error| error.to_string()),
            Some(_) => Err("envelope_mismatch".into()),
            None => Ok(None),
        }
    }

    pub fn by_agent_request(
        &self,
        owner: &str,
        request_id: &str,
        canonical: &[u8],
    ) -> Result<Option<Task>, String> {
        let row: Option<(Vec<u8>,String)>=self.conn.query_row("SELECT canonical,payload FROM native_delegations WHERE json_extract(payload,'$.owner')=?1 AND request_id=?2",params![owner,request_id],|row|Ok((row.get(0)?,row.get(1)?))).optional().map_err(|error|error.to_string())?;
        match row {
            Some((saved, payload)) if saved == canonical => serde_json::from_str(&payload)
                .map(Some)
                .map_err(|error| error.to_string()),
            Some(_) => Err("envelope_mismatch".into()),
            None if self.tombstoned(owner, request_id)? => Err("request_expired".into()),
            None => {
                let receipt: Option<(Vec<u8>, String)> = self
                    .conn
                    .query_row(
                        "SELECT canonical,code FROM native_delegation_refusals WHERE owner=?1 AND request_id=?2",
                        params![owner, request_id],
                        |row| Ok((row.get(0)?, row.get(1)?)),
                    )
                    .optional()
                    .map_err(|error| error.to_string())?;
                match receipt {
                    Some((saved, code)) if saved == canonical => Err(code),
                    Some(_) => Err("envelope_mismatch".into()),
                    None => Ok(None),
                }
            }
        }
    }

    pub(crate) fn auto_admission_receipt(
        &self,
        owner: &str,
        request_id: &str,
    ) -> Result<Option<AutoAdmissionReceipt>, String> {
        let receipt = self
            .conn
            .query_row(
                "SELECT owner,request_id,canonical,metadata,metadata_version,state,coordinator_epoch,revision,policy_revision,policy_digest,candidate_id,delegate_canonical,mode,reason,task_id,refusal_code,created_at,updated_at FROM auto_admission_receipts WHERE owner=?1 AND request_id=?2",
                params![owner, request_id],
                AutoAdmissionReceipt::from_row,
            )
            .optional()
            .map_err(|error| error.to_string())?;
        if receipt.is_none() && self.tombstoned(owner, request_id)? {
            return Err("request_expired".into());
        }
        Ok(receipt)
    }

    /// Lot borné pour l'entretien post-réconciliation. Les transitions CAS
    /// existantes restent les seules autorisées à modifier chaque reçu.
    pub(crate) fn auto_admission_receipts_before_epoch(
        &self,
        current_epoch: i64,
        limit: usize,
    ) -> Result<Vec<AutoAdmissionReceipt>, String> {
        if current_epoch < 0 || !(1..=128).contains(&limit) {
            return Err("auto_admission_invalid".into());
        }
        self.conn
            .prepare(
                "SELECT owner,request_id,canonical,metadata,metadata_version,state,coordinator_epoch,revision,policy_revision,policy_digest,candidate_id,delegate_canonical,mode,reason,task_id,refusal_code,created_at,updated_at
                 FROM auto_admission_receipts
                 WHERE coordinator_epoch<?1
                   AND state IN ('pending','decision_started','chosen')
                 ORDER BY coordinator_epoch,updated_at,owner,request_id
                 LIMIT ?2",
            )
            .map_err(|error| error.to_string())?
            .query_map(params![current_epoch, limit as i64], AutoAdmissionReceipt::from_row)
            .map_err(|error| error.to_string())?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(|error| error.to_string())
    }

    /// Alloue l'époque du coordinateur au démarrage. La lecture prend le
    /// verrou d'écriture SQLite pour ne jamais régresser devant un reçu auto
    /// concurrent ; l'époque zéro reste réservée aux données antérieures.
    pub(crate) fn next_auto_coordinator_epoch(&self) -> Result<i64, String> {
        let tx = Transaction::new_unchecked(&self.conn, rusqlite::TransactionBehavior::Immediate)
            .map_err(|error| error.to_string())?;
        let latest: Option<i64> = tx
            .query_row(
                "SELECT max(coordinator_epoch) FROM auto_admission_receipts",
                [],
                |row| row.get(0),
            )
            .map_err(|error| error.to_string())?;
        let epoch = latest
            .unwrap_or(0)
            .checked_add(1)
            .filter(|epoch| *epoch > 0)
            .ok_or("auto_admission_invalid")?;
        tx.commit().map_err(|error| error.to_string())?;
        Ok(epoch)
    }

    /// Sous pression, libère juste les clés sûres nécessaires à repasser sous
    /// `bound` : d'abord les reçus `admitted` orphelins dont la tâche a déjà été
    /// purgée, puis les refus auto terminaux sans tâche.
    pub(crate) fn purge_auto_refusals_under_pressure(
        &self,
        now: i64,
        bound: usize,
    ) -> Result<usize, String> {
        if bound == 0 {
            return Err("auto_admission_invalid".into());
        }
        let tx = Transaction::new_unchecked(&self.conn, rusqlite::TransactionBehavior::Immediate)
            .map_err(|error| error.to_string())?;
        let retained = retained_admission_keys_in(&tx)?;
        let mut purged = 0;
        if retained >= bound {
            let needed = retained - bound + 1;
            purged += purge_orphan_auto_admitted_in(&tx, now, needed, false)?;
            let remaining = needed.saturating_sub(purged);
            if remaining > 0 {
                purged += purge_auto_refusals_in(&tx, now, remaining, None)?;
            }
        }
        tx.commit().map_err(|error| error.to_string())?;
        Ok(purged)
    }

    /// Purge par lot borné (<= 512) les reçus `admitted` orphelins déjà couverts
    /// par une pierre tombale (tâche déjà purgée par `delete_tree`), sans attendre
    /// la fenêtre de 14 jours.
    pub(crate) fn purge_tombstoned_orphan_auto_admitted(
        &self,
        now: i64,
        limit: usize,
    ) -> Result<usize, String> {
        if !(1..=512).contains(&limit) {
            return Err("auto_admission_invalid".into());
        }
        let tx = Transaction::new_unchecked(&self.conn, rusqlite::TransactionBehavior::Immediate)
            .map_err(|error| error.to_string())?;
        let purged = purge_orphan_auto_admitted_in(&tx, now, limit, true)?;
        tx.commit().map_err(|error| error.to_string())?;
        Ok(purged)
    }

    /// Entretien borné hors pression : le refus exact reste lisible trente
    /// jours, puis la même transition atomique le remplace par un tombstone.
    pub(crate) fn purge_expired_auto_admission_refusals(
        &self,
        now: i64,
        limit: usize,
    ) -> Result<usize, String> {
        if !(1..=128).contains(&limit) {
            return Err("auto_admission_invalid".into());
        }
        let tx = Transaction::new_unchecked(&self.conn, rusqlite::TransactionBehavior::Immediate)
            .map_err(|error| error.to_string())?;
        let purged =
            purge_auto_refusals_in(&tx, now, limit, Some(now.saturating_sub(30 * 24 * 3600)))?;
        tx.commit().map_err(|error| error.to_string())?;
        Ok(purged)
    }

    /// Purge par lot borné les admissions automatiques abandonnées (`pending`,
    /// `decision_started`, `chosen`) sans tâche associée et inactives depuis plus de 24 h.
    /// Pose une pierre tombale dans la même transaction pour rejeter tout rejeu tardif.
    pub(crate) fn purge_expired_auto_admission_abandoned(
        &self,
        now: i64,
        limit: usize,
    ) -> Result<usize, String> {
        if !(1..=128).contains(&limit) {
            return Err("auto_admission_invalid".into());
        }
        let cutoff = now.saturating_sub(24 * 3600);
        let limit_i64 = i64::try_from(limit).map_err(|_| "auto_admission_invalid")?;
        let tx = Transaction::new_unchecked(&self.conn, rusqlite::TransactionBehavior::Immediate)
            .map_err(|error| error.to_string())?;
        let keys: Vec<(String, String)> = {
            let mut statement = tx
                .prepare(
                    "SELECT receipt.owner, receipt.request_id
                     FROM auto_admission_receipts AS receipt
                     WHERE receipt.state IN ('pending', 'decision_started', 'chosen')
                       AND receipt.task_id IS NULL
                       AND receipt.updated_at < ?1
                       AND NOT EXISTS (
                           SELECT 1 FROM native_delegations AS task
                           WHERE json_extract(task.payload, '$.owner') = receipt.owner
                             AND task.request_id = receipt.request_id
                       )
                     ORDER BY receipt.updated_at, receipt.owner, receipt.request_id
                     LIMIT ?2",
                )
                .map_err(|error| error.to_string())?;
            statement
                .query_map(params![cutoff, limit_i64], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
                })
                .map_err(|error| error.to_string())?
                .collect::<rusqlite::Result<Vec<_>>>()
                .map_err(|error| error.to_string())?
        };
        for (owner, request_id) in &keys {
            tx.execute(
                "INSERT INTO native_delegation_tombstones(owner,request_id,purged_at) VALUES(?1,?2,?3)
                 ON CONFLICT(owner,request_id) DO UPDATE SET purged_at=excluded.purged_at",
                params![owner, request_id, now],
            )
            .map_err(|error| error.to_string())?;
            tx.execute(
                "DELETE FROM auto_admission_receipts
                 WHERE owner=?1 AND request_id=?2
                   AND state IN ('pending', 'decision_started', 'chosen')
                   AND task_id IS NULL",
                params![owner, request_id],
            )
            .map_err(|error| error.to_string())?;
        }
        tx.commit().map_err(|error| error.to_string())?;
        Ok(keys.len())
    }

    /// Purge par lot borné (<= 512) les anciens reçus `admitted` (> 14 jours) dont
    /// la tâche n'existe plus dans `native_delegations`.
    pub(crate) fn purge_expired_auto_admission_admitted(
        &self,
        now: i64,
        limit: usize,
    ) -> Result<usize, String> {
        if !(1..=512).contains(&limit) {
            return Err("auto_admission_invalid".into());
        }
        let cutoff = now.saturating_sub(14 * 24 * 3600);
        let limit_i64 = i64::try_from(limit).map_err(|_| "auto_admission_invalid")?;
        let tx = Transaction::new_unchecked(&self.conn, rusqlite::TransactionBehavior::Immediate)
            .map_err(|error| error.to_string())?;
        let keys: Vec<(String, String)> = {
            let mut statement = tx
                .prepare(
                    "SELECT receipt.owner, receipt.request_id
                     FROM auto_admission_receipts AS receipt
                     WHERE receipt.state = 'admitted'
                       AND receipt.updated_at < ?1
                       AND (
                           receipt.task_id IS NULL
                           OR NOT EXISTS (
                               SELECT 1 FROM native_delegations AS task
                               WHERE task.task_id = receipt.task_id
                           )
                       )
                       AND NOT EXISTS (
                           SELECT 1 FROM native_delegations AS task
                           WHERE json_extract(task.payload, '$.owner') = receipt.owner
                             AND task.request_id = receipt.request_id
                       )
                     ORDER BY receipt.updated_at, receipt.owner, receipt.request_id
                     LIMIT ?2",
                )
                .map_err(|error| error.to_string())?;
            statement
                .query_map(params![cutoff, limit_i64], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
                })
                .map_err(|error| error.to_string())?
                .collect::<rusqlite::Result<Vec<_>>>()
                .map_err(|error| error.to_string())?
        };
        for (owner, request_id) in &keys {
            tx.execute(
                "DELETE FROM auto_admission_receipts
                 WHERE owner=?1 AND request_id=?2 AND state='admitted'",
                params![owner, request_id],
            )
            .map_err(|error| error.to_string())?;
        }
        tx.commit().map_err(|error| error.to_string())?;
        Ok(keys.len())
    }

    /// Passe du service au décideur léger avec l'unique snapshot v2 déjà
    /// préparé par le coordinateur. Le store ne construit ni politique ni
    /// métadonnée : il vérifie seulement le niveau déclaré et le CAS complet.
    pub(crate) fn advance_auto_admission_decision_level(
        &self,
        receipt: &AutoAdmissionReceipt,
        expected_epoch: i64,
        expected_revision: i64,
        expected_level: AutoAdmissionDecisionLevel,
        next_metadata: Vec<u8>,
        now: i64,
    ) -> Result<AutoAdmissionReceipt, String> {
        let tx = Transaction::new_unchecked(&self.conn, rusqlite::TransactionBehavior::Immediate)
            .map_err(|error| error.to_string())?;
        let mut current = auto_admission_receipt_in(&tx, &receipt.owner, &receipt.request_id)?
            .ok_or("auto_admission_missing")?;
        if current.canonical != receipt.canonical {
            return Err("envelope_mismatch".into());
        }
        if expected_level != AutoAdmissionDecisionLevel::DecisionService
            || current.coordinator_epoch != expected_epoch
            || current.revision != expected_revision
            || current.state != AutoAdmissionState::DecisionStarted
            || receipt_decision_level(&current)? != expected_level
        {
            return Err("admission_pending".into());
        }
        current.metadata = next_metadata;
        current.revision = current
            .revision
            .checked_add(1)
            .ok_or("auto_admission_invalid")?;
        current.updated_at = now.max(current.created_at);
        current.validate()?;
        if receipt_decision_level(&current)? != AutoAdmissionDecisionLevel::LightweightModel {
            return Err("auto_admission_invalid".into());
        }
        let changed = tx.execute(
            "UPDATE auto_admission_receipts SET metadata=?3,revision=?4,updated_at=?5
             WHERE owner=?1 AND request_id=?2 AND coordinator_epoch=?6 AND revision=?7 AND state='decision_started'",
            params![current.owner, current.request_id, current.metadata, current.revision,
                current.updated_at, expected_epoch, expected_revision],
        ).map_err(|error| error.to_string())?;
        if changed != 1 {
            return Err("admission_pending".into());
        }
        tx.commit().map_err(|error| error.to_string())?;
        Ok(current)
    }

    /// Démarre un niveau v2 sous époque/révision explicites. La méthode163
    /// ci-dessous reste l'adaptateur des reçus v1 et ne peut pas ouvrir v2.
    pub(crate) fn start_auto_decision_level(
        &self,
        receipt: &AutoAdmissionReceipt,
        expected_epoch: i64,
        expected_revision: i64,
        level: AutoAdmissionDecisionLevel,
        now: i64,
    ) -> Result<AutoAdmissionReceipt, String> {
        let tx = Transaction::new_unchecked(&self.conn, rusqlite::TransactionBehavior::Immediate)
            .map_err(|error| error.to_string())?;
        let mut current = auto_admission_receipt_in(&tx, &receipt.owner, &receipt.request_id)?
            .ok_or("auto_admission_missing")?;
        if current.canonical != receipt.canonical {
            return Err("envelope_mismatch".into());
        }
        if current.coordinator_epoch != expected_epoch
            || current.revision != expected_revision
            || current.state != AutoAdmissionState::Pending
            || receipt_decision_level(&current)? != level
        {
            return Err("admission_pending".into());
        }
        current.state = AutoAdmissionState::DecisionStarted;
        current.revision = current
            .revision
            .checked_add(1)
            .ok_or("auto_admission_invalid")?;
        current.updated_at = now.max(current.created_at);
        current.validate()?;
        let changed = tx.execute(
            "UPDATE auto_admission_receipts SET state='decision_started',revision=?3,updated_at=?4
             WHERE owner=?1 AND request_id=?2 AND coordinator_epoch=?5 AND revision=?6 AND state='pending'",
            params![current.owner, current.request_id, current.revision, current.updated_at,
                expected_epoch, expected_revision],
        ).map_err(|error| error.to_string())?;
        if changed != 1 {
            return Err("admission_pending".into());
        }
        tx.commit().map_err(|error| error.to_string())?;
        Ok(current)
    }

    /// Persiste l'unique choix autorisé avant le puits native. Le CAS par
    /// révision interdit qu'une réponse tardive remplace un état repris.
    pub(crate) fn choose_auto_admission(
        &self,
        owner: &str,
        request_id: &str,
        canonical: &[u8],
        candidate_id: String,
        delegate_canonical: Vec<u8>,
        mode: AutoAdmissionMode,
        reason: Option<String>,
        now: i64,
    ) -> Result<AutoAdmissionReceipt, String> {
        let tx = Transaction::new_unchecked(&self.conn, rusqlite::TransactionBehavior::Immediate)
            .map_err(|error| error.to_string())?;
        let mut receipt =
            auto_admission_receipt_in(&tx, owner, request_id)?.ok_or("auto_admission_missing")?;
        if receipt.canonical != canonical {
            return Err("envelope_mismatch".into());
        }
        if receipt.metadata_version != 1 {
            return Err("auto_admission_level_unsupported".into());
        }
        if !matches!(
            receipt.state,
            AutoAdmissionState::Pending | AutoAdmissionState::DecisionStarted
        ) {
            return Err("auto_admission_already_resolved".into());
        }
        receipt.state = AutoAdmissionState::Chosen;
        receipt.candidate_id = Some(candidate_id);
        receipt.delegate_canonical = Some(delegate_canonical);
        receipt.mode = Some(mode);
        receipt.reason = reason;
        receipt.refusal_code = None;
        receipt.revision = receipt
            .revision
            .checked_add(1)
            .ok_or("auto_admission_invalid")?;
        receipt.updated_at = now.max(receipt.created_at);
        receipt.validate()?;
        let changed = tx
            .execute(
                "UPDATE auto_admission_receipts SET state=?3,revision=?4,candidate_id=?5,delegate_canonical=?6,mode=?7,reason=?8,refusal_code=NULL,updated_at=?9 WHERE owner=?1 AND request_id=?2 AND revision=?10",
                params![
                    owner,
                    request_id,
                    receipt.state.as_sql(),
                    receipt.revision,
                    receipt.candidate_id,
                    receipt.delegate_canonical,
                    receipt.mode.map(AutoAdmissionMode::as_sql),
                    receipt.reason,
                    receipt.updated_at,
                    receipt.revision - 1,
                ],
            )
            .map_err(|error| error.to_string())?;
        if changed != 1 {
            return Err("admission_pending".into());
        }
        tx.commit().map_err(|error| error.to_string())?;
        Ok(receipt)
    }

    /// Variante168 : une réponse ne peut choisir que le niveau, l'époque et
    /// la révision qu'elle a effectivement consultés. Une réponse tardive est
    /// donc `admission_pending`, jamais un refus synthétique.
    pub(crate) fn choose_auto_admission_at(
        &self,
        receipt: &AutoAdmissionReceipt,
        expected_epoch: i64,
        expected_revision: i64,
        level: AutoAdmissionDecisionLevel,
        candidate_id: String,
        delegate_canonical: Vec<u8>,
        mode: AutoAdmissionMode,
        reason: Option<String>,
        chosen_metadata: Vec<u8>,
        now: i64,
    ) -> Result<AutoAdmissionReceipt, String> {
        let tx = Transaction::new_unchecked(&self.conn, rusqlite::TransactionBehavior::Immediate)
            .map_err(|error| error.to_string())?;
        let mut current = auto_admission_receipt_in(&tx, &receipt.owner, &receipt.request_id)?
            .ok_or("auto_admission_missing")?;
        if current.canonical != receipt.canonical {
            return Err("envelope_mismatch".into());
        }
        if current.coordinator_epoch != expected_epoch
            || current.revision != expected_revision
            || current.state != AutoAdmissionState::DecisionStarted
            || receipt_decision_level(&current)? != level
        {
            return Err("admission_pending".into());
        }
        current.state = AutoAdmissionState::Chosen;
        current.candidate_id = Some(candidate_id);
        current.delegate_canonical = Some(delegate_canonical);
        current.mode = Some(mode);
        current.reason = reason;
        current.metadata = chosen_metadata;
        current.refusal_code = None;
        current.revision = current
            .revision
            .checked_add(1)
            .ok_or("auto_admission_invalid")?;
        current.updated_at = now.max(current.created_at);
        current.validate()?;
        if current.metadata_version != 2 || receipt_decision_level(&current)? != level {
            return Err("auto_admission_invalid".into());
        }
        let changed = tx
            .execute(
                "UPDATE auto_admission_receipts SET state='chosen',revision=?3,candidate_id=?4,
             delegate_canonical=?5,mode=?6,reason=?7,metadata=?8,refusal_code=NULL,updated_at=?9
             WHERE owner=?1 AND request_id=?2 AND coordinator_epoch=?10 AND revision=?11
             AND state='decision_started'",
                params![
                    current.owner,
                    current.request_id,
                    current.revision,
                    current.candidate_id,
                    current.delegate_canonical,
                    current.mode.map(AutoAdmissionMode::as_sql),
                    current.reason,
                    current.metadata,
                    current.updated_at,
                    expected_epoch,
                    expected_revision
                ],
            )
            .map_err(|error| error.to_string())?;
        if changed != 1 {
            return Err("admission_pending".into());
        }
        tx.commit().map_err(|error| error.to_string())?;
        Ok(current)
    }

    /// Marque la frontière juste avant l'appel HTTP. Une reprise ne doit pas
    /// réouvrir ce reçu ni réémettre une décision après un crash demandeur.
    pub(crate) fn start_auto_decision(
        &self,
        receipt: &AutoAdmissionReceipt,
        now: i64,
    ) -> Result<AutoAdmissionReceipt, String> {
        let tx = Transaction::new_unchecked(&self.conn, rusqlite::TransactionBehavior::Immediate)
            .map_err(|error| error.to_string())?;
        let mut current = auto_admission_receipt_in(&tx, &receipt.owner, &receipt.request_id)?
            .ok_or("auto_admission_missing")?;
        if current.canonical != receipt.canonical {
            return Err("envelope_mismatch".into());
        }
        if current.metadata_version != 1 {
            return Err("auto_admission_level_unsupported".into());
        }
        if current.state != AutoAdmissionState::Pending || current.revision != receipt.revision {
            return Err(if matches!(
                current.state,
                AutoAdmissionState::Pending | AutoAdmissionState::DecisionStarted
            ) {
                "admission_pending"
            } else {
                "auto_admission_already_resolved"
            }
            .into());
        }
        current.state = AutoAdmissionState::DecisionStarted;
        current.revision = current
            .revision
            .checked_add(1)
            .ok_or("auto_admission_invalid")?;
        current.updated_at = now.max(current.created_at);
        current.validate()?;
        let changed = tx
            .execute(
                "UPDATE auto_admission_receipts SET state='decision_started',revision=?3,updated_at=?4 WHERE owner=?1 AND request_id=?2 AND revision=?5",
                params![
                    current.owner,
                    current.request_id,
                    current.revision,
                    current.updated_at,
                    current.revision - 1,
                ],
            )
            .map_err(|error| error.to_string())?;
        if changed != 1 {
            return Err("admission_pending".into());
        }
        tx.commit().map_err(|error| error.to_string())?;
        Ok(current)
    }

    /// Le refus de puits après `chosen` reste terminal dans le reçu auto ; il
    /// n'écrit jamais dans le catalogue fermé des refus natifs.
    pub(crate) fn refuse_auto_admission(
        &self,
        receipt: &AutoAdmissionReceipt,
        code: &str,
        now: i64,
    ) -> Result<AutoAdmissionReceipt, String> {
        self.refuse_auto_admission_inner(receipt, code, None, now)
    }

    pub(crate) fn refuse_auto_admission_with_capacity(
        &self,
        receipt: &AutoAdmissionReceipt,
        proof: &crate::capacity_refusal::CapacityRefusal,
        now: i64,
    ) -> Result<AutoAdmissionReceipt, String> {
        self.refuse_auto_admission_inner(
            receipt,
            "resource_saturated",
            Some(("capacity_refusal189", proof.encoded())),
            now,
        )
    }

    pub(crate) fn refuse_auto_admission_with_pool(
        &self,
        receipt: &AutoAdmissionReceipt,
        proof: &crate::capacity_refusal::PoolSaturationDetail,
        now: i64,
    ) -> Result<AutoAdmissionReceipt, String> {
        self.refuse_auto_admission_inner(
            receipt,
            "resource_saturated",
            Some(("pool_refusal347", proof.encode())),
            now,
        )
    }

    fn refuse_auto_admission_inner(
        &self,
        receipt: &AutoAdmissionReceipt,
        code: &str,
        proof: Option<(&'static str, String)>,
        now: i64,
    ) -> Result<AutoAdmissionReceipt, String> {
        let tx = Transaction::new_unchecked(&self.conn, rusqlite::TransactionBehavior::Immediate)
            .map_err(|error| error.to_string())?;
        let mut current = auto_admission_receipt_in(&tx, &receipt.owner, &receipt.request_id)?
            .ok_or("auto_admission_missing")?;
        if current.canonical != receipt.canonical {
            return Err("envelope_mismatch".into());
        }
        if current.state == AutoAdmissionState::Refused {
            return Ok(current);
        }
        if !matches!(
            current.state,
            AutoAdmissionState::Pending
                | AutoAdmissionState::DecisionStarted
                | AutoAdmissionState::Chosen
        ) || current.revision != receipt.revision
        {
            return Err("admission_pending".into());
        }
        if let Some((field, encoded)) = proof.as_ref() {
            let mut metadata: serde_json::Value =
                serde_json::from_slice(&current.metadata).map_err(|_| "auto_admission_invalid")?;
            metadata[*field] = serde_json::json!(encoded);
            let updated = serde_json::to_vec(&metadata).map_err(|_| "auto_admission_invalid")?;
            let limit = if current.metadata_version == 2 {
                MAX_AUTO_ADMISSION_METADATA_V2_BYTES
            } else {
                MAX_AUTO_ADMISSION_METADATA_V1_BYTES
            };
            if updated.len() > limit {
                return Err("admission_diagnostic_capacity_unavailable".into());
            }
            current.metadata = updated;
        }
        current.state = AutoAdmissionState::Refused;
        current.refusal_code = Some(code.into());
        current.revision = current
            .revision
            .checked_add(1)
            .ok_or("auto_admission_invalid")?;
        current.updated_at = now.max(current.created_at);
        current.validate()?;
        let changed = tx
            .execute(
                "UPDATE auto_admission_receipts SET state='refused',revision=?3,refusal_code=?4,updated_at=?5,metadata=coalesce(?7,metadata) WHERE owner=?1 AND request_id=?2 AND revision=?6",
                params![
                    current.owner,
                    current.request_id,
                    current.revision,
                    current.refusal_code,
                    current.updated_at,
                    current.revision - 1,
                    proof.map(|_| current.metadata.as_slice()),
                ],
            )
            .map_err(|error| error.to_string())?;
        if changed != 1 {
            return Err("admission_pending".into());
        }
        tx.commit().map_err(|error| error.to_string())?;
        Ok(current)
    }

    /// La Task et son lien au reçu passent dans une seule transaction Immediate.
    /// La projection ne devient visible qu'après le commit commun.
    pub(crate) fn admit_auto_task(
        &self,
        receipt: &AutoAdmissionReceipt,
        task: &Task,
        request_id: &str,
        delegate_canonical: &[u8],
        now: i64,
    ) -> Result<(), String> {
        if task.owner != receipt.owner {
            return Err("native_owner_identity_mismatch".into());
        }
        let tx = Transaction::new_unchecked(&self.conn, rusqlite::TransactionBehavior::Immediate)
            .map_err(|error| error.to_string())?;
        let mut current = auto_admission_receipt_in(&tx, &receipt.owner, &receipt.request_id)?
            .ok_or("auto_admission_missing")?;
        if current.canonical != receipt.canonical {
            return Err("envelope_mismatch".into());
        }
        if current.state != AutoAdmissionState::Chosen
            || current.revision != receipt.revision
            || current.delegate_canonical.as_deref() != Some(delegate_canonical)
        {
            return Err("admission_pending".into());
        }
        let (stored, mutation) =
            self.insert_projected_in(&tx, task, request_id, delegate_canonical)?;
        current.state = AutoAdmissionState::Admitted;
        current.task_id = Some(stored.task_id.clone());
        current.revision = current
            .revision
            .checked_add(1)
            .ok_or("auto_admission_invalid")?;
        current.updated_at = now.max(current.created_at);
        current.validate()?;
        let changed = tx
            .execute(
                "UPDATE auto_admission_receipts SET state='admitted',revision=?3,task_id=?4,updated_at=?5 WHERE owner=?1 AND request_id=?2 AND revision=?6",
                params![
                    current.owner,
                    current.request_id,
                    current.revision,
                    current.task_id,
                    current.updated_at,
                    current.revision - 1,
                ],
            )
            .map_err(|error| error.to_string())?;
        if changed != 1 {
            return Err("admission_pending".into());
        }
        tx.commit().map_err(|error| error.to_string())?;
        self.publish_projection(stored.root_owner(), mutation);
        Ok(())
    }

    /// Écriture initiale additive, avant toute décision ou création de Task.
    /// La transaction immédiate rend le canon immuable pour les rejouements.
    #[cfg(test)]
    pub(crate) fn insert_auto_admission_receipt(
        &self,
        receipt: &AutoAdmissionReceipt,
    ) -> Result<bool, String> {
        receipt.validate()?;
        let tx = rusqlite::Transaction::new_unchecked(
            &self.conn,
            rusqlite::TransactionBehavior::Immediate,
        )
        .map_err(|error| error.to_string())?;
        let inserted = Self::insert_auto_admission_receipt_in(&tx, receipt)?;
        tx.commit().map_err(|error| error.to_string())?;
        Ok(inserted)
    }

    /// Réserve une clé auto nouvelle sous le même verrou SQLite que ses trois
    /// plafonds. Un rejeu identique est relu avant toute garde : il ne peut ni
    /// déclencher une purge ni se voir refuser par une limite devenue pleine.
    pub(crate) fn reserve_auto_admission_receipt(
        &self,
        receipt: &AutoAdmissionReceipt,
        now: i64,
    ) -> Result<bool, String> {
        receipt.validate()?;
        let tx = Transaction::new_unchecked(&self.conn, rusqlite::TransactionBehavior::Immediate)
            .map_err(|error| error.to_string())?;
        if let Some(existing) = auto_admission_receipt_in(&tx, &receipt.owner, &receipt.request_id)?
        {
            if existing.canonical == receipt.canonical {
                tx.commit().map_err(|error| error.to_string())?;
                return Ok(false);
            }
            return Err("envelope_mismatch".into());
        }
        if tombstoned_in(&tx, &receipt.owner, &receipt.request_id)? {
            return Err("request_expired".into());
        }
        if native_admission_key_reserved_in(&tx, &receipt.owner, &receipt.request_id)? {
            return Err("auto_admission_reserved".into());
        }
        let (active, owner_active, mut retained) =
            admission_counts_for_owner_in(&tx, &receipt.owner)?;
        let (per_agent_cap, fleet_cap) = crate::instance_settings::mission_caps();
        if active >= fleet_cap || owner_active >= per_agent_cap {
            return Err("task_limit".into());
        }
        if retained >= MAX_RETAINED_TASKS {
            let needed = retained - MAX_RETAINED_TASKS + 1;
            let freed_orphans = purge_orphan_auto_admitted_in(&tx, now, needed, false)?;
            let remaining = needed.saturating_sub(freed_orphans);
            if remaining > 0 {
                purge_auto_refusals_in(&tx, now, remaining, None)?;
            }
            retained = retained_admission_keys_in(&tx)?;
            if retained >= MAX_RETAINED_TASKS {
                return Err("retention_saturated".into());
            }
        }
        let inserted = Self::insert_auto_admission_receipt_in(&tx, receipt)?;
        tx.commit().map_err(|error| error.to_string())?;
        Ok(inserted)
    }

    pub(super) fn insert_auto_admission_receipt_in(
        tx: &rusqlite::Transaction<'_>,
        receipt: &AutoAdmissionReceipt,
    ) -> Result<bool, String> {
        receipt.validate()?;
        if tombstoned_in(tx, &receipt.owner, &receipt.request_id)? {
            return Err("request_expired".into());
        }
        if native_admission_key_reserved_in(tx, &receipt.owner, &receipt.request_id)? {
            return Err("auto_admission_reserved".into());
        }
        let changed = tx
            .execute(
                "INSERT OR IGNORE INTO auto_admission_receipts(owner,request_id,canonical,metadata,metadata_version,state,coordinator_epoch,revision,policy_revision,policy_digest,candidate_id,delegate_canonical,mode,reason,task_id,refusal_code,created_at,updated_at) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18)",
                params![
                    receipt.owner,
                    receipt.request_id,
                    receipt.canonical,
                    receipt.metadata,
                    receipt.metadata_version,
                    receipt.state.as_sql(),
                    receipt.coordinator_epoch,
                    receipt.revision,
                    receipt.policy_revision,
                    receipt.policy_digest,
                    receipt.candidate_id,
                    receipt.delegate_canonical,
                    receipt.mode.map(AutoAdmissionMode::as_sql),
                    receipt.reason,
                    receipt.task_id,
                    receipt.refusal_code,
                    receipt.created_at,
                    receipt.updated_at,
                ],
            )
            .map_err(|error| error.to_string())?;
        if changed == 1 {
            return Ok(true);
        }
        let existing: Vec<u8> = tx
            .query_row(
                "SELECT canonical FROM auto_admission_receipts WHERE owner=?1 AND request_id=?2",
                params![receipt.owner, receipt.request_id],
                |row| row.get(0),
            )
            .map_err(|error| error.to_string())?;
        if existing == receipt.canonical {
            Ok(false)
        } else {
            Err("envelope_mismatch".into())
        }
    }

    /// O(log T + log R), T tâches et R refus : deux clés indexées.
    /// Le premier reçu est immuable ; une tâche admise prime sur le refus.
    /// Aucun texte dynamique, refus transitoire ou signal de projection.
    pub fn record_refusal(
        &self,
        owner: &str,
        request_id: &str,
        canonical: &[u8],
        code: &str,
        now: i64,
    ) -> Result<bool, String> {
        if !matches!(
            code,
            "cwd_outside_parent_project"
                | "cwd_unavailable"
                | "model_unavailable"
                | "effort_unavailable"
                | "agent_type_unknown"
        ) {
            return Ok(false);
        }
        let tx = Transaction::new_unchecked(&self.conn, rusqlite::TransactionBehavior::Immediate)
            .map_err(|error| error.to_string())?;
        let inserted = tx
            .execute(
                "INSERT OR IGNORE INTO native_delegation_refusals(owner,request_id,canonical,code,refused_at)
                 SELECT ?1,?2,?3,?4,?5 WHERE NOT EXISTS (
                     SELECT 1 FROM native_delegations WHERE json_extract(payload,'$.owner')=?1 AND request_id=?2
                 ) AND NOT EXISTS (
                     SELECT 1 FROM auto_admission_receipts WHERE owner=?1 AND request_id=?2
                 )",
                params![owner, request_id, canonical, code, now],
            )
            .map_err(|error| error.to_string())?;
        tx.commit().map_err(|error| error.to_string())?;
        Ok(inserted != 0)
    }

    /// O(R) balayage des R reçus ; appelé par l'entretien déjà existant.
    /// Supprime seulement les refus âgés de plus de 30 jours, sans signal.
    pub fn purge_expired_refusals(&self, now: i64) -> Result<usize, String> {
        self.conn
            .execute(
                "DELETE FROM native_delegation_refusals WHERE refused_at < ?1",
                [now.saturating_sub(30 * 24 * 3600)],
            )
            .map_err(|error| error.to_string())
    }

    pub fn insert(&self, task: &Task, request_id: &str, canonical: &[u8]) -> Result<(), String> {
        self.insert_projected(task, request_id, canonical)
    }

    pub fn save(&self, task: &Task) -> Result<(), String> {
        self.save_projected(task)
    }

    /// O(k) lectures et écritures indexées, k <= 16. Le daemon a validé le lot.
    /// Un seul commit ; aucun stamp, projection ou fait de livraison modifié.
    pub fn acknowledge_tasks(
        &self,
        task_ids: &[String],
        now: i64,
    ) -> Result<(Vec<String>, Vec<String>), String> {
        let tx = self
            .conn
            .unchecked_transaction()
            .map_err(|error| error.to_string())?;
        let mut acknowledged = Vec::with_capacity(task_ids.len());
        let mut already = Vec::with_capacity(task_ids.len());
        for id in task_ids {
            let saved: Option<Option<i64>> = tx
                .query_row(
                    "SELECT json_extract(payload,'$.acknowledged_at') FROM native_delegations WHERE task_id=?1",
                    [id],
                    |row| row.get(0),
                )
                .optional()
                .map_err(|error| error.to_string())?;
            let saved = saved.ok_or("task_unavailable")?;
            if saved.is_some() {
                already.push(id.clone());
            } else {
                let changed = tx
                    .execute(
                        "UPDATE native_delegations SET payload=json_set(payload,'$.acknowledged_at',?2) WHERE task_id=?1 AND json_extract(payload,'$.acknowledged_at') IS NULL",
                        params![id, now],
                    )
                    .map_err(|error| error.to_string())?;
                if changed != 1 {
                    return Err("task_unavailable".into());
                }
                acknowledged.push(id.clone());
            }
        }
        tx.commit().map_err(|error| error.to_string())?;
        if !acknowledged.is_empty() {
            self.wait_epoch.bump();
        }
        Ok((acknowledged, already))
    }

    /// O(k), k <= 16, un seul commit. Le daemon a contrôlé propriété et état.
    pub fn record_quality_notes(
        &self,
        task_ids: &[String],
        owner: &str,
        quality: &str,
        reason: Option<&str>,
        now: i64,
    ) -> Result<usize, String> {
        validate_task_quality(Some(quality), reason)?;
        let tx = self
            .conn
            .unchecked_transaction()
            .map_err(|error| error.to_string())?;
        for id in task_ids {
            tx.execute(
                "INSERT INTO mission_quality_notes(task_id,owner,quality,reason,noted_at) VALUES(?1,?2,?3,?4,?5)
                 ON CONFLICT(task_id) DO UPDATE SET owner=excluded.owner,quality=excluded.quality,reason=excluded.reason,noted_at=excluded.noted_at",
                params![id, owner, quality, reason, now],
            )
            .map_err(|error| error.to_string())?;
        }
        tx.commit().map_err(|error| error.to_string())?;
        Ok(task_ids.len())
    }

    /// Relectures terminées depuis `since` : (moteur, modèle du relecteur, approuvée au premier tour).
    pub fn verifier_first_pass_samples(
        &self,
        since: i64,
    ) -> Result<Vec<(String, String, bool)>, String> {
        let mut stmt = self
            .conn
            .prepare(
                "SELECT COALESCE(first_verifier_engine,''), first_verifier_model, first_approved
                 FROM convergence_metrics_raw WHERE finished_at >= ?1
                 AND first_verifier_model <> '' AND first_approved IS NOT NULL",
            )
            .map_err(|error| error.to_string())?;
        let rows = stmt
            .query_map([since], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get::<_, bool>(2)?))
            })
            .map_err(|error| error.to_string())?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|error| error.to_string())
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub fn quality_note(&self, task_id: &str) -> Result<Option<(String, Option<String>)>, String> {
        self.conn
            .query_row(
                "SELECT quality,reason FROM mission_quality_notes WHERE task_id=?1",
                [task_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(|error| error.to_string())
    }

    /// Tâches surveillées par `bridget_wake` `watch`, sans relire toute la table sous le
    /// verrou du daemon (inc. 13/12/2026 : 51 Mo désérialisés par passage bloquaient
    /// les autres clients). `missions=true` couvre les tâches actives du propriétaire et
    /// celles qui ont changé depuis `since` ; `explicit` ajoute les identifiants donnés.
    /// Retourne aussi la `request_id` réelle de chaque tâche.
    pub fn watch_tasks(
        &self,
        owner: &str,
        since: i64,
        all_active: bool,
        explicit: &[String],
    ) -> Result<Vec<(Task, String)>, String> {
        let mut out: Vec<(Task, String)> = Vec::new();
        let mut seen = std::collections::BTreeSet::new();
        let decode = |payload: String| -> Result<Task, String> {
            serde_json::from_str(&payload).map_err(|error| error.to_string())
        };
        if all_active {
            let mut statement = self
                .conn
                .prepare(
                    "SELECT payload, request_id FROM native_delegations
                     WHERE json_extract(payload,'$.owner')=?1
                       AND (json_extract(payload,'$.state') NOT IN ('result_available','failed','cancelled')
                            OR json_extract(payload,'$.updated_at')>=?2)",
                )
                .map_err(|error| error.to_string())?;
            let rows = statement
                .query_map(rusqlite::params![owner, since], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
                })
                .map_err(|error| error.to_string())?;
            for row in rows {
                let (payload, request_id) = row.map_err(|error| error.to_string())?;
                let Some(task) = known_task(&payload)? else {
                    continue;
                };
                if seen.insert(task.task_id.clone()) {
                    out.push((task, request_id));
                }
            }
        }
        for task_id in explicit {
            if seen.contains(task_id) {
                continue;
            }
            let row: Option<(String, String)> = self
                .conn
                .query_row(
                    "SELECT payload, request_id FROM native_delegations WHERE task_id=?1",
                    [task_id],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .optional()
                .map_err(|error| error.to_string())?;
            if let Some((payload, request_id)) = row {
                let task = decode(payload)?;
                if task.owner == owner && seen.insert(task.task_id.clone()) {
                    out.push((task, request_id));
                }
            }
        }
        Ok(out)
    }

    /// O(log n) via l'index unique, commun aux demandes automatiques et explicites.
    pub fn live_conversation(&self, root: &str) -> Result<bool, String> {
        self.conn.query_row("SELECT EXISTS(SELECT 1 FROM native_delegations
            WHERE json_extract(payload,'$.session_resume.root_task_id')=?1 AND
            (coalesce(json_extract(payload,'$.cleanup_done'),0)=0 OR json_extract(payload,'$.state') NOT IN ('failed','cancelled','result_available')))",
            [root], |row| row.get(0)).map_err(|error| error.to_string())
    }

    pub fn get(&self, task_id: &str) -> Result<Option<Task>, String> {
        let payload: Option<String> = self
            .conn
            .query_row(
                "SELECT payload FROM native_delegations WHERE task_id=?1",
                [task_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(|error| error.to_string())?;
        payload.map(|payload| parse_task(&payload)).transpose()
    }

    /// Recherche exacte du `task_id` par `(owner, request_id)` via l'index unique
    /// `native_delegations_owner_request` (O(log N), sans désérialisation du payload),
    /// utilisée pour adopter une tâche déjà persistée avant un redémarrage du coordinateur.
    pub fn find_task_id_by_owner_and_request_id(
        &self,
        owner: &str,
        request_id: &str,
    ) -> Result<Option<String>, String> {
        self.conn
            .query_row(
                "SELECT task_id FROM native_delegations WHERE json_extract(payload,'$.owner')=?1 AND request_id=?2",
                [owner, request_id],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .map_err(|error| error.to_string())
    }

    /// Recherche par préfixe d'identifiant de tâche (bornée, sans wildcard LIKE).
    pub fn find_tasks_by_prefix(&self, prefix: &str, limit: usize) -> Result<Vec<Task>, String> {
        if prefix.is_empty() || limit == 0 {
            return Ok(Vec::new());
        }
        let mut stmt = self
            .conn
            .prepare(
                "SELECT payload FROM native_delegations
                 WHERE substr(task_id, 1, length(?1)) = ?1
                 ORDER BY json_extract(payload, '$.created_at') DESC, task_id DESC
                 LIMIT ?2",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![prefix, limit as i64], |row| row.get::<_, String>(0))
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for row in rows {
            let raw = row.map_err(|e| e.to_string())?;
            if let Ok(task) = serde_json::from_str::<Task>(&raw) {
                out.push(task);
            }
        }
        Ok(out)
    }

    /// Pistes de lecture seulement, bornées à129 métadonnées de la même
    /// identité native. Ne charge ni résultat, ni brief, ni historique de tours.
    pub(crate) fn workspace_task_hints(
        &self,
        owner: &str,
        instance: &str,
    ) -> Result<Vec<serde_json::Value>, String> {
        let sql = format!(
            "SELECT json_object(
            'task_id',task_id,'owner',json_extract(payload,'$.owner'),
            'state',json_extract(payload,'$.state'),
            'guarded',coalesce(json_extract(payload,'$.guarded'),0),
            'cleanup_done',coalesce(json_extract(payload,'$.cleanup_done'),0),
            'machine_id',json_extract(payload,'$.remote_placement.machine_id'),
            'project_id',json_extract(payload,'$.remote_placement.project_id'),
            'execution_cwd',json_extract(payload,'$.remote_placement.execution_cwd'))
            FROM native_delegations WHERE json_extract(payload,'$.owner')=?1
            AND owner_instance=?2 AND ({NATIVE_HOLDS_SLOT_SQL})
            ORDER BY task_id LIMIT 129"
        );
        let mut query = self.conn.prepare(&sql).map_err(|error| error.to_string())?;
        query
            .query_map(params![owner, instance], |row| row.get::<_, String>(0))
            .map_err(|error| error.to_string())?
            .map(|row| {
                row.map_err(|error| error.to_string())
                    .and_then(|raw| serde_json::from_str(&raw).map_err(|error| error.to_string()))
            })
            .collect()
    }

    /// Pression par machine pour le routage : `(missions actives lancées depuis
    /// `since`, missions actives déclarées compilation)`. Une mesure de charge ne voit
    /// pas encore les missions admises à la même seconde ; ce décompte, si.
    /// O(T) sur les seules tâches actives, T <= quelques dizaines.
    pub fn machine_pressure(
        &self,
        since: i64,
        local_machine: &str,
    ) -> Result<std::collections::BTreeMap<String, (u16, u16)>, String> {
        let mut statement = self
            .conn
            .prepare(
                "SELECT COALESCE(json_extract(t.payload,'$.remote_placement.machine_id'), ?2),
                        SUM(CASE WHEN COALESCE(json_extract(t.payload,'$.launch_issued_at'),
                                               json_extract(t.payload,'$.created_at'), 0) >= ?1
                                 THEN 1 ELSE 0 END),
                        SUM(CASE WHEN json_extract(CAST(a.canonical AS TEXT),'$.workload') = 'compilation'
                                 THEN 1 ELSE 0 END)
                 FROM native_delegations t
                 LEFT JOIN auto_admission_receipts a ON a.task_id = t.task_id
                 WHERE json_extract(t.payload,'$.state') IN
                       ('queued','starting','mission_pending','working','waiting_for_children')
                 GROUP BY 1",
            )
            .map_err(|error| error.to_string())?;
        let rows = statement
            .query_map(rusqlite::params![since, local_machine], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, i64>(2)?,
                ))
            })
            .map_err(|error| error.to_string())?;
        let mut out = std::collections::BTreeMap::new();
        for row in rows {
            let (machine, recent, compiling) = row.map_err(|error| error.to_string())?;
            out.insert(
                machine,
                (
                    recent.clamp(0, 1000) as u16,
                    compiling.clamp(0, 1000) as u16,
                ),
            );
        }
        Ok(out)
    }

    /// Décompte total des missions actives par machine : `(total_actives, compilations_actives)`.
    /// Sert aux plafonds `max_concurrent_missions` et aux pools nommés `concurrency_pools`,
    /// quelle que soit l'ancienneté du lancement de la mission.
    pub fn active_missions_by_machine_and_workload(
        &self,
        local_machine: &str,
    ) -> Result<std::collections::BTreeMap<String, (u16, u16)>, String> {
        let mut statement = self
            .conn
            .prepare(&format!(
                "SELECT COALESCE(json_extract(t.payload,'$.remote_placement.machine_id'), ?1),
                        COUNT(*),
                        SUM(CASE WHEN json_extract(CAST(a.canonical AS TEXT),'$.workload') = 'compilation'
                                 THEN 1 ELSE 0 END)
                 FROM native_delegations t
                 LEFT JOIN auto_admission_receipts a ON a.task_id = t.task_id
                 WHERE ({NATIVE_HOLDS_SLOT_SQL})
                 GROUP BY 1",
            ))
            .map_err(|error| error.to_string())?;
        let rows = statement
            .query_map(rusqlite::params![local_machine], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, Option<i64>>(2)?.unwrap_or(0),
                ))
            })
            .map_err(|error| error.to_string())?;
        let mut out = std::collections::BTreeMap::new();
        for row in rows {
            let (machine, total, compiling) = row.map_err(|error| error.to_string())?;
            out.insert(
                machine,
                (total.clamp(0, 1000) as u16, compiling.clamp(0, 1000) as u16),
            );
        }
        Ok(out)
    }

    /// Enfants des missions au format plus récent : la reprise ne les relance pas
    /// comme agents ordinaires et l'entretien garde leur entrée de flotte.
    pub(crate) fn newer_children(&self) -> Result<Vec<String>, String> {
        let mut statement = self
            .conn
            .prepare("SELECT payload, json_extract(payload,'$.child') FROM native_delegations ORDER BY task_id")
            .map_err(|error| error.to_string())?;
        let rows = statement
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
            })
            .map_err(|error| error.to_string())?;
        let mut children = Vec::new();
        for row in rows {
            let (payload, child) = row.map_err(|error| error.to_string())?;
            if matches!(parse_task(&payload), Err(code) if code == TASK_FORMAT_NEWER) {
                children.push(child.ok_or(TASK_FORMAT_NEWER)?);
            }
        }
        Ok(children)
    }

    pub fn tasks(&self) -> Result<Vec<Task>, String> {
        let mut statement = self
            .conn
            .prepare("SELECT payload FROM native_delegations ORDER BY task_id")
            .map_err(|error| error.to_string())?;
        statement
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(|error| error.to_string())?
            .filter_map(|row| {
                row.map_err(|error| error.to_string())
                    .and_then(|payload| known_task(&payload))
                    .transpose()
            })
            .collect()
    }

    /// Comptages compatibles : (actives UNION, actives de l'instance native,
    /// clés retenues UNION). Le second champ ne peut pas compter une réservation
    /// auto par propriétaire durable ; les nouveaux puits utilisent la méthode
    /// dédiée ci-dessous.
    pub fn admission_counts(&self, instance: &str) -> Result<(usize, usize, usize), String> {
        let count = |sql: String, args: &[&dyn rusqlite::ToSql]| -> Result<usize, String> {
            self.conn
                .query_row(&sql, args, |row| row.get(0))
                .map_err(|error| error.to_string())
        };
        let active_keys = active_admission_keys_sql();
        Ok((
            count(format!("SELECT count(*) FROM ({active_keys})"), &[])?,
            count(
                format!(
                    "SELECT count(*) FROM native_delegations INDEXED BY native_delegations_state WHERE owner_instance=?1 AND ({NATIVE_HOLDS_SLOT_SQL})"
                ),
                &[&instance],
            )?,
            count(
                "SELECT count(*) FROM (
                    SELECT json_extract(payload,'$.owner') AS owner,request_id FROM native_delegations
                    UNION
                    SELECT owner,request_id FROM auto_admission_receipts
                )"
                .into(),
                &[],
            )?,
        ))
    }

    /// Comptages du puits 163 : le plafond de 16 porte sur l'owner durable
    /// attesté, donc une réservation auto et sa Task liée ne consomment qu'une
    /// place commune. Complexité O(n), n borné par la rétention UNION.
    pub(crate) fn admission_counts_for_owner(
        &self,
        owner: &str,
    ) -> Result<(usize, usize, usize), String> {
        let count = |sql: String, args: &[&dyn rusqlite::ToSql]| -> Result<usize, String> {
            self.conn
                .query_row(&sql, args, |row| row.get(0))
                .map_err(|error| error.to_string())
        };
        let active_keys = active_admission_keys_sql();
        Ok((
            count(format!("SELECT count(*) FROM ({active_keys})"), &[])?,
            count(
                format!("SELECT count(*) FROM ({active_keys}) WHERE owner=?1"),
                &[&owner],
            )?,
            count(
                "SELECT count(*) FROM (
                    SELECT json_extract(payload,'$.owner') AS owner,request_id FROM native_delegations
                    UNION
                    SELECT owner,request_id FROM auto_admission_receipts
                )"
                .into(),
                &[],
            )?,
        ))
    }

    /// O(log n + a), a ≤ 128 tâches actives ; seul le compteur quitte SQLite.
    /// Appelé avant l'insertion de la candidate, donc compte les autres tâches.
    pub fn shared_writers(&self, cwd: &str) -> Result<usize, String> {
        self.conn.query_row(
            "SELECT count(*) FROM native_delegations INDEXED BY native_delegations_state WHERE json_extract(payload,'$.state') IN ('queued','starting','mission_pending','working','waiting_for_children','cancelling') AND json_extract(payload,'$.effective_posture')='development' AND json_extract(payload,'$.cwd')=?1",
            [cwd],
            |row| row.get(0),
        ).map_err(|error| error.to_string())
    }

    pub fn pending(&self) -> Result<Vec<Task>, String> {
        let sql = format!(
            "SELECT payload FROM native_delegations WHERE {PENDING_DELEGATIONS_WHERE} ORDER BY task_id"
        );
        let mut statement = self.conn.prepare(&sql).map_err(|error| error.to_string())?;
        statement
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(|error| error.to_string())?
            .filter_map(|row| {
                row.map_err(|error| error.to_string())
                    .and_then(|payload| known_task(&payload))
                    .transpose()
            })
            .collect()
    }

    #[cfg(test)]
    pub fn failed_for_owner(&self, owner: &str) -> Result<Vec<Task>, String> {
        let mut statement=self.conn.prepare("SELECT payload FROM native_delegations WHERE json_extract(payload,'$.owner')=?1 AND json_extract(payload,'$.state')='failed' AND coalesce(json_extract(payload,'$.failure_sent'),0)=0 AND coalesce(json_extract(payload,'$.cleanup_done'),0)=1 ORDER BY task_id LIMIT 16").map_err(|error|error.to_string())?;
        statement
            .query_map([owner], |row| row.get::<_, String>(0))
            .map_err(|error| error.to_string())?
            .map(|row| {
                row.map_err(|error| error.to_string()).and_then(|payload| {
                    serde_json::from_str(&payload).map_err(|error| error.to_string())
                })
            })
            .collect()
    }

    /// Requête groupée pour plusieurs propriétaires connectés (élimine le N+1 de `tick()`),
    /// en conservant le plafond de 16 notices par propriétaire.
    pub fn failed_for_owners(&self, owners: &[String]) -> Result<Vec<Task>, String> {
        if owners.is_empty() {
            return Ok(Vec::new());
        }
        let mut out = Vec::new();
        let mut per_owner: std::collections::HashMap<String, usize> =
            std::collections::HashMap::new();
        for chunk in owners.chunks(500) {
            let placeholders = (1..=chunk.len())
                .map(|i| format!("?{i}"))
                .collect::<Vec<_>>()
                .join(",");
            let sql = format!(
                "SELECT payload FROM native_delegations \
                 WHERE json_extract(payload,'$.owner') IN ({placeholders}) \
                   AND json_extract(payload,'$.state')='failed' \
                   AND coalesce(json_extract(payload,'$.failure_sent'),0)=0 \
                   AND coalesce(json_extract(payload,'$.cleanup_done'),0)=1 \
                 ORDER BY task_id"
            );
            let mut statement = self.conn.prepare(&sql).map_err(|error| error.to_string())?;
            let params: Vec<&dyn rusqlite::ToSql> =
                chunk.iter().map(|s| s as &dyn rusqlite::ToSql).collect();
            let rows = statement
                .query_map(params.as_slice(), |row| row.get::<_, String>(0))
                .map_err(|error| error.to_string())?;
            for row in rows {
                let payload = row.map_err(|error| error.to_string())?;
                let Some(task) = known_task(&payload)? else {
                    continue;
                };
                let count = per_owner.entry(task.owner.clone()).or_insert(0);
                if *count < 16 {
                    *count += 1;
                    out.push(task);
                }
            }
        }
        Ok(out)
    }

    pub fn for_mission(&self, mission: &str) -> Result<Option<Task>, String> {
        let payload: Option<String> = self
            .conn
            .query_row(
                "SELECT payload FROM native_delegations WHERE json_extract(payload,'$.mission')=?1",
                [mission],
                |row| row.get(0),
            )
            .optional()
            .map_err(|error| error.to_string())?;
        payload
            .map(|payload| serde_json::from_str(&payload).map_err(|error| error.to_string()))
            .transpose()
    }

    /// Requête groupée pour résoudre plusieurs missions en une passe SQL (élimine le N+1 de `tick()`).
    pub fn for_missions(
        &self,
        missions: &[String],
    ) -> Result<std::collections::HashMap<String, Task>, String> {
        let mut found = std::collections::HashMap::new();
        if missions.is_empty() {
            return Ok(found);
        }
        for chunk in missions.chunks(500) {
            let placeholders = (1..=chunk.len())
                .map(|i| format!("?{i}"))
                .collect::<Vec<_>>()
                .join(",");
            let sql = format!(
                "SELECT payload FROM native_delegations \
                 WHERE json_extract(payload,'$.mission') IN ({placeholders}) \
                   AND (json_extract(payload,'$.result') IS NOT NULL \
                        OR json_extract(payload,'$.state') = 'cancelled' \
                        OR (json_extract(payload,'$.state') = 'failed' \
                            AND json_extract(payload,'$.error') IN ('mission_reply_timeout','remote_execution_ended','unreachable')))"
            );
            let mut statement = self.conn.prepare(&sql).map_err(|error| error.to_string())?;
            let params: Vec<&dyn rusqlite::ToSql> =
                chunk.iter().map(|s| s as &dyn rusqlite::ToSql).collect();
            let rows = statement
                .query_map(params.as_slice(), |row| row.get::<_, String>(0))
                .map_err(|error| error.to_string())?;
            for row in rows {
                let payload = row.map_err(|error| error.to_string())?;
                let Some(task) = known_task(&payload)? else {
                    continue;
                };
                found.insert(task.mission.clone(), task);
            }
        }
        Ok(found)
    }

    /// Les anciennes consignes autorisées pour cette tâche, dans l'ordre des relèves.
    pub(crate) fn past_missions(&self, task_id: &str) -> rusqlite::Result<Vec<String>> {
        self.conn.prepare("SELECT mission FROM native_delegation_past_missions WHERE task_id=?1 ORDER BY rowid LIMIT ?2")?
            .query_map(rusqlite::params![task_id,MAX_TASK_ROUNDS], |row| row.get(0))?.collect()
    }

    /// O(log h + log n + B), h missions passées, n tâches et B octets du payload.
    pub fn past_mission_task(&self, mission: &str) -> Result<Option<Task>, String> {
        let payload: Option<String> = self.conn.query_row(
            "SELECT task.payload FROM native_delegation_past_missions past JOIN native_delegations task ON task.task_id=past.task_id WHERE past.mission=?1",
            [mission],
            |row| row.get(0),
        ).optional().map_err(|error| error.to_string())?;
        payload
            .map(|payload| serde_json::from_str(&payload).map_err(|error| error.to_string()))
            .transpose()
    }

    pub fn grant(
        &self,
        owner: &str,
        cwd: &Path,
        posture: SpawnPosture,
        revoke: bool,
    ) -> Result<(), String> {
        if revoke {
            self.conn.execute("INSERT INTO native_delegation_grants(owner_instance,cwd,posture) VALUES(?1,'','revoked') ON CONFLICT(owner_instance) DO UPDATE SET cwd='',posture='revoked'",[owner]).map_err(|error| error.to_string())?;
        } else {
            self.conn.execute("INSERT INTO native_delegation_grants(owner_instance,cwd,posture) VALUES(?1,?2,?3) ON CONFLICT(owner_instance) DO UPDATE SET cwd=excluded.cwd,posture=excluded.posture",
                params![owner,cwd.to_string_lossy(),match posture { SpawnPosture::Discovery => "discovery", SpawnPosture::Development => "development" }]).map_err(|error| error.to_string())?;
        }
        Ok(())
    }

    pub fn permission(&self, owner: &str) -> Result<Option<(String, SpawnPosture)>, String> {
        self.conn.query_row("SELECT cwd,posture FROM native_delegation_grants WHERE owner_instance=?1 AND posture!='revoked'",[owner],|row| {
            let posture: String = row.get(1)?;
            Ok((row.get(0)?,if posture == "development" {SpawnPosture::Development} else {SpawnPosture::Discovery}))
        }).optional().map_err(|error| error.to_string())
    }

    pub fn grant_agent(
        &self,
        agent: &str,
        instance: &str,
        cwd: &Path,
        posture: SpawnPosture,
        revoke: bool,
    ) -> Result<(), String> {
        // Un ancien mandat ne doit jamais redevenir applicable si le même
        // agent revient avec une instance différente. Retrait avant réoctroi.
        self.conn
            .execute(
                "DELETE FROM native_operator_mandates WHERE agent=?1",
                [agent],
            )
            .map_err(|e| e.to_string())?;
        if revoke {
            // Fermer d'abord le droit stable. Une panne ultérieure reste fermée.
            self.conn
                .execute(
                    "INSERT OR IGNORE INTO native_delegation_revocations(agent_id) VALUES(?1)",
                    [agent],
                )
                .map_err(|error| error.to_string())?;
            self.grant(instance, cwd, posture, true)
        } else {
            self.grant(instance, cwd, posture, false)?;
            self.conn
                .execute(
                    "DELETE FROM native_delegation_revocations WHERE agent_id=?1",
                    [agent],
                )
                .map_err(|error| error.to_string())?;
            Ok(())
        }
    }

    pub(super) fn set_mandate(
        &self,
        mandate: &bridget_transport::protocol::ProviderPermissions,
        project: &bridget_transport::protocol::CommunicationProject,
        posture: SpawnPosture,
    ) -> Result<(), String> {
        let tx = self
            .conn
            .unchecked_transaction()
            .map_err(|e| e.to_string())?;
        let agent = &mandate.provider_session_id;
        let instance = &mandate.provider_instance_id;
        self.grant_agent(agent, instance, Path::new(&mandate.cwd), posture, false)?;
        tx.execute(
            "INSERT INTO native_operator_mandates(agent,instance,project,mandate)
                    VALUES(?1,?2,?3,?4)",
            params![
                agent,
                instance,
                serde_json::to_string(project).map_err(|e| e.to_string())?,
                serde_json::to_string(mandate).map_err(|e| e.to_string())?
            ],
        )
        .map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())
    }

    /// Accès complet d'un poste. Seuls les mandats issus de cet accès sont
    /// retirés : un droit limité, donné à un seul client, reste tel quel.
    pub(super) fn set_operator_host(&self, host: &str, full: bool) -> Result<(), String> {
        // Répéter la même décision ne retire aucun droit aux travaux en cours.
        if full && self.operator_host(host)? {
            return Ok(());
        }
        let tx = self
            .conn
            .unchecked_transaction()
            .map_err(|e| e.to_string())?;
        let run = |sql: &str, values: &[&dyn rusqlite::ToSql]| {
            tx.execute(sql, values).map_err(|e| e.to_string())
        };
        run(
            "DELETE FROM native_delegation_grants WHERE owner_instance IN (
                 SELECT instance FROM native_operator_mandates WHERE json_extract(project,'$.host')=?1
                 AND json_extract(mandate,'$.provider_policy.access')='full')",
            &[&host],
        )?;
        if full {
            run(
                "INSERT INTO native_operator_hosts(host,decision) VALUES(?1,?2)
                 ON CONFLICT(host) DO UPDATE SET decision=excluded.decision",
                &[&host, &uuid::Uuid::new_v4().to_string()],
            )?;
        } else {
            run("DELETE FROM native_operator_hosts WHERE host=?1", &[&host])?;
        }
        tx.commit().map_err(|e| e.to_string())
    }

    pub(super) fn operator_host(&self, host: &str) -> Result<bool, String> {
        self.conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM native_operator_hosts WHERE host=?1)",
                [host],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())
    }

    /// Une personne a-t-elle décidé pour ce seul client ? Le mandat complet du
    /// poste ne doit alors ni remplacer ni élargir cette décision.
    pub(super) fn own_decision(&self, agent: &str, instance: &str) -> Result<bool, String> {
        self.conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM native_delegation_grants WHERE owner_instance=?2)
                 OR EXISTS(SELECT 1 FROM native_operator_mandates WHERE agent=?1
                     AND COALESCE(json_extract(mandate,'$.provider_policy.access'),'')<>'full')",
                params![agent, instance],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())
    }

    #[cfg(test)]
    pub(super) fn forget_grants(&self) {
        self.conn
            .execute("DELETE FROM native_delegation_grants", [])
            .unwrap();
    }

    /// Retrait d'un client absent : il ne retrouvera aucun droit à son retour.
    pub(super) fn revoke_absent(&self, agent: &str) -> Result<(), String> {
        for sql in [
            "INSERT OR IGNORE INTO native_delegation_revocations(agent_id) VALUES(?1)",
            "DELETE FROM native_operator_mandates WHERE agent=?1",
        ] {
            self.conn.execute(sql, [agent]).map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    pub(super) fn operator_mandate(
        &self,
        agent: &str,
        instance: &str,
    ) -> Result<
        Option<(
            bridget_transport::protocol::CommunicationProject,
            bridget_transport::protocol::ProviderPermissions,
        )>,
        String,
    > {
        let row: Option<(String, String)> = self
            .conn
            .query_row(
                "SELECT m.project,m.mandate FROM native_operator_mandates m
             JOIN native_delegation_grants g ON g.owner_instance=m.instance
             WHERE m.agent=?1 AND m.instance=?2 AND g.cwd=json_extract(m.mandate,'$.cwd')
             AND g.posture=CASE json_extract(m.mandate,'$.provider_policy.write')
                 WHEN 1 THEN 'development' WHEN 0 THEN 'discovery' END",
                params![agent, instance],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        row.map(|(project, mandate)| {
            Ok((
                serde_json::from_str(&project).map_err(|_| "operator_grant_invalid")?,
                serde_json::from_str(&mandate).map_err(|_| "operator_grant_invalid")?,
            ))
        })
        .transpose()
    }

    pub fn revoked_agent(&self, agent: &str) -> Result<bool, String> {
        self.conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM native_delegation_revocations WHERE agent_id=?1)",
                [agent],
                |row| row.get(0),
            )
            .map_err(|error| error.to_string())
    }

    pub fn revoked(&self, owner: &str) -> Result<bool, String> {
        self.conn.query_row("SELECT EXISTS(SELECT 1 FROM native_delegation_grants WHERE owner_instance=?1 AND posture='revoked')",[owner],|row|row.get(0)).map_err(|error|error.to_string())
    }

    /// Sauvegarde durable d'un graphe de délégation natif (DAG).
    pub fn save_graph(&self, graph: &NativeGraphRecord) -> Result<(), String> {
        let payload = serde_json::to_string(graph).map_err(|e| e.to_string())?;
        self.conn
            .execute(
                "INSERT INTO native_delegation_graphs(graph_id,owner,owner_instance,request_id,state,canonical,payload,created_at,updated_at)
                 VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9)
                 ON CONFLICT(graph_id) DO UPDATE SET
                   state=excluded.state,
                   payload=excluded.payload,
                   updated_at=excluded.updated_at",
                params![
                    &graph.graph_id,
                    &graph.owner,
                    &graph.owner_instance,
                    &graph.request_id,
                    &graph.state,
                    &graph.canonical,
                    &payload,
                    graph.created_at,
                    graph.updated_at,
                ],
            )
            .map_err(|e| e.to_string())?;
        self.wait_epoch.bump();
        Ok(())
    }

    /// Associe une tâche native à une étape de graphe pour le suivi O(1) et la suppression
    /// des avis intermédiaires lorsque `notify_policy == OnGraphDoneOrFailure`.
    pub fn bind_graph_step_task(
        &self,
        task_id: &str,
        graph_id: &str,
        step_id: &str,
        suppress_notice: bool,
    ) -> Result<(), String> {
        self.conn
            .execute(
                "INSERT OR REPLACE INTO native_delegation_graph_tasks(task_id,graph_id,step_id,suppress_notice)
                 VALUES(?1,?2,?3,?4)",
                params![task_id, graph_id, step_id, i64::from(suppress_notice)],
            )
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// O(1) : indique si l'avis individuel d'une tâche (`native-result-*` / `native-failure-*`)
    /// est remplacé par l'avis consolidé de son graphe parent.
    pub fn graph_suppresses_step_notice(&self, task_id: &str) -> Result<bool, String> {
        self.conn
            .query_row(
                "SELECT suppress_notice FROM native_delegation_graph_tasks WHERE task_id=?1",
                [task_id],
                |row| Ok(row.get::<_, i64>(0)? != 0),
            )
            .optional()
            .map(|v| v.unwrap_or(false))
            .map_err(|e| e.to_string())
    }

    pub fn get_graph(&self, graph_id: &str) -> Result<Option<NativeGraphRecord>, String> {
        self.conn
            .query_row(
                "SELECT payload FROM native_delegation_graphs WHERE graph_id=?1",
                [graph_id],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .map_err(|e| e.to_string())?
            .map(|raw| serde_json::from_str(&raw).map_err(|e| e.to_string()))
            .transpose()
    }

    /// Consultation uniquement. Ne jamais renvoyer de candidat d'un autre propriétaire.
    pub(crate) fn graph_for_status(
        &self,
        owner: &str,
        key: &str,
    ) -> Result<Option<NativeGraphRecord>, String> {
        let Some(short) = key.strip_prefix("@G") else {
            return self.get_graph(key);
        };
        if short.len() != bridget_core::coordination::GRAPH_PREFIX_LEN
            || !short.bytes().all(|c| c.is_ascii_hexdigit())
        {
            return Ok(None);
        }
        let mut stmt=self.conn.prepare("SELECT graph_id FROM native_delegation_graphs WHERE owner=?1 AND graph_id GLOB ?2 LIMIT 2").map_err(|e|e.to_string())?;
        let ids = stmt
            .query_map(params![owner, format!("graph-{short}*")], |row| {
                row.get::<_, String>(0)
            })
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        match ids.as_slice() {
            [id] => self.get_graph(id),
            _ => Ok(None),
        }
    }

    /// Recherche par préfixe d'identifiant de graphe (bornée, sans wildcard LIKE).
    pub fn find_graphs_by_prefix(
        &self,
        prefix: &str,
        limit: usize,
    ) -> Result<Vec<NativeGraphRecord>, String> {
        if prefix.is_empty() || limit == 0 {
            return Ok(Vec::new());
        }
        let mut stmt = self
            .conn
            .prepare(
                "SELECT payload FROM native_delegation_graphs
                 WHERE substr(graph_id, 1, length(?1)) = ?1
                 ORDER BY updated_at DESC, graph_id DESC
                 LIMIT ?2",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![prefix, limit as i64], |row| row.get::<_, String>(0))
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for row in rows {
            let raw = row.map_err(|e| e.to_string())?;
            if let Ok(record) = serde_json::from_str::<NativeGraphRecord>(&raw) {
                out.push(record);
            }
        }
        Ok(out)
    }

    pub(crate) fn graph_requests_with_prefix(
        &self,
        owner: &str,
        prefix: &str,
    ) -> Result<Vec<String>, String> {
        let mut stmt = self
            .conn
            .prepare(
                "SELECT request_id FROM native_delegation_graphs
             WHERE owner=?1 AND substr(request_id,1,length(?2))=?2",
            )
            .map_err(|e| e.to_string())?;
        stmt.query_map(params![owner, prefix], |row| row.get(0))
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())
    }

    pub fn graph_by_owner_request(
        &self,
        owner: &str,
        request_id: &str,
    ) -> Result<Option<NativeGraphRecord>, String> {
        self.conn
            .query_row(
                "SELECT payload,graph_id,canonical FROM native_delegation_graphs
                 WHERE owner=?1 AND request_id=?2",
                params![owner, request_id],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, Vec<u8>>(2)?,
                    ))
                },
            )
            .optional()
            .map_err(|e| e.to_string())?
            .map(|(raw, id, canonical)| {
                let record: NativeGraphRecord =
                    serde_json::from_str(&raw).map_err(|e| e.to_string())?;
                if record.owner != owner
                    || record.request_id != request_id
                    || record.graph_id != id
                    || record.canonical != canonical
                {
                    return Err("graph_receipt_mismatch".into());
                }
                Ok(record)
            })
            .transpose()
    }

    /// Retourne les graphes encore en cours ou dont l'avis final n'a pas encore été remis.
    pub fn active_graphs(&self) -> Result<Vec<NativeGraphRecord>, String> {
        let mut stmt = self
            .conn
            .prepare(
                "SELECT payload FROM native_delegation_graphs
                 WHERE state='running' OR CASE WHEN json_valid(payload) THEN json_extract(payload,'$.notice_sent')=0 ELSE 1 END
                 ORDER BY created_at ASC, graph_id ASC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        let mut skipped = 0;
        for row in rows {
            let raw = row.map_err(|e| e.to_string())?;
            match serde_json::from_str::<NativeGraphRecord>(&raw) {
                Ok(record) => out.push(record),
                Err(_) => skipped += 1,
            }
        }
        if self.unreadable_graphs.replace(skipped) != skipped && skipped != 0 {
            log::warn!("Suivi des graphes : {skipped} enregistrements illisibles ignorés");
        }
        Ok(out)
    }

    /// Persiste atomiquement un graphe et ses nouvelles lignes de métriques de convergence
    /// dans une seule transaction SQLite (zéro double comptage même après rollup).
    pub fn save_graph_with_metrics(
        &self,
        graph: &NativeGraphRecord,
        metrics: &[crate::convergence_metrics::ConvergenceMetricRawRow],
    ) -> Result<(), String> {
        if metrics.is_empty() {
            return self.save_graph(graph);
        }
        let payload = serde_json::to_string(graph).map_err(|e| e.to_string())?;
        let tx = rusqlite::Transaction::new_unchecked(
            &self.conn,
            rusqlite::TransactionBehavior::Immediate,
        )
        .map_err(|e| e.to_string())?;
        tx.execute(
            "INSERT INTO native_delegation_graphs
                (graph_id, owner, owner_instance, request_id, state, canonical, payload, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
             ON CONFLICT(graph_id) DO UPDATE SET
                state = excluded.state,
                payload = excluded.payload,
                updated_at = excluded.updated_at",
            params![
                &graph.graph_id,
                &graph.owner,
                &graph.owner_instance,
                &graph.request_id,
                &graph.state,
                &graph.canonical,
                &payload,
                graph.created_at,
                graph.updated_at,
            ],
        )
        .map_err(|e| e.to_string())?;
        for row in metrics {
            crate::convergence_metrics::insert_raw_in_tx(&tx, row)?;
        }
        tx.commit().map_err(|e| e.to_string())?;
        self.wait_epoch.bump();
        Ok(())
    }

    /// Sonde O(1) en mémoire pour la vue « Activité & Graphes » (`bridget ui`, Spec 319) :
    /// les compteurs actifs sont mis en cache et recalculés uniquement lorsque `wait_epoch` change.
    pub fn activity_watermark(&self) -> (String, u64, u32, u32) {
        let generation = self.wait_epoch.get();
        if let Some((cached_gen, active_graphs, active_tasks)) = *self.watermark_cache.borrow()
            && cached_gen == generation
        {
            return (
                self.boot_nonce.clone(),
                generation,
                active_graphs,
                active_tasks,
            );
        }
        let active_graphs: u32 = self
            .conn
            .query_row(
                "SELECT COUNT(*) FROM native_delegation_graphs WHERE state='running'",
                [],
                |row| row.get::<_, i64>(0),
            )
            .ok()
            .unwrap_or(0)
            .max(0) as u32;
        let active_tasks: u32 = self
            .conn
            .query_row(
                "SELECT COUNT(*)
                 FROM native_delegations t
                 LEFT JOIN native_delegation_graph_tasks gt ON gt.task_id = t.task_id
                 WHERE gt.task_id IS NULL
                   AND json_extract(t.payload,'$.state') IN ('queued','starting','mission_pending','working','waiting_for_children','cancelling')",
                [],
                |row| row.get::<_, i64>(0),
            )
            .ok()
            .unwrap_or(0)
            .max(0) as u32;
        *self.watermark_cache.borrow_mut() = Some((generation, active_graphs, active_tasks));
        (
            self.boot_nonce.clone(),
            generation,
            active_graphs,
            active_tasks,
        )
    }

    /// Lecture SQL triée et bornée des graphes pour la console « Activité & Graphes » (Spec 319).
    pub fn list_activity_graphs(
        &self,
        state_filter: &str,
        limit: usize,
    ) -> Result<Vec<NativeGraphRecord>, String> {
        let capped = limit.clamp(1, 512) as i64;
        let where_sql = match state_filter {
            "active" => "WHERE state = 'running'",
            "completed" => "WHERE state = 'completed'",
            "failed" => "WHERE state IN ('failed', 'partial_failure')",
            "cancelled" => "WHERE state = 'cancelled'",
            _ => "",
        };
        let sql = format!(
            "SELECT payload FROM native_delegation_graphs
             {where_sql}
             ORDER BY CASE WHEN state='running' THEN 0 ELSE 1 END, updated_at DESC, graph_id DESC
             LIMIT ?1"
        );
        let mut stmt = self.conn.prepare(&sql).map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([capped], |row| row.get::<_, String>(0))
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for row in rows {
            let raw = row.map_err(|e| e.to_string())?;
            if let Ok(record) = serde_json::from_str::<NativeGraphRecord>(&raw) {
                out.push(record);
            }
        }
        Ok(out)
    }

    /// Lecture SQL triée et bornée des tâches unitaires (excluant en SQL via `LEFT JOIN` toute sous-tâche de graphe).
    pub fn list_standalone_tasks(
        &self,
        state_filter: &str,
        limit: usize,
    ) -> Result<Vec<Task>, String> {
        let capped = limit.clamp(1, 512) as i64;
        let state_clause = match state_filter {
            "active" => {
                "AND json_extract(t.payload,'$.state') IN ('queued','starting','mission_pending','working','waiting_for_children','cancelling')"
            }
            "completed" => "AND json_extract(t.payload,'$.state') = 'result_available'",
            "failed" => "AND json_extract(t.payload,'$.state') = 'failed'",
            "cancelled" => "AND json_extract(t.payload,'$.state') = 'cancelled'",
            _ => "",
        };
        let sql = format!(
            "SELECT t.payload
             FROM native_delegations t
             LEFT JOIN native_delegation_graph_tasks gt ON gt.task_id = t.task_id
             WHERE gt.task_id IS NULL
               {state_clause}
             ORDER BY CASE WHEN json_extract(t.payload,'$.state') IN ('queued','starting','mission_pending','working','waiting_for_children','cancelling') THEN 0 ELSE 1 END,
                      COALESCE(json_extract(t.payload,'$.updated_at'), json_extract(t.payload,'$.created_at'), 0) DESC,
                      t.task_id DESC
             LIMIT ?1"
        );
        let mut stmt = self.conn.prepare(&sql).map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([capped], |row| row.get::<_, String>(0))
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for row in rows {
            let raw = row.map_err(|e| e.to_string())?;
            if let Ok(task) = serde_json::from_str::<Task>(&raw) {
                out.push(task);
            }
        }
        Ok(out)
    }

    /// O(1) : indique si une tâche appartient à un graphe (`Some((graph_id, step_id))`).
    pub fn task_graph_link(&self, task_id: &str) -> Result<Option<(String, String)>, String> {
        self.conn
            .query_row(
                "SELECT graph_id, step_id FROM native_delegation_graph_tasks WHERE task_id=?1",
                [task_id],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
            )
            .optional()
            .map_err(|e| e.to_string())
    }

    pub fn load_convergence_metrics_policy(
        &self,
    ) -> Result<bridget_transport::protocol::ConvergenceMetricsPolicy, String> {
        crate::convergence_metrics::load_policy(&self.conn)
    }

    pub fn update_convergence_metrics_policy(
        &self,
        update: &bridget_transport::protocol::ConvergenceMetricsPolicyUpdate,
        now: i64,
    ) -> Result<bridget_transport::protocol::ConvergenceMetricsPolicy, String> {
        crate::convergence_metrics::update_policy(&self.conn, update, now)
    }

    pub fn rollup_and_purge_convergence_metrics(
        &mut self,
        now: i64,
    ) -> Result<crate::convergence_metrics::ConvergenceMaintenanceReport, String> {
        crate::convergence_metrics::run_rollup_and_purge(&mut self.conn, now)
    }

    pub fn record_daemon_build_seen(
        &self,
        build_id: &str,
        package_version: &str,
        now: i64,
    ) -> Result<(), String> {
        crate::convergence_metrics::record_build_seen(&self.conn, build_id, package_version, now)
            .map_err(|e| e.to_string())
    }

    pub fn query_convergence_metrics(
        &self,
        project: Option<&str>,
        window_days: Option<u32>,
        compare: Option<(&str, &str)>,
        now: i64,
    ) -> Result<serde_json::Value, String> {
        crate::convergence_metrics::query_metrics_report(
            &self.conn,
            project,
            window_days,
            compare,
            now,
        )
    }
}

/// Historique durable d'une itération d'une étape de convergence bornée (`produce <-> [gate] <-> verify`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NativeGraphConvergenceIteration {
    pub iteration: u8,
    /// Palier d'exécution (`0` = initial, `1` = escaladé).
    #[serde(default)]
    pub tier: u8,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub producer_task_id: Option<String>,
    #[serde(default)]
    pub producer_round: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub producer_commit: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub producer_engine: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub producer_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gate_passed: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gate_exit_code: Option<i32>,
    #[serde(default)]
    pub gate_timed_out: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gate_duration_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gate_output_excerpt: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verifier_task_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verifier_engine: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verifier_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verifier_orthogonal: Option<bool>,
    /// `approve` | `revise` | `escalate` | `unparseable` | `gate_failed` | `gate_unavailable`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verdict: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub blocking_points: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub blocking_fingerprint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finished_at: Option<i64>,
}

/// Candidat parallèle lancé lors d'une escalade `Best-of-N` bornée (Spec 317).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NativeGraphEscalationCandidate {
    pub candidate_id: u8,
    /// `pending_produce` | `launching_produce` | `producing` | `pending_gate` | `launching_gate` | `pending_verify` | `launching_verify` | `verifying` | `approved` | `rejected` | `failed` | `cancelled`
    pub phase: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub engine: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub producer_task_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub producer_commit: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verifier_task_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gate_passed: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verdict: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result_excerpt: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub factual_summary: Option<serde_json::Value>,
}

/// État durable d'un élément traité dans une étape Map-Reduce bornée (Spec 317).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NativeGraphMapItemRecord {
    pub index: usize,
    pub item: String,
    /// `pending` | `launching` | `running` | `completed` | `failed` | `cancelled` | `skipped`
    pub state: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worker_slot: Option<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_id: Option<String>,
    #[serde(default)]
    pub expected_round: u32,
    #[serde(default)]
    pub reused_worker: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result_excerpt: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finished_at: Option<i64>,
    /// Refus d'admission passagers déjà absorbés (verrou occupé, plafond de missions).
    #[serde(default)]
    pub admission_retries: u32,
    /// Génération de clé : incrémentée seulement après un refus qui clôt l'admission.
    #[serde(default)]
    pub key_generation: u32,
    /// Prochain essai d'admission autorisé (horodatage Unix).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_after: Option<i64>,
}

/// Emplacement de worker chaud réutilisable dans une étape Map-Reduce (Spec 317).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NativeGraphMapWorkerSlot {
    pub slot_id: u8,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_id: Option<String>,
    #[serde(default)]
    pub busy: bool,
    #[serde(default)]
    pub rounds_completed: u32,
}

/// État durable d'une étape Map-Reduce sur pool de workers chauds (Spec 317).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NativeGraphMapState {
    pub max_concurrency: u8,
    pub reuse_workers: bool,
    pub fail_fast: bool,
    pub items: Vec<NativeGraphMapItemRecord>,
    pub worker_slots: Vec<NativeGraphMapWorkerSlot>,
    #[serde(default)]
    pub reused_worker_hits: u32,
}

/// État durable d'une boucle de convergence bornée attachée à une étape de graphe.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NativeGraphConvergenceState {
    pub current_iteration: u8,
    pub max_iterations: u8,
    /// Plafond courant total (initialement `max_iterations`, augmenté lors d'une escalade, `<= 8`).
    #[serde(default)]
    pub total_max_iterations: u8,
    pub stop_on_stagnation: bool,
    /// `waiting` | `producing` | `pending_gate` | `running_gate` | `pending_verify` | `launching_verify` | `verifying` | `pending_produce` | `launching_produce` | `escalating_candidates` | `done`
    pub phase: String,
    /// Palier d'escalade courant (`0` = initial, `1` = escaladé).
    #[serde(default)]
    pub escalation_tier: u8,
    /// Vrai si le palier d'escalade de modèle/effort a été déclenché (distinct de `outcome == "escalated"`).
    #[serde(default)]
    pub tier_escalated: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub escalated_from_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub producer_task_id: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub prior_producer_task_ids: Vec<String>,
    #[serde(default)]
    pub producer_expected_round: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verifier_task_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_producer_commit: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_blocking_fingerprint: Option<String>,
    /// Empreintes vues dans le palier courant (détection stagnation + oscillation `A->B->A`).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub seen_commits: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub seen_blocking_fingerprints: Vec<String>,
    #[serde(default)]
    pub gate_runs: u32,
    #[serde(default)]
    pub gate_failures: u32,
    #[serde(default)]
    pub gate_saved_verifier_calls: u32,
    #[serde(default)]
    pub stagnation_saved_iterations: u32,
    #[serde(default)]
    pub metrics_recorded: bool,
    /// `approved` | `escalated` | `stagnated` | `max_iterations_reached` | `gate_unavailable` | `verdict_unparseable` | `budget_exhausted` | `failed` | `cancelled`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outcome: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub iterations: Vec<NativeGraphConvergenceIteration>,
    /// Candidats parallèles `Best-of-N` actifs ou terminés lors de l'escalade (Spec 317).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub escalation_candidates: Vec<NativeGraphEscalationCandidate>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub winning_candidate_id: Option<u8>,
    #[serde(default)]
    pub candidates_cancelled: u32,
    /// Nombre de relances bornées du vérificateur sur échec transitoire de démarrage (`remote_start_failed` / `worker_unavailable`).
    #[serde(default)]
    pub verifier_start_retries: u8,
    /// Attentes d'une place libre (plafond de missions actives) avant de lancer le
    /// vérificateur. Ne consomme pas `verifier_start_retries` ; change la clé de requête.
    #[serde(default, skip_serializing_if = "is_zero_u16")]
    pub verifier_capacity_waits: u16,
    /// Horodatage UNIX minimal avant la prochaine tentative du vérificateur (backoff court).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verifier_retry_after: Option<i64>,
    /// Familles moteurs ayant déjà échoué sur épuisement de quota (`usage_limit`) pendant cette itération
    /// de vérification, afin de basculer automatiquement vers un autre fournisseur sain (incident 2026-12-06).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub verifier_exhausted_families: Vec<String>,
    /// Nombre de relances transitoires de la porte déterministe sur worker momentanément indisponible.
    #[serde(default)]
    pub gate_transient_retries: u8,
    /// Horodatage UNIX minimal avant la prochaine tentative de la porte déterministe.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gate_retry_after: Option<i64>,
    /// Itération pour laquelle la pré-vérification rapide Classe B (Spec 326) a déjà abouti.
    #[serde(default)]
    pub pre_verify_completed_iteration: u8,
    /// Vrai si la tâche `verifier_task_id` en cours correspond au pré-vérificateur Classe B (Spec 326).
    #[serde(default)]
    pub pre_verify_active: bool,
}

/// Consommation budgétaire suivie en temps réel sur un graphe Bridget (Spec 316).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct NativeGraphBudgetUsage {
    #[serde(default)]
    pub total_rounds_used: u32,
    #[serde(default)]
    pub frontier_rounds_used: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exhausted_reason: Option<String>,
}

/// Entrée bornée du tableau noir structuré d'un graphe Bridget (Spec 316).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NativeGraphBlackboardEntry {
    pub value: serde_json::Value,
    pub updated_by_step: String,
    pub updated_at: i64,
}

/// Dépôt qui a effectivement reçu le résultat d'une fusion de graphe.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NativeGraphJoinedPlacement {
    pub machine_id: String,
    pub project_id: Option<String>,
}

/// Enregistrement durable d'une étape dans un graphe de missions Bridget.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NativeGraphStepRecord {
    pub step_id: String,
    pub depends_on: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_from_step: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin_base_commit: Option<String>,
    #[serde(default)]
    pub when: bridget_transport::protocol::GraphStepCondition,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub when_outcomes: Vec<String>,
    pub pass_dependency_results: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_tier: Option<bridget_transport::protocol::GraphModelTier>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub owned_paths: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub merge_from_steps: Vec<String>,
    #[serde(default)]
    pub git_join_only: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub joined_commit: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub joined_placement: Option<NativeGraphJoinedPlacement>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub blackboard_reads: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub blackboard_writes: Vec<String>,
    #[serde(default)]
    pub blackboard_reads_injected: u32,
    #[serde(default)]
    pub blackboard_writes_applied: u32,
    #[serde(default)]
    pub metrics_recorded: bool,
    pub delegation: bridget_transport::protocol::AutoDelegateV2,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub convergence: Option<bridget_transport::protocol::GraphConvergenceLoop>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub convergence_state: Option<NativeGraphConvergenceState>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub map: Option<bridget_transport::protocol::GraphMapSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub map_state: Option<NativeGraphMapState>,
    /// `waiting_dependencies` | `launching` | `running` | `completed` | `failed` | `cancelled` | `skipped_dependency_failed` | `skipped_condition_not_met`
    pub state: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_detail: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result_excerpt: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub factual_summary: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finished_at: Option<i64>,
    /// Total des attentes avant lancement, utilisé pour la génération de la clé.
    #[serde(default, skip_serializing_if = "is_zero_u16")]
    pub start_capacity_waits: u16,
    /// Dont attentes de reconnexion. Les anciens reçus ne distinguaient pas les motifs.
    #[serde(default, skip_serializing_if = "is_zero_u16")]
    pub start_worker_waits: u16,
    /// Pas de nouvel essai de lancement avant cet horodatage UNIX.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_not_before: Option<i64>,
}

/// Reçu durable de passation automatique en fin de graphe vers un spécialiste persistant.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NativeGraphHandoffReceipt {
    pub role_id: String,
    /// `delivered` | `skipped_state` | `refused`
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub specialist_agent_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    pub recorded_at: i64,
}

/// Enregistrement durable d'un graphe orienté acyclique (DAG) de missions Bridget.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NativeGraphRecord {
    pub graph_id: String,
    pub owner: String,
    pub owner_instance: String,
    pub request_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    /// Reference Kairn optionnelle portee par ce graphe (Spec 323).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub roadmap_ref: Option<bridget_transport::protocol::RoadmapRef>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub bridget_build_id: String,
    pub on_failure: bridget_transport::protocol::GraphFailurePolicy,
    pub notify_policy: bridget_transport::protocol::GraphNotifyPolicy,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub budget: Option<bridget_transport::protocol::GraphBudget>,
    #[serde(default)]
    pub budget_usage: NativeGraphBudgetUsage,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub on_complete_handoff: Option<bridget_transport::protocol::GraphSpecialistHandoff>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub handoff_receipt: Option<NativeGraphHandoffReceipt>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub on_approve_land: Option<bridget_transport::protocol::GraphLandPolicy>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub land_receipt: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub blackboard: std::collections::BTreeMap<String, NativeGraphBlackboardEntry>,
    /// `running` | `completed` | `partial_failure` | `failed` | `cancelled`
    pub state: String,
    pub topological_order: Vec<String>,
    pub steps: Vec<NativeGraphStepRecord>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attested_permissions: Option<bridget_transport::protocol::ProviderPermissions>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_thread: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub communication_project: Option<bridget_transport::protocol::CommunicationProject>,
    #[serde(default)]
    pub notice_sent: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub canonical: Vec<u8>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[cfg(test)]
#[path = "delegation_tests.rs"]
mod tests;

fn is_zero_u16(value: &u16) -> bool {
    *value == 0
}
